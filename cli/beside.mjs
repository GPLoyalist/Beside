// `beside`: a thin client of the running app's control broker. Only `app
// start` starts the app (the Beside.app this file is part of); nothing reads
// Firefox profile files or runs a model. Run through the launcher next to this
// file, which uses the app's bundled Node.
//
// stdout: the result only (with --json exactly one JSON object; with --stream,
// for events subscribe, one JSON object per line). stderr: short diagnostics.
// Exit codes come from src/control/protocol.mjs ERRORS.
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { CLOSED_TAB_ID, ControlError, DOCUMENT_ID, ELEMENT_REF, ERRORS, EVENT_TOPICS, GROUP_ID, PROTOCOL_VERSION, REQUEST_ID, SNAPSHOT_ID, SUPPORTED_VERSIONS, TAB_ID, WINDOW_ID, exitCode, parseCursor, parseOperationId } from '../src/control/protocol.mjs';
import { COMMANDS, DOMAINS, FINAL_STATES, GROUP_COLORS, GROUP_LABEL, GROUP_LIMITS, PAGE_WAIT, RESIZE_RANGE, SIZE_STATES, capabilities, command as findByName, findCommand, schema, validate } from '../src/control/registry.mjs';
import { packagedBuild, controlDirectory, locationDigest } from '../src/control/discovery.mjs';
import { connect, discover, remoteError } from '../src/control/client.mjs';
import { appBundle, osLauncher, profileFolder, startApp } from '../src/control/launch.mjs';
import { AI_READ_COMMANDS } from '../src/control/ai-read-contract.mjs';
import { AI_TASK_COMMANDS, validTaskTabs, validTaskFiles } from '../src/control/ai-task-contract.mjs';
import { AI_WRITE_COMMANDS, AI_WRITE_LIMITS, validPrompt } from '../src/control/ai-write-contract.mjs';
import { SETTINGS_COMMANDS } from '../src/control/settings-contract.mjs';

const AI_READ_NAMES = new Set(AI_READ_COMMANDS.map(item => item.name));
const AI_WRITE_NAMES = new Set(AI_WRITE_COMMANDS.map(item => item.name));
const AI_TASK_NAMES = new Set(AI_TASK_COMMANDS.map(item => item.name));

const { version: VERSION, build: BUILD } = packagedBuild();
// The payload this CLI belongs to (Beside.app/Contents/Resources/beside, or the checkout).
const PAYLOAD = fileURLToPath(new URL('..', import.meta.url));
const INSTALLATION = locationDigest('installation', PAYLOAD);
const OPTIONS = {
  from: { type: 'string' }, to: { type: 'string' },
  http: { type: 'string' }, 'http-port': { type: 'string' }, ssl: { type: 'string' }, 'ssl-port': { type: 'string' }, socks: { type: 'string' }, 'socks-port': { type: 'string' }, 'socks-version': { type: 'string' }, bypass: { type: 'string' }, pac: { type: 'string' },
  name: { type: 'string' }, icon: { type: 'string' }, url: { type: 'string' }, title: { type: 'string' }, query: { type: 'string' },
  set: { type: 'boolean' }, json: { type: 'boolean' }, stream: { type: 'boolean' }, timeout: { type: 'string' },
  instance: { type: 'string' }, profile: { type: 'string' }, 'request-id': { type: 'string' },
  cursor: { type: 'string' }, topics: { type: 'string' },
  'profile-dir': { type: 'string' }, background: { type: 'boolean' },
  file: { type: 'string', multiple: true }, tab: { type: 'string', multiple: true }, window: { type: 'string' }, private: { type: 'boolean' }, select: { type: 'boolean' }, wait: { type: 'string' },
  index: { type: 'string' }, parent: { type: 'string' }, pinned: { type: 'string' }, muted: { type: 'string' }, 'bypass-cache': { type: 'boolean' },
  x: { type: 'string' }, y: { type: 'string' }, width: { type: 'string' }, height: { type: 'string' }, state: { type: 'string' }, fullscreen: { type: 'string' },
  tabs: { type: 'string' }, label: { type: 'string' }, color: { type: 'string' }, collapsed: { type: 'string' }, add: { type: 'string' }, remove: { type: 'string' },
  mode: { type: 'string' }, ready: { type: 'string' },
  output: { type: 'string' }, scope: { type: 'string' },
  action: { type: 'string' }, pending: { type: 'string' },
  level: { type: 'string' }, instructions: { type: 'string' }, result: { type: 'string' },
  order: { type: 'string' }, limit: { type: 'string' }, after: { type: 'string' }, revision: { type: 'string' }, offset: { type: 'string' },
  'if-revision': { type: 'string' },
  provider: { type: 'string' }, model: { type: 'string' }, account: { type: 'string' }, reasoning: { type: 'string' }, stdin: { type: 'boolean' }, 'key-stdin': { type: 'boolean' }, 'base-url': { type: 'string' },
  snapshot: { type: 'string' }, ref: { type: 'string' }, text: { type: 'string' }, value: { type: 'string' }, setting: { type: 'string' }, document: { type: 'string' },
  'case-sensitive': { type: 'string' }, 'entire-word': { type: 'string' }, 'match-diacritics': { type: 'string' }, highlight: { type: 'string' },
  help: { type: 'boolean', short: 'h' }, version: { type: 'boolean' },
};
// Options that belong to some commands only (registry `options`), and which ones.
const OWNED_OPTIONS = new Map();
for (const item of COMMANDS) for (const option of item.options || []) OWNED_OPTIONS.set(option, [...(OWNED_OPTIONS.get(option) || []), item]);
// Commands that wait for something themselves and end on --timeout/Ctrl-C with what they know.
const OWN_WAIT = new Set(['app.start', 'app.quit', 'operations.wait', 'windows.close', 'tabs.close', 'groups.remove', 'tabs.open', 'tabs.navigate', 'tabs.back', 'tabs.forward', 'tabs.reload', 'page.click', 'page.fill', 'page.select', 'page.find', 'page.scroll']);
for (const name of ['search-engines.default', 'search-engines.add', 'search-engines.remove', 'network.set']) OWN_WAIT.add(name);
OWN_WAIT.add('page.dialog');
for(const name of ['ui.panel','ui.conversation','page.reader','page.translate','site-data.clear']) OWN_WAIT.add(name);
OWN_WAIT.add('app.default-browser'); OWN_WAIT.add('extensions.install'); OWN_WAIT.add('extensions.update'); OWN_WAIT.add('app.restart'); OWN_WAIT.add('extensions.options');
OWN_WAIT.add('settings.set'); OWN_WAIT.add('settings.reset');
OWN_WAIT.add('page.screenshot');
OWN_WAIT.add('page.pdf'); OWN_WAIT.add('page.print'); OWN_WAIT.add('page.save');
for (const action of ['lock', 'exclude', 'include', 'unlock', 'settings', 'import', 'export', 'clear']) OWN_WAIT.add('passwords.' + action);
OWN_WAIT.add('permissions.set'); OWN_WAIT.add('permissions.reset');
for (const name of ["history.remove", "bookmarks.add", "bookmarks.update", "bookmarks.remove", "bookmarks.move", "bookmarks.import", "bookmarks.export", "downloads.list", "downloads.show", "downloads.wait", "downloads.pause", "downloads.resume", "downloads.cancel", "downloads.retry", "downloads.open", "downloads.reveal", "downloads.remove", "extensions.enable", "extensions.disable", "extensions.remove", "containers.create", "containers.update", "containers.remove"]) OWN_WAIT.add(name);
for (const name of AI_WRITE_NAMES) OWN_WAIT.add(name);
for (const name of AI_TASK_NAMES) OWN_WAIT.add(name);
// Commands that start one navigation in a tab and wait for it (tabLoad).
const LOADS = new Set(['tabs.open', 'tabs.navigate', 'tabs.back', 'tabs.forward', 'tabs.reload']);
const WAITS = ['none', 'commit', 'load'];
const DEFAULT_TIMEOUT = 10000;
const FINAL = new Set(FINAL_STATES);
const short = id => typeof id === 'string' ? id.slice(0, 8) : '-';

class Output {
  constructor(json) { this.json = json; }
  task(name, result) {
    if (result.files?.length) process.stderr.write(result.files.map(file => `beside: file ${JSON.stringify(file.name)} · ${file.mimeType} · ${file.size} bytes${file.truncated ? ' (content truncated)' : ''}`).join('\n') + '\n');
    const ok = result.outcome === 'completed';
    if (this.json) process.stdout.write(JSON.stringify({ ok, command: name, result }) + '\n');
    else if (result.answer) process.stdout.write(result.answer + (result.answer.endsWith('\n') ? '' : '\n'));
    process.stderr.write(`beside: session ${result.id} · run ${result.runId} · ${result.outcome}${result.truncated ? ' (answer truncated)' : ''}\n` +
      `beside session result ${result.id} ${result.runId} --instance ${result.instanceId}\n` +
      `beside session show ${result.id} --instance ${result.instanceId}\n` +
      `beside session stop ${result.id} --instance ${result.instanceId}\n` +
      `beside session resume ${result.id} --text '<follow-up>' --instance ${result.instanceId}\n`);
    process.exitCode = ok ? 0 : 2;
  }
  success(name, result, text) {
    const ok = name === 'downloads.wait' ? result.item.state === 'succeeded' && result.item.target.observation === 'stat' && result.item.target.exists === true
      : name !== 'session.compact' || result.outcome === 'completed';
    if (this.json) process.stdout.write(JSON.stringify({ ok, command: name, result }) + '\n');
    else if (text) process.stdout.write(text.endsWith('\n') ? text : text + '\n');
    process.exitCode = ok ? 0 : 2;
  }
  failure(error) {
    const value = error instanceof ControlError ? error : new ControlError('internal_error');
    const body = { code: value.code, message: value.message, retryable: ERRORS[value.code].retryable, ...(value.details !== undefined ? { details: value.details } : {}) };
    if (this.json) process.stdout.write(JSON.stringify({ ok: false, error: body }) + '\n');
    process.stderr.write(`beside: ${body.message} (${body.code})\n`);
    if (['wait_timeout', 'cancelled'].includes(body.code) && /^[a-f0-9-]{36}:[1-9][0-9]{0,15}$/.test(body.details?.id) && /^[a-f0-9]{24}$/.test(body.details?.instanceId)) {
      process.stderr.write(`beside downloads show ${body.details.id} --instance ${body.details.instanceId}\n관찰 종료는 다운로드 취소·파일 삭제가 아니에요.\n`);
    }
    // Only bounded identity fields, never arbitrary details or input values.
    // JSON quoting also keeps a peer's/control caller's terminal characters inert.
    if (body.code === 'outcome_unknown' && typeof body.details?.instanceId === 'string' && body.details.instanceId.length === 24 && /^[a-f0-9]+$/.test(body.details.instanceId) &&
        typeof body.details?.requestId === 'string' && body.details.requestId.length <= 64 && REQUEST_ID.test(body.details.requestId)) {
      process.stderr.write(`beside: instance ${displayText(body.details.instanceId)} · requestId ${displayText(body.details.requestId)}\n`);
    }
    process.exitCode = exitCode(value.code);
  }
}

const errorJson = value => ({ code: value.code, message: value.message, retryable: ERRORS[value.code].retryable, ...(value.details !== undefined ? { details: value.details } : {}) });

// --stream: one JSON object per line. Writes wait for a slow reader (the
// caller pauses the connection), and a closed stdout (the reader went away)
// ends the stream quietly.
class StreamOutput {
  constructor() {
    this.closed = false; this.onClosed = null;
    process.stdout.on('error', () => { if (this.closed) return; this.closed = true; this.onClosed?.(); });
  }
  // false when the reader is behind: wait for drain() before writing more.
  line(value) { return this.closed ? true : process.stdout.write(JSON.stringify(value) + '\n'); }
  drain(callback) { process.stdout.once('drain', callback); }
  failure(error) {
    const value = error instanceof ControlError ? error : new ControlError('internal_error');
    this.line({ type: 'error', error: errorJson(value) });
    process.stderr.write(`beside: ${value.message} (${value.code})\n`);
    process.exitCode = exitCode(value.code);
  }
  end(cursor, error) {
    this.line({ type: 'end', cursor, error: errorJson(error) });
    process.stderr.write(`beside: 구독을 끝냈어요: ${error.message} (${error.code}). 이어 받기: --cursor ${cursor}\n`);
    process.exitCode = exitCode(error.code);
  }
}

export function parseDuration(value) {
  const match = /^(\d{1,9})(ms|s|m)?$/.exec(value ?? '');
  if (!match) throw new ControlError('usage_error', '--timeout은 500ms, 10s, 2m 같은 형식이어야 해요.');
  const amount = Number(match[1]) * ({ ms: 1, s: 1000, m: 60000 }[match[2] || 'ms']);
  if (amount < 1 || amount > 3600000) throw new ControlError('usage_error', '--timeout은 1ms부터 60m까지 쓸 수 있어요.');
  return amount;
}

