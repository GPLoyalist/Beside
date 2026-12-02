import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { AuthManager } from '../src/auth/manager.mjs';
import { createConversationServer } from '../src/server.mjs';
import { createAiWriteAdapter } from '../src/control/ai-write.mjs';
import { createAiReadAdapter } from '../src/control/ai-read.mjs';
import { startControlBroker } from '../src/control/broker.mjs';
import { cli, writeRuntime, MODEL } from './control-ai-write-fixture.mjs';

const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
async function until(predicate) { for (let i = 0; i < 100; i++) { if (predicate()) return; await tick(); } assert.fail('Synthetic auth did not settle'); }
async function fixture(t) {
  const vault = { value: null, writes: 0, async init() {}, async load() { return this.value; },
    async replace(value) { this.writes++; await this.gate?.(); if (this.fail) throw new Error('SECRET_STORAGE'); this.value = structuredClone(value); },
    subscribe() { return () => {}; }, async close() {} };
  const oauth = { flows: [], revokes: [], async startLogin(options) {
    const flow = { options, clientId: options.profile?.clientId ?? `client-${this.flows.length}`, result: deferred(), cancelled: 0 };
    this.flows.push(flow);
    await options.onRegistration({ clientId: flow.clientId });
    await this.gate?.();
    return { authorizationUrl: 'https://auth.openai.com/api/accounts/authorize?state=SECRET_FLOW', result: flow.result.promise,
      cancel() { flow.cancelled++; } };
  }, async revoke(record) { this.revokes.push(record); if (this.failRevoke) throw new Error('SECRET_REVOKE'); return this.revokeResult; } };
  const auth = new AuthManager({ vault, oauth }); await auth.init();
  const mock = writeRuntime(); mock.runtime.auth = auth;
  const opened = [], root = mkdtempSync(join(realpathSync('/tmp'), 'beside-accounts-'));
  const app = createConversationServer({ directory: join(root, 'sessions'), runtime: mock.runtime, openAuthorizationUrl: url => opened.push(url) });
  const connection = await app.listen(0), directory = join(root, 'control');
  const aiWrite = createAiWriteAdapter(() => ({ state: 'ready', write: app.write }));
  const broker = await startControlBroker({ directory, profile: { id: 'd'.repeat(32), idSource: 'profile' }, aiWrite,
    aiRead: createAiReadAdapter(() => ({ state: 'ready', read: app.read })),
    browser: { state: () => 'ready', identity: async () => ({ profileName: 'Synthetic' }), windows: async () => [] } });
  t.after(async () => { await broker.close(); await app.close(); await auth.close(); });
  const gui = (action, input = {}) => fetch(connection.origin + '/api/auth/' + action, { method: 'POST',
    headers: { Authorization: `Bearer ${connection.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(input) });
  const finish = async () => {
    const flow = oauth.flows.at(-1);
    flow.result.resolve({ issuer: 'https://auth.openai.com', subject: `subject-${flow.clientId}`, clientId: flow.clientId,
      hostId: flow.options.hostId, idToken: 'SECRET_ID', accessToken: 'SECRET_ACCESS', refreshToken: 'SECRET_REFRESH',
      expiresAt: Date.now() + 3600000, scopes: ['chatgpt.tokens.use.direct'], displayName: 'Synthetic account' });
    await until(() => auth.snapshot().state === 'connected');
    return auth.snapshot().activeProfileId;
  };
  return { ...mock, auth, oauth, vault, opened, app, connection, directory, aiWrite, gui, finish };
}
async function run(f, args) {
  const row = await cli(args, { directory: f.directory });
  assert.equal(row.code, 0, row.stdout + row.stderr);
  assert.ok(!JSON.stringify(row).includes('SECRET_'));
  return row.json.result;
}

test('account login shares GUI opener, is only started, replays once and cancels without exposing authentication material', async t => {
  const f = await fixture(t), requestId = randomUUID(), args = ['accounts', 'login', '--request-id', requestId];
  const started = await run(f, args);
  assert.equal(started.status, 'started'); assert.equal(started.profileId, undefined);
  assert.deepEqual(await run(f, args), started); assert.equal(f.opened.length, 1); assert.equal(f.oauth.flows.length, 1);
  assert.equal((await run(f, ['accounts', 'status'])).state, 'authorizing');
  const pending = f.oauth.flows[0];
  for (const args of [['accounts', 'login'], ['accounts', 'select', randomUUID()], ['accounts', 'logout', randomUUID()]]) {
    const row = await cli(args, { directory: f.directory }); assert.equal(row.json.error.code, 'busy');
  }
  // Direct GUI reconnect validation precedes cancellation of the valid ticket.
  await assert.rejects(f.auth.startLogin({ profileId: randomUUID() }), { code: 'invalid_profile' });
  assert.equal(pending.cancelled, 0);
  assert.equal((await run(f, ['accounts', 'cancel'])).status, 'cancelled'); assert.equal(pending.cancelled, 1);
  assert.equal((await run(f, ['accounts', 'cancel'])).status, 'cancelled');
  assert.equal((await f.gui('login')).status, 200); assert.equal(f.opened.length, 2);
  const id = await f.finish();
  const state = await run(f, ['accounts', 'status']); assert.equal(state.activeProfileId, id); assert.equal(state.state, 'connected');
  assert.equal((await f.gui('cancel')).status, 200); assert.equal(f.auth.snapshot().activeProfileId, id);
  const invalid = await cli(['accounts', 'login', '--account', randomUUID()], { directory: f.directory });
  assert.equal(invalid.json.error.code, 'invalid_params'); assert.equal(f.opened.length, 2);
  assert.equal(f.calls.prompt, 0);
});

test('exact selection and local logout preserve other accounts and distinguish revoke confirmation from absence', async t => {
  const f = await fixture(t), conversation = f.app.write.create(MODEL), before = f.app.read.row(conversation.id);
  await run(f, ['accounts', 'login']); const first = await f.finish();
  assert.equal((await f.gui('login')).status, 200); const second = await f.finish();
  assert.equal((await run(f, ['accounts', 'select', first])).profileId, first);
  f.oauth.failRevoke = true;
  const signedOut = await run(f, ['accounts', 'logout', first]);
  assert.equal(signedOut.status, 'signed_out'); assert.equal(signedOut.remoteRevocation, 'unconfirmed');
  assert.equal(f.auth.snapshot().profiles.find(p => p.id === first).state, 'disconnected');
  assert.equal(f.auth.snapshot().profiles.find(p => p.id === second).state, 'connected');
  assert.equal((await run(f, ['accounts', 'logout', first])).remoteRevocation, 'not_attempted');
  assert.equal((await run(f, ['accounts', 'select', first])).status, 'selected'); // disconnected selection is allowed
  f.oauth.failRevoke = false; f.oauth.revokeResult = true;
  assert.equal((await run(f, ['accounts', 'logout', second])).remoteRevocation, 'confirmed');
  await run(f, ['accounts', 'login', '--account', first]); await f.finish();
  f.oauth.revokeResult = undefined;
  assert.equal((await run(f, ['accounts', 'logout', first])).remoteRevocation, 'unconfirmed');
  await run(f, ['accounts', 'login', '--account', first]); await f.finish();
  f.oauth.revoke = undefined;
  assert.equal((await run(f, ['accounts', 'logout', first])).remoteRevocation, 'not_attempted');
  assert.deepEqual(f.app.read.row(conversation.id), before); assert.equal(f.calls.prompt, 0);
  const invalid = await cli(['accounts', 'logout', randomUUID()], { directory: f.directory });
  assert.equal(invalid.json.error.code, 'invalid_params');
});

test('account admission expires before queued selection; admitted login completion outlives caller deadline and late effects stay unknown', async t => {
  const f = await fixture(t);
  await run(f, ['accounts', 'login']); const id = await f.finish();
  const gate = deferred(), entered = deferred();
  f.vault.gate = () => { entered.resolve(); return gate.promise; };
  const first = f.auth.selectProfile(id); await entered.promise;
  const count = f.vault.writes;
  const waiting = f.aiWrite('accounts.select', { profileId: id }, { deadline: Date.now() + 10 });
  const rejected = assert.rejects(waiting, { code: 'refused' });
  await new Promise(resolve => setTimeout(resolve, 20)); gate.resolve(); await first; await rejected;
  assert.equal(f.vault.writes, count); f.vault.gate = null;
  const oauthGate = deferred(); f.oauth.gate = () => oauthGate.promise;
  const opening = f.aiWrite('accounts.login', { account: id }, { deadline: Date.now() + 10 });
  const unknown = assert.rejects(opening, { code: 'outcome_unknown' });
  await until(() => f.oauth.flows.length === 2);
  await new Promise(resolve => setTimeout(resolve, 20)); oauthGate.resolve(); await unknown;
  assert.equal(f.opened.length, 1); // no late browser, but OAuth was already started
  await f.finish(); assert.equal(f.auth.snapshot().state, 'connected');
  f.oauth.gate = null;
  const expiredCount = f.vault.writes;
  assert.throws(() => f.aiWrite('accounts.logout', { profileId: id }, { deadline: 0 }), { code: 'refused' });
  assert.equal(f.vault.writes, expiredCount); assert.equal(f.auth.snapshot().state, 'connected');
  f.vault.fail = true;
  await assert.rejects(f.aiWrite('accounts.logout', { profileId: id }), { code: 'outcome_unknown' });
  assert.equal(f.auth.snapshot().profiles[0].state, 'storage_unavailable');
});
