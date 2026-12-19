import { temporaryVault } from './connection-vault.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

test('connection routes require auth, return no secret, and expose configured model selection', async t => {
  const app = createConversationServer({ runtime: new ModelRuntime({ connectionVault: temporaryVault() }), directory: mkdtempSync(join(tmpdir(), 'beside-connection-http-')) });
  const { origin, token } = await app.listen(0); t.after(() => app.close());
  assert.equal((await fetch(origin + '/api/connections')).status, 401);
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const saved = await fetch(origin + '/api/connections', { method: 'POST', headers,
    body: JSON.stringify({ baseUrl: 'http://127.0.0.1:11434/v1', modelId: 'test-model', key: 'SYNTHETIC_SECRET' }) });
  assert.equal(saved.status, 200); const state = await saved.json();
  assert.ok(!JSON.stringify(state).includes('SYNTHETIC_SECRET'));
  const models = await (await fetch(origin + '/api/models', { headers })).json();
  assert.ok(models.some(model => model.provider === 'beside-local' && model.id === state.local[0].id));
  const configure = state.local[0].id, options = { contextWindow: 120000, maxTokens: 9000, tools: false };
  const update = input => fetch(origin + '/api/connections', { method: 'POST', headers, body: JSON.stringify(input) });
  for (const extra of [{ remove: configure }, { baseUrl: 'http://127.0.0.1:9999/v1' }, { key: 'another' }]) {
    assert.equal((await update({ configure, options, ...extra })).status, 400);
  }
  const updated = await (await update({ configure, options })).json();
  assert.deepEqual(updated.local, [{ ...state.local[0], options }]);
  assert.ok(!JSON.stringify(updated).includes('SYNTHETIC_SECRET'));
  const removed = await fetch(origin + '/api/connections', { method: 'POST', headers, body: JSON.stringify({ remove: state.local[0].id }) });
  assert.equal((await removed.json()).local.length, 0);
});
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { createConversationServer } from '../src/server.mjs';
import { ModelRuntime } from '../src/runtime.mjs';
import { SessionStore } from '../src/store.mjs';
import { messageKey } from '../src/panel/message-format.mjs';

test('actual HTTP/WS service authenticates, creates history and rejects a model run without a key', { timeout: 15000 }, async t => {
  const app = createConversationServer({ runtime: new ModelRuntime({ connectionVault: temporaryVault() }), directory: mkdtempSync(join(tmpdir(), 'beside-server-')) });
  const { origin, token } = await app.listen(0);
  t.after(() => app.close());
  assert.equal((await fetch(origin + '/api/models')).status, 401);
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  assert.equal((await fetch(origin + '/api/models', { headers: { ...headers, Origin: 'https://invalid.example' } })).status, 403);
  const models = await (await fetch(origin + '/api/models', { headers })).json();
  const model = models.find(m => m.provider === 'openai');
  const created = await (await fetch(origin + '/api/sessions', { method: 'POST', headers, body: JSON.stringify({ model }) })).json();
  const socket = new WebSocket(origin.replace('http:', 'ws:') + '/agents/chat', { origin });
  t.after(() => socket.terminate());
  const packets = [];
  await new Promise((resolve, reject) => {
    socket.on('error', reject);
    socket.on('open', () => socket.send(JSON.stringify({ type: 'auth', token })));
    socket.on('message', data => {
      const packet = JSON.parse(data);
      packets.push(packet);
      if (packet.op === 'ready') socket.send(JSON.stringify({ type: 'subscribe', sessionId: created.id }));
      if (packet.op === 'snapshot') socket.send(JSON.stringify({ type: 'prompt', text: 'Synthetic missing-key check' }));
      if (packet.event?.type === 'run_end') resolve();
    });
  });
  assert.equal(packets.at(-1).event.status, 'errored');
  assert.ok(packets.some(p => p.op === 'snapshot'));
  const sessions = await (await fetch(origin + '/api/sessions', { headers })).json();
  assert.equal(sessions[0].status, 'errored');
  assert.equal(sessions[0].title, 'Synthetic missing-key check');
  assert.ok(!JSON.stringify(packets).includes(token));
});

test('file uploads are checked, held per window and conversation, and sent as stored content only', { timeout: 20000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'beside-files-http-'));
  const pdfReads = [];
  // Stands in for Firefox's reader: it opens the one-use URL like the hidden browser does.
  const browser = { async request(op, scope, args) {
    if (op === 'pdf-text') {
      const first = await fetch(args.url), second = await fetch(args.url);
      pdfReads.push({ scope, type: first.headers.get('content-type'), policy: first.headers.get('content-security-policy'), bytes: (await first.arrayBuffer()).byteLength, again: second.status });
      return { text: 'EXTRACTED_PDF_TEXT' };
    }
    return null;
  } };
  const app = createConversationServer({ directory, runtime: new ModelRuntime({ connectionVault: temporaryVault(), browser }) });
  const { origin, token } = await app.listen(0); t.after(() => app.close());
  const headers = { Authorization: `Bearer ${token}` };
  const upload = (name, data, { owner = 'new', context = 'window-a', type = '' } = {}) => fetch(origin + '/api/files?' + new URLSearchParams({ owner, context, name }),
    { method: 'POST', headers: { ...headers, 'Content-Type': type || 'application/octet-stream' }, body: data });
  assert.equal((await fetch(origin + '/api/files?owner=new&context=w&name=a.txt', { method: 'POST', body: 'x' })).status, 401);
  const bad = await upload('bad.txt', Buffer.from([0xff, 0xfe, 0x00]));
  assert.deepEqual([bad.status, (await bad.json()).code], [400, 'not_utf8']);
  const big = await upload('big.png', Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(5 * 1024 * 1024)]));
  assert.deepEqual([big.status, (await big.json()).code], [413, 'too_large']);
  assert.equal((await (await upload('x.txt', 'x', { owner: '0123abcd-0000-4000-8000-0123456789ab' })).json()).code, 'request_failed');
  const text = await (await upload('/Users/someone/notes.md', '# 비밀 아닌 본문 FILE_TEXT_MARKER')).json();
  assert.deepEqual([text.kind, text.name, 'text' in text], ['text', 'notes.md', false]);
  const pdf = await (await upload('paper.pdf', '%PDF-1.4\n%%EOF\n')).json();
  assert.deepEqual([pdf.kind, pdf.chars], ['pdf', 18]);
  assert.deepEqual(pdfReads, [{ scope: 'window-a', type: 'application/pdf', policy: null, bytes: 15, again: 404 }]);
  assert.equal((await fetch(origin + '/pdf/' + 'a'.repeat(64))).status, 404);
  const image = await (await upload('shot.png', Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'), { type: 'image/png' })).json();
  const foreign = await (await upload('other.txt', 'other window', { context: 'window-b' })).json();
  const models = await (await fetch(origin + '/api/models', { headers })).json();
  const vision = models.find(m => m.provider === 'openai' && m.images === true), textOnly = models.find(m => m.images === false && m.provider !== 'beside-local');
  assert.ok(vision && textOnly);
  const create = async model => (await (await fetch(origin + '/api/sessions', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ model }) })).json()).id;
  const connect = async (context, sessionId) => {
    const socket = new WebSocket(origin.replace('http:', 'ws:') + '/agents/chat', { origin }), packets = [];
    t.after(() => socket.terminate());
    await new Promise((resolve, reject) => {
      socket.on('error', reject);
      socket.on('open', () => socket.send(JSON.stringify({ type: 'auth', token, context })));
      socket.on('message', data => { const packet = JSON.parse(data); packets.push(packet);
        if (packet.op === 'ready') socket.send(JSON.stringify({ type: 'subscribe', sessionId }));
        if (packet.op === 'snapshot') resolve(); });
    });
    const next = test => new Promise(resolve => { const check = () => { const found = packets.find(test); if (found) resolve(found); else setTimeout(check, 10); }; check(); });
    return { send: data => socket.send(JSON.stringify(data)), next };
  };
  // A text-only model refuses images instead of silently dropping them.
  const plain = await connect('window-a', await create(textOnly));
  plain.send({ type: 'prompt', text: '이미지 봐줘', files: [image.id] });
  assert.equal((await plain.next(p => p.op === 'error')).code, 'images_unsupported');
  // Another window's file is not this window's to send.
  const sessionId = await create(vision), chat = await connect('window-a', sessionId);
  chat.send({ type: 'prompt', text: '파일 요약', files: [foreign.id] });
  assert.equal((await chat.next(p => p.op === 'error')).code, 'file_unavailable');
  chat.send({ type: 'prompt', text: '', files: [text.id, pdf.id, image.id] });
  await chat.next(p => p.event?.type === 'run_end');
  const transcript = readFileSync(join(directory, sessionId + '.jsonl'), 'utf8');
  const user = transcript.split('\n').filter(Boolean).map(line => JSON.parse(line)).find(message => message.role === 'user');
  assert.deepEqual(user.files.map(file => [file.kind, file.name]), [['text', 'notes.md'], ['pdf', 'paper.pdf'], ['image', 'shot.png']]);
  assert.deepEqual(user.content, []);
  assert.ok(!transcript.includes('FILE_TEXT_MARKER') && !transcript.includes('EXTRACTED_PDF_TEXT') && !transcript.includes('iVBOR'));
  // Each file is spent by the message that sent it.
  chat.send({ type: 'prompt', text: '다시', files: [text.id] });
  assert.equal((await chat.next(p => p.op === 'error')).code, 'file_unavailable');
  const served = await fetch(origin + `/api/sessions/${sessionId}/files/${image.id}`, { headers });
  assert.deepEqual([served.status, served.headers.get('content-type'), (await served.arrayBuffer()).byteLength], [200, 'image/png', 16]);
  assert.equal((await fetch(origin + `/api/sessions/${sessionId}/files/${image.id}`)).status, 401);
  assert.equal((await fetch(origin + `/api/sessions/${sessionId}/files/${text.id}`, { headers })).status, 404);
  assert.equal((await fetch(origin + `/api/sessions/${sessionId}/files/..%2F..%2Fsessions.sqlite`, { headers })).status, 404);
});

