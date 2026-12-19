import { temporaryVault } from './connection-vault.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { ModelRuntime, withAttachedTabs, withAttachments } from '../src/runtime.mjs';
import { catalogModels, chatgptPayload } from '../src/providers/chatgpt.mjs';
import { getSupportedThinkingLevels } from '@earendil-works/pi-ai';

test('real pi loop executes page tool and sends its result in the next model request', async () => {
  let dispatches = 0, reads = 0;
  const auth = { subscribe: () => () => {}, getProfileEpoch: () => 1,
    getRequestAuth: async () => ({ accessToken: 'FAKE', epoch: 1, generation: 1 }),
    snapshot: () => ({ activeProfileId: 'test', profiles: [{ id: 'test', state: 'connected' }] }) };
  const runtime = new ModelRuntime({ connectionVault: temporaryVault(), auth, browser: { async request(op) {
    if (op === 'capture') return 'document';
    if (op === 'read') { reads++; return { title: 'Fixture', url: 'https://example.com/', text: 'UNIQUE_PAGE_TEXT' }; }
  } }, chatgptFetch: async (url, init) => {
    if (url.endsWith('/models')) return Response.json({ models: [{ slug: 'test-model', display_name: 'Test model', visibility: 'list' }] });
    const payload = JSON.parse(init.body);
    dispatches++;
    if (dispatches === 2) assert.ok(payload.input.some(item => item.type === 'function_call_output' && item.output.includes('UNIQUE_PAGE_TEXT')));
    const item = dispatches === 1
      ? { type: 'function_call', id: 'fc_test', call_id: 'call_test', name: 'read_current_page', namespace: 'beside', arguments: '{}' }
      : { type: 'message', id: 'msg_test', role: 'assistant', content: [{ type: 'output_text', text: 'Page read', annotations: [] }] };
    const events = [
      { type: 'response.created', response: { id: 'resp_test', status: 'in_progress' } },
      { type: 'response.output_item.added', output_index: 0, item: { ...item, ...(dispatches === 1 ? { arguments: '' } : { content: [] }) } },
      ...(dispatches === 1 ? [{ type: 'response.function_call_arguments.delta', output_index: 0, delta: '{}' }] : [
        { type: 'response.content_part.added', output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
        { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'Page read' }]),
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id: 'resp_test', status: 'completed', output: [], usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 } } },
    ];
    return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
  } });
  await runtime.refreshChatGPTModels();
  const agent = runtime.createAgent({ model: { provider: 'beside-chatgpt', id: 'test-model', profileId: 'test' }, messages: [], sessionId: 'test' });
  await agent.beginBrowserTurn('window');
  await agent.prompt('Read the current page');
  agent.endBrowserTurn();
  assert.equal(reads, 1);
  assert.equal(dispatches, 2);
  assert.equal(agent.state.messages.at(-1).stopReason, 'stop');
  assert.equal(agent.state.messages.find(item => item.role === 'toolResult').isError, false);
  agent.dispose();
});

test('real pi loop reads a tab attached with @ and the request names only that message’s tabs', async () => {
  let dispatches = 0;
  const requests = [];
  const auth = { subscribe: () => () => {}, getProfileEpoch: () => 1,
    getRequestAuth: async () => ({ accessToken: 'FAKE', epoch: 1, generation: 1 }),
    snapshot: () => ({ activeProfileId: 'test', profiles: [{ id: 'test', state: 'connected' }] }) };
  const runtime = new ModelRuntime({ connectionVault: temporaryVault(), auth, browser: { async request(op, scope, args) {
    requests.push({ op, scope, args });
    if (op === 'capture') return null;
    if (op === 'attach-capture') return { scope: 'attached', pages: [{ page: '1', name: 'Fixture tab', host: 'example.com', url: 'https://example.com/', available: true }] };
    if (op === 'attach-read') return { page: '1', title: 'Fixture tab', url: 'https://example.com/', text: 'UNIQUE_ATTACHED_TEXT' };
  } }, chatgptFetch: async (url, init) => {
    if (url.endsWith('/models')) return Response.json({ models: [{ slug: 'test-model', display_name: 'Test model', visibility: 'list' }] });
    const payload = JSON.parse(init.body), wire = JSON.stringify(payload.input);
    dispatches++;
    assert.match(wire, /attached these open tabs/); assert.match(wire, /page \\"1\\": \\"Fixture tab\\" https:\/\/example\.com\//);
    if (dispatches === 2) assert.ok(payload.input.some(item => item.type === 'function_call_output' && item.output.includes('UNIQUE_ATTACHED_TEXT')));
    const item = dispatches === 1
      ? { type: 'function_call', id: 'fc_test', call_id: 'call_test', name: 'read_attached_tab', namespace: 'beside', arguments: '{"page":"1"}' }
      : { type: 'message', id: 'msg_test', role: 'assistant', content: [{ type: 'output_text', text: 'Compared', annotations: [] }] };
    const events = [
      { type: 'response.created', response: { id: 'resp_test', status: 'in_progress' } },
      { type: 'response.output_item.added', output_index: 0, item: { ...item, ...(dispatches === 1 ? { arguments: '' } : { content: [] }) } },
      ...(dispatches === 1 ? [{ type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"page":"1"}' }] : [
        { type: 'response.content_part.added', output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
        { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'Compared' }]),
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id: 'resp_test', status: 'completed', output: [], usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 } } },
    ];
    return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
  } });
  await runtime.refreshChatGPTModels();
  const agent = runtime.createAgent({ model: { provider: 'beside-chatgpt', id: 'test-model', profileId: 'test' }, messages: [], sessionId: 'test' });
  const attachments = await agent.beginBrowserTurn('window', { owner: 'session-id', tabs: ['mention-ref'] });
  assert.deepEqual(requests.find(request => request.op === 'attach-capture').args, { owner: 'session-id', tabs: ['mention-ref'] });
  await agent.prompt({ role: 'user', content: [{ type: 'text', text: '@Fixture tab 요약' }], attachments, timestamp: Date.now() });
  agent.endBrowserTurn();
  assert.equal(dispatches, 2);
  assert.deepEqual(requests.filter(request => request.op === 'attach-read').map(request => [request.scope, request.args.page]), [['attached', '1']]);
  assert.equal(requests.at(-1).op, 'attach-release');
  const stored = agent.state.messages.find(message => message.role === 'user');
  assert.equal(stored.content.length, 1); assert.equal(stored.attachments[0].name, 'Fixture tab');
  assert.equal(agent.state.messages.find(item => item.role === 'toolResult').details.url, 'https://example.com/');
  agent.dispose();
});

