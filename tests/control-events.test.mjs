// events subscribe: the broker's in-memory event log, subscriptions over the
// real Unix socket, and the real CLI's --stream output as a child process.
// Window events come from synthetic parent answers (the real adapter's checks
// run on them); Firefox itself is verify-headless's job (build/verify_cli.py).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, readdirSync, realpathSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { startControlBroker } from '../src/control/broker.mjs';
import { browserControl, controlEvent } from '../src/control/browser.mjs';
import { connect } from '../src/control/client.mjs';
import { EventLog } from '../src/control/events.mjs';
import { ControlError, ERRORS, FrameReader, PROTOCOL, PROTOCOL_VERSION, encode, errorBody, proof } from '../src/control/protocol.mjs';
import { schema, validate } from '../src/control/registry.mjs';
import { prepareDirectory, readRecords, socketPath, writeRecord } from '../src/control/discovery.mjs';
import { BrowserBridge } from '../src/browser-bridge.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const controlDir = () => join(mkdtempSync(join(realpathSync('/tmp'), 'beside-test-')), 'c');
const PROFILE_A = 'a1'.repeat(16), PROFILE_B = 'b2'.repeat(16);
const LINE = schema('events.subscribe').cli.line;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (check, ms = 5000) => { const end = Date.now() + ms; while (!(await check())) { if (Date.now() > end) throw new Error('timed out'); await pause(10); } };
const wid = digit => 'w' + String(digit).repeat(16);
const row = (id, extra = {}) => ({ id, private: false, tabCount: 1, state: 'normal', ...extra });
// What a windows answer adds to an event's window row (never sent in events).
const SHOWN = { bounds: { x: 0, y: 0, width: 1280, height: 800 }, fullScreen: false, pageFullscreen: false };

// A parent that answers windows and sends raw control-event objects through
// the real adapter's checks (controlEvent), like BrowserBridge would.
function eventBrowser(rows = [row(wid(1))], { delay = 0 } = {}) {
  const browser = { rows, delay, watched: 0, listener: null, state: () => 'ready',
    async identity() { return { profileName: null, version: '149.0a1' }; },
    async windows(signal, received) {
      await pause(browser.delay);
      if (signal?.aborted) throw Object.assign(new Error('aborted'), { code: 'cancelled' });
      received?.();
      return browser.rows.map(item => ({ ...item, ...SHOWN, focused: false, lastFocused: false }));
    },
    onEvent(listener) { browser.listener = listener; },
    async watch() { browser.watched++; },
    emit(raw) { browser.listener(controlEvent(raw)); } };
  return browser;
}
const opened = (id, extra) => ({ name: 'window.opened', window: row(id, extra) });
const changed = (id, extra, changes = 1) => ({ name: 'window.changed', window: row(id, extra), changes });
const closed = (id, isPrivate = false) => ({ name: 'window.closed', window: { id, private: isPrivate } });

async function broker(t, directory, { profile = PROFILE_A, browser = eventBrowser(), limits, health } = {}) {
  const value = await startControlBroker({ directory, profile: { id: profile, idSource: 'profile' }, app: { version: '149.0a1', build: null }, browser, limits, health });
  t.after(() => value.close());
  value.changed();
  return value;
}

// `beside events subscribe --stream …` with every stdout line checked against
// the published line contract.
function subscriber(t, args, { directory, prefix = ['events', 'subscribe', '--stream'] } = {}) {
  const child = spawn(process.execPath, [join(root, 'cli/beside.mjs'), ...prefix, ...args],
    { env: { PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8', BESIDE_CONTROL_DIR: directory }, stdio: ['ignore', 'pipe', 'pipe'] });
  const frames = [], raw = [];
  let buffer = '', stderr = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
      raw.push(line);
      const frame = JSON.parse(line);
      assert.equal(validate(LINE, frame), null, line);
      frames.push(frame);
    }
  });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await exited; });
  const result = {
    child, frames, raw, exited, get stderr() { return stderr; },
    events: () => frames.filter(frame => frame.type === 'event'),
    async until(predicate, ms = 5000) { await until(() => frames.some(predicate) || child.exitCode !== null, ms); const found = frames.find(predicate); assert.ok(found, 'expected frame not received: ' + raw.join('\n')); return found; },
    subscribed: () => result.until(frame => frame.type === 'subscribed' || frame.type === 'error'),
    async finish() { const exit = await exited; await until(() => child.stdout.readableEnded || child.stdout.destroyed, 2000).catch(() => {}); return { ...exit, last: frames.at(-1) }; },
  };
  return result;
}
const summary = events => events.map(event => [event.seq, event.name, JSON.stringify(event.data)]);

test('event log: increasing sequence and cursor, bounded by count and age, resumable only within what it keeps', () => {
  let now = 1000;
  const log = new EventLog('a'.repeat(24), { events: 3, age: 500, now: () => now });
  assert.equal(log.check(0), 'ok'); assert.equal(log.check(1), 'ahead');
  for (let index = 0; index < 5; index++) log.append('window', 'window.changed', { index });
  assert.deepEqual(log.entries.map(entry => entry.seq), [3, 4, 5]);
  assert.equal(log.get(3).cursor, 'a'.repeat(24) + '.3'); assert.equal(log.get(2), null); assert.equal(log.get(6), null);
  assert.equal(log.check(1), 'expired'); assert.equal(log.check(2), 'ok'); assert.equal(log.check(5), 'ok'); assert.equal(log.check(6), 'ahead');
  now += 501;
  assert.equal(log.check(4), 'expired', 'events older than the age limit are gone');
  assert.equal(log.check(5), 'ok', 'a cursor at the latest event misses nothing');
  assert.equal(log.first(), 6);
});

