// `beside app start`: runs the Beside.app this CLI is part of, and nothing
// else. It is the only command that starts the app.
//
// - The app is launched through LaunchServices (/usr/bin/open, an argument
//   array, never a shell string) with BESIDE_LAUNCH_ID=<new id>. The browser
//   parent hands that id to its service only (Beside.sys.mjs), and the start
//   counts as done when an instance of this installation answers the control
//   handshake with app.status instance.launchId equal to it. What `open`
//   prints is never taken as success.
// - Profiles: the default one, or --profile-dir (an existing folder, given to
//   Firefox as --profile, compared with running instances by its location
//   digest). --profile only matches running instances: stopped profiles are
//   not resolved by id (no profile database is read; P07).
// - Nothing is launched when the wanted instance is already running, or when
//   another Beside installation might hold the same profile.
// - Concurrent starts of the same app and profile launch once, across
//   processes: see "Launch records" below.
// - A timeout or Ctrl-C ends the waiting only, also while /usr/bin/open itself
//   is still running: the launcher is left to finish (never killed, never
//   holding this process), and the app keeps starting.
import { closeSync, constants, fstatSync, linkSync, lstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { ControlError, LAUNCH_ID, LOCATION } from './protocol.mjs';
import { locationDigest, prepareDirectory, readRecords } from './discovery.mjs';
import { connect } from './client.mjs';

export const LAUNCH_TTL = 120000;
// How long a launch record that is not a whole record (or a removal right, a
// `.rm-` link) is left to the process that may still be writing (removing) it.
export const RECORD_GRACE = 10000;
const POLL = 200;
const LAUNCH_SCHEMA = 1;
const RECORD_LIMIT = 4096;
const BIG = { bigint: true };

// The app bundle around a payload folder (<X>.app/Contents/Resources/beside),
// or null when the payload is not inside one (a source checkout).
export function appBundle(payload) {
  let real;
  try { real = realpathSync(payload); } catch { return null; }
  const resources = dirname(real), contents = dirname(resources), bundle = dirname(contents);
  if (basename(real) !== 'beside' || basename(resources) !== 'Resources' || basename(contents) !== 'Contents' || !bundle.endsWith('.app')) return null;
  let plist;
  try { plist = readFileSync(join(contents, 'Info.plist'), 'utf8'); } catch { return null; }
  const executable = /<key>CFBundleExecutable<\/key>\s*<string>([^<>/]{1,64})<\/string>/.exec(plist)?.[1];
  if (!executable) return null;
  try {
    const stat = statSync(join(contents, 'MacOS', executable));
    if (!stat.isFile() || !(stat.mode & 0o111)) return null;
  } catch { return null; }
  return { bundle, installation: locationDigest('installation', real) };
}

// --profile-dir: an existing directory of this user, by its real path.
export function profileFolder(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw new ControlError('usage_error', '--profile-dir에는 이미 있는 profile 폴더의 절대 경로를 써 주세요.');
  let real, stat;
  try { real = realpathSync(path); stat = statSync(real); } catch { throw new ControlError('usage_error', '--profile-dir 폴더를 찾지 못했어요. 이미 있는 폴더만 쓸 수 있어요.', { option: 'profile-dir' }); }
  if (!stat.isDirectory() || stat.uid !== process.getuid()) throw new ControlError('usage_error', '--profile-dir은 이 사용자의 폴더여야 해요.', { option: 'profile-dir' });
  return { path: real, location: locationDigest('profile', real) };
}

// The OS launcher as `open` for startApp: `program` (/usr/bin/open) as a child
// without stdio. Once the caller stops waiting (signal) the child is
// unreferenced, not killed: LaunchServices may already be starting the app,
// and this process can exit while the launcher finishes on its own.
export function osLauncher(program) {
  return (args, { signal } = {}) => new Promise((resolve, reject) => {
    const child = spawn(program, args, { stdio: 'ignore', env: { PATH: '/usr/bin:/bin' } });
    let settled = false;
    const release = () => child.unref();
    const settle = (error, code) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', release);
      if (error) reject({ code: Number.isSafeInteger(code) ? code : null }); else resolve();
    };
    if (signal?.aborted) release(); else signal?.addEventListener('abort', release, { once: true });
    child.once('error', () => settle(true, null));
    child.once('exit', code => settle(code !== 0, code));
  });
}

