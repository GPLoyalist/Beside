import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { mkdtempSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { createConnection } from 'node:net';
import { createServer } from 'node:http';
import { WebSocket } from 'ws';
import { connect } from '../src/control/client.mjs';
import { readRecords } from '../src/control/discovery.mjs';
import { seedAiReadStore, QUESTION } from './control-ai-read-fixture.mjs';
import { prefsFixture } from './control-settings-fixture.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
async function launch(t, { prepare = null, fixture = false } = {}) {
  const fixtures = join(root, '.local/worker-cli-ai-settings-app-entry');
  await mkdir(fixtures, { recursive: true });
  const directory = await mkdtemp(join(fixtures, 'run-'));
  if (!fixture) {
    const auth = join(directory, 'sessions/auth');
    for (const lock of ['vault.lock', 'connections.lock']) await mkdir(join(auth, lock), { recursive: true });
    // Even a profile containing a verifier file cannot override packaged authentication or models.
    await writeFile(join(directory, 'sessions/verify-model.json'), JSON.stringify({ baseUrl: 'http://127.0.0.1:9/v1', contextWindow: 16000 }));
  }
  await prepare?.(join(directory, 'sessions'));
  const controlDirectory = join(mkdtempSync(join(realpathSync('/tmp'), 'worker-cli-ai-settings-')), 'c');
  const child = spawn(process.execPath, [join(root, fixture ? 'build/verify-entry.mjs' : 'src/app-entry.mjs')], {
    cwd: root, env: {
      HOME: directory, TMPDIR: directory, PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8',
      BESIDE_DATA_DIR: join(directory, 'sessions'), WS_NO_BUFFER_UTIL: '1', WS_NO_UTF_8_VALIDATE: '1',
      // The control socket of this test service, not the user's /tmp/beside-<uid> (tests/control.test.mjs).
      BESIDE_CONTROL_DIR: controlDirectory,
      AWS_EC2_METADATA_DISABLED: 'true', OPENAI_LOG: 'off', ANTHROPIC_LOG: 'off',
    }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stderr.resume(); // No provider/native messages or connection tokens in test output.
  const exited = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  });
  return { child, exited, controlDirectory };
}

function ready(child) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => reject(new Error('App service did not become ready')), 15000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      buffer += chunk;
      if (buffer.includes('\n')) {
        clearTimeout(timer);
        const message = JSON.parse(buffer.split('\n')[0]);
        if (message.type === 'ready') resolve(message);
        else reject(new Error('App service failed startup'));
      }
    });
    child.once('exit', () => { clearTimeout(timer); reject(new Error('App service exited before readiness')); });
  });
}

function reachable(origin) {
  return new Promise(resolve => {
    const socket = createConnection({ host: '127.0.0.1', port: Number(new URL(origin).port) });
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => resolve(false));
  });
}

test('packaged entry starts an authenticated loopback service and closes on browser pipe EOF', { timeout: 20000 }, async t => {
  const { child, exited } = await launch(t);
  const connection = await ready(child);
  const unauthorized = await fetch(connection.origin + '/api/models');
  assert.equal(unauthorized.status, 401);
  const response = await fetch(connection.origin + '/api/models', { headers: { Authorization: `Bearer ${connection.token}` } });
  assert.equal(response.status, 200);
  const models = await response.json();
  assert.ok(Array.isArray(models) && models.length > 0);
  assert.equal(models.some(model => model.id.startsWith('beside-verify-')), false);
  const headers = { Authorization: 'Bearer ' + connection.token, 'Content-Type': 'application/json' };
  const state = await (await fetch(connection.origin + '/api/connections', { headers })).json();
  assert.equal(state.available, false);
  const save = await fetch(connection.origin + '/api/keys', { method: 'POST', headers,
    body: JSON.stringify({ provider: 'openai', key: 'SYNTHETIC_TEST_KEY' }) });
  assert.equal((await save.json()).code, 'storage_unavailable');
  child.stdin.end();
  assert.deepEqual(await exited, { code: 0, signal: null });
  assert.equal(await reachable(connection.origin), false);
});

test('browser quit during service startup does not leave a child alive', { timeout: 20000 }, async t => {
  const { child, exited } = await launch(t);
  child.stdout.resume();
  child.stdin.end();
  assert.deepEqual(await exited, { code: 0, signal: null });
});