test('two subscribers get the same events in the same order with instance id and cursor; topics filter; another instance sees none', { timeout: 30000 }, async t => {
  const directory = controlDir();
  let conversationState = { state: 'ready' };
  const browserA = eventBrowser([row(wid(1), { tabCount: 2 })]), browserB = eventBrowser([row(wid(9))]);
  const a = await broker(t, directory, { browser: browserA, health: () => conversationState });
  const b = await broker(t, directory, { profile: PROFILE_B, browser: browserB });
  assert.equal(browserA.watched, 1, 'the window watch is requested once');
  a.changed();
  assert.equal(browserA.watched, 1);

  const all = subscriber(t, ['--instance', a.instanceId], { directory });
  const windowsOnly = subscriber(t, ['--instance', a.instanceId, '--topics', 'window'], { directory });
  const other = subscriber(t, ['--profile', PROFILE_B], { directory });
  const [ack, ackWindows, ackOther] = [await all.subscribed(), await windowsOnly.subscribed(), await other.subscribed()];
  assert.deepEqual([ack.type, ack.instanceId, ack.profileId, ack.cursor, ack.resumed, ack.topics], ['subscribed', a.instanceId, PROFILE_A, a.instanceId + '.0', false, ['app', 'window', 'operations']]);
  assert.deepEqual(ack.snapshot, { app: { state: 'ready', services: { control: 'ready', browser: 'ready', conversation: { state: 'ready' } } }, windows: [row(wid(1), { tabCount: 2 })], operations: [] });
  assert.deepEqual(ackWindows.topics, ['window']);
  assert.equal(ackOther.instanceId, b.instanceId);
  await until(() => a.subscriptions === 2 && b.subscriptions === 1);

  // A private window opens, grows by two tabs (merged into one change) and closes.
  browserA.emit(opened(wid(2), { private: true }));
  browserA.emit(changed(wid(2), { private: true, tabCount: 3 }, 2));
  browserA.emit(closed(wid(2), true));
  for (const stream of [all, windowsOnly]) await stream.until(frame => frame.name === 'window.closed');
  assert.deepEqual(summary(all.events()), summary(windowsOnly.events()));
  assert.deepEqual(all.events().map(event => [event.instanceId, event.seq, event.cursor, event.topic, event.name]), [
    [a.instanceId, 1, a.instanceId + '.1', 'window', 'window.opened'], [a.instanceId, 2, a.instanceId + '.2', 'window', 'window.changed'],
    [a.instanceId, 3, a.instanceId + '.3', 'window', 'window.closed']]);
  assert.deepEqual(all.events()[1].data, { window: row(wid(2), { private: true, tabCount: 3 }), changes: 2 });
  // Metadata only: no URL, title or page text can pass the parent's checks.
  for (const bad of [{ ...opened(wid(3)), url: 'https://example.com' }, { name: 'window.opened', window: { ...row(wid(3)), title: 'x' } }, { name: 'tab.opened' }]) {
    assert.equal(controlEvent(bad), null);
  }

  // The app state goes to the app topic only: the window-only stream skips its seq.
  conversationState = { state: 'failed', code: 'startup_failed' };
  a.changed();
  await all.until(frame => frame.name === 'app.state');
  browserA.emit(changed(wid(1), { tabCount: 1 }));
  await windowsOnly.until(frame => frame.seq === 5);
  await all.until(frame => frame.seq === 5);
  assert.deepEqual(all.events().map(event => event.seq), [1, 2, 3, 4, 5]);
  assert.equal(all.events()[3].data.state, 'degraded');
  assert.deepEqual(windowsOnly.events().map(event => event.seq), [1, 2, 3, 5]);

  // Ctrl-C and SIGTERM end only the waiting, with the cursor to continue from.
  all.child.kill('SIGINT'); windowsOnly.child.kill('SIGTERM');
  for (const stream of [all, windowsOnly]) {
    const { code, last } = await stream.finish();
    assert.equal(code, 130); assert.deepEqual([last.type, last.cursor, last.error.code], ['end', a.instanceId + '.5', 'interrupted']);
  }
  await until(() => a.subscriptions === 0);
  // The other instance saw none of it: only its own stopping state, then the end.
  await b.close();
  const { code, last } = await other.finish();
  assert.equal(code, 3);
  assert.deepEqual(other.events().map(event => [event.instanceId, event.name, event.data.state]), [[b.instanceId, 'app.state', 'stopping']]);
  assert.deepEqual([last.type, last.error.code, last.cursor], ['end', 'app_stopping', b.instanceId + '.1']);
});

