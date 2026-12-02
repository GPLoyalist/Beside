import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { startControlBroker } from '../src/control/broker.mjs';
import { connect } from '../src/control/client.mjs';
import { readRecords } from '../src/control/discovery.mjs';
import { browserControl } from '../src/control/browser.mjs';
import { createDownloadsControl } from '../browser/BesideDownloads.sys.mjs';
import { command, schema, validate, cliOutput } from '../src/control/registry.mjs';
import { cli } from './control-ai-write-fixture.mjs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const tick = () => new Promise(resolve => setImmediate(resolve));
async function until(check) { for (let i = 0; i < 300; i++) { if (check()) return; await new Promise(r => setTimeout(r, 5)); } assert.fail('finite fixture gate not reached'); }
let generation = 0;
function fixture(t) {
  const lists = [0, 1].map(() => ({ rows: [], views: new Set(),
    addView(view) { this.views.add(view); for (const d of this.rows) view.onDownloadAdded(d); },
    removeView(view) { this.views.delete(view); },
    change(d, fields) { Object.assign(d, fields); for (const view of this.views) view.onDownloadChanged(d); } }));
  const d = { target: { path: '/synthetic/file.bin', exists: true, size: 3 }, source: { url: 'https://user:secret@fixture.test/file' },
    currentBytes: 3, totalBytes: 8, progress: 37.5, hasProgress: true, stopped: false,
    start() { assert.fail('download must not start'); }, cancel() { assert.fail('download must not cancel'); } };
  lists[0].rows.push(d); lists[1].rows.push({ ...d, target: { ...d.target, path: '/synthetic/private.bin' } });
  const f = { lists, d, calls: 0, cancels: 0, missing: false, stats: [] };
  const factory = () => createDownloadsControl({ idPrefix: (++generation).toString(16).padStart(8, '0') + '-1111-4111-8111-111111111111',
    Downloads: { PUBLIC: 0, PRIVATE: 1, getList: async type => lists[type] }, timers: { setTimeout, clearTimeout },
    IOUtils: { async stat(path) { f.stats.push(path); if (f.missing) throw { name: 'NotFoundError' }; return { size: 8 }; } } });
  const source = readFileSync(new URL('../browser/BesideControl.sys.mjs', import.meta.url), 'utf8').replace(/^import [\s\S]*?;\n/gm, '').replace(/^export /gm, '');
  const services = { startup: {}, obs: {} };
  const parent = Object.create(new Function('createDownloadsControl', 'Services', 'ChromeUtils', 'BesidePages', source + '\nreturn BesideControl;')(
    factory, services, { generateQI: () => () => {} }, {}));
  parent.unwatch = () => {}; parent.connect({ send() {} });
  const bridge = { request(op, scope, args) { f.calls++; assert.equal(scope, 'control'); return parent.answer(op, args); },
    send(frame) { f.cancels++; parent.answer(frame.op, frame.args); } };
  const adapter = browserControl(bridge, () => true);
  t.after(() => parent.disconnect());
  Object.assign(f, { parent, services, adapter, bridge });
  f.read = (action, params = {}, signal = new AbortController().signal, ms = 1000) => adapter.downloads(action, params, { signal, deadline: Date.now() + ms });
  return f;
}
async function socketFixture(t) {
  const f = fixture(t);
  f.directory = join(mkdtempSync(join(realpathSync('/tmp'), 'worker-browser-downloads-connect-')), 'c');
  f.broker = await startControlBroker({ directory: f.directory, profile: { id: 'a'.repeat(32), idSource: 'profile' },
    browser: { ...f.adapter, identity: async () => ({ version: '157', profileName: null }), windows: async () => [] } });
  t.after(() => f.broker.close());
  f.record = readRecords(f.directory).records[0];
  return f;
}

