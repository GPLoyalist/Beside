import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { mkdtemp, mkdir, readdir, realpath, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanupNativeRecord } from './native-vault-cleanup.mjs';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { Connections } from '../src/connections.mjs';
import { KeychainVault, isAuthorizationUrl } from '../src/auth/vault.mjs';

const helperPath = fileURLToPath(new URL('../.local/runtime/beside-credential-vault', import.meta.url));
const ownLock = async () => join(await mkdtemp(join(tmpdir(), 'beside-vault-test-')), 'manager.lock');
const code = expected => error => error.code === expected && !error.message.includes('synthetic-secret');
class FakeChild extends EventEmitter {
  constructor({ delayedExit = false, ignoreClose = false } = {}) {
    super(); this.pid = 777; this.exitCode = null; this.requests = []; this.kills = []; this.stdout = new PassThrough(); this.stderr = new PassThrough();
    this.stdin = new Writable({ write: (chunk, _encoding, done) => {
      const request = JSON.parse(chunk.toString()); this.requests.push(request);
      queueMicrotask(() => {
        if (request.op === 'init') this.respond(request.id, { accountId: '11111111-1111-8111-8111-111111111111' });
        else if (request.op === 'replace') { this.record = structuredClone(request.record); this.respond(request.id); }
        else if (request.op === 'load') this.respond(request.id, this.record ?? null);
        else if (request.op === 'close') { this.respond(request.id); if (!ignoreClose) setTimeout(() => this.exit(), delayedExit ? 30 : 0); }
        else if (request.op === 'openAuthorization') this.respond(request.id);
      }); done();
    } });
  }
  respond(id, value = null) { this.stdout.write(JSON.stringify({ id, ok: true, value }) + '\n'); }
  exit() { if (this.exitCode !== null) return; this.exitCode = 0; this.emit('exit', 0); this.stdout.end(); this.stderr.end(); this.emit('close', 0); }
  kill(signal = 'SIGTERM') { this.kills.push(signal); if (signal === 'SIGKILL' || signal === 'SIGTERM') this.exit(); return true; }
}
async function fake(options) {
  const child = new FakeChild(options); let spawnCall;
  const vault = new KeychainVault({ helperPath, lockPath: await ownLock(), spawnImpl: (...args) => { spawnCall = args; return child; } });
  return { vault, child, spawnCall: () => spawnCall };
}