test('a question edited over the socket is applied once, for its revision, and the model sees only the earlier history', { timeout: 20000 }, async t => {
  // A local OpenAI-compatible server records what each request contains.
  const requests = [];
  const model = createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    requests.push(body.messages.map(message => typeof message.content === 'string' ? message.content : JSON.stringify(message.content)).join('\n'));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const chunk = { id: 'x', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta: { content: 'ANSWER_' + requests.length }, finish_reason: null }] };
    res.write('data: ' + JSON.stringify(chunk) + '\n\n');
    chunk.choices = [{ index: 0, delta: {}, finish_reason: 'stop' }];
    res.end('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n');
  });
  await new Promise(resolve => model.listen(0, '127.0.0.1', resolve));
  t.after(() => { model.closeAllConnections(); model.close(); });
  const directory = mkdtempSync(join(tmpdir(), 'beside-edit-http-'));
  const app = createConversationServer({ directory, runtime: new ModelRuntime({ connectionVault: temporaryVault() }) });
  const { origin, token } = await app.listen(0); t.after(() => app.close());
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const local = await (await fetch(origin + '/api/connections', { method: 'POST', headers,
    body: JSON.stringify({ baseUrl: `http://127.0.0.1:${model.address().port}/v1`, modelId: 'fixture', key: '' }) })).json();
  const sessionId = (await (await fetch(origin + '/api/sessions', { method: 'POST', headers,
    body: JSON.stringify({ model: { provider: 'beside-local', id: local.local[0].id } }) })).json()).id;
  const open = async () => {
    const socket = new WebSocket(origin.replace('http:', 'ws:') + '/agents/chat', { origin }), packets = [];
    t.after(() => socket.terminate());
    await new Promise((resolve, reject) => {
      socket.on('error', reject);
      socket.on('open', () => socket.send(JSON.stringify({ type: 'auth', token, context: 'window' })));
      socket.on('message', data => { const packet = JSON.parse(data); packets.push(packet);
        if (packet.op === 'ready') socket.send(JSON.stringify({ type: 'subscribe', sessionId }));
        if (packet.op === 'snapshot') resolve(); });
    });
    const next = (test, from = 0) => new Promise(resolve => { const check = () => { const found = packets.slice(from).find(test); if (found) resolve(found); else setTimeout(check, 10); }; check(); });
    return { packets, send: data => socket.send(JSON.stringify(data)), next };
  };
  const chat = await open();
  const ended = async () => { const from = chat.packets.length; await chat.next(p => p.event?.type === 'run_end', from); };
  chat.send({ type: 'prompt', text: 'FIRST_QUESTION' }); await ended();
  chat.send({ type: 'prompt', text: 'SECOND_QUESTION' }); await ended();
  assert.equal(chat.packets.find(p => p.op === 'snapshot').session.revision, 0);
  // A second panel on the same conversation edits; the first panel's stale edit is refused.
  const other = await open();
  let from = other.packets.length;
  other.send({ type: 'edit', revision: 0, index: 0, text: 'EDITED_FIRST' });
  const revised = await other.next(p => p.event?.type === 'revised', from);
  assert.equal(revised.event.session.revision, 1); assert.deepEqual(revised.event.messages.map(m => m.role), ['user']);
  await other.next(p => p.event?.type === 'run_end', from);
  // The first panel saw the same switch.
  assert.ok(chat.packets.some(p => p.event?.type === 'revised'));
  from = chat.packets.length;
  chat.send({ type: 'edit', revision: 0, index: 2, text: 'STALE' });
  assert.equal((await chat.next(p => p.op === 'error', from)).code, 'stale_revision');
  assert.equal(requests.length, 3);
  assert.ok(requests[2].includes('EDITED_FIRST'));
  for (const dropped of ['FIRST_QUESTION', 'SECOND_QUESTION', 'ANSWER_1', 'ANSWER_2']) assert.ok(!requests[2].includes(dropped), dropped);
  const inspected = new (await import('../src/store.mjs')).SessionStore(directory);
  const transcript = inspected.messages(sessionId); inspected.close();
  assert.deepEqual(transcript.map(m => m.role), ['user', 'assistant']);
  assert.equal(transcript[1].content[0].text, 'ANSWER_3');
  // The replaced conversation stays recoverable beside it.
  const archived = readdirSync(join(directory, sessionId + '.history'));
  assert.equal(archived.length, 1);
  assert.ok(readFileSync(join(directory, sessionId + '.history', archived[0]), 'utf8').includes('SECOND_QUESTION'));
  // A fresh panel opens the edited conversation at its new revision.
  const reopened = await open();
  assert.equal(reopened.packets.find(p => p.op === 'snapshot').session.revision, 1);
});

test('an edit for a model that cannot send now is refused before history changes', { timeout: 15000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'beside-edit-refused-'));
  const app = createConversationServer({ directory, runtime: new ModelRuntime({ connectionVault: temporaryVault() }) });
  const { origin, token } = await app.listen(0); t.after(() => app.close());
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const models = await (await fetch(origin + '/api/models', { headers })).json();
  const created = await (await fetch(origin + '/api/sessions', { method: 'POST', headers, body: JSON.stringify({ model: models.find(m => m.provider === 'openai') }) })).json();
  const store = new (await import('../src/store.mjs')).SessionStore(directory);
  store.append(created.id, { role: 'user', content: 'KEEP_ME' }); store.close();
  const socket = new WebSocket(origin.replace('http:', 'ws:') + '/agents/chat', { origin }), packets = [];
  t.after(() => socket.terminate());
  await new Promise((resolve, reject) => {
    socket.on('error', reject);
    socket.on('open', () => socket.send(JSON.stringify({ type: 'auth', token, context: 'window' })));
    socket.on('message', data => { const packet = JSON.parse(data); packets.push(packet);
      if (packet.op === 'ready') socket.send(JSON.stringify({ type: 'subscribe', sessionId: created.id }));
      if (packet.op === 'snapshot') socket.send(JSON.stringify({ type: 'edit', revision: 0, index: 0, text: 'NEW' }));
      if (packet.op === 'error') resolve(); });
  });
  assert.equal(packets.at(-1).code, 'model_not_ready');
  assert.ok(readFileSync(join(directory, created.id + '.jsonl'), 'utf8').includes('KEEP_ME'));
  assert.equal(packets.find(p => p.op === 'snapshot').session.revision, 0);
});

test('compacting over the socket summarizes with the conversation’s model and shortens what later requests send', { timeout: 20000 }, async t => {
  const requests = [];
  const model = createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const wire = body.messages.map(message => typeof message.content === 'string' ? message.content : JSON.stringify(message.content)).join('\n');
    requests.push(wire);
    const text = wire.includes('context summarization assistant') ? '## Goal\n- UNIQUE_FACT_ALPHA 를 기억한다' : 'ANSWER_' + requests.length;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const chunk = { id: 'x', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta: { content: text }, finish_reason: null }] };
    res.write('data: ' + JSON.stringify(chunk) + '\n\n');
    chunk.choices = [{ index: 0, delta: {}, finish_reason: 'stop' }];
    res.end('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n');
  });
  await new Promise(resolve => model.listen(0, '127.0.0.1', resolve));
  t.after(() => { model.closeAllConnections(); model.close(); });
  const directory = mkdtempSync(join(tmpdir(), 'beside-compact-http-'));
  const app = createConversationServer({ directory, runtime: new ModelRuntime({ connectionVault: temporaryVault() }) });
  const { origin, token } = await app.listen(0); t.after(() => app.close());
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const local = await (await fetch(origin + '/api/connections', { method: 'POST', headers,
    body: JSON.stringify({ baseUrl: `http://127.0.0.1:${model.address().port}/v1`, modelId: 'fixture', key: '' }) })).json();
  const sessionId = (await (await fetch(origin + '/api/sessions', { method: 'POST', headers,
    body: JSON.stringify({ model: { provider: 'beside-local', id: local.local[0].id } }) })).json()).id;
  const open = async () => {
    const socket = new WebSocket(origin.replace('http:', 'ws:') + '/agents/chat', { origin }), packets = [];
    t.after(() => socket.terminate());
    await new Promise((resolve, reject) => {
      socket.on('error', reject);
      socket.on('open', () => socket.send(JSON.stringify({ type: 'auth', token, context: 'window' })));
      socket.on('message', data => { const packet = JSON.parse(data); packets.push(packet);
        if (packet.op === 'ready') socket.send(JSON.stringify({ type: 'subscribe', sessionId }));
        if (packet.op === 'snapshot') resolve(); });
    });
    const next = (test, from = 0) => new Promise(resolve => { const check = () => { const found = packets.slice(from).find(test); if (found) resolve(found); else setTimeout(check, 10); }; check(); });
    return { packets, send: data => socket.send(JSON.stringify(data)), next };
  };
  const chat = await open();
  const run = async text => { const from = chat.packets.length; chat.send({ type: 'prompt', text }); await chat.next(p => p.event?.type === 'run_end', from); };
  // Too short to be worth a summary: refused, nothing sent to the model.
  let from = chat.packets.length;
  chat.send({ type: 'compact', revision: 0 });
  assert.equal((await chat.next(p => p.op === 'error', from)).code, 'too_short');
  assert.equal(requests.length, 0);
  await run('UNIQUE_FACT_ALPHA 첫 질문 ' + 'x'.repeat(2400));
  await run('둘째 질문 ' + 'y'.repeat(2400));
  await run('RECENT_QUESTION');
  from = chat.packets.length;
  chat.send({ type: 'compact', revision: 0, instructions: '결정 위주' });
  const done = await chat.next(p => p.event?.type === 'compaction_end', from);
  assert.equal(done.event.ok, true);
  const summaryRequest = requests[3];
  assert.match(summaryRequest, /context summarization assistant/); assert.match(summaryRequest, /UNIQUE_FACT_ALPHA/); assert.match(summaryRequest, /focus on: 결정 위주/);
  await run('AFTER_COMPACTION');
  const after = requests[4];
  assert.match(after, /UNIQUE_FACT_ALPHA 를 기억한다/);
  assert.ok(after.includes('RECENT_QUESTION') && after.includes('AFTER_COMPACTION'));
  assert.ok(!after.includes('x'.repeat(100)) && !after.includes('y'.repeat(100)) && !after.includes('ANSWER_1'));
  assert.ok(after.length < requests[2].length / 2);
  // The transcript still holds every original message, then the compaction record.
  const inspected = new (await import('../src/store.mjs')).SessionStore(directory);
  const transcript = inspected.messages(sessionId); inspected.close();
  assert.deepEqual(transcript.map(m => m.role), ['user', 'assistant', 'user', 'assistant', 'user', 'assistant', 'compaction', 'user', 'assistant']);
  assert.ok(JSON.stringify(transcript[0].content).includes('UNIQUE_FACT_ALPHA'));
  assert.equal(transcript[6].firstKept, 4);
  // A panel that opens later sees the same records.
  const reopened = await open();
  const snapshot = reopened.packets.find(p => p.op === 'snapshot');
  assert.deepEqual(snapshot.messages.map(m => m.role), transcript.map(m => m.role)); assert.equal(snapshot.compacting, false);
});