test('reconnecting with a cursor replays from memory; expired, ahead, malformed and other-instance cursors are refused; no move to a restarted instance', { timeout: 30000 }, async t => {
  const directory = controlDir();
  const browser = eventBrowser();
  const a = await broker(t, directory, { browser, limits: { events: 4 } });
  const first = subscriber(t, ['--instance', a.instanceId], { directory });
  await first.subscribed();
  for (let tabs = 2; tabs <= 4; tabs++) browser.emit(changed(wid(1), { tabCount: tabs }));
  await first.until(frame => frame.seq === 3);
  first.child.kill('SIGINT');
  assert.equal((await first.finish()).last.cursor, a.instanceId + '.3');
  // Missed while disconnected; still kept.
  browser.emit(closed(wid(1)));
  const resumed = subscriber(t, ['--cursor', first.events()[0].cursor], { directory });
  const ack = await resumed.subscribed();
  assert.deepEqual([ack.resumed, ack.cursor, ack.snapshot], [true, a.instanceId + '.1', null]);
  await resumed.until(frame => frame.seq === 4);
  assert.deepEqual(summary(resumed.events()), [...summary(first.events().slice(1)), [4, 'window.closed', JSON.stringify({ window: { id: wid(1), private: false } })]]);
  resumed.child.kill('SIGINT'); await resumed.finish();

  for (let index = 0; index < 6; index++) browser.emit(opened(wid(index)));
  const refused = async (args, code, exit) => {
    const stream = subscriber(t, args, { directory });
    const result = await stream.finish();
    assert.equal(result.code, exit, args.join(' ') + ' ' + stream.stderr);
    assert.equal(stream.frames.length, 1, 'one error line'); assert.deepEqual([result.last.type, result.last.error.code], ['error', code]);
    assert.equal(result.code, ERRORS[code].exit);
    return result.last.error;
  };
  assert.match((await refused(['--cursor', a.instanceId + '.1'], 'cursor_expired', 6)).details.oldest, /\.6$/);
  await refused(['--cursor', a.instanceId + '.0'], 'cursor_expired', 6);
  await refused(['--cursor', a.instanceId + '.99'], 'invalid_params', 2);
  await refused(['--cursor', 'not-a-cursor'], 'usage_error', 2);
  await refused(['--cursor', a.instanceId + '.01'], 'usage_error', 2);
  await refused(['--cursor', a.instanceId + '.10', '--instance', 'ffffff'], 'usage_error', 2);
  await refused(['--cursor', 'f'.repeat(24) + '.1'], 'instance_changed', 6);
  await refused(['--topics', 'tabs'], 'usage_error', 2);
  await refused(['--topics', 'window,window'], 'usage_error', 2);
  assert.equal(a.subscriptions, 0);

  // A restarted instance of the same profile: the old cursor is not carried over.
  const cursor = a.instanceId + '.10';
  await a.close();
  const restarted = await broker(t, directory, { browser: eventBrowser() });
  assert.notEqual(restarted.instanceId, a.instanceId);
  await refused(['--cursor', cursor], 'instance_changed', 6);
  await refused(['--cursor', cursor, '--profile', PROFILE_A], 'instance_changed', 6);
  // With two instances running the CLI still goes only to the cursor's instance (not target_ambiguous, never another one).
  const second = await broker(t, directory, { profile: PROFILE_B, browser: eventBrowser() });
  await refused(['--cursor', cursor], 'instance_changed', 6);
  assert.equal(restarted.subscriptions + second.subscriptions, 0);
  await second.close();
  // On the wire, too: a cursor of another instance is instance_changed, never this instance's events.
  const connection = await connect(readRecords(directory).records[0]);
  t.after(() => connection.close());
  await assert.rejects(connection.subscribe('events.subscribe', { params: { cursor } }), { code: 'instance_changed' });
  await assert.rejects(connection.subscribe('events.subscribe', { params: { topics: [] } }), { code: 'invalid_params' });
  await assert.rejects(connection.subscribe('events.subscribe', { params: { cursor: 'x' } }), { code: 'invalid_params' });
});

test('events expire by age: an old cursor is cursor_expired, the latest one continues', { timeout: 20000 }, async t => {
  const directory = controlDir();
  const browser = eventBrowser();
  const a = await broker(t, directory, { browser, limits: { eventAge: 50 } });
  browser.emit(changed(wid(1), { tabCount: 2 }));
  await pause(120);
  const connection = await connect(readRecords(directory).records[0]);
  t.after(() => connection.close());
  await assert.rejects(connection.subscribe('events.subscribe', { params: { cursor: a.instanceId + '.0' } }), { code: 'cursor_expired' });
  const ack = await connection.subscribe('events.subscribe', { params: { cursor: a.instanceId + '.1' } }, { onEvent() {}, onEnd() {} });
  assert.equal(ack.resumed, true);
});

