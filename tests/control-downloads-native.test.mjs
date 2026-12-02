import test from 'node:test';
import assert from 'node:assert/strict';
import { createDownloadsControl } from '../browser/BesideDownloads.sys.mjs';

function fixture(t, options = {}) {
  const lists = [false, true].map(() => ({ rows: [], views: new Set(),
    addView(v) { this.views.add(v); for (const d of this.rows) v.onDownloadAdded(d); },
    removeView(v) { this.views.delete(v); },
    change(d, fields) { Object.assign(d, fields); for (const v of this.views) v.onDownloadChanged(d); },
    remove(d) { this.rows = this.rows.filter(x => x !== d); for (const v of this.views) v.onDownloadRemoved(d); },
    add(d) { this.rows.push(d); for (const v of this.views) v.onDownloadAdded(d); } }));
  const stats = [], signals = new Set();
  const control = createDownloadsControl({ idPrefix: 'fixture', timers: { setTimeout, clearTimeout }, Downloads: { PUBLIC: 0, PRIVATE: 1,
    getList: options.getList || (async type => lists[type]) }, DownloadsCommon: options.common, File: options.File, IOUtils: { async stat(path) {
      stats.push(path); return options.stat ? options.stat(path) : { size: 42 };
    } } });
  t.after(() => control.dispose());
  function signal() {
    const c = new AbortController(), s = c.signal;
    const add = s.addEventListener.bind(s), remove = s.removeEventListener.bind(s);
    s.addEventListener = (type, fn, opts) => { signals.add(fn); add(type, fn, opts); };
    s.removeEventListener = (type, fn) => { signals.delete(fn); remove(type, fn); };
    return c;
  }
  return { ...control, lists, stats, signal, signals };
}
function download(fields = {}) {
  return { target: { path: '/synthetic/same.bin', exists: true, size: 20 },
    source: { url: 'https://user:password@example.test/file' }, currentBytes: 20,
    totalBytes: 42, progress: 47, hasProgress: true, stopped: false,
    start() { assert.fail('must never start'); }, cancel() { assert.fail('must never cancel'); }, ...fields };
}
const tick = () => new Promise(resolve => setImmediate(resolve));

test('open reveal request GUI helpers; remove terminal list object without deleting files or peers', async t => {
  const calls = [];
  const f = fixture(t, { stat: async () => ({ type: 'regular', size: 42 }), common: {
    async openDownload(d, options) { calls.push(['open', d, options]); }, showDownloadedFile(file) { calls.push(['reveal', file.path]); }
  }, File: class { constructor(path) { this.path = path; } } });
  const d = download({ succeeded: true, stopped: true }), peer = download();
  f.lists[0].rows.push(d, peer);
  const id = (await f.handle('list')).items[0].id;
  assert.equal((await f.handle('open', { id })).status, 'accepted');
  assert.equal((await f.handle('reveal', { id })).status, 'accepted');
  assert.deepEqual(calls, [['open', d, { openWhere: 'tab' }], ['reveal', d.target.path]]);
  assert.equal((await f.handle('remove', { id })).status, 'completed');
  assert.deepEqual(f.lists[0].rows, [peer]); assert.equal((await f.handle('show', { id })).error, 'not_found');
  const peerId = (await f.handle('list')).items[0].id;
  for (const action of ['open', 'reveal', 'remove']) assert.equal((await f.handle(action, { id: peerId })).error, 'invalid_state');
  assert.equal(calls.length, 2); assert.equal(f.signals.size, 0);
});

test('download native open resolves the MOZ_SRC_FILES GUI helper URI', async t => {
  const calls=[];t.after(()=>{delete globalThis.ChromeUtils;});
  globalThis.ChromeUtils={importESModule(uri){
    assert.equal(uri,'moz-src:///browser/components/downloads/DownloadsCommon.sys.mjs');
    return {DownloadsCommon:{async openDownload(d,options){calls.push([d,options]);}}};
  }};
  const f=fixture(t,{stat:async()=>({type:'regular',size:42})}), d=download({stopped:true,succeeded:true});
  f.lists[0].rows.push(d);const id=(await f.handle('list')).items[0].id;
  assert.equal((await f.handle('open',{id})).status,'accepted');assert.deepEqual(calls,[[d,{openWhere:'tab'}]]);
});

