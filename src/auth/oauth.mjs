import { createServer } from 'node:http';
import { createHash, randomBytes, timingSafeEqual, createPublicKey, verify, constants } from 'node:crypto';
import { isHostId } from './host-id.mjs';

const OFFICIAL = Object.freeze({
  issuer: 'https://auth.openai.com',
  authorization: 'https://auth.openai.com/api/accounts/authorize',
  token: 'https://auth.openai.com/api/accounts/oauth/token',
  jwks: 'https://auth.openai.com/.well-known/jwks.json',
  discovery: 'https://auth.openai.com/.well-known/openid-configuration',
  resource: 'https://api.openai.com/v1',
});
const SCOPES = ['openid', 'profile', 'email', 'offline_access', 'resource.invoke', 'chatgpt.tokens.use.direct'];
// First-party constant only: never interpolate callback values into HTML/script.
const CALLBACK_SCRIPT = "history.replaceState(null, '', '/auth/callback');";
const CALLBACK_HTML = '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Beside sign-in</title><script>' +
  CALLBACK_SCRIPT + '</script></head><body><p>Sign-in callback received. You may return to Beside.</p></body></html>';
const CALLBACK_CSP = "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; script-src 'sha256-" +
  createHash('sha256').update(CALLBACK_SCRIPT).digest('base64') + "'";
const PROVIDER_CODES = new Set(['access_denied', 'invalid_grant', 'invalid_client', 'invalid_scope',
  'invalid_refresh_token', 'token_expired', 'refresh_token_expired', 'refresh_token_invalidated',
  'refresh_token_reused', 'temporarily_unavailable', 'server_error']);
