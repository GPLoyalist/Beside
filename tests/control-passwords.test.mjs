import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
function fixture() {
 const f = { hosts: ['https://other.test'], writes: 0, count: 3, prompts: 0, hasPassword: true, loggedIn: true };
 const t = { get hasPassword() { return f.hasPassword; }, get isLoggedIn() { return f.loggedIn; }, async logout() { f.loggedIn = false; } };
 const prefs = { getBoolPref: (_n, d = false) => d, getIntPref: (_n, d = 0) => d, getStringPref: (_n, d = '') => d };
 const Services = { prefs, logins: {
  async countLoginsAsync() { if (f.fail) throw Error('secret'); return f.count; },
  getAllDisabledHosts() { return [...f.hosts]; },
  setLoginSavingEnabled(origin, enabled) { f.writes++; if (f.throwWrite) throw Error('/private/password-secret'); f.hosts = f.hosts.filter(x => x !== origin); if (!enabled) f.hosts.push(origin); },
 }, prompt: new Proxy({}, { get() { f.prompts++; throw Error('unexpected prompt'); } }) };
 const source = readFileSync(new URL('../browser/BesidePasswords.sys.mjs', import.meta.url), 'utf8').replace(/^import .*;\n/gm, '').replace(/^export /gm, '');
 const result = new Function('ChromeUtils', 'Services', 'Cc', 'Ci', 'setTimeout', 'clearTimeout', source + '\nreturn { handlePasswords, BesidePasswords };')(
  { defineESModuleGetters(lazy) { lazy.OSKeyStore = { canReauth: () => false }; } }, Services,
  { '@mozilla.org/security/internalkeytoken;1': { createInstance: () => t } }, {}, () => 1, () => {});
 f.run = (action, params = {}, deadline = Date.now() + 1000) => result.handlePasswords(action, params, deadline);
 return f;
}
test('exclude normalized host then include exact origin preserves other exclusions and count', async () => {
 const f = fixture();
 const added = await f.run('exclude', { host: ' EXAMPLE.test ' });
 assert.deepEqual(added.excluded, [{ origin: 'https://other.test' }, { origin: 'https://example.test' }]);
 assert.equal(added.count, 3);
 assert.equal((await f.run('include', { origin: 'https://example.test' })).excluded.length, 1);
 assert.deepEqual(f.hosts, ['https://other.test']); assert.equal(f.writes, 2); assert.equal(f.prompts, 0);
});
test('lock reports reobserved token fact including no primary password', async () => {
 const f = fixture(); assert.equal((await f.run('status')).locked, false);
 assert.equal((await f.run('lock')).locked, true);
 f.hasPassword = false; f.loggedIn = true;
 const row = await f.run('lock'); assert.equal(row.locked, false); assert.equal(row.primaryPassword, false);
 assert.equal(f.prompts, 0); assert.equal(f.writes, 0);
});
test('strict admission, bounded secret-free projection and fixed write errors', async () => {
 const f = fixture();
 for (const [action, params] of [['unlock', {}], ['status', { password: 'secret' }], ['exclude', { host: 'https://user:secret@example.test' }], ['include', { origin: 'https://example.test/path' }]]) {
  assert.deepEqual(await f.run(action, params), { error: 'passwords_failed', reason: 'invalid' });
 }
 assert.equal((await f.run('exclude', { host: 'ok.test' }, Date.now() - 1)).reason, 'deadline');
 assert.equal(f.writes, 0);
 f.hosts.push('https://user:secret@example.test', 'https://example.test/path');
 const row = await f.run('status');
 assert.deepEqual(Object.keys(row).sort(), ['count', 'excluded', 'locked', 'primaryPassword']);
 assert.equal(JSON.stringify(row).includes('secret'), false);
 f.throwWrite = true;
 assert.deepEqual(await f.run('exclude', { host: 'ok.test' }), { error: 'passwords_failed', reason: 'native_failed' });
 assert.equal(f.prompts, 0);
});
