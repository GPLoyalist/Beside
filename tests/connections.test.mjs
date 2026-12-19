import { temporaryVault } from './connection-vault.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { brotliCompressSync } from 'node:zlib';
import { Connections, validateEndpoint } from '../src/connections.mjs';
import { ModelRuntime } from '../src/runtime.mjs';

function vault() {
  let saved = null;
  return { subscribe() { return () => {}; }, async load() { return structuredClone(saved); },
    async replace(value) { saved = structuredClone(value); }, async close() {} };
}
test('serialized Keychain updates survive restart and deletion without exposing secrets in snapshots', async () => {
  const storage = vault(), first = new Connections(storage); await first.init();
  await Promise.all([first.setKey('openai', 'FAKE_KEY'), first.setKey('anthropic', 'OTHER_KEY'), first.addLocal({ baseUrl: 'http://127.0.0.1:11434/v1', modelId: 'test', key: 'LOCAL_SECRET' })]);
  const second = new Connections(storage); await second.init();
  assert.equal(second.state.keys.openai, 'FAKE_KEY'); assert.equal(second.state.keys.anthropic, 'OTHER_KEY');
  assert.equal(second.state.local.length, 1);
  assert.ok(!JSON.stringify(second.snapshot()).includes('SECRET'));
  await second.setKey('openai', ''); await second.removeLocal(second.snapshot().local[0].id);
  const third = new Connections(storage); await third.init();
  assert.equal(third.state.keys.openai, undefined); assert.equal(third.state.local.length, 0);
});
test('unavailable or corrupt storage never falls back to memory or overwrites saved data', async () => {
  for (const saved of [{ version: 999 }, { version: 1, keys: {}, local: [{ id: 'bad' }] }]) {
    let writes = 0; const storage = vault(); storage.load = async () => saved; storage.replace = async () => { writes++; };
    const connections = new Connections(storage); await connections.init();
    await assert.rejects(connections.setKey('openai', 'SECRET'), { code: 'storage_unavailable' }); assert.equal(writes, 0);
  }
  const storage = vault(), connections = new Connections(storage); await connections.init();
  await connections.setKey('openai', 'OLD_SECRET'); storage.replace = async () => { throw new Error('denied'); };
  await assert.rejects(connections.setKey('openai', 'NEW_SECRET'), { code: 'storage_unavailable' });
  assert.deepEqual(connections.state.keys, {});
});
test('configured endpoints cannot carry credentials, queries, or non-HTTP schemes', () => {
  for (const endpoint of ['file:///tmp/model', 'https://user:pass@example.org/v1', 'http://localhost/v1?key=secret', 'http://localhost/v1#secret', 'http://local\\host/v1']) assert.throws(() => validateEndpoint(endpoint));
});

for (const [key, brotli] of [['', false], ['SYNTHETIC_LOCAL_KEY', false], ['', true]]) test(`configured local model completes through real pinned SDK (${brotli ? 'Brotli' : key ? 'key' : 'no key'})`, async t => {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    requests.push({ url: req.url, authorization: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString()) });
    res.writeHead(200, { 'Content-Type': 'text/event-stream', ...(brotli ? { 'Content-Encoding': 'br' } : {}) });
    const chunk = { id: 'synthetic', object: 'chat.completion.chunk', created: 1, model: 'actual-model', choices: [{ index: 0, delta: { role: 'assistant', content: 'Local OK' }, finish_reason: null }] };
    const body = `data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`;
    res.end(brotli ? brotliCompressSync(body) : body);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const runtime = new ModelRuntime({ connectionVault: temporaryVault() }); t.after(() => runtime.close());
  const id = await runtime.connections.addLocal({ baseUrl: `http://127.0.0.1:${server.address().port}/v1`, modelId: 'actual-model', key });
  const model = { provider: 'beside-local', id };
  const agent = runtime.createAgent({ model, messages: [], sessionId: 'synthetic-local-test' });
  await agent.prompt('Test only');
  assert.equal(requests.length, 1); assert.equal(requests[0].url, '/v1/chat/completions');
  assert.equal(requests[0].body.model, 'actual-model');
  assert.equal('max_tokens' in requests[0].body || 'max_completion_tokens' in requests[0].body, false);
  assert.equal(runtime.catalog().find(m => m.id === id).keyEntered, Boolean(key));
  assert.equal(runtime.canDispatch(model), true);
  assert.equal(runtime.resolve(model).cost, null);
  assert.equal(requests[0].authorization, key ? `Bearer ${key}` : undefined);
  assert.equal(agent.state.messages.at(-1).stopReason, 'stop');
  assert.equal(agent.state.messages.at(-1).content[0].text, 'Local OK');
  await runtime.connections.removeLocal(id); await agent.prompt('Must not dispatch');
  assert.equal(requests.length, 1); assert.equal(agent.state.messages.at(-1).stopReason, 'error');
});