test('app-entry shares its GUI conversation read state and parent bridge with the ten control commands', { timeout: 20000 }, async t => {
  let rows;
  const { child, exited, controlDirectory } = await launch(t, { fixture: true, prepare: data => { rows = seedAiReadStore(data); } });
  const prefs = prefsFixture();
  let buffer = '';
  child.stdout.on('data', chunk => {
    buffer += chunk;
    while (buffer.includes('\n')) {
      const end = buffer.indexOf('\n'), packet = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1);
      if (packet.type !== 'browser-request') continue;
      const value = packet.op.startsWith('control-settings-') ? prefs.handle(packet.op.slice(17), packet.args, () => false)
        : packet.op === 'control-windows' ? { windows: [] } : packet.op === 'control-identity' ? { profileName: 'synthetic', version: '1' } : { watching: true };
      child.stdin.write(JSON.stringify({ type: 'browser-result', id: packet.id, ok: true, value }) + '\n');
    }
  });
  const gui = await ready(child), record = readRecords(controlDirectory).records[0];
  const client = await connect(record); t.after(() => client.close());
  const show = (await client.request('session.show', { params: { id: rows.cold.id } })).result;
  assert.equal(show.messages[0].text, QUESTION);
  const guiList = await (await fetch(gui.origin + '/api/sessions', { headers: { Authorization: `Bearer ${gui.token}` } })).json();
  assert.deepEqual((await client.request('session.list')).result.items.map(x => x.id).sort(), guiList.map(x => x.id).sort());
  assert.equal((await client.request('accounts.status')).result.freshness, 'unverified');
  assert.ok((await client.request('models.list')).result.items.length > 0);
  assert.ok((await client.request('session.search', { params: { query: '질문' } })).result.items.length > 0);
  for (const [action, params] of [['list', {}], ['describe', { key: 'general.autoScroll' }], ['get', { key: 'general.autoScroll' }],
    ['set', { key: 'general.autoScroll', value: false }], ['reset', { key: 'general.autoScroll' }]]) {
    assert.ok((await client.request(`settings.${action}`, { params })).result);
  }
  assert.equal(prefs.writes.length, 2);
  client.close(); child.stdin.end(); assert.deepEqual(await exited, { code: 0, signal: null });
});

// The verifier's seed (build/seed-panel-fixture.mjs) writes a new profile's
// conversations and names its loopback API test model, as verify-headless does.
function seed(data, base) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(root, 'build/seed-panel-fixture.mjs'), root, data, base], {
      cwd: root, env: { PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8', HOME: data, TMPDIR: data }, stdio: ['ignore', 'pipe', 'ignore'] });
    let output = '';
    child.stdout.setEncoding('utf8'); child.stdout.on('data', chunk => { output += chunk; });
    child.once('error', reject);
    child.once('exit', code => code === 0 ? resolve(JSON.parse(output)) : reject(new Error('Seed failed')));
  });
}