// Automatic compaction over the socket: an API key's model from pi's catalog with
// a small fixture window (6,000 tokens: requests must stay under 4,500), answered
// by a local test server that gives pi's summary requests a fixed summary.
async function compactionApp(t) {
  const requests = [];
  const model = createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const wire = body.messages.map(message => typeof message.content === 'string' ? message.content : JSON.stringify(message.content)).join('\n');
    const summary = wire.includes('context summarization assistant');
    requests.push({ wire, roles: body.messages.map(message => message.role), body, summary });
    const text = summary ? '## Goal\n- UNIQUE_FACT_ALPHA 를 기억한다' : 'ANSWER_' + requests.length;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const chunk = { id: 'x', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta: { content: text }, finish_reason: null }] };
    res.write('data: ' + JSON.stringify(chunk) + '\n\n');
    chunk.choices = [{ index: 0, delta: {}, finish_reason: 'stop' }];
    res.end('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n');
  });
  await new Promise(resolve => model.listen(0, '127.0.0.1', resolve));
  t.after(() => { model.closeAllConnections(); model.close(); });
  const runtime = new ModelRuntime({ connectionVault: temporaryVault() }), provider = runtime.models.getProvider('groq'), base = provider.getModels()[0];
  runtime.models.setProvider({ ...provider, getModels: () => [{ ...base, id: 'fixture-small', name: 'Fixture small', api: 'openai-completions', reasoning: false,
    input: ['text'], baseUrl: `http://127.0.0.1:${model.address().port}/v1`, contextWindow: 6000, maxTokens: 1000 }] });
  await runtime.setKey('groq', 'FAKE_EXPLICIT_KEY');
  const directory = mkdtempSync(join(tmpdir(), 'beside-auto-compact-http-'));
  const app = createConversationServer({ directory, runtime });
  const { origin, token } = await app.listen(0); t.after(() => app.close());
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const create = async () => (await (await fetch(origin + '/api/sessions', { method: 'POST', headers,
    body: JSON.stringify({ model: { provider: 'groq', id: 'fixture-small' } }) })).json()).id;
  const open = async sessionId => {
    const socket = new WebSocket(origin.replace('http:', 'ws:') + '/agents/chat', { origin }), packets = [];
    t.after(() => socket.terminate());
    await new Promise((resolve, reject) => {
      socket.on('error', reject);
      socket.on('open', () => socket.send(JSON.stringify({ type: 'auth', token, context: 'window' })));
      socket.on('message', data => { const packet = JSON.parse(data); packets.push(packet);
        if (packet.op === 'ready') socket.send(JSON.stringify({ type: 'subscribe', sessionId }));
        if (packet.op === 'snapshot') resolve(); });
    });
    const next = (test, from = 0) => new Promise(resolve => { const check = () => { const found = packets.slice(from).find(test); if (found) resolve(found); else setTimeout(check, 10); }; check(); });
    const run = async text => { const from = packets.length; socket.send(JSON.stringify({ type: 'prompt', text })); return (await next(p => p.event?.type === 'run_end', from)).event.status; };
    return { packets, next, run };
  };
  const transcript = async sessionId => {
    const inspected = new (await import('../src/store.mjs')).SessionStore(directory);
    try { return inspected.messages(sessionId); } finally { inspected.close(); }
  };
  return { requests, create, open, transcript };
}

test('automatic compaction over the socket: a request past a small model limit sends the summary and the recent turns instead, and the conversation goes on', { timeout: 20000 }, async t => {
  const { requests, create, open, transcript: stored } = await compactionApp(t);
  const sessionId = await create();
  const chat = await open(sessionId), watcher = await open(sessionId);
  assert.equal(await chat.run('UNIQUE_FACT_ALPHA 첫 질문 ' + 'x'.repeat(7000)), 'idle');
  assert.equal(await chat.run('둘째 질문 ' + 'y'.repeat(7000)), 'idle');
  assert.equal(requests.length, 2);
  const from = watcher.packets.length;
  assert.equal(await chat.run('RECENT_QUESTION ' + 'z'.repeat(7000)), 'idle');
  // The third request would pass the limit: the summary request went first, then
  // the original request with the summary and its question only.
  assert.equal(requests.length, 4);
  assert.match(requests[2].wire, /context summarization assistant/); assert.match(requests[2].wire, /UNIQUE_FACT_ALPHA 첫 질문/);
  assert.ok(!requests[2].wire.includes('RECENT_QUESTION'));
  const shortened = requests[3].wire;
  assert.match(shortened, /UNIQUE_FACT_ALPHA 를 기억한다/); assert.ok(shortened.includes('RECENT_QUESTION') && shortened.includes('z'.repeat(100)));
  assert.ok(!shortened.includes('x'.repeat(100)) && !shortened.includes('y'.repeat(100)) && !shortened.includes('ANSWER_1'));
  assert.deepEqual(requests[3].roles, ['system', 'user', 'user']);
  assert.ok(shortened.length < requests[1].wire.length);
  // Every window saw it inside the running response, in order.
  const seen = watcher.packets.slice(from).map(p => p.event?.type).filter(type => ['run_start', 'auto_compaction_start', 'compacted', 'auto_compaction_end', 'run_end'].includes(type));
  assert.deepEqual(seen, ['run_start', 'auto_compaction_start', 'compacted', 'auto_compaction_end', 'run_end']);
  // The next question goes on from the summary without another one.
  assert.equal(await chat.run('AFTER_COMPACTION'), 'idle');
  assert.equal(requests.length, 5);
  assert.match(requests[4].wire, /UNIQUE_FACT_ALPHA 를 기억한다/); assert.ok(requests[4].wire.includes('ANSWER_4') && requests[4].wire.includes('AFTER_COMPACTION'));
  assert.ok(!requests[4].wire.includes('x'.repeat(100)));
  const transcript = await stored(sessionId);
  assert.deepEqual(transcript.map(m => m.role), ['user', 'assistant', 'user', 'assistant', 'user', 'compaction', 'assistant', 'user', 'assistant']);
  assert.deepEqual([transcript[5].auto, transcript[5].firstKept], [true, 4]);
  assert.ok(JSON.stringify(transcript[0].content).includes('UNIQUE_FACT_ALPHA 첫 질문'));
  const reopened = await open(sessionId);
  const snapshot = reopened.packets.find(p => p.op === 'snapshot');
  assert.deepEqual(snapshot.messages.map(m => m.role), transcript.map(m => m.role)); assert.equal(snapshot.autoCompacting, undefined);
});

test('automatic compaction over the socket: the system prompt the request carries decides it at the limit, and one still too large after the summary is not sent', { timeout: 20000 }, async t => {
  const { requests, create, open, transcript } = await compactionApp(t);
  const { requestTokens, contextMessages, summaryMessage } = await import('../src/compaction.mjs');
  const limit = 6000 - 1500;
  // Three conversations with the same two turns; the third question is sized from
  // what they hold. The system prompt's estimate is taken from the request itself.
  const turns = async () => {
    const id = await create(), chat = await open(id);
    assert.equal(await chat.run('UNIQUE_FACT_ALPHA 첫 질문 ' + 'x'.repeat(7000)), 'idle');
    assert.equal(await chat.run('둘째 질문 ' + 'y'.repeat(7000)), 'idle');
    return { id, chat, history: requestTokens({ messages: contextMessages(await transcript(id)) }) };
  };
  const question = tokens => 'RECENT_QUESTION ' + 'z'.repeat(4 * tokens - 'RECENT_QUESTION '.length);
  const at = await turns();
  // What the first request carried besides the messages: the instructions, no tools.
  const system = requests[0].body.messages[0];
  assert.deepEqual([system.role, typeof system.content, requests[0].body.tools?.length ?? 0], ['system', 'string', 0]);
  const instructions = Math.ceil(system.content.length / 4);
  assert.ok(instructions > 10);
  // Exactly at the limit with the instructions: sent whole, no summary.
  let count = requests.length;
  assert.equal(await at.chat.run(question(limit - instructions - at.history)), 'idle');
  assert.deepEqual(requests.slice(count).map(request => [request.summary, request.roles.length]), [[false, 6]]);
  // One token more, which the messages alone would not reach: summarized, then sent short.
  const over = await turns();
  count = requests.length;
  assert.equal(await over.chat.run(question(limit + 1 - instructions - over.history)), 'idle');
  assert.deepEqual(requests.slice(count).map(request => [request.summary, request.roles]), [[true, ['system', 'user']], [false, ['system', 'user', 'user']]]);
  assert.equal(requests.at(-1).body.messages[0].content, system.content);
  const record = (await transcript(over.id)).find(m => m.role === 'compaction');
  assert.equal(record.auto, true);
  // A question that fits beside the summary but not with the instructions too: summarized, nothing else sent.
  const summary = requestTokens({ messages: [summaryMessage(record)] });
  const large = await turns();
  count = requests.length;
  assert.equal(await large.chat.run(question(limit + 1 - instructions - summary)), 'errored');
  assert.deepEqual(requests.slice(count).map(request => request.summary), [true]);
  let messages = await transcript(large.id);
  assert.deepEqual(messages.slice(4).map(m => m.role), ['user', 'compaction', 'assistant']);
  assert.deepEqual([messages.at(-1).errorCode, messages.at(-1).contextFull], ['context_full', { reason: 'still_too_large', afterSteps: false }]);
  assert.ok(JSON.stringify(messages[4].content).includes('RECENT_QUESTION'));
  // The question stays in the conversation; a short one after it summarizes it and goes on.
  count = requests.length;
  assert.equal(await large.chat.run('SHORT_AFTER'), 'idle');
  assert.deepEqual(requests.slice(count).map(request => [request.summary, request.roles]), [[true, ['system', 'user']], [false, ['system', 'user', 'user']]]);
  assert.match(requests.at(-1).wire, /SHORT_AFTER/); assert.ok(!requests.at(-1).wire.includes('z'.repeat(100)));
  messages = await transcript(large.id);
  assert.deepEqual(messages.slice(4).map(m => m.role), ['user', 'compaction', 'assistant', 'user', 'compaction', 'assistant']);
});