const pause = (ms, signal) => new Promise(resolve => {
  const timer = setTimeout(done, ms);
  function done() { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); }
  signal?.addEventListener('abort', done, { once: true });
});

// Every instance in the control directory that answers app.status; the others
// (stale records, other protocol versions) with their error code.
export async function survey(directory, { signal, timeout = 2000, skip = new Set() } = {}) {
  const { records } = readRecords(directory);
  const answers = await Promise.all(records.filter(record => !skip.has(record.instanceId)).map(async record => {
    let connection;
    try {
      connection = await connect(record, { signal, timeout });
      return { record, status: (await connection.request('app.status', {}, { signal })).result };
    } catch (error) { return { record, error }; }
    finally { connection?.close(); }
  }));
  if (signal?.aborted) throw signal.reason;
  return { running: answers.filter(item => item.status), unavailable: answers.filter(item => item.error) };
}

// Launch records. One per app and profile (launch-<installation>-<profile>.json,
// 0600) names the launch every other caller waits for:
// - Published whole: written to a private temporary file, then hard-linked to
//   its name, which fails if a record is there. Readers never see a partial
//   record of this version.
// - Removed only while it is the record that was judged (its identity: device,
//   inode, modification time), by its owner when the launch ends or by any
//   caller once it expired (LAUNCH_TTL), so a newer record of another launch
//   is never removed by an older owner's or another caller's cleanup. The
//   right to remove one identity is a hard link named after it (`.rm-<id>`),
//   held by one process at a time.
// - A record that is not a whole record (another writer between creating and
//   writing it, or damaged) is waited for as a launch in progress, and
//   removed once it has not changed for RECORD_GRACE.
function launchPath(directory, installation, key) { return join(directory, `launch-${installation.slice(0, 12)}-${key.slice(0, 12)}.json`); }
const identity = stat => `${stat.dev}-${stat.ino}-${stat.mtimeNs}`;
const untrusted = (path, problem) => new ControlError('control_untrusted', undefined, { path, problem });

function readLaunch(path) {
  let fd;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw untrusted(path, error.code === 'ELOOP' ? 'link' : error.code);
  }
  try {
    const stat = fstatSync(fd, BIG);
    if (!stat.isFile()) throw untrusted(path, 'type');
    let value = null;
    if (stat.uid === BigInt(process.getuid()) && (stat.mode & 0o077n) === 0n && stat.size <= BigInt(RECORD_LIMIT)) {
      const buffer = Buffer.alloc(Number(stat.size));
      let offset = 0;
      while (offset < buffer.length) { const count = readSync(fd, buffer, offset, buffer.length - offset, offset); if (!count) break; offset += count; }
      try { value = JSON.parse(buffer.subarray(0, offset).toString('utf8')); } catch { value = null; }
    }
    return { key: identity(stat), modified: Number(stat.mtimeMs), value };
  } finally { closeSync(fd); }
}

// What is at a launch record's name now: null (nothing), or { key, state }
// with state fresh (launchId: the launch to wait for), writing (not a whole
// record yet) or stale (expired, or not a whole record for RECORD_GRACE).
export function inspectLaunch(path, now) {
  const found = readLaunch(path);
  if (!found) return null;
  const { key, modified, value } = found;
  if (value && value.schema === LAUNCH_SCHEMA && LAUNCH_ID.test(value.launchId) && Number.isSafeInteger(value.at)) {
    return { key, state: now - value.at < LAUNCH_TTL && value.at <= now + 5000 ? 'fresh' : 'stale', launchId: value.launchId };
  }
  return { key, state: now - modified < RECORD_GRACE && modified <= now + 5000 ? 'writing' : 'stale' };
}

