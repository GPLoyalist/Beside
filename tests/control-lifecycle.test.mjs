// App lifecycle through the control CLI: app quit and its operation
// (operations list/inspect/wait/cancel), and app start. Synthetic instances
// run the real broker in their own process (tests/control-lifecycle-fixture.mjs),
// so a granted quit really ends a process; the real CLI runs as a child.
// Firefox's own quit path is tested from its source in control-native.test.mjs
// and in the real app by build/verify_cli.py.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { chmodSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { connect } from '../src/control/client.mjs';
import { readRecords, locationDigest } from '../src/control/discovery.mjs';
import { ERRORS, LAUNCH_ID } from '../src/control/protocol.mjs';
import { cliOutput, validate } from '../src/control/registry.mjs';
import { Operations } from '../src/control/operations.mjs';
import { LAUNCH_TTL, RECORD_GRACE, appBundle, claimLaunch, inspectLaunch, osLauncher, removeLaunch, startApp } from '../src/control/launch.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const base = () => mkdtempSync(join(realpathSync('/tmp'), 'beside-test-'));
const controlDir = () => join(base(), 'c');
const PROFILE_A = 'a1'.repeat(16), PROFILE_B = 'b2'.repeat(16);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (check, ms = 8000) => { const end = Date.now() + ms; while (!(await check())) { if (Date.now() > end) throw new Error('timed out'); await pause(20); } };

// One synthetic instance process; see the fixture for the scenarios.
async function instance(t, directory, scenario, extra = {}) {
  const child = spawn(process.execPath, [join(root, 'tests/control-lifecycle-fixture.mjs'),
    JSON.stringify({ directory, profile: PROFILE_A, scenario, ...extra })], { stdio: ['pipe', 'pipe', 'inherit'] });
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  const line = await new Promise((resolve, reject) => {
    createInterface({ input: child.stdout }).once('line', resolve);
    child.once('exit', () => reject(new Error('fixture exited before it listened')));
  });
  return { child, exited, instanceId: JSON.parse(line).instanceId, say: text => child.stdin.write(text + '\n'),
    get running() { return child.exitCode === null && child.signalCode === null; } };
}

