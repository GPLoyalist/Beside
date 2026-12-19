import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { generateKeyPairSync, sign, createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { OAuthClient } from '../src/auth/oauth.mjs';

// Synthetic keys/tokens only. All HTTP traffic is confined to ephemeral IPv4 loopback servers.
const NOW = 1791936000000;
const HOST = 'urn:uuid:11111111-1111-4111-8111-111111111111';
const CLIENT = 'oaiapp_fixture';
const SUBJECT = 'synthetic-subject';
const SCOPES = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
const rotated = generateKeyPairSync('rsa', { modulusLength: 2048 });
const key = (keys = pair, kid = 'fixture-key') => ({ ...keys.publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' });
function jwt(claims, { header = {}, signer = pair.privateKey } = {}) {
  const parts = [Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'fixture-key', ...header })).toString('base64url'),
    Buffer.from(JSON.stringify(claims)).toString('base64url')];
  return `${parts.join('.')}.${sign('RSA-SHA256', Buffer.from(parts.join('.')), signer).toString('base64url')}`;
}
const errorCode = code => error => {
  assert.ok(error instanceof Error);
  assert.equal(error.code, code);
  assert.equal(Object.hasOwn(error, 'cause'), false);
  assert.doesNotMatch(error.message + error.stack, /REFLECTED_SECRET|fixture-code|synthetic-refresh|secret-body/);
  return true;
};
async function fixture(t, options = {}) {
  const calls = [], codes = new Map();
  let server;
  const f = { calls, codes, keys: [key()], tokenHook: null, discoveryHook: null, jwksHook: null, revokeHook: null };
  server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const form = new URLSearchParams(Buffer.concat(chunks).toString());
    calls.push({ path: req.url, method: req.method, form, headers: req.headers });
    const json = (value, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
    try {
      if (req.url === '/jwks') {
        if (f.jwksHook) return await f.jwksHook({ req, res, json });
        return json({ keys: f.keys });
      }
      if (req.url === '/discovery') {
        if (f.discoveryHook) return await f.discoveryHook({ req, res, json });
        return json({ issuer: f.origin, revocation_endpoint: `${f.origin}/revoke`, jwks_uri: f.origin + '/.well-known/jwks.json' });
      }
      if (req.url === '/revoke') {
        if (f.revokeHook) return await f.revokeHook({ req, res, form, json });
        res.writeHead(200); return res.end();
      }
      if (req.url === '/token') {
        if (f.tokenHook) return await f.tokenHook({ req, res, form, json });
        const auth = codes.get(form.get('code'));
        return json(f.tokens(auth?.nonce, { aud: form.get('client_id') }));
      }
      res.writeHead(404); res.end();
    } catch { if (!res.headersSent) res.writeHead(500); res.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  // Keep issuer and endpoint validation intact. Only the test transport
  // maps exact requests to the disposable loopback HTTP server.
  f.origin = 'https://auth.openai.com';
  const paths = new Map([['/api/accounts/oauth/token', '/token'], ['/.well-known/jwks.json', '/jwks'],
    ['/.well-known/openid-configuration', '/discovery'], ['/revoke', '/revoke']]);
  f.fetch = async (url, init) => {
    const path = paths.get(new URL(url).pathname);
    assert.ok(path && url === f.origin + new URL(url).pathname);
    const response = await fetch('http://127.0.0.1:' + server.address().port + path, init);
    return new Response(response.body, { status: response.status, headers: response.headers });
  };
  f.claims = (nonce, change = {}) => ({ iss: f.origin, sub: SUBJECT, aud: CLIENT, nonce,
    iat: NOW / 1000 - 10, exp: NOW / 1000 + 3600, name: 'Fixture Person', ...change });
  f.tokens = (nonce, claims = {}, fields = {}, signing = {}) => ({ access_token: 'synthetic-access',
    refresh_token: 'synthetic-refresh', id_token: jwt(f.claims(nonce, claims), signing),
    token_type: 'Bearer', expires_in: 3600, scope: SCOPES, earliest_refresh_at: NOW / 1000 + 3000, ...fields });
  f.client = new OAuthClient({ now: () => NOW, fetchImpl: f.fetch, requestTimeoutMs: 1000, ...options });
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  return f;
}
async function begin(t, f, options = {}) {
  const flow = await f.client.startLogin({ hostId: HOST, ...options });
  t.after(() => flow.cancel());
  const url = new URL(flow.authorizationUrl);
  flow.auth = url.searchParams;
  flow.callback = new URL(flow.auth.get('redirect_uri'));
  return flow;
}
async function callback(f, flow, changes = {}, code = 'fixture-code') {
  const url = new URL(flow.callback);
  const params = { code, state: flow.auth.get('state'), client_id: CLIENT, ...changes };
  for (const [name, value] of Object.entries(params)) if (value !== undefined) url.searchParams.set(name, value);
  if (params.code) f.codes.set(params.code, { nonce: flow.auth.get('nonce') });
  return await fetch(url, { redirect: 'error' });
}
async function connected(t, f) {
  const flow = await begin(t, f);
  const response = await callback(f, flow);
  assert.equal(response.status, 200);
  await response.text();
  return await flow.result;
}
function rawCallback(flow, { method = 'GET', path = '/auth/callback', headers = {}, body = '' } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port: flow.callback.port, path, method, headers }, res => {
      let text = ''; res.setEncoding('utf8'); res.on('data', data => { text += data; });
      res.on('end', () => resolve({ status: res.statusCode, text, headers: res.headers }));
    });
    req.on('error', reject); req.end(body);
  });
}
async function closed(flow) {
  await assert.rejects(fetch(flow.callback, { redirect: 'error' }));
}

