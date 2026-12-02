import { randomUUID } from 'node:crypto';
import { createHostId, isHostId, isLegacyHostId } from './host-id.mjs';

const DIRECT_SCOPE = 'chatgpt.tokens.use.direct';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const STATES = new Set(['connected', 'disconnected', 'refreshing', 'refresh_unknown', 'reauth_required', 'permission_required', 'configuration_error', 'temporarily_unavailable']);
const MESSAGES = {
  cancelled: 'Authentication operation cancelled.', closed: 'Authentication manager is closed.',
  session_changed: 'This account session has changed.', disconnected: 'Connect this account first.',
  reauth_required: 'Sign in to this account again.', permission_required: 'Model permission is required.',
  configuration_error: 'Authentication configuration needs attention.',
  temporarily_unavailable: 'Authentication is temporarily unavailable.', refresh_unknown: 'Sign in again to recover this session.',
  storage_unavailable: 'Secure credential storage is unavailable.', invalid_record: 'Invalid authentication record.',
  invalid_profile: 'Unknown account profile.', revoke_unavailable: 'Local sign-out completed; remote revocation could not be confirmed.',
  deadline: 'Authentication admission deadline expired.', busy: 'Authentication is already in progress.',
};
export class AuthError extends Error {
  constructor(code) { super(MESSAGES[code] ?? MESSAGES.configuration_error); this.name = 'AuthError'; this.code = code in MESSAGES ? code : 'configuration_error'; }
}
const fail = code => new AuthError(code);
const clone = value => structuredClone(value);
const text = (value, limit = 512) => typeof value === 'string' && value.length > 0 && value.length <= limit && !/[\x00-\x1f\x7f]/.test(value);
function checkedRecord(input, hostId, now, previous) {
  const earliestRefreshAt = input?.earliestRefreshAt ?? 0;
  if (!input || !text(input.issuer, 256) || input.issuer !== 'https://auth.openai.com' ||
      !text(input.subject) || !text(input.clientId) || input.hostId !== hostId ||
      !['idToken', 'accessToken', 'refreshToken'].every(k => text(input[k], 16_384)) ||
      !Number.isSafeInteger(input.expiresAt) || input.expiresAt <= now ||
      !Number.isSafeInteger(earliestRefreshAt) || earliestRefreshAt < 0) throw fail('invalid_record');
  const scopes = Array.isArray(input.scopes) ? input.scopes : typeof input.scopes === 'string' ? input.scopes.split(/\s+/) : [];
  if (scopes.length > 64 || scopes.some(s => !text(s, 128))) throw fail('invalid_record');
  if (!scopes.includes(DIRECT_SCOPE)) throw fail('permission_required');
  if (previous && ['issuer', 'subject', 'clientId', 'hostId'].some(k => input[k] !== previous[k])) throw fail('invalid_record');
  const displayName = text(input.displayName, 256) && !['idToken', 'accessToken', 'refreshToken'].some(k => input.displayName.includes(input[k]))
    ? input.displayName : 'ChatGPT account';
  return Object.fromEntries(['issuer', 'subject', 'clientId', 'hostId', 'idToken', 'accessToken', 'refreshToken', 'expiresAt'].map(k => [k, input[k]]).concat([['earliestRefreshAt', earliestRefreshAt], ['scopes', [...new Set(scopes)]], ['displayName', displayName]]));
}
function checkedDocument(value) {
  if (!value || value.version !== 1 || (!isHostId(value.hostId) && !isLegacyHostId(value.hostId)) || !Array.isArray(value.profiles) || value.profiles.length > 16 ||
      !Array.isArray(value.registrations) || value.registrations.length > 64 ||
      !(value.activeProfileId === null || UUID.test(value.activeProfileId))) throw fail('invalid_record');
  const ids = new Set();
  for (const p of value.profiles) {
    if (!p || !UUID.test(p.id) || ids.has(p.id) || !text(p.displayName, 256) || !STATES.has(p.state) ||
        !Number.isSafeInteger(p.epoch) || p.epoch < 1 || !Number.isSafeInteger(p.generation) || p.generation < 1 ||
        !text(p.issuer, 256) || !text(p.subject) || !text(p.clientId) ||
        !(p.retryAt === undefined || Number.isSafeInteger(p.retryAt))) throw fail('invalid_record');
    ids.add(p.id);
    if (p.record !== null) checkedRecord(p.record, value.hostId, -1, { ...p, hostId: value.hostId });
    if (['connected', 'refreshing', 'temporarily_unavailable'].includes(p.state) && !p.record) throw fail('invalid_record');
  }
  if (value.activeProfileId !== null && !ids.has(value.activeProfileId)) throw fail('invalid_record');
  for (const r of value.registrations) {
    if (!r || !UUID.test(r.profileId) || r.hostId !== value.hostId || r.issuer !== 'https://auth.openai.com' || !text(r.clientId)) throw fail('invalid_record');
  }
  const document = clone(value);
  if (isLegacyHostId(document.hostId)) {
    // Validate all old bindings above, then add only the missing URI scheme.
    // Preserve the UUID, registrations, account IDs and tokens as one write.
    document.hostId = `urn:uuid:${document.hostId}`;
    for (const registration of document.registrations) registration.hostId = document.hostId;
    for (const profile of document.profiles) if (profile.record) profile.record.hostId = document.hostId;
  }
  return document;
}
function waitFor(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(fail('cancelled'));
  return new Promise((resolve, reject) => {
    const abort = () => { signal.removeEventListener('abort', abort); reject(fail('cancelled')); };
    signal.addEventListener('abort', abort, { once: true });
    promise.then(value => { signal.removeEventListener('abort', abort); resolve(value); }, error => { signal.removeEventListener('abort', abort); reject(error); });
  });
}
function refreshFailure(error) {
  const code = typeof error?.code === 'string' ? error.code.toLowerCase() : '';
  if (error?.uncertain === true || code === 'refresh_unknown') return 'refresh_unknown';
  if (['invalid_grant', 'refresh_token_reused', 'refresh_token_expired', 'refresh_token_invalidated', 'token_reused', 'token_expired', 'token_invalidated', 'reauth_required'].includes(code)) return 'reauth_required';
  if (['insufficient_scope', 'invalid_scope', 'permission_required', 'access_denied'].includes(code)) return 'permission_required';
  if (['invalid_client', 'configuration_error', 'unsupported_grant_type'].includes(code)) return 'configuration_error';
  // Only a classified, completed response may reuse the previous rotating token.
  if (['server_error', 'temporarily_unavailable', 'rate_limited', 'usage_unavailable'].includes(code) && error?.uncertain === false) return 'temporarily_unavailable';
  return 'refresh_unknown';
}