test('a slow subscriber is held at a bounded backlog and ends with events_lagged after contiguous events; others keep receiving and answering', { timeout: 60000 }, async t => {
  const directory = controlDir();
  const browser = eventBrowser();
  const a = await broker(t, directory, { browser, limits: { pendingBytes: 4096, events: 64 } });
  const slow = await connect(readRecords(directory).records[0]);
  t.after(() => slow.close());
  const slowEvents = [];
  let slowEnd = null;
  await slow.subscribe('events.subscribe', {}, { onEvent: event => slowEvents.push(event), onEnd: value => { slowEnd = value; } });
  slow.pause();
  const fast = subscriber(t, ['--instance', a.instanceId], { directory });
  await fast.subscribed();
  // Paced by the fast subscriber, so only the paused one falls behind. More
  // than any socket buffer holds (about 500 KB of events).
  const total = 2000;
  for (let batch = 0; batch < total / 20; batch++) {
    for (let index = 0; index < 20; index++) browser.emit(changed(wid(1), { tabCount: batch * 20 + index + 2 }));
    await fast.until(frame => frame.seq === (batch + 1) * 20, 10000);
  }
  // The app answers other clients while one subscriber does not read.
  const started = Date.now();
  const status = await new Promise(resolve => {
    const child = spawn(process.execPath, [join(root, 'cli/beside.mjs'), 'status', '--json'], { env: { PATH: '/usr/bin:/bin', BESIDE_CONTROL_DIR: directory }, stdio: ['ignore', 'pipe', 'ignore'] });
    let out = ''; child.stdout.on('data', chunk => { out += chunk; }); child.once('exit', code => resolve({ code, json: JSON.parse(out) }));
  });
  assert.equal(status.code, 0); assert.ok(Date.now() - started < 5000);
  assert.equal(a.subscriptions, 1, 'the slow one already ended when its next event was dropped from the log');
  assert.deepEqual(fast.events().map(event => event.seq), Array.from({ length: total }, (_, index) => index + 1));
  slow.resume();
  await until(() => slowEnd !== null);
  assert.equal(slowEnd.error.code, 'events_lagged');
  // Nothing was skipped silently: what it got is contiguous, and the end names where it stopped.
  assert.ok(slowEvents.length > 0 && slowEvents.length < total - 64, String(slowEvents.length));
  assert.deepEqual(slowEvents.map(event => event.seq), Array.from({ length: slowEvents.length }, (_, index) => index + 1));
  assert.equal(slowEnd.cursor, a.instanceId + '.' + slowEvents.length);
  fast.child.kill('SIGINT'); assert.equal((await fast.finish()).code, 130);
});

test('limits: subscriptions per connection and in total are refused with busy; cancel ends one; a reused requestId is a conflict', { timeout: 20000 }, async t => {
  const directory = controlDir();
  await broker(t, directory, { limits: { subscriptions: 3, subscriptionsPerClient: 2 } });
  const [record] = readRecords(directory).records;
  const one = await connect(record), two = await connect(record);
  t.after(() => { one.close(); two.close(); });
  const ended = [];
  const handlers = { onEvent() {}, onEnd: value => ended.push(value.error.code) };
  await one.subscribe('events.subscribe', { requestId: 's1' }, handlers);
  await one.subscribe('events.subscribe', { requestId: 's2' }, handlers);
  await assert.rejects(one.subscribe('events.subscribe', { requestId: 's3' }, handlers), { code: 'busy' });
  await two.subscribe('events.subscribe', { requestId: 's1' }, handlers);
  await assert.rejects(two.subscribe('events.subscribe', { requestId: 's2' }, handlers), { code: 'busy' });
  // A cancel frame ends that subscription only, with an end frame.
  two.socket.write(encode({ type: 'cancel', requestId: 's1' }));
  await until(() => ended.length === 1);
  assert.deepEqual(ended, ['cancelled']);
  await two.subscribe('events.subscribe', { requestId: 's1' }, handlers);
  await assert.rejects(two.subscribe('events.subscribe', { requestId: 's1' }, handlers), { code: 'request_id_conflict' });
});

test('Ctrl-C before the first answer, --timeout, a closed stdout and the default start deadline: only the subscriber ends', { timeout: 60000 }, async t => {
  const directory = controlDir();
  const browser = eventBrowser([row(wid(1))], { delay: 3000 });
  const a = await broker(t, directory, { browser });
  const early = subscriber(t, [], { directory });
  await until(() => a.subscriptions === 1);
  early.child.kill('SIGINT');
  const interrupted = await early.finish();
  assert.equal(interrupted.code, 130); assert.deepEqual([early.frames.length, interrupted.last.type, interrupted.last.error.code], [1, 'error', 'interrupted']);
  await until(() => a.subscriptions === 0);
  browser.delay = 0;

  const timed = subscriber(t, ['--timeout', '700ms'], { directory });
  await timed.subscribed();
  browser.emit(changed(wid(1), { tabCount: 2 }));
  const ended = await timed.finish();
  assert.equal(ended.code, 124); assert.deepEqual([ended.last.type, ended.last.error.code, ended.last.cursor], ['end', 'wait_timeout', a.instanceId + '.1']);
  await until(() => a.subscriptions === 0);

  // The reader goes away: the CLI stops quietly (no stack trace, exit 0) and the app drops the subscription.
  const piped = subscriber(t, [], { directory });
  await piped.subscribed();
  piped.child.stdout.destroy();
  for (let index = 0; index < 50; index++) browser.emit(changed(wid(1), { tabCount: index + 3 }));
  const gone = await piped.exited;
  assert.deepEqual(gone, { code: 0, signal: null }); assert.match(piped.stderr, /출력이 닫혀/); assert.doesNotMatch(piped.stderr, /Error|at /);
  await until(() => a.subscriptions === 0);

  // Without --timeout the stream outlives the 10 s start deadline.
  const long = subscriber(t, [], { directory });
  await long.subscribed();
  await pause(10500);
  assert.equal(long.child.exitCode, null);
  browser.emit(changed(wid(1), { tabCount: 1 }));
  await long.until(frame => frame.type === 'event' && frame.data.window.tabCount === 1);
  long.child.kill('SIGINT');
  assert.equal((await long.finish()).code, 130);
  await until(() => a.clients === 0 && a.subscriptions === 0);
});