test('authorize rejects invalid host identities before opening a callback or making a request', async t => {
  const f = await fixture(t);
  for (const hostId of [HOST.slice(9), 'urn:uuid:synthetic-beside-host', 'urn:uuid:11111111-1111-1111-8111-111111111111',
    'urn:uuid:11111111-1111-4111-1111-111111111111', 'user@example.com', 'did:web:example.com']) {
    await assert.rejects(f.client.startLogin({ hostId }), errorCode('invalid_input'));
  }
  assert.equal(f.calls.length, 0);
  const flow = await begin(t, f); flow.cancel(); await assert.rejects(flow.result, errorCode('cancelled'));
});

test('new dynamic registration: loopback, stable host, PKCE and normalized credentials', async t => {
  const f = await fixture(t);
  const retained = [];
  const flow = await begin(t, f, { onRegistration: async clientId => {
    assert.equal(f.calls.filter(call => call.path === '/token').length, 0);
    retained.push(clientId);
  } });
  assert.equal(flow.auth.get('client_id'), 'dynamic_agent_client');
  assert.equal(flow.auth.get('agent_name_hint'), 'Beside');
  assert.equal(flow.auth.get('ext_agent_host_id'), HOST);
  assert.equal(flow.auth.get('resource'), 'https://api.openai.com/v1');
  assert.equal(flow.auth.get('code_challenge_method'), 'S256');
  assert.equal(flow.auth.has('id_token_hint'), false);
  assert.equal(flow.callback.hostname, '127.0.0.1');
  assert.equal(flow.callback.pathname, '/auth/callback');
  assert.ok(Number(flow.callback.port) > 0);
  assert.match(flow.auth.get('state'), /^[A-Za-z0-9_-]{43}$/);
  assert.match(flow.auth.get('nonce'), /^[A-Za-z0-9_-]{43}$/);
  const response = await callback(f, flow, { scope: 'callback-spoofed-permission' });
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.doesNotMatch(text, /fixture-code|synthetic-|oaiapp/);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  const record = await flow.result;
  assert.deepEqual(Object.keys(record).sort(), ['issuer','subject','clientId','hostId','idToken','accessToken',
    'refreshToken','expiresAt','earliestRefreshAt','scopes','displayName'].sort());
  assert.equal(record.issuer, f.origin); assert.equal(record.subject, SUBJECT); assert.equal(record.clientId, CLIENT);
  assert.equal(record.hostId, HOST); assert.equal(record.displayName, 'Fixture Person');
  assert.equal(record.expiresAt, NOW + 3600000); assert.equal(record.earliestRefreshAt, NOW + 3000000);
  assert.deepEqual(record.scopes, SCOPES.split(' ')); assert.deepEqual(retained, [CLIENT]);
  const exchange = f.calls.find(call => call.path === '/token');
  assert.equal(exchange.method, 'POST');
  assert.equal(exchange.form.get('grant_type'), 'authorization_code');
  assert.equal(exchange.form.get('client_id'), CLIENT);
  assert.equal(exchange.form.get('redirect_uri'), flow.callback.href);
  assert.equal(exchange.form.get('resource'), 'https://api.openai.com/v1');
  assert.equal(createHash('sha256').update(exchange.form.get('code_verifier')).digest('base64url'), flow.auth.get('code_challenge'));
  assert.equal(exchange.form.has('client_secret'), false);
  await closed(flow);
});

