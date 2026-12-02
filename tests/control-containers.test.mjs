import test from 'node:test';
import assert from 'node:assert/strict';
import { createContainersControl, handleContainers } from '../browser/BesideContainers.sys.mjs';
const until = () => Date.now() + 10000;
test('container native entrypoint resolves the MOZ_SRC_FILES service URI', t => {
  t.after(()=>{delete globalThis.ChromeUtils;delete globalThis.Services;});
  let calls=0;
  globalThis.ChromeUtils={importESModule(uri){
    assert.equal(uri,'moz-src:///toolkit/components/contextualidentity/ContextualIdentityService.sys.mjs');calls++;
    return {ContextualIdentityService:{getPublicIdentities:()=>[]}};
  }};
  globalThis.Services={prefs:{getBoolPref:()=>true},policies:{isAllowed:()=>true}};
  assert.deepEqual(handleContainers('list',{},until()),{items:[]});assert.equal(calls,1);
});
function fixture() {
  const rows = new Map(), calls = [], used = new Set(); let enabled = true, next = 1;
  const service = { containerIcons: ['fingerprint', 'briefcase'], containerColors: ['blue', 'red'],
    getPublicIdentities: () => [...rows.values()], getPublicIdentityFromId: id => rows.get(id), getUserContextLabel: () => 'Localized', countContainerTabs: id => used.has(id) ? 1 : 0,
    create(name, icon, color) { const i = { userContextId: next++, name, icon, color }; rows.set(i.userContextId, i); calls.push('create'); return { ...i }; },
    update(id, name, icon, color) { calls.push('update'); Object.assign(rows.get(id), { name, icon, color }); return true; },
    remove(id) { calls.push('remove'); return rows.delete(id); } };
  const Services = { prefs: { getBoolPref: () => enabled }, policies: { isAllowed: () => true } };
  return { handle: createContainersControl({ ContextualIdentityService: service, Services }), service, rows, used, calls, disable() { enabled = false; } };
}
test('public container create/update/readback/remove preserve peers and never close used tabs', () => {
  const f = fixture(), a = f.handle('create', { name: 'A' }, until()).item;
  const b = f.handle('create', { name: 'B', color: 'red' }, until()).item;
  assert.equal(f.handle('list', {}, until()).items.length, 2);
  assert.deepEqual(f.handle('update', { id: a.id, name: 'A2' }, until()).item, { ...a, name: 'A2' });
  f.used.add(a.id); assert.equal(f.handle('remove', { id: a.id }, until()).reason, 'in_use');
  assert.equal(f.calls.filter(x => x === 'remove').length, 0);
  f.used.clear(); assert.deepEqual(f.handle('remove', { id: a.id }, until()), { id: a.id, status: 'removed' });
  assert.equal(f.rows.get(b.id).name, 'B');
});
test('disabled UI, system/missing identity, invalid values and expiry produce no write; bad readback unknown', () => {
  const f = fixture();
  for (const [action, params] of [['remove', { id: 999 }], ['remove', { id: 0 }], ['create', { name: 'x', icon: 'arbitrary' }], ['create', { name: ' ' }]]) assert.ok(f.handle(action, params, until()).error);
  assert.equal(f.handle('create', { name: 'x' }, 1).reason, 'deadline');
  assert.equal(f.calls.length, 0);
  f.disable(); assert.equal(f.handle('create', { name: 'x' }, until()).reason, 'unsupported'); assert.equal(f.calls.length, 0);
  const g = fixture(), a = g.handle('create', { name: 'x' }, until()).item;
  g.service.update = () => true;
  assert.equal(g.handle('update', { id: a.id, name: 'changed' }, until()).reason, 'unknown');
});
