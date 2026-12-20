// External control over a real Unix socket: the broker inside a test process
// (or inside app-entry), the actual CLI as a child process, synthetic profiles
// and browser answers. No Firefox, account, key or model is involved.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fsModule, { chmodSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import netModule, { createConnection, createServer } from 'node:net';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startControlBroker, profileIdentity } from '../src/control/broker.mjs';
import { connect } from '../src/control/client.mjs';
import { COMMANDS, cliOutput, command, findCommand, schema, validate } from '../src/control/registry.mjs';
import { ControlError, ERRORS, PROTOCOL, encode, proof } from '../src/control/protocol.mjs';
import { controlDirectory, readRecords, recordPath, socketPath, writeRecord } from '../src/control/discovery.mjs';
import { additionalBrowser, additionalParams, aiSamples } from './control-contract-fixture.mjs';
import { integrationFixture } from './control-ai-settings-integration-fixture.mjs';
import { createWriteFixture, MODEL as WRITE_MODEL } from './control-ai-write-fixture.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
// Socket paths are limited to ~100 bytes, so fixtures live under /tmp, not in
// the checkout. Each run gets a new directory; brokers remove their own files.
const fixture = () => mkdtempSync(join(realpathSync('/tmp'), 'beside-test-'));
const controlDir = () => join(fixture(), 'c');
const PROFILE_A = 'a1'.repeat(16), PROFILE_B = 'b2'.repeat(16);

// quit and close: accepted and then never started (no progress): they stay cancellable.
// Tabs: one per window (tabRow), as the adapter would return them.
function fakeBrowser(windows, { name = null, hold = false } = {}) {
  const tabs = () => windows.map((row, index) => tabRow('t' + String(index).repeat(16).slice(0, 16), row.id));
  const browser = { calls: 0, aborted: 0, state: () => 'ready', quits: [], closes: [], histories: [], reloads: [], reopens: [], resizes: [], groupCalls: [],
    async quit(operation) { browser.quits.push(operation); return { accepted: true }; },
    async cancelQuit() { return true; },
    async close(operation, kind, target) { browser.closes.push({ operation, kind, target }); return { accepted: true }; },
    async cancelClose() { return true; },
    async tabs() { const rows = tabs(); return { tabs: rows, total: rows.length, truncated: false }; },
    async openWindow() { return { window: windowRow('w' + '9'.repeat(16)) }; },
    async focusWindow(params) { return { window: windowRow(params.window, { focused: true, lastFocused: true }) }; },
    async resizeWindow(params) { const { window, ...requested } = params; browser.resizes.push(params);
      return { window: windowRow(window, requested.state ? { state: requested.state } : { bounds: { ...windowRow(window).bounds, ...requested } }), changed: true, requested, adjusted: [] }; },
    async fullscreenWindow(params) { browser.resizes.push(params);
      return { window: windowRow(params.window, params.fullscreen ? { state: 'fullscreen', fullScreen: true } : {}), changed: true }; },
    async openTab(params) { return { tab: tabRow('t' + '9'.repeat(16), params.window ?? windows[0]?.id ?? 'w' + '9'.repeat(16)) }; },
    async selectTab(params) { return { tab: tabRow(params.tab, windows[0]?.id ?? 'w' + '9'.repeat(16), { selected: true }) }; },
    async navigateTab(params) { return { tab: tabRow(params.tab, windows[0]?.id ?? 'w' + '9'.repeat(16)), previousDocument: 'd1' }; },
    async historyTab(params) { browser.histories.push(params); return { tab: tabRow(params.tab, windows[0]?.id ?? 'w' + '9'.repeat(16)), previousDocument: 'd1' }; },
    async reloadTab(params) { browser.reloads.push(params); return { tab: tabRow(params.tab, windows[0]?.id ?? 'w' + '9'.repeat(16)), previousDocument: 'd1' }; },
    async moveTab(params) { const windowId = params.window ?? windows[0]?.id ?? 'w' + '9'.repeat(16);
      return { tab: tabRow(params.tab, windowId, { index: params.index }), from: { windowId, index: 0 }, sourceWindowClosed: false }; },
    async duplicateTab(params) { return { tab: tabRow('t' + '8'.repeat(16), windows[0]?.id ?? 'w' + '9'.repeat(16), { index: 1 }), source: tabRow(params.tab, windows[0]?.id ?? 'w' + '9'.repeat(16)), restore: 'restoring' }; },
    async closedTabs(params) { return { windowId: params.window, closedTabs: [closedRow('c' + '1'.repeat(16), params.window)], total: 1, truncated: false }; },
    async reopenTab(params) { browser.reopens.push(params);
      return { tab: tabRow('t' + '7'.repeat(16), params.window, { selected: true }), closedTab: closedRow(params.closedTab ?? 'c' + '1'.repeat(16), params.window), restore: 'restoring' }; },
    async pinTab(params) { return { tab: tabRow(params.tab, windows[0]?.id ?? 'w' + '9'.repeat(16), { pinned: params.pinned }), changed: true }; },
    async muteTab(params) { return { tab: tabRow(params.tab, windows[0]?.id ?? 'w' + '9'.repeat(16), { muted: params.muted }), changed: true }; },
    async groups(params) { return { windowId: params.window, groups: [groupRow('g' + '1'.repeat(16), params.window)], total: 1, truncated: false }; },
    async createGroup(params) { browser.groupCalls.push(['create', params]); return { group: groupRow('g' + '2'.repeat(16), params.window, { tabs: [...params.tabs], tabCount: params.tabs.length }), sourceGroups: [] }; },
    async updateGroup(params) { browser.groupCalls.push(['update', params]); return { group: groupRow(params.group, windows[0]?.id ?? 'w' + '9'.repeat(16)), removed: false, changed: ['label'], sourceGroups: [] }; },
    async ungroupGroup(params) { browser.groupCalls.push(['ungroup', params]); return { mode: 'ungroup', group: params.group, tabs: ['t' + '0'.repeat(16)], tabCount: 1, tabsTruncated: false }; },
    async readPage(params, snapshot) { browser.pageReads = (browser.pageReads || 0) + 1; return pageRow(params.tab, snapshot); },
    async scrollPage(params) { return { tab: params.tab, document: 'd2', target: 'viewport', mode: 'by', before: { x: 0, y: 0 }, after: { x: 0, y: 0 }, changed: false }; },
    async waitPage(params) { return { tab: params.tab, document: 'd2', matched: true, state: 'complete', elapsedMs: 0 }; },
    async findPage(params) { return { tab: params.tab, document: 'd2', mode: 'start', status: 'not_found', matchDocument: null, highlight: false,
      count: { status: 'complete', total: 0, current: 0, limit: 1000 } }; },
    async pageAction(params, action) { return { tab: params.tab, snapshot: params.snapshot, ref: params.ref, action, frame: 0, document: 'd2',
      status: action === 'click' ? 'dispatched' : 'matched', changed: action === 'click' ? null : true,
      events: { input: action === 'click' ? 0 : 1, change: action === 'select' ? 1 : 0, click: action === 'click' ? 1 : 0 }, after: 'same' }; },
    async identity() { return { profileName: name, version: '149.0a1' }; },
    windows(signal) {
      browser.calls++;
      if (!hold) return new Promise(resolve => setTimeout(() => resolve(windows.map(row => ({ ...row }))), browser.delay || 0));
      return new Promise((_, reject) => signal.addEventListener('abort', () => { browser.aborted++; reject(new Error('aborted')); }, { once: true }));
    } };
  return browser;
}
const windowRow = (id, extra = {}) => ({ id, private: false, tabCount: 1, focused: false, lastFocused: false, state: 'normal',
  bounds: { x: 40, y: 30, width: 1200, height: 800 }, fullScreen: false, pageFullscreen: false, ...extra });
const tabRow = (id, windowId, extra = {}) => ({ id, windowId, index: 0, selected: false, pinned: false, hidden: false, private: false, owner: 'user', page: 'web',
  url: 'https://example.test/', urlTruncated: false, title: 'Example', loading: false, pending: false, document: 'd2', dialog: false, muted: false,
  navigation: { id: 'n' + '1'.repeat(16), cause: 'navigate', state: 'loaded', kind: 'load', document: 'd2', errorPage: false, reason: null },
  history: { canGoBack: true, canGoForward: false }, ...extra });
const closedRow = (id, windowId, extra = {}) => ({ id, windowId, index: 0, pinned: false, private: false, group: false, page: 'web',
  url: 'https://example.test/closed', urlTruncated: false, title: 'Closed', closedAt: '2026-11-29T00:00:00.000Z', ...extra });
const groupRow = (id, windowId, extra = {}) => ({ id, windowId, index: 0, label: 'Group', labelTruncated: false, color: 'blue', collapsed: false, active: false, owner: 'user',
  tabs: ['t' + '0'.repeat(16)], tabCount: 1, tabsTruncated: false, ...extra });
const pageRow = (tab, snapshot) => ({ tab, document: 'd2', url: 'https://example.test/', urlTruncated: false, title: 'Example', loading: false, text: 'Example text\n',
  textTruncated: false, truncated: false, cut: [], frames: [], skippedFrames: { limit: 0, notWeb: 0, changed: 0, failed: 0 }, scope: 'Rendered DOM',
  ...(snapshot ? { snapshot: 's' + '1'.repeat(16), elements: [{ ref: 'e' + '1'.repeat(16), frame: 0, role: 'button', name: 'Apply' }] } : {}) });