test('app shutdown: stopping is published, events of closing windows still arrive, then end app_stopping; a subscription still starting gets a failed answer; nothing is written to disk', { timeout: 30000 }, async t => {
  const directory = controlDir();
  const browser = eventBrowser([row(wid(1)), row(wid(2), { private: true })]);
  const a = await broker(t, directory, { browser });
  const live = subscriber(t, [], { directory });
  const ack = await live.subscribed();
  assert.deepEqual(ack.snapshot.windows.map(item => item.private), [false, true]);
  browser.emit(changed(wid(2), { private: true, tabCount: 4 }, 3));
  await live.until(frame => frame.seq === 1);
  // Private window events are kept in memory only: the control directory holds the record and socket, nothing else.
  assert.deepEqual(readdirSync(directory).sort(), [a.instanceId + '.json', a.instanceId + '.sock']);
  browser.delay = 2000;
  const starting = subscriber(t, [], { directory });
  await until(() => a.subscriptions === 2);
  a.stop();
  browser.emit(closed(wid(2), true));
  browser.emit(closed(wid(1)));
  await live.until(frame => frame.seq === 4);
  await a.close();
  const { code, last } = await live.finish();
  assert.equal(code, 3);
  assert.deepEqual(live.events().map(event => event.name), ['window.changed', 'app.state', 'window.closed', 'window.closed']);
  assert.equal(live.events()[1].data.state, 'stopping');
  assert.deepEqual([last.type, last.error.code, last.cursor], ['end', 'app_stopping', a.instanceId + '.4']);
  const pending = await starting.finish();
  assert.equal(pending.code, 3); assert.deepEqual([starting.frames.length, pending.last.type, pending.last.error.code], [1, 'error', 'app_stopping']);
  assert.deepEqual(readdirSync(directory), []);
});