// The real CLI, with its LaunchServices boundary replaced (tests/launch-boundary.mjs):
// `opener` is the stub run instead of /usr/bin/open (none: the launch fails).
// run() resolves when it exits; the child is given to `started`.
const BOUNDARY =pathToFileURL(join(root, 'tests/launch-boundary.mjs')).href;
function cli(args, { directory, payload = root, started, opener } = {}) {
  return new Promise(resolve => {
    const begun = performance.now();
    const child = execFile(process.execPath, [`--import=${BOUNDARY}`, join(payload, 'cli/beside.mjs'), ...args],
      { env: { PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8', BESIDE_CONTROL_DIR: directory, ...(opener ? { BESIDE_TEST_OPEN: opener } : {}) }, encoding: 'utf8', timeout: 30000 },
      (error, stdout, stderr) => resolve({ code: error ? error.code : 0, signal: error?.signal ?? null, stdout, stderr, ms: performance.now() - begun,
        json: (() => { try { return JSON.parse(stdout); } catch { return null; } })() }));
    started?.(child);
  });
}
// --json output is exactly one object within the command's contract, and the exit code is its code's.
function checked(name, result) {
  assert.equal(result.stdout.trim().split('\n').length, 1, result.stdout + result.stderr);
  assert.equal(validate(cliOutput(name).stdout, result.json), null, JSON.stringify(result.json));
  assert.equal(result.code, result.json.ok ? 0 : ERRORS[result.json.error.code].exit, result.stderr);
  return result.json;
}
const quit = (directory, id, ...args) => cli(['app', 'quit', '--instance', id, '--json', ...args], { directory });
const ops = (directory, verb, ...args) => cli(['operations', verb, ...args, '--json'], { directory });
const stateOf = async (directory, id, operation) => (await ops(directory, 'inspect', operation, '--instance', id)).json?.result?.operation;

test('operations: ids name their instance, changes only go forward and are reported once each, finished ones are kept within limits', () => {
  let clock = 1000;
  const seen = [];
  const store = new Operations('a'.repeat(24), { kept: 3, age: 500, now: () => clock, onChange: operation => seen.push([operation.state, operation.version]) });
  const first = store.create('app.quit', 'requested');
  assert.match(first.id, /^op_a{24}_1$/);
  assert.deepEqual([first.state, first.cancellable, first.version, first.error], ['accepted', true, 1, null]);
  assert.equal(store.update(first.id, { state: 'running', step: 'asking', cancellable: false }).version, 2);
  assert.equal(store.update(first.id, { state: 'running', step: 'asking', cancellable: false }).version, 2, 'no change, no new version');
  store.update(first.id, { state: 'failed', step: 'refused' });
  assert.equal(store.update(first.id, { state: 'running', step: 'asking' }), null, 'a final operation never changes');
  assert.deepEqual(seen, [['accepted', 1], ['running', 2], ['failed', 3]]);
  assert.equal(store.get(first.id).cancellable, false);
  // A new one makes room by dropping the oldest finished one; three unfinished leave no room.
  const live = [store.create('app.quit', 'requested'), store.create('app.quit', 'requested')];
  store.create('app.quit', 'requested');
  assert.equal(store.get(first.id), null);
  assert.throws(() => store.create('app.quit', 'requested'), { code: 'busy' });
  assert.deepEqual(store.list().map(item => item.id), [`op_${'a'.repeat(24)}_4`, `op_${'a'.repeat(24)}_3`, `op_${'a'.repeat(24)}_2`]);
  store.update(live[0].id, { state: 'cancelled', error: null });
  clock += 501;
  assert.equal(store.get(live[0].id) !== null, true);
  store.prune();
  assert.equal(store.get(live[0].id), null);
  assert.equal(store.active('app.quit').id, live[1].id);
});

test('app quit: granted, then the instance\'s processes end; the quit is reported by the client, and every step reaches the operations stream', { timeout: 30000 }, async t => {
  const directory = controlDir();
  const app = await instance(t, directory, 'grant');
  const watch = spawn(process.execPath, [`--import=${BOUNDARY}`, join(root, 'cli/beside.mjs'), 'events', 'subscribe', '--stream', '--instance', app.instanceId, '--topics', 'operations'],
    { env: { PATH: '/usr/bin:/bin', BESIDE_CONTROL_DIR: directory } });
  const lines = [];
  createInterface({ input: watch.stdout }).on('line', line => lines.push(JSON.parse(line)));
  const watchEnd = new Promise(resolve => watch.once('exit', resolve));
  await until(() => lines.length === 1);
  const result = checked('app.quit', await quit(directory, app.instanceId));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual([result.result.state, result.result.determinedBy, result.result.exited, result.result.operation.step], ['succeeded', 'client', true, 'quitting']);
  assert.equal(app.running, false, 'success is reported only after the process ended');
  assert.equal(await watchEnd, 3, 'the subscriber ends with app_stopping');
  const steps = lines.filter(line => line.type === 'event').map(line => [line.data.operation.state, line.data.operation.step]);
  assert.deepEqual(steps, [['accepted', 'requested'], ['running', 'asking'], ['running', 'closing'], ['running', 'quitting']]);
  assert.equal(lines.at(-1).type, 'end');
  assert.deepEqual(readRecords(directory).records, [], 'its record is gone');
  // The operation's instance is gone: nothing answers for it, and nothing is guessed.
  const stale = checked('operations.inspect', await ops(directory, 'inspect', result.result.operation.id));
  assert.equal(stale.error.code, 'instance_changed');
  const waited = checked('operations.wait', await ops(directory, 'wait', result.result.operation.id));
  assert.equal(waited.error.code, 'instance_changed');
});

test('app quit with a prompt: interaction_required; a second quit joins; a person says no; list, inspect, wait and cancel agree; a later quit is a new operation', { timeout: 40000 }, async t => {
  const directory = controlDir();
  const app = await instance(t, directory, 'prompt');
  const first = quit(directory, app.instanceId);
  let operation;
  await until(async () => { operation = (await ops(directory, 'list', '--instance', app.instanceId)).json?.result?.operations[0]; return operation?.state === 'interaction_required'; });
  assert.deepEqual([operation.step, operation.cancellable], ['prompt', false]);
  // Out of time while the prompt is open: interaction_required (exit 4); the quit goes on.
  const short = checked('app.quit', await quit(directory, app.instanceId, '--timeout', '300ms'));
  assert.equal(short.error.code, 'interaction_required');
  assert.equal(short.error.details.operation.id, operation.id, 'a second quit joins the open one');
  const waiting = ops(directory, 'wait', operation.id);
  const joined = quit(directory, app.instanceId);
  await pause(300);
  const notCancellable = checked('operations.cancel', await ops(directory, 'cancel', operation.id));
  assert.equal(notCancellable.error.code, 'not_cancellable');
  app.say('no');
  for (const [name, pending] of [['app.quit', first], ['operations.wait', waiting], ['app.quit', joined]]) {
    const value = checked(name, await pending);
    assert.equal(value.error.code, 'cancelled');
    assert.deepEqual([value.error.details.by, value.error.details.operation.id, value.error.details.operation.state, value.error.details.operation.step],
      ['user', operation.id, 'cancelled', 'declined']);
  }
  assert.equal(app.running, true, 'the app keeps running after a person said no');
  const inspected = checked('operations.inspect', await ops(directory, 'inspect', operation.id));
  assert.equal(inspected.result.operation.state, 'cancelled');
  assert.deepEqual(checked('operations.list', await ops(directory, 'list', '--instance', app.instanceId)).result.operations, [inspected.result.operation]);
  // Cancelling a cancelled operation answers it again.
  assert.equal(checked('operations.cancel', await ops(directory, 'cancel', operation.id)).result.operation.state, 'cancelled');
  // A new quit is a new operation; this time the person agrees.
  const second = quit(directory, app.instanceId);
  let next;
  await until(async () => { next = (await ops(directory, 'list', '--instance', app.instanceId)).json?.result?.operations[0]; return next?.state === 'interaction_required'; });
  assert.notEqual(next.id, operation.id);
  app.say('yes');
  assert.equal(checked('app.quit', await second).result.state, 'succeeded');
  await app.exited;
});

test('waiting ends on --timeout or Ctrl-C without stopping the quit; a refused quit fails; a crash or a lost browser is outcome_unknown, never success', { timeout: 40000 }, async t => {
  const directory = controlDir();
  const app = await instance(t, directory, 'prompt');
  let child;
  const interrupted = cli(['app', 'quit', '--instance', app.instanceId, '--json'], { directory, started: value => { child = value; } });
  await until(async () => (await ops(directory, 'list', '--instance', app.instanceId)).json?.result?.operations[0]?.state === 'interaction_required');
  child.kill('SIGINT');
  const stopped = checked('app.quit', await interrupted);
  assert.equal(stopped.error.code, 'interrupted');
  assert.equal(stopped.error.details.operation.state, 'interaction_required');
  assert.equal(app.running, true);
  const later = ops(directory, 'wait', stopped.error.details.operation.id);
  await pause(200);
  app.say('yes');
  assert.equal(checked('operations.wait', await later).result.state, 'succeeded');

  const refusing = await instance(t, directory, 'refuse');
  const refused = checked('app.quit', await quit(directory, refusing.instanceId));
  assert.deepEqual([refused.error.code, refused.error.details.operation.step], ['refused', 'refused']);
  assert.equal(refusing.running, true);
  refusing.child.kill('SIGKILL');

  const crashing = await instance(t, directory, 'crash');
  const crashed = checked('app.quit', await quit(directory, crashing.instanceId));
  assert.equal(crashed.error.code, 'outcome_unknown');
  assert.equal(crashed.error.details.operation.step, 'asking');

  const lost = await instance(t, directory, 'lost');
  const unknown = checked('app.quit', await quit(directory, lost.instanceId));
  assert.deepEqual([unknown.error.code, unknown.error.details.operation.state, unknown.error.details.operation.step], ['outcome_unknown', 'unknown', 'lost']);
});

test('cancel: an accepted quit the browser has not started is cancelled once, even by two clients at once; a started one is not_cancellable; the browser decides', { timeout: 40000 }, async t => {
  const directory = controlDir();
  const app = await instance(t, directory, 'hold');
  const waited = checked('app.quit', await quit(directory, app.instanceId, '--timeout', '300ms'));
  assert.equal(waited.error.code, 'wait_timeout');
  const operation = waited.error.details.operation;
  assert.deepEqual([operation.state, operation.cancellable], ['accepted', true]);
  const waiting = ops(directory, 'wait', operation.id);
  await pause(200);
  const both = await Promise.all([ops(directory, 'cancel', operation.id), ops(directory, 'cancel', operation.id)]);
  for (const result of both) assert.equal(checked('operations.cancel', result).result.operation.state, 'cancelled');
  assert.deepEqual(checked('operations.cancel', both[0]).result.operation.error.details, { by: 'client' });
  const ended = checked('operations.wait', await waiting);
  assert.deepEqual([ended.error.code, ended.error.details.by], ['cancelled', 'client']);
  app.say('start');
  await pause(200);
  assert.equal(app.running, true, 'a cancelled quit never runs');
  // The browser began it but has not reported that yet: the app still shows
  // accepted, and the browser's answer, not that state, refuses the cancel.
  const next = checked('app.quit', await quit(directory, app.instanceId, '--timeout', '200ms'));
  assert.equal(next.error.details.operation.state, 'accepted');
  app.say('started');
  await pause(100);
  const raced = checked('operations.cancel', await ops(directory, 'cancel', next.error.details.operation.id));
  assert.deepEqual([raced.error.code, raced.error.details.state], ['not_cancellable', 'accepted']);
  // Reported and running: refused before the browser is asked.
  app.say('report');
  await until(async () => (await stateOf(directory, app.instanceId, next.error.details.operation.id))?.state !== 'accepted');
  const late = checked('operations.cancel', await ops(directory, 'cancel', next.error.details.operation.id));
  assert.equal(late.error.code, 'not_cancellable');
  app.say('yes');
  await app.exited;
});

test('requestId: the same quit request is answered once; another request with its id is a conflict; ids of a gone instance never reach a new one', { timeout: 40000 }, async t => {
  const directory = controlDir();
  const app = await instance(t, directory, 'hold');
  const one = checked('app.quit', await quit(directory, app.instanceId, '--request-id', 'quit-1', '--timeout', '200ms'));
  const two = checked('app.quit', await quit(directory, app.instanceId, '--request-id', 'quit-1', '--timeout', '200ms'));
  assert.equal(one.error.details.operation.id, two.error.details.operation.id);
  const connection = await connect(readRecords(directory).records[0]);
  t.after(() => connection.close());
  const replay = await connection.request('app.quit', { requestId: 'quit-1' });
  assert.deepEqual([replay.replayed, replay.result.operation.id], [true, one.error.details.operation.id]);
  await assert.rejects(connection.request('operations.list', { requestId: 'quit-1' }), { code: 'request_id_conflict' });
  // Unknown here, or from another instance; malformed.
  await assert.rejects(connection.request('operations.inspect', { params: { id: `op_${app.instanceId}_99` } }), { code: 'operation_not_found' });
  await assert.rejects(connection.request('operations.inspect', { params: { id: `op_${'e'.repeat(24)}_1` } }), { code: 'instance_changed' });
  await assert.rejects(connection.request('operations.inspect', { params: { id: 'op_1' } }), { code: 'invalid_params' });
  assert.equal(checked('operations.inspect', await ops(directory, 'inspect', `op_${app.instanceId}_99`)).error.code, 'operation_not_found');
  assert.equal(checked('operations.inspect', await ops(directory, 'inspect', 'op_1')).error.code, 'usage_error');
  assert.equal(checked('operations.inspect', await ops(directory, 'inspect', `op_${app.instanceId}_1`, '--instance', 'f'.repeat(24))).error.code, 'usage_error');
  connection.close();
  app.say('start');
  await until(async () => (await stateOf(directory, app.instanceId, one.error.details.operation.id))?.state === 'interaction_required');
  app.say('yes');
  await app.exited;
  // The profile restarts as a new instance: the old operation id names nothing there.
  const restarted = await instance(t, directory, 'hold');
  assert.notEqual(restarted.instanceId, app.instanceId);
  assert.equal(checked('operations.wait', await ops(directory, 'wait', one.error.details.operation.id)).error.code, 'instance_changed');
  assert.deepEqual(checked('operations.list', await ops(directory, 'list', '--instance', restarted.instanceId)).result.operations, []);
});

// A Beside.app layout around a copy of this checkout's CLI: what appBundle() and the CLI see in an app.
// Its CLI runs only through cli() with tests/launch-boundary.mjs, which puts a
// stub (or nothing) in place of /usr/bin/open before the CLI loads, so a broken
// target check cannot reach LaunchServices. The executable would still leave a
// `launched` file if anything ever ran it (launchedBy).
function bundle(where = base(), name = 'Test Beside.app') {
  const app = join(where, name), payload = join(app, 'Contents/Resources/beside');
  mkdirSync(join(app, 'Contents/MacOS'), { recursive: true });
  writeFileSync(join(app, 'Contents/Info.plist'), '<?xml version="1.0"?><plist><dict><key>CFBundleExecutable</key>\n<string>beside</string></dict></plist>');
  writeFileSync(join(app, 'Contents/MacOS/beside'), '#!/bin/sh\ntouch "$(dirname "$0")/../launched"\nexit 0\n');
  chmodSync(join(app, 'Contents/MacOS/beside'), 0o755);
  cpSync(join(root, 'cli'), join(payload, 'cli'), { recursive: true });
  mkdirSync(join(payload, 'src'), { recursive: true });
  cpSync(join(root, 'src/control'), join(payload, 'src/control'), { recursive: true });
  mkdirSync(join(payload, 'src/panel'));
  cpSync(join(root, 'src/panel/thinking-levels.mjs'), join(payload, 'src/panel/thinking-levels.mjs'));
  return { app, payload, info: appBundle(payload) };
}
const launchedBy = app => readdirSync(join(app, 'Contents')).includes('launched');

test('app start: only inside a Beside.app; the instance this launch started is found by its launch id; running and other apps are told apart', { timeout: 60000 }, async t => {
  assert.equal(appBundle(root), null, 'a source checkout is no app');
  assert.equal(checked('app.start', await cli(['app', 'start', '--json'], { directory: controlDir() })).error.code, 'unsupported');
  const { app, payload, info } = bundle();
  assert.equal(info.bundle, realpathSync(app));
  assert.equal(info.installation, locationDigest('installation', payload));
  const directory = controlDir();
  const launches = [];
  // What LaunchServices would do: start the app, which reports the launch id it was given.
  const open = (extra = {}) => async args => {
    launches.push(args);
    const launchId = args[args.indexOf('--env') + 1].split('=')[1];
    assert.match(launchId, LAUNCH_ID);
    assert.equal(args[args.indexOf('-a') + 1], info.bundle);
    const profile = args.includes('--profile') ? args[args.indexOf('--profile') + 1] : null;
    setTimeout(() => void instance(t, directory, 'grant', { launchId, installation: info.installation,
      location: profile ? locationDigest('profile', profile) : null, ...extra }), 300);
  };
  const started = await startApp({ app: info, profile: { kind: 'default' }, directory, open: open() });
  assert.deepEqual([started.outcome, started.startedBy, started.instances.length], ['started', 'this', 1]);
  assert.equal(started.instances[0].instance.launchId, started.launchId);
  assert.deepEqual(launches[0], ['--env', `BESIDE_LAUNCH_ID=${started.launchId}`, '-a', info.bundle]);
  assert.deepEqual(readdirSync(directory).filter(name => name.startsWith('launch-')), [], 'the launch record is released');
  // Running now: nothing is launched again, by this API or by the CLI inside the app.
  assert.equal((await startApp({ app: info, profile: { kind: 'default' }, directory, open: open() })).outcome, 'running');
  const viaCli = checked('app.start', await cli(['app', 'start', '--json'], { directory, payload }));
  assert.deepEqual([viaCli.result.outcome, viaCli.result.instances[0].appMatchesCli, viaCli.result.app.bundle], ['running', true, info.bundle]);
  assert.equal(launches.length, 1);
  // A running profile by id: running; a stopped one cannot be resolved by id yet.
  assert.equal((await startApp({ app: info, profile: { kind: 'id', id: PROFILE_A.slice(0, 8) }, directory, open: open() })).outcome, 'running');
  assert.equal(checked('app.start', await cli(['app', 'start', '--profile', PROFILE_B, '--json'], { directory, payload })).error.code, 'not_implemented');
  for (const args of [['--instance', 'a'.repeat(24)], ['--profile', PROFILE_A, '--profile-dir', base()], ['--profile-dir', 'relative'], ['--profile-dir', join(base(), 'missing')],
    ['--request-id', 'x1'], ['--background', 'extra']]) {
    assert.equal(checked('app.start', await cli(['app', 'start', ...args, '--json'], { directory, payload })).error.code, 'usage_error', args.join(' '));
  }
  assert.equal(checked('status', await cli(['status', '--background', '--json'], { directory, payload })).error.code, 'usage_error');

  // A profile folder: launched as a new instance (-n, --profile), found by launch id; the same folder again is running.
  const folder = base();
  const inFolder = await startApp({ app: info, profile: { kind: 'directory', path: realpathSync(folder), location: locationDigest('profile', folder) }, background: true, directory, open: open() });
  assert.equal(inFolder.outcome, 'started');
  assert.deepEqual(launches.at(-1), ['-n', '-g', '--env', `BESIDE_LAUNCH_ID=${inFolder.launchId}`, '-a', info.bundle, '--args', '--profile', realpathSync(folder)]);
  const again = checked('app.start', await cli(['app', 'start', '--profile-dir', folder, '--json'], { directory, payload }));
  assert.deepEqual([again.result.outcome, again.result.profile, again.result.instances[0].launchId], ['running', 'directory', inFolder.launchId]);

  // Another installation (a copy at another path) runs: the default profile might be its; not started.
  const other = bundle(base(), 'Beside.app');
  const otherDirectory = controlDir();
  await instance(t, otherDirectory, 'grant', { installation: info.installation });
  await assert.rejects(startApp({ app: other.info, profile: { kind: 'default' }, directory: otherDirectory, open: open() }), { code: 'other_app_running' });
  assert.equal(launches.length, 2, 'only the two launches above');
  assert.equal(launchedBy(app) || launchedBy(other.app), false, 'LaunchServices never ran a test bundle');
});

test('app start: concurrent starts launch once; a failed launch releases its record; a timeout ends the wait only and keeps others from launching again', { timeout: 60000 }, async t => {
  const { info } = bundle();
  const directory = controlDir();
  let opened = 0;
  const open = async args => {
    opened++;
    const launchId = args[args.indexOf('--env') + 1].split('=')[1];
    setTimeout(() => void instance(t, directory, 'grant', { launchId, installation: info.installation }), 400);
  };
  const results = await Promise.all([1, 2, 3].map(() => startApp({ app: info, profile: { kind: 'default' }, directory, open })));
  assert.equal(opened, 1, 'one launch for three callers');
  assert.equal(new Set(results.map(result => result.instances[0].instance.id)).size, 1);
  assert.deepEqual(results.map(result => result.startedBy).sort(), ['other', 'other', 'this']);

  const failing = controlDir();
  await assert.rejects(startApp({ app: info, profile: { kind: 'default' }, directory: failing, open: async () => { throw { code: 1 }; } }), { code: 'launch_failed' });
  assert.deepEqual(readdirSync(failing).filter(name => name.startsWith('launch-')), []);

  // The app never answers in time: the wait ends, the launch record stays (it
  // expires after LAUNCH_TTL), so a second caller waits instead of launching.
  const slow = controlDir();
  let launched = 0;
  const controller = new AbortController();
  setTimeout(() => controller.abort(Object.assign(new Error('timeout'), { code: 'wait_timeout' })), 500);
  await assert.rejects(startApp({ app: info, profile: { kind: 'default' }, directory: slow, open: async () => { launched++; }, signal: controller.signal }),
    error => error.code === 'wait_timeout' && LAUNCH_ID.test(error.details.launchId));
  assert.equal(readdirSync(slow).filter(name => name.startsWith('launch-')).length, 1);
  const second = new AbortController();
  setTimeout(() => second.abort(Object.assign(new Error('timeout'), { code: 'wait_timeout' })), 400);
  await assert.rejects(startApp({ app: info, profile: { kind: 'default' }, directory: slow, open: async () => { launched++; }, signal: second.signal }), { code: 'wait_timeout' });
  assert.equal(launched, 1);
  // Expired: the next caller launches.
  const now = () => Date.now() + LAUNCH_TTL + 1000;
  const third = new AbortController();
  setTimeout(() => third.abort(Object.assign(new Error('timeout'), { code: 'wait_timeout' })), 400);
  await assert.rejects(startApp({ app: info, profile: { kind: 'default' }, directory: slow, open: async () => { launched++; }, signal: third.signal, now }), { code: 'wait_timeout' });
  assert.equal(launched, 2);
});

// Launch records (L1–L3 of p02-lifecycle-review): exclusive across processes,
// published whole, removed only as the record that was judged, waits that end
// on time and leave nothing running.
const launchRecord = (directory, info) => join(directory, `launch-${info.installation.slice(0, 12)}-default.json`);
const record = (launchId, at = Date.now()) => ({ schema: 1, launchId, pid: process.pid, at });
const ended = code => Object.assign(new Error(code), { code });
const timers = () => process.getActiveResourcesInfo().filter(type => type === 'Timeout').length;
const ID_A = 'a'.repeat(24), ID_B = 'b'.repeat(24);

// Another process (tests/control-launch-helper.mjs); `next(text)` waits for its next stdout line.
async function helper(t, config) {
  const child = spawn(process.execPath, [join(root, 'tests/control-launch-helper.mjs'), JSON.stringify(config)], { stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  const queue = [], waiting = [];
  createInterface({ input: child.stdout }).on('line', line => (waiting.length ? waiting.shift()(line) : queue.push(line)));
  const next = () => queue.length ? Promise.resolve(queue.shift()) : new Promise(resolve => waiting.push(resolve));
  return { child, next, say: text => child.stdin.write(text + '\n'), exited: new Promise(resolve => child.once('exit', resolve)) };
}

test('launch records: published whole and private; removed only as the record that was judged; a removal right in use is waited for, and given up when left behind', () => {
  const directory = controlDir();
  mkdirSync(directory, { mode: 0o700 });
  const path = join(directory, 'launch-test.json');
  const mine = claimLaunch(path, record(ID_A));
  assert.ok(mine);
  assert.equal(lstatSync(path).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).launchId, ID_A);
  assert.deepEqual(readdirSync(directory), ['launch-test.json'], 'no temporary name is left');
  assert.equal(claimLaunch(path, record(ID_B)), null, 'one record at a time');
  assert.deepEqual(inspectLaunch(path, Date.now()), { key: mine, state: 'fresh', launchId: ID_A });
  // It expired, another caller removed it and published its own: the first owner's late cleanup keeps the newer record.
  assert.equal(inspectLaunch(path, Date.now() + LAUNCH_TTL).state, 'stale');
  assert.equal(removeLaunch(path, mine), 'removed');
  const theirs = claimLaunch(path, record(ID_B));
  assert.equal(removeLaunch(path, mine), 'changed');
  assert.equal(inspectLaunch(path, Date.now()).launchId, ID_B);
  // Another process holds the right to remove this record: nothing is removed
  // meanwhile; a right left behind (its holder was killed) is given up after RECORD_GRACE.
  linkSync(path, `${path}.rm-${theirs}`);
  assert.equal(removeLaunch(path, theirs), 'busy');
  assert.equal(inspectLaunch(path, Date.now()).launchId, ID_B);
  assert.equal(removeLaunch(path, theirs, Date.now() + RECORD_GRACE), 'busy');
  assert.equal(removeLaunch(path, theirs), 'removed');
  assert.deepEqual(readdirSync(directory), []);
  assert.equal(removeLaunch(path, theirs), 'gone');
  // Not a whole record (created, not written yet, or damaged): waited for while
  // recent, removable once unchanged for RECORD_GRACE. A link is not followed or used.
  writeFileSync(path, '', { mode: 0o600 });
  assert.equal(inspectLaunch(path, Date.now()).state, 'writing');
  assert.equal(inspectLaunch(path, Date.now() + RECORD_GRACE).state, 'stale');
  writeFileSync(path, '{"schema":1,', { mode: 0o600 });
  assert.equal(inspectLaunch(path, Date.now()).state, 'writing');
  const damaged = inspectLaunch(path, Date.now() + RECORD_GRACE);
  assert.equal(removeLaunch(path, damaged.key), 'removed');
  symlinkSync(join(directory, 'elsewhere'), path);
  assert.throws(() => inspectLaunch(path, Date.now()), { code: 'control_untrusted' });
  // A record that cannot be written is never published, and nothing is left.
  const locked = join(base(), 'locked');
  mkdirSync(locked, { mode: 0o500 });
  assert.throws(() => claimLaunch(join(locked, 'launch-test.json'), record(ID_A)), { code: 'control_untrusted' });
  assert.deepEqual(readdirSync(locked), []);
});

test('app start across processes: a record another process created and has not written is a launch in progress, never taken; once left unchanged it is removed; four processes at once launch once', { timeout: 60000 }, async t => {
  const { info } = bundle();
  const directory = controlDir();
  mkdirSync(directory, { mode: 0o700 });
  const path = launchRecord(directory, info);
  const holder = await helper(t, { mode: 'hold', path });
  assert.equal(await holder.next(), 'held');
  const inode = lstatSync(path).ino;
  let opened = 0;
  const contend = async (ms, options = {}) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(ended('wait_timeout')), ms);
    try { return await startApp({ app: info, profile: { kind: 'default' }, directory, open: async () => { opened++; }, signal: controller.signal, ...options }); }
    finally { clearTimeout(timer); }
  };
  await assert.rejects(contend(400), { code: 'wait_timeout' });
  assert.deepEqual([opened, lstatSync(path).ino], [0, inode], 'not launched, the holder\'s record is still named');
  // Its whole record now: the launch to wait for.
  holder.say('write ' + JSON.stringify(record(ID_A)));
  assert.equal(await holder.next(), 'written');
  await assert.rejects(contend(400), { code: 'wait_timeout' });
  assert.deepEqual([opened, lstatSync(path).ino, inspectLaunch(path, Date.now()).launchId], [0, inode, ID_A]);

  // A holder killed before writing: its empty record is removed once unchanged
  // for RECORD_GRACE (a later clock here), then this caller launches once.
  const left = controlDir();
  mkdirSync(left, { mode: 0o700 });
  const crashed = await helper(t, { mode: 'hold', path: launchRecord(left, info) });
  assert.equal(await crashed.next(), 'held');
  crashed.child.kill('SIGKILL');
  await crashed.exited;
  const later = () => Date.now() + RECORD_GRACE;
  const launched = await startApp({ app: info, profile: { kind: 'default' }, directory: left, now: later, open: async args => {
    opened++;
    void instance(t, left, 'grant', { launchId: args[args.indexOf('--env') + 1].split('=')[1], installation: info.installation });
  } });
  assert.deepEqual([launched.outcome, launched.startedBy, opened], ['started', 'this', 1]);
  assert.deepEqual(readdirSync(left).filter(name => name.startsWith('launch-')), []);

  // Four processes start at once (each its own isolate, so creating and
  // writing a record really interleave): one launch, one instance for all.
  const crowd = controlDir();
  const log = join(base(), 'launches.log');
  writeFileSync(log, '');
  const callers = await Promise.all([1, 2, 3, 4].map(() => helper(t, { mode: 'start', app: info, directory: crowd, log })));
  for (const caller of callers) assert.equal(await caller.next(), 'ready');
  for (const caller of callers) caller.say('go');
  let asked = [];
  await until(() => (asked = readFileSync(log, 'utf8').split('\n').filter(Boolean)).length > 0, 15000);
  await instance(t, crowd, 'grant', { launchId: asked[0], installation: info.installation });
  const results = await Promise.all(callers.map(async caller => JSON.parse(await caller.next())));
  assert.equal(readFileSync(log, 'utf8').split('\n').filter(Boolean).length, 1, 'one launch for four processes: ' + JSON.stringify(results));
  assert.equal(new Set(results.map(result => result.instanceId)).size, 1, JSON.stringify(results));
  assert.deepEqual(results.filter(result => result.startedBy === 'this').map(result => result.launchId), [asked[0]]);
  assert.ok(results.every(result => result.outcome === 'started' || result.outcome === 'running'), JSON.stringify(results));
});

test('app start: a timeout or Ctrl-C while the launcher runs ends the wait at once and keeps the launch record; the launcher\'s late answer releases only its own record; nothing is launched after an abort before launching', { timeout: 30000 }, async () => {
  const { info } = bundle();
  const slow = () => { let answer; const open = (args, { signal } = {}) => { open.args = args; open.signal = signal; return new Promise((resolve, reject) => { answer = { resolve, reject }; }); };
    open.answer = () => answer; return open; };
  const startSlow = (directory, open, ms, extra = {}) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(ended(extra.reason ?? 'wait_timeout')), ms);
    return startApp({ app: info, profile: { kind: 'default' }, directory, open, signal: controller.signal, ...extra });
  };

  // The launcher does not answer: the wait ends at the timeout; the record names this launch.
  const kept = controlDir(), keptOpen = slow();
  const begun = performance.now();
  const error = await startSlow(kept, keptOpen, 100).catch(failure => failure);
  assert.equal(error.code, 'wait_timeout');
  assert.ok(performance.now() - begun < 400, `ended ${Math.round(performance.now() - begun)}ms after a 100ms timeout`);
  assert.equal(keptOpen.signal.aborted, true, 'the launcher is told the wait ended (osLauncher lets go of its child)');
  assert.equal(inspectLaunch(launchRecord(kept, info), Date.now()).launchId, error.details.launchId);
  keptOpen.answer().resolve();
  await pause(50);
  assert.equal(inspectLaunch(launchRecord(kept, info), Date.now()).launchId, error.details.launchId, 'a late success keeps it: the app may be starting');

  // Ctrl-C, then the launcher fails late: nothing was launched, its record goes.
  const failed = controlDir(), failedOpen = slow();
  assert.equal((await startSlow(failed, failedOpen, 100, { reason: 'interrupted' }).catch(failure => failure)).code, 'interrupted');
  assert.equal(inspectLaunch(launchRecord(failed, info), Date.now()).state, 'fresh');
  failedOpen.answer().reject({ code: 1 });
  await until(() => !existsSync(launchRecord(failed, info)));

  // Its record expired while it waited and another caller launched: its late failure keeps the newer record.
  const replaced = controlDir(), oldOpen = slow(), newOpen = slow();
  const first = await startSlow(replaced, oldOpen, 100).catch(failure => failure);
  const second = startSlow(replaced, newOpen, 400, { now: () => Date.now() + LAUNCH_TTL }).catch(failure => failure);
  await until(() => newOpen.args);
  const newer = inspectLaunch(launchRecord(replaced, info), Date.now()).launchId;
  assert.notEqual(newer, first.details.launchId);
  oldOpen.answer().reject({ code: 1 });
  await pause(50);
  assert.equal(inspectLaunch(launchRecord(replaced, info), Date.now()).launchId, newer, 'the older owner\'s cleanup kept it');
  assert.equal((await second).code, 'wait_timeout');

  // Aborted before anything was asked: no launch, no record.
  let launches = 0;
  const none = controlDir();
  await assert.rejects(startApp({ app: info, profile: { kind: 'default' }, directory: none, open: async () => { launches++; }, signal: AbortSignal.abort(ended('interrupted')) }), { code: 'interrupted' });
  assert.equal(launches, 0);
  assert.deepEqual(readdirSync(none).filter(name => name.startsWith('launch-')), []);
  // The launch record cannot be written: nothing is launched.
  const readOnly = controlDir();
  mkdirSync(readOnly, { mode: 0o700 });
  chmodSync(readOnly, 0o500);
  await assert.rejects(startApp({ app: info, profile: { kind: 'default' }, directory: readOnly, open: async () => { launches++; } }), { code: 'control_untrusted' });
  assert.equal(launches, 0);
  chmodSync(readOnly, 0o700);
});