// The parameters a contract check sends to each wire method that needs some.
const SAMPLE_PARAMS = { 'page.scroll': { tab: 't' + '0'.repeat(16), y: 0 }, 'page.wait': { tab: 't' + '0'.repeat(16), ready: 'interactive' },
  'windows.focus': { window: 'w' + 'b'.repeat(16) }, 'windows.close': { window: 'w' + 'b'.repeat(16) },
  'tabs.open': { url: 'https://example.test/' }, 'tabs.select': { tab: 't' + '0'.repeat(16) }, 'tabs.navigate': { tab: 't' + '0'.repeat(16), url: 'about:blank' },
  'tabs.close': { tab: 't' + '0'.repeat(16) }, 'tabs.move': { tab: 't' + '0'.repeat(16), index: 0 }, 'tabs.duplicate': { tab: 't' + '0'.repeat(16) },
  'tabs.pin': { tab: 't' + '0'.repeat(16), pinned: true }, 'tabs.mute': { tab: 't' + '0'.repeat(16), muted: true },
  'tabs.back': { tab: 't' + '0'.repeat(16) }, 'tabs.forward': { tab: 't' + '0'.repeat(16) }, 'tabs.reload': { tab: 't' + '0'.repeat(16), bypassCache: true },
  'tabs.closed': { window: 'w' + 'b'.repeat(16) }, 'tabs.reopen': { window: 'w' + 'b'.repeat(16) },
  'windows.resize': { window: 'w' + 'b'.repeat(16), width: 900 }, 'windows.fullscreen': { window: 'w' + 'b'.repeat(16), fullscreen: true },
  'groups.list': { window: 'w' + 'b'.repeat(16) }, 'groups.create': { window: 'w' + 'b'.repeat(16), tabs: ['t' + '0'.repeat(16)] },
  'groups.update': { group: 'g' + '1'.repeat(16), label: 'Work' }, 'groups.remove': { group: 'g' + '1'.repeat(16), mode: 'ungroup' },
  'page.text': { tab: 't' + '0'.repeat(16) }, 'page.snapshot': { tab: 't' + '0'.repeat(16) }, 'page.find': { tab: 't' + '0'.repeat(16), text: 'find' } };
for (const action of ['click', 'fill', 'select']) SAMPLE_PARAMS['page.' + action] = { tab: 't' + '0'.repeat(16), snapshot: 's' + '1'.repeat(16), ref: 'e' + '1'.repeat(16),
  ...(action === 'fill' ? { text: '' } : action === 'select' ? { value: 'a' } : {}) };

async function broker(t, directory, { profile = PROFILE_A, browser = fakeBrowser([]), limits, health, aiRead, aiWrite, aiTask } = {}) {
  const value = await startControlBroker({ directory, profile: { id: profile, idSource: 'profile' }, app: { version: '149.0a1', build: null }, browser, limits, health, aiRead, aiWrite, aiTask });
  t.after(() => value.close());
  return value;
}

// A start that must be refused; one that wrongly succeeds is closed, not leaked.
async function refusedStart(directory, code) {
  let started;
  try { started = await startControlBroker({ directory, profile: { id: PROFILE_A, idSource: 'profile' }, browser: fakeBrowser([]) }); }
  catch (error) { assert.equal(error.code, code); return; }
  await started.close();
  assert.fail('the broker started in a directory it must refuse');
}

// The real CLI, which never reaches LaunchServices here (tests/launch-boundary.mjs).
function cli(args, { directory, env = {}, signal: send } = {}) {
  return new Promise(resolve => {
    const child = execFile(process.execPath, [`--import=${pathToFileURL(join(root, 'tests/launch-boundary.mjs')).href}`, join(root, 'cli/beside.mjs'), ...args],
      { env: { PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8', ...(directory ? { BESIDE_CONTROL_DIR: directory } : {}), ...env }, encoding: 'utf8', timeout: 20000 },
      (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr, json: (() => { try { return JSON.parse(stdout); } catch { return null; } })() }));
    send?.(child);
  });
}

// A hand-driven client for frames the real client never sends. With
// allowHalfOpen it keeps its writing side open after the app ends its side.
function raw(path, { allowHalfOpen = false } = {}) {
  const socket = createConnection({ path, allowHalfOpen }), frames = [];
  let buffer = '', waiting = null;
  socket.setEncoding('utf8');
  const closed = new Promise(resolve => socket.on('close', resolve));
  socket.on('error', () => {});
  socket.on('data', chunk => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) { frames.push(JSON.parse(buffer.slice(0, end))); buffer = buffer.slice(end + 1); }
    waiting?.();
  });
  const next = async () => { while (!frames.length) { await Promise.race([new Promise(resolve => { waiting = resolve; }), closed]); if (socket.destroyed && !frames.length) return null; } return frames.shift(); };
  return { socket, next, closed, send: value => socket.write(typeof value === 'string' ? value : encode(value)) };
}

const record = (directory, instanceId) => JSON.parse(readFileSync(recordPath(directory, instanceId), 'utf8'));
const gone = path => { try { lstatSync(path); return false; } catch (error) { return error.code === 'ENOENT'; } };
const until = async (check, ms = 3000) => { const end = Date.now() + ms; while (!(await check())) { if (Date.now() > end) throw new Error('timed out'); await new Promise(resolve => setTimeout(resolve, 20)); } };
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
// The outcome of a call within a bound: { value }, { code } or 'PENDING'.
const settled = (promise, ms = 2000) => Promise.race([promise.then(value => ({ value }), error => ({ code: error.code })), pause(ms).then(() => 'PENDING')]);
// Replaces one node:fs or node:net function for the code under test (its named
// imports follow through syncBuiltinESMExports); returns the undo.
function inject(module, name, replacement) {
  const original = module[name];
  module[name] = replacement(original);
  syncBuiltinESMExports();
  return () => { module[name] = original; syncBuiltinESMExports(); };
}
// Every server created while tracking, to check that none is left listening.
// listening() reports, then closes any leaked listener so a failing check ends
// the run instead of keeping the test process alive.
function trackServers() {
  const servers = [];
  const restore = inject(netModule, 'createServer', original => (...args) => { const server = original(...args); servers.push(server); return server; });
  const listening = () => { const states = servers.map(server => server.listening); for (const server of servers) if (server.listening) server.close(); return states; };
  return { servers, restore, listening };
}
const failure = code => Object.assign(new Error('synthetic ' + code), { code });

test('two synthetic profiles: status, instances, profiles and windows through the CLI over the socket, with one JSON object on stdout', { timeout: 30000 }, async t => {
  const directory = controlDir();
  const one = await broker(t, directory, { profile: PROFILE_A, browser: fakeBrowser([windowRow('w' + '1'.repeat(16), { focused: true, lastFocused: true, tabCount: 3 })], { name: '첫 프로필' }) });
  const two = await broker(t, directory, { profile: PROFILE_B, browser: fakeBrowser([windowRow('w' + '2'.repeat(16), { private: true }), windowRow('w' + '3'.repeat(16), { state: 'minimized' })]) });
  assert.notEqual(one.instanceId, two.instanceId);
  assert.equal((lstatSync(directory).mode & 0o777), 0o700);
  for (const path of [one.socket, recordPath(directory, one.instanceId)]) assert.equal(lstatSync(path).mode & 0o777, 0o600);

  const status = await cli(['status', '--json'], { directory });
  assert.equal(status.code, 0); assert.equal(status.stderr, '');
  assert.equal(status.stdout.trim().split('\n').length, 1);
  assert.equal(status.json.result.running, true);
  assert.deepEqual(status.json.result.instances.map(row => [row.instanceId, row.profileId]).sort(), [[one.instanceId, PROFILE_A], [two.instanceId, PROFILE_B]].sort());
  assert.equal(status.json.result.instances.find(row => row.profileId === PROFILE_A).profileName, '첫 프로필');

  const profiles = await cli(['profiles', 'list', '--json'], { directory });
  assert.equal(profiles.code, 0);
  assert.equal(profiles.json.result.scope, 'running-instances'); assert.equal(profiles.json.result.complete, false);
  assert.deepEqual(profiles.json.result.profiles.map(row => row.id).sort(), [PROFILE_A, PROFILE_B]);

  // Two candidates and no target: refused, never the first one found.
  const ambiguous = await cli(['windows', 'list', '--json'], { directory });
  assert.equal(ambiguous.code, 2); assert.equal(ambiguous.json.error.code, 'target_ambiguous');
  assert.equal(ambiguous.json.error.details.instances.length, 2);

  const byProfile = await cli(['windows', 'list', '--profile', PROFILE_B.slice(0, 8), '--json'], { directory });
  assert.equal(byProfile.code, 0);
  assert.equal(byProfile.json.result.instanceId, two.instanceId);
  assert.deepEqual(byProfile.json.result.windows.map(row => [row.id, row.private, row.state]), [['w' + '2'.repeat(16), true, 'normal'], ['w' + '3'.repeat(16), false, 'minimized']]);
  assert.equal(validate(cliOutput('windows.list').stdout, byProfile.json), null);

  const text = await cli(['windows', 'list', '--instance', one.instanceId], { directory });
  assert.equal(text.code, 0); assert.equal(text.json, null);
  assert.match(text.stdout, /w1{16} {2}일반 {2}탭 3 {2}보통 {2}1200×800 \(40, 30\) {2}\[포커스\]/);
  const instances = await cli(['instances', 'list'], { directory });
  assert.equal(instances.code, 0);
  assert.equal(instances.stdout.trim().split('\n').length, 2);
  assert.ok(!instances.stdout.includes('{'));
});