test('returning account retains issued ID/expired hint and generates new flow secrets', async t => {
  const f = await fixture(t);
  const profile = await connected(t, f);
  profile.idToken = jwt(f.claims('old-nonce', { iat: NOW / 1000 - 5000, exp: NOW / 1000 - 1000 }));
  const flow = await begin(t, f, { profile });
  assert.equal(flow.auth.get('client_id'), CLIENT);
  assert.equal(flow.auth.get('agent_name_hint'), null);
  assert.equal(flow.auth.get('id_token_hint'), profile.idToken);
  assert.notEqual(flow.auth.get('nonce'), 'old-nonce');
  await (await callback(f, flow, { client_id: undefined })).text();
  assert.equal((await flow.result).subject, SUBJECT);
});

test('signout → relogin reuses registration with no token; known identity remains strict', async t => {
  const f = await fixture(t);
  const registration = { issuer: f.origin, clientId: CLIENT, hostId: HOST, subject: SUBJECT };
  const flow = await begin(t, f, { profile: registration });
  assert.equal(flow.auth.get('client_id'), CLIENT);
  assert.equal(flow.auth.has('id_token_hint'), false);
  assert.equal(flow.auth.has('agent_name_hint'), false);
  await (await callback(f, flow, { client_id: undefined })).text();
  assert.equal((await flow.result).subject, SUBJECT);
  const wrong = await begin(t, f, { profile: registration });
  f.tokenHook = ({ json }) => json(f.tokens(wrong.auth.get('nonce'), { sub: 'other-account' }));
  await (await callback(f, wrong)).text();
  await assert.rejects(wrong.result, errorCode('identity_mismatch'));
});

test('failed first exchange retains registration; retry reuses issued ID without fabricated identity', async t => {
  const f = await fixture(t);
  let registration;
  f.tokenHook = ({ json }) => json({ error: 'invalid_grant', error_description: 'REFLECTED_SECRET' }, 400);
  const first = await begin(t, f, { onRegistration: clientId => { registration = { issuer: f.origin, clientId, hostId: HOST }; } });
  await (await callback(f, first)).text();
  await assert.rejects(first.result, errorCode('invalid_grant'));
  assert.deepEqual(registration, { issuer: f.origin, clientId: CLIENT, hostId: HOST });
  const retry = await begin(t, f, { profile: registration });
  assert.equal(retry.auth.get('client_id'), CLIENT); assert.equal(retry.auth.has('id_token_hint'), false);
  f.tokenHook = null;
  await (await callback(f, retry, { client_id: undefined }, 'fresh-code')).text();
  assert.equal((await retry.result).subject, SUBJECT);
  assert.notEqual(first.auth.get('state'), retry.auth.get('state'));
  assert.notEqual(first.auth.get('code_challenge'), retry.auth.get('code_challenge'));
});

test('callback request hardening rejects forged requests without consuming the real flow', async t => {
  const f = await fixture(t), flow = await begin(t, f);
  const valid = `/auth/callback?state=${flow.auth.get('state')}&code=fixture-code&client_id=${CLIENT}`;
  for (const options of [
    { path: '/wrong' }, { method: 'POST', path: valid },
    { path: valid, headers: { host: 'attacker.example' } },
    { path: `${valid}&state=duplicate` }, { path: `${valid}&code=duplicate` },
    { path: '/auth/callback?state=forged&error=access_denied' },
    { path: valid, headers: { 'content-length': '1' }, body: 'x' },
    { path: `http://attacker.example${valid}` }, { path: `//attacker.example${valid}` },
    { path: `/other/..${valid}` }, { path: `${valid}#ignored-fragment` },
  ]) {
    const response = await rawCallback(flow, options);
    assert.ok([400, 404].includes(response.status));
    assert.equal(response.headers['referrer-policy'], 'no-referrer');
    assert.doesNotMatch(response.text, /fixture-code|duplicate|attacker/);
  }
  assert.equal(f.calls.length, 0);
  await (await callback(f, flow)).text();
  assert.equal((await flow.result).clientId, CLIENT);
});

