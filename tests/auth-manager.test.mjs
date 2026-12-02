import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { AuthManager } from '../src/auth/manager.mjs';

const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
async function until(predicate) { for (let i = 0; i < 100; i++) { if (predicate()) return; await tick(); } assert.fail('Expected state did not settle'); }
class FakeVault {
  constructor(store = { value: null }) { this.store = store; this.listeners = new Set(); this.writes = []; }
  async init() {}
  async load() { return structuredClone(this.store.value); }
  async replace(value) {
    const copy = structuredClone(value); this.writes.push(copy);
    if (this.gate?.(copy)) await this.barrier.promise;
    if (this.fail?.(copy)) throw new Error('SYNTHETIC_SECRET_FROM_STORAGE');
    this.store.value = copy;
  }
  subscribe(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  lose() { for (const fn of this.listeners) fn({ state: 'storage_unavailable' }); }
  async close() {}
}
function fixture(store) {
  const vault = new FakeVault(store); let clock = 1_000_000;
  const oauth = {
    logins: [], refreshCalls: [], revoked: [],
    async startLogin(options) {
      const result = deferred(); const clientId = options.profile?.clientId ?? `client-${this.logins.length + 1}`;
      await options.onRegistration({ clientId, hostId: options.hostId, issuer: 'https://auth.openai.com' });
      const flow = { options, clientId, result, cancelled: false };
      this.logins.push(flow);
      return { authorizationUrl: 'https://auth.openai.com/api/accounts/authorize?state=synthetic', result: result.promise, cancel() { flow.cancelled = true; } };
    },
    async refresh(record, options) { this.refreshCalls.push({ record, options }); return this.refreshImpl(record, options); },
    async revoke(record) { this.revoked.push(record); if (this.revokeFails) throw new Error('SYNTHETIC_REMOTE_SECRET'); },
  };
  const manager = new AuthManager({ vault, oauth, now: () => clock });
  const record = (flow, overrides = {}) => ({ issuer: 'https://auth.openai.com', subject: `subject-${flow.clientId}`, clientId: flow.clientId, hostId: flow.options.hostId,
    idToken: 'synthetic-id', accessToken: `synthetic-access-${flow.clientId}`, refreshToken: `synthetic-refresh-${flow.clientId}`,
    expiresAt: clock + 3_600_000, earliestRefreshAt: 0, scopes: ['openid', 'chatgpt.tokens.use.direct'], displayName: `Account ${flow.clientId}`, ...overrides });
  const login = async (overrides = {}, profileId) => {
    const priorEpoch = profileId ? manager.getProfileEpoch(profileId) : null;
    await manager.startLogin(profileId ? { profileId } : {}); const flow = oauth.logins.at(-1); flow.result.resolve(record(flow, overrides));
    await until(() => manager.snapshot().state !== 'authorizing' && manager.snapshot().state !== 'validating');
    const id = manager.snapshot().activeProfileId;
    if (profileId && manager.snapshot().state === 'connected') assert.ok(manager.getProfileEpoch(profileId) > priorEpoch);
    return id;
  };
  return { manager, vault, oauth, login, record, setNow: value => { clock = value; }, now: () => clock };
}
const codes = code => error => error.code === code && !error.message.includes('SYNTHETIC');

test('host identity is durably created once; snapshot and subscriptions contain no tokens', async t => {
  const f = fixture(); t.after(() => f.manager.close()); await f.manager.init();
  const host = f.vault.store.value.hostId; await f.manager.init(); assert.equal(f.vault.writes.length, 1);
  assert.match(host, /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  const events = []; f.manager.subscribe(s => events.push(s)); const id = await f.login();
  assert.deepEqual(Object.keys(f.manager.snapshot()).sort(), ['activeProfileId', 'profiles', 'state']);
  assert.deepEqual(Object.keys(f.manager.snapshot().profiles[0]).sort(), ['displayName', 'epoch', 'id', 'state']);
  assert.ok(!JSON.stringify(events).includes('synthetic-')); assert.equal(f.vault.store.value.hostId, host);
  assert.equal((await f.manager.getRequestAuth(id)).generation, 1);
});
test('restart restores the same host, active profile, epoch and token', async t => {
  const f = fixture(); const id = await f.login(); const auth = await f.manager.getRequestAuth(id); await f.manager.close();
  const g = fixture(f.vault.store); t.after(() => g.manager.close()); await g.manager.init();
  assert.deepEqual(await g.manager.getRequestAuth(id), auth); assert.equal(g.vault.writes.length, 0);
});

for (const withProfile of [false, true]) test(`legacy bare host UUID is durably migrated once, preserving identity (profile=${withProfile})`, async t => {
  const f = fixture(); await f.manager.init();
  const id = withProfile ? await f.login() : null;
  const before = structuredClone(f.vault.store.value); await f.manager.close();
  const legacy = structuredClone(before); legacy.hostId = before.hostId.slice(9);
  for (const r of legacy.registrations) r.hostId = legacy.hostId;
  for (const p of legacy.profiles) if (p.record) p.record.hostId = legacy.hostId;
  const g = fixture({ value: legacy }); t.after(() => g.manager.close()); await g.manager.init();
  assert.deepEqual(g.vault.store.value, before); assert.equal(g.vault.writes.length, 1);
  if (id) assert.equal((await g.manager.getRequestAuth(id)).accessToken, before.profiles[0].record.accessToken);
  await g.manager.close();
  const h = fixture(g.vault.store); t.after(() => h.manager.close()); await h.manager.init();
  assert.deepEqual(h.vault.store.value, before); assert.equal(h.vault.writes.length, 0);
});

test('legacy host migration cannot silently repair an inconsistent registration binding', async t => {
  const f = fixture(); await f.login(); await f.manager.close();
  const legacy = structuredClone(f.vault.store.value); legacy.hostId = legacy.hostId.slice(9);
  for (const p of legacy.profiles) p.record.hostId = legacy.hostId;
  const g = fixture({ value: legacy }); t.after(() => g.manager.close());
  await assert.rejects(g.manager.init(), codes('storage_unavailable'));
  assert.deepEqual(g.vault.store.value, legacy); assert.equal(g.vault.writes.length, 0);
});

test('failed host migration persistence blocks authorization and preserves the old document', async t => {
  const f = fixture(); await f.manager.init(); await f.manager.close();
  const legacy = structuredClone(f.vault.store.value); legacy.hostId = legacy.hostId.slice(9);
  const g = fixture({ value: legacy }); t.after(() => g.manager.close()); g.vault.fail = () => true;
  await assert.rejects(g.manager.init(), codes('storage_unavailable'));
  await assert.rejects(g.manager.startLogin(), codes('storage_unavailable'));
  assert.equal(g.oauth.logins.length, 0); assert.deepEqual(g.vault.store.value, legacy);
});
for (const earliestRefreshAt of [null, undefined]) test(`absent earliest refresh time (${earliestRefreshAt}) normalizes to zero`, async t => {
  const f = fixture(); t.after(() => f.manager.close()); const id = await f.login({ earliestRefreshAt });
  assert.equal(f.vault.store.value.profiles[0].record.earliestRefreshAt, 0); assert.equal((await f.manager.getRequestAuth(id)).generation, 1);
});
test('returning login preserves profile ID/client identity and changes epoch after durable save', async t => {
  const f = fixture(); t.after(() => f.manager.close()); const id = await f.login(); const epoch = f.manager.getProfileEpoch(id);
  await f.login({ accessToken: 'replacement-access', refreshToken: 'replacement-refresh' }, id);
  assert.equal(f.manager.snapshot().profiles.length, 1); assert.equal(f.manager.snapshot().activeProfileId, id);
  assert.ok(f.manager.getProfileEpoch(id) > epoch); assert.equal((await f.manager.getRequestAuth(id)).accessToken, 'replacement-access');
  assert.equal(f.manager.snapshot().profiles[0].epoch, epoch + 1);
});
test('missing model permission or changed returning identity never replaces the previous account', async t => {
  const f = fixture(); t.after(() => f.manager.close()); const id = await f.login(); const old = await f.manager.getRequestAuth(id);
  await f.login({ scopes: ['openid'] }); assert.equal(f.manager.snapshot().state, 'permission_required');
  assert.deepEqual(await f.manager.getRequestAuth(id), old);
  await f.login({ subject: 'different-subject' }, id); assert.equal(f.manager.snapshot().state, 'configuration_error');
  assert.deepEqual(await f.manager.getRequestAuth(id), old); assert.equal(f.vault.store.value.profiles.length, 1);
});
test('20 parallel requests share one refresh, stay connected, and await durable rotated-token save', async t => {
  const f = fixture(); t.after(() => f.manager.close()); const id = await f.login({ expiresAt: f.now() + 30_000 }); const epoch = f.manager.getProfileEpoch(id);
  const response = deferred(); f.oauth.refreshImpl = () => response.promise;
  const pending = Array.from({ length: 20 }, () => f.manager.getRequestAuth(id)); let settled = 0; pending.forEach(p => p.then(() => settled++, () => settled++));
  await until(() => f.oauth.refreshCalls.length === 1); assert.equal(f.manager.snapshot().profiles[0].state, 'connected'); assert.equal(f.manager.getProfileEpoch(id), epoch);
  f.vault.barrier = deferred(); f.vault.gate = d => d.profiles.some(p => p.generation === 2);
  response.resolve({ ...f.oauth.refreshCalls[0].record, accessToken: 'rotated-access', refreshToken: 'rotated-refresh', expiresAt: f.now() + 3_600_000 });
  await until(() => f.vault.writes.some(d => d.profiles.some(p => p.generation === 2))); assert.equal(settled, 0);
  f.vault.barrier.resolve(); const values = await Promise.all(pending);
  assert.ok(values.every(a => a.accessToken === 'rotated-access' && a.generation === 2 && a.epoch === epoch)); assert.equal(f.oauth.refreshCalls.length, 1);
});
test('one cancelled waiter does not cancel shared refresh for the other nineteen', async t => {
  const f = fixture(); t.after(() => f.manager.close()); const id = await f.login({ expiresAt: f.now() + 10_000 }); const response = deferred(); f.oauth.refreshImpl = () => response.promise;
  const controller = new AbortController(); const cancelled = f.manager.getRequestAuth(id, { signal: controller.signal }); const observed = assert.rejects(cancelled, codes('cancelled'));
  const rest = Array.from({ length: 19 }, () => f.manager.getRequestAuth(id)); await until(() => f.oauth.refreshCalls.length === 1); controller.abort(); await observed;
  assert.equal(f.oauth.refreshCalls[0].options.signal.aborted, false);
  response.resolve({ ...f.oauth.refreshCalls[0].record, expiresAt: f.now() + 3_600_000 }); assert.equal((await Promise.all(rest)).length, 19);
});
test('logout immediately changes epoch; late refresh is revoked and cannot resurrect on restart', async t => {
  const f = fixture(); const id = await f.login({ expiresAt: f.now() + 10_000 }); const epoch = f.manager.getProfileEpoch(id); const response = deferred(); f.oauth.refreshImpl = () => response.promise;
  const request = f.manager.getRequestAuth(id); const rejected = assert.rejects(request, codes('session_changed')); await until(() => f.oauth.refreshCalls.length === 1);
  const logout = f.manager.logout(id); await until(() => f.manager.getProfileEpoch(id) > epoch);
  await assert.rejects(f.manager.getRequestAuth(id), codes('disconnected')); await logout; await rejected;
  response.resolve({ ...f.oauth.refreshCalls[0].record, accessToken: 'late-access', refreshToken: 'late-refresh', expiresAt: f.now() + 3_600_000 });
  await until(() => f.oauth.revoked.some(r => r.refreshToken === 'late-refresh')); await f.manager.close();
  const g = fixture(f.vault.store); t.after(() => g.manager.close()); await g.manager.init(); await assert.rejects(g.manager.getRequestAuth(id), codes('disconnected'));
});
test('new validated login supersedes an old in-flight refresh without changing the wrong account', async t => {
  const f = fixture(); t.after(() => f.manager.close()); const id = await f.login({ expiresAt: f.now() + 10_000 }); const response = deferred(); f.oauth.refreshImpl = () => response.promise;
  const request = f.manager.getRequestAuth(id); const rejected = assert.rejects(request, codes('session_changed')); await until(() => f.oauth.refreshCalls.length === 1);
  await f.login({ accessToken: 'login-access', refreshToken: 'login-refresh' }, id); await rejected;
  response.resolve({ ...f.oauth.refreshCalls[0].record, accessToken: 'stale-access', refreshToken: 'stale-refresh', expiresAt: f.now() + 3_600_000 });
  await until(() => f.oauth.revoked.some(r => r.refreshToken === 'stale-refresh')); assert.equal((await f.manager.getRequestAuth(id)).accessToken, 'login-access');
});
test('failed rotated-token persistence never returns a token and restart refuses the old refresh token', async t => {
  const f = fixture(); const id = await f.login({ expiresAt: f.now() + 10_000 });
  f.oauth.refreshImpl = async r => ({ ...r, accessToken: 'uncommitted-access', refreshToken: 'uncommitted-refresh', expiresAt: f.now() + 3_600_000 });
  f.vault.fail = d => d.profiles.some(p => p.generation === 2);
  const results = await Promise.allSettled(Array.from({ length: 20 }, () => f.manager.getRequestAuth(id)));
  assert.ok(results.every(r => r.status === 'rejected' && r.reason.code === 'storage_unavailable')); assert.equal(f.manager.snapshot().state, 'storage_unavailable');
  await f.manager.close(); const g = fixture(f.vault.store); t.after(() => g.manager.close()); await g.manager.init();
  await assert.rejects(g.manager.getRequestAuth(id), codes('refresh_unknown')); assert.equal(g.oauth.refreshCalls.length, 0); assert.equal(g.vault.store.value.profiles[0].record, null);
});
for (const code of ['invalid_grant', 'refresh_token_reused', 'refresh_token_expired', 'refresh_token_invalidated']) test(`terminal ${code} clears tokens but keeps registration`, async t => {
  const f = fixture(); t.after(() => f.manager.close()); const id = await f.login({ expiresAt: f.now() + 10_000 });
  f.oauth.refreshImpl = async () => { throw { code }; }; await assert.rejects(f.manager.getRequestAuth(id), codes('reauth_required'));
  assert.equal(f.vault.store.value.profiles[0].record, null); assert.equal(f.vault.store.value.registrations.length, 1);
});
test('explicitly certain transient response preserves credentials and applies backoff', async t => {
  const f = fixture(); t.after(() => f.manager.close()); const id = await f.login({ expiresAt: f.now() + 10_000 }); const epoch = f.manager.getProfileEpoch(id);
  f.oauth.refreshImpl = async () => { throw { code: 'server_error', uncertain: false }; };
  await assert.rejects(f.manager.getRequestAuth(id), codes('temporarily_unavailable')); await assert.rejects(f.manager.getRequestAuth(id), codes('temporarily_unavailable'));
  assert.equal(f.oauth.refreshCalls.length, 1); assert.equal(f.manager.getProfileEpoch(id), epoch); assert.ok(f.vault.store.value.profiles[0].record);
  f.setNow(f.now() + 2001); f.oauth.refreshImpl = async r => ({ ...r, expiresAt: f.now() + 3_600_000 }); assert.equal((await f.manager.getRequestAuth(id)).generation, 2);
});
for (const error of [{ code: 'server_error' }, { code: 'network_error', uncertain: true }, new Error('SYNTHETIC_REMOTE_SECRET')]) test('unclassified or uncertain refresh response fails closed', async t => {
  const f = fixture(); t.after(() => f.manager.close()); const id = await f.login({ expiresAt: f.now() + 10_000 }); f.oauth.refreshImpl = async () => { throw error; };
  await assert.rejects(f.manager.getRequestAuth(id), codes('refresh_unknown')); assert.equal(f.vault.store.value.profiles[0].record, null);
});
test('earliest refresh is respected even after local access expiry', async t => {
  const f = fixture(); t.after(() => f.manager.close()); const id = await f.login({ expiresAt: f.now() + 1000, earliestRefreshAt: f.now() + 5000 });
  assert.ok((await f.manager.getRequestAuth(id)).accessToken); f.setNow(f.now() + 1001);
  await assert.rejects(f.manager.getRequestAuth(id), codes('temporarily_unavailable')); assert.equal(f.oauth.refreshCalls.length, 0);
});
test('profiles have isolated flights, credentials and epochs; selection affects only subsequent callers', async t => {
  const f = fixture(); t.after(() => f.manager.close()); const first = await f.login({ expiresAt: f.now() + 10_000 }); const second = await f.login({ expiresAt: f.now() + 10_000 });
  const before = [f.manager.getProfileEpoch(first), f.manager.getProfileEpoch(second)]; const responses = new Map();
  f.oauth.refreshImpl = r => { const response = deferred(); responses.set(r.clientId, response); return response.promise; };
  const pending = [f.manager.getRequestAuth(first), f.manager.getRequestAuth(second)]; await until(() => f.oauth.refreshCalls.length === 2);
  await f.manager.selectProfile(first); assert.deepEqual([f.manager.getProfileEpoch(first), f.manager.getProfileEpoch(second)], before);
  for (const { record } of f.oauth.refreshCalls) responses.get(record.clientId).resolve({ ...record, expiresAt: f.now() + 3_600_000 });
  const values = await Promise.all(pending); assert.equal(values[0].profileId, first); assert.equal(values[1].profileId, second); assert.notEqual(values[0].accessToken, values[1].accessToken);
});
test('cancelled login preserves durable registration and reuses it without publishing a profile', async t => {
  const f = fixture(); t.after(() => f.manager.close()); await f.manager.startLogin(); const flow = f.oauth.logins[0]; await f.manager.cancelLogin();
  flow.result.resolve(f.record(flow)); await tick(); assert.equal(f.manager.snapshot().profiles.length, 0); assert.equal(f.vault.store.value.registrations.length, 1);
  const id = await f.login(); assert.ok(id); assert.equal(f.oauth.logins[1].clientId, flow.clientId);
});
for (const returning of [false, true]) test(`cancel during deferred credential commit durably rolls back (${returning ? 'returning' : 'new'} profile)`, async t => {
  const f = fixture(); const id = await f.login(); const prior = await f.manager.getRequestAuth(id); const previousHost = f.vault.store.value.hostId;
  f.vault.barrier = deferred(); let gated = false;
  f.vault.gate = d => { if (!gated && d.profiles.some(p => p.record?.accessToken === 'cancelled-access')) { gated = true; return true; } return false; };
  await f.manager.startLogin(returning ? { profileId: id } : {}); const flow = f.oauth.logins.at(-1);
  flow.result.resolve(f.record(flow, { accessToken: 'cancelled-access', refreshToken: 'cancelled-refresh' })); await until(() => gated);
  const cancel = f.manager.cancelLogin(); assert.deepEqual(await f.manager.getRequestAuth(id), prior); f.vault.barrier.resolve(); await cancel;
  await until(() => f.oauth.revoked.some(r => r.refreshToken === 'cancelled-refresh'));
  assert.equal(f.manager.snapshot().activeProfileId, id); assert.equal(f.vault.store.value.profiles.length, 1); await f.manager.close();
  const g = fixture(f.vault.store); t.after(() => g.manager.close()); await g.manager.init(); assert.equal(g.vault.store.value.hostId, previousHost); assert.deepEqual(await g.manager.getRequestAuth(id), prior);
});
test('registration persistence failure prevents tokens and preserves existing stored profile', async t => {
  const f = fixture(); t.after(() => f.manager.close()); const id = await f.login(); const old = structuredClone(f.vault.store.value.profiles[0]);
  f.vault.fail = d => d.registrations.length === 2; await assert.rejects(f.manager.startLogin(), codes('storage_unavailable'));
  assert.deepEqual(f.vault.store.value.profiles[0], old); assert.equal(f.vault.store.value.activeProfileId, id); assert.equal(f.oauth.logins.length, 1);
});
test('vault loss invalidates epochs and suppresses any late refresh authorization', async t => {
  const f = fixture(); t.after(() => f.manager.close()); const id = await f.login({ expiresAt: f.now() + 10_000 }); const epoch = f.manager.getProfileEpoch(id); const response = deferred(); f.oauth.refreshImpl = () => response.promise;
  const pending = f.manager.getRequestAuth(id); const rejected = assert.rejects(pending, codes('storage_unavailable')); await until(() => f.oauth.refreshCalls.length === 1);
  f.vault.lose(); await rejected; assert.ok(f.manager.getProfileEpoch(id) > epoch); await assert.rejects(f.manager.getRequestAuth(id), codes('storage_unavailable'));
  response.resolve({ ...f.oauth.refreshCalls[0].record, refreshToken: 'lost-helper-late', expiresAt: f.now() + 3_600_000 }); await until(() => f.oauth.revoked.some(r => r.refreshToken === 'lost-helper-late'));
});
test('remote revoke failure still leaves local tokens durably deleted; other profile remains usable', async t => {
  const f = fixture(); t.after(() => f.manager.close()); const first = await f.login(); const second = await f.login(); f.oauth.revokeFails = true;
  await assert.rejects(f.manager.logout(first), codes('revoke_unavailable')); await assert.rejects(f.manager.getRequestAuth(first), codes('disconnected'));
  assert.equal(f.vault.store.value.profiles.find(p => p.id === first).record, null); assert.ok((await f.manager.getRequestAuth(second)).accessToken);
});
test('corrupt saved state fails closed without overwriting it', async t => {
  const store = { value: { version: 1, hostId: 'SYNTHETIC_BAD_STATE' } }; const f = fixture(store); t.after(() => f.manager.close());
  await assert.rejects(f.manager.init(), codes('storage_unavailable')); assert.equal(f.vault.writes.length, 0); assert.equal(f.manager.snapshot().state, 'storage_unavailable');
});
test('close aborts shared waiters and no new dispatch can use late tokens', async () => {
  const f = fixture(); const id = await f.login({ expiresAt: f.now() + 10_000 }); const response = deferred(); f.oauth.refreshImpl = () => response.promise;
  const pending = f.manager.getRequestAuth(id); const rejected = assert.rejects(pending, codes('closed')); await until(() => f.oauth.refreshCalls.length === 1);
  await f.manager.close(); await rejected; await assert.rejects(f.manager.getRequestAuth(id), codes('closed'));
  response.resolve({ ...f.oauth.refreshCalls[0].record, refreshToken: 'closed-late', expiresAt: f.now() + 3_600_000 }); await until(() => f.oauth.revoked.some(r => r.refreshToken === 'closed-late'));
});