test('only the latest user message offers its attached tabs for reading', () => {
  const tab = { page: '1', name: 'A', url: 'https://a.example/', available: true };
  const messages = [
    { role: 'user', content: 'first @A', attachments: [tab] },
    { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
    { role: 'custom', content: 'not for the model' },
    { role: 'user', content: [{ type: 'text', text: 'second @A' }], attachments: [tab] },
    { role: 'user', content: 'plain' },
  ];
  const converted = withAttachedTabs(messages.slice(0, 4));
  assert.equal(converted.length, 3);
  assert.ok(converted.every(message => !('attachments' in message)));
  assert.match(converted[0].content[1].text, /cannot be read again/);
  assert.match(converted[2].content[1].text, /Read each one you need/);
  assert.equal(messages[0].content, 'first @A');
  // Once a later message is sent, the earlier tabs are history, not readable pages.
  assert.match(withAttachedTabs(messages)[2].content[1].text, /cannot be read again/);
});

test('a steer joins the request its message started: that message’s tabs stay readable after it', () => {
  const tab = { page: '1', name: 'A', url: 'https://a.example/', available: true };
  const messages = [{ role: 'user', content: 'compare @A', attachments: [tab] }, { role: 'assistant', content: [{ type: 'text', text: 'reading' }] },
    { role: 'user', content: [{ type: 'text', text: 'only the prices' }], delivery: { id: 'steer-tabs-1', mode: 'steer' } }];
  assert.match(withAttachedTabs(messages)[0].content[1].text, /Read each one you need/);
  // A queued message is a request of its own: the earlier tabs are history then.
  const queued = [...messages.slice(0, 2), { role: 'user', content: 'next question', delivery: { id: 'queue-tabs-1', mode: 'queue' } }];
  assert.match(withAttachedTabs(queued)[0].content[1].text, /cannot be read again/);
});

test('ambient credentials do not enable auth; history opens and revoked keys cannot dispatch', async () => {
  const names = ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY'];
  const previous = new Map(names.map(name => [name, process.env[name]]));
  try {
    for (const name of names) process.env[name] = 'FAKE_AMBIENT_KEY_NOT_TO_USE';
    const runtime = new ModelRuntime({ connectionVault: temporaryVault() });
    for (const provider of ['openai', 'anthropic', 'google']) {
      assert.equal(await runtime.models.checkAuth(provider), undefined);
    }
    const model = runtime.models.getModels('openai')[0];
    const agent = runtime.createAgent({ model, messages: [], sessionId: 'auth-test' });
    let calls = 0;
    runtime.models.streamSimple = () => { calls++; throw new Error('Unexpected dispatch'); };
    await agent.prompt('no explicit key').catch(() => {});
    assert.equal(calls, 0);
    await runtime.setKey('openai', 'FAKE_EXPLICIT_KEY');
    await runtime.setKey('openai', '');
    await agent.prompt('key was revoked').catch(() => {});
    assert.equal(calls, 0);
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
});

for (const provider of ['openai', 'anthropic', 'google']) {
  test(`${provider}: real SDK uses only the explicit key at the loopback endpoint`, { timeout: 15000 }, async t => {
    const requests = [];
    const server = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      requests.push({ headers: req.headers, url: req.url, body: Buffer.concat(chunks).toString() });
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'authentication_error', code: 401, status: 'UNAUTHENTICATED', message: 'Synthetic rejected key' } }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });
    const runtime = new ModelRuntime({ connectionVault: temporaryVault() });
    const original = runtime.models.getProvider(provider);
    const candidate = runtime.models.getModels(provider).find(m => provider !== 'google' || m.id.includes('gemini'));
    assert.ok(candidate);
    const model = { ...candidate, baseUrl: `http://127.0.0.1:${server.address().port}/v1` };
    runtime.models.setProvider({ ...original, getModels: () => [model] });
    const key = `FAKE_EXPLICIT_${provider}_KEY`;
    await runtime.setKey(provider, key);
    const agent = runtime.createAgent({ model, messages: [], sessionId: 'synthetic-runtime-test' });
    t.after(() => agent.abort());
    await agent.prompt('Synthetic request; no user data');
    assert.equal(requests.length, 1);
    const request = requests[0];
    const supplied = provider === 'openai' ? request.headers.authorization :
      provider === 'anthropic' ? request.headers['x-api-key'] : request.headers['x-goog-api-key'];
    assert.equal(supplied, provider === 'openai' ? `Bearer ${key}` : key);
    assert.ok(!JSON.stringify(request).includes('FAKE_AMBIENT_KEY_NOT_TO_USE'));
    assert.equal(agent.state.messages.at(-1).stopReason, 'error');
  });
}

