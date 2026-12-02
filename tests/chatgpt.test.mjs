import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { ChatGPTProvider, chatgptPayload, catalogModels, rejectionDiagnostic } from '../src/providers/chatgpt.mjs';

const secret = 'SYNTHETIC_OAUTH_TOKEN_NEVER_REAL';
const messageItem = { type: 'message', id: 'msg_test', role: 'assistant', content: [{ type: 'output_text', text: 'hello', annotations: [] }] };
const complete = output => ({ type: 'response.completed', response: { id: 'resp_test', status: 'completed', output,
  usage: { input_tokens: 4, output_tokens: 1, total_tokens: 5 } } });
const textEvents = [
  { type: 'response.created', response: { id: 'resp_test', status: 'in_progress' } },
  { type: 'response.output_item.added', output_index: 0, item: { ...messageItem, content: [] } },
  { type: 'response.content_part.added', output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
  { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'hello' },
  { type: 'response.output_item.done', output_index: 0, item: messageItem },
];
const context = () => ({ systemPrompt: 'Be helpful', messages: [{ role: 'user', content: 'hi', timestamp: 1 }], tools: [] });

test('rejection diagnostic retains only known status/code/parameter, never upstream secrets', async () => {
  const response = error => new Response(JSON.stringify({ error }), { status: 400 });
  const known = await rejectionDiagnostic(response({ code: 'unsupported_parameter', param: 'input', message: secret, extra: secret }));
  assert.deepEqual(known, { component: 'chatgpt', stage: 'http_rejection', status: 400, bodyShape: 'error', code: 'unsupported_parameter', parameter: 'input' });
  const unknown = await rejectionDiagnostic(response({ code: secret, type: secret, param: secret, message: secret }));
  assert.deepEqual(unknown, { component: 'chatgpt', stage: 'http_rejection', status: 400, bodyShape: 'error' });
  assert.deepEqual(await rejectionDiagnostic(new Response('x'.repeat(20_000), { status: 500 })),
    { component: 'chatgpt', stage: 'http_rejection', status: 500 });
});

async function fixture(t, events = [...textEvents, complete([messageItem])], status = 200) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const parts = []; for await (const part of req) parts.push(part);
    requests.push({ url: req.url, headers: req.headers, body: parts.length ? JSON.parse(Buffer.concat(parts)) : null });
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ models: [{ slug: 'fixture-model', display_name: 'Fixture', visibility: 'list' }] }));
    }
    if (status !== 200) {
      res.writeHead(status, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: secret } }));
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const event of events) {
      const frame = `data: ${JSON.stringify(event)}\r\n\r\n`;
      // Split inside JSON and CRLF; no whole-chunk framing assumptions.
      res.write(frame.slice(0, 13)); res.write(frame.slice(13));
    }
    res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const listeners = new Set();
  const auth = { epoch: 1,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    invalidate() { this.epoch++; for (const fn of listeners) fn(); },
    async getRequestAuth() { return { accessToken: secret, epoch: this.epoch, generation: 1 }; },
    getProfileEpoch() { return this.epoch; } };
  const provider = new ChatGPTProvider({ auth, fetchImpl: (url, init) => {
    assert.equal(new URL(url).origin, 'https://api.openai.com');
    assert.equal(init.redirect, 'error');
    return fetch(`http://127.0.0.1:${server.address().port}${new URL(url).pathname}`, init);
  } });
  const [model] = await provider.loadCatalog('profile');
  return { provider, model, requests, auth };
}

test('HTTP failure survives packaging without retaining upstream secrets', async t => {
  const { provider, model } = await fixture(t);
  provider.fetchImpl = async () => new Response(JSON.stringify({ error: {
    code: 'subscription_sharing_unsupported_capability', type: secret,
    param: 'input[0].role', message: secret, headers: { authorization: secret },
  } }), { status: 400 });
  const result = await provider.stream(model, context(), {}, 'profile').result();
  assert.equal(result.stopReason, 'error');
  assert.deepEqual(result.failureInfo, { component: 'chatgpt', stage: 'http_rejection', status: 400,
    bodyShape: 'error', code: 'subscription_sharing_unsupported_capability', parameter: 'input[0].role' });
  assert.equal(JSON.stringify(result).includes(secret), false);
});

