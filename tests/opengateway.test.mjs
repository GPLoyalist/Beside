import { temporaryVault } from './connection-vault.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { ModelRuntime } from '../src/runtime.mjs';
import catalog from '../src/providers/catalog.json' with { type: 'json' };

const OPENGATEWAY_PROVIDER = 'opengateway';
const OPENGATEWAY_BASE_URL = 'https://apis.opengateway.ai/v1';
const OPENGATEWAY_MODELS = catalog.providers.opengateway.models;

test('OpenGateway is a built-in OpenAI-compatible provider gated by an explicit key', async () => {
  const previous = process.env.OPENGATEWAY_API_KEY;
  process.env.OPENGATEWAY_API_KEY = 'FAKE_AMBIENT_KEY_NOT_TO_USE';
  const runtime = new ModelRuntime({ connectionVault: temporaryVault() });
  try {
    const listed = runtime.catalog().filter(model => model.provider === OPENGATEWAY_PROVIDER);
    assert.deepEqual(listed.map(model => model.id), OPENGATEWAY_MODELS.map(model => model.id));
    assert.ok(listed.every(model => model.keyEntered === false));
    assert.ok(listed.every(model => model.thinkingLevels.join(',') === 'off'));

    const selection = { provider: OPENGATEWAY_PROVIDER, id: 'deepseek/deepseek-v4.1-flash-eco' };
    const resolved = runtime.resolve(selection);
    assert.equal(resolved.baseUrl, OPENGATEWAY_BASE_URL);
    assert.equal(resolved.api, 'openai-completions');
    assert.equal(runtime.canDispatch(selection), false);
    assert.deepEqual([resolved.contextWindow, resolved.maxTokens, resolved.input], [1000000, 131072, ['text', 'image']]);
    const ergo = runtime.resolve({ provider: OPENGATEWAY_PROVIDER, id: 'amazon/ergo-1.0-ultrafast' });
    assert.deepEqual([ergo.contextWindow, ergo.maxTokens, ergo.input], [1000000, 65536, ['text']]);

    await runtime.setKey(OPENGATEWAY_PROVIDER, 'FAKE_EXPLICIT_KEY');
    assert.equal(runtime.catalog().find(model => model.provider === OPENGATEWAY_PROVIDER && model.id === selection.id).keyEntered, true);
    assert.equal(runtime.canDispatch(selection), true);

    await runtime.setKey(OPENGATEWAY_PROVIDER, '');
    assert.equal(runtime.canDispatch(selection), false);
  } finally {
    await runtime.close();
    if (previous === undefined) delete process.env.OPENGATEWAY_API_KEY;
    else process.env.OPENGATEWAY_API_KEY = previous;
  }
});

test('OpenGateway sends its prefixed model id and explicit key to chat completions', { timeout: 15000 }, async t => {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ url: req.url, authorization: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString()) });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const chunk = { id: 'x', object: 'chat.completion.chunk', created: 1, model: 'deepseek/deepseek-v4.1-flash-eco', choices: [{ index: 0, delta: { role: 'assistant', content: 'OpenGateway OK' }, finish_reason: null }] };
    res.write('data: ' + JSON.stringify(chunk) + '\n\n');
    chunk.choices = [{ index: 0, delta: {}, finish_reason: 'stop' }];
    res.end('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });

  const runtime = new ModelRuntime({ connectionVault: temporaryVault() });
  t.after(() => runtime.close());
  const provider = runtime.models.getProvider(OPENGATEWAY_PROVIDER);
  const id = 'deepseek/deepseek-v4.1-flash-eco';
  const model = runtime.models.getModel(OPENGATEWAY_PROVIDER, id);
  assert.ok(provider && model);
  runtime.models.setProvider({ ...provider, getModels: () => [{ ...model, baseUrl: `http://127.0.0.1:${server.address().port}/v1` }] });
  await runtime.setKey(OPENGATEWAY_PROVIDER, 'FAKE_EXPLICIT_KEY');

  const selection = { provider: OPENGATEWAY_PROVIDER, id };
  assert.deepEqual(runtime.thinkingLevels(selection), ['off']);
  const agent = runtime.createAgent({ model: selection, messages: [], sessionId: 'opengateway-wire' });
  await agent.prompt('Synthetic request; no user data');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, '/v1/chat/completions');
  assert.equal(requests[0].authorization, 'Bearer FAKE_EXPLICIT_KEY');
  assert.equal(requests[0].body.model, id);
  assert.ok(!('reasoning_effort' in requests[0].body) && !('reasoning' in requests[0].body) && !('thinking' in requests[0].body));
  assert.equal(agent.state.messages.at(-1).stopReason, 'stop');
  assert.equal(agent.state.messages.at(-1).content[0].text, 'OpenGateway OK');

  agent.state.thinkingLevel = 'high';
  await agent.prompt('Synthetic request must not dispatch a reasoning level');
  assert.equal(requests.length, 1);
  assert.equal(agent.state.messages.at(-1).errorCode, 'reasoning_unsupported');
  agent.dispose();
});