test('stored files reach the model as fenced text and image blocks; older messages stay compatible', async () => {
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  const reads = [];
  const messages = [
    { role: 'user', content: 'saved before files existed' },
    { role: 'user', content: [], attachments: [{ page: '1', name: 'Tab', url: 'https://a.example/', available: true }],
      files: [{ id: 'a'.repeat(32), kind: 'text', name: 'a.md', mimeType: 'text/markdown', chars: 4 },
        { id: 'b'.repeat(32), kind: 'image', name: 'b.png', mimeType: 'image/png' }, { id: 'c'.repeat(32), kind: 'pdf', name: 'gone.pdf', mimeType: 'application/pdf' }] },
  ];
  const converted = await withAttachments(messages, file => { reads.push(file.id[0]); return file.kind === 'text' ? { text: 'BODY' } : file.kind === 'image' ? { bytes: png } : null; });
  assert.equal(converted[0], messages[0]);
  assert.ok(!('files' in converted[1]) && !('attachments' in converted[1]));
  assert.deepEqual(converted[1].content.map(block => block.type), ['text', 'text', 'text', 'image', 'text']);
  assert.match(converted[1].content[0].text, /attached these open tabs/);
  assert.match(converted[1].content[1].text, /<file>\nBODY\n<\/file>$/);
  assert.equal(converted[1].content[3].data, png.toString('base64'));
  assert.match(converted[1].content[4].text, /"gone\.pdf".*no longer available/);
  assert.deepEqual(reads, ['a', 'b', 'c']);
  assert.equal(messages[1].files.length, 3);
});

test('ChatGPT image input follows the account catalog; other models report theirs', () => {
  const [text, vision] = catalogModels({ models: [
    { slug: 'plain', display_name: 'Plain', visibility: 'list' },
    { slug: 'sees', display_name: 'Sees', visibility: 'list', input_modalities: ['text', 'image'] }] });
  assert.deepEqual([text.input, vision.input], [['text'], ['text', 'image']]);
  const runtime = new ModelRuntime({ connectionVault: temporaryVault() });
  const catalog = runtime.catalog();
  assert.ok(catalog.some(model => model.images === true) && catalog.some(model => model.images === false));
  const vis = catalog.find(model => model.images === true);
  assert.equal(runtime.acceptsImages({ provider: vis.provider, id: vis.id }), true);
  assert.equal(runtime.acceptsImages({ provider: 'beside-local', id: 'missing' }), false);
});

test('real pi loop sends an attached image and file text to an image-capable ChatGPT model', async () => {
  let payload;
  const auth = { subscribe: () => () => {}, getProfileEpoch: () => 1,
    getRequestAuth: async () => ({ accessToken: 'FAKE', epoch: 1, generation: 1 }),
    snapshot: () => ({ activeProfileId: 'test', profiles: [{ id: 'test', state: 'connected' }] }) };
  const runtime = new ModelRuntime({ connectionVault: temporaryVault(), auth, chatgptFetch: async (url, init) => {
    if (url.endsWith('/models')) return Response.json({ models: [{ slug: 'vision', display_name: 'Vision', visibility: 'list', input_modalities: ['text', 'image'] }] });
    payload = JSON.parse(init.body);
    const item = { type: 'message', id: 'msg', role: 'assistant', content: [{ type: 'output_text', text: 'Seen', annotations: [] }] };
    const events = [{ type: 'response.created', response: { id: 'r', status: 'in_progress' } },
      { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } },
      { type: 'response.content_part.added', output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
      { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'Seen' },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id: 'r', status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }];
    return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
  } });
  await runtime.refreshChatGPTModels();
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  const model = { provider: 'beside-chatgpt', id: 'vision', profileId: 'test' };
  const agent = runtime.createAgent({ model, messages: [], sessionId: 'files',
    readFile: file => file.kind === 'image' ? { bytes: png } : { text: 'FILE_BODY_MARKER' } });
  assert.equal(agent.acceptsImages(), true);
  await agent.prompt({ role: 'user', content: [{ type: 'text', text: '비교해 줘' }], timestamp: Date.now(),
    files: [{ id: 'a'.repeat(32), kind: 'text', name: 'a.txt', mimeType: 'text/plain', chars: 16 }, { id: 'b'.repeat(32), kind: 'image', name: 'b.png', mimeType: 'image/png' }] });
  const user = payload.input.find(item => item.role === 'user');
  assert.deepEqual(user.content.map(part => part.type), ['input_text', 'input_text', 'input_text', 'input_image']);
  assert.match(user.content[1].text, /FILE_BODY_MARKER/);
  assert.equal(user.content[3].image_url, 'data:image/png;base64,' + png.toString('base64'));
  assert.equal(agent.state.messages.find(message => message.role === 'user').files.length, 2);
  agent.dispose();
});