test('stream usage: --json and --stream together, --stream elsewhere, subscribe options elsewhere, no --stream, --request-id', { timeout: 20000 }, async t => {
  const directory = controlDir();
  await broker(t, directory);
  const run = args => new Promise(resolve => {
    const child = spawn(process.execPath, [join(root, 'cli/beside.mjs'), ...args], { env: { PATH: '/usr/bin:/bin', BESIDE_CONTROL_DIR: directory }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; child.stdout.on('data', chunk => { out += chunk; }); child.stderr.resume();
    child.once('exit', code => resolve({ code, lines: out.split('\n').filter(Boolean).map(line => JSON.parse(line)) }));
  });
  const json = await run(['events', 'subscribe', '--stream', '--json']);
  assert.equal(json.code, 2); assert.equal(json.lines.length, 1);
  assert.equal(validate(schema().cli.failure, json.lines[0]), null, 'with --json the failure is the --json object');
  for (const args of [['windows', 'list', '--stream'], ['events', 'subscribe', '--stream', '--request-id', 'r1'], ['help', '--stream']]) {
    const result = await run(args);
    assert.equal(result.code, 2, args.join(' ')); assert.equal(result.lines.length, 1);
    assert.equal(validate(schema('events.subscribe').cli.error, result.lines[0]), null, args.join(' '));
  }
  for (const args of [['events', 'subscribe'], ['windows', 'list', '--cursor', 'a'.repeat(24) + '.1'], ['status', '--topics', 'app']]) {
    const plain = await run(args);
    assert.equal(plain.code, 2, args.join(' ')); assert.deepEqual(plain.lines, []);
    const object = await run([...args, '--json']);
    assert.equal(object.code, 2); assert.equal(object.lines[0].error.code, 'usage_error');
  }
});

test('pipe: control-event lines reach only the control adapter, are size- and shape-checked, and the snapshot cursor splits events at the parent\'s answer', { timeout: 20000 }, async t => {
  const input = new PassThrough(), sent = [];
  let open = false;
  const bridge = new BrowserBridge(input, message => {
    sent.push(message.op);
    const reply = value => JSON.stringify({ type: 'browser-result', id: message.id, ok: true, value });
    if (message.op === 'control-watch') setImmediate(() => input.write(reply({ watching: true }) + '\n'));
    // One chunk: an event the answer already reflects, the answer, and a later event.
    if (message.op === 'control-windows') setImmediate(() => input.write([
      JSON.stringify({ type: 'control-event', event: opened(wid(2)) }),
      reply({ windows: [{ ...row(wid(1)), ...SHOWN, focused: false, lastFocused: true }, { ...row(wid(2)), ...SHOWN, focused: false, lastFocused: false }] }),
      JSON.stringify({ type: 'control-event', event: changed(wid(2), { tabCount: 2 }) }), ''].join('\n')));
  });
  const adapter = browserControl(bridge, () => open);
  const directory = controlDir();
  const a = await startControlBroker({ directory, profile: { id: PROFILE_A, idSource: 'profile' }, browser: adapter });
  t.after(() => a.close());
  // Before the pipe's first line: no watch, no subscription, nothing written to the parent.
  a.changed();
  const connection = await connect(readRecords(directory).records[0]);
  t.after(() => connection.close());
  await assert.rejects(connection.subscribe('events.subscribe'), { code: 'service_starting' });
  assert.deepEqual(sent, []);
  open = true;
  a.changed();
  await until(() => sent.includes('control-watch'));
  const events = [];
  const ack = await connection.subscribe('events.subscribe', {}, { onEvent: event => events.push(event), onEnd() {} });
  // seq 1: app.state ready (pipe open); seq 2: the opened event read before the answer.
  assert.equal(ack.cursor, a.instanceId + '.2');
  assert.deepEqual(ack.snapshot.windows.map(item => item.id), [wid(1), wid(2)]);
  await until(() => events.length === 1);
  assert.deepEqual([events[0].seq, events[0].name, events[0].data.window.tabCount], [3, 'window.changed', 2]);

  // Oversized, malformed and unknown events are reported as lost, never passed on as window events.
  input.write(JSON.stringify({ type: 'control-event', event: { ...opened(wid(3)), padding: 'x'.repeat(5000) } }) + '\n');
  input.write(JSON.stringify({ type: 'control-event', event: { name: 'window.opened', window: { id: 'bad' } } }) + '\n');
  input.write(JSON.stringify({ type: 'control-event', event: 'text' }) + '\n');
  input.write(JSON.stringify({ type: 'control-event', event: { name: 'events.lost', count: 7 } }) + '\n');
  await until(() => events.length === 5);
  assert.deepEqual(events.slice(1).map(event => [event.topic, event.name, event.data.reason, event.data.count]), [
    ['stream', 'events.lost', 'invalid_event', undefined], ['stream', 'events.lost', 'invalid_event', undefined],
    ['stream', 'events.lost', 'invalid_event', undefined], ['stream', 'events.lost', 'browser_queue', 7]]);
  // The AI's page requests still get their answers on the same pipe.
  const page = bridge.request('read', 'scope-1');
  const id = [...bridge.pending.keys()].at(-1);
  input.write(JSON.stringify({ type: 'browser-result', id, ok: true, value: { title: 't' } }) + '\n');
  assert.deepEqual(await page, { title: 't' });
  bridge.close();
});

// An app that authenticates both ways like the broker and answers a
// subscription with `frames(requestId)`, written in the pieces `cut` returns.
async function frameServer(t, frames, cut) {
  const directory = controlDir();
  prepareDirectory(directory);
  const instanceId = 'c'.repeat(24), credential = 'd'.repeat(64), nonce = 'e'.repeat(64), path = socketPath(directory, instanceId);
  const sockets = new Set();
  const server = createServer(socket => {
    sockets.add(socket); socket.on('close', () => sockets.delete(socket)); socket.on('error', () => {});
    socket.setEncoding('utf8');
    const reader = new FrameReader();
    socket.write(encode({ type: 'hello', protocol: PROTOCOL, protocolVersion: PROTOCOL_VERSION, supportedVersions: [PROTOCOL_VERSION], instanceId, nonce }));
    socket.on('data', async chunk => {
      for (const frame of reader.push(chunk)) {
        if (frame.type === 'auth') {
          assert.equal(frame.proof, proof(credential, 'client', instanceId, nonce, frame.clientNonce));
          socket.write(encode({ type: 'welcome', instanceId, proof: proof(credential, 'server', instanceId, nonce, frame.clientNonce) }));
        } else if (frame.type === 'request') {
          for (const piece of cut(frames(frame.requestId).map(encode).join(''))) {
            socket.write(piece);
            await new Promise(resolve => setTimeout(resolve, 5));
          }
        }
      }
    });
  });
  await new Promise(resolve => server.listen(path, resolve));
  chmodSync(path, 0o600);
  writeRecord(directory, { schema: 1, protocol: PROTOCOL, supportedVersions: [PROTOCOL_VERSION], instanceId, profileId: PROFILE_A, pid: process.pid, socket: path, credential, startedAt: new Date().toISOString() });
  t.after(async () => { for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve)); });
  return { directory, instanceId };
}