test('SSE failure retains the safe cause through the SDK error wrapper', async t => {
  const { provider, model } = await fixture(t, [{ type: 'response.failed', response: {
    error: { code: 'subscription_sharing_user_not_eligible', message: secret, param: secret },
  } }]);
  const result = await provider.stream(model, context(), {}, 'profile').result();
  assert.deepEqual(result.failureInfo, { component: 'chatgpt', stage: 'stream_rejection',
    code: 'subscription_sharing_user_not_eligible' });
  assert.equal(JSON.stringify(result).includes(secret), false);
});

test('non-stream success records response format without exposing its body', async t => {
  const { provider, model } = await fixture(t);
  provider.fetchImpl = async () => new Response(JSON.stringify({ detail: secret }), {
    status: 200, headers: { 'content-type': 'application/json; charset=utf-8' },
  });
  const result = await provider.stream(model, context(), {}, 'profile').result();
  assert.deepEqual(result.failureInfo, { component: 'chatgpt', stage: 'stream_format', status: 200,
    contentType: 'application/json', hasBody: true, bodyShape: 'detail' });
  assert.equal(JSON.stringify(result).includes(secret), false);
});

test('missing MIME header accepts only a validated completed SSE stream', async t => {
  const { provider, model } = await fixture(t);
  const response = text => new Response(new TextEncoder().encode(text));
  provider.fetchImpl = async () => response([...textEvents, complete([messageItem])]
    .map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
  const result = await provider.stream(model, context(), {}, 'profile').result();
  assert.equal(result.stopReason, 'stop');
  assert.equal(result.content[0].text, 'hello');
  provider.fetchImpl = async () => response(JSON.stringify({ detail: secret }));
  const rejected = await provider.stream(model, context(), {}, 'profile').result();
  assert.equal(rejected.stopReason, 'error');
  assert.equal(JSON.stringify(rejected).includes(secret), false);
});

test('validated completion settles and cancels a transport that never sends EOF', { timeout: 3000 }, async t => {
  const { provider, model } = await fixture(t);
  let cancelled = false;
  provider.fetchImpl = async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode([...textEvents, complete([messageItem])]
        .map(event => `data: ${JSON.stringify(event)}\n\n`).join('')));
      // Intentionally keep the transport open after the terminal event.
    },
    cancel() { cancelled = true; },
  }));
  const result = await provider.stream(model, context(), {}, 'profile').result();
  assert.equal(result.stopReason, 'stop');
  assert.equal(result.content[0].text, 'hello');
  assert.equal(cancelled, true);
});

test('invalid SSE settles even when cancelling its transport never resolves', { timeout: 1000 }, async t => {
  const { provider, model } = await fixture(t);
  provider.fetchImpl = async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode('data: {bad json}\n\n')); },
    cancel() { return new Promise(() => {}); },
  }));
  const result = await provider.stream(model, context(), {}, 'profile').result();
  assert.equal(result.stopReason, 'error');
  assert.equal(result.failureInfo.code, 'invalid_stream');
});

test('partial bytes and comment-only chunks keep pulling until a complete SSE event', { timeout: 1000 }, async t => {
  const { provider, model } = await fixture(t);
  const wire = ': keepalive\n\n' + [...textEvents, complete([messageItem])]
    .map(event => `data: ${JSON.stringify(event)}\n\n`).join('');
  provider.fetchImpl = async () => new Response(new ReadableStream({
    start(controller) {
      for (let offset = 0; offset < wire.length; offset += 7) controller.enqueue(new TextEncoder().encode(wire.slice(offset, offset + 7)));
      controller.close();
    },
  }));
  const result = await provider.stream(model, context(), {}, 'profile').result();
  assert.equal(result.stopReason, 'stop');
  assert.equal(result.content[0].text, 'hello');
});

test('pi SDK: account catalog, allowed HTTP body, explicit bearer, completed stream', async t => {
  const { provider, model, requests } = await fixture(t);
  const result = await provider.stream(model, context(), { temperature: 1, maxTokens: 9,
    samplingParams: { store: true, model: 'injected', previous_response_id: 'old' } }, 'profile').result();
  assert.equal(result.stopReason, 'stop');
  assert.equal(result.content[0].text, 'hello');
  assert.equal(requests.length, 2);
  const request = requests[1];
  assert.equal(request.url, '/v1/responses');
  assert.equal(request.headers.authorization, `Bearer ${secret}`);
  assert.deepEqual(Object.keys(request.body).sort(), ['input', 'model', 'store', 'stream']);
  assert.equal(request.body.input[0].role, 'developer');
  assert.equal(request.body.model, 'fixture-model');
  assert.equal(request.body.store, false);
  assert.equal(request.body.stream, true);
  assert.ok(!JSON.stringify(result).includes(secret));
});