test('open reveal distinguish pre-effect stat failure from an admitted native failure and release busy', async t => {
  let statFails=true, effectFails=false;const calls=[];
  const f=fixture(t,{stat:async()=>{if(statFails)throw Error('private path');return {type:'regular',size:42};},common:{
    async openDownload(){calls.push('open');if(effectFails)throw Error('native failure');},
    showDownloadedFile(){calls.push('reveal');if(effectFails)throw Error('native failure');}
  },File:class{constructor(path){this.path=path;}}});
  f.lists[0].rows.push(download({stopped:true,succeeded:true}));const id=(await f.handle('list')).items[0].id;
  for(const action of ['open','reveal']) assert.deepEqual(await f.handle(action,{id}),{error:'invalid_state'});
  assert.deepEqual(calls,[]);statFails=false;effectFails=true;
  for(const action of ['open','reveal']) assert.deepEqual(await f.handle(action,{id}),{error:'outcome_unknown'});
  effectFails=false;
  for(const action of ['open','reveal']) assert.equal((await f.handle(action,{id})).status,'accepted');
  assert.deepEqual(calls,['open','reveal','open','reveal']);
});

test('cancel cleans stopped failed partial data without requiring canceled and rejects resumed or completed races', async t => {
  const f = fixture(t), calls = [];
  const d = download({ stopped: true, canceled: false, error: new Error('synthetic transfer failure'), hasPartialData: true,
    async cancel() { calls.push('cancel-noop'); },
    async removePartialData() { calls.push('remove'); this.hasPartialData = false; } });
  f.lists[0].rows.push(d); const id = (await f.handle('list')).items[0].id;
  assert.deepEqual(await f.handle('cancel', { id }), { id, action: 'cancel', status: 'completed' });
  assert.deepEqual(calls, ['cancel-noop', 'remove']); assert.equal(d.canceled, false); assert.equal(d.hasPartialData, false);
  for (const fields of [{ stopped: false }, { succeeded: true }]) {
    Object.assign(d, { stopped: true, succeeded: false, hasPartialData: true,
      removePartialData: async () => { d.hasPartialData = false; Object.assign(d, fields); } });
    assert.deepEqual(await f.handle('cancel', { id }), { error: 'outcome_unknown' });
  }
});

test('write controls exact public/private object and separate start acceptance from transfer completion', async t => {
  const f = fixture(t); const calls = [];
  const d = download({ hasPartialData: true, canceled: false,
    async cancel() { calls.push('cancel'); this.canceled = true; this.stopped = true; },
    async removePartialData() { calls.push('remove'); this.hasPartialData = false; },
    start() { calls.push('start'); this.stopped = false; this.canceled = false; return new Promise(() => {}); } });
  const other = download(); f.lists[1].rows.push(d); f.lists[0].rows.push(other);
  const id = (await f.handle('list', { scope: 'private' })).items[0].id;
  assert.deepEqual(await f.handle('pause', { id }), { id, action: 'pause', status: 'completed' });
  assert.equal(d.hasPartialData, true);
  assert.deepEqual(await f.handle('resume', { id }), { id, action: 'resume', status: 'accepted' });
  assert.deepEqual(await f.handle('cancel', { id }), { id, action: 'cancel', status: 'completed' });
  assert.equal(d.hasPartialData, false);
  assert.deepEqual(await f.handle('retry', { id }), { id, action: 'retry', status: 'accepted' });
  assert.deepEqual(calls, ['cancel', 'start', 'cancel', 'remove', 'start']);
  assert.equal(other.stopped, false); assert.equal(f.signals.size, 0); assert.deepEqual(f.stats, []);
});

test('write rejects stale IDs, completed/blocked/ineligible rows and expired admission before effects', async t => {
  const f = fixture(t);
  for (const fields of [{ succeeded: true, stopped: true }, { hasBlockedData: true }, { stopped: true }]) {
    const d = download(fields); f.lists[0].add(d);
    const id = (await f.handle('list')).items.at(-1).id;
    for (const action of ['pause', 'resume', 'cancel', 'retry']) assert.deepEqual(await f.handle(action, { id }), { error: 'invalid_state' });
    f.lists[0].remove(d); assert.deepEqual(await f.handle('cancel', { id }), { error: 'not_found' });
  }
  const d = download({ hasPartialData: true }); f.lists[0].add(d);
  const id = (await f.handle('list')).items[0].id;
  assert.deepEqual(await f.handle('pause', { id }, { deadline: Date.now() - 1 }), { error: 'timeout' });
});

