// Actual Firefox module/method bodies with synthetic permissions; no GUI/OS proof.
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
const tabId = 't' + 'a'.repeat(16), otherId = 't' + 'b'.repeat(16);
function fixture() {
  const f = { now: Date.now(), writes: 0, stored: [], temporary: [], global: [], locks: new Set(), defaults: { geo: 0, 'desktop-notification': 0 } };
  const principal = { schemeIs: scheme => scheme === 'https', originNoSuffix: 'https://example.test' };
  const win = { private: false }, global = { documentPrincipal: principal };
  const browser = { contentPrincipal: principal, currentURI: { spec: 'https://example.test/page', scheme: 'https' }, documentURI: { spec: 'https://example.test/page' }, browsingContext: { currentWindowGlobal: global } };
  const tab = { linkedPanel: 'p', linkedBrowser: browser, hasAttribute: () => f.lazy === true };
  const Services = { startup: {}, prefs: { prefIsLocked: pref => f.locks.has(pref) } };
  const sp = { UNKNOWN: 0, PROMPT: 3, ALLOW: 1, BLOCK: 2,
    ...Object.fromEntries(['temporary', 'session', 'persistent', 'policy', 'global'].map(name => ['SCOPE_' + name.toUpperCase(), name])),
    getAllByPrincipal(p) { assert.equal(p, principal); if (f.readError) throw Error('/private/secret'); return f.stored; },
    getAllForBrowser(b) { assert.equal(b, browser); return [...f.temporary, ...f.global, ...f.stored]; },
    getDefault(id) { return f.defaults[id]; },
    getAvailableStates() { return [0, 1, 2]; },
    getForPrincipal(p, id, b) {
      assert.equal(p, principal); assert.equal(b, browser);
      f.onRead?.();
      const stored = f.stored.find(item => item.id === id), temporary = f.temporary.find(item => item.id === id);
      return (stored?.state !== f.defaults[id] && stored) || temporary || { state: f.defaults[id], scope: 'persistent' };
    },
    setForPrincipal(p, id, state, scope, b) {
      assert.equal(p, principal); assert.equal(b, browser); assert.equal(scope, 'persistent'); f.writes++;
      if (f.writeError) throw Error('/private/secret');
      if (!f.ignoreWrite) { f.stored = f.stored.filter(item => item.id !== id); f.temporary = f.temporary.filter(item => item.id !== id);
        if (state !== f.defaults[id]) f.stored.push({ id, state, scope: win.private ? 'session' : scope }); }
      f.afterWrite?.();
    },
    removeFromPrincipal(p, id, b) {
      assert.equal(p, principal); assert.equal(b, browser); f.writes++;
      f.stored = f.stored.filter(item => item.id !== id); f.temporary = f.temporary.filter(item => item.id !== id); f.afterWrite?.();
    },
  };
  const source = readFileSync(join(root, 'browser/BesidePermissions.sys.mjs'), 'utf8').replace(/^import .*;\n/gm, '').replace(/^export /gm, '');
  const handlePermissions = new Function('SitePermissions', 'Services', 'Date', source + '\nreturn handlePermissions;')(sp, Services, class extends Date { static now() { return f.now; } });
  const control = readFileSync(join(root, 'browser/BesideControl.sys.mjs'), 'utf8');
  const method = control.slice(control.indexOf('  permissions(action, params, deadline) {'), control.indexOf('  async screenshotPage('));
  const receiver = { findTab: id => !f.closed && id === tabId ? { tab, win } : null };
  receiver.permissions = new Function('handlePermissions', 'Services', 'PrivateBrowsingUtils', 'pageKind', 'URL', `return ({${method}}).permissions;`)(handlePermissions, Services, { isWindowPrivate: w => w.private }, () => f.page ?? 'web', URL);
  f.run = (action, params = { tab: tabId }) => receiver.permissions(action, params, f.now + 1000);
  f.request = async (_op, _scope, args) => { const value = receiver.permissions(args.action, args.params, args.deadline); if (f.hold && args.action !== 'list') await f.hold(); return value; };
  f.adapter = browserControl({ request: (...args) => f.request(...args) }, () => true);
  return Object.assign(f, { browser, principal, tab, win, globalObject: global });
}
test('two rows distinguish defaults/override/temporary and native set normalization/private session/reset', () => {
  const f = fixture();
  assert.deepEqual(f.run('list').items.map(row => [row.id, row.state, row.scope, row.explicit]), [['geo', 'ask', 'default', false], ['desktop-notification', 'ask', 'default', false]]);
  f.temporary.push({ id: 'geo', state: 2, scope: 'temporary' });
  assert.equal(f.run('list').items[0].scope, 'temporary'); assert.equal(f.run('list').items[0].explicit, false);
  f.stored.push({ id: 'desktop-notification', state: 2, scope: 'persistent' });
  f.win.private = true;
  const set = f.run('set', { tab: tabId, permission: 'geo', state: 'allow' });
  assert.equal(set.private, true); assert.equal(set.items[0].scope, 'session'); assert.equal(set.items[0].explicit, true);
  assert.equal(f.run('reset', { tab: tabId, permission: 'geo' }).items[0].scope, 'default');
  assert.equal(f.stored[0].id, 'desktop-notification');
  f.defaults.geo = 1;
  assert.equal(f.run('set', { tab: tabId, permission: 'geo', state: 'allow' }).items[0].explicit, false);
});
test('policy/custom global/pref locks and unavailable/lazy/changed document reject before write', () => {
  for (const kind of ['policy', 'global', 'pref']) {
    const f = fixture();
    if (kind === 'policy') { f.stored.push({ id: 'geo', state: 0, scope: 'policy' }); f.temporary.push({ id: 'geo', state: 2, scope: 'temporary' }); }
    else if (kind === 'global') f.global.push({ id: 'geo', state: 0, scope: 'global' });
    else f.locks.add('permissions.default.geo');
    assert.equal(f.run('list').items[0].locked, true);
    for (const action of ['set', 'reset']) assert.equal(f.run(action, { tab: tabId, permission: 'geo', ...(action === 'set' ? { state: 'allow' } : {}) }).reason, 'locked');
    assert.equal(f.writes, 0);
  }
  for (const kind of ['closed', 'lazy', 'page', 'changed', 'deadline']) {
    const f = fixture();
    if (kind === 'changed') f.onRead = () => { f.browser.browsingContext.currentWindowGlobal = {}; };
    else if (kind === 'deadline') f.onRead = () => { f.now += 2000; };
    else f[kind] = kind === 'page' ? 'internal' : true;
    assert.ok(f.run('set', { tab: tabId, permission: 'geo', state: 'allow' }).error); assert.equal(f.writes, 0);
  }
  assert.throws(() => checkParams(command('permissions.set'), { tab: tabId, permission: 'camera', state: 'allow' }));
  assert.throws(() => checkParams(command('permissions.set'), { tab: tabId, permission: 'geo', state: 'ask' }));
});
test('pre-read versus started exception/readback/document uncertainty remains sanitized', async () => {
  const args = { tab: tabId, permission: 'geo', state: 'allow' };
  const pre = fixture(); pre.readError = true; assert.equal(pre.run('set', args).reason, 'read_failed'); assert.equal(pre.writes, 0);
  for (const kind of ['writeError', 'ignoreWrite', 'readback', 'changed']) {
    const f = fixture();
    if (kind === 'readback') f.afterWrite = () => { f.readError = true; };
    else if (kind === 'changed') f.afterWrite = () => { f.browser.contentPrincipal = {}; };
    else f[kind] = true;
    await assert.rejects(f.adapter.permissions('set', args, { deadline: Date.now() + 1000 }), error => error.code === 'outcome_unknown' && !JSON.stringify(error).includes('/private/secret'));
    assert.equal(f.writes, 1);
  }
});
test('adapter rejects wrong identity/duplicate rows/credentials/private extras and false successful readback', async () => {
  const valid = fixture().run('list');
  for (const value of [{ ...valid, tab: otherId }, { ...valid, items: [valid.items[0], valid.items[0]] }, { ...valid, origin: 'https://user:secret@example.test' }, { ...valid, principal: 'private' }]) {
    const adapter = browserControl({ request: async () => value }, () => true);
    await assert.rejects(adapter.permissions('list', { tab: tabId }, { deadline: Date.now() + 1000 }));
  }
  const adapter = browserControl({ request: async () => valid }, () => true);
  await assert.rejects(adapter.permissions('set', { tab: tabId, permission: 'geo', state: 'allow' }, { deadline: Date.now() + 1000 }), { code: 'outcome_unknown' });
});
test('actual CLI/broker fresh reads, timeout then same request result: one setter only', async t => {
  const f = fixture(), directory = join(mkdtempSync(join(realpathSync('/tmp'), 'worker-browser-permissions-implement-')), 'c');
  let release; f.hold = () => new Promise(resolve => { release = resolve; });
  const broker = await startControlBroker({ directory, profile: { id: 'ab'.repeat(16), idSource: 'profile' }, browser: { ...f.adapter, identity: async () => ({ version: '157', profileName: null }), windows: async () => [] } });
  t.after(() => { release?.(); return broker.close(); });
  const cli = args => new Promise(resolve => execFile(process.execPath, [join(root, 'cli/beside.mjs'), ...args, '--json'], { env: { ...process.env, BESIDE_CONTROL_DIR: directory } }, (error, stdout) => resolve({ code: error?.code ?? 0, body: JSON.parse(stdout) })));
  const list = () => cli(['permissions', 'list', tabId, '--request-id', 'fresh-permissions']);
  assert.equal((await list()).body.result.items[0].state, 'ask');
  f.defaults.geo = 2; assert.equal((await list()).body.result.items[0].state, 'block');
  const args = ['permissions', 'set', tabId, 'geo', 'allow', '--request-id', 'permissions-replay'];
  const waiting = await cli([...args, '--timeout', '200ms']); assert.equal(waiting.body.error.code, 'outcome_unknown'); assert.equal(f.writes, 1);
  release(); const done = await cli(args); assert.equal(done.code, 0, JSON.stringify(done)); assert.equal(done.body.result.items[0].state, 'allow');
  assert.equal((await cli(args)).code, 0); assert.equal(f.writes, 1); assert.equal(f.stored.length, 1);
});