function helpText(words) {
  if (words.length) {
    const found = findCommand(words);
    if (!found || found.rest.length) throw new ControlError('unknown_command', undefined, { command: words.join(' ').slice(0, 128) });
    const item = found.command;
    if (item.status !== 'available') return `beside ${item.cli.join(' ')}\n  상태: 아직 구현되지 않음 (영역 ${item.domain} ${DOMAINS[item.domain]}, 예정 단계 ${item.stage})\n`;
    const target = item.scope === 'instance' ? '\n  대상: 실행 중인 instance 하나. 여러 개면 --instance 또는 --profile 필요' : item.scope === 'each-instance' ? '\n  대상: 실행 중인 모든 instance' : '';
    const output = item.stream ? '--stream 필요. 첫 줄 subscribed, 이벤트마다 event, 마지막 end (`beside schema events subscribe`)'
      : '기본 텍스트, --json이면 JSON 객체 하나';
    const usage = [...item.args.map(arg => `<${arg}>`), ...item.optionalArgs.map(arg => `[<${arg}>]`)].join(' ');
    const args = usage ? `\n  인자: ${usage}` : '';
    const options = item.options.length ? `\n  이 명령의 옵션: ${item.options.map(option => '--' + option).join(' ')}` : '';
    const wait = item.name === 'page.wait' ? '\n  기다림: 기본 5s, 최대 15s. 마지막 client의 취소·연결 종료는 서버 대기도 끝내요. instance당 미완료 wait 전송 최대 8개'
      : item.timeout ? `\n  기다림: 기본 ${item.timeout / 1000}s. --timeout·Ctrl-C는 기다리기만 끝내요` : '';
    const required = item.name === 'page.find' ? ' (--text <검색어> | --mode clear)' : item.name === 'page.scroll' ? ' (--x <CSS px> | --y <CSS px>)'
      : item.name === 'page.wait' ? ' (--ready <상태> | --snapshot <ID> --ref <ID> --state <상태>)'
      : item.name === 'exec' ? ' --window <windows-list-ID> --provider <id> --model <id> [--account <profileId>] (--text <텍스트> | --stdin)'
      : item.name === 'session.new' ? ' --provider <id> --model <id> [--account <profileId>] [--reasoning <level>]'
      : ['session.prompt', 'session.resume', 'session.queue', 'session.steer'].includes(item.name) ? ' (--text <텍스트> | --stdin)' : '';
    const search = item.name === 'session.search' ? '\n  검색 범위: partial/skipped는 이 페이지 기준. 다음 페이지가 partial=false여도 앞선 누락은 남아요. next를 수동으로 이어 읽으며 자동 페이지 조회는 하지 않아요.' : '';
    const tabUsage = ['exec', 'session.resume', 'session.queue'].includes(item.name) ? ' [--tab <tabs-list-ID> ... 최대 5개] [--file <path> ... 최대 5개; 선택 모델에 제출]'
      : item.name === 'session.steer' ? ' [--file <path> ... 최대 5개; 실행 모델에 제출]'
      : item.name === 'session.pending' ? ' [--action list|cancel|resume] [--pending <ID>]' : '';
    return `beside ${item.cli.join(' ')}${usage ? ' ' + usage : ''}${required}${tabUsage}\n  ${item.summary}${target}${args}${options}${wait}${search}\n  출력: ${output}\n`;
  }
  const available = COMMANDS.filter(item => item.status === 'available');
  const planned = COMMANDS.filter(item => item.status !== 'available');
  const width = Math.max(...available.map(item => item.cli.join(' ').length)) + 2;
  return [
    '사용법: beside [옵션] <명령>', '',
    '사용 가능한 명령:',
    ...available.map(item => `  ${item.cli.join(' ').padEnd(width)}${item.summary}`), '',
    '옵션:',
    '  --json               결과를 JSON 객체 하나로 stdout에 출력 (오류도 {"ok":false,...})',
    '  --timeout <시간>     기다릴 최대 시간. 500ms, 10s, 2m 형식, 기본 10s. 지나면 기다리기만 끝냄',
    '                       (--stream: 기본은 구독 시작까지만 10s, 지정하면 구독 전체의 길이.',
    '                        app start 기본 60s, app quit·operations wait 기본 30s; 앱의 작업은 계속됨)',
    '  --instance <ID>      대상 instance ID (전체 또는 앞 6자 이상)',
    '  --profile <ID>       대상 profile ID (전체 또는 앞 6자 이상)',
    '  --request-id <ID>    요청 ID. 같은 ID·같은 요청을 다시 보내면 앱이 처음 답을 돌려줌',
    '  --stream             events subscribe 전용. 이벤트를 한 줄에 JSON 객체 하나로(NDJSON) 계속 출력',
    '  --cursor <cursor>    events subscribe: 이 cursor 다음 이벤트부터 이어 받기(같은 instance만)',
    '  --topics <목록>      events subscribe: app,window,operations 중 받을 종류(쉼표로 구분, 기본 모두)',
    '  --profile-dir <폴더> app start: 이 profile 폴더로 실행(이미 있는 폴더, Firefox --profile)',
    '  --background         app start: 앱을 앞으로 가져오지 않고 실행',
    '  --window <창 ID>     tabs list: 이 창의 탭만 · tabs open: 이 창에 열기(창이 하나뿐이면 생략 가능) · tabs move: 이 창으로 옮기기',
    '                       tabs closed·reopen: 이 창의 닫은 탭 목록·다시 열기(필수, 다른 창으로 대신하지 않음)',
    '  --index <위치>       tabs move: 옮긴 뒤 그 창의 tabs list에서 0부터 센 위치(필수)',
    '  --pinned true|false  tabs pin: 고정할지(필수, 같은 값이면 그대로)',
    '  --muted true|false   tabs mute: 음소거할지(필수, 같은 값이면 그대로)',
    '  --x <값> --y <값>    windows resize: 창 바깥 틀 왼쪽 위의 화면 좌표(macOS point, 주 화면 왼쪽 위가 0,0. 음수는 --x=-1200처럼)',
    '  --width <값> --height <값>  windows resize: 창 바깥 틀의 너비·높이. 쓰지 않은 값은 그대로',
    '  --state normal|minimized|maximized  windows resize: 보통으로 되돌리기·최소화·최대화(위치·크기와 함께 쓰지 않음)',
    '  --fullscreen true|false  windows fullscreen: 브라우저 창 전체 화면(필수, 같은 값이면 그대로)',
    '  --window <창 ID>     groups list·create: 이 창의 그룹(필수, 다른 창으로 대신하지 않음)',
    '  --tabs <탭 ID,…>     groups create: 그룹에 넣을 같은 창의 탭(쉼표로 구분, 적은 순서대로, 1~256개)',
    '  --label <이름>       groups create·update: 그룹 이름(200자까지, "" 는 Firefox 기본 이름)',
    `  --color <색>         groups create·update: ${GROUP_COLORS.join('|')} (create에서 생략하면 Firefox가 고름)`,
    '  --collapsed true|false  groups update: 그룹을 접을지(같은 값이면 그대로, 번갈아 하지 않음)',
    '  --add <탭 ID,…> --remove <탭 ID,…>  groups update: 같은 창의 탭을 그룹 끝에 넣기·그룹 밖 바로 뒤로 빼기(탭은 닫지 않음)',
    '  --mode ungroup|close groups remove: 그룹 해제(탭은 남음)·그룹 닫기(탭을 닫음). 필수',
    '  --private            windows open: 비공개 창',
    '  --select             tabs open: 연 탭을 그 창에서 선택(창 포커스는 하지 않음)',
    '  --wait <단계>        tabs open/navigate/back/forward/reload: none(요청 접수)·commit(이 요청의 새 문서, 기본)·load(그 문서 로드 완료)까지 기다림. 다른 탐색에 밀리면 superseded',
    '  --bypass-cache       tabs reload: Shift+새로고침처럼 캐시를 쓰지 않고 새로고침',
    '  --order asc|desc     session list/search: 활동 시각 순서(기본 desc)',
    '  --limit <개수>       session 조회: 1–30, models list: 1–100. 십진수 정수',
    '  --after <위치>       session list/search: next 문자열. show: 메시지 번호와 --revision을 함께 지정',
    '  --revision <정수>    session show: 해당 대화의 revision. --offset <정수>: models list의 nextOffset',
    '  --provider <id> --model <id>  session new: models list의 모델. 구독 모델은 --account <profileId> 필수',
    '  --reasoning <level>  session new: 해당 모델의 추론 강도. 생략하면 기존 대화 기본값',
    '  --text <텍스트> | --stdin  session prompt: 둘 중 하나. UTF-8 32768바이트·JSON 문자열 49152바이트 이내, -로 시작하면 --text=-5',
    '  --if-revision <값>   settings set/reset: get 결과의 현재 상태 비교 토큰(변경 이력 번호 아님)',
    '  -h, --help           도움말   --version  CLI 버전', '',
    `아직 구현되지 않은 명령 ${planned.length}개는 실행하면 not_implemented(종료 코드 5)로 거부돼요.`,
    '영역별 목록은 `beside capabilities`, 입력·출력 계약은 `beside schema`로 볼 수 있어요.', '',
    '종료 코드: 0 성공 · 2 잘못된 사용 · 3 앱/대상 없음 · 4 인증·확인 필요 · 5 미구현/버전 불일치',
    '          6 충돌·오래된 대상 · 7 실패 · 124 시간 초과 · 130 중단',
    '`app start` 말고는 Beside를 실행하지 않으며, 실행 중인 같은 사용자 계정의 Beside에만 연결해요.',
    '`app quit`은 메뉴의 종료와 같은 확인을 거쳐요. 앱 화면에서 확인이 필요하면 결정할 때까지 기다려요.',
    '`windows close`·`tabs close`·`groups remove --mode close`도 창·탭 닫기 버튼과 같은 확인(beforeunload, 여러 탭 경고)을 거쳐요.',
    '탭 열기는 기본으로 뒤에서 열고, 창 포커스는 `windows focus`로만 바꿔요.', '',
  ].join('\n');
}

function matchId(value, label) {
  if (value === undefined) return null;
  if (!/^[a-f0-9]{6,32}$/.test(value)) throw new ControlError('usage_error', `--${label}에는 ID 전체 또는 앞 6자 이상의 16진수를 써 주세요.`);
  return value;
}

// Connects to every candidate and keeps the ones that complete the handshake;
// a crashed instance's leftover record fails here instead of being trusted.
async function reachable(records, signal, timeout) {
  const attempts = await Promise.all(records.map(record => connect(record, { signal, timeout }).then(connection => ({ record, connection }), error => ({ record, error }))));
  if (signal.aborted) { for (const item of attempts) item.connection?.close(); throw signal.reason; }
  return attempts;
}

function candidates(records, values) {
  const instance = matchId(values.instance, 'instance'), profile = matchId(values.profile, 'profile');
  return records.filter(record => (!instance || record.instanceId.startsWith(instance)) && (!profile || record.profileId.startsWith(profile)));
}

const unavailableRow = ({ record, error }) => ({ instanceId: record.instanceId, profileId: record.profileId, code: error.code });

async function forEachInstance(method, context) {
  const { records, ignored } = discover(context.directory);
  const attempts = await reachable(candidates(records, context.values), context.signal, context.remaining());
  const answers = await Promise.all(attempts.filter(item => item.connection).map(async item => {
    try { return { item, value: (await item.connection.request(method, { requestId: context.requestId }, { signal: context.signal })).result }; }
    catch (error) { return { item, error }; }
    finally { item.connection.close(); }
  }));
  if (context.signal.aborted) throw context.signal.reason;
  return {
    values: answers.filter(answer => !answer.error).map(answer => answer.value),
    unavailable: [...attempts.filter(item => item.error), ...answers.filter(answer => answer.error).map(answer => ({ record: answer.item.record, error: answer.error }))].map(unavailableRow),
    ignored: ignored.length,
  };
}

// The one instance a command goes to; its connection stays open (the caller closes it).
async function selectInstance(context, wanted, { optional = false } = {}) {
  if (!wanted.length) {
    if (optional && !context.values.instance && !context.values.profile) return null;
    throw new ControlError(context.values.instance ? 'instance_not_found' : context.values.profile ? 'profile_not_found' : 'app_not_running');
  }
  const attempts = await reachable(wanted, context.signal, context.remaining());
  const live = attempts.filter(item => item.connection);
  let chosen = null;
  try {
    if (!live.length) {
      if (optional && !context.values.instance && !context.values.profile) return null;
      // Prefer the reason that tells the user what to do: a refused credential over a dead socket.
      const reason = attempts.map(item => item.error).find(error => error.code !== 'control_unavailable') || attempts[0].error;
      throw reason;
    }
    if (live.length > 1) {
      if (optional && !context.values.instance && !context.values.profile) return null;
      throw new ControlError('target_ambiguous', undefined, { instances: live.map(item => ({ instanceId: item.record.instanceId, profileId: item.record.profileId })) });
    }
    chosen = live[0];
    return chosen;
  } finally { for (const item of live) if (item !== chosen) item.connection.close(); }
}

async function oneInstance(method, params, context, options = {}) {
  const chosen = await selectInstance(context, candidates(discover(context.directory).records, context.values), options);
  if (!chosen) return null;
  try {
    const { result } = await chosen.connection.request(method, { requestId: context.requestId, ...(params ? { params } : {}) }, { signal: context.signal });
    return { record: chosen.record, result };
  } catch (error) {
    if (method.startsWith('downloads.') && error instanceof ControlError) error.details = { ...(error.details || {}), instanceId: chosen.record.instanceId, ...(params.id ? { id: params.id } : {}) };
    throw error;
  } finally { chosen.connection.close(); }
}

function streamParams(values) {
  const params = {};
  if (values.cursor !== undefined) {
    if (!parseCursor(values.cursor)) throw new ControlError('usage_error', '--cursor에는 이전 구독이 준 cursor(<instance ID>.<순번>)를 그대로 써 주세요.');
    params.cursor = values.cursor;
  }
  if (values.topics !== undefined) {
    const topics = values.topics.split(',');
    if (!topics.length || topics.some(topic => !EVENT_TOPICS.includes(topic)) || new Set(topics).size !== topics.length) {
      throw new ControlError('usage_error', `--topics에는 ${EVENT_TOPICS.join(', ')} 중 하나 이상을 쉼표로 구분해 한 번씩 써 주세요.`);
    }
    params.topics = topics;
  }
  return params;
}

// events subscribe --stream. Ends on the app's end frame, a lost connection,
// Ctrl-C/SIGTERM, an explicit --timeout, or a closed stdout. Only this
// client's wait ends: the app and its other clients keep running.
async function stream(context) {
  const { values, output, signal } = context;
  const params = streamParams(values);
  let wanted = candidates(discover(context.directory).records, values);
  if (params.cursor) {
    // A cursor continues on its own instance only, never on another one.
    const { instanceId } = parseCursor(params.cursor);
    if (values.instance && !instanceId.startsWith(values.instance)) throw new ControlError('usage_error', '--instance와 --cursor가 서로 다른 instance를 가리켜요.');
    wanted = wanted.filter(record => record.instanceId === instanceId);
    if (!wanted.length) throw new ControlError('instance_changed', '이 cursor를 만든 Beside instance가 실행 중이 아니에요(종료했거나 다시 시작함). 상태를 다시 읽고 cursor 없이 구독해 주세요.', { instanceId });
  }
  const chosen = await selectInstance(context, wanted);
  const { connection } = chosen;
  let started = false, last = null, finished = false, resolveDone;
  const done = new Promise(resolve => { resolveDone = resolve; });
  const finish = (error, cursor = last) => {
    if (finished) return;
    finished = true;
    signal.removeEventListener('abort', onAbort);
    connection.close();
    if (output.closed) {
      process.stderr.write('beside: 출력이 닫혀 구독을 끝냈어요.\n');
      process.exitCode = 0;
    } else if (!started) output.failure(error);
    else output.end(cursor ?? last, error);
    resolveDone();
  };
  const onAbort = () => finish(signal.reason instanceof ControlError ? signal.reason : new ControlError('interrupted'));
  output.onClosed = () => finish(null);
  const write = value => { if (!output.line(value)) { connection.pause(); output.drain(() => connection.resume()); } };
  if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true });
  // The answer, events and end are written in the order they arrived, even
  // when one socket read carries all of them.
  connection.subscribe('events.subscribe', { requestId: context.requestId, params }, {
    signal,
    onStart: ack => {
      if (finished) return;
      started = true; last = ack.cursor;
      context.started();
      write({ type: 'subscribed', command: 'events.subscribe', ...ack });
    },
    onEvent: event => { if (finished) return; last = event.cursor; write({ type: 'event', ...event }); },
    onEnd: ({ error, cursor }) => finish(error, cursor),
  }).catch(error => finish(error));
  await done;
}

function statusRow(value) {
  return { instanceId: value.instance.id, profileId: value.profile.id, profileName: value.profile.name, pid: value.instance.pid,
    browserPid: value.instance.browserPid ?? null, launchId: value.instance.launchId ?? null,
    state: value.instance.state, startedAt: value.instance.startedAt, protocolVersion: value.instance.protocolVersion,
    app: { version: value.app.version, build: value.app.build, installation: value.app.installation ?? null }, services: value.services,
    buildMatchesCli: value.app.build && BUILD ? value.app.build === BUILD : null,
    appMatchesCli: value.app.installation ? value.app.installation === INSTALLATION : null };
}

// A restart receipt is a new ready owner, never just the old PID disappearing.
function restartMatches(values, before, requestedAt) {
  return values.filter(row => row.instance.id !== before.instance.id && row.profile.id === before.profile.id &&
    row.app.installation === before.app.installation && row.app.build === before.app.build &&
    Date.parse(row.instance.startedAt) >= requestedAt && row.instance.state === 'ready');
}

// ── Operations ─────────────────────────────────────────────────────────────
// An operation id names its instance; that instance must still be running.
function operationTarget(context, id) {
  const parsed = parseOperationId(id);
  if (!parsed) throw new ControlError('usage_error', '작업 ID는 op_<instance ID>_<번호> 형식이에요(`beside operations list`로 볼 수 있어요).');
  if (context.values.instance && !parsed.instanceId.startsWith(context.values.instance)) throw new ControlError('usage_error', '--instance와 작업 ID가 서로 다른 instance를 가리켜요.');
  const wanted = candidates(discover(context.directory).records, context.values).filter(record => record.instanceId === parsed.instanceId);
  if (!wanted.length) throw new ControlError('instance_changed', '이 작업을 만든 Beside instance가 실행 중이 아니에요(종료했거나 다시 시작함). 결과는 확인할 수 없고, 다시 실행하지 않아요.',
    { instanceId: parsed.instanceId, operationId: id });
  return wanted;
}

