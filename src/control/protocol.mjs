// Beside control protocol: framing, handshake proofs, error codes and exit
// codes shared by the app's control broker and the `beside` CLI.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { SETTINGS_PROTOCOL_ERRORS } from './settings-contract.mjs';

export const PROTOCOL = 'beside-control';
export const PROTOCOL_VERSION = 1;
export const SUPPORTED_VERSIONS = Object.freeze([1]);
// One JSON object per line. Frames to the app are small.
export const FRAME_LIMIT = 64 * 1024;
// Frames from the app (a tabs list with URLs and titles, a page read) may be
// larger. The browser parent bounds such an answer before it leaves
// (TABS_LIST_BYTES; a page read's whole answer to PAGE_LIMITS.bytes).
export const RESPONSE_FRAME_LIMIT = 1024 * 1024;
export const WINDOW_ID = /^w[a-f0-9]{16}$/;
// A tab for as long as Firefox keeps it open, also after it moves to another
// window; a new one after a restart. Never reused for another tab.
export const TAB_ID = /^t[a-f0-9]{16}$/;
// One entry of a window's closed tabs (SessionStore's list behind History >
// Recently Closed Tabs), as tabs closed lists it: random per instance, never
// reused, and never an open tab's id. It names that entry only: once the entry
// is reopened or gone from the list, it names nothing.
export const CLOSED_TAB_ID = /^c[a-f0-9]{16}$/;
// An open tab group (groups list/create/update/remove): random per instance and
// per group element, never Firefox's own group id (a timestamp it may give
// again to another group, and keeps for a group dragged to another window,
// where Firefox makes a new group element). Once that element is gone (its
// last tab left, it was ungrouped or closed, moved to another window) the id
// names nothing, also when a group with the same Firefox id comes back.
export const GROUP_ID = /^g[a-f0-9]{16}$/;
// The document a tab shows (its window global), so a navigation is seen as a change.
export const DOCUMENT_ID = /^d[0-9]{1,20}$/;
// One navigation tabs open/navigate asked for; random, never reused.
export const NAVIGATION_ID = /^n[a-f0-9]{16}$/;
// One page snapshot (page snapshot) of one tab's document, and one element it
// listed: random per instance, never reused, never the AI's element refs. They
// name what they named while that tab shows that document at that URL; then
// nothing (stale), never another document or element.
export const SNAPSHOT_ID = /^s[a-f0-9]{16}$/;
export const ELEMENT_REF = /^e[a-f0-9]{16}$/;
export const INSTANCE_ID = /^[a-f0-9]{24}$/;
export const PROFILE_ID = /^[a-f0-9]{32}$/;
export const NONCE = /^[a-f0-9]{64}$/;
export const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
// An event position: <instanceId>.<sequence>. 0 is "before the first event".
export const CURSOR = /^([a-f0-9]{24})\.(0|[1-9][0-9]{0,15})$/;
export const EVENT_TOPICS = Object.freeze(['app', 'window', 'operations']);
// A long-running operation of one instance: op_<instanceId>_<sequence>. The
// instance part routes it; after a restart it names no running instance.
export const OPERATION_ID = /^op_([a-f0-9]{24})_([1-9][0-9]{0,8})$/;
// Names one `app start` launch: passed to the app it starts and reported back by
// that instance only (app.status instance.launchId).
export const LAUNCH_ID = /^[a-f0-9]{24}$/;
// A digest that names an app installation or a profile folder without its path.
export const LOCATION = /^[a-f0-9]{24}$/;
// Operations one broker keeps (memory only): finished ones for `age`, at most `kept` in all.
export const OPERATION_LIMITS = Object.freeze({ kept: 64, age: 10 * 60000 });
// What a broker keeps for replay (memory only) and how much it lets wait unsent per connection.
export const EVENT_LIMITS = Object.freeze({ events: 1024, age: 10 * 60000, pendingBytes: 256 * 1024, subscriptions: 16, subscriptionsPerClient: 4 });