test('a verification profile’s loopback test model: its seeded conversations pass the small window, are summarized and answered from the summary; a refused summary sends nothing', { timeout: 30000 }, async t => {
  // The same requests as verify_app.py's test model answers: a fixed summary, or
  // whether a request carried the summary instead of the summarized first turn.
  const log = [];
  const model = createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    if (req.url !== '/compact/v1/chat/completions' || req.headers.authorization !== 'Bearer beside-verify-key') { res.writeHead(400); res.end(); return; }
    const payload = JSON.parse(Buffer.concat(chunks).toString()), text = JSON.stringify(payload.messages);
    const entry = { summary: text.includes('context summarization assistant'), fail: text.includes('AUTO_FAIL_PROBE'), first: text.includes('AUTO_FIRST_TURN'),
      question: text.includes('AUTO_COMPACT_PROBE'), carried: text.includes('AUTO_SUMMARY_FACT'), model: payload.model,
      system: ['system', 'developer'].includes(payload.messages[0]?.role) && String(payload.messages[0]?.content).includes('You are Beside'), tools: payload.tools?.length ?? 0 };
    log.push(entry);
    if (entry.summary && entry.fail) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'refused' } })); return; }
    const reply = entry.summary ? '## Goal\n- AUTO_SUMMARY_FACT 유지' : entry.carried && !entry.first ? '요약 이어받음' : '요약 없음';
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const chunk = { id: 'x', object: 'chat.completion.chunk', created: 1, model: payload.model, choices: [{ index: 0, delta: { content: reply }, finish_reason: null }] };
    res.write('data: ' + JSON.stringify(chunk) + '\n\n');
    chunk.choices = [{ index: 0, delta: {}, finish_reason: 'stop' }];
    res.end('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n');
  });
  await new Promise(resolve => model.listen(0, '127.0.0.1', resolve));
  t.after(() => { model.closeAllConnections(); model.close(); });
  let seeded;
  const { child, exited } = await launch(t, { fixture: true, prepare: async data => {
    await mkdir(data, { recursive: true, mode: 0o700 });
    seeded = await seed(data, `http://127.0.0.1:${model.address().port}/compact/v1`);
  } });
  const connection = await ready(child), origin = connection.origin;
  const headers = { Authorization: `Bearer ${connection.token}`, 'Content-Type': 'application/json' };
  const listed = async () => (await (await fetch(origin + '/api/models', { headers })).json()).find(item => item.provider === 'groq' && item.id === 'beside-verify-small');
  assert.deepEqual([(await listed())?.keyEntered, (await listed())?.reasoning], [false, false]);
  // Its key goes in as the Settings form sends it.
  assert.equal((await fetch(origin + '/api/keys', { method: 'POST', headers, body: JSON.stringify({ provider: 'groq', key: 'beside-verify-key' }) })).status, 200);
  assert.equal((await listed()).keyEntered, true);
  const ask = async (sessionId, text) => {
    const socket = new WebSocket(origin.replace('http:', 'ws:') + '/agents/chat', { origin }), packets = [];
    t.after(() => socket.terminate());
    await new Promise((resolve, reject) => {
      socket.on('error', reject);
      socket.on('open', () => socket.send(JSON.stringify({ type: 'auth', token: connection.token })));
      socket.on('message', data => { const packet = JSON.parse(data); packets.push(packet);
        if (packet.op === 'ready') socket.send(JSON.stringify({ type: 'subscribe', sessionId }));
        if (packet.op === 'snapshot' && packets.filter(p => p.op === 'snapshot').length === 1) socket.send(JSON.stringify({ type: 'prompt', text }));
        if (packet.event?.type === 'run_end') resolve(); });
    });
    socket.close();
    return packets;
  };
  const kinds = packets => packets.map(p => p.event?.type).filter(type => ['auto_compaction_start', 'compacted', 'auto_compaction_end', 'run_end'].includes(type));
  const compacted = await ask(seeded.compact, 'AUTO_COMPACT_PROBE 질문');
  assert.deepEqual(kinds(compacted), ['auto_compaction_start', 'compacted', 'auto_compaction_end', 'run_end']);
  assert.equal(compacted.find(p => p.event?.type === 'run_end').event.status, 'idle');
  assert.equal(compacted.findLast(p => p.event?.type === 'message_end').event.message.content[0].text, '요약 이어받음');
  // The summary had the earlier turns, not the question; the answer had the app's
  // instructions and tools, the summary and the question, not the first turn.
  assert.deepEqual(log.map(({ summary, first, question, carried }) => ({ summary, first, question, carried })),
    [{ summary: true, first: true, question: false, carried: false }, { summary: false, first: false, question: true, carried: true }]);
  assert.deepEqual([log[1].model, log[1].system, log[1].tools > 0], ['beside-verify-small', true, true]);
  const refused = await ask(seeded.failing, 'AUTO_FAIL_QUESTION 질문');
  assert.deepEqual(kinds(refused), ['auto_compaction_start', 'auto_compaction_end', 'run_end']);
  assert.deepEqual([refused.find(p => p.event?.type === 'auto_compaction_end').event, refused.find(p => p.event?.type === 'run_end').event.status],
    [{ type: 'auto_compaction_end', ok: false, code: 'summary_failed' }, 'errored']);
  const stopped = refused.findLast(p => p.event?.type === 'message_end').event.message;
  assert.deepEqual([stopped.errorCode, stopped.contextFull], ['context_full', { reason: 'summary_failed', afterSteps: false }]);
  assert.deepEqual(log.slice(2).map(({ summary, fail }) => ({ summary, fail })), [{ summary: true, fail: true }]);
  child.stdin.end();
  assert.deepEqual(await exited, { code: 0, signal: null });
});

test('a verification profile’s test model must be a loopback address with a small window, or the service does not start', { timeout: 20000 }, async t => {
  for (const fixture of [{ baseUrl: 'http://example.com/compact/v1', contextWindow: 16000 }, { baseUrl: 'http://127.0.0.1:9/compact/v1', contextWindow: 1000000 }]) {
    const { child, exited } = await launch(t, { fixture: true, prepare: async data => {
      await mkdir(data, { recursive: true, mode: 0o700 });
      await writeFile(join(data, 'verify-model.json'), JSON.stringify(fixture), { mode: 0o600 });
    } });
    await assert.rejects(ready(child), /failed startup|exited before readiness/);
    // Browser control outlives a failed conversation service until the browser
    // closes the pipe (tests/control.test.mjs); the exit still reports the failure.
    child.stdin.end();
    assert.deepEqual(await exited, { code: 1, signal: null });
  }
});