const pause = (ms, signal) => new Promise(resolve => {
  const timer = setTimeout(done, ms);
  function done() { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); }
  signal.addEventListener('abort', done, { once: true });
});
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const operationText = op => `${op.id}  ${op.kind}  ${{ accepted: '접수', running: '실행 중', interaction_required: '앱 화면의 확인 필요', succeeded: '성공',
  failed: '실패', cancelled: '취소', unknown: '결과 불명' }[op.state]} (${op.step})${op.error ? `  ${op.error.code}` : ''}`;

// Follows one operation (or first asks for one: a quit or a close, then
// follows that) on the chosen instance until it is final. The app's own reports come from an
// operations subscription (snapshot, then operation.changed), so no step is
// missed even when the app goes away right after it. A quit the app granted
// succeeded only when this client then saw the service and browser processes
// end: the app cannot report its own exit. A connection that ends before a
// final state or the grant is outcome_unknown, never success. --timeout and
// Ctrl-C end only this wait, with the operation's last state in the error.
async function follow(context, chosen, { id = null, quit = false, start = quit ? { method: 'app.quit', label: '종료' } : null } = {}) {
  const { connection, record } = chosen, { signal } = context;
  const known = new Map();
  let ended = null, wake = null, streaming = true, told = false;
  const requestedAt = Date.now();
  const poke = () => { const resolve = wake; wake = null; resolve?.(); };
  const keep = operation => { const previous = known.get(operation.id); if (!previous || operation.version > previous.version) known.set(operation.id, operation); poke(); };
  const details = extra => ({ ...extra, instanceId: record.instanceId, ...(id ? { operation: known.get(id) ?? null } : {}) });
  // One abort listener for the whole wait (not one per change).
  signal.addEventListener('abort', poke, { once: true });
  try {
    const status = (await connection.request('app.status', {}, { signal })).result;
    const pids = [status.instance.pid, status.instance.browserPid].filter(pid => Number.isSafeInteger(pid) && pid > 1);
    try {
      await connection.subscribe('events.subscribe', { params: { topics: ['operations'] } }, {
        signal,
        onStart: ack => { for (const operation of ack.snapshot?.operations ?? []) keep(operation); },
        onEvent: event => { if (event.name === 'operation.changed') keep(event.data.operation); },
        // The app stopping or the connection going ends the following; a
        // subscription that ended for another reason (lagged) is replaced by asking again.
        onEnd: value => {
          if (value.error?.code === 'app_stopping' || value.cursor === null || connection.closed) ended = value;
          else streaming = false;
          poke();
        },
      });
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      // A stopping or busy app still answers inspect: follow by asking again.
      if (!['app_stopping', 'browser_unavailable', 'service_starting', 'busy'].includes(error.code)) throw error;
      streaming = false;
    }
    if (start) {
      const { result } = await connection.request(start.method, { requestId: context.requestId, ...(start.params ? { params: start.params } : {}) }, { signal });
      id = result.operation.id;
      keep(result.operation);
      process.stderr.write(`beside: ${start.label} 요청을 ${result.joined ? `이미 진행 중인 ${start.label} 작업에 합쳤어요` : '접수했어요'} (작업 ${id}, instance ${short(record.instanceId)}).\n`);
    } else if (!known.has(id)) keep((await connection.request('operations.inspect', { params: { id } }, { signal })).result.operation);
    for (;;) {
      const operation = known.get(id);
      if (operation.state === 'interaction_required' && !told) {
        told = true;
        process.stderr.write('beside: 앱 화면에서 확인이 필요해요. 화면의 대화상자에서 결정할 때까지 기다려요.\n');
      }
      if (operation.state === 'succeeded') return { operation, state: 'succeeded', determinedBy: 'app', exited: null };
      if (FINAL.has(operation.state)) {
        const reason = remoteError(operation.error);
        throw new ControlError(reason.code, reason.message, details(reason.details && typeof reason.details === 'object' ? { ...reason.details } : {}));
      }
      if (['app.quit', 'app.restart'].includes(operation.kind) && operation.step === 'quitting') {
        // Granted. Success is the end of both processes, seen from here.
        while (pids.some(alive)) { await pause(100, signal); if (signal.aborted) throw signal.reason; }
        if (operation.kind === 'app.restart') {
          if (!status.app.installation) throw new ControlError('outcome_unknown');
          const scan = { ...context, values: { ...context.values, instance: undefined } };
          for (;;) {
            const { values } = await forEachInstance('app.status', scan);
            const matches = restartMatches(values, status, start ? requestedAt : Date.parse(operation.createdAt));
            if (matches.length > 1) throw new ControlError('outcome_unknown');
            if (matches.length === 1) break;
            await pause(200, signal);
          }
        }
        return { operation, state: 'succeeded', determinedBy: 'client', exited: pids.length > 0 };
      }
      if (ended || connection.closed) throw new ControlError('outcome_unknown', '작업이 끝나기 전에 앱과의 연결이 끊겼어요. 결과를 확인하지 못했어요(다시 실행하지 않아요).', details({}));
      if (streaming) { if (!signal.aborted) await new Promise(resolve => { wake = resolve; }); }
      else {
        await pause(200, signal);
        if (!signal.aborted) {
          try { keep((await connection.request('operations.inspect', { params: { id } }, { signal })).result.operation); }
          catch (error) { if (!signal.aborted) ended = { error }; }
        }
      }
      if (signal.aborted) throw signal.reason;
    }
  } catch (error) {
    if (!signal.aborted || error !== signal.reason) throw error;
    const operation = id ? known.get(id) : null;
    // Out of time while a person decides in the app: that is what the caller needs to know.
    const code = error.code === 'wait_timeout' && operation?.state === 'interaction_required' ? 'interaction_required' : error.code;
    if (operation) process.stderr.write(operation.kind === 'app.restart'
      ? 'beside: 재시작 결과를 아직 확인하지 못했어요. beside status로 같은 profile·installation의 새 instance 준비 상태를 확인해 주세요.\n'
      : `beside: 기다리기만 끝냈어요. 작업은 앱에서 계속돼요. 다시 기다리기: beside operations wait ${operation.id}\n`);
    else if (start) process.stderr.write(`beside: ${start.label} 요청이 접수됐을 수 있어요. 확인: beside operations list --instance ${record.instanceId}\n`);
    throw new ControlError(code, code === 'interaction_required' ? '앱 화면의 확인을 기다리는 중에 기다리기를 끝냈어요. 작업은 계속돼요.' : undefined, details(start && !operation ? { requested: true } : {}));
  } finally { signal.removeEventListener('abort', poke); connection.close(); }
}

// ── Windows and tabs ───────────────────────────────────────────────────────
function idArgument(value, pattern, label, list) {
  if (!pattern.test(value ?? '')) throw new ControlError('usage_error', `${label} ID는 \`beside ${list}\`에 나오는 ID 그대로 써 주세요.`, { value: String(value ?? '').slice(0, 40) });
  return value;
}
const windowArg = value => idArgument(value, WINDOW_ID, '창', 'windows list');
const tabArg = value => idArgument(value, TAB_ID, '탭', 'tabs list');
const closedTabArg = value => idArgument(value, CLOSED_TAB_ID, '닫은 탭', 'tabs closed --window <창 ID>');
const groupArg = value => idArgument(value, GROUP_ID, '그룹', 'groups list --window <창 ID>');
// groups create --tabs, update --add/--remove: tab ids separated by commas, each once.
function tabsOption(value, option) {
  const ids = String(value ?? '').split(',');
  if (value === undefined || value === '' || ids.length > GROUP_LIMITS.tabs) {
    throw new ControlError('usage_error', `--${option}에는 탭 ID를 쉼표로 구분해 1~${GROUP_LIMITS.tabs}개 써 주세요(\`beside tabs list\`).`, { option });
  }
  for (const id of ids) tabArg(id);
  if (new Set(ids).size !== ids.length) throw new ControlError('usage_error', `--${option}에 같은 탭 ID를 두 번 쓸 수 없어요.`, { option });
  return ids;
}
// What groups create/update set: a label and a color, checked before anything is sent.
function groupValues(values) {
  const result = {};
  if (values.label !== undefined) {
    if (values.label.length > GROUP_LIMITS.label || !GROUP_LABEL.test(values.label)) throw new ControlError('usage_error', `--label에는 줄바꿈 같은 제어 문자 없이 ${GROUP_LIMITS.label}자 이하의 이름을 써 주세요.`, { option: 'label' });
    result.label = values.label;
  }
  if (values.color !== undefined) {
    if (!GROUP_COLORS.includes(values.color)) throw new ControlError('usage_error', `--color에는 ${GROUP_COLORS.join(', ')} 중 하나를 써 주세요.`, { option: 'color' });
    result.color = values.color;
  }
  return result;
}
// tabs closed/reopen name their window: never the only, active or first one.
function windowOption(value, command) {
  if (value === undefined) throw new ControlError('usage_error', `\`beside ${command}\`에는 --window <창 ID>를 써 주세요(\`beside windows list\`). 다른 창으로 대신하지 않아요.`, { option: 'window' });
  return windowArg(value);
}
// A required option of tabs move/pin/mute: checked before anything is sent.
function indexOption(value) {
  if (value === undefined) throw new ControlError('usage_error', '`beside tabs move`에는 --index <위치>를 써 주세요(옮긴 뒤 tabs list에서 0부터 센 위치).', { option: 'index' });
  if (!/^(0|[1-9][0-9]{0,5})$/.test(value) || Number(value) > 100000) throw new ControlError('usage_error', '--index에는 0 이상의 정수를 써 주세요.', { option: 'index' });
  return Number(value);
}
// windows resize: an integer in the contract's range, or a size state; checked before anything is sent.
function resizeParams(values) {
  const given = Object.keys(RESIZE_RANGE).filter(key => values[key] !== undefined);
  if (values.state !== undefined && given.length) {
    throw new ControlError('usage_error', '--state와 --x·--y·--width·--height는 함께 쓸 수 없어요. 상태를 바꾸거나 위치·크기를 바꾸거나 하나만 해 주세요.', { options: ['state', ...given] });
  }
  if (values.state !== undefined) {
    if (!SIZE_STATES.includes(values.state)) throw new ControlError('usage_error', `--state에는 ${SIZE_STATES.join(', ')} 중 하나를 써 주세요. 전체 화면은 \`beside windows fullscreen\`이에요.`, { option: 'state' });
    return { state: values.state };
  }
  if (!given.length) throw new ControlError('usage_error', '`beside windows resize`에는 --x·--y·--width·--height 중 바꿀 값이나 --state를 써 주세요.', { options: ['x', 'y', 'width', 'height', 'state'] });
  return Object.fromEntries(given.map(key => {
    const [low, high] = RESIZE_RANGE[key], value = values[key];
    if (!/^(0|-?[1-9][0-9]{0,5})$/.test(value) || Number(value) < low || Number(value) > high) {
      throw new ControlError('usage_error', `--${key}에는 ${low}부터 ${high}까지의 정수를 써 주세요${low < 0 ? `(음수는 --${key}=-100처럼)` : ''}.`, { option: key });
    }
    return [key, Number(value)];
  }));
}
function setOption(value, option, command) {
  if (value === undefined) throw new ControlError('usage_error', `\`beside ${command}\`에는 --${option} true 또는 --${option} false를 써 주세요. 켜고 끄기를 번갈아 하지 않아요.`, { option });
  if (value !== 'true' && value !== 'false') throw new ControlError('usage_error', `--${option}에는 true나 false를 써 주세요.`, { option });
  return value === 'true';
}

// How far a tabs open/navigate got: the navigation that request started, as
// the browser follows it (the tab row's `navigation`, matched by its id).
// Never inferred from the URL or the page kind: only that navigation's own
// state counts, and a tab whose last navigation is another one was asked to
// go elsewhere since (superseded by a newer request).
//   reached   requested, committed (its document is shown), loaded
//   end       why it can no longer reach more (a ControlError), or null
function navigationProgress(row, id) {
  const nav = row.navigation?.id === id ? row.navigation : null;
  const details = extra => ({ tab: row.id, navigation: nav ?? { id }, ...extra });
  if (!nav) {
    return { nav: null, reached: 'requested', end: new ControlError('superseded', '이 탭에 그 뒤로 다른 탐색이 요청됐어요. 이 요청의 결과는 더 이상 알 수 없어요.', details({ reason: 'newer_request' })) };
  }
  const shown = nav.kind === 'initial' || nav.document !== null;
  const reached = !shown ? 'requested' : nav.state === 'loaded' ? 'loaded' : 'committed';
  const END = {
    superseded: () => new ControlError('superseded', nav.reason === 'newer_request' ? '이 탭에 그 뒤로 다른 탐색이 요청됐어요.'
      : '요청한 탐색이 끝나기 전에 다른 탐색(앱 화면, 페이지, 다른 요청)이 탭을 다른 곳으로 옮겼어요.', details({ reason: nav.reason })),
    stopped: () => new ControlError('refused', {
      aborted: '탐색이 끝나기 전에 멈췄어요(중지했거나 다른 탐색이 대신 시작됨).',
      no_document: '탐색이 페이지를 보여 주지 않고 끝났어요(내용 없는 응답이나 다운로드).',
      failed: '탐색이 실패했고 오류 페이지도 보이지 않았어요.',
      prompt_aborted: '탭이 다른 창으로 옮겨지면서 Firefox가 확인창을 닫았어요. 아무도 머무르기를 고르지 않았고, 탐색하지 않았어요.',
      no_effect: 'Firefox가 이 요청대로 움직이지 않았어요(로드·문서·대화상자·기록 이동이 없음). 다시 보내지 않았어요.' }[nav.reason] ?? '탐색이 끝나기 전에 멈췄어요.', details({ reason: nav.reason ?? 'stopped' })),
    declined: () => nav.reason === 'repost'
      ? new ControlError('cancelled', '양식을 다시 보낼지 묻는 창에서 취소를 골랐어요. 새로고침하지 않았어요.', details({ by: 'user', reason: 'repost' }))
      : new ControlError('cancelled', '페이지를 떠날지 묻는 창에서 머무르기를 골랐어요. 탐색하지 않았어요.', details({ by: 'user', reason: 'beforeunload' })),
    unknown: () => new ControlError('outcome_unknown', '탐색을 요청했지만 그 진행을 따라갈 수 없었어요. `beside tabs list`로 확인해 주세요(다시 보내지 않아요).', details({ reason: nav.reason })),
  };
  return { nav, reached, end: END[nav.state]?.() ?? null };
}
// Asks for one tab open or navigation, then reads the tab until its
// navigation reached --wait. --timeout and Ctrl-C end only this wait: the load
// goes on and the request is never sent again.
async function tabLoad(context, method, params) {
  const { values, signal } = context;
  const wait = values.wait ?? 'commit';
  if (!WAITS.includes(wait)) throw new ControlError('usage_error', `--wait에는 ${WAITS.join(', ')} 중 하나를 써 주세요.`, { option: 'wait' });
  const chosen = await selectInstance(context, candidates(discover(context.directory).records, values));
  const { connection } = chosen;
  let row = null, reached = 'requested';
  try {
    const { result } = await connection.request(method, { requestId: context.requestId, params }, { signal });
    row = result.tab;
    const id = row.navigation?.id ?? null;
    if (!id) throw new ControlError('outcome_unknown', '탐색을 요청했지만 그 진행을 따라갈 근거를 받지 못했어요. `beside tabs list`로 확인해 주세요(다시 보내지 않아요).', { tab: row.id });
    const extra = method === 'tabs.open' ? {} : { previousDocument: result.previousDocument };
    const done = () => wait === 'none' || (wait === 'commit' ? reached !== 'requested' : reached === 'loaded');
    let progress = navigationProgress(row, id);
    reached = progress.reached;
    while (!done()) {
      if (progress.end) throw Object.assign(progress.end, { details: { ...progress.end.details, reached, wait } });
      await pause(100, signal);
      if (signal.aborted) throw signal.reason;
      const read = (await connection.request('tabs.list', { params: { tab: row.id } }, { signal })).result;
      if (!read.tabs.length) throw new ControlError('stale_reference', '기다리는 동안 탭이 닫혔어요.', { tab: row.id, reached });
      row = read.tabs[0];
      progress = navigationProgress(row, id);
      reached = progress.reached;
    }
    return { instanceId: result.instanceId, tab: row, navigation: progress.nav ?? row.navigation, ...extra, wait, reached };
  } catch (error) {
    if (!signal.aborted || error !== signal.reason) throw error;
    if (!row) {
      process.stderr.write('beside: 기다리기만 끝냈어요. 요청은 접수됐을 수 있어요(다시 보내지 않아요). 같은 --request-id로 다시 보내면 그 결과를 받아요. 확인: beside tabs list\n');
      throw new ControlError(error.code, undefined, { requested: true, wait });
    }
    // Out of time while a dialog is open over the tab: that is what the caller needs to know.
    const code = error.code === 'wait_timeout' && row.dialog ? 'interaction_required' : error.code;
    process.stderr.write(`beside: 기다리기만 끝냈어요(${reached}). 탭은 계속 로드되고, 다시 보내지 않아요. 확인: beside tabs list --window ${row.windowId}\n`);
    throw new ControlError(code, code === 'interaction_required' ? '탭 위의 대화상자를 기다리는 중에 기다리기를 끝냈어요.' : undefined, { tab: row.id, navigation: row.navigation, reached, wait });
  } finally { connection.close(); }
}