// Publishes `record` at `path`, or null when another record is there. Returns
// the published record's identity, which its removal names.
export function claimLaunch(path, record) {
  const temporary = `${path}.new-${randomBytes(6).toString('hex')}`;
  let fd;
  try { fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); }
  catch (error) { throw untrusted(temporary, error.code); }
  try {
    let key;
    try {
      const data = Buffer.from(JSON.stringify(record) + '\n');
      let offset = 0;
      while (offset < data.length) offset += writeSync(fd, data, offset);
      key = identity(fstatSync(fd, BIG));
    } finally { closeSync(fd); }
    try { linkSync(temporary, path); }
    catch (error) { if (error.code === 'EEXIST') return null; throw error; }
    return key;
  } catch (error) {
    // Nothing was launched: the record could not be written or published.
    throw error instanceof ControlError ? error : new ControlError('launch_failed', undefined, { stage: 'record', problem: typeof error?.code === 'string' ? error.code : null });
  } finally {
    try { unlinkSync(temporary); } catch { /* not created or gone */ }
  }
}

// Removes the record at `path` only while it is the one with identity `key`.
// removed | gone (nothing there) | changed (another record is there, kept) |
// busy (another process is removing it; look again later).
export function removeLaunch(path, key, now = Date.now()) {
  const right = `${path}.rm-${key}`;
  try { linkSync(path, right); }
  catch (error) {
    if (error.code === 'ENOENT') return 'gone';
    if (error.code !== 'EEXIST') throw untrusted(path, error.code);
    // Held by another process. One killed while holding it left the link: once
    // nothing changed it for RECORD_GRACE, the right is given up for the next try.
    try { if (now - Number(lstatSync(right, BIG).ctimeMs) >= RECORD_GRACE) unlinkSync(right); } catch { /* gone */ }
    return 'busy';
  }
  try {
    if (identity(lstatSync(right, BIG)) !== key) return 'changed';
    // Only the holder of this right removes this identity. Moving it away
    // first keeps the check exact even for a holder whose right was given up
    // while it was suspended: what it moved is put back unless it is `key`.
    const moved = `${path}.old-${randomBytes(6).toString('hex')}`;
    try { renameSync(path, moved); } catch (error) { if (error.code === 'ENOENT') return 'gone'; throw untrusted(path, error.code); }
    if (identity(lstatSync(moved, BIG)) === key) { unlinkSync(moved); return 'removed'; }
    try { linkSync(moved, path); } catch { /* a newer record is there */ }
    unlinkSync(moved);
    return 'changed';
  } finally {
    try { unlinkSync(right); } catch { /* given up meanwhile */ }
  }
}

// Temporary names left by a process killed while claiming or removing.
function sweep(path, now) {
  const directory = dirname(path), name = basename(path);
  for (const entry of readdirSync(directory)) {
    if (!entry.startsWith(name + '.new-') && !entry.startsWith(name + '.old-')) continue;
    try { const stat = lstatSync(join(directory, entry)); if (now - stat.ctimeMs >= LAUNCH_TTL) unlinkSync(join(directory, entry)); } catch { /* gone */ }
  }
}

// Runs `tasks` (each given its own signal) until the first settles, then ends
// the others and waits until they have: no poll, timer or connection of a
// losing task outlives this call.
async function first(signal, tasks) {
  if (signal?.aborted) throw signal.reason;
  const local = new AbortController();
  const forward = () => local.abort(signal.reason);
  signal?.addEventListener('abort', forward, { once: true });
  const running = tasks.map(task => task(local.signal));
  try { return await Promise.race(running); }
  finally {
    signal?.removeEventListener('abort', forward);
    local.abort(new ControlError('cancelled'));
    await Promise.allSettled(running);
  }
}