export const cursorOf = (instanceId, seq) => `${instanceId}.${seq}`;
// { instanceId, seq } or null for anything that is not a cursor.
export function parseOperationId(value) {
  const match = typeof value === 'string' ? OPERATION_ID.exec(value) : null;
  return match ? { instanceId: match[1], seq: Number(match[2]) } : null;
}
export function parseCursor(value) {
  const match = typeof value === 'string' ? CURSOR.exec(value) : null;
  const seq = match ? Number(match[2]) : NaN;
  return match && Number.isSafeInteger(seq) ? { instanceId: match[1], seq } : null;
}

// Stable codes: clients branch on `code`, never on the translated message.
// exit: the CLI's process exit code. retryable: the same request may succeed later
// without the user changing anything.
export const ERRORS = Object.freeze({
  ...SETTINGS_PROTOCOL_ERRORS,
  usage_error: { exit: 2, retryable: false, message: '명령이나 옵션이 올바르지 않아요.' },
  invalid_params: { exit: 2, retryable: false, message: '명령 입력값이 올바르지 않아요.' },
  unknown_command: { exit: 2, retryable: false, message: '알 수 없는 명령이에요.' },
  target_ambiguous: { exit: 2, retryable: false, message: '실행 중인 Beside가 여러 개예요. --instance 또는 --profile로 대상을 지정해 주세요.' },
  app_not_running: { exit: 3, retryable: true, message: '실행 중인 Beside가 없어요.' },
  app_stopping: { exit: 3, retryable: true, message: 'Beside가 종료되는 중이에요.' },
  operation_not_found: { exit: 3, retryable: false, message: '이 instance에 그런 작업이 없어요. 끝난 지 오래됐거나 ID가 틀렸어요.' },
  instance_not_found: { exit: 3, retryable: false, message: '지정한 Beside 실행 instance를 찾지 못했어요.' },
  profile_not_found: { exit: 3, retryable: false, message: '지정한 profile로 실행 중인 Beside를 찾지 못했어요.' },
  control_unavailable: { exit: 3, retryable: true, message: 'Beside 제어 연결에 접속하지 못했어요. 앱이 종료됐거나 기록이 오래됐어요.' },
  unauthenticated: { exit: 4, retryable: false, message: 'Beside 제어 연결 인증에 실패했어요. 앱이 다시 시작됐다면 명령을 다시 실행해 주세요.' },
  interaction_required: { exit: 4, retryable: false, message: '화면에서 사용자의 확인이 필요해요.' },
  not_implemented: { exit: 5, retryable: false, message: '이 명령은 아직 구현되지 않았어요.' },
  unsupported: { exit: 5, retryable: false, message: '이 환경에서 지원하지 않는 기능이에요.' },
  protocol_mismatch: { exit: 5, retryable: false, message: 'CLI와 앱의 제어 protocol 버전이 달라요. 같은 Beside에 딸린 CLI를 사용해 주세요.' },
  request_id_conflict: { exit: 6, retryable: false, message: '같은 requestId로 다른 요청을 보냈어요.' },
  instance_changed: { exit: 6, retryable: false, message: '대상 Beside가 다시 시작됐어요. 대상을 다시 확인해 주세요.' },
  other_app_running: { exit: 6, retryable: false, message: '다른 위치의 Beside가 실행 중이에요. 두 앱이 같은 profile을 함께 열 수 없어 시작하지 않았어요. 그 앱을 종료하거나 그 앱에 딸린 CLI를 써 주세요.' },
  not_cancellable: { exit: 6, retryable: false, message: '이 작업은 지금 취소할 수 없어요. 이미 앱이 처리하기 시작했거나 끝났어요.' },
  stale_reference: { exit: 6, retryable: false, message: '대상이 바뀌었거나 닫혔어요. 목록을 다시 읽어 주세요.' },
  cursor_expired: { exit: 6, retryable: false, message: '이 cursor 이후의 이벤트가 더 이상 보관돼 있지 않아요. 상태(windows list 등)를 다시 읽고 cursor 없이 다시 구독해 주세요.' },
  outcome_unknown: { exit: 7, retryable: false, message: '요청 결과를 확인하지 못했어요. 상태를 직접 확인하기 전에는 다시 보내지 마세요.' },
  browser_unavailable: { exit: 7, retryable: true, message: '브라우저 창 정보를 읽지 못했어요.' },
  service_starting: { exit: 7, retryable: true, message: 'Beside가 시작되는 중이에요. 잠시 뒤 다시 실행해 주세요.' },
  busy: { exit: 7, retryable: true, message: '동시에 처리 중인 제어 요청이 너무 많아요.' },
  events_lagged: { exit: 7, retryable: true, message: '이벤트를 제때 읽지 않아 보관 범위를 넘었어요. 상태를 다시 읽고 cursor 없이 다시 구독해 주세요.' },
  cancelled: { exit: 7, retryable: true, message: '요청을 취소했어요.' },
  refused: { exit: 7, retryable: false, message: '앱이 요청을 받아들이지 않았어요.' },
  superseded: { exit: 7, retryable: false, message: '요청한 탐색이 끝나기 전에 다른 탐색이 그 자리를 대신했어요.' },
  launch_failed: { exit: 7, retryable: false, message: 'Beside를 실행하지 못했어요.' },
  control_untrusted: { exit: 7, retryable: false, message: 'Beside 제어 경로의 소유자·권한이나 응답을 신뢰할 수 없어요.' },
  internal_error: { exit: 7, retryable: false, message: 'Beside 제어 요청을 처리하지 못했어요.' },
  wait_timeout: { exit: 124, retryable: true, message: '응답을 기다리는 시간이 지났어요.' },
  interrupted: { exit: 130, retryable: true, message: '기다리기를 중단했어요.' },
});

