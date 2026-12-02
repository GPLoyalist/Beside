// Source body + CLI/broker exercised with synthetic Places, not native/GUI proof.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { browserControl } from '../src/control/browser.mjs';
import { command, checkParams } from '../src/control/registry.mjs';
import { startControlBroker } from '../src/control/broker.mjs';
const root = fileURLToPath(new URL('..', import.meta.url));
function fixture() {
  const f = { now: Date.now(), writes: 0, closed: 0, queries: 0, rows: [
    { guid: 'page00000001', url: 'https://example.test/a', title: null, date: new Date(1000) },
    { guid: 'page00000002', url: 'place:fixture', title: 'B', date: new Date(0) },
  ] };
  class PlacesQuery {
    constructor() { f.queries++; }
    initializeCache(options) { assert.deepEqual(options, { sortBy: 'lastvisited' }); }
    async searchHistory(text, limit) { f.search = { text, limit }; if (f.readError) throw Error('/private/db'); return f.rows.slice(0, limit); }
    close() { f.closed++; }
  }
  const history = {
    async hasVisits(guid) { if (f.preflightError) throw Error('/private/db'); if (f.preflight) await f.preflight(); return f.rows.some(item => item.guid === guid); },
    async remove(guid) { f.writes++; if (f.hold) await f.hold(); if (f.writeError) throw Error('/private/db'); f.rows = f.rows.filter(item => item.guid !== guid); return false; },
  };
  const source = readFileSync(join(root, 'browser/BesideHistory.sys.mjs'), 'utf8').replace(/^import .*;\n/gm, '').replace(/^export /gm, '');
  f.handle = new Function('PlacesUtils', 'PlacesQuery', 'Date', source + '\nreturn handleHistory;')({ history }, PlacesQuery, class extends Date { static now() { return f.now; } });
  f.run = (action, params) => f.handle(action, params, f.now + 1000);
  f.adapter = browserControl({ request: (_op, _scope, args) => f.handle(args.action, args.params, args.deadline) }, () => true);
  return f;
}
test('request-owned search uses native limit+1/date metadata and always closes without preload', async () => {
  const f = fixture();
  const result = await f.run('search', { text: 'fixture', limit: 1 });
  assert.deepEqual(f.search, { text: 'fixture', limit: 2 }); assert.equal(result.truncated, true);
  assert.deepEqual(result.items[0], { guid: 'page00000001', url: 'https://example.test/a', title: '', lastVisited: '1970-01-01T00:00:01.000Z' });
  assert.equal((await f.run('search', { text: 'fixture' })).items[1].url, 'place:fixture');
  f.readError = true; assert.equal((await f.run('search', { text: 'fixture' })).reason, 'read_failed');
  assert.equal(f.queries, 3); assert.equal(f.closed, 3);
});
test('exact GUID visits removal accepts native false; other page remains, missing/invalid write zero', async () => {
  const f = fixture();
  for (const params of [{ guid: 'bad' }, { guid: 'missing_____' }, { guid: 'page00000001', url: 'https://example.test' }]) assert.equal((await f.run('remove', params)).error, 'history_failed');
  for (const params of [{ text: '' }, { text: '   ' }, { text: 'x', limit: 101 }]) assert.equal((await f.run('search', params)).reason, 'invalid');
  assert.equal(f.writes, 0);
  assert.deepEqual(await f.run('remove', { guid: 'page00000001' }), { guid: 'page00000001', removed: true });
  assert.equal(f.rows[0].guid, 'page00000002'); assert.equal(f.writes, 1);
  assert.throws(() => checkParams(command('history.remove'), { guid: 'bad' }));
});
test('preflight failure and deadline are effect-free; started error is sanitized outcome_unknown', async () => {
  const f = fixture(), args = { guid: 'page00000001' };
  f.preflightError = true; assert.equal((await f.run('remove', args)).reason, 'read_failed');
  f.preflightError = false; f.preflight = async () => { f.now += 2000; };
  assert.equal((await f.run('remove', args)).reason, 'deadline'); assert.equal(f.writes, 0);
  f.preflight = null; f.writeError = true;
  await assert.rejects(f.adapter.history('remove', args, { deadline: f.now + 1000 }), e => e.code === 'outcome_unknown' && !JSON.stringify(e).includes('/private/db'));
});
test('adapter rejects malformed rows, duplicate GUID and wrong deletion identity', async () => {
  const row = { guid: 'page00000001', url: 'place:fixture', title: '', lastVisited: '1970-01-01T00:00:00.000Z' };
  for (const value of [{ items: [row, row], truncated: false }, { items: [{ ...row, secret: 'x' }], truncated: false }]) await assert.rejects(browserControl({ request: async () => value }, () => true).history('search', { text: 'x' }, { deadline: Date.now() + 1000 }));
  await assert.rejects(browserControl({ request: async () => ({ guid: 'page00000002', removed: true }) }, () => true).history('remove', { guid: row.guid }, { deadline: Date.now() + 1000 }), { code: 'outcome_unknown' });
});
test('actual CLI/broker search and short caller wait: late removal replays once', async t => {
  const f = fixture(), directory = join(mkdtempSync(join(realpathSync('/tmp'), 'worker-browser-history-implement-')), 'c');
  let release; f.hold = () => new Promise(resolve => { release = resolve; });
  const broker = await startControlBroker({ directory, profile: { id: 'ab'.repeat(16), idSource: 'profile' }, browser: { ...f.adapter, identity: async () => ({ version: '157', profileName: null }), windows: async () => [] } });
  t.after(() => { release?.(); return broker.close(); });
  const cli = args => new Promise(resolve => execFile(process.execPath, [join(root, 'cli/beside.mjs'), ...args, '--json'], { env: { ...process.env, BESIDE_CONTROL_DIR: directory } }, (error, stdout) => resolve({ code: error?.code ?? 0, body: JSON.parse(stdout) })));
  const search = await cli(['history', 'search', 'fixture', '--limit', '1']); assert.equal(search.code, 0, JSON.stringify(search)); assert.equal(search.body.result.items[0].guid, 'page00000001'); assert.equal(search.body.result.truncated, true);
  const args = ['history', 'remove', 'page00000001', '--request-id', 'history-replay'];
  const waiting = await cli([...args, '--timeout', '200ms']); assert.equal(waiting.body.error.code, 'outcome_unknown'); assert.equal(f.writes, 1);
  release(); const done = await cli(args); assert.equal(done.code, 0, JSON.stringify(done)); assert.equal(done.body.result.removed, true);
  assert.equal((await cli(args)).code, 0); assert.equal(f.writes, 1); assert.equal(f.rows.length, 1);
});