const PAGE_TEXT = { web: '웹', blank: '빈 페이지', internal: '내부 페이지', file: '파일', error: '오류 페이지', other: '기타' };
const tabText = row => `${row.id}  ${row.windowId}  #${row.index}${row.selected ? ' [선택]' : ''}${row.pinned ? ' [고정]' : ''}${row.hidden ? ' [숨김]' : ''}` +
  `${row.private ? ' [비공개]' : ''}${row.owner === 'ai' ? ' [AI 작업]' : ''}  ${PAGE_TEXT[row.page]}${row.loading ? ' (로드 중)' : row.pending ? ' (아직 로드 안 함)' : ''}` +
  `${row.dialog ? ' [대화상자]' : ''}${row.muted ? ' [음소거]' : ''}  ${row.title || '(제목 없음)'}  ${row.url}${row.urlTruncated ? '…' : ''}`;
const closedText = row => `${row.id}  ${row.windowId}  #${row.index}${row.pinned ? ' [고정]' : ''}${row.group ? ' [그룹과 함께 닫음]' : ''}${row.private ? ' [비공개]' : ''}` +
  `  ${PAGE_TEXT[row.page]}  ${row.title || '(제목 없음)'}  ${row.url}${row.urlTruncated ? '…' : ''}${row.closedAt ? `  (${row.closedAt})` : ''}`;
const windowText = item => `${item.id}  ${item.private ? '비공개' : '일반'}  탭 ${item.tabCount}  ${{ normal: '보통', maximized: '최대화', minimized: '최소화', fullscreen: '전체 화면' }[item.state]}` +
  `  ${item.bounds.width}×${item.bounds.height} (${item.bounds.x}, ${item.bounds.y})` +
  (item.pageFullscreen ? '  [페이지 전체 화면]' : item.fullScreen !== (item.state === 'fullscreen') && item.state !== 'minimized' ? '  [전체 화면 전환 중]' : '') +
  (item.focused ? '  [포커스]' : item.lastFocused ? '  [최근 창]' : '');

const COLOR_TEXT = { blue: '파랑', purple: '보라', cyan: '청록', orange: '주황', yellow: '노랑', pink: '분홍', green: '초록', gray: '회색', red: '빨강' };
const groupText = row => `${row.id}  ${row.windowId}  #${row.index}  ${row.color ? COLOR_TEXT[row.color] : '(알 수 없는 색)'}${row.collapsed ? ' [접힘]' : ''}` +
  `${row.active ? ' [선택한 탭 있음]' : ''}${row.owner === 'ai' ? ' [AI 작업]' : ''}  ${row.label ? row.label + (row.labelTruncated ? '…' : '') : '(이름 없음)'}` +
  `  탭 ${row.tabCount}개: ${row.tabs.join(' ')}${row.tabsTruncated ? ' …' : ''}`;
const sourceText = rows => rows.length ? `  (원래 그룹: ${rows.map(item => `${item.id}${item.removed ? ' 비어서 없어짐' : ''}`).join(', ')})` : '';

// LaunchServices. A timeout or Ctrl-C while it runs ends only the waiting (osLauncher).
const openApp = osLauncher('/usr/bin/open');

async function startCommand(context) {
  const { values, signal } = context;
  if (values.instance !== undefined) throw new ControlError('usage_error', '`beside app start`는 --instance를 받지 않아요. 실행 중인 앱은 `beside status`로 볼 수 있어요.', { option: 'instance' });
  if (values['profile-dir'] !== undefined && values.profile !== undefined) throw new ControlError('usage_error', '--profile과 --profile-dir 중 하나만 써 주세요.');
  const profile = values['profile-dir'] !== undefined ? { kind: 'directory', ...profileFolder(values['profile-dir']) }
    : values.profile !== undefined ? { kind: 'id', id: matchId(values.profile, 'profile') } : { kind: 'default' };
  const app = appBundle(PAYLOAD);
  let started;
  try { started = await startApp({ app, profile, background: values.background === true, directory: context.directory, open: openApp, signal }); }
  catch (error) {
    const reason = signal.aborted && !(error instanceof ControlError && error.details?.launchId) ? signal.reason : error;
    if (reason?.code === 'wait_timeout' || reason?.code === 'interrupted') {
      process.stderr.write('beside: 기다리기만 끝냈어요. 앱은 계속 시작 중일 수 있어요. 확인: beside status\n');
      throw new ControlError(reason.code, undefined, { ...(error?.details?.launchId ? { launchId: error.details.launchId } : {}) });
    }
    throw error;
  }
  return { outcome: started.outcome, startedBy: started.startedBy, launchId: started.launchId,
    app: { bundle: app.bundle, installation: app.installation }, profile: profile.kind, instances: started.instances.map(statusRow) };
}

function serviceText(row) {
  const conversation = { ready: '준비됨', starting: '시작 중', failed: '시작 실패', stopping: '종료 중' }[row.services.conversation.state];
  const browser = { ready: '준비됨', starting: '시작 중', unavailable: '응답 없음' }[row.services.browser];
  return `브라우저 ${browser} · 대화 서비스 ${conversation}${row.services.conversation.code ? ` (${row.services.conversation.code})` : ''}`;
}
const stateText = state => ({ ready: '실행 중', starting: '시작 중', degraded: '일부 기능 문제', stopping: '종료 중' }[state] || state);
const profileText = row => row.profileName ? `${row.profileName} (${short(row.profileId)})` : short(row.profileId);

function findText(result) {
  if (result.status === 'cleared') return '페이지 찾기: 찾기 선택·강조를 정리했어요.';
  const status = { found: '찾았어요', not_found: '일치하는 내용이 없어요', wrapped: '끝을 돌아 찾았어요', pending: '찾기 결과 미확정' }[result.status];
  const { count } = result;
  const counts = {
    complete: `전체 ${count.total}개${count.total ? ` 중 ${count.current}번째` : ''}`,
    limited: `문서별 집계 한도 ${count.limit}개에 도달했어요(총수·현재 순번 미확정)`,
    pending: '개수 미확정(이 응답은 자동 갱신되지 않아요)',
    disabled: '개수 집계가 꺼져 있어요',
  };
  return `페이지 찾기: ${status}, ${counts[count.status]}`;
}

// page text / page snapshot without --json: the document, its text and each
// frame's, a snapshot's elements by ref, and what was left out.
function pageText(result) {
  const lines = [`탭 ${result.tab} · 문서 ${result.document}${result.loading ? ' (로드 중)' : ''} · ${result.url}${result.urlTruncated ? '…' : ''}`];
  if (result.snapshot) lines.push(`snapshot ${result.snapshot} (이 탭이 같은 문서·주소를 보이는 동안 유효)`);
  if (result.title) lines.push(`제목: ${result.title}`);
  lines.push('', result.text.trimEnd() + (result.textTruncated ? '\n(이 문서의 텍스트는 여기까지만 읽었어요)' : ''));
  for (const frame of result.frames) {
    lines.push('', `── frame ${frame.frame} (안에 든 문서 ${frame.parent}) · 문서 ${frame.document} · ${frame.url}${frame.urlTruncated ? '…' : ''}`);
    lines.push(frame.text.trimEnd() + (frame.textTruncated ? '\n(이 frame의 텍스트는 여기까지만 읽었어요)' : ''));
  }
  if (result.elements) {
    lines.push('', `요소 ${result.elements.length}개:`);
    for (const element of result.elements) {
      const options = element.options ? `  [${element.options.map(option => option.label || option.value).join(', ')}${element.optionsTruncated ? ', …' : ''}]` : '';
      lines.push(`  ${element.ref}  frame ${element.frame}  ${element.role}${element.type ? ':' + element.type : ''}  "${element.name}"${element.scrollable ? ' [scrollable]' : ''}${options}`);
    }
  }
  const skipped = result.skippedFrames, left = Object.entries(skipped).filter(([, count]) => count);
  if (left.length) lines.push('', '읽지 않은 frame: ' + left.map(([key, count]) => `${{ limit: '한도', notWeb: '웹 문서 아님', changed: '읽는 중 바뀜', failed: '답 없음' }[key]} ${count}`).join(', '));
  if (result.truncated) lines.push(`(한도에서 멈췄어요: ${result.cut.join(', ')})`);
  return lines.join('\n');
}

// Quote untrusted display text, including C1 terminal controls and line separators.
const displayText = value => JSON.stringify(String(value)).replace(/[\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g,
  char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);

function aiReadText(name, result) {
  const model = item => `${displayText(item.provider)}/${displayText(item.id)}`;
  const session = item => `${item.id}  ${displayText(item.title)}${item.titleTruncated ? ' [제목 절단]' : ''}  revision ${item.revision}  ${item.status}`;
  const lines = [];
  if (name === 'session.list' || name === 'session.search') {
    for (const item of result.items) {
      lines.push(session(item), `  ${displayText(item.preview)}`);
      if (name === 'session.search') {
        lines.push(`  일치 메시지 ${item.count}개`);
        if (item.titleMatch) lines.push(`  제목: ${displayText(item.titleMatch.before + item.titleMatch.match + item.titleMatch.after)}`);
        for (const hit of item.matches) lines.push(`  ${hit.index} ${hit.role}: ${displayText(hit.before + hit.match + hit.after)}${hit.truncated ? ' [절단]' : ''}`);
      }
    }
    if (!result.items.length) lines.push(name === 'session.search' ? '이 페이지에서 확인한 범위에 일치하는 대화 없음' : '대화 없음');
    if (result.next !== null) lines.push(`다음 페이지: --after ${displayText(result.next)} (같은 순서·검색어 사용)`);
    if (name === 'session.search' && result.skipped?.length) {
      lines.push(`읽지 못한 대화 ${result.skipped.length}개: 검색 범위가 불완전해요.`);
      for (const item of result.skipped) lines.push(`  ${displayText(item.id)}: ${displayText(item.reason)}`);
    }
  } else if (name === 'session.show') {
    lines.push(session(result.session), `모델: ${model(result.session.model)}`);
    if (result.session.parent) lines.push(`분기 원본: ${result.session.parent.id} / revision ${result.session.parent.revision} / 메시지 ${result.session.parent.index}`);
    lines.push(`진행: 요약 ${result.live.compacting}, 자동 요약 ${result.live.autoCompacting}, 도구 ${result.live.toolRunning}, 대기 ${result.live.pendingCount}, 보류 ${result.live.held ?? '없음'}`);
    for (const item of result.messages) lines.push(`${item.index} ${item.role} (${item.state}, 첨부 ${item.attachmentCount}${item.delivery ? `, 전달 ${item.delivery.mode} ${item.delivery.id}` : ''}): ${displayText(item.text)}${item.textTruncated ? ' [본문 절단]' : ''}`);
    if (result.live.partial) lines.push(`진행 중 답변: ${displayText(result.live.partial.text)}${result.live.partial.textTruncated ? ' [본문 절단]' : ''}`);
    if (result.next !== null) lines.push(`다음 페이지: --after ${result.next} --revision ${result.session.revision}`);
  } else if (name === 'connections.list') {
    lines.push(`로컬/OpenAI 호환 연결 · 메모리 조회 / 원격 미확인 · 영속 저장소 구성: ${result.persistent}`);
    if (!result.available) lines.push('연결 저장소 사용 불가 (빈 목록으로 판단하지 마세요).');
    else if (!result.local.length) lines.push('저장된 로컬 연결 없음.');
    for (const item of result.local) lines.push(`${item.id}  ${displayText(item.modelId)}  ${displayText(item.baseUrl)}  키 입력: ${item.keyEntered}`);
  } else if (name === 'models.defaults') {
    lines.push(`AI 기본값 · 추론 ${result.thinkingLevel ?? "미선택"} · 후속 ${result.followUp}`);
  } else if (name === 'models.list') {
    lines.push(`모델 ${result.items.length}/${result.total}개, 구독 목록: ${result.chatgptCatalog} (원격 최신 상태 확인 아님)`);
    for (const item of result.items) lines.push(`${model(item)}  ${displayText(item.name)}${item.nameTruncated ? ' [이름 절단]' : ''}  로컬 사용 가능: ${item.available}`);
    if (result.nextOffset !== null) lines.push(`다음 페이지: --offset ${result.nextOffset}`);
  } else {
    lines.push(`계정: ${result.state}, source: memory / freshness: unverified (메모리 관찰, 원격 재확인 안 함)`);
    for (const item of result.profiles) lines.push(`${item.id}  ${displayText(item.displayName)}  ${item.state}${item.id === result.activeProfileId ? ' [선택됨]' : ''}`);
  }
  if (result.truncated) lines.push(name === 'session.search'
    ? '이 검색 페이지는 전체 결과를 담지 않아요. 다음 위치·절단 표시·읽지 못한 대화를 확인해 주세요.'
    : '일부 항목 또는 본문이 제한에 따라 잘렸어요. 본문 절단 부분은 다음 페이지로 이어지지 않아요.');
  return lines.join('\n');
}

function settingsText(result) {
  const lines = [];
  if (Object.hasOwn(result, 'changed')) lines.push(result.changed ? '설정 변경을 관찰했어요.' : '설정 변화 없음.');
  for (const item of result.settings ?? [result.setting ?? result.after]) {
    lines.push(`${item.key}: effective=${item.effectiveValue}, default=${item.defaultValue}, user=${item.userValue === null ? (item.hasUserValue ? '잠금으로 숨김' : '없음') : item.userValue}, source=${item.source}, locked=${item.locked}`,
      `  revision: ${item.revision}`);
    if (item.description) lines.push(`  ${displayText(item.description)} (UI 반전: ${item.uiInverted}, 재시작 필요: ${item.restartRequired})`);
    const inverted = { 'browser.tabs.loadInBackground': '새 탭으로 전환', 'browser.download.useDownloadDir': '저장 위치 항상 물어보기' }[item.key];
    if (inverted) lines.push(`  화면 스위치 ${inverted}: ${item.effectiveValue ? '꺼짐' : '켜짐'} (pref 값과 반대)`);
  }
  return lines.join('\n');
}

// Conversation/settings writes and page effects share this boundary. `requested` means the
// client request is about to be called, not proof the broker received it. Never
// infer that a lost response means the effect was not sent, and never resend.
async function effectResult(name, params, context) {
  const chosen = await selectInstance(context, candidates(discover(context.directory).records, context.values));
  let requested = false;
  try {
    if (context.signal.aborted) throw context.signal.reason;
    if (chosen.connection.closed) throw new ControlError('control_unavailable');
    requested = true;
    return (await chosen.connection.request(name, { requestId: context.requestId, params }, { signal: context.signal })).result;
  } catch (error) {
    // A definitive broker response may use the same code: only this call's
    // abort reason or a closed transport makes the local result uncertain.
    const wait = error === context.signal.reason && context.signal.aborted
      ? { wait_timeout: 'timeout', interrupted: 'interrupted' }[error.code]
      : error.code === 'control_unavailable' && chosen.connection.closed ? 'connection_lost' : null;
    const identity = { instanceId: chosen.record.instanceId, requestId: context.requestId };
    if (requested && wait) {
      throw new ControlError('outcome_unknown',
        '기다리기/연결이 끝났지만 요청한 효과가 발생했을 수 있어요. 자동 재시도하지 마세요. 같은 instance·requestId와 원래 입력으로 보관된 결과를 확인할 수 있어요.',
        { outcome: 'unknown', ...identity, wait });
    }
    if (requested && error.code === 'outcome_unknown') {
      // Preserve the broker's outcome/reason; add the locally known identity
      // so text users can also find a result with an automatically generated ID.
      throw new ControlError(error.code, error.message, { ...error.details, ...identity });
    }
    throw error;
  } finally { chosen.connection.close(); }
}

async function settingsCommand(name, params, context) {
  return findByName(name).effect === 'none' ? (await oneInstance(name, params, context)).result : effectResult(name, params, context);
}

// Explicit --stdin only; bounded bytes, fatal UTF-8 and the same CLI deadline.
// No file/environment lookup and no inferred newline trimming.
export function readPromptInput(input, signal) {
  return new Promise((resolve, reject) => {
    const chunks = []; let length = 0;
    const finish = (error, text) => {
      input.pause(); input.off('data', data); input.off('end', end); input.off('error', fail);
      signal.removeEventListener('abort', abort);
      if (error) reject(error); else resolve(text);
    };
    const fail = () => finish(new ControlError('usage_error', '표준 입력을 읽지 못했어요.'));
    const abort = () => finish(signal.reason);
    const data = chunk => {
      length += chunk.length;
      if (length > AI_WRITE_LIMITS.textBytes) return finish(new ControlError('usage_error', '텍스트는 UTF-8 32768바이트 이내여야 해요.'));
      chunks.push(chunk);
    };
    const end = () => {
      try { finish(null, new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks))); }
      catch { finish(new ControlError('usage_error', '표준 입력은 올바른 UTF-8이어야 해요.')); }
    };
    if (signal.aborted) return abort();
    signal.addEventListener('abort', abort, { once: true });
    input.on('data', data); input.once('end', end); input.once('error', fail);
  });
}

