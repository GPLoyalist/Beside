import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ModelRuntime } from '../src/runtime.mjs';
import { createConversationServer } from '../src/server.mjs';

test('authenticated auth API opens only official URL and never returns credentials; session pins account', async t => {
  const listeners = new Set();
  const auth = {
    state: 'connected', active: 'profile-one', epoch: 1,
    snapshot() { return { state: this.state, activeProfileId: this.active, profiles: [{ id: 'profile-one', displayName: 'Test account', state: this.state }] }; },
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    getProfileEpoch() { return this.epoch; },
    async getRequestAuth() { return { accessToken: 'FAKE_SECRET', epoch: this.epoch, generation: 1 }; },
    async startLogin() { this.state = 'authorizing'; return { authorizationUrl: 'https://auth.openai.com/api/accounts/authorize?state=FAKE_FLOW_SECRET' }; },
    cancelLogin() { this.state = 'cancelled'; },
    async selectProfile(id) { if (id !== 'profile-one') throw new Error('Unknown'); this.active = id; },
    async logout() { this.epoch++; this.state = 'disconnected'; for (const fn of listeners) fn(); },
    async close() {},
  };
  const runtime = new ModelRuntime({ auth, chatgptFetch: async (url, options) => {
    assert.equal(url, 'https://api.openai.com/v1/models');
    assert.equal(options.headers.Authorization, 'Bearer FAKE_SECRET');
    return Response.json({ models: [{ slug: 'test-model', display_name: 'Test model', visibility: 'list' }] });
  } });
  const opened = [];
  const app = createConversationServer({ directory: mkdtempSync(join(tmpdir(), 'beside-auth-service-')), runtime, openAuthorizationUrl: url => opened.push(url) });
  const { origin, token } = await app.listen(0); t.after(() => app.close());
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const post = (path, body = {}) => fetch(origin + path, { method: 'POST', headers, body: JSON.stringify(body) });
  assert.equal((await fetch(origin + '/api/auth')).status, 401);
  assert.equal((await fetch(origin + '/api/auth/login', { method: 'POST', headers: { ...headers, Origin: 'https://evil.invalid' }, body: '{}' })).status, 403);
  assert.equal((await post('/api/auth/models')).status, 200);
  const models = await (await fetch(origin + '/api/models', { headers })).json();
  const selected = models.find(item => item.provider === 'beside-chatgpt');
  assert.equal(selected.profileId, 'profile-one');
  const session = await (await post('/api/sessions', { model: selected })).json();
  assert.equal(session.model.profileId, 'profile-one');
  const login = await (await post('/api/auth/login')).text();
  assert.equal(opened.length, 1);
  assert.ok(!login.includes('FAKE_'));
  assert.equal((await post('/api/auth/cancel')).status, 200);
  assert.equal((await post('/api/auth/logout', { profileId: 'profile-one' })).status, 200);
  assert.equal(runtime.chatgpt.models('profile-one').length, 0);
  assert.doesNotThrow(() => runtime.createAgent({ model: session.model, messages: [], sessionId: session.id }).dispose());
  auth.startLogin = async () => ({ authorizationUrl: 'https://evil.invalid/steal' });
  assert.equal((await post('/api/auth/login')).status, 400);
  assert.equal(opened.length, 1);
});

test('missing secure storage fails closed without a plaintext login fallback', async t => {
  const app = createConversationServer({ directory: mkdtempSync(join(tmpdir(), 'beside-auth-unavailable-')) });
  const { origin, token } = await app.listen(0); t.after(() => app.close());
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const state = await (await fetch(origin + '/api/auth', { headers })).json();
  assert.equal(state.state, 'storage_unavailable');
  assert.equal((await fetch(origin + '/api/auth/login', { method: 'POST', headers, body: '{}' })).status, 400);
});