test('compact result reads beyond remembered4 preserve prior effect replay and compact start replay', async t => {
  const directory = join(mkdtempSync(join(realpathSync('/tmp'), 'worker-browser-downloads-connect-')), 'c');
  let effects = 0, starts = 0, reads = 0;
  const id = '11111111-1111-4111-8111-111111111111';
  const browser = { state: () => 'ready', async selectTab({ tab }) { effects++; return { tab: { id: tab } }; } };
  // Use a conversation effect so the fixture does not invent browser rows.
  const broker = await startControlBroker({ directory, profile: { id: 'a'.repeat(32), idSource: 'profile' }, browser,
    limits: { remembered: 4 }, aiTask: async (method, params, timing) => {
      if (method === 'session.reasoning') { effects++; return { id, model: { provider: 'test', id: 'test' }, reasoning: 'off', omitted: {} }; }
      if (params.result) reads++; else starts++;
      return { id, requestId: params.result || timing.requestId, outcome: 'completed' };
    } });
  t.after(() => broker.close());
  const c = await connect(readRecords(directory).records[0]); t.after(() => c.close());
  const request = (method, params, requestId) => c.request(method, { params, requestId });
  const params = { id, level: 'off' };
  await request('session.reasoning', params, 'effect-once');
  await request('session.compact', { id, revision: 0 }, 'compact-start-once');
  for (let i = 0; i < 7; i++) await request('session.compact', { id, result: 'compact-start-once' }, 'read-' + i);
  const replay = await request('session.reasoning', params, 'effect-once');
  await request('session.compact', { id, revision: 0 }, 'compact-start-once');
  assert.equal(effects, 1); assert.equal(starts, 1); assert.equal(reads, 7);
  assert.equal(replay.replayed, true);
});

test('real parent helper list -> exact show -> wait observes success/failure and private scope, no mutation', async t => {
  const f = fixture(t), first = await f.read('list');
  assert.equal(first.items.length, 1); assert.equal(f.lists[1].views.size, 0);
  const id = first.items[0].id;
  assert.equal(first.items[0].sourceURL, 'https://fixture.test/file');
  assert.equal((await f.read('show', { id })).item.target.size, 8);
  const waiting = f.read('wait', { id }); await tick();
  f.lists[0].change(f.d, { stopped: true, succeeded: true });
  assert.equal((await waiting).item.state, 'succeeded');
  f.lists[0].change(f.d, { succeeded: false, error: {} });
  assert.equal((await f.read('wait', { id })).item.state, 'failed');
  const all = await f.read('list', { scope: 'all', limit: 2 });
  assert.equal(all.items.length, 2); assert.equal(all.items.filter(x => x.private).length, 1);
  assert.equal(f.parent.downloadRequests.size, 0);
});