test('a branch over the socket continues from its answer with the source’s files, and each side goes on alone', { timeout: 20000 }, async t => {
  const requests = [];
  const model = createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    requests.push(body.messages.map(message => typeof message.content === 'string' ? message.content : JSON.stringify(message.content)).join('\n'));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const chunk = { id: 'x', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta: { content: 'ANSWER_' + requests.length }, finish_reason: null }] };
    res.write('data: ' + JSON.stringify(chunk) + '\n\n');
    chunk.choices = [{ index: 0, delta: {}, finish_reason: 'stop' }];
    res.end('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n');
  });
  await new Promise(resolve => model.listen(0, '127.0.0.1', resolve));
  t.after(() => { model.closeAllConnections(); model.close(); });
  const directory = mkdtempSync(join(tmpdir(), 'beside-branch-http-'));
  const app = createConversationServer({ directory, runtime: new ModelRuntime({ connectionVault: temporaryVault() }) });
  const { origin, token } = await app.listen(0); t.after(() => app.close());
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const local = await (await fetch(origin + '/api/connections', { method: 'POST', headers,
    body: JSON.stringify({ baseUrl: `http://127.0.0.1:${model.address().port}/v1`, modelId: 'fixture', key: '' }) })).json();
  const sourceId = (await (await fetch(origin + '/api/sessions', { method: 'POST', headers,
    body: JSON.stringify({ model: { provider: 'beside-local', id: local.local[0].id } }) })).json()).id;
  const file = await (await fetch(origin + '/api/files?' + new URLSearchParams({ owner: sourceId, context: 'window', name: 'notes.txt' }),
    { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'text/plain' }, body: 'FILE_BODY_MARKER' })).json();
  const open = async sessionId => {
    const socket = new WebSocket(origin.replace('http:', 'ws:') + '/agents/chat', { origin }), packets = [];
    t.after(() => socket.terminate());
    await new Promise((resolve, reject) => {
      socket.on('error', reject);
      socket.on('open', () => socket.send(JSON.stringify({ type: 'auth', token, context: 'window' })));
      socket.on('message', data => { const packet = JSON.parse(data); packets.push(packet);
        if (packet.op === 'ready') socket.send(JSON.stringify({ type: 'subscribe', sessionId }));
        if (packet.op === 'snapshot') resolve(); });
    });
    const next = (test, from = 0) => new Promise(resolve => { const check = () => { const found = packets.slice(from).find(test); if (found) resolve(found); else setTimeout(check, 10); }; check(); });
    const run = async (text, extra = {}) => { const from = packets.length; socket.send(JSON.stringify({ type: 'prompt', text, ...extra })); await next(p => p.event?.type === 'run_end', from); };
    return { packets, send: data => socket.send(JSON.stringify(data)), next, run };
  };
  const source = await open(sourceId);
  await source.run('FIRST_QUESTION', { files: [file.id] });
  await source.run('SECOND_QUESTION'); await source.run('THIRD_QUESTION');
  let from = source.packets.length;
  source.send({ type: 'branch', revision: 0, index: 1, requestId: 'request-0001' });
  const branched = await source.next(p => p.op === 'branched', from);
  assert.equal(branched.session.parent.id, sourceId);
  from = source.packets.length;
  source.send({ type: 'branch', revision: 0, index: 1, requestId: 'request-0001' });
  assert.equal((await source.next(p => p.op === 'branched', from)).session.id, branched.session.id);
  // Two panels of the same source share idempotence, not independent duplicate caches.
  const peer = await open(sourceId);
  peer.send({ type: 'branch', revision: 0, index: 1, requestId: 'request-0001' });
  assert.equal((await peer.next(p => p.op === 'branched')).session.id, branched.session.id);
  from = source.packets.length;
  source.send({ type: 'branch', revision: 0, index: 2, requestId: 'request-0002' });
  const refused = await source.next(p => p.op === 'error', from);
  assert.equal(refused.code, 'branch_unavailable');
  assert.deepEqual([refused.command, refused.requestId], ['branch', 'request-0002']);
  from = source.packets.length;
  source.send({ type: 'branch', revision: 3, index: 1, requestId: 'request-0003' });
  assert.equal((await source.next(p => p.op === 'error', from)).code, 'stale_revision');
  const sessions = await (await fetch(origin + '/api/sessions', { headers })).json();
  assert.equal(sessions.length, 2); assert.equal(sessions.find(item => item.id === branched.session.id).parent.id, sourceId);
  const child = await open(branched.session.id);
  const snapshot = child.packets.find(p => p.op === 'snapshot');
  assert.deepEqual(snapshot.messages.map(m => m.role), ['user', 'assistant', 'branch']);
  assert.equal(snapshot.messages[2].parent.id, sourceId);
  await child.run('BRANCH_QUESTION');
  const branchRequest = requests.at(-1);
  for (const kept of ['FIRST_QUESTION', 'FILE_BODY_MARKER', 'ANSWER_1', 'BRANCH_QUESTION']) assert.ok(branchRequest.includes(kept), kept);
  for (const dropped of ['SECOND_QUESTION', 'THIRD_QUESTION', 'ANSWER_2', 'ANSWER_3']) assert.ok(!branchRequest.includes(dropped), dropped);
  await source.run('SOURCE_FOLLOW_UP');
  const sourceRequest = requests.at(-1);
  assert.ok(sourceRequest.includes('THIRD_QUESTION') && sourceRequest.includes('FILE_BODY_MARKER') && !sourceRequest.includes('BRANCH_QUESTION'));
  const branchTranscript = readFileSync(join(directory, branched.session.id + '.jsonl'), 'utf8');
  assert.ok(!branchTranscript.includes('SECOND_QUESTION') && !branchTranscript.includes('SOURCE_FOLLOW_UP'));
  assert.deepEqual(readdirSync(join(directory, branched.session.id + '.files')), [file.id + '.txt']);
});

test('the service keeps a reasoning level per conversation: refused when unsupported, changed between requests, kept across edit, branch and restart', { timeout: 30000 }, async t => {
  // A loopback Responses endpoint for an API-key model records each request body.
  const bodies = [];
  let hold = null;
  const provider = createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    bodies.push(JSON.parse(Buffer.concat(chunks).toString()));
    const number = bodies.length;
    if (hold) await hold.promise;
    const item = { type: 'message', id: 'msg_' + number, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ANSWER_' + number, annotations: [] }] };
    const events = [{ type: 'response.created', response: { id: 'resp_' + number, status: 'in_progress' } },
      { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } },
      { type: 'response.content_part.added', output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
      { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'ANSWER_' + number },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id: 'resp_' + number, status: 'completed', output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }];
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
  });
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  t.after(() => { provider.closeAllConnections(); provider.close(); });
  const runtime = async () => {
    const result = new ModelRuntime({ connectionVault: temporaryVault() }), original = result.models.getProvider('openai');
    const model = { ...result.models.getModel('openai', 'gpt-5.4'), baseUrl: `http://127.0.0.1:${provider.address().port}/v1` };
    result.models.setProvider({ ...original, getModels: () => [model] });
    await result.setKey('openai', 'FAKE_EXPLICIT_KEY');
    return result;
  };
  const directory = mkdtempSync(join(tmpdir(), 'beside-reasoning-http-'));
  let app = createConversationServer({ directory, runtime: await runtime() });
  let { origin, token } = await app.listen(0);
  t.after(() => app.close());
  const create = async body => fetch(origin + '/api/sessions', { method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const model = { provider: 'openai', id: 'gpt-5.4' };
  const listed = (await (await fetch(origin + '/api/models', { headers: { Authorization: `Bearer ${token}` } })).json()).find(item => item.provider === 'openai' && item.id === 'gpt-5.4');
  assert.deepEqual(listed.thinkingLevels, ['off', 'low', 'medium', 'high', 'xhigh']);
  for (const thinkingLevel of ['max', 'turbo', 7]) {
    const refused = await create({ model, thinkingLevel });
    assert.deepEqual([refused.status, (await refused.json()).code], [400, 'reasoning_unsupported']);
  }
  assert.equal((await (await create({ model })).json()).thinkingLevel, null);
  const created = await (await create({ model, thinkingLevel: 'high' })).json();
  assert.equal(created.thinkingLevel, 'high');
  const open = async sessionId => {
    const socket = new WebSocket(origin.replace('http:', 'ws:') + '/agents/chat', { origin }), packets = [];
    t.after(() => socket.terminate());
    await new Promise((resolve, reject) => {
      socket.on('error', reject);
      socket.on('open', () => socket.send(JSON.stringify({ type: 'auth', token, context: 'window' })));
      socket.on('message', data => { const packet = JSON.parse(data); packets.push(packet);
        if (packet.op === 'ready') socket.send(JSON.stringify({ type: 'subscribe', sessionId }));
        if (packet.op === 'snapshot') resolve(); });
    });
    const next = (match, from = 0) => new Promise(resolve => { const check = () => { const found = packets.slice(from).find(match); if (found) resolve(found); else setTimeout(check, 10); }; check(); });
    return { packets, send: data => socket.send(JSON.stringify(data)), next, snapshot: () => packets.find(packet => packet.op === 'snapshot') };
  };
  const chat = await open(created.id), other = await open(created.id);
  assert.equal(chat.snapshot().session.thinkingLevel, 'high');
  const run = async text => { const from = chat.packets.length; chat.send({ type: 'prompt', text }); await chat.next(p => p.event?.type === 'run_end', from); };
  // A change while a request is in flight reaches every window and the next request only.
  let release; hold = { promise: new Promise(resolve => { release = resolve; }) };
  let from = chat.packets.length;
  chat.send({ type: 'prompt', text: 'FIRST' });
  await chat.next(p => p.event?.type === 'run_start', from);
  while (bodies.length < 1) await new Promise(resolve => setTimeout(resolve, 10));
  const otherFrom = other.packets.length;
  chat.send({ type: 'reasoning', level: 'low' });
  const changed = await other.next(p => p.event?.type === 'settings', otherFrom);
  assert.equal(changed.event.session.thinkingLevel, 'low');
  release(); hold = null;
  await chat.next(p => p.event?.type === 'run_end', from);
  // A level the model does not take is refused and changes nothing.
  from = chat.packets.length;
  chat.send({ type: 'reasoning', level: 'max' });
  const error = await chat.next(p => p.op === 'error', from);
  assert.deepEqual([error.command, error.code], ['reasoning', 'reasoning_unsupported']);
  await run('SECOND');
  // The edited question goes with the conversation's current level.
  from = chat.packets.length;
  chat.send({ type: 'edit', revision: 0, index: 2, text: 'SECOND_EDITED' });
  await chat.next(p => p.event?.type === 'run_end', from);
  assert.deepEqual(bodies.map(body => body.reasoning.effort), ['high', 'low', 'low']);
  // A branch takes the level with the model.
  from = chat.packets.length;
  chat.send({ type: 'branch', revision: 1, index: 3, requestId: 'reasoning-branch-1' });
  const branched = await chat.next(p => p.op === 'branched', from);
  assert.deepEqual([branched.session.thinkingLevel, branched.session.model], ['low', model]);
  // A restarted service opens and sends the stored level.
  await app.close();
  app = createConversationServer({ directory, runtime: await runtime() });
  ({ origin, token } = await app.listen(0));
  const reopened = await open(created.id);
  assert.equal(reopened.snapshot().session.thinkingLevel, 'low');
  from = reopened.packets.length;
  reopened.send({ type: 'prompt', text: 'AFTER_RESTART' });
  await reopened.next(p => p.event?.type === 'run_end', from);
  assert.equal(bodies.at(-1).reasoning.effort, 'low');
  assert.ok(bodies.at(-1).input.some(item => JSON.stringify(item).includes('SECOND_EDITED')));
});

