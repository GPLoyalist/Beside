// Actual module body and CLI/broker; synthetic Places, not Firefox/GUI proof.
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
  let serial = 0;
  const items = new Map(), f = { writes: 0, now: Date.now() };
  const native = { TYPE_BOOKMARK: 1, unfiledGuid: 'unfiled_____',
    async insert(value) { f.writes++; if (f.hook) await f.hook(); const item = { ...value, guid: `entry${String(++serial).padStart(7, '0')}`, type: 1, url: new URL(value.url), dateAdded: new Date(0), lastModified: new Date(1) }; items.set(item.guid, item); return item; },
    async fetch(guid) { return items.get(guid) ?? null; },
    async update(value) { f.writes++; const item = { ...items.get(value.guid), ...value }; if (value.url) item.url = new URL(value.url); items.set(item.guid, item); return item; },
    async remove(guid, options) { assert.equal(options.preventRemovalOfNonEmptyFolders, true); f.writes++; items.delete(guid); },
    async getRecent(limit) { f.recentLimit = limit; return [...items.values()].filter(i => i.type === 1).slice(0, limit); },
    async search(query) { f.query = query; return [...items.values()]; },
  };
  const source = readFileSync(join(root, 'browser/BesideBookmarks.sys.mjs'), 'utf8').replace(/^import .*;\n/gm, '').replace(/^export /gm, '');
  const handle = new Function('PlacesUtils', 'Date', source + '\nreturn handleBookmarks;')({ bookmarks: native }, class extends Date { static now() { return f.now; } });
  f.run = (action, params) => handle(action, params, f.now + 1000);
  return Object.assign(f, { items, native, handle });
}
test('native GUID create/update/remove preserves duplicate and non-web title-only bookmark', async () => {
  const f = fixture(), a = (await f.run('add', { url: 'https://example.test', title: 'A' })).item;
  const b = (await f.run('add', { url: a.url })).item;
  assert.notEqual(a.guid, b.guid); assert.equal(a.parentGuid, 'unfiled_____'); assert.equal(b.title, '');
  assert.equal((await f.run('update', { guid: a.guid, title: 'edited' })).item.title, 'edited');
  f.items.get(a.guid).url = new URL('place:fixture');
  assert.equal((await f.run('update', { guid: a.guid, title: 'native' })).item.url, 'place:fixture');
  assert.deepEqual(await f.run('remove', { guid: a.guid }), { item: { ...a, title: 'native', url: 'place:fixture' }, removed: true });
  assert.equal(f.items.get(b.guid).title, '');
});
test('recent and native search limit only output; non-web metadata retained, folders excluded', async () => {
  const f = fixture();
  for (let i = 0; i < 3; i++) await f.run('add', { url: 'https://example.test/' + i });
  f.items.values().next().value.url = new URL('place:fixture');
  f.items.set('folder______', { type: 2 });
  const recent = await f.run('list', { limit: 2 }); assert.equal(f.recentLimit, 3); assert.equal(recent.truncated, true);
  const found = await f.run('list', { query: 'fixture', limit: 2 }); assert.equal(f.query, 'fixture');
  assert.equal(found.items.length, 2); assert.equal(found.items[0].url, 'place:fixture'); assert.equal(found.truncated, true);
});
test('invalid arguments, missing GUID and root/folder reject before writes', async () => {
  const f = fixture(); f.items.set('root________', { type: 2 });
  for (const [action, params] of [['add', { url: 'file:///secret' }], ['add', { url: 'https://user:pass@example.test' }], ['update', { guid: 'root________', title: 'x' }], ['remove', { guid: 'root________' }], ['remove', { guid: 'missing_____' }], ['update', { guid: 'missing_____' }]]) {
    assert.equal((await f.run(action, params)).error, 'bookmark_failed');
  }
  assert.equal(f.writes, 0);
  for (const [name, params] of [['list', { limit: 101 }], ['update', { guid: 'valid_______' }], ['remove', { guid: '../bad' }]]) assert.throws(() => checkParams(command('bookmarks.' + name), params));
});
test('deadline rejects before native; started promise settles once, native errors are sanitized/uncertain', async () => {
  const f = fixture(); assert.equal((await f.handle('add', { url: 'https://example.test' }, f.now)).reason, 'deadline'); assert.equal(f.writes, 0);
  let release; f.hook = () => new Promise(r => { release = r; });
  const pending = f.run('add', { url: 'https://example.test' }); await Promise.resolve(); f.now += 2000; release();
  assert((await pending).item); assert.equal(f.writes, 1);
  f.native.insert = async () => { throw Error('/private/secret'); };
  const adapter = browserControl({ request: (_op, _scope, args) => f.handle(args.action, args.params, args.deadline) }, () => true);
  await assert.rejects(adapter.bookmarks('add', { url: 'https://example.test' }, { deadline: f.now + 1000 }), e => e.code === 'outcome_unknown' && !JSON.stringify(e).includes('/private'));
});
test('adapter rejects malformed/duplicate rows and wrong exact GUID after write', async () => {
  const f = fixture(), item = (await f.run('add', { url: 'https://example.test' })).item;
  for (const value of [{ items: [item, item], truncated: false }, { items: [{ ...item, secret: 'x' }], truncated: false }]) {
    await assert.rejects(browserControl({ request: async () => value }, () => true).bookmarks('list', { limit: 2 }, { deadline: Date.now() + 1000 }));
  }
  await assert.rejects(browserControl({ request: async () => ({ item }) }, () => true).bookmarks('update', { guid: 'different___', title: 'x' }, { deadline: Date.now() + 1000 }), { code: 'outcome_unknown' });
});
test('actual CLI/broker replay creates once; list stays fresh and updates/removes exact GUID', async t => {
  const f = fixture(), directory = join(mkdtempSync(join(realpathSync('/tmp'), 'worker-browser-bookmarks-implement-')), 'c');
  const adapter = browserControl({ request: (_op, _scope, args) => f.handle(args.action, args.params, args.deadline) }, () => true);
  const broker = await startControlBroker({ directory, profile: { id: 'ab'.repeat(16), idSource: 'profile' }, browser: { ...adapter, identity: async () => ({ version: '157', profileName: null }), windows: async () => [] } });
  t.after(() => broker.close());
  const cli = args => new Promise(resolve => execFile(process.execPath, [join(root, 'cli/beside.mjs'), ...args, '--json'], { env: { ...process.env, BESIDE_CONTROL_DIR: directory } }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, body: JSON.parse(stdout), stderr })));
  const args = ['bookmarks', 'add', '--url', 'https://example.test', '--title', 'Saved', '--request-id', 'bookmark-replay'];
  const first = await cli(args); assert.equal(first.code, 0, JSON.stringify(first));
  const replay = await cli(args); assert.deepEqual(replay.body.result, first.body.result); assert.equal(f.writes, 1);
  const guid = first.body.result.item.guid;
  assert.equal((await cli(['bookmarks', 'update', guid, '--title', 'Updated'])).code, 0);
  const list = await cli(['bookmarks', 'list', '--query', 'fixture', '--limit', '1']); assert.equal(list.body.result.items[0].title, 'Updated');
  assert.equal((await cli(['bookmarks', 'remove', guid])).code, 0); assert.equal(f.items.size, 0);
});
test('CLI timeout stops waiting only; late Places completion replays without another insert', async t => {
  const f = fixture(), directory = join(mkdtempSync(join(realpathSync('/tmp'), 'worker-browser-bookmarks-implement-')), 'c');
  let release; f.hook = () => new Promise(r => { release = r; });
  const adapter = browserControl({ request: (_op, _scope, args) => f.handle(args.action, args.params, args.deadline) }, () => true);
  const broker = await startControlBroker({ directory, profile: { id: 'cd'.repeat(16), idSource: 'profile' }, browser: { ...adapter, identity: async () => ({ version: '157', profileName: null }), windows: async () => [] } });
  t.after(() => { release?.(); return broker.close(); });
  const args = ['bookmarks', 'add', '--url', 'https://example.test', '--request-id', 'bookmark-late', '--json'];
  const cli = extra => new Promise(resolve => execFile(process.execPath, [join(root, 'cli/beside.mjs'), ...args, ...extra], { env: { ...process.env, BESIDE_CONTROL_DIR: directory } }, (error, stdout) => resolve({ code: error?.code ?? 0, body: JSON.parse(stdout) })));
  const first = await cli(['--timeout', '200ms']); assert.equal(first.body.error.code, 'outcome_unknown'); assert.equal(f.writes, 1);
  release(); const result = await cli([]); assert.equal(result.code, 0, JSON.stringify(result));
  assert.equal(f.writes, 1); assert.equal(f.items.size, 1); assert(result.body.result.item.guid);
});