test('read same request is fresh; stale id after reconnect, malformed results and other id are refused', async t => {
  const f = await socketFixture(t), c = await connect(f.record); t.after(() => c.close());
  const first = await c.request('downloads.list', { params: {}, requestId: 'fresh-list' });
  f.d.currentBytes = 7;
  const next = await c.request('downloads.list', { params: {}, requestId: 'fresh-list' });
  assert.equal(next.replayed, false); assert.equal(next.result.items[0].currentBytes, 7);
  const id = first.result.items[0].id;
  f.parent.disconnect({}); assert.equal(f.lists[0].views.size, 1); // wrong pipe cannot dispose
  f.parent.connect({ send() {} }); assert.equal(f.lists[0].views.size, 0);
  await assert.rejects(f.read('show', { id }), e => e.code === 'stale_reference' && e.details.id === id);
  const newer = (await f.read('list')).items[0]; assert.notEqual(newer.id, id);
  const observed = { ...newer, target: { observation: 'stat', exists: true, size: 8 } };
  const good = browserControl({ request: async () => ({ item: observed }), send() {} }, () => true);
  assert.equal((await good.downloads('show', { id: newer.id }, { signal: new AbortController().signal, deadline: Date.now() + 500 })).item.id, newer.id);
  for (const value of [{ item: { ...observed, id } }, { item: { ...observed, body: 'not allowed' } },
    { item: { ...observed, target: { observation: 'stat', exists: false, size: 8 } } },
    { items: [newer, newer], total: 2, truncated: false }, { items: [{ ...newer, private: true }], total: 1, truncated: false },
    { items: [{ ...newer, sourceURL: 'https://secret:password@fixture.test/' }], total: 1, truncated: false }]) {
    const bad = browserControl({ request: async () => value, send() {} }, () => true);
    await assert.rejects(bad.downloads(value.item ? 'show' : 'list', value.item ? { id: newer.id } : {}, { signal: new AbortController().signal, deadline: Date.now() + 500 }), e => e.code === 'browser_unavailable');
  }
  const disconnected = c.request('downloads.wait', { params: { id: newer.id, timeout: 1000 } });
  const disconnectedCheck = assert.rejects(disconnected, e => e.code === 'control_unavailable');
  await until(() => f.parent.downloadRequests.size === 1); c.close(); await disconnectedCheck;
  await until(() => f.parent.downloadRequests.size === 0);
  const nextConnection = await connect(f.record); t.after(() => nextConnection.close());
  const stopping = nextConnection.request('downloads.wait', { params: { id: newer.id, timeout: 1000 } });
  const stoppingCheck = assert.rejects(stopping, e => e.code === 'app_stopping' && e.details.id === newer.id && e.details.instanceId === f.record.instanceId);
  await until(() => f.parent.downloadRequests.size === 1); f.broker.stop(); await stoppingCheck;
  await until(() => f.parent.downloadRequests.size === 0);
});

test('compact text shows fixed error code and continuation guidance only when waiting ends early', async t => {
  const directory = join(mkdtempSync(join(realpathSync('/tmp'), 'worker-browser-downloads-connect-')), 'c');
  const id = '11111111-1111-4111-8111-111111111111';
  let outcome = 'completed', reads = 0;
  const broker = await startControlBroker({ directory, profile: { id: 'a'.repeat(32), idSource: 'profile' }, browser: { state: () => 'ready' },
    aiTask: async (_method, params) => { reads++; return { id, requestId: params.result, outcome, ...(outcome === 'error' ? { code: 'summary_failed' } : {}) }; } });
  t.after(() => broker.close());
  for (const state of ['completed', 'error', 'interrupted']) {
    outcome = state;
    const value = await cli(['session', 'compact', id, '--result', 'compact-receipt'], { directory, json: false });
    assert.equal(value.code, state === 'completed' ? 0 : 2);
    assert(!value.stderr.includes('대기 종료는'));
    if (state === 'error') assert.match(value.stdout, /summary_failed/);
  }
  outcome = 'running';
  const timed = await cli(['session', 'compact', id, '--result', 'compact-receipt', '--timeout', '150ms'], { directory });
  assert.equal(timed.json.result.outcome, 'timed_out'); assert.match(timed.stderr, /대기 종료는/); assert(reads >= 4);
});

test('parent observation timeout/abort/disconnect/shutdown releases own requests; reconnect starts fresh facade', async t => {
  const f = fixture(t), id = (await f.read('list')).items[0].id;
  await assert.rejects(f.read('wait', { id }, undefined, 20), e => e.code === 'wait_timeout' && e.details.id === id);
  const c = new AbortController(), waiting = f.read('wait', { id }, c.signal);
  await tick(); c.abort(); await assert.rejects(waiting, e => e.code === 'cancelled');
  await until(() => f.parent.downloadRequests.size === 0); assert.equal(f.cancels, 1);
  const disconnected = f.read('wait', { id }); await tick(); f.parent.disconnect();
  await assert.rejects(disconnected, e => ['cancelled', 'browser_unavailable'].includes(e.code));
  assert.equal(f.parent.downloadRequests.size, 0); assert.equal(f.lists[0].views.size, 0);
  f.parent.connect({ send() {} }); const next = (await f.read('list')).items[0].id; assert.notEqual(next, id);
  f.services.startup.shuttingDown = true;
  await assert.rejects(f.read('show', { id: next }), e => e.code === 'browser_unavailable');
  f.parent.disconnect(); assert.equal(f.lists[0].views.size, 0);
});