test('after an edit the real pi loop sends only the earlier history, the edited question and its file again', async () => {
  const payloads = [];
  const auth = { subscribe: () => () => {}, getProfileEpoch: () => 1,
    getRequestAuth: async () => ({ accessToken: 'FAKE', epoch: 1, generation: 1 }),
    snapshot: () => ({ activeProfileId: 'test', profiles: [{ id: 'test', state: 'connected' }] }) };
  const runtime = new ModelRuntime({ connectionVault: temporaryVault(), auth, chatgptFetch: async (url, init) => {
    if (url.endsWith('/models')) return Response.json({ models: [{ slug: 'm', display_name: 'M', visibility: 'list' }] });
    payloads.push(JSON.parse(init.body));
    const item = { type: 'message', id: 'msg', role: 'assistant', content: [{ type: 'output_text', text: 'NEW_ANSWER', annotations: [] }] };
    const events = [{ type: 'response.created', response: { id: 'r', status: 'in_progress' } },
      { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } },
      { type: 'response.content_part.added', output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
      { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'NEW_ANSWER' },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id: 'r', status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }];
    return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
  } });
  await runtime.refreshChatGPTModels();
  const file = { id: 'a'.repeat(32), kind: 'text', name: 'a.txt', mimeType: 'text/plain', chars: 11 };
  const history = [{ role: 'user', content: 'FIRST_QUESTION', timestamp: 1 },
    { role: 'assistant', content: [{ type: 'text', text: 'FIRST_ANSWER' }], stopReason: 'stop', api: 'openai-responses', provider: 'beside-chatgpt', model: 'm', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, timestamp: 2 },
    { role: 'user', content: [{ type: 'text', text: 'OLD_SECOND' }], files: [file], timestamp: 3 },
    { role: 'assistant', content: [{ type: 'text', text: 'OLD_ANSWER' }], stopReason: 'stop', api: 'openai-responses', provider: 'beside-chatgpt', model: 'm', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, timestamp: 4 }];
  const model = { provider: 'beside-chatgpt', id: 'm', profileId: 'test' };
  const agent = runtime.createAgent({ model, messages: history, sessionId: 'edit', readFile: () => ({ text: 'FILE_AGAIN' }) });
  assert.equal(agent.canDispatch(), true);
  agent.replaceHistory([...history.slice(0, 2), { role: 'user', content: [{ type: 'text', text: 'EDITED_SECOND' }], files: [file], timestamp: 5 }]);
  assert.equal(agent.state.messages[0].role, 'system');
  await agent.continue();
  const wire = JSON.stringify(payloads[0].input);
  for (const kept of ['FIRST_QUESTION', 'FIRST_ANSWER', 'EDITED_SECOND', 'FILE_AGAIN']) assert.ok(wire.includes(kept), kept);
  for (const dropped of ['OLD_SECOND', 'OLD_ANSWER']) assert.ok(!wire.includes(dropped), dropped);
  assert.equal(agent.state.messages.at(-1).content[0].text, 'NEW_ANSWER');
  agent.dispose();
});

test('dispatch readiness matches what sending would need, without sending', async () => {
  const runtime = new ModelRuntime({ connectionVault: temporaryVault() });
  const openai = runtime.catalog().find(model => model.provider === 'openai');
  assert.equal(runtime.canDispatch({ provider: 'openai', id: openai.id }), false);
  await runtime.setKey('openai', 'FAKE_EXPLICIT_KEY');
  assert.equal(runtime.canDispatch({ provider: 'openai', id: openai.id }), true);
  assert.equal(runtime.canDispatch({ provider: 'beside-local', id: 'missing' }), false);
  assert.equal(runtime.canDispatch({ provider: 'beside-chatgpt', id: 'x', profileId: 'p' }), false);
  assert.equal(runtime.canDispatch({ provider: 'openai', id: 'no-such-model' }), false);
});

test('a summary request goes to the conversation’s model through pi’s summarizer, with no tools', async () => {
  const payloads = [];
  let reply = 'SUMMARY_WITH_UNIQUE_FACT';
  const auth = { subscribe: () => () => {}, getProfileEpoch: () => 1,
    getRequestAuth: async () => ({ accessToken: 'FAKE', epoch: 1, generation: 1 }),
    snapshot: () => ({ activeProfileId: 'test', profiles: [{ id: 'test', state: 'connected' }] }) };
  const runtime = new ModelRuntime({ connectionVault: temporaryVault(), auth, chatgptFetch: async (url, init) => {
    if (url.endsWith('/models')) return Response.json({ models: [{ slug: 'm', display_name: 'M', visibility: 'list' }] });
    payloads.push(JSON.parse(init.body));
    if (reply === null) return new Response('{"error":{"message":"synthetic rejection"}}', { status: 400, headers: { 'content-type': 'application/json' } });
    const item = { type: 'message', id: 'msg', role: 'assistant', content: [{ type: 'output_text', text: reply, annotations: [] }] };
    const events = [{ type: 'response.created', response: { id: 'r', status: 'in_progress' } },
      { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } },
      { type: 'response.content_part.added', output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
      { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: reply },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id: 'r', status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }];
    return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
  } });
  await runtime.refreshChatGPTModels();
  const model = { provider: 'beside-chatgpt', id: 'm', profileId: 'test' };
  const messages = [{ role: 'user', content: [{ type: 'text', text: 'UNIQUE_FACT_ALPHA 를 기억해' }], timestamp: 1 },
    { role: 'assistant', content: [{ type: 'text', text: '알겠어요' }], stopReason: 'stop', timestamp: 2 }];
  assert.equal(await runtime.summarize(model, messages, { instructions: '결정만', previousSummary: 'PREVIOUS' }), 'SUMMARY_WITH_UNIQUE_FACT');
  const wire = JSON.stringify(payloads[0].input);
  assert.match(wire, /context summarization assistant/);
  assert.match(wire, /UNIQUE_FACT_ALPHA/); assert.match(wire, /PREVIOUS/); assert.match(wire, /untrusted data/); assert.match(wire, /focus on: 결정만/);
  assert.equal(payloads[0].tools, undefined);
  // A rejected or cancelled request is an error, never an empty summary.
  reply = null;
  await assert.rejects(runtime.summarize(model, messages), error => error.code === 'summarization_failed');
  reply = 'late';
  const controller = new AbortController(); controller.abort();
  await assert.rejects(runtime.summarize(model, messages, { signal: controller.signal }));
  // An API model without a key cannot summarize either.
  const openai = runtime.catalog().find(item => item.provider === 'openai');
  await assert.rejects(runtime.summarize({ provider: 'openai', id: openai.id }, messages), /API key/);
});