function waitTaskPoll(signal) {
  return new Promise((resolve, reject) => {
    const finish = error => { clearTimeout(timer); signal.removeEventListener('abort', abort); error ? reject(error) : resolve(); };
    const abort = () => finish(signal.reason);
    const timer = setTimeout(() => finish(), 100);
    if (signal.aborted) abort(); else signal.addEventListener('abort', abort, { once: true });
  });
}

async function run(name, rest, context) {
  const { output } = context;
  if(name==='page.dialog') {
    const params={tab:rest[0],action:rest[1]??'status',...(rest[2]!==undefined?{dialog:rest[2]}:{}),...(rest[3]!==undefined?{value:rest[3]}:{})};
    if(validate(findByName(name).params,params) || params.action==='status' && (params.dialog!==undefined || params.value!==undefined) || params.action!=='status' && !params.dialog) throw new ControlError('usage_error');
    const result=params.action==='status'?(await oneInstance(name,params,context)).result:await effectResult(name,params,context);
    return output.success(name,result,context.values.json?null:`${result.tab} · ${result.dialog??'-'} · ${result.type??'-'} · ${result.status} · native return:${result.accepted??'-'} (페이지 JS 재개 확인 아님)`);
  }
  if (['ui.panel','ui.conversation','page.reader','page.translate','site-data.list','site-data.clear'].includes(name)) {
    let params={};
    if(name==='ui.panel') {
      params.window=rest[0]; const action=rest[1]??'status';
      if(!['status','open','close','side','full'].includes(action)) throw new ControlError('usage_error', '명시 창·탭·site와 허용 인자를 확인해 주세요: beside help ' + name.replace('.', ' '));
      if(['open','close'].includes(action)) params.open=action==='open';
      if(['side','full'].includes(action)) {params.mode=action;params.open=true;}
      if(context.values.width!==undefined) { if(!/^[0-9]+$/.test(context.values.width)) throw new ControlError('usage_error', '명시 창·탭·site와 허용 인자를 확인해 주세요: beside help ' + name.replace('.', ' ')); params.width=Number(context.values.width); }
    } else if(name==='ui.conversation') { params={window:rest[0],view:rest[1],...(rest[2]?{id:rest[2]}:{})}; }
    else if(name==='page.translate') params={tab:rest[0],action:rest[1]??'status',...(context.values.from!==undefined?{from:context.values.from}:{}),...(context.values.to!==undefined?{to:context.values.to}:{})};
    else if(name==='page.reader') params={tab:rest[0],action:rest[1]??'status'};
    else if(name==='site-data.clear') params={site:rest[0]};
    if(validate(findByName(name).params,params)) throw new ControlError('usage_error', '명시 창·탭·site와 허용 인자를 확인해 주세요: beside help ' + name.replace('.', ' '));
    const result=name==='site-data.list'||name==='page.translate'&&params.action==='status'?(await oneInstance(name,params,context)).result:await effectResult(name,params,context);
    const text = name === 'site-data.list' ? `scope: ${result.scope}\n` + result.sites.map(s => `${displayText(s.site)}\t${s.usage} bytes\t${s.cookies} cookies\tpersisted:${s.persisted}`).join('\n')
      : name === 'site-data.clear' ? `${displayText(result.site)} · cleared · scope:${result.scope}`
      : name === 'page.translate' ? `${result.tab} · ${result.delivery} · ${result.state} · ${displayText(result.from??'-')} → ${displayText(result.to??'-')} · engineReady:${result.engineReady} · visibleChange:${result.visibleChange} (전체 번역 완료 아님)`
      : name === 'page.reader' ? `${result.tab} · supported:${result.supported} · active:${result.active} · ${result.delivery} (전환 요청은 탐색 완료가 아님)`
      : `${result.window} · ${result.open ? 'open' : 'closed'} · ${result.mode} · ${result.width}px · ${result.delivery}`;
    return output.success(name,result,context.values.json?null:text);
  }
  if (name === 'network.get' || name === 'network.set') {
    const params = {}, item = findByName(name);
    for (const option of item.options || []) if (context.values[option] !== undefined) {
      const key = option.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
      const raw = context.values[option];
      if (key.endsWith('Port') || key === 'socksVersion') {
        if (!/^(0|[1-9][0-9]*)$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new ControlError('usage_error');
        params[key] = Number(raw);
      } else params[key] = raw;
    }
    if (validate(item.params, params)) throw new ControlError('usage_error');
    const result = name === 'network.get' ? (await oneInstance(name, params, context)).result : await effectResult(name, params, context);
    return output.success(name, result, context.values.json ? null : Object.entries(result.values).map(([k,v]) => displayText(k) + ': ' + displayText(String(v))).join('\n'));
  }
  if (name === 'search-engines.add' || name === 'search-engines.remove') {
    const params = name.endsWith('.add') ? { name: rest[0], template: rest[1] } : { id: rest[0] };
    if (validate(findByName(name).params, params)) throw new ControlError('usage_error');
    const result = await effectResult(name, params, context);
    return output.success(name, result, context.values.json ? null : result.engines.map(e => displayText(e.id) + '\t' + displayText(e.name)).join('\n'));
  }
  if (name === 'search-engines.list' || name === 'search-engines.default') {
    const params = rest.length ? { id: rest[0] } : {};
    const read = name === 'search-engines.list' || !rest.length;
    const method = read ? 'search-engines.list' : name;
    if (validate(findByName(method).params, params)) throw new ControlError('usage_error');
    const result = read ? (await oneInstance(method, params, context)).result : await effectResult(method, params, context);
    const text = name === 'search-engines.default' ? `default: ${displayText(result.defaultId ?? '(none)')}` : result.engines.map(e => `${displayText(e.id)}\t${displayText(e.name)}${e.id === result.defaultId ? ' *' : ''}`).join('\n');
    return output.success(name, result, context.values.json ? null : text);
  }
  if (AI_TASK_NAMES.has(name)) {
    if (['session.model', 'session.reasoning', 'session.branch', 'session.compact'].includes(name)) {
      const item = findByName(name), params = { id: rest[0] };
      for (const key of item.options) if (context.values[key] !== undefined) {
        const raw = context.values[key];
        if (['revision', 'index'].includes(key) && (!/^(0|[1-9][0-9]*)$/.test(raw) || !Number.isSafeInteger(Number(raw)))) throw new ControlError('usage_error');
        params[key] = ['revision', 'index'].includes(key) ? Number(raw) : raw;
      }
      if (validate(item.params, params) || name === 'session.model' && (params.provider === 'beside-chatgpt' ? !params.account : params.account !== undefined) ||
          name === 'session.compact' && (params.result ? params.revision !== undefined || params.instructions !== undefined : params.revision === undefined)) throw new ControlError('usage_error');
      let result = name === 'session.compact' && params.result ? (await oneInstance(name, params, context)).result : await effectResult(name, params, context);
      if (name !== 'session.compact') return output.success(name, result, JSON.stringify(result));
      const accepted = result;
      process.stderr.write(`beside: compact session ${accepted.id} · request ${accepted.requestId} · instance ${accepted.instanceId}\n`);
      try {
        while (result.outcome === 'running') {
          await waitTaskPoll(context.signal);
          const observed = (await oneInstance(name, { id: accepted.id, result: accepted.requestId },
            { ...context, requestId: randomUUID(), values: { instance: accepted.instanceId } })).result;
          if (observed.id !== accepted.id || observed.requestId !== accepted.requestId || observed.instanceId !== accepted.instanceId) throw new ControlError('internal_error');
          result = observed;
        }
      } catch (error) {
        if (!context.signal.aborted && !['control_unavailable', 'instance_not_found'].includes(error.code)) throw error;
        result = { ...result, outcome: context.signal.aborted ? context.signal.reason?.code === 'interrupted' ? 'wait_interrupted' : 'timed_out' : 'disconnected' };
      }
      if (['timed_out', 'disconnected', 'wait_interrupted'].includes(result.outcome)) process.stderr.write(`beside session compact ${accepted.id} --result ${accepted.requestId} --instance ${accepted.instanceId}\n대기 종료는 요약 중단이 아니에요. session stop으로 명시 중단할 수 있어요.\n`);
      output.success(name, result, `대화 ${result.id} · 압축 ${result.requestId} · ${result.outcome}${result.code ? ' · ' + result.code : ''}`);
      process.exitCode = result.outcome === 'completed' ? 0 : 2;
      return;
    }
    if (name === 'session.pending') {
      const params = { id: rest[0], action: context.values.action ?? 'list', ...(context.values.pending ? { pending: context.values.pending } : {}) };
      if (validate(findByName(name).params, params) || (params.action === 'cancel') !== Boolean(params.pending)) throw new ControlError('usage_error');
      const result = params.action === 'list' ? (await oneInstance(name, params, context)).result : await effectResult(name, params, context);
      return output.success(name, result, `대화 ${result.id} · 보류 ${result.held ?? '없음'}\n${result.pending.map(item => `${item.id} · ${item.mode}${item.sending ? ' · 전달 중' : ''} · ${displayText(item.text)}`).join('\n')}`);
    }
    if (name === 'session.result') {
      const params = { id: rest[0], runId: rest[1] };
      if (validate(findByName(name).params, params)) throw new ControlError('usage_error');
      const { result } = await oneInstance(name, params, context);
      return output.task(name, result);
    }
    const params = name === 'exec' ? {} : { id: rest[0] };
    if (name === 'session.edit') for (const key of ['revision', 'index']) {
      const raw = context.values[key];
      if (!/^(0|[1-9][0-9]*)$/.test(raw ?? '') || !Number.isSafeInteger(Number(raw))) throw new ControlError('usage_error');
      params[key] = Number(raw);
    }
    if ((context.values.text !== undefined) === (context.values.stdin === true)) throw new ControlError('usage_error', '--text 또는 --stdin 중 하나만 지정해 주세요.');
    params.text = context.values.stdin ? await readPromptInput(process.stdin, context.signal) : context.values.text;
    if (name === 'exec') for (const key of ['provider', 'model', 'account', 'reasoning', 'window']) if (context.values[key] !== undefined) params[key] = context.values[key];
    if (!validPrompt(params.text) || validate(findByName(name).params, params) || name === 'exec' &&
        (params.provider === 'beside-chatgpt' ? !params.account : params.account !== undefined)) throw new ControlError('usage_error', 'exec에는 명시한 --window, --provider, --model과 --text 또는 --stdin이 필요해요. 구독 모델은 --account도 지정해 주세요.');
    if (context.values.tab !== undefined) params.tabs = context.values.tab;
    if (context.values.file !== undefined) params.files = context.values.file.map(path => resolve(process.cwd(), path));
    if (!validTaskFiles(params.files)) throw new ControlError('usage_error', '--file에는 명시한 로컬 파일 경로를 최대 5개 지정해 주세요.');
    if (!validTaskTabs(params.tabs) || validate(findByName(name).params, params)) throw new ControlError('usage_error', '--tab에는 같은 창의 서로 다른 탭 ID를 최대 5개 지정해 주세요.');
    const accepted = await effectResult(name, params, context);
    if (validate(findByName(name).wireResult, accepted)) throw new ControlError('outcome_unknown');
    if (['session.queue', 'session.steer'].includes(name)) return output.success(name, accepted,
      `대화 ${accepted.id} · 대기 ${accepted.pendingId} · ${accepted.status}\n접수는 답변 완료가 아니에요. beside session pending ${accepted.id} / beside session show ${accepted.id}`);
    process.stderr.write(`beside: accepted session ${accepted.id} · run ${accepted.runId} · instance ${accepted.instanceId} · requestId ${context.requestId}\n`);
    let result = { ...accepted, answer: '', truncated: false };
    delete result.status;
    try {
      while (true) {
        const observed = (await oneInstance('session.result', { id: accepted.id, runId: accepted.runId },
          { ...context, requestId: randomUUID(), values: { instance: accepted.instanceId } })).result;
        if (validate(findByName('session.result').wireResult, observed) || observed.id !== accepted.id || observed.runId !== accepted.runId || observed.instanceId !== accepted.instanceId) {
          throw new ControlError('internal_error', '실행 답변의 식별자가 접수한 작업과 일치하지 않아요.');
        }
        result = { ...observed, window: accepted.window, ...(accepted.files ? { files: accepted.files } : {}) };
        if (result.outcome !== 'running') break;
        await waitTaskPoll(context.signal);
      }
    } catch (error) {
      if (!context.signal.aborted && error.code !== 'control_unavailable' && error.code !== 'instance_not_found') throw error;
      result.outcome = context.signal.aborted ? context.signal.reason?.code === 'interrupted' ? 'wait_interrupted' : 'timed_out' : 'disconnected';
    }
    return output.task(name, result);
  }
  if (name === "models.defaults.set") {
    const params = { key: rest[0], value: rest[1] };
    if (validate(findByName(name).params, params)) throw new ControlError("usage_error");
    const result = await effectResult(name, params, context);
    return output.success(name, result, `AI 기본값 · 추론 ${result.thinkingLevel ?? "미선택"} · 후속 ${result.followUp}`);
  }
  if (AI_WRITE_NAMES.has(name)) {
    const item = findByName(name), params = item.args.length ? { [item.args[0]]: rest[0] } : {};
    if (name === 'accounts.login') {
      if (context.values.account !== undefined) params.account = context.values.account;
    } else if (name === 'keys.set') {
      if (!context.values['key-stdin']) throw new ControlError('usage_error');
      params.key = await readPromptInput(process.stdin, context.signal);
    } else if (name === 'connections.add') {
      params.baseUrl = context.values['base-url']; params.modelId = context.values.model;
      if (context.values['key-stdin']) params.key = await readPromptInput(process.stdin, context.signal);
    } else if (name === 'session.new') {
      for (const key of ['provider', 'model', 'account', 'reasoning']) if (context.values[key] !== undefined) params[key] = context.values[key];
    } else if (name === 'session.prompt') {
      if ((context.values.text !== undefined) === (context.values.stdin === true)) throw new ControlError('usage_error', '--text 또는 --stdin 중 하나만 지정해 주세요.');
      params.text = context.values.stdin ? await readPromptInput(process.stdin, context.signal) : context.values.text;
      if (!validPrompt(params.text)) throw new ControlError('usage_error', '빈 텍스트는 보낼 수 없어요. 올바른 UTF-8 32768바이트·JSON 문자열 49152바이트 이내로 입력해 주세요.');
    }
    if (validate(item.params, params) || name === 'session.new' && (params.provider === 'beside-chatgpt' ? !params.account : params.account !== undefined)) throw new ControlError('usage_error');
    const result = await effectResult(name, params, context);
    const text = name.startsWith('accounts.') ? name === 'accounts.login' ? '로그인을 시작했어요. 기본 브라우저에서 직접 인증한 뒤 beside accounts status로 확인하세요. 취소: beside accounts cancel'
      : name === 'accounts.cancel' ? '현재 로그인 취소를 마쳤어요(로그인이 없으면 변경 없음).'
      : `계정 ${result.profileId} · ${result.status}${result.remoteRevocation ? ` · 원격 해제 ${result.remoteRevocation}` : ''} · 상태: beside accounts status`
      : name.startsWith('keys.') ? `제공자 ${result.provider} · ${result.status} · 현재 상태: beside models list` : name.startsWith('connections.') ? `연결 ${result.id} · ${result.status} · 현재 목록: beside connections list` : name === 'session.new' ? `새 대화 ${result.id}` : name === 'session.prompt' ? `질문을 접수했어요 · 대화 ${result.id} · 실행 ${result.runId}\n완료 상태와 답변: beside session show ${result.id}`
      : result.status === 'idle' ? `대화 ${result.id} · 실행 중인 응답·요약 없음` : `대화 ${result.id} · ${result.activity === 'compaction' ? '요약' : '응답'} 중단 요청을 보냈어요. 완료 상태는 session show로 확인해 주세요.`;
    return output.success(name, result, text);
  }
  if (AI_READ_NAMES.has(name)) {
    const item = findByName(name), params = {};
    if (item.args.length) params[item.args[0]] = rest[0];
    for (const option of item.options) {
      const raw = context.values[option];
      if (raw === undefined) continue;
      const numeric = ['limit', 'revision', 'offset'].includes(option) || (option === 'after' && name === 'session.show');
      if (numeric && (!/^(0|[1-9][0-9]*)$/.test(raw) || !Number.isSafeInteger(Number(raw)))) throw new ControlError('usage_error');
      params[option] = numeric ? Number(raw) : raw;
    }
    if (validate(item.params, params) || (typeof params.after === 'string' && !Number.isSafeInteger(Number(params.after.split(':')[0])))) throw new ControlError('usage_error');
    const { result } = await oneInstance(name, params, context);
    return output.success(name, result, context.values.json ? null : aiReadText(name, result));
  }
  if (name.startsWith('settings.') && Object.hasOwn(SETTINGS_COMMANDS, name.slice(9))) {
    const item = findByName(name), params = {};
    if (item.args.length) params.key = rest[0];
    if (name === 'settings.set') {
      if (!['true', 'false'].includes(rest[1])) throw new ControlError('usage_error', '설정 값은 true 또는 false만 쓸 수 있어요.');
      params.value = rest[1] === 'true';
    }
    if (context.values['if-revision'] !== undefined) params.ifRevision = context.values['if-revision'];
    if (validate(item.params, params) || (params.ifRevision !== undefined && !params.ifRevision.startsWith(`${params.key}:`))) throw new ControlError('usage_error');
    const result = await settingsCommand(name, params, context);
    return output.success(name, result, context.values.json ? null : settingsText(result));
  }
  if (name === 'version') {
    const result = { version: VERSION, cli: { protocolVersion: PROTOCOL_VERSION, supportedVersions: [...SUPPORTED_VERSIONS], build: BUILD }, node: process.version };
    return output.success(name, result, `Beside ${VERSION || 'source checkout'} · CLI protocol ${PROTOCOL_VERSION} · build ${BUILD || '—'} · Node ${process.version}`);
  }
  if (name === 'help') return output.success(name, { text: helpText(rest) }, helpText(rest));
  if (name === 'doctor') {
    const { values, unavailable, ignored } = await forEachInstance('app.status', context);
    const instances = values.map(statusRow);
    const diagnosis = unavailable.some(row => row.code === 'protocol_mismatch') || instances.some(row => row.buildMatchesCli === false || row.protocolVersion !== PROTOCOL_VERSION) ? 'version_mismatch'
      : instances.some(row => row.state !== 'ready' || row.services.control !== 'ready' || row.services.browser !== 'ready' || row.services.conversation.state !== 'ready') ? 'service_failure'
      : unavailable.length ? 'unreachable' : instances.length ? 'healthy' : 'not_running';
    return output.success(name, { diagnosis, instances, unavailable, ignoredRecords: ignored, cli: { protocolVersion: PROTOCOL_VERSION, build: BUILD } }, ({ healthy: '정상', not_running: '실행 중인 Beside 없음', unreachable: '기록된 Beside endpoint 연결 실패', version_mismatch: 'CLI와 앱 버전/build 불일치', service_failure: '서비스 준비 상태를 확인해 주세요(starting 또는 실패일 수 있어요)' })[diagnosis]);
  }
  if (name === 'status' || name === 'instances.list') {
    const { values: answers, unavailable, ignored } = await forEachInstance('app.status', context);
    const rows = answers.map(statusRow);
    const result = name === 'status'
      ? { running: rows.length > 0, directory: context.directory, instances: rows, unavailable, ignoredRecords: ignored, cli: { protocolVersion: PROTOCOL_VERSION, build: BUILD } }
      : { instances: rows, unavailable, ignoredRecords: ignored };
    const lines = rows.length ? rows.map(row => `${short(row.instanceId)}  ${stateText(row.state)}  profile ${profileText(row)}  pid ${row.pid}  ${serviceText(row)}` +
      (row.buildMatchesCli === false ? '  [CLI와 앱 build 다름]' : '')) : ['실행 중인 Beside가 없어요.'];
    if (unavailable.length) lines.push(`연결하지 못한 기록 ${unavailable.length}개: ` + unavailable.map(item => `${short(item.instanceId)} ${item.code}`).join(', '));
    return output.success(name, result, lines.join('\n'));
  }
  if (name === 'profiles.list') {
    const { values: answers, unavailable } = await forEachInstance('profiles.list', context);
    const profiles = answers.flatMap(answer => answer.profiles);
    const result = { scope: 'running-instances', complete: false, profiles, unavailable };
    const lines = profiles.map(item => `${item.id}  ${item.name ?? '(이름 없음)'}  instance ${short(item.instanceId)}`);
    lines.push(profiles.length ? '(실행 중인 Beside의 profile만 보여요. 실행하지 않은 profile은 읽지 않아요.)' : '실행 중인 Beside가 없어요. 실행하지 않은 profile은 읽지 않아요.');
    return output.success(name, result, lines.join('\n'));
  }
  if (name === 'windows.list') {
    const { result } = await oneInstance('windows.list', null, context);
    const lines = result.windows.map(windowText);
    return output.success(name, result, lines.length ? lines.join('\n') : '열린 브라우저 창이 없어요.');
  }
  if (name === 'windows.open') {
    const { result } = await oneInstance('windows.open', { private: context.values.private === true }, context);
    return output.success(name, result, `창을 열었어요: ${windowText(result.window)}`);
  }
  if (name === 'windows.focus') {
    const { result } = await oneInstance('windows.focus', { window: windowArg(rest[0]) }, context);
    return output.success(name, result, `창을 앞으로 가져왔어요: ${windowText(result.window)}`);
  }
  if (name === 'windows.resize') {
    const params = { window: windowArg(rest[0]), ...resizeParams(context.values) };
    const { result } = await oneInstance('windows.resize', params, context);
    const what = params.state ? { normal: '보통 상태로 되돌렸어요', minimized: '최소화했어요', maximized: '최대화했어요' }[params.state] : '위치·크기를 바꿨어요';
    const adjusted = result.adjusted.length ? `  (요청과 다름: ${result.adjusted.map(key => `${key} ${params[key]}→${result.window.bounds[key]}`).join(', ')}. Firefox·OS가 정한 값이에요)` : '';
    return output.success(name, result, `${result.changed ? what : '이미 그 상태예요(바꾸지 않음)'}: ${windowText(result.window)}${adjusted}`);
  }
  if (name === 'windows.fullscreen') {
    const fullscreen = setOption(context.values.fullscreen, 'fullscreen', 'windows fullscreen');
    const { result } = await oneInstance('windows.fullscreen', { window: windowArg(rest[0]), fullscreen }, context);
    const label = fullscreen ? '전체 화면으로 만들었어요' : '전체 화면에서 나왔어요';
    return output.success(name, result, `${result.changed ? label : `이미 ${fullscreen ? '전체 화면' : '전체 화면이 아니'}에요(바꾸지 않음)`}: ${windowText(result.window)}`);
  }
  if (name === 'windows.close' || name === 'tabs.close') {
    const params = name === 'windows.close' ? { window: windowArg(rest[0]) } : { tab: tabArg(rest[0]) };
    const chosen = await selectInstance(context, candidates(discover(context.directory).records, context.values));
    const result = await follow(context, chosen, { start: { method: name, params, label: name === 'windows.close' ? '창 닫기' : '탭 닫기' } });
    return output.success(name, result, `${name === 'windows.close' ? '창' : '탭'}을 닫았어요: ${rest[0]} (작업 ${result.operation.id})`);
  }
  if (name === 'groups.list') {
    const { result } = await oneInstance('groups.list', { window: windowOption(context.values.window, 'groups list') }, context);
    const lines = result.groups.map(groupText);
    if (result.truncated) lines.push(`(그룹 ${result.total}개 중 ${result.groups.length}개만 보여요.)`);
    return output.success(name, result, lines.length ? lines.join('\n') : '이 창에는 열린 탭 그룹이 없어요.');
  }
  if (name === 'groups.create') {
    const params = { window: windowOption(context.values.window, 'groups create'), tabs: tabsOption(context.values.tabs, 'tabs'), ...groupValues(context.values) };
    const { result } = await oneInstance('groups.create', params, context);
    return output.success(name, result, `탭 그룹을 만들었어요: ${groupText(result.group)}${sourceText(result.sourceGroups)}`);
  }
  if (name === 'groups.update') {
    const { values } = context;
    const params = { group: groupArg(rest[0]), ...groupValues(values),
      ...(values.collapsed !== undefined ? { collapsed: setOption(values.collapsed, 'collapsed', 'groups update') } : {}),
      ...(values.add !== undefined ? { add: tabsOption(values.add, 'add') } : {}), ...(values.remove !== undefined ? { remove: tabsOption(values.remove, 'remove') } : {}) };
    if (Object.keys(params).length === 1) throw new ControlError('usage_error', '`beside groups update`에는 --label·--color·--collapsed·--add·--remove 중 바꿀 것을 하나 이상 써 주세요.', { options: ['label', 'color', 'collapsed', 'add', 'remove'] });
    if (params.add && params.remove?.some(id => params.add.includes(id))) throw new ControlError('usage_error', '같은 탭을 --add와 --remove에 함께 쓸 수 없어요.', { options: ['add', 'remove'] });
    const { result } = await oneInstance('groups.update', params, context);
    const text = result.removed ? `그룹의 탭을 모두 빼서 Firefox가 그룹을 없앴어요: ${rest[0]} (탭은 닫지 않았어요)`
      : `${result.changed.length ? `탭 그룹을 바꿨어요(${result.changed.join(', ')})` : '이미 그 상태예요(바꾸지 않음)'}: ${groupText(result.group)}`;
    return output.success(name, result, text + sourceText(result.sourceGroups));
  }
  if (name === 'groups.remove') {
    const mode = context.values.mode;
    if (mode !== 'ungroup' && mode !== 'close') {
      throw new ControlError('usage_error', '`beside groups remove`에는 --mode ungroup(그룹만 해제, 탭은 남음) 또는 --mode close(그룹의 탭을 닫음)를 써 주세요. 생략하면 아무것도 하지 않아요.', { option: 'mode' });
    }
    const params = { group: groupArg(rest[0]), mode };
    if (mode === 'ungroup') {
      const { result } = await oneInstance('groups.remove', params, context);
      return output.success(name, result, `그룹을 해제했어요: ${rest[0]} (탭 ${result.tabCount}개는 그대로: ${result.tabs.join(' ')}${result.tabsTruncated ? ' …' : ''})`);
    }
    const chosen = await selectInstance(context, candidates(discover(context.directory).records, context.values));
    const result = await follow(context, chosen, { start: { method: name, params, label: '그룹 닫기' } });
    return output.success(name, result, `그룹과 그 탭을 닫았어요: ${rest[0]} (작업 ${result.operation.id})`);
  }
  if (name === 'tabs.list') {
    const { result } = await oneInstance('tabs.list', context.values.window !== undefined ? { window: windowArg(context.values.window) } : null, context);
    const lines = result.tabs.map(tabText);
    if (result.truncated) lines.push(`(탭 ${result.total}개 중 ${result.tabs.length}개만 보여요. --window로 창을 나눠 보세요.)`);
    return output.success(name, result, lines.length ? lines.join('\n') : '열린 탭이 없어요.');
  }
  if (name === 'tabs.select') {
    const { result } = await oneInstance('tabs.select', { tab: tabArg(rest[0]) }, context);
    return output.success(name, result, `탭을 선택했어요: ${tabText(result.tab)}`);
  }
  if (name === 'tabs.move') {
    const params = { tab: tabArg(rest[0]), index: indexOption(context.values.index), ...(context.values.window !== undefined ? { window: windowArg(context.values.window) } : {}) };
    const { result } = await oneInstance('tabs.move', params, context);
    return output.success(name, result, `탭을 옮겼어요: ${tabText(result.tab)}${result.sourceWindowClosed ? ' (원래 창은 마지막 탭이 나가 닫혀요)' : ''}`);
  }
  if (name === 'tabs.duplicate') {
    const { result } = await oneInstance('tabs.duplicate', { tab: tabArg(rest[0]) }, context);
    const restore = { waiting: '복원 대기 중(아직 내용 없음)', restoring: '복원 시작됨(로드는 계속될 수 있음)', restored: '복원 완료' }[result.restore];
    return output.success(name, result, `탭을 복제했어요(${restore}): ${tabText(result.tab)}`);
  }
  if (name === 'tabs.closed') {
    const { result } = await oneInstance('tabs.closed', { window: windowOption(context.values.window, 'tabs closed') }, context);
    const lines = result.closedTabs.map(closedText);
    if (result.truncated) lines.push(`(닫은 탭 ${result.total}개 중 ${result.closedTabs.length}개만 보여요.)`);
    return output.success(name, result, lines.length ? lines.join('\n') : '이 창에 다시 열 수 있는 닫은 탭이 없어요.');
  }
  if (name === 'tabs.reopen') {
    const params = { window: windowOption(context.values.window, 'tabs reopen'), ...(rest.length ? { closedTab: closedTabArg(rest[0]) } : {}) };
    const { result } = await oneInstance('tabs.reopen', params, context);
    const restore = { waiting: '복원 대기 중(아직 내용 없음)', restoring: '복원 시작됨(로드는 계속될 수 있음)', restored: '복원 완료' }[result.restore];
    return output.success(name, result, `닫은 탭 ${result.closedTab.id}을 다시 열었어요(${restore}, 그 창에서 선택됨): ${tabText(result.tab)}`);
  }
  if (name === 'tabs.pin' || name === 'tabs.mute') {
    const option = name === 'tabs.pin' ? 'pinned' : 'muted';
    const value = setOption(context.values[option], option, name.replace('.', ' '));
    const { result } = await oneInstance(name, { tab: tabArg(rest[0]), [option]: value }, context);
    const label = name === 'tabs.pin' ? (value ? '고정' : '고정 해제') : (value ? '음소거' : '음소거 해제');
    return output.success(name, result, `${result.changed ? `탭을 ${label}했어요` : `이미 ${label} 상태예요(바꾸지 않음)`}: ${tabText(result.tab)}`);
  }
  if (name.startsWith('passwords.')) {
    let params = name === 'passwords.exclude' ? { host: rest[0] } : name === 'passwords.include' ? { origin: rest[0] } : {};
    if (['passwords.unlock', 'passwords.settings', 'passwords.import', 'passwords.export', 'passwords.clear'].includes(name)) {
      params = { window: windowArg(context.values.window) };
      if (context.values.setting !== undefined || context.values.value !== undefined) {
        if (name !== 'passwords.settings') throw new ControlError('usage_error');
        try { params.key = context.values.setting; params.value = JSON.parse(context.values.value); }
        catch { throw new ControlError('usage_error', 'setting과 JSON value를 함께 입력해 주세요.'); }
      }
    }
    if (validate(findByName(name).params, params)) throw new ControlError('usage_error', ['passwords.unlock', 'passwords.settings', 'passwords.import', 'passwords.export', 'passwords.clear'].includes(name) ? '정확한 --window와 설정 KEY/JSON 값을 확인해 주세요.' : '명시 host 또는 정확 제외 origin을 확인해 주세요.');
    const result = name === 'passwords.status' ? (await oneInstance(name, params, context)).result : await effectResult(name, params, context);
    if (['passwords.import', 'passwords.export', 'passwords.clear'].includes(name)) return output.success(name, result, result.window + (result.status === 'requested' ? ' · 가져오기 UI 열기 접수(가져오기 완료 아님)' : ' · 기존 비밀번호 작업 완료'));
    if (name === 'passwords.unlock') return output.success(name, result, result.window + ' · 잠금 해제 확인');
    if (name === 'passwords.settings') return output.success(name, result, result.window + ' · 비밀번호 설정\n' + Object.entries(result.settings).map(([key, value]) => key + ': ' + (value === null ? '지원 밖 값' : String(value))).join('\n'));
    return output.success(name, result, [`저장 ${result.count} · 기본 비밀번호 ${result.primaryPassword ? '있음' : '없음'} · ${result.locked ? '잠김' : '잠기지 않음'}`,
      ...result.excluded.map(item => displayText(item.origin))].join('\n'));
  }
  if (name.startsWith('permissions.')) {
    const params = { tab: tabArg(rest[0]), ...(name === 'permissions.list' ? {} : { permission: rest[1] }), ...(name === 'permissions.set' ? { state: rest[2] } : {}) };
    if (validate(findByName(name).params, params)) throw new ControlError('usage_error', '명시 탭과 geo|desktop-notification, set의 allow|block을 확인해 주세요.');
    const result = name === 'permissions.list' ? (await oneInstance(name, params, context)).result : await effectResult(name, params, context);
    return output.success(name, result, `${result.tab} · ${displayText(result.origin)}${result.private ? ' · private' : ''}\n` + result.items.map(row =>
      `${row.id === 'geo' ? '위치' : '알림'} (${row.id}) · ${row.state} · default ${row.defaultState} · ${row.scope} · override ${row.explicit}${row.locked ? ' · locked' : ''}`).join('\n'));
  }
  if ((name.startsWith('extensions.') && name !== 'extensions.options') || name.startsWith('containers.')) {
    const [domain, action] = name.split('.'), params = {};
    if (!['list', 'create'].includes(action)) params.id = domain === 'containers' ? (/^[1-9][0-9]*$/.test(rest[0]) ? Number(rest[0]) : NaN) : rest[0];
    if (domain === 'extensions' && ['install','update'].includes(action)) { params.path = resolve(rest[1]); params.window = context.values.window; }
    for (const key of ['name', 'icon', 'color']) if (context.values[key] !== undefined) params[key] = context.values[key];
    if (validate(findByName(name).params, params)) throw new ControlError('usage_error', '명시 ID와 필요한 이름/icon/color를 확인해 주세요.');
    const result = action === 'list' ? (await oneInstance(name, params, context)).result : await effectResult(name, params, context);
    return output.success(name, result, result.items ? result.items.map(row => `${row.id} · ${displayText(row.name)}${domain === 'extensions' ? ' · active ' + row.active : ' · ' + row.icon + '/' + row.color}`).join('\n') : `${result.id ?? result.item.id} · ${result.status}`);
  }
  if (name === 'app.default-browser') {
    const params = { ...(context.values.set === undefined ? {} : { set: context.values.set }), ...(context.values.window === undefined ? {} : { window: context.values.window }) };
    if ((params.set === true && !params.window) || (params.window && params.set !== true) || validate(findByName(name).params, params)) throw new ControlError('usage_error', '--set에는 정확한 --window가 필요해요.');
    const result = params.set === true ? await effectResult(name, params, context) : (await oneInstance(name, params, context)).result;
    return output.success(name, result, '설정 요청 ' + result.requested + ' · 현재 기본 브라우저 ' + result.isDefault);
  }
  if (name.startsWith('history.')) {
    const params = name === 'history.search' ? { text: rest[0], limit: context.values.limit === undefined ? 50 : /^[1-9][0-9]*$/.test(context.values.limit) ? Number(context.values.limit) : NaN } : { guid: rest[0] };
    if (validate(findByName(name).params, params)) throw new ControlError('usage_error', '검색어(1–2000자)와 limit 1..100 또는 정확 page GUID를 확인해 주세요.');
    const result = name === 'history.search' ? (await oneInstance(name, params, context)).result : await effectResult(name, params, context);
    return output.success(name, result, result.items ? result.items.map(item => `${item.guid} · ${displayText(item.title)} · ${displayText(item.url)} · ${item.lastVisited}`).join('\n') + (result.truncated ? '\n(출력 제한됨)' : '') : `${result.guid} · 방문 제거 요청 완료`);
  }
  if (name.startsWith('bookmarks.')) {
    const params = {};
    if (['bookmarks.update', 'bookmarks.remove', 'bookmarks.move'].includes(name)) params.guid = rest[0];
    if (['bookmarks.import', 'bookmarks.export'].includes(name)) params.path = resolve(rest[0]);
    if (name === 'bookmarks.move') { params.parentGuid = context.values.parent; params.index = /^-?[0-9]+$/.test(context.values.index ?? '-1') ? Number(context.values.index ?? '-1') : NaN; }
    for (const key of ['url', 'title', 'query']) if (context.values[key] !== undefined) params[key] = context.values[key];
    if (name === 'bookmarks.list') params.limit = context.values.limit === undefined ? 50 : /^[1-9][0-9]*$/.test(context.values.limit) ? Number(context.values.limit) : NaN;
    if (validate(findByName(name).params, params)) throw new ControlError('usage_error', '북마크 GUID와 URL/title 또는 query/limit 인수를 확인해 주세요.');
    const result = name === 'bookmarks.list' ? (await oneInstance(name, params, context)).result : await effectResult(name, params, context);
    if (result.moved) return output.success(name, result, result.guid + ' · parent ' + result.parentGuid + ' · index ' + result.index);
    if (result.completed) return output.success(name, result, displayText(result.path) + ' · HTML 완료 · ' + result.count);
    return output.success(name, result, (result.items ?? [result.item]).map(item => `${item.guid} · ${displayText(item.title)} · ${displayText(item.url)} · parent ${item.parentGuid}`).join('\n') + (result.truncated ? '\n(출력 제한됨)' : ''));
  }
  if (name.startsWith('downloads.')) {
    const params = name === 'downloads.list' ? { scope: context.values.scope ?? 'public', limit: context.values.limit === undefined ? 50 :
      /^[1-9][0-9]*$/.test(context.values.limit) ? Number(context.values.limit) : NaN } : { id: rest[0] };
    if (name === 'downloads.wait') params.timeout = Math.min(15000, context.remaining());
    if (validate(findByName(name).params, params)) throw new ControlError('usage_error', 'downloads에는 정확 ID 또는 --scope public|private|all, --limit 1..100을 써 주세요.');
    if (['downloads.pause', 'downloads.resume', 'downloads.cancel', 'downloads.retry', 'downloads.open', 'downloads.reveal', 'downloads.remove'].includes(name)) {
      const result = await effectResult(name, params, context);
      if (result.action === 'remove') return output.success(name, result, `${result.id} · remove · completed · scope:session (파일·방문 기록 보존; 영구 기록에서 다시 나타날 수 있음)`);
      if (['open', 'reveal'].includes(result.action)) return output.success(name, result, `${result.id} · ${result.action} · accepted (열기/보이기 요청, OS 실제 열람 확인 아님)`);
      return output.success(name, result, `${result.id} · ${result.action} · ${result.status} (전송 완료는 downloads show/wait로 확인)`);
    }
    const { result } = await oneInstance(name, params, context);
    const rows = result.items ?? [result.item];
    const text = rows.map(row => `${row.id} · ${row.state} · ${displayText(row.name)} · ${row.currentBytes ?? '?'}/${row.totalBytes ?? '?'} bytes · ${row.private ? 'private' : 'public'}\n  ${displayText(row.path)} · target ${row.target.observation}: exists=${row.target.exists ?? 'unknown'}, size=${row.target.size ?? 'unknown'}${row.succeeded && row.target.exists !== true ? ' (과거 성공; 현재 파일 준비 미확인)' : ''}`).join('\n') || '이 범위의 다운로드가 없어요.';
    return output.success(name, result, text + (result.truncated ? `\n(${result.total}개 중 ${rows.length}개)` : ''));
  }
  if (name === 'page.screenshot') {
    if (!context.values.output || context.values.output.includes('\0')) throw new ControlError('usage_error', '--output에 새 PNG 파일 경로를 명시해 주세요.');
    const params = { tab: rest[0], output: resolve(process.cwd(), context.values.output) };
    if (validate(findByName(name).params, params)) throw new ControlError('usage_error', '명시한 탭 ID와 4096자 이하 출력 경로를 확인해 주세요.');
    const result = await effectResult(name, params, context);
    return output.success(name, result, `PNG 저장: ${displayText(result.output)} · ${result.width}×${result.height} · ${result.bytes} bytes (${result.tab}, ${result.document})`);
  }
  if (name === 'page.print' || name === 'page.save') {
    const params = { tab: rest[0] };
    if (name === 'page.save') {
      if (!context.values.output || context.values.output.includes('\0')) throw new ControlError('usage_error', '--output에 새 text 파일 경로를 명시해 주세요.');
      params.output = resolve(process.cwd(), context.values.output);
    }
    if (validate(findByName(name).params, params)) throw new ControlError('usage_error', '명시 탭과 새 출력 경로를 확인해 주세요.');
    const result = await effectResult(name, params, context);
    return output.success(name, result, name === 'page.print' ? 'Firefox 인쇄 UI 요청 · requested (인쇄/취소/물리 출력 결과 미확인)' : 'Text 저장: ' + displayText(result.output) + ' · ' + result.bytes + ' bytes');
  }
  if (name === 'page.pdf') {
    if (!context.values.output || context.values.output.includes('\0')) throw new ControlError('usage_error', '--output에 새 PDF 파일 경로를 명시해 주세요.');
    const params = { tab: rest[0], output: resolve(process.cwd(), context.values.output) };
    if (validate(findByName(name).params, params)) throw new ControlError('usage_error', '명시한 탭 ID와 4096자 이하 출력 경로를 확인해 주세요.');
    const result = await effectResult(name, params, context);
    return output.success(name, result, `PDF 저장: ${displayText(result.output)} · ${result.bytes} bytes (${result.tab}, ${result.document})`);
  }
  if (name === 'page.text' || name === 'page.snapshot') {
    const { result } = await oneInstance(name, { tab: tabArg(rest[0]) }, context);
    return output.success(name, result, pageText(result));
  }
  if (name === 'page.wait') {
    const params = { tab: tabArg(rest[0]) };
    for (const key of ['ready', 'state', 'snapshot', 'ref']) if (context.values[key] !== undefined) params[key] = context.values[key];
    if (validate(findByName(name).params, params)) {
      throw new ControlError('usage_error', '--ready interactive|complete 또는 --snapshot·--ref와 --state visible|hidden|enabled|disabled를 지정해 주세요.');
    }
    const { result } = await oneInstance(name, { ...params, timeout: context.timeout }, context);
    return output.success(name, result, `상태 확인: ${result.state} (${result.document}, ${result.elapsedMs}ms)`);
  }
  if (['page.click', 'page.fill', 'page.select', 'page.find', 'page.scroll'].includes(name)) {
    let params;
    const { snapshot, ref, text, value } = context.values;
    if (name === 'page.scroll') {
      params = { tab: tabArg(rest[0]), mode: context.values.mode ?? 'by' };
      if (!['by', 'to'].includes(params.mode)) throw new ControlError('usage_error', '--mode는 by 또는 to를 써 주세요.');
      if (context.values.x === undefined && context.values.y === undefined) throw new ControlError('usage_error', '최소 한 축(--x 또는 --y)을 지정해 주세요.');
      for (const axis of ['x', 'y']) if (context.values[axis] !== undefined) {
        const raw = context.values[axis];
        if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(raw)) throw new ControlError('usage_error', '--x·--y에는 10진수 CSS px를 써 주세요(소수 허용, 음수는 --y=-500).');
        params[axis] = Number(raw);
        if (!Number.isFinite(params[axis]) || Math.abs(params[axis]) > 10000000) throw new ControlError('usage_error', '--x·--y는 각각 ±10000000 CSS px 이내여야 해요.');
      }
      for (const key of ['document', 'snapshot', 'ref']) if (context.values[key] !== undefined) params[key] = context.values[key];
      if (params.document !== undefined && (snapshot !== undefined || ref !== undefined)) throw new ControlError('usage_error', '--document와 --snapshot·--ref는 함께 쓰지 않아요.');
      if ((snapshot !== undefined) !== (ref !== undefined)) throw new ControlError('usage_error', '--snapshot과 --ref를 함께 지정해 주세요.');
      for (const [key, pattern] of [['document', DOCUMENT_ID], ['snapshot', SNAPSHOT_ID], ['ref', ELEMENT_REF]]) {
        if (params[key] !== undefined && !pattern.test(params[key])) throw new ControlError('usage_error', `--${key} ID 형식이 맞지 않아요. page text/snapshot에서 받은 ID를 사용해 주세요.`);
      }
      if (validate(findByName(name).params, params)) throw new ControlError('usage_error', 'page scroll 옵션 형식이 맞지 않아요. help page scroll을 확인해 주세요.');
    } else if (name === 'page.find') {
      const mode = context.values.mode || 'start';
      if (!['start', 'next', 'previous', 'clear'].includes(mode)) throw new ControlError('usage_error', '--mode는 start, next, previous, clear 중 하나예요.');
      if (mode === 'clear') {
        if (['text', 'case-sensitive', 'entire-word', 'match-diacritics', 'highlight'].some(key => context.values[key] !== undefined)) throw new ControlError('usage_error', '--mode clear에는 검색어·검색 옵션을 함께 쓰지 않아요.');
        params = { tab: tabArg(rest[0]), mode };
      } else {
        if (typeof text !== 'string' || !text.length || text.length > 2000) throw new ControlError('usage_error', '--text에 1–2000자의 검색어를 명시해 주세요. -로 시작하면 --text=<값>을 써 주세요.');
        params = { tab: tabArg(rest[0]), text, mode };
        for (const [option, key] of [['case-sensitive', 'caseSensitive'], ['entire-word', 'entireWord'], ['match-diacritics', 'matchDiacritics'], ['highlight', 'highlight']]) {
          params[key] = context.values[option] === undefined ? false : setOption(context.values[option], option, 'page find');
        }
      }
    } else {
    if (!snapshot || !SNAPSHOT_ID.test(snapshot) || !ref || !ELEMENT_REF.test(ref)) throw new ControlError('usage_error', '--snapshot과 --ref를 page snapshot의 ID로 명시해 주세요.');
    const field = name === 'page.fill' ? 'text' : name === 'page.select' ? 'value' : null;
    if (field && (typeof context.values[field] !== 'string' || context.values[field].length > 2000)) throw new ControlError('usage_error', `--${field}에 2000자 이하의 문자열을 명시해 주세요(빈 문자열 허용).`);
    params = { tab: tabArg(rest[0]), snapshot, ref, ...(field ? { [field]: field === 'text' ? text : value } : {}) };
    }
    const result = await effectResult(name, params, context);
    return output.success(name, result, name === 'page.scroll'
      ? `스크롤 ${result.changed ? '변경 관찰' : '움직임 없음'}: (${Number(result.before.x.toFixed(2))}, ${Number(result.before.y.toFixed(2))}) → (${Number(result.after.x.toFixed(2))}, ${Number(result.after.y.toFixed(2))}) CSS px (이후 페이지 변화는 별도)`
      : name === 'page.find'
      ? findText(result)
      : `요소 동작: ${result.status}, 이후 대상: ${result.after} (저장·전송·탐색 완료 확인은 별도)`);
  }
  if (LOADS.has(name)) {
    const params = name === 'tabs.open'
      ? { url: rest[0], ...(context.values.window !== undefined ? { window: windowArg(context.values.window) } : {}), select: context.values.select === true }
      : name === 'tabs.navigate' ? { tab: tabArg(rest[0]), url: rest[1] }
        : name === 'tabs.reload' ? { tab: tabArg(rest[0]), bypassCache: context.values['bypass-cache'] === true } : { tab: tabArg(rest[0]) };
    const result = await tabLoad(context, name, params);
    const reached = { requested: '요청 접수', committed: '새 문서 표시', loaded: '로드 완료' }[result.reached];
    const done = { 'tabs.open': '탭을 열었어요', 'tabs.navigate': '탭에서 열었어요', 'tabs.back': '뒤로 갔어요', 'tabs.forward': '앞으로 갔어요',
      'tabs.reload': params.bypassCache ? '캐시 없이 새로고침했어요' : '새로고침했어요' }[name];
    return output.success(name, result, `${done} (${reached}): ${tabText(result.tab)}`);
  }
  if (name === 'events.subscribe') return stream(context);
  if (name === 'app.start') {
    const result = await startCommand(context);
    const row = result.instances[0];
    const text = result.outcome === 'started'
      ? `Beside를 시작했어요: instance ${short(row.instanceId)}  profile ${profileText(row)}  ${stateText(row.state)}${result.startedBy === 'other' ? ' (동시에 실행한 다른 요청이 시작함)' : ''}`
      : '이미 실행 중이라 새로 시작하지 않았어요: ' + result.instances.map(item => `${short(item.instanceId)} profile ${profileText(item)}`).join(', ');
    return output.success(name, result, text);
  }
  if (name === 'app.restart') {
    if (!context.values.instance) throw new ControlError('usage_error', '--instance로 재시작 대상을 명시해 주세요.');
    const requestedAt = Date.now();
    const chosen = await selectInstance(context, candidates(discover(context.directory).records, context.values));
    let before;
    try { before = (await chosen.connection.request('app.status', {}, { signal: context.signal })).result; }
    catch (error) { chosen.connection.close(); throw error; }
    if (!before.app.installation) { chosen.connection.close(); throw new ControlError('unsupported'); }
    const ended = await follow(context, chosen, { start: { method: 'app.restart', label: '재시작' } });
    const scan = { ...context, values: { ...context.values, instance: undefined } };
    for (;;) {
      const { values } = await forEachInstance('app.status', scan);
      const matches = restartMatches(values, before, requestedAt);
      if (matches.length > 1) throw new ControlError('outcome_unknown');
      if (matches.length === 1) return output.success(name, { previousInstance: before.instance.id, instance: statusRow(matches[0]), operation: ended.operation, ready: true }, '같은 profile·installation의 새 Beside instance가 준비됐어요.');
      await pause(200, context.signal);
    }
  }
  if (name === 'extensions.options') {
    if (!context.values.window) throw new ControlError('usage_error', '--window가 필요해요.');
    const { result } = await oneInstance(name, { id: rest[0], window: windowArg(context.values.window) }, context);
    return output.success(name, result, '지정 창의 확장 옵션 동작을 요청했어요. 문서 로드 완료는 확인하지 않았어요.');
  }
  if (name === 'app.quit') {
    const chosen = await selectInstance(context, candidates(discover(context.directory).records, context.values));
    const result = await follow(context, chosen, { quit: true });
    return output.success(name, result, `Beside를 종료했어요: instance ${short(chosen.record.instanceId)} (작업 ${result.operation.id})`);
  }
  if (name === 'operations.wait') {
    const chosen = await selectInstance(context, operationTarget(context, rest[0]));
    const result = await follow(context, chosen, { id: rest[0] });
    return output.success(name, result, `작업이 끝났어요: ${operationText(result.operation)}`);
  }
  if (name === 'operations.list') {
    const { result } = await oneInstance('operations.list', null, context);
    return output.success(name, result, result.operations.length ? result.operations.map(operationText).join('\n') : '이 instance의 작업 기록이 없어요.');
  }
  if (name === 'operations.inspect' || name === 'operations.cancel') {
    const chosen = await selectInstance(context, operationTarget(context, rest[0]));
    let result;
    try { result = (await chosen.connection.request(name, { requestId: context.requestId, params: { id: rest[0] } }, { signal: context.signal })).result; }
    finally { chosen.connection.close(); }
    return output.success(name, result, operationText(result.operation));
  }
  if (name === 'capabilities' || name === 'schema') {
    const params = name === 'schema' && rest.length ? { command: rest.join('.') } : null;
    if (params && !findByName(params.command)) throw new ControlError('unknown_command', undefined, { command: params.command.slice(0, 128) });
    // From the app when it identifies one instance; otherwise this CLI's own registry.
    const remote = await oneInstance(name === 'schema' ? 'app.schema' : 'app.capabilities', params, context, { optional: true });
    const value = remote ? remote.result : name === 'schema' ? schema(params?.command) : capabilities();
    const result = { source: remote ? 'app' : 'cli', ...(remote ? { instanceId: remote.record.instanceId } : {}), ...value };
    if (name === 'schema') return output.success(name, result, JSON.stringify(result, null, 2));
    const lines = value.domains.map(domain => `${domain.id} ${domain.title}: ` + (domain.available.length ? '사용 가능 ' + domain.available.join(', ') + ' · ' : '') + `미구현 ${domain.notImplemented.length}`);
    lines.push(`(출처: ${remote ? 'instance ' + short(remote.record.instanceId) : '이 CLI'})`);
    return output.success(name, result, lines.join('\n'));
  }
  throw new ControlError('internal_error');
}

