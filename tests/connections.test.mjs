import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { brotliCompressSync } from 'node:zlib';
import { Connections, validateEndpoint } from '../src/connections.mjs';
import { ModelRuntime } from '../src/runtime.mjs';
import { KeychainVault } from '../src/auth/vault.mjs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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

test('native isolated connection record survives helper restart and is removed exactly', {
  skip: process.platform !== 'darwin' || process.env.BESIDE_NATIVE_VAULT_TEST !== '1',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'beside-connections-test-'));
  const lockPath = join(root, 'connections.lock');
  const first = new Connections(new KeychainVault({ lockPath }));
  try {
    await first.init(); assert.equal(first.available, true);
    await first.setKey('openai', 'SYNTHETIC_TEST_KEY');
    await first.addLocal({ baseUrl: 'http://127.0.0.1:11434/v1', modelId: 'test-only' });
  } finally { await first.close(); }
  const vault = new KeychainVault({ lockPath }), second = new Connections(vault);
  try {
    await second.init(); assert.equal(second.available, true);
    assert.equal(second.state.keys.openai, 'SYNTHETIC_TEST_KEY');
    assert.equal(second.snapshot().local[0].modelId, 'test-only');
  } finally { try { await vault.delete(); } finally { await second.close(); } }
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
  const runtime = new ModelRuntime(); t.after(() => runtime.close());
  const id = await runtime.connections.addLocal({ baseUrl: `http://127.0.0.1:${server.address().port}/v1`, modelId: 'actual-model', key });
  const model = { provider: 'beside-local', id };
  const agent = runtime.createAgent({ model, messages: [], sessionId: 'synthetic-local-test' });
  await agent.prompt('Test only');
  assert.equal(requests.length, 1); assert.equal(requests[0].url, '/v1/chat/completions');
  assert.equal(requests[0].body.model, 'actual-model');
  assert.equal(requests[0].authorization, key ? `Bearer ${key}` : undefined);
  assert.equal(agent.state.messages.at(-1).stopReason, 'stop');
  assert.equal(agent.state.messages.at(-1).content[0].text, 'Local OK');
  await runtime.connections.removeLocal(id); await agent.prompt('Must not dispatch');
  assert.equal(requests.length, 1); assert.equal(agent.state.messages.at(-1).stopReason, 'error');
});