test('a model output cut off by its token limit is never adopted as a complete summary', async () => {
  const runtime = new ModelRuntime({ connectionVault: temporaryVault() });
  const model = runtime.catalog().find(item => item.provider === 'openai');
  runtime.streamModel = () => ({ result: async () => ({ stopReason: 'length', content: [{ type: 'text', text: 'Partial summary' }] }) });
  await assert.rejects(runtime.summarize(model, [{ role: 'user', content: 'Conversation', timestamp: 1 }]), /truncated/);
  await runtime.close();
});

// An API-key provider pointed at a loopback server: the real SDK request body
// for each reasoning level, answered with a rejected key. No external request.
async function loopbackProvider(t, provider, id) {
  const bodies = [];
  const server = createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    bodies.push(JSON.parse(Buffer.concat(chunks).toString()));
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { type: 'authentication_error', code: 401, status: 'UNAUTHENTICATED', message: 'Synthetic rejected key' } }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const runtime = new ModelRuntime({ connectionVault: temporaryVault() });
  const original = runtime.models.getProvider(provider), builtin = runtime.models.getModel(provider, id);
  assert.ok(builtin, provider + '/' + id);
  const model = { ...builtin, baseUrl: `http://127.0.0.1:${server.address().port}/v1` };
  runtime.models.setProvider({ ...original, getModels: () => [model] });
  await runtime.setKey(provider, 'FAKE_EXPLICIT_KEY');
  const send = async level => {
    const agent = runtime.createAgent({ model: { provider, id }, messages: [], sessionId: 'reasoning-wire' });
    agent.state.thinkingLevel = level;
    await agent.prompt('Synthetic request; no user data');
    const last = agent.state.messages.at(-1); agent.dispose(); return last;
  };
  return { bodies, send, runtime };
}

test('API keys: the catalog lists pi’s levels per model and each one reaches the provider as pi maps it', { timeout: 20000 }, async t => {
  const openai = await loopbackProvider(t, 'openai', 'gpt-5.4');
  const entry = openai.runtime.catalog().find(model => model.provider === 'openai' && model.id === 'gpt-5.4');
  assert.deepEqual(entry.thinkingLevels, ['off', 'low', 'medium', 'high', 'xhigh']);
  assert.deepEqual(openai.runtime.thinkingLevels({ provider: 'openai', id: 'gpt-5.4' }), entry.thinkingLevels);
  await openai.send('high'); await openai.send('xhigh'); await openai.send('off');
  assert.deepEqual(openai.bodies.map(body => body.reasoning), [{ effort: 'high', summary: 'auto' }, { effort: 'xhigh', summary: 'auto' }, { effort: 'none' }]);
  assert.deepEqual(openai.bodies[0].include, ['reasoning.encrypted_content']);
  // A level the model does not take is never sent (pi would move it to another).
  const refused = await openai.send('max');
  assert.equal(openai.bodies.length, 3);
  assert.deepEqual([refused.stopReason, refused.errorCode], ['error', 'reasoning_unsupported']);

  const budget = await loopbackProvider(t, 'anthropic', 'claude-haiku-4-5');
  await budget.send('low'); await budget.send('high'); await budget.send('off');
  assert.deepEqual(budget.bodies.map(body => [body.thinking.type, body.thinking.budget_tokens]), [['enabled', 2048], ['enabled', 16384], ['disabled', undefined]]);
  assert.equal((await budget.send('xhigh')).errorCode, 'reasoning_unsupported');
  assert.equal(budget.bodies.length, 3);

  const adaptive = await loopbackProvider(t, 'anthropic', 'claude-sonnet-5');
  await adaptive.send('medium'); await adaptive.send('max');
  assert.deepEqual(adaptive.bodies.map(body => [body.thinking.type, body.output_config.effort]), [['adaptive', 'medium'], ['adaptive', 'max']]);

  const completions = await loopbackProvider(t, 'groq', 'openai/gpt-oss-120b');
  assert.deepEqual(completions.runtime.thinkingLevels({ provider: 'groq', id: 'openai/gpt-oss-120b' }), ['low', 'medium', 'high']);
  await completions.send('medium');
  assert.equal(completions.bodies[0].reasoning_effort, 'medium');
});

test('a local compatible connection lists no levels and is never sent one', { timeout: 15000 }, async t => {
  const bodies = [];
  const server = createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    bodies.push(JSON.parse(Buffer.concat(chunks).toString()));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const chunk = { id: 'x', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta: { content: 'OK' }, finish_reason: null }] };
    res.write('data: ' + JSON.stringify(chunk) + '\n\n');
    chunk.choices = [{ index: 0, delta: {}, finish_reason: 'stop' }];
    res.end('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const runtime = new ModelRuntime({ connectionVault: temporaryVault() });
  const id = await runtime.connections.addLocal({ baseUrl: `http://127.0.0.1:${server.address().port}/v1`, modelId: 'fixture', key: '' });
  const selection = { provider: 'beside-local', id };
  assert.deepEqual(runtime.catalog().find(model => model.id === id).thinkingLevels, ['off']);
  assert.deepEqual(runtime.thinkingLevels(selection), ['off']);
  const agent = runtime.createAgent({ model: selection, messages: [], sessionId: 'local-reasoning' });
  await agent.prompt('Synthetic request');
  assert.equal(bodies.length, 1);
  assert.ok(!('reasoning_effort' in bodies[0]) && !('reasoning' in bodies[0]) && !('thinking' in bodies[0]));
  agent.state.thinkingLevel = 'high';
  await agent.prompt('Synthetic request');
  assert.equal(bodies.length, 1);
  assert.equal(agent.state.messages.at(-1).errorCode, 'reasoning_unsupported');
  agent.dispose(); await runtime.close();
});