test('app start: after another caller\'s launch went away, this caller launches; on success its old wait has ended too (no poll, timer or connection left)', { timeout: 30000 }, async t => {
  const { info } = bundle();
  const directory = controlDir();
  mkdirSync(directory, { mode: 0o700 });
  const path = launchRecord(directory, info);
  const theirs = claimLaunch(path, record(ID_B));
  await pause(50);
  const before = timers();
  setTimeout(() => removeLaunch(path, theirs), 300); // Their launch failed: they release their record.
  const result = await startApp({ app: info, profile: { kind: 'default' }, directory, open: async args => {
    void instance(t, directory, 'grant', { launchId: args[args.indexOf('--env') + 1].split('=')[1], installation: info.installation });
  } });
  assert.deepEqual([result.outcome, result.startedBy], ['started', 'this']);
  await pause(450);
  assert.equal(timers(), before, 'the wait for their launch ended with this success');
});

test('osLauncher: the launcher\'s exit code is its answer; once the wait ends, it is let go (not killed, not holding this process)', { timeout: 20000 }, async () => {
  const folder = base(), log = join(folder, 'log');
  const program = (name, body) => { const file = join(folder, name); writeFileSync(file, '#!/bin/sh\n' + body + '\n'); chmodSync(file, 0o755); return file; };
  await osLauncher(program('ok', 'exit 0'))(['-a', 'x']);
  await assert.rejects(osLauncher(program('fails', 'exit 3'))([]), error => error.code === 3);
  await assert.rejects(osLauncher(join(folder, 'missing'))([]), error => error.code === null);
  const controller = new AbortController();
  const asked = osLauncher(program('slow', `echo "$@" >> "${log}"; sleep 1; echo done >> "${log}"`))(['--env', 'X=1'], { signal: controller.signal });
  await until(() => existsSync(log));
  controller.abort();
  // The child is unreferenced. Keep the test alive until it finishes on its own.
  let timer;
  try {
    await Promise.race([asked, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Detached launcher failed to exit')), 5000);
    })]);
  } finally { clearTimeout(timer); }
  assert.deepEqual(readFileSync(log, 'utf8').split('\n'), ['--env X=1', 'done', '']);
});

