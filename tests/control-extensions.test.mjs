import test from 'node:test';
import assert from 'node:assert/strict';
import { createExtensionsControl } from '../browser/BesideExtensions.sys.mjs';
const until = () => Date.now() + 10000;
function fixture() {
  const rows = new Map(), calls = [];
  const manager = { PERM_CAN_ENABLE: 1, PERM_CAN_DISABLE: 2, PERM_CAN_UNINSTALL: 4,
    async getAddonsByTypes(types) { assert.deepEqual(types, ['extension']); return [...rows.values()]; },
    async getAddonByID(id) { return rows.get(id) ?? null; } };
  function add(id, extra = {}) {
    const a = { id, type: 'extension', name: 'Synthetic', version: '1', userDisabled: true, isActive: false, permissions: 7,
      async enable() { calls.push(['enable', id]); this.userDisabled = false; },
      async disable() { calls.push(['disable', id]); this.userDisabled = true; },
      async uninstall() { calls.push(['remove', id]); rows.delete(id); }, ...extra };
    rows.set(id, a); return a;
  }
  return { handle: createExtensionsControl({ AddonManager: manager }), rows, calls, add };
}
test('exact extension list and permitted changes confirm native state, preserve peer', async () => {
  const f = fixture(), a = f.add('a@test'), b = f.add('b@test');
  assert.equal((await f.handle('list', {}, until())).items.length, 2);
  assert.deepEqual(await f.handle('enable', { id: a.id }, until()), { id: a.id, status: 'enabled' });
  assert.equal(a.isActive, false); // user setting is not an active/runtime claim.
  assert.equal((await f.handle('disable', { id: a.id }, until())).status, 'disabled');
  assert.equal((await f.handle('remove', { id: a.id }, until())).status, 'removed');
  assert.equal(f.rows.get(b.id), b); assert.equal(b.userDisabled, true);
  assert.deepEqual(f.calls.map(x => x[0]), ['enable', 'disable', 'remove']);
});
test('locked, unseen permission prompt, missing, expired and late native failures are honest', async () => {
  const f = fixture();
  for (const extra of [{ isSystem: true }, { isBuiltin: true }, { permissions: 0 }]) {
    f.add('a@test', extra); assert.equal((await f.handle('enable', { id: 'a@test' }, until())).reason, 'locked');
  }
  f.add('a@test', { isWebExtension: true, seen: false, installPermissions: { origins: ['https://synthetic.test/*'], permissions: [] } });
  assert.equal((await f.handle('enable', { id: 'a@test' }, until())).reason, 'unsupported');
  assert.equal((await f.handle('remove', { id: 'missing' }, until())).reason, 'not_found');
  assert.equal((await f.handle('remove', { id: 'a@test' }, 1)).reason, 'deadline');
  assert.equal(f.calls.length, 0);
  f.add('enabled@test',{userDisabled:false,permissions:6});
  assert.equal((await f.handle('enable',{id:'enabled@test'},until())).reason,'already_enabled');
  assert.equal(f.calls.length,0);
  f.add('a@test', { async enable() { throw new Error('private native details'); } });
  assert.deepEqual(await f.handle('enable', { id: 'a@test' }, until()), { error: 'management_failed', reason: 'unknown' });
  f.add('a@test', { async uninstall() {} });
  assert.equal((await f.handle('remove', { id: 'a@test' }, until())).reason, 'unknown');
});

test('panel listing can mark built-in and system extensions as locked', async () => {
  const f = fixture();
  f.add('user@test');
  f.add('builtin@test', { isBuiltin: true });
  f.add('system@test', { isSystem: true });
  const handle = createExtensionsControl({ AddonManager: {
    PERM_CAN_ENABLE: 1, PERM_CAN_DISABLE: 2, PERM_CAN_UNINSTALL: 4,
    async getAddonsByTypes(types) { assert.deepEqual(types, ['extension']); return [...f.rows.values()]; },
    async getAddonByID(id) { return f.rows.get(id) ?? null; },
  }, includeLocked: true });
  const rows = (await handle('list', {}, until())).items;
  assert.deepEqual(rows.map(row => [row.id, row.locked]), [
    ['user@test', false], ['builtin@test', true], ['system@test', true],
  ]);
});