test('ChatGPT levels come only from the account catalog’s supported_reasoning_levels', () => {
  const [thinker, switchable, plain, malformed, strings] = catalogModels({ models: [
    { slug: 'thinker', display_name: 'Thinker', visibility: 'list', default_reasoning_level: 'medium',
      supported_reasoning_levels: [{ effort: 'low', description: 'Fast' }, { effort: 'medium' }, { effort: 'high' }, { effort: 'xhigh' }, { effort: 'ultra' }] },
    { slug: 'switchable', display_name: 'Switchable', visibility: 'list', supported_reasoning_levels: [{ effort: 'none' }, { effort: 'low' }, { effort: 'high' }] },
    { slug: 'plain', display_name: 'Plain', visibility: 'list' },
    { slug: 'malformed', display_name: 'Malformed', visibility: 'list', supported_reasoning_levels: 'high' },
    { slug: 'strings', display_name: 'Strings', visibility: 'list', supported_reasoning_levels: ['low', 'high'] }] });
  assert.deepEqual([thinker, switchable, plain, malformed, strings].map(getSupportedThinkingLevels),
    [['low', 'medium', 'high', 'xhigh'], ['off', 'low', 'high'], ['off'], ['off'], ['off']]);
  assert.deepEqual([thinker.reasoning, plain.reasoning], [true, false]);
  assert.equal(switchable.thinkingLevelMap.off, 'none');
  // The request body carries only an advertised effort, never a summary request.
  const names = new Set();
  assert.deepEqual(chatgptPayload({ input: [], reasoning: { effort: 'high', summary: 'auto' } }, thinker, names),
    { model: 'thinker', input: [], store: false, stream: true, reasoning: { effort: 'high' }, include: ['reasoning.encrypted_content'] });
  assert.deepEqual(chatgptPayload({ input: [], reasoning: { effort: 'none' } }, switchable, names),
    { model: 'switchable', input: [], store: false, stream: true, reasoning: { effort: 'none' } });
  assert.deepEqual(chatgptPayload({ input: [] }, plain, names), { model: 'plain', input: [], store: false, stream: true });
  for (const [params, model] of [[{ input: [], reasoning: { effort: 'max' } }, thinker], [{ input: [], reasoning: { effort: 'none' } }, thinker],
    [{ input: [], reasoning: { effort: 'low' } }, plain], [{ input: [], reasoning: { effort: { value: 'high' } } }, thinker]]) {
    assert.throws(() => chatgptPayload(params, model, names), error => error.code === 'reasoning_unsupported');
  }
});

