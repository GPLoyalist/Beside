// Where running Beside instances announce their control socket. One directory
// per OS user, never a scan of Firefox or other apps' profiles.
//
// <dir>/<instanceId>.json  record: socket path, profile id, handshake credential (0600)
// <dir>/<instanceId>.sock  the instance's control socket (0600)
//
// The directory must be a real directory owned by this user with no group or
// other access; anything else is refused rather than repaired.
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import { ControlError, INSTANCE_ID, PROFILE_ID, PROTOCOL } from './protocol.mjs';

export const RECORD_SCHEMA = 1;
export const RECORD_LIMIT = 8192;
// sun_path is 104 bytes on macOS and 108 on Linux, including the terminator.
export const SOCKET_PATH_LIMIT = 100;
const RECORD_NAME = /^([a-f0-9]{24})\.json$/;

// The app's service is started with a fixed environment, so both sides must
// agree without it: /tmp/beside-<uid>. BESIDE_CONTROL_DIR is for tests and
// development runs that start both the service and the CLI themselves.
export function controlDirectory({ env = process.env, uid = process.getuid?.() } = {}) {
  const override = env.BESIDE_CONTROL_DIR;
  if (override !== undefined && override !== '') {
    if (!isAbsolute(override)) throw new ControlError('control_untrusted', 'BESIDE_CONTROL_DIR must be an absolute path');
    return override;
  }
  if (!Number.isSafeInteger(uid)) throw new ControlError('unsupported', '이 운영체제에서는 Beside 제어 연결을 지원하지 않아요.');
  let tmp = '/tmp';
  try { tmp = realpathSync('/tmp'); } catch { /* keep /tmp */ }
  return join(tmp, `beside-${uid}`);
}

const owner = () => process.getuid();

function checkStat(stat, kind) {
  if (stat.uid !== owner()) return 'owner';
  if ((stat.mode & 0o077) !== 0) return 'mode';
  if (kind === 'directory' && !stat.isDirectory()) return 'type';
  if (kind === 'file' && !stat.isFile()) return 'type';
  if (kind === 'socket' && !stat.isSocket()) return 'type';
  return null;
}

// Read-only check for the CLI: false when absent (nothing is running).
export function inspectDirectory(directory) {
  let stat;
  try { stat = lstatSync(directory); } catch (error) { if (error.code === 'ENOENT') return false; throw new ControlError('control_untrusted'); }
  const problem = stat.isSymbolicLink() ? 'link' : checkStat(stat, 'directory');
  if (problem) throw new ControlError('control_untrusted', undefined, { path: directory, problem });
  return true;
}

// The broker creates the directory with 0700; an existing one must already be safe.
export function prepareDirectory(directory) {
  try { mkdirSync(directory, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw new ControlError('control_untrusted', undefined, { path: directory, problem: error.code }); }
  inspectDirectory(directory);
  const socket = socketPath(directory, '0'.repeat(24));
  if (Buffer.byteLength(socket) > SOCKET_PATH_LIMIT) throw new ControlError('unsupported', '제어 socket 경로가 너무 길어요.', { length: Buffer.byteLength(socket) });
  return directory;
}

export const socketPath = (directory, instanceId) => join(directory, instanceId + '.sock');
export const recordPath = (directory, instanceId) => join(directory, instanceId + '.json');

export function validRecord(record, directory) {
  return record && record.schema === RECORD_SCHEMA && record.protocol === PROTOCOL && INSTANCE_ID.test(record.instanceId) &&
    PROFILE_ID.test(record.profileId) && Number.isSafeInteger(record.pid) && record.pid > 0 &&
    Array.isArray(record.supportedVersions) && record.supportedVersions.length <= 16 && record.supportedVersions.every(Number.isSafeInteger) &&
    record.socket === socketPath(directory, record.instanceId) && /^[a-f0-9]{64}$/.test(record.credential) &&
    typeof record.startedAt === 'string' && record.startedAt.length <= 40;
}

// Atomic: readers see the old record, the new one, or none; never a partial file.
export function writeRecord(directory, record) {
  const target = recordPath(directory, record.instanceId);
  const temporary = `${target}.tmp-${randomBytes(6).toString('hex')}`;
  const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    try { writeSync(fd, JSON.stringify(record) + '\n'); } finally { closeSync(fd); }
    renameSync(temporary, target);
  } catch (error) {
    // Only this call's own temporary file (created with O_EXCL above) is removed.
    try { unlinkSync(temporary); } catch { /* not created or already renamed */ }
    throw error;
  }
  return target;
}

// A digest that names a folder without its path: the app installation (its
// payload folder) or a profile folder. The app and the CLI compute the same one.
export function locationDigest(kind, path) {
  let real = path;
  try { real = realpathSync(path); } catch { /* digest the given path */ }
  return createHash('sha256').update(`beside-${kind} ${real}`).digest('hex').slice(0, 24);
}

// One small JSON file of this user in the control directory (a record or a
// launch record): { value } or { problem }. A link is never followed.
export function readPrivateJson(path) { const { record, problem } = readRecord(path); return problem ? { problem } : { value: record }; }

function readRecord(path) {
  // O_NOFOLLOW: a link planted in place of a record is not followed.
  let fd;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { return { problem: error.code === 'ENOENT' ? 'gone' : 'unreadable' }; }
  try {
    const stat = fstatSync(fd);
    const problem = checkStat(stat, 'file') || (stat.size > RECORD_LIMIT ? 'size' : null);
    if (problem) return { problem };
    const buffer = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < buffer.length) { const count = readSync(fd, buffer, offset, buffer.length - offset, offset); if (!count) break; offset += count; }
    try { return { record: JSON.parse(buffer.subarray(0, offset).toString('utf8')) }; } catch { return { problem: 'format' }; }
  } finally { closeSync(fd); }
}

// Every record in the directory, each either usable or with the reason it is
// ignored. Socket reachability is checked by the client, not here.
export function readRecords(directory) {
  if (!inspectDirectory(directory)) return { records: [], ignored: [] };
  const records = [], ignored = [];
  for (const name of readdirSync(directory).sort()) {
    const match = RECORD_NAME.exec(name);
    if (!match) continue;
    const { record, problem } = readRecord(join(directory, name));
    if (problem === 'gone') continue;
    if (problem || !validRecord(record, directory) || record.instanceId !== match[1]) { ignored.push({ instanceId: match[1], reason: problem || 'format' }); continue; }
    let socket;
    try { socket = lstatSync(record.socket); } catch { records.push({ ...record, socketPresent: false }); continue; }
    const socketProblem = socket.isSymbolicLink() ? 'link' : checkStat(socket, 'socket');
    if (socketProblem) { ignored.push({ instanceId: record.instanceId, reason: 'socket-' + socketProblem }); continue; }
    records.push({ ...record, socketPresent: true });
  }
  return { records, ignored };
}

// The packaged payload's build fingerprint (build-info.json next to src/ and
// cli/), or null in a source checkout.
export function buildFingerprint(url) {
  try { const digest = JSON.parse(readFileSync(url, 'utf8')).inputSha256; return /^[a-f0-9]{64}$/.test(digest) ? digest.slice(0, 12) : null; }
  catch { return null; }
}