test('no running app: status answers "not running" and creates nothing; commands that need an instance exit 3', { timeout: 20000 }, async () => {
  const directory = controlDir();
  const status = await cli(['status', '--json'], { directory });
  assert.equal(status.code, 0);
  assert.deepEqual([status.json.result.running, status.json.result.instances], [false, []]);
  assert.ok(gone(directory), 'the CLI must not create the control directory');
  const text = await cli(['status'], { directory });
  assert.equal(text.stdout.trim(), '실행 중인 Beside가 없어요.');
  for (const [args, code] of [[['windows', 'list'], 'app_not_running'], [['windows', 'list', '--instance', 'abcdef'], 'instance_not_found'],
    [['windows', 'list', '--profile', 'abcdef'], 'profile_not_found']]) {
    const result = await cli([...args, '--json'], { directory });
    assert.equal(result.code, 3); assert.equal(result.json.error.code, code);
    assert.match(result.stderr, new RegExp(`\\(${code}\\)`));
  }
});

test('a crashed instance leaves a record that is reported, never trusted, and removed by the next start', { timeout: 20000 }, async t => {
  const directory = controlDir();
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { startControlBroker } from ${JSON.stringify(join(root, 'src/control/broker.mjs'))};
    const b = await startControlBroker({ directory: ${JSON.stringify(directory)}, profile: { id: '${PROFILE_A}', idSource: 'profile' },
      browser: { state: () => 'ready', identity: async () => ({}), windows: async () => [] } });
    console.log(b.instanceId);`], { stdio: ['ignore', 'pipe', 'inherit'] });
  const crashed = await new Promise(resolve => child.stdout.once('data', data => resolve(String(data).trim())));
  child.kill('SIGKILL'); await new Promise(resolve => child.once('exit', resolve));
  assert.ok(lstatSync(socketPath(directory, crashed)).isSocket(), 'SIGKILL leaves the socket file');

  const status = await cli(['status', '--json'], { directory });
  assert.equal(status.code, 0); assert.equal(status.json.result.running, false);
  assert.deepEqual(status.json.result.unavailable.map(row => [row.instanceId, row.code]), [[crashed, 'control_unavailable']]);
  const windows = await cli(['windows', 'list', '--json'], { directory });
  assert.equal(windows.code, 3); assert.equal(windows.json.error.code, 'control_unavailable');

  const next = await broker(t, directory, { profile: PROFILE_A });
  assert.ok(gone(socketPath(directory, crashed)) && gone(recordPath(directory, crashed)));
  const after = await cli(['status', '--json'], { directory });
  assert.deepEqual(after.json.result.instances.map(row => row.instanceId), [next.instanceId]);
  assert.deepEqual(after.json.result.unavailable, []);
});

test('authentication: a wrong proof, the panel token, a request before auth, silence and a stale credential are refused', { timeout: 20000 }, async t => {
  const directory = controlDir();
  const value = await broker(t, directory, { limits: { handshake: 300 } });
  const hello = async client => { const frame = await client.next(); assert.equal(frame.type, 'hello'); assert.equal(frame.protocol, PROTOCOL); assert.equal(frame.instanceId, value.instanceId); return frame; };

  const wrong = raw(value.socket); const frame = await hello(wrong);
  wrong.send({ type: 'auth', protocolVersion: 1, clientNonce: 'c'.repeat(64), proof: proof('d'.repeat(64), 'client', value.instanceId, frame.nonce, 'c'.repeat(64)) });
  assert.equal((await wrong.next()).error.code, 'unauthenticated'); await wrong.closed;

  // The panel's bearer token is a different secret for a different endpoint.
  const panel = raw(value.socket); await hello(panel);
  panel.send({ type: 'auth', protocolVersion: 1, token: 'e'.repeat(64), clientNonce: 'c'.repeat(64), proof: 'e'.repeat(64) });
  assert.equal((await panel.next()).error.code, 'unauthenticated'); await panel.closed;

  const early = raw(value.socket); await hello(early);
  early.send({ type: 'request', requestId: 'r1', method: 'windows.list' });
  assert.equal((await early.next()).error.code, 'unauthenticated'); await early.closed;

  const silent = raw(value.socket); await hello(silent);
  assert.equal((await silent.next()).error.code, 'unauthenticated'); await silent.closed;

  // The record now holds a credential the running instance never issued.
  const current = record(directory, value.instanceId);
  writeRecord(directory, { ...current, credential: 'f'.repeat(64) });
  const status = await cli(['status', '--json'], { directory });
  assert.equal(status.code, 0); assert.equal(status.json.result.running, false);
  assert.deepEqual(status.json.result.unavailable.map(row => row.code), ['unauthenticated']);
  const windows = await cli(['windows', 'list', '--json'], { directory });
  assert.equal(windows.code, 4); assert.equal(windows.json.error.code, 'unauthenticated');
  writeRecord(directory, current);
  assert.equal((await cli(['windows', 'list', '--json'], { directory })).code, 0);
});

test('a listener that cannot prove it owns the record is not trusted, and a different protocol version is refused both ways', { timeout: 20000 }, async t => {
  const directory = controlDir();
  const real = await broker(t, directory);
  // Version: a client speaking protocol 2 to this app.
  const client = raw(real.socket); const hello = await client.next();
  assert.deepEqual(hello.supportedVersions, [1]);
  client.send({ type: 'auth', protocolVersion: 2, clientNonce: 'a'.repeat(64), proof: 'b'.repeat(64) });
  const refused = await client.next();
  assert.equal(refused.error.code, 'protocol_mismatch'); assert.deepEqual(refused.error.details.supportedVersions, [1]);
  await real.close();

  // An impostor at a record's socket: it knows the instance id but not the credential.
  const fake = '9'.repeat(24), path = socketPath(directory, fake);
  const servers = [];
  const listen = handler => new Promise(resolve => { const server = createServer(handler); servers.push(server); server.listen(path, resolve); });
  t.after(() => { for (const server of servers) server.close(); });
  writeRecord(directory, { schema: 1, protocol: PROTOCOL, supportedVersions: [1], instanceId: fake, profileId: PROFILE_A, pid: process.pid,
    socket: path, credential: '7'.repeat(64), startedAt: new Date().toISOString() });
  await listen(socket => {
    socket.write(encode({ type: 'hello', protocol: PROTOCOL, protocolVersion: 1, supportedVersions: [1], instanceId: fake, nonce: '1'.repeat(64) }));
    socket.on('data', () => socket.write(encode({ type: 'welcome', instanceId: fake, proof: '2'.repeat(64) })));
  });
  chmodSync(path, 0o600);
  const untrusted = await cli(['windows', 'list', '--json'], { directory });
  assert.equal(untrusted.code, 7); assert.equal(untrusted.json.error.code, 'control_untrusted');

  // A newer app that no longer speaks protocol 1.
  servers.pop().close(); await until(() => gone(path));
  await listen(socket => socket.write(encode({ type: 'hello', protocol: PROTOCOL, protocolVersion: 2, supportedVersions: [2], instanceId: fake, nonce: '1'.repeat(64) })));
  chmodSync(path, 0o600);
  const newer = await cli(['windows', 'list', '--json'], { directory });
  assert.equal(newer.code, 5); assert.equal(newer.json.error.code, 'protocol_mismatch');
  assert.deepEqual(newer.json.error.details, { appVersions: [2], cliVersion: 1 });
});

test('concurrent requests, and requestId reuse: same content is answered once, different content is a conflict', { timeout: 20000 }, async t => {
  const directory = controlDir();
  const browser = fakeBrowser([windowRow('w' + 'a'.repeat(16))]);
  browser.delay = 100;
  const value = await broker(t, directory, { browser });
  const [first] = readRecords(directory).records;
  const a = await connect(first), b = await connect(first);
  t.after(() => { a.close(); b.close(); });

  const parallel = await Promise.all(Array.from({ length: 20 }, (_, index) => (index % 2 ? a : b).request('windows.list', { requestId: 'parallel-' + index })));
  assert.equal(parallel.length, 20); assert.equal(browser.calls, 20);
  assert.ok(parallel.every(item => item.result.windows[0].id === 'w' + 'a'.repeat(16) && !item.replayed));

  // Two connections retrying the same request while it runs: one browser read.
  browser.calls = 0;
  const [left, right] = await Promise.all([a.request('windows.list', { requestId: 'retry-1' }), b.request('windows.list', { requestId: 'retry-1' })]);
  assert.equal(browser.calls, 1); assert.deepEqual(left.result, right.result);
  const again = await b.request('windows.list', { requestId: 'retry-1' });
  assert.equal(again.replayed, true); assert.equal(browser.calls, 1);

  await a.request('app.schema', { requestId: 'same-id', params: { command: 'status' } });
  await assert.rejects(a.request('app.schema', { requestId: 'same-id', params: { command: 'windows.list' } }), { code: 'request_id_conflict' });
  await assert.rejects(a.request('app.status', { requestId: 'same-id' }), { code: 'request_id_conflict' });
  // A target naming another instance (for example one from before a restart).
  await assert.rejects(a.request('windows.list', { target: { instance: 'f'.repeat(24) } }), { code: 'instance_changed' });

  // The CLI's --request-id goes to the app unchanged.
  const once = await cli(['windows', 'list', '--request-id', 'cli-1', '--json'], { directory });
  const twice = await cli(['windows', 'list', '--request-id', 'cli-1', '--json'], { directory });
  assert.deepEqual(once.json, twice.json); assert.equal(browser.calls, 2);
  assert.equal(value.instanceId, once.json.result.instanceId);
});

// The request and the client's cancel in one socket chunk: the broker has run
// the handler before it reads the cancel, so the effect may already exist.
async function sentThenCancelled(connection, method, options = {}) {
  const controller = new AbortController();
  connection.socket.cork();
  const pending = connection.request(method, options, { signal: controller.signal });
  controller.abort(new ControlError('interrupted'));
  connection.socket.uncork();
  await assert.rejects(pending, { code: 'interrupted' });
}

test('a command with an effect runs once per requestId: a cancel in the same chunk ends only the wait (outcome_unknown), the same requestId later answers the first outcome; reads can be cancelled; unsent refusals are not remembered', { timeout: 30000 }, async t => {
  const directory = controlDir();
  const browser = fakeBrowser([windowRow('w' + 'a'.repeat(16))]);
  let current = 'ready', cancels = 0, opened = 0;
  browser.state = () => current;
  browser.cancelQuit = async () => { cancels++; return true; };
  browser.openWindow = async () => { opened++; return { window: windowRow('w' + '9'.repeat(16)) }; };
  await broker(t, directory, { browser });
  const [record] = readRecords(directory).records;
  const connection = await connect(record);
  t.after(() => connection.close());
  let raw = '';
  connection.socket.on('data', chunk => { raw += chunk; });
  const frames = requestId => raw.split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(frame => frame.requestId === requestId);

  // app.quit: one operation, one quit asked of the browser; the cancel frame's answer is not `cancelled`.
  await sentThenCancelled(connection, 'app.quit', { requestId: 'quit-1' });
  await pause(50);
  assert.equal(browser.quits.length, 1);
  const [answer] = frames('quit-1');
  assert.deepEqual([answer.ok, answer.error.code, answer.error.details.wait], [false, 'outcome_unknown', 'cancelled']);
  const quit = await connection.request('app.quit', { requestId: 'quit-1' });
  assert.deepEqual([quit.replayed, quit.result.operation.id, browser.quits.length], [true, browser.quits[0], 1]);
  // A different request under that id is still a conflict.
  await assert.rejects(connection.request('windows.open', { requestId: 'quit-1', params: {} }), { code: 'request_id_conflict' });

  // operations.cancel: cancelled once; its answer is the first one again.
  await sentThenCancelled(connection, 'operations.cancel', { requestId: 'cancel-1', params: { id: quit.result.operation.id } });
  await pause(50);
  const again = await connection.request('operations.cancel', { requestId: 'cancel-1', params: { id: quit.result.operation.id } });
  assert.deepEqual([again.replayed, again.result.operation.state, cancels], [true, 'cancelled', 1]);
  // A cancelled operation answers a new cancel with itself, without asking the browser.
  assert.equal((await connection.request('operations.cancel', { params: { id: quit.result.operation.id } })).result.operation.state, 'cancelled');
  assert.equal(cancels, 1);

  // windows.open: the window opened once.
  await sentThenCancelled(connection, 'windows.open', { requestId: 'open-1', params: {} });
  await pause(50);
  assert.equal((await connection.request('windows.open', { requestId: 'open-1', params: {} })).replayed, true);
  assert.equal(opened, 1);

  // A read is really cancelled and runs again under the same id.
  browser.calls = 0;
  await sentThenCancelled(connection, 'windows.list', { requestId: 'read-1' });
  await pause(50);
  assert.equal(frames('read-1')[0].error.code, 'cancelled');
  const read = await connection.request('windows.list', { requestId: 'read-1' });
  assert.equal(read.replayed, false);

  // Nothing could be sent (the browser not ready yet): not remembered, so the same id runs once it can.
  current = 'starting';
  await assert.rejects(connection.request('windows.open', { requestId: 'open-2', params: {} }), { code: 'service_starting' });
  await assert.rejects(connection.request('app.quit', { requestId: 'quit-2' }), { code: 'service_starting' });
  current = 'ready';
  assert.equal((await connection.request('windows.open', { requestId: 'open-2', params: {} })).replayed, false);
  assert.equal((await connection.request('windows.open', { requestId: 'open-2', params: {} })).replayed, true);
  assert.equal(opened, 2);
});

test('every available command answers within its declared contract; every planned command is refused by the app and by the CLI', { timeout: 60000 }, async t => {
  const directory = controlDir();
  const extra = await integrationFixture(t);
  const writes = await createWriteFixture(t), conversation = writes.app.write.create(WRITE_MODEL);
  await broker(t, directory, { browser: { ...fakeBrowser([windowRow('w' + 'b'.repeat(16))]), ...additionalBrowser, settings: extra.pipe.settings },
    aiRead: extra.aiRead, aiWrite: (method, ...args) => aiSamples[method] ?? writes.aiWrite(method, ...args),
    aiTask: method => aiSamples[method] });
  const added = { 'session.show': { id: extra.rows.cold.id }, 'session.search': { query: '질문' },
    'session.new': { provider: WRITE_MODEL.provider, model: WRITE_MODEL.id },
    'session.prompt': { id: conversation.id, text: '합성 계약 검사' }, 'session.stop': { id: conversation.id },
    'settings.describe': { key: 'general.autoScroll' }, 'settings.get': { key: 'general.autoScroll' },
    'settings.set': { key: 'general.autoScroll', value: false }, 'settings.reset': { key: 'general.autoScroll' } };
  const [first] = readRecords(directory).records;
  const connection = await connect(first);
  t.after(() => connection.close());
  const answered = new Set();
  let operation = null;
  // app.quit supplies the operation id. Restart only after operations.cancel has released it.
  const calls = COMMANDS.filter(entry => entry.method && !entry.stream);
  for (const item of calls.sort((a, b) => Number(a.method === 'app.restart') - Number(b.method === 'app.restart'))) {
    const params = added[item.method] ?? additionalParams[item.method] ?? (item.args.includes('id') ? { id: operation } : SAMPLE_PARAMS[item.method]);
    assert.equal(validate(item.params, params ?? {}), null, item.method);
    const { result } = await connection.request(item.method, params ? { params } : {}).catch(error => {
      throw new Error(item.method + ': ' + error.code + ' ' + JSON.stringify(error.details), { cause: error });
    });
    assert.equal(validate(item.wireResult, result), null, item.method);
    if (item.method === 'app.quit') operation = result.operation.id;
    answered.add(item.name);
  }
  assert.ok(operation);
  // A streaming command answers its subscription request the same way, then streams.
  for (const item of COMMANDS.filter(entry => entry.method && entry.stream)) {
    assert.equal(validate(item.wireResult, await connection.subscribe(item.method, {}, { onEvent() {}, onEnd() {} })), null, item.method);
    answered.add(item.name);
  }
  const planned = COMMANDS.filter(item => item.status !== 'available');
  assert.equal(planned.length, 19);
  for (const item of planned) await assert.rejects(connection.request(item.name), { code: 'not_implemented' }, item.name);
  await assert.rejects(connection.request('tabs.everything'), { code: 'unknown_command' });
  await assert.rejects(connection.request('windows.list', { params: { extra: true } }), { code: 'invalid_params' });

  // What capabilities calls available is exactly what answered above, plus the CLI-only commands.
  const capabilities = await cli(['capabilities', '--json'], { directory });
  assert.equal(capabilities.json.result.source, 'app');
  const available = capabilities.json.result.commands.filter(item => item.status === 'available');
  assert.deepEqual(available.filter(item => item.scope !== 'local' && item.method).map(item => item.name).sort(), [...answered].sort());
  assert.deepEqual(available.filter(item => item.scope === 'local').map(item => item.name).sort(), ['app.start', 'doctor', 'help', 'version']);
  // operations wait is the CLI's own wait on the operations stream: no wire method.
  assert.deepEqual(available.filter(item => item.scope !== 'local' && !item.method).map(item => item.name), ['operations.wait']);
  assert.deepEqual(capabilities.json.result.domains.map(domain => domain.id), Array.from({ length: 19 }, (_, index) => 'D' + String(index + 1).padStart(2, '0')));

  for (let index = 0; index < planned.length; index += 16) {
    await Promise.all(planned.slice(index, index + 16).map(async item => {
      const result = await cli([...item.cli, '--json'], { directory });
      assert.equal(result.code, 5, item.name); assert.equal(result.json.ok, false); assert.equal(result.json.error.code, 'not_implemented');
    }));
  }
  // --stream belongs to events subscribe only: elsewhere one error line, exit 2.
  const streamed = await cli(['status', '--stream'], { directory });
  assert.equal(streamed.code, 2); assert.equal(streamed.stdout.split('\n').length, 2);
  assert.equal(validate(schema('events.subscribe').cli.error, JSON.parse(streamed.stdout)), null);
  assert.equal(JSON.parse(streamed.stdout).error.code, 'usage_error');
});

test('--timeout ends the wait (124) and Ctrl-C interrupts it (130); the app stops the abandoned browser read either way', { timeout: 20000 }, async t => {
  const directory = controlDir();
  const browser = fakeBrowser([], { hold: true });
  await broker(t, directory, { browser });
  const started = Date.now();
  const late = await cli(['windows', 'list', '--timeout', '300ms', '--json'], { directory });
  assert.equal(late.code, 124); assert.equal(late.json.error.code, 'wait_timeout'); assert.equal(late.json.error.retryable, true);
  assert.ok(Date.now() - started < 5000);
  await until(() => browser.aborted === 1);

  const interrupted = await cli(['windows', 'list', '--timeout', '30s', '--json'], { directory, signal: child => {
    const poll = setInterval(() => { if (browser.calls === 2) { clearInterval(poll); child.kill('SIGINT'); } }, 20);
    poll.unref(); child.once('exit', () => clearInterval(poll));
  } });
  assert.equal(interrupted.code, 130); assert.equal(interrupted.json.error.code, 'interrupted');
  await until(() => browser.aborted === 2);
});

test('close answers waiting requests, removes the socket and record, and leaves no listener', { timeout: 20000 }, async t => {
  const directory = controlDir();
  const value = await startControlBroker({ directory, profile: profileIdentity({ BESIDE_PROFILE_ID: PROFILE_A }), browser: fakeBrowser([], { hold: true }) });
  t.after(() => value.close()); // close() is idempotent; this only matters when an assertion fails early
  const [first] = readRecords(directory).records;
  const connection = await connect(first);
  const waiting = connection.request('windows.list').then(() => 'answered', error => error.code);
  value.stop();
  // While stopping, status still answers and other work is refused.
  assert.equal((await connection.request('app.status')).result.instance.state, 'stopping');
  await assert.rejects(connection.request('app.capabilities'), { code: 'app_stopping' });
  await value.close();
  assert.ok(['app_stopping', 'control_unavailable'].includes(await waiting));
  assert.ok(gone(value.socket) && gone(recordPath(directory, value.instanceId)));
  const refused = await new Promise(resolve => { const socket = createConnection(value.socket); socket.once('error', error => resolve(error.code)); socket.once('connect', () => { socket.destroy(); resolve('connected'); }); });
  assert.equal(refused, 'ENOENT');
  assert.deepEqual(readRecords(directory), { records: [], ignored: [] });
  t.after(() => connection.close());
});

test('the control directory and records must be private to this user; a link or loose permissions are refused, not repaired', { timeout: 20000 }, async t => {
  const loose = join(fixture(), 'c'); mkdirSync(loose, { mode: 0o755 }); chmodSync(loose, 0o755);
  await refusedStart(loose, 'control_untrusted');
  const status = await cli(['status', '--json'], { directory: loose });
  assert.equal(status.code, 7); assert.equal(status.json.error.code, 'control_untrusted');
  assert.equal(lstatSync(loose).mode & 0o777, 0o755, 'permissions are not changed');

  const target = controlDir(); mkdirSync(target, { mode: 0o700 });
  const link = join(fixture(), 'c'); symlinkSync(target, link);
  await refusedStart(link, 'control_untrusted');

  const directory = controlDir();
  const value = await broker(t, directory);
  chmodSync(recordPath(directory, value.instanceId), 0o644);
  const readable = await cli(['status', '--json'], { directory });
  assert.equal(readable.json.result.running, false); assert.equal(readable.json.result.ignoredRecords, 1);
  chmodSync(recordPath(directory, value.instanceId), 0o600);

  const long = join(fixture(), 'x'.repeat(80));
  await refusedStart(long, 'unsupported');
  assert.equal(controlDirectory({ env: {}, uid: 501 }), join(realpathSync('/tmp'), 'beside-501'));
  assert.throws(() => controlDirectory({ env: { BESIDE_CONTROL_DIR: 'relative/dir' } }), { code: 'control_untrusted' });
});

test('a socket or record removed while the app runs is put back', { timeout: 20000 }, async t => {
  const directory = controlDir();
  const value = await broker(t, directory, { limits: { heal: 50 } });
  const aside = join(directory, '..', 'moved');
  mkdirSync(aside);
  renameSync(recordPath(directory, value.instanceId), join(aside, 'record'));
  await until(() => !gone(recordPath(directory, value.instanceId)));
  renameSync(value.socket, join(aside, 'socket'));
  await until(() => !gone(value.socket));
  const status = await cli(['status', '--json'], { directory });
  assert.deepEqual(status.json.result.instances.map(row => row.instanceId), [value.instanceId]);
});

test('oversized and malformed frames end the connection without affecting others', { timeout: 20000 }, async t => {
  const directory = controlDir();
  const value = await broker(t, directory);
  const big = raw(value.socket); await big.next();
  big.send('x'.repeat(70 * 1024));
  assert.equal((await big.next())?.error.code, 'usage_error'); await big.closed;
  const broken = raw(value.socket); await broken.next();
  broken.send('{not json}\n');
  assert.equal((await broken.next())?.error.code, 'usage_error'); await broken.closed;
  assert.equal((await cli(['status', '--json'], { directory })).json.result.instances.length, 1);
});

test('usage: unknown commands and options exit 2, extra input is rejected, help and version need no app', { timeout: 20000 }, async () => {
  const directory = controlDir();
  for (const args of [['bogus'], ['--nope', 'status'], ['status', 'extra'], ['--timeout', '0', 'status'], ['--timeout', 'soon', 'status'], ['--instance', 'xyz', 'windows', 'list'], ['--request-id', 'has space', 'status']]) {
    const result = await cli([...args, '--json'], { directory });
    assert.equal(result.code, 2, args.join(' '));
    assert.equal(result.stdout.trim().split('\n').length, 1); assert.equal(result.json.ok, false);
  }
  const help = await cli(['--help'], { directory });
  assert.equal(help.code, 0); assert.match(help.stdout, /사용법: beside/); assert.match(help.stdout, /windows list/);
  const planned = await cli(['help', 'page', 'key'], { directory });
  assert.match(planned.stdout, /아직 구현되지 않음/);
  const find = await cli(['help', 'page', 'find'], { directory });
  assert.equal(find.stdout.split('\n')[0], 'beside page find <tab> (--text <검색어> | --mode clear)');
  assert.match(find.stdout, /--text 필수/); assert.match(find.stdout, /clipboard/); assert.match(find.stdout, /편집 필드 포커스/);
  for (const option of ['text', 'value']) {
    const bad = await cli(['page', 'find', 't' + '0'.repeat(16), '--' + option, '-private-sentinel', '--json'], { directory });
    assert.equal(bad.code, 2); assert.equal(bad.json.error.code, 'usage_error');
    assert.match(bad.json.error.message, /--text=-5/); assert.match(bad.json.error.message, /--value=-5/);
    assert.doesNotMatch(bad.stdout + bad.stderr, /private-sentinel/);
  }
  const scroll = await cli(['help', 'page', 'scroll'], { directory });
  assert.match(scroll.stdout.split('\n')[0], /\(--x <CSS px> \| --y <CSS px>\)/);
  for (const [args, reason] of [
    [[], /최소 한 축/], [['--y', '-5'], /등호/], [['--y=5', '--private-sentinel'], /알 수 없는/],
    [['--y=5', '--mode=private-sentinel'], /--mode는 by 또는 to/], [['--y=private-sentinel'], /10진수 CSS px/],
    [['--y=10000001'], /±10000000/], [['--y=1', '--document=d1', '--ref=private-sentinel'], /함께 쓰지/],
    [['--y=1', '--snapshot=private-sentinel'], /함께 지정/], [['--y=1', '--document=private-sentinel'], /ID 형식/],
    [['--y=1', '--mode'], /필요한 값/],
  ]) {
    const bad = await cli(['page', 'scroll', 't'+'0'.repeat(16), ...args, '--json'], { directory });
    assert.equal(bad.code, 2); assert.match(bad.json.error.message, reason);
    assert.doesNotMatch(bad.stdout + bad.stderr, /private-sentinel/);
    if (!args.includes('-5')) assert.doesNotMatch(bad.json.error.message, /등호/);
  }
  const resize = await cli(['help', 'windows', 'resize'], { directory });
  assert.match(resize.stdout, /--x --y --width --height --state/); assert.doesNotMatch(resize.stdout, /아직 구현되지 않음/);
  const version = await cli(['version', '--json'], { directory });
  assert.equal(version.code, 0); assert.equal(version.json.result.cli.protocolVersion, 1); assert.equal(version.json.result.node, process.version);
  assert.equal(version.json.result.version, null);
  // Every error code has an exit code in the documented set.
  assert.ok(Object.values(ERRORS).every(item => [2, 3, 4, 5, 6, 7, 124, 130].includes(item.exit)));
});

// app-entry as the browser parent starts it, with this test acting as the
// parent on the private pipe (answering control-* requests).
function parent(t, args, directory, { nodeArgs = [] } = {}) {
  const data = join(fixture(), 'sessions');
  const child = spawn(process.execPath, [...nodeArgs, join(root, args.length ? 'src/app-entry.mjs' : 'build/verify-entry.mjs'), ...args], {
    cwd: root, env: { HOME: data, TMPDIR: data, PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8', BESIDE_DATA_DIR: data, BESIDE_CONTROL_DIR: directory,
      BESIDE_PROFILE_ID: PROFILE_B, BESIDE_APP_VERSION: '149.0a1', WS_NO_BUFFER_UTIL: '1', WS_NO_UTF_8_VALIDATE: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stderr.resume();
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await exited; });
  const lines = [], requests = [];
  let buffer = '', first;
  const ready = new Promise(resolve => { first = resolve; });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const message = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1);
      if (!lines.length) first(message);
      lines.push(message);
      if (message.type === 'browser-request') {
        requests.push(message.op);
        const value = message.op === 'control-windows' ? { windows: [windowRow('w' + 'c'.repeat(16), { lastFocused: true })] }
          : message.op === 'control-identity' ? { profileName: '검사 프로필', version: '149.0a1' } : null;
        child.stdin.write(JSON.stringify({ type: 'browser-result', id: message.id, ...(value ? { ok: true, value } : { ok: false }) }) + '\n');
      }
    }
  });
  return { child, exited, ready, lines, requests };
}

test('app-entry: control needs no login, uses the parent pipe for windows, keeps the panel token off the socket, and is removed on pipe EOF', { timeout: 30000 }, async t => {
  const directory = controlDir();
  const app = parent(t, [], directory);
  const ready = await app.ready;
  assert.equal(ready.type, 'ready');
  const status = await cli(['status', '--json'], { directory });
  const [row] = status.json.result.instances;
  assert.deepEqual([row.state, row.profileId, row.profileName, row.app.version, row.services.browser, row.services.conversation.state],
    ['ready', PROFILE_B, '검사 프로필', '149.0a1', 'ready', 'ready']);
  const windows = await cli(['windows', 'list', '--json'], { directory });
  assert.deepEqual(windows.json.result.windows.map(item => item.id), ['w' + 'c'.repeat(16)]);
  assert.ok(app.requests.includes('control-windows') && app.requests.every(op => op.startsWith('control-')));

  // The panel's token opens nothing on the control socket; the control credential opens nothing over HTTP.
  const client = raw(row && readRecords(directory).records[0].socket); await client.next();
  client.send({ type: 'auth', protocolVersion: 1, clientNonce: '0'.repeat(64), proof: ready.token });
  assert.equal((await client.next()).error.code, 'unauthenticated');
  const credential = readRecords(directory).records[0].credential;
  assert.equal((await fetch(ready.origin + '/api/models', { headers: { Authorization: 'Bearer ' + credential } })).status, 401);

  const { socket } = readRecords(directory).records[0];
  app.child.stdin.end();
  assert.deepEqual(await app.exited, { code: 0, signal: null });
  assert.ok(gone(socket)); assert.deepEqual(readRecords(directory), { records: [], ignored: [] });
});

test('app-entry: when the conversation service fails to start, browser control stays up and reports it until the browser closes the pipe', { timeout: 30000 }, async t => {
  const directory = controlDir();
  // The old verifier flag must never enable synthetic authentication in a packaged app.
  const app = parent(t, ['--verify-app'], directory);
  const first = await app.ready;
  assert.deepEqual(first, { type: 'failed', code: 'startup_failed', control: true });
  const status = await cli(['status', '--json'], { directory });
  const [row] = status.json.result.instances;
  assert.equal(row.state, 'degraded');
  assert.deepEqual(row.services.conversation, { state: 'failed', code: 'startup_failed' });
  assert.equal(row.services.browser, 'ready');
  for (const words of [['session', 'list'], ['models', 'list'], ['accounts', 'status']]) {
    const failed = await cli([...words, '--json'], { directory });
    assert.equal(failed.code, 7); assert.equal(failed.json.error.code, 'refused');
    assert.deepEqual(failed.json.error.details, { reason: 'conversation_failed' });
  }
  assert.equal((await cli(['windows', 'list', '--json'], { directory })).json.result.windows.length, 1);
  assert.equal(app.child.exitCode, null, 'the service process stays for control');
  app.child.stdin.end();
  const exited = await app.exited;
  assert.equal(exited.code, 1);
  assert.deepEqual(readRecords(directory), { records: [], ignored: [] });
});

test('the launcher runs the CLI with the bundled Node from a path with spaces, through a symlink, without system Node or the user’s NODE_OPTIONS', { timeout: 20000 }, async () => {
  const base = join(fixture(), 'App Folder', 'beside');
  for (const dir of ['cli', 'src/control', 'src/panel', 'runtime/node/bin']) mkdirSync(join(base, dir), { recursive: true });
  for (const name of ['beside', 'beside.mjs']) copyFileSync(join(root, 'cli', name), join(base, 'cli', name));
  chmodSync(join(base, 'cli/beside'), 0o755);
  const files = JSON.parse(readFileSync(join(root, 'build/distribution-lock.json'), 'utf8')).serviceFiles;
  for (const name of files.filter(name => name.startsWith('control/'))) copyFileSync(join(root, 'src', name), join(base, 'src', name));
  copyFileSync(join(root, 'src/panel/thinking-levels.mjs'), join(base, 'src/panel/thinking-levels.mjs'));
  writeFileSync(join(base, 'build-info.json'), JSON.stringify({ version: '0.2.3', inputSha256: 'ab'.repeat(32) }));
  symlinkSync(process.execPath, join(base, 'runtime/node/bin/node'));
  const bin = join(base, '..', '..', 'bin'); mkdirSync(bin);
  symlinkSync(join(base, 'cli/beside'), join(bin, 'beside'));
  const run = (file, args) => new Promise(resolve => execFile(file, args, { env: { PATH: '/usr/bin:/bin', NODE_OPTIONS: '--require /nonexistent-beside-test.js' }, encoding: 'utf8' },
    (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr })));
  const result = await run(join(bin, 'beside'), ['version', '--json']);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).result.cli, { protocolVersion: 1, supportedVersions: [1], build: 'abababababab' });
  assert.equal(JSON.parse(result.stdout).result.version, '0.2.3');
  renameSync(join(base, 'runtime'), join(base, 'runtime-moved'));
  const missing = await run(join(bin, 'beside'), ['version']);
  assert.equal(missing.code, 3); assert.match(missing.stderr, /bundled Node runtime not found/);
});

test('browser adapter: nothing is written to the parent pipe before its first line, and malformed window answers are refused', async () => {
  const { BrowserBridge } = await import('../src/browser-bridge.mjs');
  const { browserControl } = await import('../src/control/browser.mjs');
  const { PassThrough } = await import('node:stream');
  const input = new PassThrough(), sent = [];
  let open = false, answer = null;
  const bridge = new BrowserBridge(input, message => { sent.push(message); setImmediate(() => input.write(JSON.stringify({ type: 'browser-result', id: message.id, ...answer }) + '\n')); });
  const adapter = browserControl(bridge, () => open);
  assert.equal(adapter.state(), 'starting');
  await assert.rejects(adapter.windows(), { code: 'service_starting' });
  assert.deepEqual(sent, [], 'no request may precede the ready/failed line');
  open = true;
  answer = { ok: true, value: { windows: [windowRow('w' + 'd'.repeat(16))] } };
  assert.deepEqual((await adapter.windows()).map(row => row.id), ['w' + 'd'.repeat(16)]);
  assert.deepEqual(sent.map(message => [message.type, message.op, message.scope]), [['browser-request', 'control-windows', 'control']]);
  for (const value of [{ windows: [{ ...windowRow('w' + 'd'.repeat(16)), title: 'page title' }] }, { windows: [windowRow('1')] }, { windows: 'x' }, null]) {
    answer = { ok: true, value };
    await assert.rejects(adapter.windows(), { code: 'browser_unavailable' });
  }
  answer = { ok: false };
  await assert.rejects(adapter.windows(), { code: 'browser_unavailable' });
  // windows resize/fullscreen: an answer for another window, another request, or with axes not asked
  // may follow an effect: outcome_unknown, never taken as the result.
  const id = 'w' + 'd'.repeat(16), asked = { window: id, width: 900 };
  answer = { ok: true, value: { window: windowRow(id, { bounds: { x: 0, y: 0, width: 900, height: 800 } }), changed: true, requested: { width: 900 }, adjusted: [] } };
  assert.deepEqual((await adapter.resizeWindow(asked)).window.bounds.width, 900);
  assert.deepEqual(sent.at(-1).args, asked);
  for (const value of [{ ...answer.value, requested: { width: 800 } }, { ...answer.value, requested: { width: 900, height: 700 } }, { ...answer.value, adjusted: ['height'] },
    { ...answer.value, window: windowRow('w' + 'e'.repeat(16)) }, { ...answer.value, window: { ...windowRow(id), bounds: { x: 0, y: 0 } } }, { ...answer.value, changed: 'yes' }]) {
    answer = { ok: true, value };
    await assert.rejects(adapter.resizeWindow(asked), { code: 'outcome_unknown' });
  }
  for (const [value, code, reason] of [[{ error: 'not_resizable', reason: 'maximized' }, 'refused', 'maximized'], [{ error: 'not_resizable', reason: 'made_up' }, 'refused', 'failed'],
    [{ error: 'state_unreached', window: windowRow(id) }, 'outcome_unknown', 'not_reached'], [{ error: 'frame_unsettled', window: windowRow(id) }, 'outcome_unknown', 'not_settled'],
    [{ error: 'resize_invalid' }, 'invalid_params', undefined],
    [{ error: 'window_closed' }, 'refused', 'window_closed'], [{ error: 'window_not_found', window: id }, 'stale_reference', undefined]]) {
    answer = { ok: true, value };
    await assert.rejects(adapter.resizeWindow(asked), error => error.code === code && error.details?.reason === reason);
  }
  answer = { ok: true, value: { window: windowRow('w' + 'e'.repeat(16)), changed: true } };
  await assert.rejects(adapter.fullscreenWindow({ window: id, fullscreen: true }), { code: 'outcome_unknown' });
  // Tab groups: a list of another window or with a malformed row is no answer; an answer to a
  // create/update/ungroup that is not the group or the tabs asked may follow an effect: outcome_unknown.
  const group = 'g' + 'd'.repeat(16), tab = 't' + 'd'.repeat(16);
  answer = { ok: true, value: { windowId: id, groups: [groupRow(group, id)], total: 1, truncated: false } };
  assert.deepEqual((await adapter.groups({ window: id })).groups.map(row => row.id), [group]);
  for (const value of [{ ...answer.value, windowId: 'w' + 'e'.repeat(16) }, { ...answer.value, groups: [{ ...groupRow(group, id), url: 'https://x.test/' }] },
    { ...answer.value, groups: [groupRow(group, 'w' + 'e'.repeat(16))] }, { ...answer.value, groups: [groupRow('7', id)] }]) {
    answer = { ok: true, value };
    await assert.rejects(adapter.groups({ window: id }), { code: 'browser_unavailable' });
  }
  const create = { window: id, tabs: [tab], label: 'Work' };
  answer = { ok: true, value: { group: groupRow(group, id, { tabs: [tab], label: 'Work' }), sourceGroups: [{ id: 'g' + 'e'.repeat(16), removed: true }] } };
  assert.deepEqual((await adapter.createGroup(create)).sourceGroups, [{ id: 'g' + 'e'.repeat(16), removed: true }]);
  assert.deepEqual(sent.at(-1).args, create);
  for (const value of [{ ...answer.value, group: groupRow(group, 'w' + 'e'.repeat(16), { tabs: [tab] }) }, { ...answer.value, group: groupRow(group, id) },
    { ...answer.value, sourceGroups: [{ id: 'x', removed: true }] }, { group: answer.value.group }]) {
    answer = { ok: true, value };
    await assert.rejects(adapter.createGroup(create), { code: 'outcome_unknown' });
  }
  answer = { ok: true, value: { group: null, removed: true, changed: ['remove'], sourceGroups: [] } };
  assert.deepEqual(await adapter.updateGroup({ group, remove: [tab] }), { group: null, removed: true, changed: ['remove'], sourceGroups: [] });
  for (const value of [{ ...answer.value, removed: false }, { ...answer.value, group: groupRow('g' + 'e'.repeat(16), id), removed: false }, { ...answer.value, changed: ['remove', 'remove'] },
    { ...answer.value, changed: ['toggle'] }]) {
    answer = { ok: true, value };
    await assert.rejects(adapter.updateGroup({ group, remove: [tab] }), { code: 'outcome_unknown' });
  }
  answer = { ok: true, value: { mode: 'ungroup', group, tabs: [tab], tabCount: 1, tabsTruncated: false } };
  assert.equal((await adapter.ungroupGroup({ group, mode: 'ungroup' })).group, group);
  assert.deepEqual(sent.at(-1).args, { group });
  for (const value of [{ ...answer.value, group: 'g' + 'e'.repeat(16) }, { ...answer.value, mode: 'close' }, { ...answer.value, tabCount: 0, tabs: [] }]) {
    answer = { ok: true, value };
    await assert.rejects(adapter.ungroupGroup({ group, mode: 'ungroup' }), { code: 'outcome_unknown' });
  }
  for (const [value, code, reason] of [[{ error: 'group_not_found', group }, 'stale_reference', undefined], [{ error: 'not_group_changeable', reason: 'ai_task' }, 'refused', 'ai_task'],
    [{ error: 'not_groupable', reason: 'pinned', tab }, 'refused', 'pinned'], [{ error: 'not_groupable', reason: 'made_up' }, 'refused', 'failed'],
    [{ error: 'group_invalid', field: 'remove', reason: 'emptied' }, 'invalid_params', 'emptied'], [{ error: 'group_partial', applied: ['add', 'bogus'], at: 'label' }, 'outcome_unknown', 'partial'],
    [{ error: 'group_unconfirmed' }, 'outcome_unknown', 'not_confirmed'], [{ error: 'groups_unavailable' }, 'unsupported', 'groups_unavailable']]) {
    answer = { ok: true, value };
    await assert.rejects(adapter.updateGroup({ group, label: 'x' }), error => error.code === code && error.details?.reason === reason);
    if (value.error === 'group_partial') await assert.rejects(adapter.updateGroup({ group, label: 'x' }), error => JSON.stringify(error.details.applied) === '["add"]' && error.details.at === 'label');
    if (value.error === 'not_groupable' && value.tab) await assert.rejects(adapter.updateGroup({ group, label: 'x' }), error => error.details.tab === tab);
  }
  answer = { ok: true, value: { profileName: 'x'.repeat(500), version: '149.0a1' } };
  assert.equal((await adapter.identity()).profileName.length, 200);
  bridge.close();
  assert.equal(adapter.state(), 'unavailable');
  await assert.rejects(adapter.windows(), { code: 'browser_unavailable' });
});

test('client: a call whose signal is already aborted settles at once and sends nothing', { timeout: 20000 }, async t => {
  const directory = controlDir();
  const browser = fakeBrowser([windowRow('w' + 'e'.repeat(16))]);
  await broker(t, directory, { browser });
  const connection = await connect(readRecords(directory).records[0]);
  t.after(() => connection.close());
  const cancelled = new AbortController(); cancelled.abort();
  assert.deepEqual(await settled(connection.request('windows.list', {}, { signal: cancelled.signal }), 250), { code: 'cancelled' });
  const interrupted = new AbortController(); interrupted.abort(new ControlError('interrupted'));
  assert.deepEqual(await settled(connection.request('windows.list', { requestId: 'pre-aborted' }, { signal: interrupted.signal }), 250), { code: 'interrupted' });
  await pause(50);
  assert.equal(browser.calls, 0, 'nothing reached the app');
  // The requestId was never used, so the same call now runs normally.
  const fresh = await settled(connection.request('windows.list', { requestId: 'pre-aborted' }));
  assert.equal(fresh.value.replayed, false); assert.equal(browser.calls, 1);
});

test('client: calls sharing a requestId on one connection join (same content) or conflict (different content); every call settles', { timeout: 20000 }, async t => {
  const directory = controlDir();
  const browser = fakeBrowser([windowRow('w' + 'e'.repeat(16))]);
  browser.delay = 150;
  await broker(t, directory, { browser });
  const connection = await connect(readRecords(directory).records[0]);
  t.after(() => connection.close());
  const first = settled(connection.request('windows.list', { requestId: 'same-id' }));
  const second = settled(connection.request('windows.list', { requestId: 'same-id' }));
  const other = settled(connection.request('app.status', { requestId: 'same-id' }));
  const [a, b, c] = await Promise.all([first, second, other]);
  assert.equal(c.code, 'request_id_conflict');
  assert.ok(a.value && b.value, 'both joined calls are answered');
  assert.deepEqual(a.value, b.value); assert.equal(a.value.result.windows[0].id, 'w' + 'e'.repeat(16));
  assert.equal(browser.calls, 1, 'joined calls make one request');
  const later = await settled(connection.request('windows.list', { requestId: 'same-id' }));
  assert.equal(later.value.replayed, true); assert.equal(browser.calls, 1);

  // Cancelling one joined call keeps the request for the other; cancelling both stops it.
  const heldDirectory = controlDir(), held = fakeBrowser([], { hold: true });
  await broker(t, heldDirectory, { browser: held });
  const holding = await connect(readRecords(heldDirectory).records[0]);
  t.after(() => holding.close());
  const one = new AbortController(), two = new AbortController();
  const x = settled(holding.request('windows.list', { requestId: 'joined' }, { signal: one.signal }));
  const y = settled(holding.request('windows.list', { requestId: 'joined' }, { signal: two.signal }));
  await until(() => held.calls === 1);
  one.abort();
  assert.deepEqual(await x, { code: 'cancelled' });
  await pause(50);
  assert.equal(held.aborted, 0, 'the app keeps a request another call still waits on');
  two.abort(new ControlError('interrupted'));
  assert.deepEqual(await y, { code: 'interrupted' });
  await until(() => held.aborted === 1);
  // A closed connection settles every joined call.
  const p = settled(holding.request('windows.list', { requestId: 'closing' }));
  const q = settled(holding.request('windows.list', { requestId: 'closing' }));
  await until(() => held.calls === 2);
  holding.close();
  assert.deepEqual(await Promise.all([p, q]), [{ code: 'control_unavailable' }, { code: 'control_unavailable' }]);
});

test('close does not wait for peers that keep their side open: refused (busy, stopping), unauthenticated and authenticated peers all end', { timeout: 20000 }, async t => {
  const directory = controlDir();
  const value = await broker(t, directory, { limits: { clients: 2 } });
  const authed = await connect(readRecords(directory).records[0]);
  t.after(() => authed.close());
  const preauth = raw(value.socket, { allowHalfOpen: true });
  assert.equal((await preauth.next()).type, 'hello');
  // Over the client limit: refused, and dropped by the app even though the peer never closes.
  const refused = raw(value.socket, { allowHalfOpen: true });
  assert.equal((await refused.next()).error.code, 'busy');
  // A half-open peer learns of it only when it writes: after the 1s bound the app's side is gone.
  await pause(1200);
  refused.send({ type: 'auth' });
  assert.equal(await settled(refused.closed, 1000).then(item => item === 'PENDING' ? 'PENDING' : 'closed'), 'closed');
  const busy = raw(value.socket, { allowHalfOpen: true });
  assert.equal((await busy.next()).error.code, 'busy');
  value.stop();
  const late = raw(value.socket, { allowHalfOpen: true });
  assert.equal((await late.next()).error.code, 'app_stopping');
  const started = Date.now();
  assert.equal(await settled(value.close(), 2000).then(item => item === 'PENDING' ? 'PENDING' : 'closed'), 'closed');
  // Faster than the refusal timer (1s): close itself ends refused peers.
  assert.ok(Date.now() - started < 900, `close took ${Date.now() - started}ms`);
  for (const peer of [preauth, busy, late]) peer.send({ type: 'auth' });
  await Promise.all([preauth.closed, busy.closed, late.closed]);
  await assert.rejects(authed.request('app.status'), { code: 'control_unavailable' });
  assert.ok(gone(value.socket) && gone(recordPath(directory, value.instanceId)));
});

test('a start that fails after listening (socket mode, socket stat, record write or rename) leaves no listener and no file', { timeout: 20000 }, async t => {
  const directory = controlDir();
  const sockets = path => String(path).endsWith('.sock');
  let statFailed;
  const cases = [
    ['chmodSync', original => (path, ...rest) => { if (sockets(path)) throw failure('EPERM'); return original(path, ...rest); }, 'EPERM'],
    ['lstatSync', original => (path, ...rest) => { if (sockets(path) && !statFailed) { statFailed = true; throw failure('EIO'); } return original(path, ...rest); }, 'EIO'],
    ['writeSync', original => (fd, data, ...rest) => { if (typeof data === 'string' && data.includes('"protocol":"beside-control"')) throw failure('ENOSPC'); return original(fd, data, ...rest); }, 'ENOSPC'],
    ['renameSync', original => (from, to) => { if (String(to).endsWith('.json')) throw failure('EROFS'); return original(from, to); }, 'EROFS'],
  ];
  for (const [name, replacement, code] of cases) {
    const tracked = trackServers();
    const restore = inject(fsModule, name, replacement);
    let started;
    try { started = await startControlBroker({ directory, profile: { id: PROFILE_A, idSource: 'profile' }, browser: fakeBrowser([]) }).catch(error => error); }
    finally { restore(); tracked.restore(); }
    if (!(started instanceof Error)) { await started.close(); assert.fail(name + ': the start should have failed'); }
    assert.equal(started.code, code, name);
    assert.deepEqual(tracked.listening(), [false], name + ': one server made, none listening after a failed start');
    assert.deepEqual(readdirSync(directory), [], name + ': no socket, record or temporary file');
  }
  const value = await broker(t, directory);
  assert.deepEqual((await cli(['status', '--json'], { directory })).json.result.instances.map(row => row.instanceId), [value.instanceId]);
});

test('close while a heal is rebinding the socket waits for it, and the rebinding server does not survive', { timeout: 20000 }, async t => {
  const directory = controlDir();
  const tracked = trackServers();
  let value, closing, undo = () => {};
  try {
    value = await startControlBroker({ directory, profile: { id: PROFILE_A, idSource: 'profile' }, browser: fakeBrowser([]), limits: { heal: 20 } });
    t.after(() => value.close());
    // close() begins exactly while the heal creates its new server, before it listens.
    undo = inject(netModule, 'createServer', original => (...args) => { const server = original(...args); closing ??= value.close(); return server; });
    renameSync(value.socket, join(directory, '..', 'moved-socket'));
    await until(() => closing !== undefined);
    await closing;
    assert.deepEqual(tracked.listening(), [false, false], 'no listener once close() resolves');
    await pause(100);
    assert.deepEqual(tracked.listening(), [false, false], 'and none comes back later');
  } finally { undo(); tracked.restore(); await pause(150); tracked.listening(); }
  assert.ok(gone(value.socket) && gone(recordPath(directory, value.instanceId)));
});

test('app-entry: when the control record cannot be written, the app runs without control, leaves nothing behind and still exits on pipe EOF', { timeout: 30000 }, async t => {
  const directory = controlDir();
  const preload = join(fixture(), 'disk-full.mjs');
  writeFileSync(preload, `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const write = fs.writeSync;
fs.writeSync = (fd, data, ...rest) => {
  if (typeof data === 'string' && data.includes('"protocol":"beside-control"')) throw Object.assign(new Error('synthetic disk full'), { code: 'ENOSPC' });
  return write(fd, data, ...rest);
};
syncBuiltinESMExports();
`);
  const app = parent(t, [], directory, { nodeArgs: ['--import', pathToFileURL(preload).href] });
  assert.equal((await app.ready).type, 'ready');
  const status = await cli(['status', '--json'], { directory });
  assert.equal(status.code, 0); assert.equal(status.json.result.running, false);
  assert.deepEqual(readdirSync(directory), []);
  app.child.stdin.end();
  // A listener left by the failed start would keep the process alive here.
  assert.deepEqual(await app.exited, { code: 0, signal: null });
});

test('CLI --json: every available command prints one object matching its declared stdout contract, with no app, one app and two apps', { timeout: 90000 }, async t => {
  // Streaming commands print NDJSON, never one --json object (tests/control-events.test.mjs).
  // Commands with effects or an operation id are run by tests/control-lifecycle.test.mjs.
  const available = COMMANDS.filter(item => item.status === 'available' && !item.stream && item.effect === 'none' && !item.args.length);
  // tabs closed names its window (usage_error without --window, never another window).
  // groups list too.
  const extra = [['schema', 'status'], ['schema', 'events', 'subscribe'], ['schema', 'tabs', 'list'], ['help', 'windows', 'list'], ['tabs', 'closed', '--window', 'w' + 'f'.repeat(16)],
    ['groups', 'list', '--window', 'w' + 'f'.repeat(16)]];
  async function runAll(directory, label) {
    const outputs = {};
    for (const words of [...available.map(item => item.cli), ...extra]) {
      const result = await cli([...words, '--json'], { directory });
      const name = words[0] === 'schema' || words[0] === 'help' ? words[0] : findCommand(words).command.name;
      assert.equal(result.stdout.trim().split('\n').length, 1, `${label}: ${words.join(' ')}`);
      assert.equal(validate(cliOutput(name).stdout, result.json), null, `${label}: ${words.join(' ')}`);
      assert.equal(result.code, result.json.ok ? 0 : ERRORS[result.json.error.code].exit, `${label}: ${words.join(' ')}`);
      outputs[words.join(' ')] = result.json;
    }
    return outputs;
  }
  const failed = outputs => Object.entries(outputs).filter(([, json]) => !json.ok).map(([words, json]) => [words, json.error.code]);

  const none = await runAll(controlDir(), 'no app');
  const extraReads = ['site-data list', 'network get', 'search-engines list', 'connections list', 'models defaults', 'session list', 'models list', 'accounts status', 'settings list'];
  const browserReads = ['passwords status', 'extensions list', 'containers list', 'bookmarks list', 'downloads list'];
  const closed = 'tabs closed --window w' + 'f'.repeat(16), grouped = 'groups list --window w' + 'f'.repeat(16);
  assert.deepEqual(failed(none), [...extraReads.map(name => [name, 'app_not_running']), ['windows list', 'app_not_running'], ['tabs list', 'app_not_running'], ['tabs closed', 'usage_error'], ['groups list', 'usage_error'],
    ...browserReads.map(name => [name, 'app_not_running']), ['operations list', 'app_not_running'], [closed, 'app_not_running'], [grouped, 'app_not_running']]);
  assert.equal(none.capabilities.result.source, 'cli');

  const one = controlDir();
  const fixture = await integrationFixture(t);
  const single = await broker(t, one, { browser: { ...fakeBrowser([windowRow('w' + 'f'.repeat(16))]), ...additionalBrowser, settings: fixture.pipe.settings }, aiRead: fixture.aiRead });
  const answered = await runAll(one, 'one app');
  assert.deepEqual(failed(answered), [['tabs closed', 'usage_error'], ['groups list', 'usage_error']]);
  assert.deepEqual(answered[closed].result.closedTabs.map(row => row.windowId), ['w' + 'f'.repeat(16)]);
  assert.deepEqual(answered[grouped].result.groups.map(row => row.windowId), ['w' + 'f'.repeat(16)]);
  assert.equal(answered['schema status'].result.instanceId, single.instanceId);
  // The CLI's status is the gathered view, a different contract from the wire answer.
  assert.notEqual(validate(command('status').wireResult, answered.status.result), null);
  assert.equal(validate(schema('status').cli.result, answered.status.result), null);
  assert.equal(schema('status').wire.method, 'app.status');

  const two = controlDir();
  await broker(t, two, { profile: PROFILE_A }); await broker(t, two, { profile: PROFILE_B });
  // A leftover record of a crashed instance is listed as unavailable.
  const dead = 'c'.repeat(24);
  writeRecord(two, { schema: 1, protocol: PROTOCOL, supportedVersions: [1], instanceId: dead, profileId: PROFILE_A, pid: 1,
    socket: socketPath(two, dead), credential: 'd'.repeat(64), startedAt: new Date().toISOString() });
  const both = await runAll(two, 'two apps');
  assert.deepEqual(failed(both), [...extraReads.map(name => [name, 'target_ambiguous']), ['windows list', 'target_ambiguous'], ['tabs list', 'target_ambiguous'], ['tabs closed', 'usage_error'], ['groups list', 'usage_error'],
    ...browserReads.map(name => [name, 'target_ambiguous']), ['operations list', 'target_ambiguous'], [closed, 'target_ambiguous'], [grouped, 'target_ambiguous']]);
  assert.equal(both.status.result.instances.length, 2);
  assert.deepEqual(both.status.result.unavailable.map(row => [row.instanceId, row.code]), [[dead, 'control_unavailable']]);

  // Usage failures have the same failure envelope.
  for (const args of [['bogus'], ['status', '--timeout', 'soon'], ['tabs', 'list'], ['status', '--stream'], ['events', 'subscribe'], ['events', 'subscribe', '--stream'],
    ['app', 'start'], ['app', 'quit'], ['operations', 'inspect'], ['operations', 'wait', 'op_x'], ['operations', 'cancel', 'op_' + 'a'.repeat(24) + '_1']]) {
    const result = await cli([...args, '--json'], { directory: two });
    assert.equal(validate(schema().cli.failure, result.json), null, args.join(' '));
  }
});