const MESSAGES = Object.freeze({
  invalid_input: 'Invalid authentication input.', login_in_progress: 'Sign-in is already in progress.',
  cancelled: 'Authentication cancelled.', timeout: 'Authentication timed out.',
  listener_error: 'The sign-in callback listener is unavailable.',
  invalid_callback: 'Invalid sign-in callback.', registration_incomplete: 'App registration is incomplete.',
  registration_failed: 'App registration could not be retained.', identity_mismatch: 'The selected account did not match.',
  invalid_token: 'The identity token could not be verified.', invalid_response: 'Invalid authentication response.',
  permission_required: 'ChatGPT plan permission is required.', network_error: 'Authentication service is unavailable.',
  provider_error: 'Authentication was rejected.', invalid_endpoint: 'Invalid authentication endpoint.',
  ...Object.fromEntries([...PROVIDER_CODES].map(code => [code, 'Authentication service rejected the request.'])),
});
// All outward errors are created here. Never attach provider errors/bodies or abort reasons as causes.
function failure(code) {
  const safe = Object.hasOwn(MESSAGES, code) ? code : 'provider_error';
  const error = new Error(MESSAGES[safe]);
  error.code = safe;
  return error;
}
const ownErrors = new WeakSet();
function fail(code) { const error = failure(code); ownErrors.add(error); return error; }
function sanitized(error, fallback = 'invalid_response') { return ownErrors.has(error) ? error : fail(fallback); }
function string(value, max = 32768) {
  return typeof value === 'string' && value.length > 0 && value.length <= max && !/[\x00-\x20\x7f]/.test(value);
}
function identifier(value) { return string(value, 256) && /^[A-Za-z0-9._~:/-]+$/.test(value); }
function issued(value) { return identifier(value) && value !== 'dynamic_agent_client'; }
function equal(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = Buffer.from(a), right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
function object(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function decodePart(value) {
  if (!string(value, 65536) || !/^[A-Za-z0-9_-]+$/.test(value)) throw fail('invalid_token');
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.toString('base64url') !== value) throw fail('invalid_token');
  return bytes;
}
function tokenParts(token) {
  if (!string(token, 65536)) throw fail('invalid_token');
  const parts = token.split('.');
  if (parts.length !== 3) throw fail('invalid_token');
  try {
    const header = JSON.parse(decodePart(parts[0]).toString('utf8'));
    const claims = JSON.parse(decodePart(parts[1]).toString('utf8'));
    const signature = decodePart(parts[2]);
    if (!object(header) || !object(claims)) throw fail('invalid_token');
    return { header, claims, signature, input: `${parts[0]}.${parts[1]}` };
  } catch (error) { throw sanitized(error, 'invalid_token'); }
}
function validateTimes(claims, now) {
  const seconds = now / 1000;
  if (![claims.iat, claims.exp].every(Number.isSafeInteger) || claims.iat < 0 || claims.exp <= claims.iat ||
      claims.exp <= seconds || claims.iat > seconds + 5 ||
      (claims.nbf !== undefined && (!Number.isSafeInteger(claims.nbf) || claims.nbf > seconds + 5 || claims.nbf >= claims.exp))) throw fail('invalid_token');
}
function endpoint(value, fixture) {
  try {
    const url = new URL(value);
    if (url.username || url.password || url.hash || url.search || url.href !== value) throw 0;
    if (fixture) {
      if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port) throw 0;
    } else if (url.protocol !== 'https:' || url.origin !== OFFICIAL.issuer) throw 0;
    return url.href;
  } catch { throw fail('invalid_endpoint'); }
}
function validateRecord(record, issuer) {
  if (!object(record) || record.issuer !== issuer || !issued(record.clientId) ||
      !isHostId(record.hostId) || !string(record.subject, 1024) || !string(record.refreshToken) ||
      !string(record.idToken, 65536) || !string(record.accessToken)) throw fail('invalid_input');
  // Copy only protocol fields: callers cannot mutate identity during an awaited operation.
  return { issuer, subject: record.subject, clientId: record.clientId, hostId: record.hostId,
    refreshToken: record.refreshToken, idToken: record.idToken, accessToken: record.accessToken,
    displayName: record.displayName };
}
function validateRegistration(profile, issuer) {
  if (!object(profile) || profile.issuer !== issuer || !issued(profile.clientId) || !isHostId(profile.hostId) ||
      (profile.subject !== undefined && !string(profile.subject, 1024)) ||
      (profile.idToken !== undefined && profile.idToken !== null && !string(profile.idToken, 65536))) throw fail('invalid_input');
  // A hint must belong to an already verified identity. An incomplete registration
  // may reuse its client ID, but cannot smuggle an unrelated ID-token hint.
  if (profile.idToken && profile.subject === undefined) throw fail('invalid_input');
  return { issuer, clientId: profile.clientId, hostId: profile.hostId, subject: profile.subject,
    idToken: profile.idToken || null };
}
function earliest(value, expiresAt) {
  // Without a published bound, conservatively wait until access expiry. Keep the
  // fixed manager interface numeric rather than inventing a provider timestamp.
  if (value === undefined || value === null) return expiresAt;
  // The public SIWC reference lists this field without a wire schema. Accept explicit
  // Unix seconds or a timezone-qualified RFC3339 timestamp; never guess milliseconds.
  if (Number.isSafeInteger(value) && value >= 0 && value <= 253402300799) return value * 1000;
  if (typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(value)) {
    const time = Date.parse(value);
    if (Number.isFinite(time)) return time;
  }
  throw fail('invalid_response');
}

/** In-memory public SIWC client. Persistence, refresh serialization and browser opening belong to the caller. */
export class OAuthClient {
  #fetch; #now; #endpoints; #fixture; #loginTimeout; #requestTimeout; #pending = null;
  #jwks = null; #jwksAt = 0;