test('real CLI/broker/parent: metadata schema, current missing file, failed wait exit2, timeout and Ctrl-C only end observation', async t => {
  const f = await socketFixture(t);
  const run = (args, json = true) => cli(args, { directory: f.directory, json });
  const list = await run(['downloads', 'list']); assert.equal(list.code, 0, list.stderr);
  const id = list.json.result.items[0].id;
  assert.equal(validate(cliOutput('downloads.list').stdout, list.json), null);
  const show = await run(['downloads', 'show', id]); assert.equal(show.code, 0, show.stderr);
  f.lists[0].change(f.d, { stopped: true, succeeded: true });
  const success = await run(['downloads', 'wait', id]); assert.equal(success.code, 0, success.stderr);
  f.missing = true;
  const missing = await run(['downloads', 'wait', id]); assert.equal(missing.code, 2); assert.equal(missing.json.ok, false);
  assert.equal(missing.json.result.item.target.exists, false);
  f.missing = false;
  for (const fields of [{ succeeded: false, error: {} }, { error: null, canceled: true }, { canceled: false, hasBlockedData: true }, { hasBlockedData: false }]) {
    f.lists[0].change(f.d, fields);
    const failed = await run(['downloads', 'wait', id]); assert.equal(failed.code, 2); assert.equal(failed.json.ok, false);
    assert.equal(validate(cliOutput('downloads.wait').stdout, failed.json), null);
  }
  const text = await run(['downloads', 'show', id], false); assert.match(text.stdout, /target stat: exists=true, size=8/);
  const priv = await run(['downloads', 'list', '--scope', 'private', '--limit', '1']); assert.equal(priv.json.result.items[0].private, true);
  const unknown = await run(['downloads', 'show', 'ffffffff-ffff-4fff-8fff-ffffffffffff:1']);
  assert.equal(unknown.json.error.code, 'stale_reference'); assert.doesNotMatch(unknown.stderr, /downloads show/); assert.match(unknown.stderr, /downloads list/); assert.equal(unknown.json.error.details.instanceId, f.record.instanceId);
  f.lists[0].change(f.d, { stopped: false });
  const timeout = await run(['downloads', 'wait', id, '--timeout', '80ms']);
  assert.equal(timeout.json.error.code, 'wait_timeout'); assert.equal(timeout.json.error.details.id, id); assert.match(timeout.stderr, /downloads show/);
  await until(() => f.parent.downloadRequests.size === 0);
  const child = spawn(process.execPath, [join(root, 'cli/beside.mjs'), 'downloads', 'wait', id, '--json'], { env: { ...process.env, BESIDE_CONTROL_DIR: f.directory }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = ''; child.stdout.on('data', x => out += x); child.stderr.on('data', x => err += x);
  const ended = new Promise(resolve => child.on('close', resolve));
  await until(() => f.parent.downloadRequests.size === 1); child.kill('SIGINT'); await ended;
  assert.equal(JSON.parse(out).error.code, 'interrupted'); assert.doesNotMatch(err, /downloads show/);
  await until(() => f.parent.downloadRequests.size === 0);
  assert.equal(f.d.stopped, false); assert.equal(f.d.currentBytes, 3); assert.equal(f.lists[0].views.size, 1);
  for (const action of ['list', 'show', 'wait']) {
    assert.equal(command('downloads.' + action).replay, false);
    assert.equal(schema('downloads.' + action).command.effect, 'none');
  }
  t.diagnostic(JSON.stringify({ list: list.json, show: show.json, success: success.json, missing: missing.json, timeout: timeout.json, interrupted: JSON.parse(out), nativeCalls: f.calls, cancels: f.cancels }));
});