test('admitted cancellation is not undone by caller abort/deadline; failures and completion race stay unknown', async t => {
  const f = fixture(t); let finish;
  const d = download({ hasPartialData: true, cancel() { return new Promise(resolve => { finish = () => { this.stopped = true; this.canceled = true; resolve(); }; }); } });
  f.lists[0].add(d); const id = (await f.handle('list')).items[0].id;
  const c = f.signal(); const pending = f.handle('pause', { id }, { signal: c.signal, deadline: Date.now() + 10 });
  assert.deepEqual(await f.handle('pause', { id }), { error: 'busy' });
  c.abort(); await new Promise(resolve => setTimeout(resolve, 15)); finish();
  assert.equal((await pending).status, 'completed'); assert.equal(f.signals.size, 0);
  Object.assign(d, { stopped: false, canceled: false, cancel: async () => { d.succeeded = true; } });
  assert.deepEqual(await f.handle('pause', { id }), { error: 'outcome_unknown' });
  Object.assign(d, { succeeded: false, stopped: true, canceled: true, removePartialData: async () => { throw new Error('private path'); } });
  assert.deepEqual(await f.handle('cancel', { id }), { error: 'outcome_unknown' });
});

test('recent items remain discoverable beyond both list bounds', async t => {
  const f = fixture(t);
  for (let i = 0; i < 121; i++) f.lists[0].rows.push(download({ startTime: new Date(i * 1000), target: { path: `/synthetic/${i}.bin` } }));
  const first = await f.handle('list');
  assert.equal(first.total, 121); assert.equal(first.items.length, 50);
  assert.equal(first.items[0].name, '120.bin');
  const second = await f.handle('list', { limit: 100 });
  assert.equal(second.items.length, 100); assert.equal(second.truncated, true);
  assert.deepEqual(second.items.slice(0, 50).map(x => x.id), first.items.map(x => x.id));
});

test('wait rechecks terminal state after stat and rejects changed path', async t => {
  for (const changePath of [false, true]) {
    const stats = [];
    const f = fixture(t, { stat: path => new Promise(resolve => stats.push({ path, resolve })) });
    const d = download({ stopped: true, succeeded: true }); f.lists[0].rows.push(d);
    const id = (await f.handle('list')).items[0].id;
    let settled = false;
    const waiting = f.handle('wait', { id }).then(value => { settled = true; return value; });
    await tick(); assert.equal(stats.length, 1);
    f.lists[0].change(d, { stopped: false, succeeded: false,
      ...(changePath ? { target: { path: '/synthetic/new.bin' } } : {}) });
    stats[0].resolve({ size: 73 }); await tick();
    if (changePath) assert.deepEqual(await waiting, { error: 'unavailable' });
    else {
      assert.equal(settled, false);
      f.lists[0].change(d, { stopped: true, succeeded: true }); await tick();
      assert.equal(stats.length, 2); stats[1].resolve({ size: 91 });
      const result = await waiting; assert.equal(result.item.state, 'succeeded');
      assert.equal(result.item.target.size, 91);
    }
  }
});

test('bounded public/private lists preserve exact stable identities and redact credentials', async t => {
  const f = fixture(t); const a = download(), b = download(), p = download();
  f.lists[0].rows.push(a, b); f.lists[1].rows.push(p);
  const first = await f.handle('list', { limit: 1 });
  assert.equal(first.total, 2); assert.equal(first.truncated, true);
  assert.equal(first.items[0].sourceURL, 'https://example.test/file');
  assert.equal(first.items[0].target.observation, 'cached');
  const all = await f.handle('list', { scope: 'all' });
  assert.equal(all.total, 3); assert.equal(new Set(all.items.map(x => x.id)).size, 3);
  assert.equal(all.items[0].id, first.items[0].id);
  assert.deepEqual(all.items.map(x => x.private), [false, false, true]);
  assert.equal((await f.handle('list', { scope: 'private' })).total, 1);
  assert.deepEqual(f.stats, []);
  assert.equal((await f.handle('show', { id: first.items[0].id })).item.target.size, 42);
  f.lists[0].remove(a); f.lists[0].add(a);
  assert.deepEqual(await f.handle('show', { id: first.items[0].id }), { error: 'not_found' });
  assert.notEqual((await f.handle('list')).items.at(-1).id, first.items[0].id);
});