for (const [label, ending] of [
  ['EOF', []],
  ['incomplete', [{ type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } } }]],
  ['failed after text', [{ type: 'response.failed', response: { status: 'failed', error: { message: secret } } }]],
  ['false completed', [{ type: 'response.completed', response: { status: 'incomplete' } }]],
]) {
  test(`pi does not report success for ${label}`, async t => {
    const { provider, model } = await fixture(t, [...textEvents, ...ending]);
    const result = await provider.stream(model, context(), {}, 'profile').result();
    assert.equal(result.stopReason, 'error');
    assert.ok(!JSON.stringify(result).includes(secret));
  });
}

test('HTTP errors are sanitized and never automatically retried', async t => {
  const { provider, model, requests } = await fixture(t, [], 429);
  const result = await provider.stream(model, context(), {}, 'profile').result();
  assert.equal(result.stopReason, 'error');
  assert.equal(result.errorCode, 'usage_limited');
  assert.equal(requests.length, 2);
  assert.ok(!JSON.stringify(result).includes(secret));
});

test('usage limit arriving after text is classified without reflecting provider details', async t => {
  const { provider, model } = await fixture(t, [...textEvents, { type: 'response.failed', response: {
    status: 'failed', error: { code: 'subscription_sharing_usage_limit_exceeded', message: secret },
  } }]);
  const result = await provider.stream(model, context(), {}, 'profile').result();
  assert.equal(result.stopReason, 'error');
  assert.equal(result.errorCode, 'usage_limited');
  assert.ok(!JSON.stringify(result).includes(secret));
});

test('function namespace roundtrip includes tool result on next request', async t => {
  const item = { type: 'function_call', id: 'fc_test', call_id: 'call_test', name: 'read_page', namespace: 'beside', arguments: '{"tab":"owned"}' };
  const events = [
    { type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '' } },
    { type: 'response.function_call_arguments.delta', output_index: 0, delta: item.arguments },
    { type: 'response.output_item.done', output_index: 0, item }, complete([item]),
  ];
  const { provider, model, requests } = await fixture(t, events);
  const ctx = context();
  ctx.tools = [{ name: 'read_page', description: 'Read owned page', parameters: { type: 'object', properties: { tab: { type: 'string' } }, required: ['tab'] } }];
  const result = await provider.stream(model, ctx, {}, 'profile').result();
  assert.equal(result.stopReason, 'toolUse');
  const tool = result.content[0];
  assert.equal(tool.namespace, 'beside'); assert.equal(tool.name, 'read_page');
  assert.deepEqual(tool.arguments, { tab: 'owned' });
  assert.equal(requests[1].body.tools[0].type, 'namespace');
  ctx.messages.push(result, { role: 'toolResult', toolCallId: tool.id, toolName: tool.name, content: [{ type: 'text', text: 'page text' }], isError: false, timestamp: 2 });
  await provider.stream(model, ctx, {}, 'profile').result();
  assert.ok(requests[2].body.input.some(item => item.type === 'function_call' && item.namespace === 'beside'));
  assert.ok(requests[2].body.input.some(item => item.type === 'function_call_output' && item.call_id === 'call_test'));
});

test('undeclared or wrong-namespace tool cannot reach the agent', async t => {
  const item = { type: 'function_call', id: secret, call_id: secret, name: secret, namespace: secret, arguments: JSON.stringify({ secret }) };
  const { provider, model } = await fixture(t, [{ type: 'response.output_item.added', output_index: 0, item }, complete([item])]);
  const result = await provider.stream(model, context(), {}, 'profile').result();
  assert.equal(result.stopReason, 'error');
  assert.ok(!result.content.some(block => block.type === 'toolCall'));
  assert.equal(JSON.stringify(result).includes(secret), false);
  assert.deepEqual(result.failureInfo, { component: 'chatgpt', stage: 'tool_validation', code: 'invalid_tool',
    event: 'response.output_item.added', reason: 'identity', namespace: 'other', nameDeclared: false, hasId: true, hasCallId: true });
});