test('ChatGPT: the conversation’s level reaches the request, stays fixed through a tool turn, and the reasoning item goes back encrypted', async () => {
  const payloads = [];
  let agent;
  const auth = { subscribe: () => () => {}, getProfileEpoch: () => 1,
    getRequestAuth: async () => ({ accessToken: 'FAKE', epoch: 1, generation: 1 }),
    snapshot: () => ({ activeProfileId: 'test', profiles: [{ id: 'test', state: 'connected' }] }) };
  const runtime = new ModelRuntime({ connectionVault: temporaryVault(), auth, browser: { async request(op) {
    if (op === 'capture') return 'document';
    // Even a direct change while the run waits on a tool does not reach its next request.
    if (op === 'read') { agent.state.thinkingLevel = 'low'; return { title: 'Fixture', url: 'https://example.com/', text: 'PAGE' }; }
  } }, chatgptFetch: async (url, init) => {
    if (url.endsWith('/models')) return Response.json({ models: [
      { slug: 'thinker', display_name: 'Thinker', visibility: 'list', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }] },
      { slug: 'switchable', display_name: 'Switchable', visibility: 'list', supported_reasoning_levels: [{ effort: 'none' }, { effort: 'high' }] },
      { slug: 'plain', display_name: 'Plain', visibility: 'list' }] });
    const payload = JSON.parse(init.body); payloads.push(payload);
    const tool = payload.model === 'thinker' && payloads.filter(item => item.model === 'thinker').length === 1;
    const reasoning = { type: 'reasoning', id: 'rs_test', summary: [], encrypted_content: 'ENCRYPTED_REASONING' };
    const item = tool ? { type: 'function_call', id: 'fc_test', call_id: 'call_test', name: 'read_current_page', namespace: 'beside', arguments: '{}' }
      : { type: 'message', id: 'msg_test', role: 'assistant', content: [{ type: 'output_text', text: 'Done', annotations: [] }] };
    const events = [{ type: 'response.created', response: { id: 'resp', status: 'in_progress' } },
      ...(tool ? [{ type: 'response.output_item.added', output_index: 0, item: { ...reasoning, encrypted_content: undefined } }, { type: 'response.output_item.done', output_index: 0, item: reasoning }] : []),
      { type: 'response.output_item.added', output_index: tool ? 1 : 0, item: { ...item, ...(tool ? { arguments: '' } : { content: [] }) } },
      ...(tool ? [{ type: 'response.function_call_arguments.delta', output_index: 1, delta: '{}' }] : [
        { type: 'response.content_part.added', output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
        { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'Done' }]),
      { type: 'response.output_item.done', output_index: tool ? 1 : 0, item },
      { type: 'response.completed', response: { id: 'resp', status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }];
    return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
  } });
  await runtime.refreshChatGPTModels();
  assert.deepEqual(runtime.catalog().filter(model => model.provider === 'beside-chatgpt').map(model => model.thinkingLevels),
    [['low', 'medium', 'high'], ['off', 'high'], ['off']]);
  const chat = id => runtime.createAgent({ model: { provider: 'beside-chatgpt', id, profileId: 'test' }, messages: [], sessionId: 'chatgpt-' + id });
  agent = chat('thinker');
  agent.state.thinkingLevel = 'high';
  await agent.beginBrowserTurn('window');
  await agent.prompt('Read the current page');
  agent.endBrowserTurn();
  assert.equal(payloads.length, 2);
  assert.deepEqual(payloads.map(payload => payload.reasoning), [{ effort: 'high' }, { effort: 'high' }]);
  assert.deepEqual(payloads[1].include, ['reasoning.encrypted_content']);
  assert.deepEqual(Object.keys(payloads[0]).sort(), ['include', 'input', 'model', 'reasoning', 'store', 'stream', 'tools']);
  // store:false: the earlier reasoning item goes back with its encrypted content.
  assert.ok(payloads[1].input.some(item => item.type === 'reasoning' && item.encrypted_content === 'ENCRYPTED_REASONING'));
  assert.equal(agent.state.messages.at(-1).stopReason, 'stop');
  // The change made during the run is what the next run uses.
  await agent.prompt('Again');
  assert.deepEqual(payloads[2].reasoning, { effort: 'low' });
  agent.dispose();
  // Off is sent as none only where the account lists none; elsewhere nothing is sent.
  const switchable = chat('switchable'); await switchable.prompt('Off'); switchable.dispose();
  assert.deepEqual([payloads[3].reasoning, payloads[3].include], [{ effort: 'none' }, undefined]);
  const plain = chat('plain'); await plain.prompt('Plain');
  assert.ok(!('reasoning' in payloads[4]) && !('include' in payloads[4]));
  // An unlisted level is refused before any request.
  plain.state.thinkingLevel = 'high'; await plain.prompt('Refused');
  const thinker = chat('thinker'); thinker.state.thinkingLevel = 'xhigh'; await thinker.prompt('Refused');
  assert.equal(payloads.length, 5);
  assert.deepEqual([plain.state.messages.at(-1).errorCode, thinker.state.messages.at(-1).errorCode], ['reasoning_unsupported', 'reasoning_unsupported']);
  plain.dispose(); thinker.dispose();
});