// The real CLI inside a Beside.app layout, with a stub in place of /usr/bin/open.
function opener(folder, { delay = 0, code = 0 } = {}) {
  const file = join(folder, 'open-stub'), log = join(folder, 'open.log');
  writeFileSync(file, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\nsleep ${delay}\necho done >> "${log}"\nexit ${code}\n`);
  chmodSync(file, 0o755);
  return { file, log, asked: () => existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : [] };
}

test('app start CLI: the launch boundary holds; a timeout or Ctrl-C during a slow launcher ends the CLI at once without killing the launcher; after another launch went away the CLI launches, reports it and exits', { timeout: 60000 }, async t => {
  const { app, payload, info } = bundle();
  // No stub: the launch fails like a missing program; no app was run.
  const missing = checked('app.start', await cli(['app', 'start', '--json'], { directory: controlDir(), payload }));
  assert.equal(missing.error.code, 'launch_failed');
  assert.equal(launchedBy(app), false);

  // A launcher that takes 3s: --timeout 400ms ends the CLI process, the launcher finishes later on its own.
  const timedOut = controlDir(), stub = opener(base(), { delay: 3 });
  const result = await cli(['app', 'start', '--timeout', '400ms', '--json'], { directory: timedOut, payload, opener: stub.file });
  assert.equal(checked('app.start', result).error.code, 'wait_timeout');
  assert.ok(result.ms < 2000, `the CLI exited ${Math.round(result.ms)}ms after it started`);
  const [asked] = stub.asked();
  assert.equal(asked, `--env BESIDE_LAUNCH_ID=${result.json.error.details.launchId} -a ${info.bundle}`);
  assert.equal(inspectLaunch(launchRecord(timedOut, info), Date.now()).launchId, result.json.error.details.launchId, 'its record keeps others from launching again');
  assert.deepEqual(stub.asked(), [asked], 'the launcher was still running');
  await until(() => stub.asked().includes('done'), 6000);

  // Ctrl-C while the launcher runs.
  const interrupted = controlDir(), second = opener(base(), { delay: 3 });
  let child;
  const waiting = cli(['app', 'start', '--json'], { directory: interrupted, payload, opener: second.file, started: started => { child = started; } });
  await until(() => second.asked().length === 1);
  const sent = performance.now();
  child.kill('SIGINT');
  const stopped = await waiting;
  assert.equal(checked('app.start', stopped).error.code, 'interrupted');
  assert.ok(performance.now() - sent < 1500, 'it ended at Ctrl-C');
  assert.equal(second.asked().includes('done'), false);
  await until(() => second.asked().includes('done'), 6000);

  // Another caller's launch record, released while this CLI waits (its launch
  // failed): the CLI launches, reports `started` and exits by itself.
  const retried = controlDir(), quick = opener(base());
  mkdirSync(retried, { mode: 0o700 });
  const theirs = claimLaunch(launchRecord(retried, info), record(ID_B));
  const run = cli(['app', 'start', '--timeout', '20s', '--json'], { directory: retried, payload, opener: quick.file });
  await pause(500);
  assert.deepEqual(quick.asked(), [], 'it waits for their launch');
  removeLaunch(launchRecord(retried, info), theirs);
  await until(() => quick.asked().length > 0);
  const launchId = quick.asked()[0].split(' ')[1].split('=')[1];
  await instance(t, retried, 'grant', { launchId, installation: info.installation });
  const done = await run;
  const started = checked('app.start', done);
  assert.deepEqual([started.result.outcome, started.result.startedBy, started.result.launchId, done.signal], ['started', 'this', launchId, null]);
  assert.equal(launchedBy(app), false);
});

test('synthetic tests run the real CLI only through the launch boundary', () => {
  for (const name of readdirSync(join(root, 'tests'))) {
    if (!/\.(mjs|py)$/.test(name) || name === 'launch-boundary.mjs') continue;
    const text = readFileSync(join(root, 'tests', name), 'utf8');
    const runsCli = /cli\/beside\.mjs['"`]/.test(text) && /(execFile|spawn|exec "\{NODE\}")/.test(text);
    const startsApp = /'app', 'start'|"app", "start"|'app start'/.test(text);
    if (runsCli && startsApp) assert.match(text, /launch-boundary\.mjs/, name);
  }
});