test('wait observes exact object, terminal success and current missing target independently', async t => {
  const f = fixture(t, { stat: async () => { throw { name: 'NotFoundError', message: 'secret' }; } });
  const a = download(), b = download(); f.lists[0].rows.push(a, b);
  const { items } = await f.handle('list'); const c = f.signal();
  const pending = f.handle('wait', { id: items[0].id }, { signal: c.signal });
  f.lists[0].change(b, { stopped: true, succeeded: true });
  let completed = false; pending.then(() => { completed = true; }); await tick(); assert.equal(completed, false);
  f.lists[0].change(a, { stopped: true, succeeded: true });
  const result = await pending;
  assert.equal(result.item.state, 'succeeded'); assert.equal(result.item.succeeded, true);
  assert.deepEqual(result.item.target, { observation: 'stat', exists: false, size: null });
  assert.equal(f.signals.size, 0);
});

test('failure, canceled, blocked, stopped and partial never become success', async t => {
  const f = fixture(t);
  for (const [state, fields] of [['failed', { error: new Error('secret path') }],
    ['canceled', { canceled: true, hasPartialData: true }], ['blocked', { hasBlockedData: true }], ['stopped', {}]]) {
    const d = download({ stopped: true, ...fields }); f.lists[0].add(d);
    const id = (await f.handle('list')).items.at(-1).id;
    const result = await f.handle('wait', { id });
    assert.equal(result.item.state, state); assert.equal(result.item.succeeded, false);
    assert.equal(JSON.stringify(result).includes('secret'), false);
  }
});

test('timeout, abort, remove and dispose terminate observation and release listeners', async t => {
  const f = fixture(t); const d = download(); f.lists[0].rows.push(d);
  const id = (await f.handle('list')).items[0].id;
  const timed = f.signal();
  assert.deepEqual(await f.handle('wait', { id }, { signal: timed.signal, deadline: Date.now() + 15 }), { error: 'timeout' });
  assert.equal(f.signals.size, 0);
  const c = f.signal(); const interrupted = f.handle('wait', { id }, { signal: c.signal }); c.abort();
  assert.deepEqual(await interrupted, { error: 'interrupted' }); assert.equal(f.signals.size, 0);
  const removed = f.handle('wait', { id }); f.lists[0].remove(d);
  assert.deepEqual(await removed, { error: 'not_found' });
  f.lists[0].add(d); const newId = (await f.handle('list')).items[0].id;
  const waiting = f.handle('wait', { id: newId }); f.dispose();
  assert.deepEqual(await waiting, { error: 'unavailable' });
  assert.equal(f.lists[0].views.size, 0);
  assert.deepEqual(await f.handle('show', { id: newId }), { error: 'unavailable' });
});

test('hung stat is bounded, late result is ignored and other queries proceed', async t => {
  let release; const f = fixture(t, { stat: () => new Promise(resolve => { release = resolve; }) });
  f.lists[0].rows.push(download({ stopped: true, succeeded: true }));
  const id = (await f.handle('list')).items[0].id; const c = f.signal();
  const waiting = f.handle('wait', { id }, { signal: c.signal, deadline: Date.now() + 15 });
  assert.equal((await f.handle('list')).total, 1);
  assert.deepEqual(await waiting, { error: 'timeout' }); assert.equal(f.signals.size, 0);
  release({ size: 42 }); await tick();
  assert.deepEqual(await f.handle('show', { id: 'unknown' }), { error: 'not_found' });
});

test('hung list initialization cannot exceed deadline and late initialization is disposed', async t => {
  let release; const f = fixture(t, { getList: () => new Promise(resolve => { release = resolve; }) });
  assert.deepEqual(await f.handle('list', {}, { deadline: Date.now() + 15 }), { error: 'timeout' });
  f.dispose(); release(f.lists[0]); await tick(); assert.equal(f.lists[0].views.size, 0);
});

test('invalid limits/deadlines and pre-abort do no IO; wait concurrency is bounded', async t => {
  const f = fixture(t); const c = f.signal(); c.abort();
  assert.deepEqual(await f.handle('list', {}, { signal: c.signal }), { error: 'interrupted' });
  for (const params of [{ scope: 'bad' }, { limit: 101 }, { path: '/secret' }])
    assert.deepEqual(await f.handle('list', params), { error: 'invalid_request' });
  assert.deepEqual(await f.handle('list', {}, { deadline: Infinity }), { error: 'invalid_request' });
  assert.deepEqual(f.stats, []); assert.equal(f.lists[0].views.size, 0);
  f.lists[0].rows.push(download()); const id = (await f.handle('list')).items[0].id;
  const waits = Array.from({ length: 64 }, () => f.handle('wait', { id }));
  assert.deepEqual(await f.handle('wait', { id }), { error: 'busy' });
  f.dispose(); assert.ok((await Promise.all(waits)).every(x => x.error === 'unavailable'));
});