for (const [label, raw] of [['truncated', '{"tab":"owned"'], ['array', '[]'], ['null', 'null']]) {
  test(`final ${label} tool arguments cannot be repaired into executable tool use`, async t => {
    const item = { type: 'function_call', id: 'fc_test', call_id: 'call_test', name: 'read_page', namespace: 'beside', arguments: raw };
    const { provider, model } = await fixture(t, [
      { type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '' } },
      { type: 'response.function_call_arguments.delta', output_index: 0, delta: raw },
      { type: 'response.output_item.done', output_index: 0, item }, complete([item]),
    ]);
    const ctx = context(); ctx.tools = [{ name: 'read_page', description: 'Read', parameters: { type: 'object' } }];
    const stream = provider.stream(model, ctx, {}, 'profile'); const events = [];
    for await (const event of stream) events.push(event);
    assert.equal((await stream.result()).stopReason, 'error');
    assert.ok(!events.some(event => event.type === 'done'));
  });
}

for (const mode of ['missing done', 'missing done with empty terminal output', 'changed completed arguments', 'partial completed output']) {
  test(`tool completion rejects ${mode}`, async t => {
    const item = { type: 'function_call', id: 'fc_test', call_id: 'call_test', name: 'read_page', namespace: 'beside', arguments: '{"tab":"owned"}' };
    const events = [{ type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '' } },
      { type: 'response.function_call_arguments.delta', output_index: 0, delta: item.arguments }];
    if (!mode.startsWith('missing done')) events.push({ type: 'response.output_item.done', output_index: 0, item });
    events.push(complete(mode === 'missing done with empty terminal output' ? [] : mode === 'partial completed output' ? [messageItem] : [{ ...item, arguments: mode === 'changed completed arguments' ? '{}' : item.arguments }]));
    const { provider, model } = await fixture(t, events);
    const ctx = context(); ctx.tools = [{ name: 'read_page', description: 'Read', parameters: { type: 'object' } }];
    assert.equal((await provider.stream(model, ctx, {}, 'profile').result()).stopReason, 'error');
  });
}

test('empty terminal output accepts only already completed, unique, validated calls', async t => {
  const item = { type: 'function_call', id: 'fc_test', call_id: 'call_test', name: 'read_page', namespace: 'beside', arguments: '{}' };
  const events = [{ type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '' } },
    { type: 'response.output_item.done', output_index: 0, item }, complete([])];
  const { provider, model } = await fixture(t, events);
  const ctx = context(); ctx.tools = [{ name: 'read_page', description: 'Read', parameters: { type: 'object' } }];
  const result = await provider.stream(model, ctx, {}, 'profile').result();
  assert.equal(result.stopReason, 'toolUse');
  assert.deepEqual(result.content[0].arguments, {});
  events.splice(2, 0, { type: 'response.output_item.done', output_index: 1, item });
  assert.equal((await provider.stream(model, ctx, {}, 'profile').result()).stopReason, 'error');
});

test('old catalog after logout/relogin cannot dispatch; cancellation cannot dispatch', async t => {
  const { provider, model, requests, auth } = await fixture(t);
  auth.epoch++;
  assert.equal((await provider.stream(model, context(), {}, 'profile').result()).stopReason, 'error');
  assert.equal(requests.length, 1);
  await provider.loadCatalog('profile');
  const controller = new AbortController(); controller.abort();
  assert.equal((await provider.stream(model, context(), { signal: controller.signal }, 'profile').result()).stopReason, 'aborted');
  assert.equal(requests.length, 2);
});

test('account replacement during streaming prevents successful completion', async t => {
  const { provider, model, auth } = await fixture(t);
  const stream = provider.stream(model, context(), {}, 'profile');
  const events = [];
  for await (const event of stream) {
    events.push(event);
    if (event.type === 'text_delta') auth.invalidate();
  }
  assert.ok(events.some(event => event.type === 'text_delta'));
  assert.ok(!events.some(event => event.type === 'done'));
  assert.equal((await stream.result()).stopReason, 'error');
});

test('catalog and payload reject malformed data and hosted tool injection', () => {
  assert.throws(() => catalogModels({ data: [] }));
  assert.deepEqual(catalogModels({ models: [{ visibility: 'hidden', slug: 'hidden' }] }), []);
  assert.throws(() => chatgptPayload({ input: [], tools: [{ type: 'computer_use_preview' }] }, { id: 'm' }, new Set()));
  assert.throws(() => chatgptPayload({ input: [{ type: 'function_call', name: 'unknown' }] }, { id: 'm' }, new Set()));
});