  constructor({ fetchImpl = globalThis.fetch, now = Date.now, fixtureEndpoints = null,
    loginTimeoutMs = 180000, requestTimeoutMs = 15000 } = {}) {
    if (typeof fetchImpl !== 'function' || typeof now !== 'function' ||
        !Number.isSafeInteger(loginTimeoutMs) || loginTimeoutMs < 1 || loginTimeoutMs > 600000 ||
        !Number.isSafeInteger(requestTimeoutMs) || requestTimeoutMs < 1 || requestTimeoutMs > 60000) throw fail('invalid_input');
    this.#fetch = fetchImpl; this.#now = now;
    this.#loginTimeout = loginTimeoutMs; this.#requestTimeout = requestTimeoutMs;
    this.#fixture = fixtureEndpoints !== null;
    this.#endpoints = { ...OFFICIAL };
    // Deliberately named test-only injection, restricted to one HTTP IPv4 loopback origin.
    // No environment/config/user-supplied production endpoint overrides are read.
    if (this.#fixture) {
      if (!object(fixtureEndpoints)) throw fail('invalid_endpoint');
      for (const name of ['issuer', 'authorization', 'token', 'jwks', 'discovery']) {
        const value = fixtureEndpoints[name];
        endpoint(name === 'issuer' ? `${value}/` : value, true);
        this.#endpoints[name] = value;
      }
      const origin = new URL(this.#endpoints.issuer).origin;
      if (this.#endpoints.issuer !== origin ||
          ['authorization', 'token', 'jwks', 'discovery'].some(key => new URL(this.#endpoints[key]).origin !== origin)) throw fail('invalid_endpoint');
    }
  }

  async #request(url, { signal, form, empty = false } = {}) {
    if (signal?.aborted) throw fail('cancelled');
    const controller = new AbortController();
    let timedOut = false;
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, this.#requestTimeout);
    try {
      // Race also bounds an injected fetch/body reader that fails to honor AbortSignal.
      const aborted = new Promise((_, reject) => controller.signal.addEventListener('abort',
        () => reject(fail(timedOut ? 'timeout' : 'cancelled')), { once: true }));
      const work = (async () => {
        const response = await this.#fetch(url, {
          method: form ? 'POST' : 'GET', redirect: 'error', credentials: 'omit',
          headers: form ? { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' } : { Accept: 'application/json' },
          ...(form ? { body: new URLSearchParams(form).toString() } : {}), signal: controller.signal,
        });
        if (response.redirected || (response.url && response.url !== url) || response.status >= 300 && response.status < 400) {
          await response.body?.cancel(); throw fail('invalid_endpoint');
        }
        if (empty && response.status === 200) { await response.body?.cancel(); return undefined; }
        if (Number(response.headers.get('content-length')) > 131072) { await response.body?.cancel(); throw fail('invalid_response'); }
        let bytes = 0, chunks = [];
        const reader = response.body?.getReader();
        if (!reader) throw fail('invalid_response');
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            bytes += value.byteLength;
            if (bytes > 131072) { await reader.cancel(); throw fail('invalid_response'); }
            chunks.push(Buffer.from(value));
          }
        } finally { reader.releaseLock(); }
        let body;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
        catch { throw fail(response.status === 200 ? 'invalid_response' : 'provider_error'); }
        if (response.status !== 200) {
          const code = typeof body?.error === 'string' ? body.error : body?.error?.code;
          throw fail(PROVIDER_CODES.has(code) ? code : response.status >= 500 ? 'temporarily_unavailable' : 'provider_error');
        }
        if (!object(body)) throw fail('invalid_response');
        return body;
      })();
      return await Promise.race([work, aborted]);
    } catch (error) { throw sanitized(error, controller.signal.aborted ? (timedOut ? 'timeout' : 'cancelled') : 'network_error'); }
    finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); controller.abort(); }
  }

  async #keys(signal, force = false) {
    if (!force && this.#jwks && this.#now() - this.#jwksAt < 300000) return this.#jwks;
    // Keep per-operation cancellation independent across profiles; do not let a
    // cancelled caller abort another profile's JWKS validation via shared fetch.
    const body = await this.#request(this.#endpoints.jwks, { signal });
    if (!Array.isArray(body.keys) || body.keys.length === 0 || body.keys.length > 32 || !body.keys.every(object)) throw fail('invalid_token');
    this.#jwks = body.keys; this.#jwksAt = this.#now(); return this.#jwks;
  }

  async #identity(token, { clientId, nonce, subject, signal }) {
    const { header, claims, signature, input } = tokenParts(token);
    if (header.alg !== 'RS256' || !string(header.kid, 256) ||
        ['jku', 'x5u', 'jwk', 'crit', 'b64'].some(key => Object.hasOwn(header, key))) throw fail('invalid_token');
    if (claims.iss !== this.#endpoints.issuer || !string(claims.sub, 1024)) throw fail('invalid_token');
    const audiences = typeof claims.aud === 'string' ? [claims.aud] : claims.aud;
    if (!Array.isArray(audiences) || audiences.length === 0 || audiences.length > 16 ||
        !audiences.every(aud => string(aud, 256)) || new Set(audiences).size !== audiences.length ||
        !audiences.includes(clientId) || (audiences.length > 1 && claims.azp !== clientId) ||
        (claims.azp !== undefined && claims.azp !== clientId)) throw fail('invalid_token');
    validateTimes(claims, this.#now());
    if (nonce !== undefined && !equal(claims.nonce, nonce)) throw fail('invalid_token');
    // Refresh issues no fresh authorization nonce. If it retains one, it must match
    // the nonce in the caller's already-validated, protected ID-token record.
    let keys = await this.#keys(signal);
    let matching = keys.filter(key => key.kid === header.kid);
    if (matching.length === 0) { keys = await this.#keys(signal, true); matching = keys.filter(key => key.kid === header.kid); }
    if (matching.length !== 1) throw fail('invalid_token');
    const jwk = matching[0];
    if (jwk.kty !== 'RSA' || (jwk.use !== undefined && jwk.use !== 'sig') ||
        (jwk.alg !== undefined && jwk.alg !== 'RS256') ||
        (jwk.key_ops !== undefined && (!Array.isArray(jwk.key_ops) || jwk.key_ops.length !== 1 || jwk.key_ops[0] !== 'verify')) ||
        ['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth'].some(key => Object.hasOwn(jwk, key))) throw fail('invalid_token');
    try {
      const modulus = decodePart(jwk.n), exponent = decodePart(jwk.e);
      if (modulus.length < 256 || modulus.length > 1024 || modulus[0] < 128 || exponent.length > 8 || signature.length !== modulus.length) throw fail('invalid_token');
      const publicKey = createPublicKey({ key: { kty: 'RSA', n: jwk.n, e: jwk.e }, format: 'jwk' });
      if (!verify('RSA-SHA256', Buffer.from(input), { key: publicKey, padding: constants.RSA_PKCS1_PADDING }, signature)) throw fail('invalid_token');
    } catch (error) { throw sanitized(error, 'invalid_token'); }
    // A slow key fetch must not turn an expired token into an accepted identity.
    validateTimes(claims, this.#now());
    if (subject !== undefined && claims.sub !== subject) throw fail('identity_mismatch');
    if (signal?.aborted) throw fail('cancelled');
    return claims;
  }

  async #credentials(body, { clientId, hostId, nonce, previous = null, signal, receivedAt = this.#now() }) {
    if (!string(body.access_token) || !string(body.refresh_token) ||
        typeof body.token_type !== 'string' || body.token_type.toLowerCase() !== 'bearer' ||
        !Number.isSafeInteger(body.expires_in) || body.expires_in <= 0 || body.expires_in > 31536000 ||
        typeof body.scope !== 'string' || body.scope.length > 4096 || !/^[\x21-\x7e ]+$/.test(body.scope)) throw fail('invalid_response');
    const scopes = [...new Set(body.scope.split(' ').filter(Boolean))];
    if (!['openid', 'offline_access', 'resource.invoke', 'chatgpt.tokens.use.direct'].every(scope => scopes.includes(scope))) throw fail('permission_required');
    let idToken = body.id_token, claims;
    if (previous && idToken === undefined) {
      // OAuth refresh may omit a replacement ID token; do not mistake the retained
      // (possibly expired) hint for a newly authenticated identity.
      idToken = previous.idToken;
      claims = { sub: previous.subject, name: previous.displayName };
    } else {
      if (previous) {
        const old = tokenParts(previous.idToken).claims;
        const next = tokenParts(idToken).claims;
        if (next.nonce !== undefined) {
          if (!string(old.nonce, 256)) throw fail('invalid_token');
          nonce = old.nonce;
        }
      }
      claims = await this.#identity(idToken, { clientId, nonce, subject: previous?.subject, signal });
    }
    const expiresAt = receivedAt + body.expires_in * 1000;
    const earliestRefreshAt = earliest(body.earliest_refresh_at, expiresAt);
    if (!Number.isSafeInteger(expiresAt)) throw fail('invalid_response');
    const label = typeof claims.name === 'string' ? claims.name : 'ChatGPT';
    return { issuer: this.#endpoints.issuer, subject: claims.sub, clientId, hostId, idToken,
      accessToken: body.access_token, refreshToken: body.refresh_token, expiresAt, earliestRefreshAt, scopes,
      displayName: label.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 200) || 'ChatGPT' };
  }

  async startLogin({ hostId, profile = null, signal, onRegistration } = {}) {
    if (!isHostId(hostId) || (onRegistration !== undefined && typeof onRegistration !== 'function')) throw fail('invalid_input');
    const selected = profile === null ? null : validateRegistration(profile, this.#endpoints.issuer);
    if (selected && selected.hostId !== hostId) throw fail('identity_mismatch');
    if (signal?.aborted) throw fail('cancelled');
    if (this.#pending) throw fail('login_in_progress');
    const controller = new AbortController();
    let resolve, reject, settled = false, consumed = false, timer, terminalError;
    let state = randomBytes(32).toString('base64url'), nonce = randomBytes(32).toString('base64url');
    let verifier = randomBytes(32).toString('base64url');
    const result = new Promise((yes, no) => { resolve = yes; reject = no; });
    // A caller may attach handlers only after opening the browser; avoid an unhandled rejection in that gap.
    result.catch(() => {});
    const server = createServer({ maxHeaderSize: 8192 }, (request, response) => {
      const reply = (status, message, cleanCallback = false) => {
        response.writeHead(status, { 'Content-Type': cleanCallback ? 'text/html; charset=utf-8' : 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
          'Content-Security-Policy': cleanCallback ? CALLBACK_CSP : "default-src 'none'; frame-ancestors 'none'",
          'X-Content-Type-Options': 'nosniff', Connection: 'close' });
        response.end(message);
      };
      if (settled || consumed) return reply(409, 'Sign-in callback already handled.');
      if (request.method !== 'GET' || request.headers.host !== `127.0.0.1:${server.address()?.port}` ||
          request.rawHeaders.filter((_, index) => index % 2 === 0 && request.rawHeaders[index].toLowerCase() === 'host').length !== 1 ||
          request.url.length > 8192 || !request.url.startsWith('/') || request.url.startsWith('//') ||
          request.headers['transfer-encoding'] !== undefined ||
          (request.headers['content-length'] !== undefined && request.headers['content-length'] !== '0')) return reply(400, 'Invalid callback request.');
      let url;
      try { url = new URL(request.url, 'http://127.0.0.1'); } catch { return reply(400, 'Invalid callback request.'); }
      if (request.url.split('?')[0] !== '/auth/callback' || url.hash || url.pathname !== '/auth/callback') return reply(404, 'Callback not found.');
      const params = url.searchParams;
      const names = [...params.keys()];
      if (names.length > 16 || new Set(names).size !== names.length || !equal(params.get('state'), state)) return reply(400, 'Invalid callback request.');
      consumed = true;
      reply(200, CALLBACK_HTML, true);
      server.close();
      response.once('finish', () => server.closeAllConnections());
      (async () => {
        const providerError = params.get('error');
        if (providerError !== null) throw fail(PROVIDER_CODES.has(providerError) ? providerError : 'provider_error');
        const callbackId = params.get('client_id');
        const clientId = selected?.clientId ?? callbackId;
        if (!issued(clientId)) throw fail('registration_incomplete');
        if (selected && callbackId !== null && callbackId !== selected.clientId) throw fail('identity_mismatch');
        const code = params.get('code');
        if (!string(code, 4096)) throw fail('invalid_callback');
        if (!selected && onRegistration) {
          try { await onRegistration(clientId); } catch { throw fail('registration_failed'); }
        }
        if (controller.signal.aborted) throw fail('cancelled');
        const body = await this.#request(this.#endpoints.token, { signal: controller.signal, form: {
          grant_type: 'authorization_code', client_id: clientId, code, code_verifier: verifier,
          redirect_uri: redirectUri, resource: this.#endpoints.resource,
        } });
        const record = await this.#credentials(body, { clientId, hostId, nonce, signal: controller.signal });
        if (selected?.subject !== undefined && record.subject !== selected.subject) throw fail('identity_mismatch');
        finish(null, record);
      })().catch(error => finish(sanitized(error)));
    });
    server.maxConnections = 8;
    server.requestTimeout = 5000; server.headersTimeout = 5000; server.timeout = 5000;
    server.on('timeout', socket => socket.destroy());
    server.on('clientError', (_error, socket) => socket.destroy());
    const entry = {};
    this.#pending = entry;
    const abort = () => finish(fail('cancelled'));
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      terminalError = error;
      clearTimeout(timer); signal?.removeEventListener('abort', abort);
      controller.abort(); server.close(); server.closeAllConnections();
      state = nonce = verifier = '';
      if (this.#pending === entry) this.#pending = null;
      if (error) reject(error); else resolve(value);
    };
    let redirectUri;
    signal?.addEventListener('abort', abort, { once: true });
    server.on('error', () => finish(fail('listener_error')));
    try {
      await new Promise((yes, no) => {
        const cancelled = () => no(terminalError ?? fail('cancelled'));
        controller.signal.addEventListener('abort', cancelled, { once: true });
        server.listen({ port: 0, host: '127.0.0.1', signal: controller.signal }, () => {
          controller.signal.removeEventListener('abort', cancelled); yes();
        });
      });
      if (settled || signal?.aborted) throw fail('cancelled');
      redirectUri = `http://127.0.0.1:${server.address().port}/auth/callback`;
      const authorization = new URL(this.#endpoints.authorization);
      authorization.search = new URLSearchParams({ client_id: selected?.clientId ?? 'dynamic_agent_client',
        ...(selected ? (selected.idToken ? { id_token_hint: selected.idToken } : {}) : { agent_name_hint: 'Beside' }),
        ext_agent_host_id: hostId, response_type: 'code', redirect_uri: redirectUri, scope: SCOPES.join(' '),
        resource: this.#endpoints.resource, state, nonce, code_challenge_method: 'S256',
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      });
      timer = setTimeout(() => finish(fail('timeout')), this.#loginTimeout);
      return { authorizationUrl: authorization.href, result, cancel: () => finish(fail('cancelled')) };
    } catch (error) { finish(sanitized(error, 'listener_error')); throw sanitized(error, 'listener_error'); }
  }

  async refresh(record, { signal } = {}) {
    const previous = validateRecord(record, this.#endpoints.issuer);
    const body = await this.#request(this.#endpoints.token, { signal, form: {
      grant_type: 'refresh_token', client_id: previous.clientId, refresh_token: previous.refreshToken,
      resource: this.#endpoints.resource,
    } });
    const renewed = await this.#credentials(body, { ...previous, previous, signal });
    if (signal?.aborted) throw fail('cancelled');
    return renewed;
  }

  async revoke(record, { signal } = {}) {
    const selected = validateRecord(record, this.#endpoints.issuer);
    const metadata = await this.#request(this.#endpoints.discovery, { signal });
    if (metadata.issuer !== this.#endpoints.issuer) throw fail('invalid_endpoint');
    const url = endpoint(metadata.revocation_endpoint, this.#fixture);
    if (new URL(url).origin !== new URL(this.#endpoints.issuer).origin ||
        (metadata.jwks_uri !== undefined && metadata.jwks_uri !== this.#endpoints.jwks)) throw fail('invalid_endpoint');
    await this.#request(url, { signal, empty: true, form: { token: selected.refreshToken,
      token_type_hint: 'refresh_token', client_id: selected.clientId } });
  }
}