test('the new-conversation reasoning default is stored apart from conversations, set by a pick or an accepted change, and kept across restart', { timeout: 30000 }, async t => {
  // Any model request would reach this loopback endpoint; none may.
  let modelRequests = 0;
  const provider = createServer((req, res) => { modelRequests++; res.writeHead(500); res.end(); });
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  t.after(() => { provider.closeAllConnections(); provider.close(); });
  const runtime = async () => {
    const result = new ModelRuntime({ connectionVault: temporaryVault() }), original = result.models.getProvider('openai');
    const model = { ...result.models.getModel('openai', 'gpt-5.4'), baseUrl: `http://127.0.0.1:${provider.address().port}/v1` };
    result.models.setProvider({ ...original, getModels: () => [model] });
    await result.setKey('openai', 'FAKE_EXPLICIT_KEY');
    return result;
  };
  const directory = mkdtempSync(join(tmpdir(), 'beside-reasoning-default-'));
  let app = createConversationServer({ directory, runtime: await runtime() });
  let { origin, token } = await app.listen(0);
  t.after(() => app.close());
  const request = (path, body) => fetch(origin + '/api/' + path, { method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const stored = async () => (await (await request('defaults')).json()).thinkingLevel;
  assert.equal((await fetch(origin + '/api/defaults')).status, 401);
  assert.equal(await stored(), null);
  // A draft pick is stored as it is; anything that is not a level is refused.
  assert.deepEqual(await (await request('defaults', { thinkingLevel: 'xhigh' })).json(), { thinkingLevel: 'xhigh' });
  for (const thinkingLevel of ['turbo', 7, null]) {
    const refused = await request('defaults', { thinkingLevel });
    assert.deepEqual([refused.status, (await refused.json()).code], [400, 'reasoning_unsupported']);
  }
  assert.equal(await stored(), 'xhigh');
  // Conversations keep their own level; the default never rewrites one.
  const model = { provider: 'openai', id: 'gpt-5.4' };
  const kept = await (await request('sessions', { model, thinkingLevel: 'low' })).json();
  const unset = await (await request('sessions', { model })).json();
  assert.deepEqual([kept.thinkingLevel, unset.thinkingLevel], ['low', null]);
  const open = async sessionId => {
    const socket = new WebSocket(origin.replace('http:', 'ws:') + '/agents/chat', { origin }), packets = [];
    t.after(() => socket.terminate());
    await new Promise((resolve, reject) => {
      socket.on('error', reject);
      socket.on('open', () => socket.send(JSON.stringify({ type: 'auth', token, context: 'window' })));
      socket.on('message', data => { const packet = JSON.parse(data); packets.push(packet);
        if (packet.op === 'ready') socket.send(JSON.stringify({ type: 'subscribe', sessionId }));
        if (packet.op === 'snapshot') resolve(); });
    });
    const next = (match, from = 0) => new Promise(resolve => { const check = () => { const found = packets.slice(from).find(match); if (found) resolve(found); else setTimeout(check, 10); }; check(); });
    return { packets, send: data => socket.send(JSON.stringify(data)), next, snapshot: () => packets.find(packet => packet.op === 'snapshot') };
  };
  const chat = await open(kept.id), other = await open(kept.id);
  assert.equal(chat.snapshot().session.thinkingLevel, 'low');
  // A refused change leaves the conversation and the default as they were.
  let from = chat.packets.length;
  chat.send({ type: 'reasoning', level: 'max', requestId: 'default-request-1' });
  const refused = await chat.next(p => p.op === 'error', from);
  assert.deepEqual([refused.command, refused.code, refused.requestId], ['reasoning', 'reasoning_unsupported', 'default-request-1']);
  assert.equal(await stored(), 'xhigh');
  // An accepted change is the conversation's and the default; both windows see whose it was.
  from = chat.packets.length; const otherFrom = other.packets.length;
  chat.send({ type: 'reasoning', level: 'high', requestId: 'default-request-2' });
  chat.send({ type: 'reasoning', level: 'medium', requestId: 'default-request-3' });
  await chat.next(p => p.event?.requestId === 'default-request-3', from);
  const seen = (await other.next(p => p.event?.requestId === 'default-request-3', otherFrom), other.packets.slice(otherFrom).filter(p => p.event?.type === 'settings'));
  assert.deepEqual(seen.map(p => [p.event.requestId, p.event.session.thinkingLevel]), [['default-request-2', 'high'], ['default-request-3', 'medium']]);
  assert.equal(await stored(), 'medium');
  // A later draft pick replaces it without touching any conversation.
  await request('defaults', { thinkingLevel: 'low' });
  const listed = Object.fromEntries((await (await request('sessions')).json()).map(item => [item.id, item.thinkingLevel]));
  assert.deepEqual([listed[kept.id], listed[unset.id]], ['medium', null]);
  // A restarted service starts from the same default.
  await app.close();
  app = createConversationServer({ directory, runtime: await runtime() });
  ({ origin, token } = await app.listen(0));
  assert.equal(await stored(), 'low');
  const reopened = await open(unset.id);
  assert.equal(reopened.snapshot().session.thinkingLevel, null);
  assert.equal(modelRequests, 0);
});

// Queue and Steer over the real service, pi loop and Responses wire: a loopback
// endpoint records every request body and can answer with tool calls.
async function followUpService(t, { answer, browser = null }) {
  const bodies = [];
  const provider = createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString()); bodies.push(body);
    const number = bodies.length, reply = await answer(number, body, req);
    if (!reply) return; // Held open until the client gives up.
    const items = reply.calls ? reply.calls.map(id => ({ type: 'function_call', id: 'fc_' + id, call_id: id, name: 'read_current_page', arguments: '{}' }))
      : [{ type: 'message', id: 'msg_' + number, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: reply.text, annotations: [] }] }];
    const events = [{ type: 'response.created', response: { id: 'resp_' + number, status: 'in_progress' } }];
    items.forEach((item, index) => events.push(
      { type: 'response.output_item.added', output_index: index, item: item.type === 'message' ? { ...item, content: [] } : { ...item, arguments: '' } },
      ...(item.type === 'message' ? [{ type: 'response.content_part.added', output_index: index, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
        { type: 'response.output_text.delta', output_index: index, content_index: 0, delta: reply.text }] : [{ type: 'response.function_call_arguments.delta', output_index: index, delta: '{}' }]),
      { type: 'response.output_item.done', output_index: index, item }));
    events.push({ type: 'response.completed', response: { id: 'resp_' + number, status: 'completed', output: items, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
  });
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  t.after(() => { provider.closeAllConnections(); provider.close(); });
  const runtime = async () => {
    const result = new ModelRuntime({ connectionVault: temporaryVault(), browser }), original = result.models.getProvider('openai');
    const model = { ...result.models.getModel('openai', 'gpt-5.4'), baseUrl: `http://127.0.0.1:${provider.address().port}/v1` };
    result.models.setProvider({ ...original, getModels: () => [model] });
    await result.setKey('openai', 'FAKE_EXPLICIT_KEY');
    return result;
  };
  const directory = mkdtempSync(join(tmpdir(), 'beside-follow-up-http-'));
  const service = { bodies, directory, app: null, origin: null, token: null };
  service.start = async () => {
    service.app = createConversationServer({ directory, runtime: await runtime() });
    Object.assign(service, await service.app.listen(0));
  };
  await service.start();
  t.after(() => service.app.close());
  service.request = (path, data) => fetch(service.origin + '/api/' + path, { method: data ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${service.token}`, ...(data ? { 'Content-Type': 'application/json' } : {}) }, ...(data ? { body: JSON.stringify(data) } : {}) });
  service.open = async (sessionId, context) => {
    const socket = new WebSocket(service.origin.replace('http:', 'ws:') + '/agents/chat', { origin: service.origin }), packets = [];
    t.after(() => socket.terminate());
    await new Promise((resolve, reject) => {
      socket.on('error', reject);
      socket.on('open', () => socket.send(JSON.stringify({ type: 'auth', token: service.token, context })));
      socket.on('message', data => { const packet = JSON.parse(data); packets.push(packet);
        if (packet.op === 'ready') socket.send(JSON.stringify({ type: 'subscribe', sessionId }));
        if (packet.op === 'snapshot') resolve(); });
    });
    const next = (match, from = 0) => new Promise(resolve => { const check = () => { const found = packets.slice(from).find(match); if (found) resolve(found); else setTimeout(check, 5); }; check(); });
    return { packets, socket, next, send: data => socket.send(JSON.stringify(data)), snapshot: () => packets.findLast(packet => packet.op === 'snapshot'),
      pending: () => packets.findLast(packet => packet.event?.type === 'pending')?.event };
  };
  return service;
}
const waitFor = async test => { for (let i = 0; i < 1000 && !test(); i++) await new Promise(resolve => setTimeout(resolve, 5)); assert.ok(test()); };
// A Responses input message (user items carry a role and no type), or a transcript record.
const inputText = item => item.role ? (typeof item.content === 'string' ? item.content : item.content.map(part => part.text || '').join('')) : '';

test('over the socket: a steer reaches the provider after both tool results, queued messages follow one per request, from either window', { timeout: 30000 }, async t => {
  let release; const browserCalls = [];
  const browser = { async request(op, scope, args) {
    browserCalls.push([op, scope, args ?? null]);
    if (op === 'capture') return 'scope-' + scope;
    if (op === 'read') { if (!release) await new Promise(resolve => { release = resolve; }); return { title: 'Fixture', url: 'https://example.com/', text: 'PAGE_TEXT' }; }
    if (op === 'attach-capture') return { scope: 'attached-1', pages: [{ name: 'Queued tab', host: 'example.org', url: 'https://example.org/', available: true }] };
    return null;
  } };
  const service = await followUpService(t, { browser, answer: number => number === 1 ? { calls: ['call_a', 'call_b'] } : { text: 'ANSWER_' + number } });
  const { id: sessionId } = await (await service.request('sessions', { model: { provider: 'openai', id: 'gpt-5.4' } })).json();
  const a = await service.open(sessionId, 'window-a'), b = await service.open(sessionId, 'window-b');
  a.send({ type: 'prompt', text: 'FIRST' });
  await waitFor(() => release);
  let from = a.packets.length;
  a.send({ type: 'steer', requestId: 'steer-socket-1', text: 'STEER_SOCKET' });
  assert.deepEqual((await a.next(p => p.op === 'accepted', from)).mode, 'steer');
  a.send({ type: 'queue', requestId: 'queue-socket-1', text: 'QUEUE_ONE' });
  from = b.packets.length;
  b.send({ type: 'queue', requestId: 'queue-socket-2', text: 'QUEUE_TWO', tabs: ['tab-ref-b'] });
  await b.next(p => p.op === 'accepted' && p.requestId === 'queue-socket-2', from);
  // A repeated request is answered again and kept once.
  from = b.packets.length;
  b.send({ type: 'queue', requestId: 'queue-socket-2', text: 'QUEUE_TWO', tabs: ['tab-ref-b'] });
  await b.next(p => p.op === 'accepted' && p.requestId === 'queue-socket-2', from);
  b.send({ type: 'steer', requestId: 'steer-tab-1', text: 'TAB', tabs: ['tab-ref-b'] });
  const refused = await b.next(p => p.op === 'error', from);
  assert.deepEqual([refused.command, refused.requestId, refused.code], ['steer', 'steer-tab-1', 'steer_tabs']);
  // Both windows see the same list, in order.
  for (const window of [a, b]) assert.deepEqual(window.pending().pending.map(item => [item.id, item.mode, item.tabs]),
    [['steer-socket-1', 'steer', 0], ['queue-socket-1', 'queue', 0], ['queue-socket-2', 'queue', 1]]);
  assert.equal(service.bodies.length, 1);
  release();
  await waitFor(() => service.bodies.length === 4 && b.pending()?.pending.length === 0);
  await a.next(p => p.event?.type === 'run_end' && a.packets.filter(q => q.event?.type === 'run_end').length === 3);
  // Both tool calls ran; the steer is the request after their results.
  assert.equal(browserCalls.filter(([op]) => op === 'read').length, 2);
  const second = service.bodies[1].input;
  const outputs = second.map((item, index) => item.type === 'function_call_output' ? index : -1).filter(index => index >= 0);
  assert.equal(outputs.length, 2);
  assert.equal(inputText(second.at(-1)), 'STEER_SOCKET');
  assert.ok(outputs.every(index => index < second.length - 1));
  // Each queued message is its own later request, sent once, in order.
  const lastUser = body => inputText(body.input.findLast(item => item.role === 'user'));
  assert.equal(lastUser(service.bodies[2]), 'QUEUE_ONE');
  assert.ok(lastUser(service.bodies[3]).startsWith('QUEUE_TWO'));
  assert.equal(service.bodies.filter(body => JSON.stringify(body).includes('QUEUE_TWO')).length, 1);
  // Its tab was read when its own request started, in the window that queued it.
  assert.deepEqual(browserCalls.find(([op]) => op === 'attach-capture'), ['attach-capture', 'window-b', { owner: sessionId, tabs: ['tab-ref-b'] }]);
  assert.match(lastUser(service.bodies[3]), /attached these open tabs[\s\S]*Queued tab/);
  // The IDs that tie a message to its request stay in Beside.
  assert.ok(!service.bodies.some(body => /steer-socket-1|queue-socket-/.test(JSON.stringify(body))));
  const inspected = new (await import('../src/store.mjs')).SessionStore(service.directory);
  const transcript = inspected.messages(sessionId); inspected.close();
  assert.deepEqual(transcript.filter(m => m.role === 'user').map(m => [inputText(m), m.delivery?.mode ?? null]),
    [['FIRST', null], ['STEER_SOCKET', 'steer'], ['QUEUE_ONE', 'queue'], ['QUEUE_TWO', 'queue']]);
  assert.deepEqual(transcript.map(m => m.role).slice(0, 6), ['user', 'assistant', 'toolResult', 'toolResult', 'user', 'assistant']);
});

test('over the socket: stop pauses the queue, a restart keeps it paused with its files, Resume sends it, and a removed one takes its file', { timeout: 30000 }, async t => {
  const service = await followUpService(t, { answer: async (number, _body, req) => {
    if (number === 1) { await new Promise(resolve => req.socket.once('close', resolve)); return null; }
    return { text: 'ANSWER_' + number };
  } });
  const { id: sessionId } = await (await service.request('sessions', { model: { provider: 'openai', id: 'gpt-5.4' } })).json();
  const upload = async (name, text) => (await (await fetch(service.origin + '/api/files?' + new URLSearchParams({ owner: sessionId, context: 'window-a', name }),
    { method: 'POST', headers: { Authorization: `Bearer ${service.token}`, 'Content-Type': 'text/plain' }, body: text })).json()).id;
  const a = await service.open(sessionId, 'window-a'), b = await service.open(sessionId, 'window-b');
  a.send({ type: 'prompt', text: 'FIRST' });
  await waitFor(() => service.bodies.length === 1);
  const kept = await upload('kept.txt', 'QUEUED_FILE_TEXT'), dropped = await upload('dropped.txt', 'DROPPED_FILE_TEXT');
  let from = a.packets.length;
  a.send({ type: 'queue', requestId: 'queue-file-1', text: 'WITH_FILE', files: [kept] });
  a.send({ type: 'queue', requestId: 'queue-drop-1', text: 'TO_REMOVE', files: [dropped] });
  await a.next(p => p.op === 'accepted' && p.requestId === 'queue-drop-1', from);
  // Files belong to the window that uploaded them.
  from = b.packets.length;
  b.send({ type: 'queue', requestId: 'queue-other-1', text: 'NOT_MINE', files: [kept] });
  assert.equal((await b.next(p => p.op === 'error', from)).code, 'file_unavailable');
  const stored = name => readdirSync(join(service.directory, sessionId + '.files')).filter(file => readFileSync(join(service.directory, sessionId + '.files', file), 'utf8').includes(name));
  assert.equal(stored('DROPPED_FILE_TEXT').length, 1);
  b.send({ type: 'pending', action: 'cancel', id: 'queue-drop-1' });
  await waitFor(() => a.pending()?.pending.length === 1);
  assert.equal(stored('DROPPED_FILE_TEXT').length, 0);
  from = a.packets.length;
  a.send({ type: 'interrupt' });
  assert.equal((await a.next(p => p.event?.type === 'run_end', from)).event.status, 'interrupted');
  await waitFor(() => a.pending()?.held === 'interrupted');
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(service.bodies.length, 1);
  // A restarted service shows the paused message and sends nothing on its own.
  await service.app.close(); await service.start();
  const reopened = await service.open(sessionId, 'window-c');
  assert.deepEqual([reopened.snapshot().held, reopened.snapshot().pending.map(item => [item.id, item.files.map(file => file.name)])], ['restart', [['queue-file-1', ['kept.txt']]]]);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(service.bodies.length, 1);
  from = reopened.packets.length;
  reopened.send({ type: 'pending', action: 'resume' });
  await reopened.next(p => p.event?.type === 'run_end', from);
  assert.equal(service.bodies.length, 2);
  const sent = JSON.stringify(service.bodies[1].input);
  assert.ok(sent.includes('WITH_FILE') && sent.includes('QUEUED_FILE_TEXT') && !sent.includes('DROPPED_FILE_TEXT'));
  assert.deepEqual([reopened.pending().pending, reopened.pending().held], [[], null]);
  // Resuming again, or asking for a removed one, sends nothing more.
  from = reopened.packets.length;
  reopened.send({ type: 'pending', action: 'resume' });
  reopened.send({ type: 'pending', action: 'cancel', id: 'queue-file-1' });
  assert.equal((await reopened.next(p => p.op === 'error', from)).code, 'pending_gone');
  assert.equal(service.bodies.length, 2);
});

test('the follow-up behavior is a stored setting: queue by default, steer when chosen, anything else refused', { timeout: 15000 }, async t => {
  const service = await followUpService(t, { answer: () => ({ text: 'UNUSED' }) });
  assert.equal((await (await service.request('defaults')).json()).followUp, 'queue');
  assert.deepEqual(await (await service.request('defaults', { followUp: 'steer' })).json(), { followUp: 'steer' });
  assert.equal((await service.request('defaults', { followUp: 'interrupt' })).status, 400);
  await service.app.close(); await service.start();
  assert.deepEqual(await (await service.request('defaults')).json(), { thinkingLevel: null, followUp: 'steer' });
  assert.equal(service.bodies.length, 0);
});

// Aside's model change in a conversation, with the real runtime and local
// servers for each kind of model: an API key model (OpenAI Responses), a local
// connection (Completions) and a ChatGPT account catalog with two accounts.
// Every request body is kept; nothing leaves the machine.
async function modelService(t, { api = n => ({ text: 'API_' + n }), browser = null } = {}) {
  const bodies = { api: [], local: [], chatgpt: [] };
  const sse = (res, events) => { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.end(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('')); };
  const read = async req => { const chunks = []; for await (const chunk of req) chunks.push(chunk); return JSON.parse(Buffer.concat(chunks).toString()); };
  const responses = createServer(async (req, res) => {
    const body = await read(req); bodies.api.push(body);
    const number = bodies.api.length, reply = await api(number, body);
    const items = reply.calls ? reply.calls.map(id => ({ type: 'function_call', id: 'fc_' + id, call_id: id, name: 'read_current_page', arguments: '{}' }))
      : [{ type: 'message', id: 'msg_api_' + number, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: reply.text, annotations: [] }] }];
    const events = [{ type: 'response.created', response: { id: 'resp_' + number, status: 'in_progress' } }];
    items.forEach((item, index) => events.push(
      { type: 'response.output_item.added', output_index: index, item: item.type === 'message' ? { ...item, content: [] } : { ...item, arguments: '' } },
      ...(item.type === 'message' ? [{ type: 'response.content_part.added', output_index: index, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
        { type: 'response.output_text.delta', output_index: index, content_index: 0, delta: reply.text }] : [{ type: 'response.function_call_arguments.delta', output_index: index, delta: '{}' }]),
      { type: 'response.output_item.done', output_index: index, item }));
    events.push({ type: 'response.completed', response: { id: 'resp_' + number, status: 'completed', output: items, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } });
    sse(res, events);
  });
  const completions = createServer(async (req, res) => {
    const body = await read(req); bodies.local.push(body);
    const chunk = delta => ({ id: 'local', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason: delta.content ? null : 'stop' }] });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify(chunk({ content: 'LOCAL_' + bodies.local.length }))}\n\ndata: ${JSON.stringify(chunk({}))}\n\ndata: [DONE]\n\n`);
  });
  for (const server of [responses, completions]) {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });
  }
  // Two connected ChatGPT accounts; each answer carries encrypted reasoning only that account can read.
  const accounts = { active: 'profile-a', profiles: [{ id: 'profile-a', state: 'connected' }, { id: 'profile-b', state: 'connected' }] };
  const auth = { subscribe: () => () => {}, getProfileEpoch: () => 1, async close() {},
    getRequestAuth: async profileId => ({ accessToken: 'FAKE_' + profileId, epoch: 1, generation: 1 }),
    snapshot: () => ({ activeProfileId: accounts.active, profiles: accounts.profiles }) };
  const chatgptFetch = async (url, init) => {
    if (url.endsWith('/models')) return Response.json({ models: [{ slug: 'chat-model', display_name: 'Chat model', visibility: 'list',
      supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }], input_modalities: ['text', 'image'] }] });
    const body = JSON.parse(init.body), profile = init.headers.Authorization.replace('Bearer FAKE_', '');
    bodies.chatgpt.push({ profile, body });
    const n = bodies.chatgpt.length, text = 'CHAT_' + n;
    const reasoning = { type: 'reasoning', id: 'rs_' + n, summary: [], encrypted_content: 'ENC_' + profile + '_' + n };
    const message = { type: 'message', id: 'msg_chat_' + n, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
    const events = [{ type: 'response.created', response: { id: 'resp_chat_' + n, status: 'in_progress' } },
      { type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', id: reasoning.id, summary: [] } },
      { type: 'response.output_item.done', output_index: 0, item: reasoning },
      { type: 'response.output_item.added', output_index: 1, item: { ...message, content: [] } },
      { type: 'response.content_part.added', output_index: 1, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
      { type: 'response.output_text.delta', output_index: 1, content_index: 0, delta: text },
      { type: 'response.output_item.done', output_index: 1, item: message },
      { type: 'response.completed', response: { id: 'resp_chat_' + n, status: 'completed', output: [reasoning, message], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }];
    return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
  };
  const directory = mkdtempSync(join(tmpdir(), 'beside-model-change-http-'));
  const service = { bodies, accounts, directory, app: null, runtime: null, origin: null, token: null, local: null };
  service.start = async () => {
    const runtime = new ModelRuntime({ connectionVault: temporaryVault(), auth, chatgptFetch, browser }), original = runtime.models.getProvider('openai');
    const gpt = { ...runtime.models.getModel('openai', 'gpt-5.4'), baseUrl: `http://127.0.0.1:${responses.address().port}/v1` };
    runtime.models.setProvider({ ...original, getModels: () => [gpt] });
    service.app = createConversationServer({ directory, runtime });
    Object.assign(service, await service.app.listen(0));
    await runtime.setKey('openai', 'FAKE_EXPLICIT_KEY');
    service.local = await runtime.connections.addLocal({ baseUrl: `http://127.0.0.1:${completions.address().port}/v1`, modelId: 'local-fixture' });
    for (const profile of ['profile-b', 'profile-a']) { accounts.active = profile; await runtime.refreshChatGPTModels(); }
    service.runtime = runtime;
  };
  await service.start();
  t.after(() => service.app.close());
  service.request = (path, data) => fetch(service.origin + '/api/' + path, { method: data ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${service.token}`, ...(data ? { 'Content-Type': 'application/json' } : {}) }, ...(data ? { body: JSON.stringify(data) } : {}) });
  service.open = async (sessionId, context = 'window') => {
    const socket = new WebSocket(service.origin.replace('http:', 'ws:') + '/agents/chat', { origin: service.origin }), packets = [];
    t.after(() => socket.terminate());
    await new Promise((resolve, reject) => {
      socket.on('error', reject);
      socket.on('open', () => socket.send(JSON.stringify({ type: 'auth', token: service.token, context })));
      socket.on('message', data => { const packet = JSON.parse(data); packets.push(packet);
        if (packet.op === 'ready') socket.send(JSON.stringify({ type: 'subscribe', sessionId }));
        if (packet.op === 'snapshot') resolve(); });
    });
    const next = (match, from = 0) => new Promise(resolve => { const check = () => { const found = packets.slice(from).find(match); if (found) resolve(found); else setTimeout(check, 5); }; check(); });
    const ask = async (data, match) => { const from = packets.length; socket.send(JSON.stringify(data)); return next(match, from); };
    return { packets, socket, next, ask, snapshot: () => packets.findLast(packet => packet.op === 'snapshot') };
  };
  return service;
}
const changed = requestId => packet => packet.event?.type === 'settings' && packet.event.requestId === requestId || packet.op === 'error' && packet.requestId === requestId;
const answered = packet => packet.event?.type === 'run_end';

test('over the socket: one conversation moves across ChatGPT, API and local models; each gets the whole history in its own format, and another account never gets encrypted reasoning', { timeout: 30000 }, async t => {
  const service = await modelService(t);
  const chatA = { provider: 'beside-chatgpt', id: 'chat-model', profileId: 'profile-a' }, chatB = { ...chatA, profileId: 'profile-b' };
  const { id: sessionId } = await (await service.request('sessions', { model: chatA, thinkingLevel: 'high' })).json();
  const a = await service.open(sessionId, 'window-a'), b = await service.open(sessionId, 'window-b');
  const prompt = text => a.ask({ type: 'prompt', text }, answered);
  await prompt('FIRST');
  assert.equal(service.bodies.chatgpt[0].body.reasoning.effort, 'high');
  // To the API model: its encrypted reasoning cannot go along, and the answer says so.
  let result = await a.ask({ type: 'model', model: { provider: 'openai', id: 'gpt-5.4' }, requestId: 'model-to-api-1' }, changed('model-to-api-1'));
  assert.deepEqual([result.event.session.model, result.event.session.thinkingLevel, result.event.omitted], [{ provider: 'openai', id: 'gpt-5.4' }, 'high', { reasoning: 1 }]);
  // Every window shows it.
  await b.next(packet => packet.event?.type === 'settings' && packet.event.session.model.provider === 'openai');
  await prompt('SECOND');
  const toApi = service.bodies.api[0], apiWire = JSON.stringify(toApi);
  assert.equal(toApi.model, 'gpt-5.4'); assert.equal(toApi.reasoning.effort, 'high');
  assert.deepEqual(toApi.input.filter(item => item.role).map(item => [item.role, inputText(item)]).filter(([role]) => role !== 'developer' && role !== 'system'),
    [['user', 'FIRST'], ['assistant', 'CHAT_1'], ['user', 'SECOND']]);
  assert.ok(!apiWire.includes('ENC_') && !apiWire.includes('"rs_') && !apiWire.includes('profile'));
  // To the local connection: no reasoning value, the same history as Completions messages.
  result = await b.ask({ type: 'model', model: { provider: 'beside-local', id: service.local }, requestId: 'model-to-local-1' }, changed('model-to-local-1'));
  // The first account's encrypted reasoning still cannot go to this one either.
  assert.deepEqual([result.event.session.thinkingLevel, result.event.omitted ?? null], ['off', { reasoning: 1 }]);
  await prompt('THIRD');
  const toLocal = service.bodies.local[0];
  assert.equal(toLocal.model, 'local-fixture'); assert.ok(!('reasoning_effort' in toLocal));
  assert.deepEqual(toLocal.messages.filter(item => item.role !== 'system').map(item => [item.role, typeof item.content === 'string' ? item.content : item.content.map(part => part.text).join('')]),
    [['user', 'FIRST'], ['assistant', 'CHAT_1'], ['user', 'SECOND'], ['assistant', 'API_1'], ['user', 'THIRD']]);
  assert.ok(!JSON.stringify(toLocal).includes('ENC_'));
  // Back to the first account: its own encrypted reasoning goes back to it.
  result = await a.ask({ type: 'model', model: chatA, requestId: 'model-to-chat-a-1' }, changed('model-to-chat-a-1'));
  assert.deepEqual([result.event.session.thinkingLevel, result.event.omitted ?? null], ['high', null]);
  await prompt('FOURTH');
  assert.equal(service.bodies.chatgpt[1].profile, 'profile-a');
  assert.ok(service.bodies.chatgpt[1].body.input.some(item => item.type === 'reasoning' && item.encrypted_content === 'ENC_profile-a_1'));
  // The other account gets the text of every answer and none of the first account's reasoning.
  result = await a.ask({ type: 'model', model: chatB, requestId: 'model-to-chat-b-1' }, changed('model-to-chat-b-1'));
  assert.deepEqual(result.event.omitted, { reasoning: 2 });
  await prompt('FIFTH');
  const toB = service.bodies.chatgpt[2], wireB = JSON.stringify(toB.body.input);
  assert.equal(toB.profile, 'profile-b');
  assert.ok(!wireB.includes('ENC_profile-a') && !wireB.includes('"rs_'));
  for (const answer of ['CHAT_1', 'API_1', 'LOCAL_1', 'CHAT_2', 'FIFTH']) assert.ok(wireB.includes(answer), answer);
  // Each answer is stored with what gave it; nothing was dropped from the transcript.
  const transcript = JSON.parse('[' + readFileSync(join(service.directory, readdirSync(service.directory).find(name => name.startsWith(sessionId) && name.endsWith('.jsonl'))), 'utf8').trim().split('\n').join(',') + ']');
  assert.deepEqual(transcript.filter(record => record.role === 'assistant').map(record => [record.provider, record.profileId ?? null]),
    [['beside-chatgpt', 'profile-a'], ['openai', null], ['beside-local', null], ['beside-chatgpt', 'profile-a'], ['beside-chatgpt', 'profile-b']]);
  // Refused: no key for that provider. The conversation stays on its model.
  result = await a.ask({ type: 'model', model: { provider: 'anthropic', id: 'claude-sonnet-4-5' }, requestId: 'model-refused-1' }, changed('model-refused-1'));
  assert.deepEqual([result.op, result.command, result.code], ['error', 'model', 'model_unavailable']);
  // A restarted service opens it on the model it was changed to.
  await service.app.close(); await service.start();
  const reopened = await service.open(sessionId, 'window-c');
  assert.deepEqual([reopened.snapshot().session.model, reopened.snapshot().session.thinkingLevel], [chatB, 'high']);
  await reopened.ask({ type: 'prompt', text: 'SIXTH' }, answered);
  const afterRestart = JSON.stringify(service.bodies.chatgpt[3].body.input);
  assert.ok(afterRestart.includes('ENC_profile-b_3') && !afterRestart.includes('ENC_profile-a'));
});

test('over the socket: a change while a response runs leaves it and its steer on the old model; the queued message goes to the new one, tool history and all', { timeout: 30000 }, async t => {
  let release;
  const browser = { async request(op) {
    if (op === 'capture') return 'page-scope';
    if (op === 'read') { await new Promise(resolve => { release = resolve; }); return { title: 'Fixture', url: 'https://example.com/', text: 'PAGE_TEXT' }; }
    return null;
  } };
  const service = await modelService(t, { browser, api: n => n === 1 ? { calls: ['call_page'] } : { text: 'API_' + n } });
  const { id: sessionId } = await (await service.request('sessions', { model: { provider: 'openai', id: 'gpt-5.4' } })).json();
  const a = await service.open(sessionId, 'window-a');
  a.socket.send(JSON.stringify({ type: 'prompt', text: 'FIRST' }));
  await waitFor(() => release);
  const result = await a.ask({ type: 'model', model: { provider: 'beside-local', id: service.local }, requestId: 'model-mid-run-1' }, changed('model-mid-run-1'));
  assert.equal(result.event.session.model.provider, 'beside-local');
  // A window opened now is told both: the next request's model and the running one's.
  const b = await service.open(sessionId, 'window-b'), told = [b.snapshot().session.model.provider, b.snapshot().activeModel];
  await a.ask({ type: 'steer', requestId: 'steer-mid-run-1', text: 'STEER_OLD' }, packet => packet.op === 'accepted');
  await a.ask({ type: 'queue', requestId: 'queue-mid-run-1', text: 'QUEUED_NEW' }, packet => packet.op === 'accepted');
  const from = a.packets.length;
  release();
  // The response, then the queued message as its own request.
  await waitFor(() => a.packets.slice(from).filter(packet => packet.event?.type === 'run_end').length === 2);
  // The running response: both its requests went to the API model, the steer in the second.
  assert.equal(service.bodies.api.length, 2);
  assert.ok(service.bodies.api[1].input.some(item => item.type === 'function_call_output' && item.output.includes('PAGE_TEXT')));
  assert.equal(inputText(service.bodies.api[1].input.findLast(item => item.role === 'user')), 'STEER_OLD');
  // The queued message: the local model, given the API model's tool call and result as its own format.
  assert.equal(service.bodies.local.length, 1);
  const messages = service.bodies.local[0].messages.filter(item => item.role !== 'system');
  assert.deepEqual(messages.map(item => item.role), ['user', 'assistant', 'tool', 'user', 'assistant', 'user']);
  const call = messages[1].tool_calls[0];
  assert.equal(call.function.name, 'read_current_page'); assert.equal(messages[2].tool_call_id, call.id); assert.match(messages[2].content, /PAGE_TEXT/);
  assert.deepEqual(messages.at(-1).content, [{ type: 'text', text: 'QUEUED_NEW' }]);
  assert.deepEqual(told, ['beside-local', { provider: 'openai', id: 'gpt-5.4' }]);
  assert.deepEqual(a.packets.filter(packet => packet.event?.type === 'run_start').map(packet => packet.event.model.provider), ['openai', 'beside-local']);
});

test('search over HTTP needs the token, reads only stored conversations, and reaches no model or other service', { timeout: 15000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'beside-search-http-'));
  const seed = new SessionStore(directory), model = { provider: 'openai', id: 'gpt-test' };
  const found = seed.create(model, '검색 HTTP');
  seed.append(found.id, { role: 'user', content: '질문 #1 & 50% ?a=b 검색어', timestamp: 1 });
  seed.append(found.id, { role: 'assistant', content: [{ type: 'text', text: '답변 #1 & 50% ?a=b' }], stopReason: 'stop', timestamp: 2 });
  seed.create(model, '다른 대화');
  seed.close();
  // Only listen and close may touch the model runtime; every request made goes to this service.
  const touched = [], requests = [], realFetch = globalThis.fetch;
  const runtime = new Proxy({}, { get(_target, key) { touched.push(key); return ['init', 'close'].includes(key) ? async () => {} : undefined; } });
  globalThis.fetch = (url, options) => { requests.push(String(url)); return realFetch(url, options); };
  t.after(() => { globalThis.fetch = realFetch; });
  const app = createConversationServer({ directory, runtime });
  const { origin, token } = await app.listen(0);
  t.after(() => app.close());
  const headers = { Authorization: `Bearer ${token}` };
  const search = (params, extra = headers) => fetch(origin + '/api/search?' + new URLSearchParams(params), { headers: extra });
  assert.equal((await search({ q: '질문' }, {})).status, 401);
  assert.equal((await search({ q: '질문' }, { ...headers, Origin: 'https://invalid.example' })).status, 403);
  const result = await (await search({ q: '#1 & 50% ?A=B' })).json();
  assert.equal(result.next, null);
  assert.deepEqual(result.items.map(item => [item.id, item.count, item.matches.map(match => [match.index, match.role, match.match])]),
    [[found.id, 2, [[1, 'assistant', '#1 & 50% ?a=b'], [0, 'user', '#1 & 50% ?a=b']]]]);
  for (const [params, status, code, error] of [[{ q: '' }, 400, 'search_empty', '검색어를 입력해 주세요.'], [{}, 400, 'search_empty', '검색어를 입력해 주세요.'],
    [{ q: '가'.repeat(201) }, 400, 'search_too_long', '검색어는 200자까지 쓸 수 있어요.'], [{ q: '질문', after: 'x' }, 400, 'request_failed'], [{ q: '질문', order: 'up' }, 400, 'request_failed']]) {
    const response = await search(params);
    const body = await response.json();
    assert.deepEqual([response.status, body.code], [status, code], JSON.stringify(params));
    if (error) assert.equal(body.error, error);
  }
  assert.ok(requests.length > 0 && requests.every(url => url.startsWith(origin + '/api/search?')));
  assert.deepEqual([...new Set(touched)], ['init']);
});

test('a search result names the message a window then receives at that position, and an edit there makes it stale', { timeout: 15000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'beside-search-socket-'));
  const runtime = new ModelRuntime({ connectionVault: temporaryVault() }), listed = runtime.catalog().find(model => model.provider === 'openai');
  const seed = new SessionStore(directory);
  const session = seed.create({ provider: listed.provider, id: listed.id }, '검색 이동');
  seed.append(session.id, { role: 'user', content: '첫 질문', timestamp: 1 });
  seed.append(session.id, { role: 'assistant', content: [{ type: 'thinking', thinking: '생각' }, { type: 'text', text: '**찾는 답변** 표식' }], stopReason: 'stop', timestamp: 2,
    diagnostics: { raw: 'provider body' } });
  seed.append(session.id, { role: 'user', content: '둘째 질문 표식', timestamp: 3 });
  seed.append(session.id, { role: 'assistant', content: [{ type: 'text', text: '부분 답변 표식' }], stopReason: 'error', errorMessage: 'raw provider error', timestamp: 4 });
  seed.close();
  const app = createConversationServer({ directory, runtime });
  const { origin, token } = await app.listen(0);
  t.after(() => app.close());
  const { items } = await (await fetch(origin + '/api/search?' + new URLSearchParams({ q: '표식' }), { headers: { Authorization: `Bearer ${token}` } })).json();
  assert.deepEqual(items[0].matches.map(match => [match.index, match.role]), [[3, 'assistant'], [2, 'user'], [1, 'assistant']]);
  const socket = new WebSocket(origin.replace('http:', 'ws:') + '/agents/chat', { origin });
  t.after(() => socket.terminate());
  const snapshot = await new Promise((resolve, reject) => {
    socket.on('error', reject);
    socket.on('open', () => socket.send(JSON.stringify({ type: 'auth', token })));
    socket.on('message', data => {
      const packet = JSON.parse(data);
      if (packet.op === 'ready') socket.send(JSON.stringify({ type: 'subscribe', sessionId: session.id }));
      if (packet.op === 'snapshot') resolve(packet);
      if (packet.op === 'error') reject(new Error(packet.message));
    });
  });
  // What the panel checks before marking a message: the same key at that position.
  for (const match of items[0].matches) assert.equal(messageKey(snapshot.messages[match.index]), match.key);
  assert.ok(!JSON.stringify(snapshot.messages).includes('provider body'));
  // After an edit of the earlier question, that position holds another message.
  const store = new SessionStore(directory);
  store.rewrite(session.id, { revision: 0, keep: 2, message: { role: 'user', content: '고친 질문', timestamp: 9 } });
  assert.notEqual(messageKey(store.messages(session.id)[2]), items[0].matches[1].key);
  assert.equal(store.messages(session.id)[3], undefined);
  store.close();
});