test('a missing vault cannot accept credentials or local connections', async () => {
  const runtime = new ModelRuntime();
  await runtime.init();
  assert.equal(runtime.connections.snapshot().available, false);
  await assert.rejects(runtime.setKey('openai', 'SYNTHETIC'), { code: 'storage_unavailable' });
  await assert.rejects(runtime.connections.addLocal({ baseUrl: 'https://example.invalid', modelId: 'm' }), { code: 'storage_unavailable' });
  assert.deepEqual(runtime.connections.state.keys, {});
  await runtime.close();
});

test('legacy connections can be configured without changing the endpoint, key or conversation identity', async () => {
  const store = vault(), runtime = new ModelRuntime({ connectionVault: store });
  const initial = { baseUrl: 'https://example.invalid/v1', modelId: 'm', key: 'SYNTHETIC' };
  const id = await runtime.connections.addLocal(initial);
  const selection = { provider: 'beside-local', id };
  const before = await store.load();
  for (const options of [{ contextWindow: 0 }, { contextWindow: 8192, maxTokens: 8193 }, { maxTokens: 2.5 },
    { cost: { input: -2, output: 0 } }, { images: 1 }, { tools: 'true' }, { effort: ['unknown'] }, { effort: ['minimal'] }, { baseUrl: 'https://other.invalid' }]) {
    assert.throws(() => runtime.connections.configureLocal(id, options), { code: 'connection_invalid' });
  }
  assert.deepEqual(await store.load(), before);
  const options = { contextWindow: 131072, maxTokens: 8192, images: true, effort: ['low', 'high'], cost: { input: 0, output: 5 }, tools: false };
  await runtime.connections.configureLocal(id, options);
  const reopened = new ModelRuntime({ connectionVault: store });
  await reopened.init();
  assert.deepEqual(reopened.connections.state.local, [{ ...initial, id, options }]);
  assert.ok(!JSON.stringify(reopened.connections.snapshot()).includes('SYNTHETIC'));
  assert.equal(reopened.acceptsImages(selection), true);
  assert.deepEqual(reopened.thinkingLevels(selection), ['off', 'low', 'high']);
  assert.equal(reopened.contextLimit(selection), 131072 - 16384);
  assert.equal(reopened.resolve(selection).supportsTools, false);
  await reopened.connections.configureLocal(id, {});
  assert.equal(reopened.contextLimit(selection), null);
  assert.equal(reopened.resolve(selection).cost, null);
  await reopened.close(); await runtime.close();
});

test('long local conversations use server defaults or explicit limits and capabilities on the wire', async t => {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString()));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify({ id: 'reply', object: 'chat.completion.chunk', created: 1, model: 'm',
      choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } }) + '\n\ndata: [DONE]\n\n');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const runtime = new ModelRuntime({ connectionVault: temporaryVault(), browser: {} });
  const id = await runtime.connections.addLocal({ baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1', modelId: 'm' });
  const selection = { provider: 'beside-local', id };
  const agent = runtime.createAgent({ model: selection, messages: [], sessionId: 'long' });
  t.after(async () => { agent.dispose(); await runtime.close(); });
  await agent.prompt('x'.repeat(160000));
  assert.ok(requests[0].tools.length);
  assert.equal(agent.priceKnown(), false);
  assert.equal(agent.acceptsTabs(), true);
  assert.equal(requests[0].max_tokens, undefined);
  await runtime.connections.configureLocal(id, { contextWindow: 200000, maxTokens: 17000, tools: false,
    effort: ['high'], images: true, cost: { input: 1, output: 2 } });
  agent.setModel(selection); agent.state.thinkingLevel = 'high';
  await agent.prompt('go on');
  assert.equal(requests[1].max_tokens, 17000);
  assert.equal(requests[1].reasoning_effort, 'high');
  assert.equal(requests[1].tools, undefined);
  assert.equal(agent.state.tools.length, 0);
  assert.equal(agent.priceKnown(), true);
  assert.equal(agent.acceptsTabs(), false);
  assert.ok(Math.abs(agent.state.messages.at(-1).usage.cost.total - 0.00014) < 1e-10);
  await runtime.connections.configureLocal(id, {});
  agent.setModel(selection); agent.state.thinkingLevel = 'off';
  await agent.prompt('back');
  assert.ok(requests[2].tools.length);
  assert.equal(agent.priceKnown(), false);
  assert.equal(requests[2].max_tokens, undefined);
});
