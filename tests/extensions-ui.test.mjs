import test from 'node:test';
import assert from 'node:assert/strict';
import { createExtensionsUI } from '../browser/BesideExtensions.sys.mjs';

test('extension settings UI lists installed add-ons and delegates enable/disable/remove', async () => {
  const calls = [];
  const items = [{ id: 'bitwarden@bitwarden.com', name: 'Bitwarden Password Manager', version: '2026.12', active: true, userDisabled: false, canEnable: false, canDisable: true, canRemove: true },
    { id: 'formautofill@mozilla.org', name: 'Form Autofill', version: '1.0.1', active: true, userDisabled: false, canEnable: false, canDisable: true, canRemove: false, locked: true }];
  const visibleItems = [items[0]];
  const ui = createExtensionsUI({
    handleExtensions: async (action, params) => {
      calls.push([action, params]);
      if (action === 'list') return { items };
      if (params.id !== items[0].id) return { error: 'management_failed', reason: 'not_found' };
      return { id: params.id, status: { enable: 'enabled', disable: 'disabled', remove: 'removed' }[action] };
    },
    openAddonsManager: () => { throw new Error('not used'); },
    openURL: () => { throw new Error('not used'); },
    now: () => 1000,
  });
  const win = {};
  assert.deepEqual(await ui(win, { action: 'list' }), { ok: true, action: 'list', state: { items: visibleItems } });
  assert.deepEqual(await ui(win, { action: 'disable', id: items[0].id }), {
    ok: true, action: 'disable', id: items[0].id, result: { id: items[0].id, status: 'disabled' }, state: { items: visibleItems },
  });
  assert.deepEqual(await ui(win, { action: 'remove', id: items[0].id }), {
    ok: true, action: 'remove', id: items[0].id, result: { id: items[0].id, status: 'removed' }, state: { items: visibleItems },
  });
  assert.deepEqual(await ui(win, { action: 'enable', id: 'missing@example.com' }), {
    ok: false, action: 'enable', error: 'management_failed', reason: 'not_found',
  });
  assert.deepEqual(await ui(win, { action: 'install', id: items[0].id }), {
    ok: false, action: 'install', error: 'management_failed', reason: 'invalid',
  });
  assert.deepEqual(await ui(win, { action: 'disable', id: '' }), {
    ok: false, action: 'disable', error: 'management_failed', reason: 'invalid',
  });
  assert.deepEqual(calls, [
    ['list', {}],
    ['disable', { id: items[0].id }],
    ['list', {}],
    ['remove', { id: items[0].id }],
    ['list', {}],
    ['enable', { id: 'missing@example.com' }],
  ]);
});

test('extension settings UI opens the native Add-ons Manager and AMO in the exact window', async () => {
  const calls = [];
  const ui = createExtensionsUI({
    handleExtensions: async () => { throw new Error('not used'); },
    openAddonsManager: win => calls.push(['manager', win]),
    openURL: (win, url) => calls.push(['url', win, url]),
  });
  const win = {};
  assert.deepEqual(await ui(win, { action: 'open-manager' }), { ok: true, action: 'open-manager' });
  assert.deepEqual(await ui(win, { action: 'browse' }), { ok: true, action: 'browse' });
  assert.deepEqual(calls, [['manager', win], ['url', win, 'https://addons.mozilla.org/firefox/']]);
});