export class ControlError extends Error {
  constructor(code, message = ERRORS[code]?.message, details = undefined) {
    super(message || ERRORS.internal_error.message);
    this.code = Object.hasOwn(ERRORS, code) ? code : 'internal_error';
    if (details !== undefined) this.details = details;
  }
}

// The wire form of an error. Unknown codes from a newer peer stay as sent but
// are treated as non-retryable failures by the CLI.
export function errorBody(error) {
  const code = error instanceof ControlError ? error.code : 'internal_error';
  return { code, message: error instanceof ControlError ? error.message : ERRORS.internal_error.message,
    retryable: ERRORS[code].retryable, ...(error?.details !== undefined ? { details: error.details } : {}) };
}

export const exitCode = code => ERRORS[code]?.exit ?? 7;

export const encode = value => JSON.stringify(value) + '\n';

// Splits a byte stream into JSON frames. Oversized or malformed input ends the
// connection; nothing is buffered past the frame limit.
export class FrameReader {
  constructor(limit = FRAME_LIMIT) { this.limit = limit; this.buffer = ''; }
  push(chunk) {
    this.buffer += chunk;
    const frames = [];
    let end;
    while ((end = this.buffer.indexOf('\n')) >= 0) {
      if (Buffer.byteLength(this.buffer.slice(0, end)) > this.limit) throw new ControlError('usage_error', 'Control frame too large');
      const line = this.buffer.slice(0, end); this.buffer = this.buffer.slice(end + 1);
      let value;
      try { value = JSON.parse(line); } catch { throw new ControlError('usage_error', 'Invalid control frame'); }
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ControlError('usage_error', 'Invalid control frame');
      frames.push(value);
    }
    if (Buffer.byteLength(this.buffer) > this.limit) throw new ControlError('usage_error', 'Control frame too large');
    return frames;
  }
}

// Handshake: the server proves it holds the credential of the record the client
// read; the client proves the same. The credential itself never crosses the socket.
export function proof(credential, role, instanceId, serverNonce, clientNonce) {
  return createHmac('sha256', Buffer.from(credential, 'hex'))
    .update(`${PROTOCOL}/${PROTOCOL_VERSION} ${role} ${instanceId} ${serverNonce} ${clientNonce}`).digest('hex');
}

export function sameProof(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' || !/^[a-f0-9]{64}$/.test(left) || !/^[a-f0-9]{64}$/.test(right)) return false;
  return timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'));
}

const canonical = value => Array.isArray(value) ? value.map(canonical)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;

// What makes two requests "the same" for requestId reuse.
export const requestHash = (method, target, params) =>
  createHash('sha256').update(JSON.stringify(canonical({ method, target: target ?? null, params: params ?? {} }))).digest('hex');