test('callback HTML is constant, hash-authorized and removes query without reflecting secrets', async t => {
  const f = await fixture(t);
  const flow = await begin(t, f);
  const response = await callback(f, flow);
  const html = await response.text();
  assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  const scripts = [...html.matchAll(/<script>([^]*?)<\/script>/g)];
  assert.equal(scripts.length, 1);
  const script = scripts[0][1];
  // Check exact first-party bytes before executing only that constant in a fixture context.
  assert.equal(script, "history.replaceState(null, '', '/auth/callback');");
  const csp = response.headers.get('content-security-policy');
  assert.ok(csp.includes("script-src 'sha256-" + createHash('sha256').update(script).digest('base64') + "'"));
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
  assert.doesNotMatch(html, /fixture-code|synthetic-|oaiapp_|src=|href=/);
  assert.equal(html.includes(flow.auth.get('state')), false);
  const current = new URL(flow.callback); current.search = '?code=secret-code&state=secret-state';
  let cleanUrl;
  runInNewContext(script, { history: { replaceState: (state, title, path) => {
    assert.equal(state, null); assert.equal(title, ''); cleanUrl = new URL(path, current);
  } } });
  assert.equal(cleanUrl.href, flow.callback.href);
  await flow.result;
  const denied = await begin(t, f);
  const deniedResponse = await callback(f, denied, { error: 'access_denied', code: undefined,
    error_description: '<script>REFLECTED_SECRET</script>' });
  assert.equal(await deniedResponse.text(), html);
  await assert.rejects(denied.result, errorCode('access_denied'));
});

