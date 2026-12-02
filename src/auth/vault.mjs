import { spawn } from 'node:child_process';
import { mkdir, realpath } from 'node:fs/promises';
import { dirname, basename, join, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_BYTES = 1_048_576;
const SAFE_CODES = new Set(['VAULT_LOCKED', 'VAULT_DENIED', 'VAULT_BUSY', 'VAULT_INVALID_REQUEST', 'VAULT_UNAVAILABLE', 'VAULT_OWNER_LOST']);
export class VaultError extends Error {
  constructor(code = 'VAULT_UNAVAILABLE') { super('Beside secure storage is unavailable.'); this.name = 'VaultError'; this.code = SAFE_CODES.has(code) ? code : 'VAULT_UNAVAILABLE'; }
}
export function isAuthorizationUrl(value) {
  if (typeof value !== 'string' || value.length > 65_536 || /[\x00-\x20\x7f\\#]/.test(value)) return false;
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && u.hostname === 'auth.openai.com' && !u.port &&
      u.pathname === '/api/accounts/authorize' && !u.username && !u.password && !u.hash &&
      value.startsWith('https://auth.openai.com/api/accounts/authorize');
  } catch { return false; }
}

// Only this dedicated first-party helper accesses Keychain. The application
// state is one secure record; no plaintext metadata/token fallback exists.
export class KeychainVault {
  #helperPath; #lockPath; #spawn; #child; #ready; #pending = new Map(); #nextId = 0;
  #listeners = new Set(); #failed = false; #closing = false; #buffer = Buffer.alloc(0); #accountId = null;
  #exitPromise; #didExit = false; #closePromise;
  constructor({ helperPath = fileURLToPath(new URL('../../.local/runtime/beside-credential-vault', import.meta.url)),
    lockPath = fileURLToPath(new URL('../../.local/auth/manager.lock', import.meta.url)), spawnImpl = spawn } = {}) {
    if (!isAbsolute(helperPath) || !isAbsolute(lockPath) || typeof spawnImpl !== 'function') throw new VaultError('VAULT_INVALID_REQUEST');
    this.#helperPath = helperPath; this.#lockPath = lockPath; this.#spawn = spawnImpl;
  }
  get accountId() { return this.#accountId; } // UUID only; never credential data.
  get lockPath() { return this.#lockPath; }
  subscribe(listener) { this.#listeners.add(listener); return () => this.#listeners.delete(listener); }
  async init() {
    if (this.#failed || this.#closing) throw new VaultError();
    if (!this.#ready) this.#ready = this.#open();
    return this.#ready;
  }
  async #open() {
    try {
      await mkdir(dirname(this.#lockPath), { recursive: true, mode: 0o700 });
      this.#lockPath = join(await realpath(dirname(this.#lockPath)), basename(this.#lockPath));
      if (this.#closing) throw new VaultError();
      this.#child = this.#spawn(this.#helperPath, [], { env: { PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8' }, stdio: ['pipe', 'pipe', 'pipe'] });
      this.#exitPromise = new Promise(resolve => {
        const exited = () => { this.#didExit = true; resolve(); };
        this.#child.once('exit', exited); this.#child.once('close', exited);
        this.#child.once('error', () => { if (!this.#child.pid) exited(); });
      });
      this.#child.on('error', () => this.#fail()); this.#child.on('exit', () => this.#fail());
      this.#child.stdin.on('error', () => this.#fail());
      this.#child.stdout.on('data', chunk => this.#receive(chunk));
      this.#child.stdout.on('end', () => this.#fail());
      this.#child.stdout.on('error', () => this.#fail()); this.#child.stderr.on('error', () => this.#fail());
      let stderrBytes = 0;
      this.#child.stderr.on('data', chunk => { stderrBytes += chunk.length; if (stderrBytes > 65_536) this.#fail(); });
      const hello = await this.#request('init', { lockPath: this.#lockPath, parentPid: process.pid });
      if (!hello || !/^[0-9a-f-]{36}$/.test(hello.accountId)) throw new VaultError();
      this.#accountId = hello.accountId;
    } catch (error) { this.#fail(); throw error instanceof VaultError ? error : new VaultError(); }
  }
  #receive(chunk) {
    if (this.#failed) return;
    this.#buffer = Buffer.concat([this.#buffer, Buffer.from(chunk)]);
    if (this.#buffer.length > MAX_BYTES + 4096) return this.#fail();
    let end;
    while ((end = this.#buffer.indexOf(10)) >= 0) {
      const line = this.#buffer.subarray(0, end); this.#buffer = this.#buffer.subarray(end + 1);
      let message; try { message = JSON.parse(line.toString('utf8')); } catch { return this.#fail(); }
      if (!message || !Number.isSafeInteger(message.id) || typeof message.ok !== 'boolean' || !this.#pending.has(message.id)) return this.#fail();
      const pending = this.#pending.get(message.id); this.#pending.delete(message.id); clearTimeout(pending.timer);
      if (message.ok) pending.resolve(message.value ?? null); else pending.reject(new VaultError(message.code));
    }
  }
  #fail() {
    if (this.#failed) return;
    this.#failed = true; this.#accountId = null;
    for (const p of this.#pending.values()) { clearTimeout(p.timer); p.reject(new VaultError()); }
    this.#pending.clear(); this.#buffer = Buffer.alloc(0);
    this.#child?.stdin.destroy(); if (!this.#closing && !this.#didExit) this.#child?.kill();
    if (!this.#closing) for (const listener of this.#listeners) { try { listener({ state: 'storage_unavailable' }); } catch {} }
  }
  #request(op, data = {}) {
    if (this.#failed || !this.#child || (this.#closing && op !== 'close') || this.#child.exitCode != null) return Promise.reject(new VaultError());
    const id = ++this.#nextId;
    let wire; try { wire = JSON.stringify({ id, op, ...data }) + '\n'; } catch { return Promise.reject(new VaultError('VAULT_INVALID_REQUEST')); }
    if (Buffer.byteLength(wire) > MAX_BYTES) return Promise.reject(new VaultError('VAULT_INVALID_REQUEST'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.#fail(), 10_000); timer.unref?.();
      this.#pending.set(id, { resolve, reject, timer });
      try { this.#child.stdin.write(wire); } catch { this.#fail(); }
    });
  }
  async load() { await this.init(); return this.#request('load'); }
  async replace(record) {
    await this.init();
    if (!record || typeof record !== 'object' || Array.isArray(record)) throw new VaultError('VAULT_INVALID_REQUEST');
    await this.#request('replace', { record });
  }
  // Exact root-bound record only. Used by isolated native tests for cleanup;
  // profile logout normally replaces the state while preserving registrations.
  async delete() { await this.init(); await this.#request('delete'); }
  async openAuthorizationUrl(url) {
    if (!isAuthorizationUrl(url)) throw new VaultError('VAULT_INVALID_REQUEST');
    await this.init(); await this.#request('openAuthorization', { url });
  }
  close() { this.#closePromise ??= this.#close(); return this.#closePromise; }
  async #close() {
    this.#closing = true;
    if (this.#ready) await this.#ready.catch(() => {});
    if (!this.#failed && this.#child) await this.#request('close').catch(() => {});
    this.#child?.stdin.end();
    const waitExit = ms => new Promise(resolve => {
      if (!this.#child || this.#didExit) return resolve(true);
      const timer = setTimeout(() => resolve(false), ms);
      this.#exitPromise.then(() => { clearTimeout(timer); resolve(true); });
    });
    if (!(await waitExit(2000))) {
      this.#child.kill('SIGTERM');
      if (!(await waitExit(500))) { this.#child.kill('SIGKILL'); if (!(await waitExit(2000))) throw new VaultError('VAULT_OWNER_LOST'); }
    }
    this.#fail(); this.#listeners.clear();
  }
}
export { KeychainVault as CredentialVault };