test('the CLI writes subscribed, events and end in wire order however the socket splits or joins the frames; the end cursor never goes back', { timeout: 60000 }, async t => {
  const I = 'c'.repeat(24);
  const ack = requestId => ({ type: 'response', requestId, ok: true, result: { instanceId: I, profileId: PROFILE_A, cursor: I + '.4', resumed: false, topics: ['app', 'window'],
    snapshot: { app: { state: 'ready', services: { control: 'ready', browser: 'ready', conversation: { state: 'ready' } } }, windows: [row(wid(1))], operations: [] },
    retention: { events: 1024, ms: 600000 } } });
  const event = (requestId, seq) => ({ type: 'event', requestId, event: { instanceId: I, seq, cursor: `${I}.${seq}`, at: new Date().toISOString(), topic: 'window',
    name: 'window.changed', data: { window: row(wid(1), { tabCount: seq }), changes: 1 } } });
  const end = requestId => ({ type: 'end', requestId, cursor: I + '.7', error: errorBody(new ControlError('app_stopping')) });
  const cuts = {
    'one frame per write': text => text.split(/(?<=\n)/),
    'all frames in one write': text => [text],
    'cut inside frames': text => { const pieces = []; for (let at = 0; at < text.length; at += 37) pieces.push(text.slice(at, at + 37)); return pieces; },
    'ack and first event joined, the rest split mid-frame': text => { const lines = text.split(/(?<=\n)/); const rest = lines.slice(2).join(''); const half = Math.floor(rest.length / 2); return [lines[0] + lines[1], rest.slice(0, half), rest.slice(half)]; },
  };
  for (const [label, cut] of Object.entries(cuts)) {
    for (const withEnd of [true, false]) {
      const { directory } = await frameServer(t, requestId => [ack(requestId), event(requestId, 5), event(requestId, 6), ...(withEnd ? [end(requestId)] : [])], cut);
      // In-process: onStart, onEvent and onEnd in frame order.
      const connection = await connect(readRecords(directory).records[0]);
      const order = [];
      await new Promise(resolve => {
        connection.subscribe('events.subscribe', {}, { onStart: value => order.push(value.cursor), onEvent: value => { order.push(value.cursor); if (!withEnd && value.seq === 6) resolve(); },
          onEnd: value => { order.push('end ' + value.cursor); resolve(); } });
      });
      connection.close();
      assert.deepEqual(order, [I + '.4', I + '.5', I + '.6', ...(withEnd ? ['end ' + I + '.7'] : [])], label);
      // The real CLI: the first line is subscribed, then the events, the end line last.
      const stream = subscriber(t, withEnd ? [] : ['--timeout', '1s'], { directory });
      const { code, last } = await stream.finish();
      assert.deepEqual(stream.frames.map(frame => frame.type), ['subscribed', 'event', 'event', 'end'], `${label}: ${stream.raw.join('\n')}`);
      assert.deepEqual(stream.events().map(frame => frame.cursor), [I + '.5', I + '.6'], label);
      assert.equal(last.cursor, withEnd ? I + '.7' : I + '.6', label);
      assert.deepEqual([last.error.code, code], withEnd ? ['app_stopping', 3] : ['wait_timeout', 124], label);
    }
  }
});

// app-entry as the browser parent starts it, with this test as the parent:
// it answers control-* requests and writes control-event lines.
function parent(t, args, directory) {
  const data = join(mkdtempSync(join(realpathSync('/tmp'), 'beside-test-')), 'sessions');
  const child = spawn(process.execPath, [join(root, args.length ? 'src/app-entry.mjs' : 'build/verify-entry.mjs'), ...args], {
    cwd: root, env: { HOME: data, TMPDIR: data, PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8', BESIDE_DATA_DIR: data, BESIDE_CONTROL_DIR: directory,
      BESIDE_PROFILE_ID: PROFILE_B, BESIDE_APP_VERSION: '149.0a1', WS_NO_BUFFER_UTIL: '1', WS_NO_UTF_8_VALIDATE: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stderr.resume();
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await exited; });
  const lines = [];
  let buffer = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const message = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1);
      lines.push(message);
      if (message.type === 'browser-request') {
        const value = message.op === 'control-windows' ? { windows: [{ ...row(wid(7)), ...SHOWN, focused: false, lastFocused: true }] }
          : message.op === 'control-watch' ? { watching: true } : message.op === 'control-identity' ? { profileName: null, version: '149.0a1' } : null;
        child.stdin.write(JSON.stringify({ type: 'browser-result', id: message.id, ...(value ? { ok: true, value } : { ok: false }) }) + '\n');
      }
    }
  });
  const event = value => child.stdin.write(JSON.stringify({ type: 'control-event', event: value }) + '\n');
  return { child, exited, lines, event };
}

for (const [label, args, state] of [['ready', [], 'ready'], ['failed conversation service', ['--unknown-startup-argument'], 'degraded']]) {
  test(`app-entry (${label}): the watch request follows the first line; window events stream; closing the pipe ends subscribers with app_stopping`, { timeout: 30000 }, async t => {
    const directory = controlDir();
    const app = parent(t, args, directory);
    await until(() => app.lines.some(line => line.op === 'control-watch'), 15000);
    assert.ok(['ready', 'failed'].includes(app.lines[0].type), 'the first line is the startup line');
    assert.ok(app.lines.slice(1).every(line => line.type === 'browser-request' && line.op.startsWith('control-')));
    const stream = subscriber(t, [], { directory });
    const ack = await stream.subscribed();
    assert.equal(ack.type, 'subscribed', stream.stderr);
    assert.equal(ack.snapshot.app.state, state);
    assert.deepEqual(ack.snapshot.windows, [row(wid(7))]);
    app.event(opened(wid(8), { private: true }));
    app.event(closed(wid(8), true));
    await stream.until(frame => frame.name === 'window.closed');
    assert.deepEqual(stream.events().map(event => [event.name, event.data.window.id]), [['window.opened', wid(8)], ['window.closed', wid(8)]]);
    app.child.stdin.end();
    const { code, last } = await stream.finish();
    assert.equal(code, 3); assert.deepEqual([last.type, last.error.code], ['end', 'app_stopping']);
    assert.ok(stream.events().some(event => event.name === 'app.state' && event.data.state === 'stopping'));
    await app.exited;
    assert.deepEqual(readRecords(directory), { records: [], ignored: [] });
  });
}

