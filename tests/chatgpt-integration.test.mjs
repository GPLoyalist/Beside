import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { OAuthClient } from '../src/auth/oauth.mjs';
import { AuthManager } from '../src/auth/manager.mjs';
import { ModelRuntime } from '../src/runtime.mjs';
import { createConversationServer } from '../src/server.mjs';

test('full local contract: UI API -> OAuth callback/JWKS -> durable auth -> pi stream -> history -> logout', { timeout: 15000 }, async t => {
  const key = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...key.publicKey.export({ format: 'jwk' }), kid: 'synthetic', alg: 'RS256', use: 'sig' };
  let document = null, authorization, tokenCalls = 0, modelCalls = 0, revoked = false;
  const vault = { async init() {}, async load() { return structuredClone(document); },
    async replace(value) { document = structuredClone(value); }, subscribe() { return () => {}; }, async close() {} };
  const oauth = new OAuthClient({ fetchImpl: async (url, init) => {
    assert.equal(init.redirect, 'error');
    if (url.endsWith('/.well-known/jwks.json')) return Response.json({ keys: [jwk] });
    if (url.endsWith('/.well-known/openid-configuration')) return Response.json({ issuer: 'https://auth.openai.com',
      revocation_endpoint: 'https://auth.openai.com/oauth/revoke', jwks_uri: 'https://auth.openai.com/.well-known/jwks.json' });
    if (url === 'https://auth.openai.com/oauth/revoke') { revoked = true; return new Response('', { status: 200 }); }
    assert.equal(url, 'https://auth.openai.com/api/accounts/oauth/token'); tokenCalls++;
    const form = new URLSearchParams(init.body);
    assert.equal(form.get('grant_type'), 'authorization_code');
    assert.equal(form.get('client_id'), 'oaiapp_integration_fixture');
    assert.equal(createHash('sha256').update(form.get('code_verifier')).digest('base64url'), authorization.searchParams.get('code_challenge'));
    const now = Math.floor(Date.now() / 1000);
    const segments = [Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'synthetic' })).toString('base64url'),
      Buffer.from(JSON.stringify({ iss: 'https://auth.openai.com', sub: 'fixture-subject', aud: form.get('client_id'),
        iat: now, exp: now + 3600, nonce: authorization.searchParams.get('nonce'), name: 'Fixture account' })).toString('base64url')];
    const idToken = `${segments.join('.')}.${sign('RSA-SHA256', Buffer.from(segments.join('.')), key.privateKey).toString('base64url')}`;
    return Response.json({ access_token: 'FAKE_ACCESS', refresh_token: 'FAKE_REFRESH', id_token: idToken,
      token_type: 'Bearer', expires_in: 3600, earliest_refresh_at: now + 3000,
      scope: 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct' });
  } });
  const auth = new AuthManager({ vault, oauth }); await auth.init();
  const runtime = new ModelRuntime({ auth, chatgptFetch: async (url, init) => {
    assert.equal(init.headers.Authorization, 'Bearer FAKE_ACCESS');
    // Only the selected Beside record is used, and only after durable persistence.
    assert.equal(document.profiles[0].record.accessToken, 'FAKE_ACCESS');
    if (url.endsWith('/models')) return Response.json({ models: [{ slug: 'integration-fixture', display_name: 'Integration fixture', visibility: 'list' }] });
    assert.equal(url, 'https://api.openai.com/v1/responses'); modelCalls++;
    const payload = JSON.parse(init.body);
    assert.equal(payload.store, false); assert.equal(payload.stream, true);
    const item = { id: 'msg_fixture', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Local contract passed', annotations: [] }] };
    const events = [
      { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } },
      { type: 'response.content_part.added', output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
      { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'Local contract passed' },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id: 'resp_fixture', status: 'completed', output: [item] } },
    ];
    return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
  } });
  const app = createConversationServer({ directory: mkdtempSync(join(tmpdir(), 'beside-chatgpt-integration-')), runtime,
    openAuthorizationUrl: url => { authorization = new URL(url); } });
  const { origin, token } = await app.listen(0); t.after(() => app.close());
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const post = (path, value = {}) => fetch(origin + path, { method: 'POST', headers, body: JSON.stringify(value) });
  assert.equal((await post('/api/auth/login')).status, 200);
  assert.equal(authorization.origin, 'https://auth.openai.com');
  // Validate the actual manager -> OAuth -> browser request, not a separate
  // fixture constant. This catches the bare-UUID bug missed by the old suite.
  assert.match(authorization.searchParams.get('ext_agent_host_id'), /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(authorization.searchParams.get('ext_agent_host_id'), document.hostId);
  const callback = new URL(authorization.searchParams.get('redirect_uri'));
  callback.search = new URLSearchParams({ code: 'FAKE_CODE', state: authorization.searchParams.get('state'), client_id: 'oaiapp_integration_fixture' });
  assert.equal((await fetch(callback)).status, 200);
  for (let i = 0; i < 100 && auth.snapshot().state !== 'connected'; i++) await delay(10);
  assert.equal(auth.snapshot().state, 'connected');
  assert.equal(tokenCalls, 1);
  assert.equal((await post('/api/auth/models')).status, 200);
  const models = await (await fetch(origin + '/api/models', { headers })).json();
  const selected = models.find(model => model.provider === 'beside-chatgpt'); assert.ok(selected);
  const created = await (await post('/api/sessions', { model: selected })).json();
  const ws = new WebSocket(origin.replace('http:', 'ws:') + '/agents/chat', { origin }); t.after(() => ws.terminate());
  const packets = [];
  await new Promise((resolve, reject) => {
    ws.on('error', reject); ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', token })));
    ws.on('message', bytes => {
      const packet = JSON.parse(bytes); packets.push(packet);
      if (packet.op === 'ready') ws.send(JSON.stringify({ type: 'subscribe', sessionId: created.id }));
      if (packet.op === 'snapshot') ws.send(JSON.stringify({ type: 'prompt', text: 'Fixture only' }));
      if (packet.event?.type === 'run_end') resolve();
    });
  });
  assert.equal(packets.at(-1).event.status, 'idle');
  assert.ok(packets.some(packet => packet.event?.type === 'message_end' && packet.event.message.role === 'assistant'));
  assert.equal(modelCalls, 1);
  const publicState = await (await fetch(origin + '/api/auth', { headers })).text();
  assert.doesNotMatch(publicState + JSON.stringify(packets), /FAKE_ACCESS|FAKE_REFRESH|FAKE_CODE|id_token|accessToken|refreshToken/);
  assert.equal((await post('/api/auth/logout', { profileId: selected.profileId })).status, 200);
  assert.equal(auth.snapshot().state, 'disconnected');
  assert.equal(document.profiles[0].record, null);
  assert.equal(revoked, true);
  assert.equal(modelCalls, 1);
});
