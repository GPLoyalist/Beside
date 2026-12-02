import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../browser/BesideSettings.sys.mjs', import.meta.url), 'utf8');
function fixture() {
  const a = { id: 'native-a', name: '검색 A', hidden: false, secret: 'PRIVATE_TEMPLATE' };
  const b = { id: 'native-b', name: '검색 B', hidden: false };
  const calls = [], privateEngine = { id: 'private-only' };
  const search = {
    CHANGE_REASON: { USER: 'user' }, visibleEngines: [a, b], defaultEngine: a, defaultPrivateEngine: privateEngine,
    async init() { calls.push('init'); },
    async getVisibleEngines() { return this.visibleEngines; },
    async setDefault(engine, reason) { calls.push(['set', engine, reason]); this.defaultEngine = engine; },
  };
  const store = { SETTING_USER_SET: 'user-set', async initialize() {}, getSetting() { return null; }, select(...args) { calls.push(['extension', ...args]); } };
  const Services = { search, startup: { shuttingDown: false } };
  const scope = { Services, TextEncoder, ChromeUtils: { importESModule(path) {
    if (path === 'moz-src:///toolkit/components/search/SearchService.sys.mjs') return { SearchService: search };
    assert.equal(path, 'resource://gre/modules/ExtensionSettingsStore.sys.mjs'); return { ExtensionSettingsStore: store };
  } } };
  vm.runInNewContext(source.replaceAll('export function ', 'function ').replaceAll('export async function ', 'async function ') + '\nthis.handle = handleSearchEngines;', scope);
  const invoke = (action, params = {}, stop) => scope.handle(action, { deadline: Date.now() + 4000, ...params }, stop).then(value => JSON.parse(JSON.stringify(value)));
  return { a, b, search, calls, privateEngine, store, invoke, Services };
}

test('native visible catalog and current getter project only IDs/names without writes', async () => {
  const f = fixture(), result = await f.invoke('list');
  assert.deepEqual(result, { engines: [{ id: 'native-a', name: '검색 A' }, { id: 'native-b', name: '검색 B' }], defaultId: 'native-a', changed: false });
  assert.equal(JSON.stringify(result).includes('PRIVATE_TEMPLATE'), false);
  assert.deepEqual(f.calls, ['init']);
});
test('exact ID uses GUI USER setter and extension selection without touching private default', async () => {
  const f = fixture(); f.store.getSetting = () => ({});
  const result = await f.invoke('default', { id: 'native-b' });
  assert.equal(result.defaultId, 'native-b'); assert.equal(result.changed, true);
  assert.deepEqual(f.calls[1], ['set', f.b, 'user']);
  assert.deepEqual(f.calls[2], ['extension', 'user-set', 'default_search', 'defaultSearch']);
  assert.equal(f.search.defaultPrivateEngine, f.privateEngine);
  assert.equal((await f.invoke('default', { id: 'native-b' })).changed, false);
});
test('missing/name/hidden engine and malformed params are refused without native selection', async () => {
  const f = fixture();
  for (const id of ['missing', '검색 B']) assert.deepEqual(await f.invoke('default', { id }), { error: 'engine_not_found' });
  for (const params of [{ id: '' }, { id: '\ud800' }, { id: 'native-b', private: true }, { id: 'native-b', deadline: 0 }]) assert.deepEqual(await f.invoke('default', params), { error: 'invalid_params' });
  assert.deepEqual(await f.invoke('list', { id: 'native-a' }), { error: 'invalid_params' });
  f.store.initialize = async () => { f.b.hidden = true; };
  assert.deepEqual(await f.invoke('default', { id: 'native-b' }), { error: 'engine_not_found' });
  assert.equal(f.calls.some(row => Array.isArray(row)), false);
});
test('admission is rechecked after init and extension readiness, before any effect', async () => {
  for (const point of ['init', 'extension']) {
    const f = fixture(); let stopping = false;
    if (point === 'init') f.search.init = async () => { stopping = true; };
    else f.store.initialize = async () => { stopping = true; };
    assert.deepEqual(await f.invoke('default', { id: 'native-b' }, () => stopping), { error: 'stopping' });
    assert.equal(f.calls.some(row => Array.isArray(row)), false);
  }
});
test('post-admission failure/readback/deadline is unknown, never fabricated success', async () => {
  for (const mode of ['throw', 'readback', 'stopping', 'extension']) {
    const f = fixture();
    f.search.setDefault = async engine => { if (mode === 'throw') throw new Error('SECRET'); if (mode !== 'readback') f.search.defaultEngine = engine; if (mode === 'stopping') f.Services.startup.shuttingDown = true; };
    if (mode === 'extension') { f.store.getSetting = () => ({}); f.store.select = () => { throw new Error('SECRET'); }; }
    assert.deepEqual(await f.invoke('default', { id: 'native-b' }), { error: 'outcome_unknown' });
  }
});
test('unresolved native write retains busy until its actual promise settles', async () => {
  const f = fixture(); let release, entered;
  const started = new Promise(resolve => { entered = resolve; });
  f.search.setDefault = async engine => { entered(); await new Promise(resolve => { release = resolve; }); f.search.defaultEngine = engine; };
  const pending = f.invoke('default', { id: 'native-b' }); await started;
  assert.deepEqual(await f.invoke('default', { id: 'native-a' }), { error: 'busy' });
  release(); assert.equal((await pending).defaultId, 'native-b');
  assert.equal((await f.invoke('list')).defaultId, 'native-b');
});
test('catalog count, duplicates and UTF-8 response bytes are bounded', async () => {
  for (const mode of ['count', 'duplicate', 'bytes']) {
    const f = fixture();
    f.search.visibleEngines = mode === 'duplicate' ? [f.a, f.a] : Array.from({ length: mode === 'count' ? 257 : 100 }, (_, i) => ({ id: `id${i}`, name: '한'.repeat(256) }));
    assert.deepEqual(await f.invoke('list'), { error: 'search_limit' });
  }
});