test('credential records only use private stdin/stdout; helper argv/env contain no secret', async t => {
  const f = await fake(); t.after(() => f.vault.close()); await f.vault.replace({ token: 'synthetic-secret' });
  assert.deepEqual(f.spawnCall()[1], []); assert.deepEqual(f.spawnCall()[2].env, { PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8' });
  assert.ok(!JSON.stringify(f.spawnCall()).includes('synthetic-secret')); assert.equal((await f.vault.load()).token, 'synthetic-secret');
  await f.vault.replace({ token: 'replacement' }); assert.deepEqual(await f.vault.load(), { token: 'replacement' });
  assert.equal(f.vault.delete, undefined);
});
test('exact authorization URL allowlist rejects everything else before transport initialization', async () => {
  const f = await fake();
  for (const url of [
    'http://auth.openai.com/api/accounts/authorize', 'https://auth.openai.com.evil.invalid/api/accounts/authorize',
    'https://user:synthetic-secret@auth.openai.com/api/accounts/authorize', 'https://auth.openai.com:443/api/accounts/authorize',
    'https://auth.openai.com/oauth/authorize', 'https://auth.openai.com/api/accounts/authorize/extra',
    'https://auth.openai.com/api/accounts/%61uthorize', 'https://auth.openai.com/api/accounts/authorize#fragment',
    'https://auth.openai.com/api/accounts/authorize#', 'https://auth.openai.com/api/accounts/authorize\n',
    'file:///Applications/Example.app', 'javascript:alert(1)', 'https://auth.openai.com\\@evil.invalid/api/accounts/authorize',
  ]) { assert.equal(isAuthorizationUrl(url), false, url); await assert.rejects(f.vault.openAuthorizationUrl(url), code('VAULT_INVALID_REQUEST')); }
  assert.equal(f.spawnCall(), undefined); await f.vault.close();
});
test('allowed authorize URL with id_token_hint remains in fake pipe; no browser launch', async t => {
  const f = await fake(); t.after(() => f.vault.close());
  const url = 'https://auth.openai.com/api/accounts/authorize?id_token_hint=synthetic-secret&state=fake';
  await f.vault.openAuthorizationUrl(url); assert.equal(f.child.requests.at(-1).op, 'openAuthorization'); assert.equal(f.child.requests.at(-1).url, url);
  assert.ok(!JSON.stringify(f.spawnCall()).includes('synthetic-secret'));
});
test('close observes process exit before resolving and is idempotent', async () => {
  const f = await fake({ delayedExit: true }); await f.vault.init(); const first = f.vault.close();
  assert.equal(first, f.vault.close()); assert.equal(f.child.exitCode, null); await first; assert.equal(f.child.exitCode, 0); assert.deepEqual(f.child.kills, []);
  await assert.rejects(f.vault.load(), code('VAULT_UNAVAILABLE'));
});
test('uncooperative own helper is terminated within bounded close', async () => {
  const f = await fake({ ignoreClose: true }); await f.vault.init(); await f.vault.close();
  assert.equal(f.child.exitCode, 0); assert.deepEqual(f.child.kills, ['SIGTERM']);
});
for (const stream of ['stdout', 'stderr', 'stdin']) test(`${stream} errors fail closed and late responses cannot be accepted`, async t => {
  const f = await fake(); t.after(() => f.vault.close()); await f.vault.init(); let notified = 0; f.vault.subscribe(() => notified++);
  f.child[stream].emit('error', new Error('synthetic-secret')); assert.equal(notified, 1); await assert.rejects(f.vault.init(), code('VAULT_UNAVAILABLE'));
  await assert.rejects(f.vault.load(), code('VAULT_UNAVAILABLE')); f.child.respond(999, { token: 'late-secret' });
  await assert.rejects(f.vault.replace({ token: 'synthetic-secret' }), code('VAULT_UNAVAILABLE'));
});
test('malformed/unsolicited pipe response permanently closes the vault', async t => {
  const f = await fake(); t.after(() => f.vault.close()); await f.vault.init(); f.child.stdout.write('{bad-json}\n');
  await assert.rejects(f.vault.load(), code('VAULT_UNAVAILABLE'));
});
test('oversized records never enter the helper pipe', async t => {
  const f = await fake(); t.after(() => f.vault.close()); await f.vault.init();
  await assert.rejects(f.vault.replace({ token: 'x'.repeat(1_048_576) }), code('VAULT_INVALID_REQUEST'));
  assert.equal(f.child.requests.filter(r => r.op === 'replace').length, 0);
});

// Explicit opt-in for the authorized first-party helper. All native paths are
// unique test directories; only their deterministic Beside Keychain account is
// ever read/replaced/deleted. No Keychain listing or browser opening is tested.
const native = process.platform === 'darwin' && process.env.BESIDE_NATIVE_VAULT_TEST === '1';
const gone = pid => { try { process.kill(pid, 0); return false; } catch (e) { return e.code === 'ESRCH'; } };
test('native exclusive ownership, observed child exit and immediate lock reuse', { skip: !native }, async t => {
  const lockPath = await ownLock(); let pid;
  const first = new KeychainVault({ helperPath, lockPath, spawnImpl: (...args) => { const child = spawn(...args); pid = child.pid; return child; } });
  const second = new KeychainVault({ helperPath, lockPath }); t.after(async () => { await first.close(); await second.close(); });
  const account = await first.init(); await assert.rejects(second.init(), code('VAULT_BUSY')); await second.close();
  await first.close(); assert.equal(gone(pid), true);
  const again = new KeychainVault({ helperPath, lockPath }); assert.equal(await again.init(), account); await again.close();
  t.diagnostic(`native lock reusable; helper PID ${pid} gone; path ${lockPath}; account ${account}`);
});
test('native rejects noncanonical lock names before creating a file', { skip: !native }, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'beside-vault-test-')));
  for (const tail of ['/./vault.lock', '//vault.lock', '/vault.lock/', '/.', '/..', '/vault.lock\u0000extra']) {
    const child = spawn(helperPath, [], { env: { PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8' }, stdio: ['pipe', 'pipe', 'ignore'] });
    const closed = new Promise((resolve, reject) => {
      child.once('error', reject); child.once('close', resolve);
    });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stdin.end(JSON.stringify({ id: 1, op: 'init', parentPid: process.pid, lockPath: root + tail }) + '\n');
    await closed;
    const reply = JSON.parse(output);
    assert.equal(reply.ok, false);
    assert.equal(reply.code, 'VAULT_INVALID_REQUEST');
  }
  assert.deepEqual(await readdir(root), []);
});
test('native renamed/replaced lock directory invalidates the old helper', { skip: !native }, async t => {
  const lockPath = await ownLock(); const directory = join(lockPath, '..'); const first = new KeychainVault({ helperPath, lockPath }); const second = new KeychainVault({ helperPath, lockPath });
  t.after(async () => { await first.close(); await second.close(); }); const account = await first.init();
  await rename(directory, directory + '-moved'); await mkdir(directory, { mode: 0o700 }); assert.equal(await second.init(), account);
  await assert.rejects(first.load(), e => ['VAULT_UNAVAILABLE', 'VAULT_OWNER_LOST'].includes(e.code));
  await first.close(); await second.close(); t.diagnostic(`replaced directory rejected; retained test paths ${directory} and ${directory}-moved; account ${account}`);
});
test('native unique test Keychain item whole-record replacement and exact cleanup', { skip: !native }, async t => {
  const lockPath = await ownLock(); const vault = new KeychainVault({ helperPath, lockPath }); let wrote = false;
  const account = await vault.init();
  try {
    assert.equal(await vault.load(), null);
    try { await vault.replace({ version: 1, token: 'synthetic-native-one' }); wrote = true; }
    catch (e) { if (['VAULT_LOCKED', 'VAULT_DENIED', 'VAULT_UNAVAILABLE'].includes(e.code)) { t.skip('Keychain access unavailable with UI disabled; no permission prompt approved'); return; } throw e; }
    assert.deepEqual(await vault.load(), { version: 1, token: 'synthetic-native-one' });
    await vault.replace({ version: 2, token: 'synthetic-native-two' }); assert.deepEqual(await vault.load(), { version: 2, token: 'synthetic-native-two' });
  } finally {
    await vault.close();
    if (wrote) await cleanupNativeRecord(lockPath, account);
    t.diagnostic(`exact test item cleanup confirmed; service dev.beside.auth.v1; account ${account}; wrote ${wrote}; path ${lockPath}`);
  }
});
test('native isolated connection record survives helper restart and is removed exactly', { skip: !native }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'beside-connections-test-'));
  const lockPath = join(root, 'connections.lock');
  const first = new Connections(new KeychainVault({ helperPath, lockPath }));
  const options = { contextWindow: 131072, maxTokens: 17000, images: true, tools: false,
    effort: ['high'], cost: { input: 0.5, output: 2 } };
  let account, connectionId;
  try {
    try {
      await first.init(); assert.equal(first.available, true);
      assert.equal(await first.vault.load(), null);
      await first.setKey('openai', 'SYNTHETIC_TEST_KEY');
      account = await first.vault.init();
      connectionId = await first.addLocal({ baseUrl: 'http://127.0.0.1:11434/v1', modelId: 'test-only' });
      await first.configureLocal(connectionId, options);
    } finally { await first.close(); }
    const vault = new KeychainVault({ helperPath, lockPath }), second = new Connections(vault);
    try {
      await second.init(); assert.equal(second.available, true);
      assert.equal(second.state.keys.openai, 'SYNTHETIC_TEST_KEY');
      assert.equal(second.snapshot().local[0].modelId, 'test-only');
      assert.equal(second.snapshot().local[0].id, connectionId);
      assert.deepEqual(second.snapshot().local[0].options, options);
    } finally {
      await second.close();
    }
  } finally {
    if (account) await cleanupNativeRecord(lockPath, account);
  }
});

test('native helper exits on its owning Node process exit', { skip: !native }, async t => {
  const lockPath = await ownLock(); const moduleUrl = new URL('../src/auth/vault.mjs', import.meta.url).href;
  const source = `import {KeychainVault} from ${JSON.stringify(moduleUrl)}; import {spawn} from 'node:child_process'; let pid; const vault=new KeychainVault({helperPath:${JSON.stringify(helperPath)},lockPath:${JSON.stringify(lockPath)},spawnImpl:(...args)=>{const child=spawn(...args);pid=child.pid;return child;}}); await vault.init(); process.stdout.write(JSON.stringify({pid})+'\\n',()=>process.exit(0));`;
  const parent = spawn(process.execPath, ['--input-type=module', '-e', source], { env: { PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = ''; parent.stdout.on('data', b => { output += b; }); parent.stderr.resume(); await new Promise(resolve => parent.once('exit', resolve));
  const { pid } = JSON.parse(output); for (let i = 0; i < 100 && !gone(pid); i++) await delay(20); assert.equal(gone(pid), true);
  const again = new KeychainVault({ helperPath, lockPath }); await again.init(); await again.close(); t.diagnostic(`parent exit released lock; own helper PID ${pid} gone; path ${lockPath}`);
});