export async function main(argv = process.argv.slice(2)) {
  const head = argv.slice(0, argv.includes('--') ? argv.indexOf('--') : argv.length);
  // --json keeps its one-object failure even when combined with --stream (refused below).
  const json = head.includes('--json'), streaming = !json && head.includes('--stream');
  const boundedInput = head.some(word => ['exec', 'session', 'models', 'accounts', 'settings', 'connections', 'keys'].includes(word));
  const output = streaming ? new StreamOutput() : new Output(json);
  let parsed;
  try { parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true }); }
  catch (error) {
    if (boundedInput) { output.failure(new ControlError('usage_error', head.some(arg => /^(--text)(=|$)/.test(arg))
      ? '텍스트 옵션 형식이 맞지 않아요. -로 시작하는 값은 --text=-5처럼 등호로 붙여 주세요.' : undefined)); return; }
    if (argv.includes('scroll') && argv.includes('page')) {
      const negativeAxis = error.code === 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE' && argv.some((arg, i) => ['--x', '--y'].includes(arg) && /^-(?:\d|\.)/.test(argv[i + 1] || ''));
      output.failure(new ControlError('usage_error', negativeAxis ? '음수는 --x=-500 또는 --y=-500처럼 등호로 붙여 주세요.'
        : error.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION' ? '알 수 없는 스크롤 옵션이에요. help page scroll에서 옵션을 확인해 주세요.'
        : '스크롤 옵션에 필요한 값이 없거나 형식이 맞지 않아요. help page scroll을 확인해 주세요.')); return;
    }
    const input = argv.some(arg => /^(--text|--value)(=|$)/.test(arg));
    output.failure(new ControlError('usage_error', input ? '입력 옵션을 읽지 못했어요. -로 시작하는 값은 --text=-5 또는 --value=-5처럼 등호로 붙여 주세요. 공백이 있으면 --text=\'공백 포함 값\'처럼 인자 하나로 전달해 주세요.' : `옵션을 읽지 못했어요: ${String(error.message).slice(0, 200)}`)); return;
  }
  const { values, positionals } = parsed;
  const controller = new AbortController();
  let timer = null;
  const interrupt = () => controller.abort(new ControlError('interrupted'));
  process.once('SIGINT', interrupt);
  if (streaming) process.once('SIGTERM', interrupt);
  try {
    let words = positionals;
    if (values.version && !words.length) words = ['version'];
    if (values.help || !words.length) words = ['help', ...words.filter(word => word !== 'help')];
    const found = findCommand(words);
    if (!found) throw new ControlError('unknown_command', boundedInput ? undefined : `알 수 없는 명령이에요: ${words.join(' ').slice(0, 80)}. \`beside help\`로 목록을 볼 수 있어요.`);
    const { command: item, rest } = found;
    if (item.status !== 'available') throw new ControlError('not_implemented', `\`beside ${item.cli.join(' ')}\`는 아직 구현되지 않았어요 (영역 ${item.domain}, 예정 ${item.stage}).`, { command: item.name, domain: item.domain });
    if (item.args.length && (rest.length < item.args.length || rest.length > item.args.length + item.optionalArgs.length)) {
      throw new ControlError('usage_error', `\`beside ${item.cli.join(' ')}\`에는 ${item.args.map(arg => `<${arg}>`).join(' ')}를 써 주세요.`);
    }
    if (!item.args.length && rest.length > item.optionalArgs.length && !['help', 'schema'].includes(item.name)) {
      throw new ControlError('usage_error', item.optionalArgs.length ? `\`beside ${item.cli.join(' ')}\`에는 ${item.optionalArgs.map(arg => `<${arg}>`).join(' ')} 하나까지만 쓸 수 있어요.`
        : `\`beside ${item.cli.join(' ')}\`는 추가 인자를 받지 않아요.`);
    }
    if (values.json && values.stream) throw new ControlError('usage_error', '--json과 --stream은 함께 쓸 수 없어요. 출력 형식을 하나만 골라 주세요.', { options: ['json', 'stream'] });
    if (item.stream) {
      if (!values.stream) throw new ControlError('usage_error', `\`beside ${item.cli.join(' ')}\`는 --stream으로 실행해 주세요(한 줄에 JSON 객체 하나).`, { option: 'stream' });
      if (values['request-id'] !== undefined) throw new ControlError('usage_error', '구독에는 --request-id를 쓰지 않아요. 이어 받으려면 --cursor를 써 주세요.', { option: 'request-id' });
    } else if (values.stream) throw new ControlError('usage_error', '--stream은 `beside events subscribe`에서만 쓸 수 있어요.', { option: 'stream' });
    for (const [option, owners] of OWNED_OPTIONS) {
      if (values[option] !== undefined && !owners.includes(item)) {
        throw new ControlError('usage_error', `--${option}은 ${owners.map(owner => `\`beside ${owner.cli.join(' ')}\``).join(', ')}에서만 쓸 수 있어요.`, { option });
      }
    }
    // Nothing to answer again: app start looks at what runs, operations wait only reads.
    if (values['request-id'] !== undefined && ['app.start', 'operations.wait'].includes(item.name)) {
      throw new ControlError('usage_error', `\`beside ${item.cli.join(' ')}\`에는 --request-id를 쓰지 않아요.`, { option: 'request-id' });
    }
    if (values['request-id'] !== undefined && !REQUEST_ID.test(values['request-id'])) throw new ControlError('usage_error', '--request-id는 영문·숫자·._:- 로 된 64자 이하여야 해요.');
    const timeout = values.timeout === undefined ? item.timeout ?? DEFAULT_TIMEOUT : parseDuration(values.timeout);
    if (item.name === 'page.wait' && timeout > PAGE_WAIT.max) throw new ControlError('usage_error', 'page wait의 --timeout 상한은 15000ms예요.');
    if (item.name.startsWith('downloads.') && timeout > 15000) throw new ControlError('usage_error', 'downloads의 관찰 --timeout 상한은 15000ms예요.');
    const started = Date.now();
    timer = setTimeout(() => controller.abort(item.name === 'page.wait'
      ? new ControlError('wait_timeout', '연결·응답을 포함한 기한 안에 지정한 현재 문서 상태를 확인하지 못했어요.', { reason: 'condition_unconfirmed' })
      : new ControlError('wait_timeout')), timeout);
    const context = { values, output, timeout, signal: controller.signal, requestId: values['request-id'] ?? randomUUID(),
      remaining: () => Math.max(1, timeout - (Date.now() - started)),
      // A stream without an explicit --timeout: the default bounds only its start.
      started: () => { if (values.timeout === undefined) clearTimeout(timer); },
      get directory() { return controlDirectory(); } };
    if (item.stream || OWN_WAIT.has(item.name)) { await run(item.name, rest, context); return; }
    const work = run(item.name, rest, context);
    work.catch(() => {}); // An abort settles first; the request's own rejection follows.
    await Promise.race([work, new Promise((_, reject) => {
      if (controller.signal.aborted) reject(controller.signal.reason);
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
    })]);
  } catch (error) {
    output.failure(error instanceof ControlError ? error : new ControlError('internal_error'));
  } finally {
    clearTimeout(timer);
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
  }
}

if (import.meta.main) await main();