const live = item => ['ready', 'degraded'].includes(item.status.instance.state);

// Polls until the instance launched with `launchId` answers and is past
// starting. Records seen before the launch are not asked again.
async function awaitLaunch({ directory, installation, launchId, signal, skip }) {
  for (;;) {
    const { running } = await survey(directory, { signal, skip });
    const own = running.find(item => item.status.instance.launchId === launchId);
    if (own) {
      if (own.status.app.installation !== installation) throw new ControlError('control_untrusted', undefined, { reason: 'launch_id_from_other_app' });
      if (own.status.instance.state === 'stopping') throw new ControlError('app_stopping', undefined, { launchId });
      if (live(own)) return own;
    }
    await pause(POLL, signal);
    if (signal?.aborted) throw signal.reason;
  }
}

// Waits while the record at `path` is still `seen` (same identity and state).
async function whileSame(path, seen, now, signal) {
  for (;;) {
    const current = inspectLaunch(path, now());
    if (current?.key !== seen.key || current.state !== seen.state) return null;
    await pause(POLL, signal);
    if (signal?.aborted) throw signal.reason;
  }
}

// Asks the launcher and waits for its answer until `signal`. A launcher still
// running then is left to finish; if it fails later, nothing was launched and
// `failedLate` releases the launch record.
function request(open, args, signal, failedLate) {
  const asked = Promise.resolve().then(() => open(args, { signal }));
  return new Promise((resolve, reject) => {
    let waiting = true;
    const stop = () => { waiting = false; reject(signal.reason); };
    signal?.addEventListener('abort', stop, { once: true });
    asked.then(() => {
      signal?.removeEventListener('abort', stop);
      if (waiting) { waiting = false; resolve(); }
    }, error => {
      signal?.removeEventListener('abort', stop);
      if (waiting) { waiting = false; reject(new ControlError('launch_failed', undefined, { exitCode: Number.isSafeInteger(error?.code) ? error.code : null })); }
      else failedLate();
    });
  });
}

// What was decided, before anything is launched: the instances that already
// are the wanted one, or the reason not to launch.
function decide({ installation, profile, running, unavailable }) {
  const ours = running.filter(item => item.status.app.installation === installation);
  const others = running.filter(item => item.status.app.installation !== installation);
  if (profile.kind === 'id') {
    const matching = running.filter(item => item.status.profile.id.startsWith(profile.id));
    if (matching.some(item => ours.includes(item))) return { running: matching.filter(item => ours.includes(item)) };
    if (matching.length) return { refuse: new ControlError('other_app_running', undefined, { instances: matching.map(item => item.record.instanceId) }) };
    return { refuse: new ControlError('not_implemented', '실행 중이 아닌 profile은 ID로 시작할 수 없어요(실행하지 않은 profile 목록은 P07 범위). --profile-dir로 profile 폴더를 지정하거나 기본 profile로 시작해 주세요.',
      { option: 'profile', stage: 'P07' }) };
  }
  if (profile.kind === 'directory') {
    const matching = running.filter(item => item.status.profile.location === profile.location);
    if (matching.some(item => ours.includes(item))) return { running: matching.filter(item => ours.includes(item)) };
    if (matching.length) return { refuse: new ControlError('other_app_running', undefined, { instances: matching.map(item => item.record.instanceId) }) };
    return { launch: true };
  }
  // The default profile is whatever Firefox picks; any instance of this app
  // means it is running, and another app might hold that profile.
  if (ours.length) return { running: ours };
  const foreign = [...others.map(item => item.record.instanceId), ...unavailable.filter(item => item.error?.code === 'protocol_mismatch').map(item => item.record.instanceId)];
  if (foreign.length) return { refuse: new ControlError('other_app_running', undefined, { instances: foreign }) };
  return { launch: true };
}

const ENDED = ['wait_timeout', 'interrupted'];
const HANDOFFS = 3;