test('close.progress from the parent: a group close\'s final step may name its tabs closed, moved and open (tab ids, each once) with their whole counts and truncated (some ids only, never read as the count); the counts must fit the lists and the step; any other shape, step or extra field is dropped', () => {
  const op = 'op_' + 'a'.repeat(24) + '_1', id = n => 't' + n.toString(16).padStart(16, '0'), t1 = id(1), t2 = id(2), t3 = id(3);
  const of = (closed, moved, open, counts = { closed: closed.length, moved: moved.length, open: open.length }, truncated = false) => ({ closed, moved, open, counts, truncated });
  const event = (step, tabs) => controlEvent({ name: 'close.progress', operation: op, step, ...(tabs === undefined ? {} : { tabs }) });
  const tabs = of([t1], [t2], []);
  assert.deepEqual(event('closed'), { closeProgress: { operation: op, step: 'closed' } });
  assert.deepEqual(event('partial', tabs), { closeProgress: { operation: op, step: 'partial', tabs } });
  assert.deepEqual(event('partial'), { closeProgress: { operation: op, step: 'partial' } });
  assert.deepEqual(event('aborted', of([], [t2], [t1])).closeProgress.tabs, of([], [t2], [t1]));
  // A large group: some ids, the whole counts; split over the three lists too.
  const big = of([], [], [t1, t2], { closed: 0, moved: 0, open: 1100 }, true);
  assert.deepEqual(event('declined', big).closeProgress.tabs, big);
  assert.deepEqual(event('refused', big).closeProgress.tabs, big);
  const split = of([t1], [t2], [t3], { closed: 300, moved: 150, open: 2 }, true);
  assert.deepEqual(event('partial', split).closeProgress.tabs, split);
  assert.deepEqual(event('changed', of([], [t2], [], { closed: 0, moved: 4, open: 7 }, true)).closeProgress.tabs.counts, { closed: 0, moved: 4, open: 7 });
  assert.deepEqual(event('partial', of([], [], [], { closed: 5000, moved: 1, open: 0 }, true)).closeProgress.tabs.counts, { closed: 5000, moved: 1, open: 0 });
  for (const [step, bad] of [
    ['closed', tabs], ['closing', tabs], ['prompt', tabs],
    // The shape: every key, nothing else; no list or count left out.
    ['partial', { ...tabs, url: 'x' }], ['partial', { closed: [t1], moved: [t2], open: [] }], ['partial', { closed: [t1], moved: [t2], open: [], counts: tabs.counts }],
    ['partial', { closed: [t1], moved: [t2], counts: tabs.counts, truncated: false }], ['partial', { ...tabs, counts: { closed: 1, moved: 1 } }],
    ['partial', { ...tabs, counts: { ...tabs.counts, total: 2 } }], ['partial', { ...tabs, truncated: 'no' }], ['partial', [t1]], ['partial', null],
    // Ids: tab ids only, each once, within a group's listed members.
    ['partial', of([t1], [t1], [])], ['partial', of(['https://example.com'], [t2], [])], ['partial', of([t1], [t2], [{}])],
    ['partial', of(Array.from({ length: 1024 }, (_, n) => id(n + 10)), [t2], [])],
    // Counts: whole numbers, never fewer than a list holds, at least one tab.
    ['partial', of([t1], [t2], [], { closed: 0, moved: 1, open: 0 }, true)], ['partial', of([t1, t3], [t2], [], { closed: 1, moved: 2, open: 0 }, true)], ['partial', of([t1], [t2], [], { closed: 1.5, moved: 1, open: 0 }, true)],
    ['partial', of([t1], [t2], [], { closed: -1, moved: 1, open: 0 }, true)], ['partial', of([t1], [t2], [], { closed: '2', moved: 1, open: 0 }, true)],
    ['partial', of([t1], [t2], [], { closed: 2 ** 53, moved: 1, open: 0 }, true)], ['declined', of([], [], [])],
    // truncated exactly when a list is shorter than its count.
    ['partial', of([t1], [t2], [], undefined, true)], ['declined', of([], [], [t1], { closed: 0, moved: 0, open: 9 }, false)],
    // The counts what the step says.
    ['partial', of([], [t2], [t1])], ['partial', of([t1], [], [])], ['partial', of([], [], [], { closed: 3, moved: 0, open: 0 }, true)],
    ['declined', of([t1], [], [t2])], ['declined', of([], [t1], [t2])], ['refused', of([], [t1], [])], ['refused', of([], [], [], { closed: 1, moved: 0, open: 4 }, true)],
    ['aborted', of([], [], [t1])], ['changed', of([], [], [t1, t2])], ['aborted', of([t1], [t2], [])],
  ]) assert.equal(event(step, bad), null, step + ' ' + JSON.stringify(bad).slice(0, 100));
  assert.equal(controlEvent({ name: 'close.progress', operation: op, step: 'partial', tabs, extra: 1 }), null);
  assert.equal(controlEvent({ name: 'close.progress', operation: op, step: 'partial', title: 'x' }), null);
});