export class AuthManager {
  #vault; #oauth; #now; #doc; #ready; #closed = false; #fatal = null;
  #listeners = new Set(); #epochs = new Map(); #overrides = new Map(); #flights = new Map();
  #queue = Promise.resolve(); #login = null; #loginState = null; #unsubscribe;
  constructor({ vault, oauth, now = Date.now } = {}) {
    if (!vault || typeof now !== 'function') throw fail('configuration_error');
    this.#vault = vault; this.#oauth = oauth; this.#now = now;
  }
  async init() {
    if (this.#closed) throw fail('closed');
    if (!this.#ready) this.#ready = this.#initialize();
    return this.#ready;
  }
  async #initialize() {
    try {
      await this.#vault.init();
      this.#unsubscribe = this.#vault.subscribe?.(() => this.#storageLost());
      if (!this.#oauth) { const { OAuthClient } = await import('./oauth.mjs'); this.#oauth = new OAuthClient(); }
      const saved = await this.#vault.load();
      this.#doc = saved === null ? { version: 1, hostId: createHostId(), activeProfileId: null, profiles: [], registrations: [] } : checkedDocument(saved);
      let changed = saved === null || this.#doc.hostId !== saved.hostId;
      for (const p of this.#doc.profiles) {
        if (p.state === 'refreshing') { p.state = 'refresh_unknown'; p.record = null; p.epoch++; changed = true; }
        this.#epochs.set(p.id, p.epoch);
      }
      if (changed) await this.#vault.replace(clone(this.#doc));
      if (this.#closed) throw fail('closed');
      this.#emit();
    } catch { this.#storageLost(); throw fail('storage_unavailable'); }
  }
  snapshot() {
    const profiles = (this.#doc?.profiles ?? []).map(p => ({ id: p.id, displayName: p.displayName, epoch: this.getProfileEpoch(p.id),
      state: this.#fatal ?? this.#overrides.get(p.id) ?? (p.state === 'refreshing' ? 'connected' : p.state) }));
    const activeProfileId = this.#doc?.activeProfileId ?? null;
    return { profiles, activeProfileId, state: this.#closed ? 'disconnected' : this.#fatal ?? this.#loginState ?? profiles.find(p => p.id === activeProfileId)?.state ?? 'disconnected' };
  }
  getProfileEpoch(id) { return this.#epochs.get(id) ?? null; }
  subscribe(listener) { this.#listeners.add(listener); return () => this.#listeners.delete(listener); }
  #emit() { for (const listener of this.#listeners) { try { listener(this.snapshot()); } catch { /* UI listeners cannot break credential commits. */ } } }
  #storageLost() {
    if (this.#fatal) return;
    this.#fatal = 'storage_unavailable';
    for (const [id, epoch] of this.#epochs) this.#epochs.set(id, epoch + 1);
    for (const flight of this.#flights.values()) flight.controller.abort();
    this.cancelLogin(); this.#emit();
  }
  #check() { if (this.#closed) throw fail('closed'); if (this.#fatal) throw fail(this.#fatal); if (!this.#doc) throw fail('disconnected'); }
  #current(id, epoch) { return !this.#closed && !this.#fatal && this.getProfileEpoch(id) === epoch && !this.#overrides.has(id); }
  #admit({ deadline = Infinity, rejectPending = false } = {}) {
    try {
      this.#check();
      if (Date.now() >= deadline) throw fail('deadline');
      if (rejectPending && ['authorizing', 'validating'].includes(this.#loginState)) throw fail('busy');
    } catch (error) { error.beforeEffect = true; throw error; }
  }
  #save(change, guard = () => true, allowUnavailable = false, onCommit = () => {}, admission = () => {}) {
    const operation = this.#queue.then(async () => {
      if (this.#closed || (!allowUnavailable && this.#fatal)) throw fail(this.#closed ? 'closed' : 'storage_unavailable');
      if (!guard()) throw fail('session_changed');
      admission(); // Once, before write; never part of the post-write rollback guard.
      const before = clone(this.#doc); const draft = clone(before); const result = change(draft);
      try { await this.#vault.replace(draft); } catch { this.#storageLost(); throw fail('storage_unavailable'); }
      if (!guard()) {
        // Native atomic writes cannot be recalled once submitted. Never publish a
        // cancelled commit; cancellation/close waits for durable compensation.
        try { await this.#vault.replace(before); } catch { this.#storageLost(); throw fail('storage_unavailable'); }
        throw fail('session_changed');
      }
      this.#doc = draft; onCommit();
      this.#emit(); return result;
    });
    this.#queue = operation.catch(() => {}); return operation;
  }
  async selectProfile(id, options) {
    await this.init(); this.#admit(options);
    if (!this.#doc.profiles.some(p => p.id === id)) throw Object.assign(fail('invalid_profile'), { beforeEffect: true });
    await this.#save(d => { d.activeProfileId = id; }, undefined, false, undefined, () => this.#admit(options));
  }
  async startLogin({ profileId } = {}, options) {
    await this.init(); this.#admit(options);
    const previous = profileId ? this.#doc.profiles.find(p => p.id === profileId) : null;
    if (profileId && !previous) throw Object.assign(fail('invalid_profile'), { beforeEffect: true });
    this.cancelLogin();
    const staged = profileId ? this.#doc.registrations.find(r => r.profileId === profileId) : this.#doc.registrations.find(r => !this.#doc.profiles.some(p => p.id === r.profileId));
    const id = profileId ?? staged?.profileId ?? randomUUID();
    const ticket = { id, controller: new AbortController(), flow: null, epoch: this.getProfileEpoch(id), previous: previous ? clone(previous) : null };
    this.#login = ticket; this.#loginState = 'authorizing'; this.#emit();
    const valid = () => this.#login === ticket && !ticket.controller.signal.aborted && !this.#closed && !this.#fatal && this.getProfileEpoch(id) === ticket.epoch;
    const onRegistration = async registration => {
      const r = typeof registration === 'string' ? { clientId: registration } : registration;
      if (!r || !text(r.clientId) || (r.hostId !== undefined && r.hostId !== this.#doc.hostId) ||
          (r.issuer !== undefined && r.issuer !== 'https://auth.openai.com') || (previous && r.clientId !== previous.clientId)) throw fail('invalid_record');
      // Registration survives cancellation; it never publishes credentials or changes the active account.
      await this.#save(d => {
        const entry = { profileId: id, issuer: 'https://auth.openai.com', clientId: r.clientId, hostId: d.hostId };
        const index = d.registrations.findIndex(x => x.profileId === id);
        if (index < 0) { if (d.registrations.length >= 64) throw fail('configuration_error'); d.registrations.push(entry); }
        else { if (d.registrations[index].clientId !== r.clientId) throw fail('invalid_record'); d.registrations[index] = entry; }
      });
    };
    try {
      const creating = Promise.resolve().then(() => {
        // Ticket already exists: expiry here is uncertain, not a no-effect refusal.
        if (Date.now() >= (options?.deadline ?? Infinity)) throw fail('deadline');
        return this.#oauth.startLogin({ hostId: this.#doc.hostId,
        profile: previous ? { ...(previous.record ?? previous), clientId: previous.clientId, hostId: this.#doc.hostId } : staged ? clone(staged) : null,
        signal: ticket.controller.signal, onRegistration });
      });
      creating.then(flow => { if (!valid()) { try { flow.cancel(); } catch {} Promise.resolve(flow.result).then(r => this.#revokeQuiet(r), () => {}); } }, () => {});
      const flow = await waitFor(creating, ticket.controller.signal); ticket.flow = flow;
      Promise.resolve(flow?.result).catch(() => {});
      if (!valid() || !flow || typeof flow.cancel !== 'function') throw fail('cancelled');
      const url = new URL(flow.authorizationUrl);
      if (url.origin !== 'https://auth.openai.com' || url.pathname !== '/api/accounts/authorize' || url.username || url.password || url.hash) throw fail('configuration_error');
      Promise.resolve(flow.result).then(r => this.#finishLogin(ticket, r, valid), e => this.#loginFailed(ticket, e)).catch(() => {});
      return { authorizationUrl: flow.authorizationUrl };
    } catch (error) { this.#loginFailed(ticket, error); throw fail(this.#fatal ?? (error instanceof AuthError ? error.code : 'configuration_error')); }
  }
  async #finishLogin(ticket, raw, valid) {
    if (!valid()) { this.#revokeQuiet(raw); return; }
    this.#loginState = 'validating'; this.#emit();
    try {
      const record = checkedRecord(raw, this.#doc.hostId, this.#now(), ticket.previous ? { ...ticket.previous, hostId: this.#doc.hostId } : null);
      const registered = this.#doc.registrations.find(r => r.profileId === ticket.id);
      if (!registered || registered.clientId !== record.clientId) throw fail('invalid_record');
      const epoch = (ticket.epoch ?? 0) + 1;
      await this.#save(d => {
        const index = d.profiles.findIndex(p => p.id === ticket.id);
        const profile = { id: ticket.id, displayName: record.displayName, issuer: record.issuer, subject: record.subject, clientId: record.clientId,
          epoch, generation: (ticket.previous?.generation ?? 0) + 1, state: 'connected', record };
        if (index < 0) { if (d.profiles.length >= 16) throw fail('configuration_error'); d.profiles.push(profile); } else d.profiles[index] = profile;
        d.activeProfileId = ticket.id;
      }, valid, false, () => { this.#epochs.set(ticket.id, epoch); this.#overrides.delete(ticket.id); });
      const oldFlight = this.#flights.get(ticket.id); oldFlight?.controller.abort();
      this.#login = null; this.#loginState = null; this.#emit();
    } catch (error) { this.#revokeQuiet(raw); this.#loginFailed(ticket, error); }
  }
  #loginFailed(ticket, error) {
    if (this.#login !== ticket) return;
    const cancelled = ticket.controller.signal.aborted;
    this.#login = null;
    ticket.controller.abort(); try { ticket.flow?.cancel(); } catch {}
    this.#loginState = this.#fatal ?? (cancelled ? 'cancelled' : error?.code === 'permission_required' ? 'permission_required' : 'configuration_error');
    this.#emit();
  }
  cancelLogin({ deadline = Infinity } = {}) {
    if (Date.now() >= deadline) throw Object.assign(fail('deadline'), { beforeEffect: true });
    const ticket = this.#login; if (!ticket) return this.#queue;
    this.#login = null; ticket.controller.abort(); try { ticket.flow?.cancel(); } catch {}
    this.#loginState = 'cancelled'; this.#emit();
    return this.#queue;
  }
  async getRequestAuth(profileId, { signal } = {}) {
    await this.init(); this.#check(); if (signal?.aborted) throw fail('cancelled');
    const id = profileId ?? this.#doc.activeProfileId;
    const profile = this.#doc.profiles.find(p => p.id === id); if (!profile) throw fail('invalid_profile');
    const epoch = this.getProfileEpoch(id);
    if (this.#overrides.has(id)) throw fail(this.#overrides.get(id));
    const flight = this.#flights.get(id); if (flight) return waitFor(flight.promise, signal);
    if (!['connected', 'temporarily_unavailable'].includes(profile.state) || !profile.record) throw fail(profile.state === 'refreshing' ? 'refresh_unknown' : profile.state);
    const now = this.#now();
    if (profile.state === 'temporarily_unavailable' && now < profile.retryAt) throw fail('temporarily_unavailable');
    if (profile.state === 'connected' && now < profile.record.expiresAt && (now < profile.record.expiresAt - 60_000 || now < profile.record.earliestRefreshAt)) return this.#requestAuth(profile, epoch);
    if (now < profile.record.earliestRefreshAt) throw fail('temporarily_unavailable');
    const controller = new AbortController();
    const shared = { controller, promise: null };
    shared.promise = this.#refresh(id, epoch, controller).finally(() => { if (this.#flights.get(id) === shared) this.#flights.delete(id); });
    shared.promise.catch(() => {}); this.#flights.set(id, shared);
    return waitFor(shared.promise, signal);
  }
  #requestAuth(profile, epoch) {
    if (!this.#current(profile.id, epoch)) throw fail('session_changed');
    return { accessToken: profile.record.accessToken, profileId: profile.id, epoch, generation: profile.generation };
  }
  async #refresh(id, epoch, controller) {
    let original; let accepted = false; let network; let minted;
    const timer = setTimeout(() => controller.abort(), 30_000); timer.unref?.();
    try {
      await this.#save(d => {
        const p = d.profiles.find(p => p.id === id); original = clone(p); p.state = 'refreshing'; delete p.retryAt;
      }, () => this.#current(id, epoch));
      network = Promise.resolve().then(() => this.#oauth.refresh(clone(original.record), { signal: controller.signal }));
      network.then(r => { if (controller.signal.aborted || !this.#current(id, epoch)) this.#revokeQuiet(r); }, () => {});
      const raw = await waitFor(network, controller.signal); minted = raw;
      if (!this.#current(id, epoch)) { this.#revokeQuiet(raw); throw fail('session_changed'); }
      const record = checkedRecord(raw, this.#doc.hostId, this.#now(), original.record);
      await this.#save(d => { const p = d.profiles.find(p => p.id === id); p.record = record; p.generation++; p.state = 'connected'; }, () => this.#current(id, epoch));
      accepted = true; return this.#requestAuth(this.#doc.profiles.find(p => p.id === id), epoch);
    } catch (error) {
      if (minted && !accepted) this.#revokeQuiet(minted);
      if (this.#fatal) throw fail('storage_unavailable');
      if (!this.#current(id, epoch)) throw fail(this.#closed ? 'closed' : 'session_changed');
      if (!original) throw fail(error instanceof AuthError ? error.code : 'refresh_unknown');
      const state = refreshFailure(error);
      if (state !== 'temporarily_unavailable') { this.#epochs.set(id, epoch + 1); this.#overrides.set(id, state); this.#emit(); }
      await this.#save(d => {
        const p = d.profiles.find(p => p.id === id);
        if (state === 'temporarily_unavailable') { p.record = original.record; p.state = state; p.retryAt = this.#now() + 2_000; }
        else { p.record = null; p.state = state; p.epoch = epoch + 1; }
      }, () => !this.#closed && this.getProfileEpoch(id) === (state === 'temporarily_unavailable' ? epoch : epoch + 1));
      throw fail(state);
    } finally { clearTimeout(timer); if (!accepted) controller.abort(); }
  }
  async logout(id = this.#doc?.activeProfileId, options) {
    await this.init();
    if (this.#closed) throw fail('closed');
    // GUI historically permits local sign-out after storage loss. CLI admission
    // checks availability, while preserving the durable tombstone after epoch change.
    if (options) this.#admit(options);
    const profile = this.#doc.profiles.find(p => p.id === id); if (!profile) throw Object.assign(fail('invalid_profile'), { beforeEffect: true });
    const record = profile.record ? clone(profile.record) : null;
    const epoch = (this.getProfileEpoch(id) ?? profile.epoch) + 1;
    this.#epochs.set(id, epoch); this.#overrides.set(id, 'disconnected');
    if (this.#login?.id === id) this.cancelLogin();
    this.#flights.get(id)?.controller.abort(); this.#emit();
    // Durable tombstone precedes best-effort network revoke. No old rotating token can revive it on restart.
    await this.#save(d => { const p = d.profiles.find(p => p.id === id); p.record = null; p.state = 'disconnected'; p.epoch = epoch; delete p.retryAt; }, () => !this.#closed && this.getProfileEpoch(id) === epoch, true);
    const revocation = await this.#revokeQuiet(record, true);
    if (!revocation.ok) throw fail('revoke_unavailable');
    return { remoteRevocation: revocation.status };
  }
  async #revokeQuiet(record, report = false) {
    if (!record?.refreshToken || !this.#oauth?.revoke) return report ? { ok: true, status: 'not_attempted' } : true;
    const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), 10_000); timer.unref?.();
    try {
      const result = await waitFor(Promise.resolve().then(() => this.#oauth.revoke(clone(record), { signal: controller.signal })), controller.signal);
      return report ? { ok: true, status: result === true ? 'confirmed' : 'unconfirmed' } : true;
    }
    catch { return report ? { ok: false, status: 'unconfirmed' } : false; } finally { clearTimeout(timer); }
  }
  async close() {
    if (this.#closed) return;
    this.#closed = true; this.cancelLogin();
    for (const [id, epoch] of this.#epochs) this.#epochs.set(id, epoch + 1);
    for (const flight of this.#flights.values()) flight.controller.abort();
    this.#emit(); this.#unsubscribe?.();
    await this.#queue; await Promise.allSettled([...this.#flights.values()].map(f => f.promise));
    await this.#vault.close(); this.#doc = null; this.#listeners.clear();
  }
}