test('abort while listener is starting leaves no pending login or live callback server', async t => {
  const f = await fixture(t);
  const controller = new AbortController();
  const pending = f.client.startLogin({ hostId: HOST, signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, errorCode('cancelled'));
  const next = await begin(t, f); next.cancel();
  await assert.rejects(next.result, errorCode('cancelled')); await closed(next);
});

test('ID-token expiry is rechecked after JWKS fetch and access expiry starts before key verification', async t => {
  let time = NOW;
  const f = await fixture(t, { now: () => time });
  f.jwksHook = ({ json }) => { time += 2000; json({ keys: f.keys }); };
  const expired = await begin(t, f);
  f.tokenHook = ({ json }) => json(f.tokens(expired.auth.get('nonce'), { exp: NOW / 1000 + 1 }));
  await (await callback(f, expired)).text();
  await assert.rejects(expired.result, errorCode('invalid_token'));
  // Fresh client avoids the already cached fixture key.
  time = NOW;
  f.client = new OAuthClient({ now: () => time, fetchImpl: f.fetch });
  const valid = await begin(t, f);
  f.tokenHook = ({ json }) => json(f.tokens(valid.auth.get('nonce')));
  await (await callback(f, valid)).text();
  const record = await valid.result;
  assert.equal(record.expiresAt, NOW + 3600000);
  assert.equal(time, NOW + 2000);
});

test('valid-state callback errors, incomplete registrations and changed clients are terminal', async t => {
  for (const [changes, expected, profile] of [
    [{ error: 'access_denied', code: undefined }, 'access_denied'],
    [{ error: 'REFLECTED_SECRET', code: undefined }, 'provider_error'],
    [{ client_id: undefined }, 'registration_incomplete'],
    [{ client_id: 'dynamic_agent_client' }, 'registration_incomplete'],
    [{ code: undefined }, 'invalid_callback'],
    [{ client_id: 'oaiapp_other' }, 'identity_mismatch', true],
  ]) {
    await t.test(expected + JSON.stringify(changes), async t => {
      const f = await fixture(t);
      const flow = await begin(t, f, { profile: profile ? { issuer: f.origin, clientId: CLIENT, hostId: HOST, subject: SUBJECT } : null });
      await (await callback(f, flow, changes)).text();
      await assert.rejects(flow.result, errorCode(expected));
      assert.equal(f.calls.length, 0); await closed(flow);
    });
  }
});

test('duplicate callback cannot exchange twice; concurrent starts refused; registration storage failure sanitized', async t => {
  const f = await fixture(t);
  let release, exchanges = 0;
  const wait = new Promise(resolve => { release = resolve; });
  f.tokenHook = async ({ json }) => { exchanges++; await wait; json(f.tokens(flow.auth.get('nonce'))); };
  const flow = await begin(t, f);
  await assert.rejects(f.client.startLogin({ hostId: HOST }), errorCode('login_in_progress'));
  await (await callback(f, flow)).text();
  await assert.rejects(callback(f, flow));
  release(); await flow.result; assert.equal(exchanges, 1);
  f.tokenHook = null;
  const failed = await begin(t, f, { onRegistration: () => { throw new Error('REFLECTED_SECRET'); } });
  await (await callback(f, failed)).text();
  await assert.rejects(failed.result, errorCode('registration_failed'));
  assert.equal(exchanges, 1);
});

test('cancel/abort/timeout close listener, abort exchange, and allow a fresh flow', async t => {
  for (const mode of ['cancel', 'abort', 'timeout', 'exchange-abort']) {
    await t.test(mode, async t => {
      const f = await fixture(t, { loginTimeoutMs: mode === 'timeout' ? 25 : 2000 });
      const controller = new AbortController();
      const flow = await begin(t, f, { signal: controller.signal });
      if (mode === 'exchange-abort') {
        let entered;
        const started = new Promise(resolve => { entered = resolve; });
        f.tokenHook = ({ req }) => { entered(); return new Promise(resolve => req.once('close', resolve)); };
        await (await callback(f, flow)).text(); await started;
      }
      if (mode === 'cancel') { flow.cancel(); flow.cancel(); }
      else if (mode !== 'timeout') controller.abort(new Error('REFLECTED_SECRET'));
      await assert.rejects(flow.result, errorCode(mode === 'timeout' ? 'timeout' : 'cancelled'));
      await closed(flow);
      const next = await begin(t, f); next.cancel();
      await assert.rejects(next.result, errorCode('cancelled'));
    });
  }
  const f = await fixture(t), controller = new AbortController(); controller.abort();
  await assert.rejects(f.client.startLogin({ hostId: HOST, signal: controller.signal }), errorCode('cancelled'));
  await assert.rejects(f.client.startLogin({ hostId: '' }), errorCode('invalid_input'));
  await assert.rejects(f.client.startLogin({ hostId: HOST, profile: { issuer: f.origin, clientId: CLIENT, hostId: 'urn:uuid:22222222-2222-4222-8222-222222222222' } }), errorCode('identity_mismatch'));
});

test('JWT adversarial claims, algorithms, signatures and key metadata fail closed', async t => {
  const mutations = [
    ['issuer', { iss: 'https://attacker.example' }], ['subject', { sub: '' }], ['audience', { aud: 'other-client' }],
    ['multi audience without azp', { aud: [CLIENT, 'other'] }], ['wrong azp', { azp: 'other' }],
    ['nonce', { nonce: 'wrong' }], ['missing nonce', { nonce: undefined }],
    ['expired', { exp: NOW / 1000 - 1, iat: NOW / 1000 - 100 }], ['future iat', { iat: NOW / 1000 + 100 }],
    ['future nbf', { nbf: NOW / 1000 + 100 }], ['noninteger exp', { exp: '9999999999' }],
    ['alg none', {}, { header: { alg: 'none' } }], ['HS256 confusion', {}, { header: { alg: 'HS256' } }],
    ['unknown kid', {}, { header: { kid: 'unknown' } }], ['missing kid', {}, { header: { kid: undefined } }],
    ['external jku', {}, { header: { jku: 'https://attacker.example/jwks' } }],
    ['external x5u', {}, { header: { x5u: 'https://attacker.example/cert' } }],
    ['embedded jwk', {}, { header: { jwk: key() } }], ['critical extension', {}, { header: { crit: ['foo'] } }],
    ['bad signature', {}, { signer: rotated.privateKey }],
    ['duplicate kid', {}, {}, keys => [keys[0], keys[0]]],
    ['wrong key use', {}, {}, keys => [{ ...keys[0], use: 'enc' }]],
    ['wrong key algorithm', {}, {}, keys => [{ ...keys[0], alg: 'HS256' }]],
    ['private key in JWKS', {}, {}, keys => [{ ...keys[0], d: 'forbidden' }]],
    ['wrong key operations', {}, {}, keys => [{ ...keys[0], key_ops: ['sign'] }]],
  ];
  for (const [name, claims, signing = {}, keys] of mutations) {
    await t.test(name, async t => {
      const f = await fixture(t), flow = await begin(t, f);
      if (keys) f.keys = keys(f.keys);
      f.tokenHook = ({ json }) => json(f.tokens(flow.auth.get('nonce'), claims, {}, signing));
      await (await callback(f, flow)).text();
      await assert.rejects(flow.result, errorCode('invalid_token'));
      assert.ok(f.calls.every(call => ['/token', '/jwks'].includes(call.path)));
      await closed(flow);
    });
  }
});

test('JWKS cache refreshes once for rotated kid; valid multiple audiences require matching azp', async t => {
  const f = await fixture(t), record = await connected(t, f);
  assert.equal(f.calls.filter(call => call.path === '/jwks').length, 1);
  f.keys = [key(rotated, 'rotated')];
  f.tokenHook = ({ json }) => json(f.tokens(undefined, { aud: [CLIENT, 'other'], azp: CLIENT }, {}, { signer: rotated.privateKey, header: { kid: 'rotated' } }));
  const renewed = await f.client.refresh(record);
  assert.equal(renewed.subject, SUBJECT);
  assert.equal(f.calls.filter(call => call.path === '/jwks').length, 2);
  await f.client.refresh(renewed);
  assert.equal(f.calls.filter(call => call.path === '/jwks').length, 2);
});

test('refresh sends issued ID/resource without scope and replaces token set atomically in return value', async t => {
  const f = await fixture(t), record = await connected(t, f);
  const before = structuredClone(record);
  f.tokenHook = ({ json }) => json(f.tokens(undefined, {}, { access_token: 'new-access', refresh_token: 'new-refresh',
    earliest_refresh_at: '2026-10-14T01:00:00Z', scope: `${SCOPES} email` }));
  const renewed = await f.client.refresh(record);
  assert.deepEqual(record, before);
  assert.equal(renewed.refreshToken, 'new-refresh'); assert.equal(renewed.accessToken, 'new-access');
  assert.equal(renewed.earliestRefreshAt, Date.parse('2026-10-14T01:00:00Z'));
  assert.equal(renewed.scopes.filter(scope => scope === 'email').length, 1);
  const exchange = f.calls.filter(call => call.path === '/token').at(-1);
  assert.deepEqual(Object.fromEntries(exchange.form), { grant_type: 'refresh_token', client_id: CLIENT,
    refresh_token: record.refreshToken, resource: 'https://api.openai.com/v1' });
  f.tokenHook = ({ json }) => json(f.tokens(undefined, {}, { id_token: undefined, earliest_refresh_at: undefined }));
  const retained = await f.client.refresh(record);
  assert.equal(retained.idToken, record.idToken); assert.equal(retained.subject, SUBJECT);
  assert.equal(retained.earliestRefreshAt, retained.expiresAt);
  await assert.rejects(f.client.refresh({ issuer: f.origin, subject: SUBJECT, clientId: CLIENT, hostId: HOST }), errorCode('invalid_input'));
});

test('refresh rejects changed identity/nonce and non-authoritative or malformed grants', async t => {
  const f = await fixture(t), record = await connected(t, f);
  for (const [claims, fields, expected] of [
    [{ sub: 'other' }, {}, 'identity_mismatch'], [{ nonce: 'other-nonce' }, {}, 'invalid_token'],
    [{ aud: 'other' }, {}, 'invalid_token'], [{}, { refresh_token: undefined }, 'invalid_response'],
    [{}, { token_type: 'MAC' }, 'invalid_response'], [{}, { expires_in: -1 }, 'invalid_response'],
    [{}, { scope: 'openid profile email' }, 'permission_required'],
    [{}, { earliest_refresh_at: NOW + 3000000 }, 'invalid_response'],
  ]) {
    f.tokenHook = ({ json }) => json(f.tokens(undefined, claims, fields));
    await assert.rejects(f.client.refresh(record), errorCode(expected));
  }
  const nonce = JSON.parse(Buffer.from(record.idToken.split('.')[1], 'base64url')).nonce;
  f.tokenHook = ({ json }) => json(f.tokens(nonce));
  assert.equal((await f.client.refresh(record)).subject, SUBJECT);
});

test('provider/network/body errors are sanitized; redirects never followed', async t => {
  const f = await fixture(t), record = await connected(t, f);
  for (const code of ['invalid_grant', 'invalid_client', 'invalid_refresh_token', 'token_expired',
    'refresh_token_expired', 'refresh_token_invalidated', 'refresh_token_reused']) {
    f.tokenHook = ({ json }) => json({ error: { code, message: 'REFLECTED_SECRET synthetic-refresh' } }, 400);
    await assert.rejects(f.client.refresh(record), errorCode(code));
  }
  f.tokenHook = ({ json }) => json({ error: 'REFLECTED_SECRET' }, 400);
  await assert.rejects(f.client.refresh(record), errorCode('provider_error'));
  f.tokenHook = ({ res }) => { res.writeHead(302, { location: `${f.origin}/leak?secret-body` }); res.end(); };
  await assert.rejects(f.client.refresh(record), errorCode('network_error'));
  assert.equal(f.calls.some(call => call.path.startsWith('/leak')), false);
  f.tokenHook = ({ res }) => { res.writeHead(200); res.end('REFLECTED_SECRET'); };
  await assert.rejects(f.client.refresh(record), errorCode('invalid_response'));
  f.tokenHook = ({ res }) => { res.writeHead(200); res.end(' '.repeat(131073)); };
  await assert.rejects(f.client.refresh(record), errorCode('invalid_response'));
  const throwing = new OAuthClient({ fetchImpl: () => { throw new Error('REFLECTED_SECRET'); } });
  await assert.rejects(throwing.refresh(record), errorCode('network_error'));
});

test('network deadlines and cancellation are bounded even if injected fetch ignores abort', async t => {
  const f = await fixture(t), record = await connected(t, f);
  const never = () => new Promise(() => {});
  const client = new OAuthClient({ fetchImpl: never, requestTimeoutMs: 20 });
  await assert.rejects(client.refresh(record), errorCode('timeout'));
  const controller = new AbortController();
  const pending = client.refresh(record, { signal: controller.signal }); controller.abort('REFLECTED_SECRET');
  await assert.rejects(pending, errorCode('cancelled'));
});

test('revoke discovers exact issuer endpoint and posts refresh token; empty 200 succeeds', async t => {
  const f = await fixture(t), record = await connected(t, f), before = structuredClone(record);
  await f.client.revoke(record);
  const revoke = f.calls.find(call => call.path === '/revoke');
  assert.equal(revoke.method, 'POST');
  assert.deepEqual(Object.fromEntries(revoke.form), { token: record.refreshToken, token_type_hint: 'refresh_token', client_id: CLIENT });
  assert.deepEqual(record, before);
  f.revokeHook = ({ json }) => json({ error: 'REFLECTED_SECRET' }, 503);
  await assert.rejects(f.client.revoke(record), errorCode('temporarily_unavailable'));
  for (const metadata of [
    { issuer: 'https://attacker.example', revocation_endpoint: `${f.origin}/revoke` },
    { issuer: f.origin, revocation_endpoint: 'https://attacker.example/revoke' },
    { issuer: f.origin, revocation_endpoint: `${f.origin}/revoke?token=REFLECTED_SECRET` },
    { issuer: f.origin, revocation_endpoint: `${f.origin}/revoke`, jwks_uri: 'https://attacker.example/jwks' },
  ]) {
    f.discoveryHook = ({ json }) => json(metadata);
    const count = f.calls.filter(call => call.path === '/revoke').length;
    await assert.rejects(f.client.revoke(record), errorCode('invalid_endpoint'));
    assert.equal(f.calls.filter(call => call.path === '/revoke').length, count);
  }
  await assert.rejects(f.client.revoke({ issuer: f.origin, clientId: CLIENT, hostId: HOST }), errorCode('invalid_input'));
});

test('production endpoints are fixed even when passed legacy endpoint options', async t => {
  const client = new OAuthClient({ fixtureEndpoints: { issuer: 'http://127.0.0.1:1234', authorization: 'http://127.0.0.1:1234/authorize' } });
  const flow = await client.startLogin({ hostId: HOST }); t.after(() => flow.cancel());
  const url = new URL(flow.authorizationUrl);
  assert.equal(url.origin + url.pathname, 'https://auth.openai.com/api/accounts/authorize');
  flow.cancel(); await assert.rejects(flow.result, errorCode('cancelled'));
});