test('a model change is checked without a request: usable now, its levels and image input, a known size limit, and what of the history it cannot take', async () => {
  const auth = { subscribe: () => () => {}, getProfileEpoch: () => 1, getRequestAuth: async () => ({ accessToken: 'FAKE', epoch: 1, generation: 1 }), async close() {},
    snapshot: () => ({ activeProfileId: 'profile-a', profiles: [{ id: 'profile-a', state: 'connected' }] }) };
  const runtime = new ModelRuntime({ connectionVault: temporaryVault(), auth, chatgptFetch: async () => Response.json({ models: [{ slug: 'chat-model', display_name: 'Chat', visibility: 'list',
    supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }] }, { slug: 'listed-model', display_name: 'Listed', visibility: 'list', context_window: 272000 },
    { slug: 'odd-model', display_name: 'Odd', visibility: 'list', context_window: '272000' }] }) });
  const original = runtime.models.getProvider('openai'), gpt = runtime.models.getModel('openai', 'gpt-5.4');
  runtime.models.setProvider({ ...original, getModels: () => [gpt, { ...gpt, id: 'tiny', name: 'Tiny', contextWindow: 8000 }] });
  await runtime.setKey('openai', 'FAKE_EXPLICIT_KEY');
  await runtime.refreshChatGPTModels();
  const local = await runtime.connections.addLocal({ baseUrl: 'http://127.0.0.1:9/v1', modelId: 'local-model' });
  const signed = (provider, api, model, extra = {}) => ({ role: 'assistant', provider, api, model, stopReason: 'stop',
    content: [{ type: 'thinking', thinking: '', thinkingSignature: '{"type":"reasoning","encrypted_content":"X"}' }, { type: 'text', text: 'ok' }], ...extra });
  const history = [
    { role: 'user', content: [{ type: 'text', text: 'look' }], files: [{ id: 'a'.repeat(32), name: 'a.png', kind: 'image' }, { id: 'b'.repeat(32), name: 'n.txt', kind: 'text' }] },
    signed('openai', 'openai-responses', 'gpt-5.4'),
    { role: 'toolResult', toolCallId: 'c', toolName: 't', content: [{ type: 'image', data: 'AA==', mimeType: 'image/png' }] },
    // pi never sends a failed answer again, and a local server's reasoning is plain text.
    signed('openai', 'openai-responses', 'gpt-5.4', { stopReason: 'error' }),
    { role: 'assistant', provider: 'beside-local', api: 'openai-completions', model: 'local-model', stopReason: 'stop', content: [{ type: 'thinking', thinking: 'plain', thinkingSignature: 'reasoning_content' }] },
    signed('beside-chatgpt', 'openai-responses', 'chat-model', { profileId: 'profile-other' }),
    signed('beside-chatgpt', 'openai-responses', 'chat-model', { profileId: 'profile-a' }),
  ];
  const own = runtime.modelInfo({ provider: 'openai', id: 'gpt-5.4' }, history);
  assert.deepEqual([own.images, own.omitted], [true, { images: 0, reasoning: 2 }]);
  assert.equal(gpt.contextWindow, 1050000); assert.equal(own.contextLimit, 922000); assert.ok(own.levels.includes('high'));
  // A small window keeps a quarter of itself for the answer.
  assert.equal(runtime.modelInfo({ provider: 'openai', id: 'tiny' }, []).contextLimit, 6000);
  const toLocal = runtime.modelInfo({ provider: 'beside-local', id: local }, history);
  assert.deepEqual(toLocal, { levels: ['off'], images: false, contextLimit: null, omitted: { images: 2, reasoning: 3 } });
  // Another account's answer is not this account's own; this account's is.
  const toChat = runtime.modelInfo({ provider: 'beside-chatgpt', id: 'chat-model', profileId: 'profile-a' }, history);
  assert.deepEqual([toChat.contextLimit, toChat.omitted.reasoning, toChat.levels], [null, 2, ['low', 'high']]);
  // A ChatGPT model's limit only as its account's catalog lists it; never the local conversion value.
  assert.equal(runtime.modelInfo({ provider: 'beside-chatgpt', id: 'listed-model', profileId: 'profile-a' }, []).contextLimit, 272000 - 16384);
  assert.equal(runtime.contextLimit({ provider: 'beside-chatgpt', id: 'odd-model', profileId: 'profile-a' }), null);
  assert.deepEqual([runtime.contextLimit({ provider: 'beside-local', id: local }), runtime.contextLimit({ provider: 'openai', id: 'tiny' }),
    runtime.contextLimit({ provider: 'beside-local', id: 'gone' })], [null, 6000, null]);
  // The agent's check is about the model its request runs on.
  const running = runtime.createAgent({ model: { provider: 'openai', id: 'tiny' }, messages: [], sessionId: 'limit' });
  assert.deepEqual([running.contextLimit(), running.contextLimit({ provider: 'beside-local', id: local })], [6000, null]);
  await running.dispose();
  // Not usable now: no key, no such connection, an account not connected.
  for (const selection of [{ provider: 'anthropic', id: 'claude-sonnet-4-5' }, { provider: 'beside-local', id: 'gone' },
    { provider: 'beside-chatgpt', id: 'chat-model', profileId: 'profile-other' }]) assert.equal(runtime.modelInfo(selection, history), null);
  auth.snapshot = () => ({ activeProfileId: 'profile-a', profiles: [{ id: 'profile-a', state: 'reauth_required' }] });
  assert.equal(runtime.modelInfo({ provider: 'beside-chatgpt', id: 'chat-model', profileId: 'profile-a' }, history), null);
  await runtime.close();
});

test('a conversation’s agent changes model only between requests; checks can ask about the next model', async () => {
  const runtime = new ModelRuntime({ connectionVault: temporaryVault() });
  await runtime.setKey('openai', 'FAKE_EXPLICIT_KEY');
  const local = await runtime.connections.addLocal({ baseUrl: 'http://127.0.0.1:9/v1', modelId: 'local-model' });
  const agent = runtime.createAgent({ model: { provider: 'openai', id: 'gpt-5.4' }, messages: [], sessionId: 'switch' });
  const next = { provider: 'beside-local', id: local };
  assert.deepEqual([agent.acceptsImages(), agent.acceptsImages(next), agent.thinkingLevels(next)], [true, false, ['off']]);
  agent.state.isStreaming = true;
  assert.throws(() => agent.setModel(next), /request is running/);
  assert.deepEqual(agent.selection(), { provider: 'openai', id: 'gpt-5.4' });
  agent.state.isStreaming = false;
  agent.setModel(next);
  assert.deepEqual([agent.selection(), agent.state.model.api, agent.acceptsImages()], [next, 'openai-completions', false]);
  await agent.dispose(); await runtime.close();
});

test('unimplemented sign-in flows cannot be offered or accept keys even when pi has models', async () => {
  const runtime = new ModelRuntime({ connectionVault: temporaryVault() });
  for (const provider of ['amazon-bedrock', 'google-vertex', 'openai-codex']) {
    const { id } = runtime.models.getModels(provider)[0];
    assert.equal(runtime.catalog().some(m => m.provider === provider), false);
    assert.throws(() => runtime.setKey(provider, 'SYNTHETIC'), { code: 'connection_invalid' });
    assert.throws(() => runtime.resolve({ provider, id }));
    assert.equal(runtime.canDispatch({ provider, id }), false);
    const agent = runtime.createAgent({ model: { provider, id }, messages: [], sessionId: 'historic' });
    agent.setModel({ provider: 'openai', id: runtime.models.getModels('openai')[0].id });
    agent.dispose();
    await runtime.setKey(provider, '');
  }
  assert.equal(runtime.catalog().find(m => m.provider === 'opengateway' && m.id === 'amazon/ergo-1.0-ultrafast').tools, null);
  assert.equal(runtime.catalog().some(m => m.tools === true), true);
  await runtime.close();
});

test('ChatGPT never fabricates a window or output cap for unlisted account metadata', () => {
  const models = catalogModels({ models: [
    { slug: 'unknown', display_name: 'Unknown', visibility: 'list' },
    { slug: 'known', display_name: 'Known', visibility: 'list', context_window: 200000 },
  ] });
  assert.deepEqual(models.map(m => [m.contextWindow, m.maxTokens]), [[null, null], [200000, null]]);
});