// open: (args, { signal }) => Promise<void>, rejecting with { code } when the
// launcher fails (osLauncher). Resolves { outcome, startedBy, launchId,
// instances: [app.status answers] }.
export async function startApp({ app, profile, background = false, directory, open, signal, now = Date.now }) {
  if (!app) throw new ControlError('unsupported', '이 CLI는 Beside.app 안에 있지 않아 앱을 시작할 수 없어요. 앱에 딸린 CLI(Beside.app/Contents/Resources/beside/cli/beside)를 써 주세요.');
  if (!LOCATION.test(app.installation)) throw new ControlError('internal_error');
  prepareDirectory(directory);
  const key = profile.kind === 'directory' ? profile.location : 'default';
  const path = launchPath(directory, app.installation, key);
  const running = decision => ({ outcome: 'running', startedBy: null, launchId: null, instances: decision.running.map(item => item.status) });
  sweep(path, now());
  let handoffs = 0;
  for (;;) {
    if (signal?.aborted) throw signal.reason;
    const found = await survey(directory, { signal });
    const decision = decide({ installation: app.installation, profile, ...found });
    if (decision.refuse) throw decision.refuse;
    if (decision.running) return running(decision);
    const skip = new Set([...found.running, ...found.unavailable].map(item => item.record.instanceId));
    const launchId = randomBytes(12).toString('hex');
    const mine = claimLaunch(path, { schema: LAUNCH_SCHEMA, launchId, pid: process.pid, at: now() });
    if (!mine) {
      const other = inspectLaunch(path, now());
      if (!other) continue; // Released meanwhile: look again.
      if (other.state === 'stale') {
        if (removeLaunch(path, other.key, now()) === 'busy') await pause(POLL, signal);
        continue;
      }
      if (other.state === 'writing') { await whileSame(path, other, now, signal); continue; }
      // Another caller is launching this app and profile: wait for that launch,
      // or for its record to go (failed, released, expired).
      const waited = await first(signal, [
        own => awaitLaunch({ directory, installation: app.installation, launchId: other.launchId, signal: own, skip }),
        own => whileSame(path, other, now, own)]);
      if (waited) return { outcome: 'started', startedBy: 'other', launchId: other.launchId, instances: [waited.status] };
      if (++handoffs > HANDOFFS) throw new ControlError('launch_failed', undefined, { reason: 'concurrent_launch_ended' });
      continue; // Its launch record went away without an instance: look again.
    }
    const release = () => removeLaunch(path, mine, now());
    let requested = false;
    try {
      // Another caller may have finished a launch between the survey and the claim.
      const again = decide({ installation: app.installation, profile, ...await survey(directory, { signal }) });
      if (again.refuse) throw again.refuse;
      if (again.running) { release(); return running(again); }
      if (signal?.aborted) throw signal.reason; // Ended before anything was asked: nothing is launched.
      const args = [...(profile.kind === 'directory' ? ['-n'] : []), ...(background ? ['-g'] : []), '--env', `BESIDE_LAUNCH_ID=${launchId}`, '-a', app.bundle,
        ...(profile.kind === 'directory' ? ['--args', '--profile', profile.path] : [])];
      requested = true;
      await request(open, args, signal, release);
      const launched = await awaitLaunch({ directory, installation: app.installation, launchId, signal, skip });
      release();
      return { outcome: 'started', startedBy: 'this', launchId, instances: [launched.status] };
    } catch (error) {
      // Waiting ended (timeout, Ctrl-C) after the launch was asked: the app may
      // still be starting, and the launch record keeps other callers from
      // launching it again meanwhile (until it expires or a late launcher
      // failure releases it).
      if (requested && signal?.aborted) throw new ControlError(ENDED.includes(signal.reason?.code) ? signal.reason.code : 'interrupted', undefined, { launchId });
      release();
      throw error;
    }
  }
}
