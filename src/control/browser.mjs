import { DIALOG_RESULT, TRANSLATE_RESULT, DEFAULT_BROWSER_RESULT, BATCH_UI, BATCH_READER, BATCH_SITE_LIST, BATCH_SITE_CLEAR } from './registry.mjs';
// The broker's view of the browser parent: a fixed set of control operations
// over the existing private pipe (BrowserBridge). The parent answers only
// `control-*` operations it implements (browser/BesideControl.sys.mjs): reads
// (also a window's closed tabs), the window/tab commands (open, focus, resize,
// fullscreen, select, navigate, back, forward, reload, move, duplicate, pin,
// mute, reopen), the quit request of an app.quit operation and the
// close requests of window.close/tab.close operations. After control-watch it
// also sends control-event lines (window metadata), and during a quit or close
// its progress. Tab groups: a window's groups read, and one created, changed
// or ungrouped (a group's close is a group.close operation). Page reads: the
// text, or a snapshot, of the document one named tab shows (BesidePages
// controlRead), checked here again in shape, bounds and consistency.
import { randomUUID } from 'node:crypto';
import { CLOSED_TAB_ID, ControlError, DOCUMENT_ID, GROUP_ID, OPERATION_ID, TAB_ID, WINDOW_ID } from './protocol.mjs';
import { NETWORK_RESULT, MANAGEMENT_ROWS, SEARCH_ENGINES_RESULT, PASSWORD_UI_ROWS, PASSWORD_ROW, BROWSING_ROWS, BOOKMARK_ROWS, HISTORY_ROWS, PERMISSIONS_ROW, DOWNLOAD_ROWS, EVENT_DATA, GROUP_FIELDS, GROUP_LIMITS, PAGE_LIMITS, PAGE_WAIT, RESIZE_RANGE, validate } from './registry.mjs';

// Shared across adapter instances for one bridge. A caller abort does not
// release an unresolved BrowserBridge slot; only its raw promise settling does.
const pendingWaits = new WeakMap();

const WINDOW = BROWSING_ROWS.window, TAB = BROWSING_ROWS.tab, CLOSED = BROWSING_ROWS.closedTab, GROUP = BROWSING_ROWS.group;
const PAGE_TEXT = BROWSING_ROWS.pageText, PAGE_SNAPSHOT = BROWSING_ROWS.pageSnapshot;
// What the parent may answer instead of a result, and what the CLI is told.
// Anything else is refused: a newer or broken parent never chooses the code.
const PARENT_ERRORS = {
  default_browser_failed: value => new ControlError(value.reason === 'unknown' ? 'outcome_unknown' : value.reason === 'not_found' ? 'stale_reference' : 'refused', '기본 브라우저 요청을 확인하지 못했어요. 설정 요청 후 결과가 불명확하면 같은 instance/requestId로 확인해 주세요.', { reason: ['unknown', 'not_found', 'locked', 'deadline', 'unsupported', 'read_failed'].includes(value.reason) ? value.reason : 'unobservable' }),
  management_failed: value => new ControlError(value.reason === 'unknown' ? 'outcome_unknown' : value.reason === 'invalid' ? 'invalid_params' : value.reason === 'not_found' ? 'stale_reference' : 'refused', value.reason === 'already_enabled' ? '이미 사용하도록 설정된 확장이에요. extensions list로 현재 상태를 확인해 주세요.' : '확장/컨테이너 요청을 완료하지 못했어요. 결과가 불명확하면 같은 instance/requestId로 확인해 주세요.', { reason: ['unknown', 'invalid', 'not_found', 'deadline', 'locked', 'already_enabled', 'unsupported', 'in_use', 'read_failed'].includes(value.reason) ? value.reason : 'unobservable' }),

  translate_unsupported: () => new ControlError('unsupported', '이 탭 또는 브라우저에서 Firefox 번역을 사용할 수 없어요.'),
  batch_refused: () => new ControlError('refused', '요청한 창·탭·사이트 상태에서 실행할 수 없어요. 현재 목록과 명령 도움말을 확인해 주세요.'),
  batch_unavailable: () => new ControlError('browser_unavailable', '해당 창·탭 또는 브라우저를 사용할 수 없어요. 현재 목록에서 대상을 확인해 주세요.'),
  batch_unsupported: () => new ControlError('unsupported', '이 문서는 읽기 모드를 지원하지 않아요. 읽을 수 있는 웹 문서에서 사용해 주세요.'),
  batch_limit: () => new ControlError('refused', '사이트 데이터 목록이 512개 또는 64KiB 한도를 넘었어요. Firefox 설정에서 사이트 데이터를 확인해 주세요.'),
  batch_site_missing: () => new ControlError('stale_reference', '현재 사이트 목록에 없는 항목이에요. site-data list에서 정확한 site를 다시 확인해 주세요.'),
  setting_locked: () => new ControlError('setting_locked'),
  invalid_params: value => new ControlError('invalid_params', undefined, value.reason === 'duplicate_name' ? { reason: 'duplicate_name' } : undefined),
  refused: () => new ControlError('refused'),
  downloads_unknown: () => new ControlError('outcome_unknown', '다운로드 제어 결과를 확인하지 못했어요. 같은 instance/requestId로 확인하고 downloads show로 현재 상태를 조회해 주세요.'),
  downloads_refused: value => new ControlError(value.reason === 'not_found' ? 'stale_reference' : value.reason === 'busy' ? 'busy' : value.reason === 'invalid_request' ? 'invalid_params' : 'refused',
    '다운로드 제어를 시작하지 않았어요. downloads list/show에서 정확 ID와 현재 상태를 확인해 주세요.',
    { reason: ['not_found', 'busy', 'invalid_request', 'invalid_state', 'timeout', 'unavailable', 'interrupted'].includes(value.reason) ? value.reason : 'unavailable' }),
  outcome_unknown: () => new ControlError('outcome_unknown'),
  busy: () => new ControlError('busy'),
  deadline: () => new ControlError('wait_timeout'),
  search_unavailable: () => new ControlError('browser_unavailable'),
  search_limit: () => new ControlError('refused', undefined, { reason: 'search_limit' }),
  engine_not_found: () => new ControlError('stale_reference', undefined, { reason: 'engine_not_found' }),
  permission_failed: value => new ControlError(value.reason === 'native_failed' ? 'outcome_unknown' : value.reason === 'invalid' ? 'invalid_params' : value.reason === 'document_changed' ? 'stale_reference' : 'refused',
    value.reason === 'locked' ? '정책 또는 기본 권한 설정이 잠겨 있어 바꾸지 않았어요.' : '사이트 권한 결과를 확인하지 못했어요. 명시 탭을 다시 조회하고, 쓰기 결과가 불명확하면 같은 instance/requestId로 확인해 주세요.',
    { reason: ['native_failed', 'read_failed', 'invalid', 'document_changed', 'locked', 'deadline'].includes(value.reason) ? value.reason : 'unobservable' }),
  passwords_failed: value => new ControlError(value.reason === 'native_failed' ? 'outcome_unknown' : value.reason === 'invalid' ? 'invalid_params' : value.reason === 'window_not_found' ? 'stale_reference' : 'refused', value.reason === 'locked' ? '정책으로 이 비밀번호 작업을 할 수 없어요.' : value.reason === 'auth_cancelled' ? '확인·재인증·파일 선택이 취소되었거나 완료되지 않았어요.' : '비밀번호 보호 요청을 완료하지 못했어요.', { reason: ['invalid', 'deadline', 'native_failed', 'read_failed', 'window_not_found', 'auth_cancelled', 'locked'].includes(value.reason) ? value.reason : 'unobservable' }),
  history_failed: value => new ControlError(value.reason === 'native_failed' ? 'outcome_unknown' : value.reason === 'invalid' ? 'invalid_params' : value.reason === 'not_found' ? 'stale_reference' : 'refused', '방문 기록 요청을 완료하지 못했어요. 검색 GUID를 확인하고 결과가 불명확하면 같은 requestId로 확인해 주세요.', { reason: ['native_failed', 'read_failed', 'invalid', 'not_found', 'deadline'].includes(value.reason) ? value.reason : 'unobservable' }),
  bookmark_failed: value => new ControlError(value.reason === 'native_failed' ? 'outcome_unknown' : value.reason === 'invalid' ? 'invalid_params' : value.reason === 'not_found' ? 'stale_reference' : 'refused', '북마크 요청을 완료하지 못했어요. 목록과 GUID를 확인하고, 결과가 불명확하면 다시 쓰기 전에 확인해 주세요.', { reason: ['native_failed', 'invalid', 'not_found', 'not_bookmark', 'deadline', 'read_failed'].includes(value.reason) ? value.reason : 'unobservable' }),
  pdf_failed: value => {
    const reason = ['invalid', 'document_changed', 'deadline', 'size_limit', 'encoding', 'exists', 'write_failed', 'print_failed', 'busy'].includes(value.reason) ? value.reason : 'unobservable';
    const partial = value.fileMayExist === true;
    return new ControlError(partial ? 'outcome_unknown' : reason === 'document_changed' ? 'stale_reference' : reason === 'invalid' ? 'invalid_params' : reason === 'busy' ? 'busy' : 'refused',
      partial ? 'PDF 저장 결과를 확인하지 못했어요. 새 파일이 일부 또는 전부 남았을 수 있어요. 출력 파일을 확인하기 전에는 다시 저장하지 마세요.'
        : reason === 'busy' ? '앞 PDF 인쇄가 아직 끝나지 않았어요. 앞 요청의 동일 instance/requestId로 결과를 확인해 주세요.' : reason === 'exists' ? '출력 파일 또는 최종 symlink가 이미 있어요. 덮어쓰지 않았어요.' : '지정 탭의 PDF를 저장하지 않았어요. 대상·출력 경로·크기와 기한을 확인해 주세요.',
      { reason, fileMayExist: partial });
  },
  screenshot_failed: value => {
    const reason = ['invalid', 'document_changed', 'deadline', 'size_limit', 'encoding', 'exists', 'write_failed', 'capture_failed'].includes(value.reason) ? value.reason : 'unobservable';
    const partial = value.fileMayExist === true;
    return new ControlError(partial ? 'outcome_unknown' : reason === 'document_changed' ? 'stale_reference' : reason === 'invalid' ? 'invalid_params' : 'refused',
      partial ? 'PNG 저장 결과를 확인하지 못했어요. 새 파일이 일부 또는 전부 남았을 수 있어요. 출력 파일을 확인하기 전에는 다시 저장하지 마세요.'
        : reason === 'exists' ? '출력 파일 또는 최종 symlink가 이미 있어요. 덮어쓰지 않았어요.' : '지정 탭의 PNG를 저장하지 않았어요. 대상·출력 경로·크기와 기한을 확인해 주세요.',
      { reason, fileMayExist: partial });
  },
  window_not_found: value => new ControlError('stale_reference', '그 창은 이 instance에 없어요. 닫혔거나 다른 instance·이전 실행의 ID예요. `beside windows list`로 다시 확인해 주세요.',
    { window: WINDOW_ID.test(value.window) ? value.window : null }),
  tab_not_found: value => new ControlError('stale_reference', '그 탭은 이 instance에 없어요. 닫혔거나 다른 instance·이전 실행의 ID예요. `beside tabs list`로 다시 확인해 주세요.',
    { tab: TAB_ID.test(value.tab) ? value.tab : null }),
  no_window: () => new ControlError('refused', '열린 브라우저 창이 없어요. `beside windows open`으로 먼저 창을 열어 주세요.', { reason: 'no_window' }),
  ambiguous_window: value => new ControlError('target_ambiguous', '브라우저 창이 여러 개예요. --window로 창을 지정해 주세요(`beside windows list`).',
    { windows: Array.isArray(value.windows) ? value.windows.filter(id => WINDOW_ID.test(id)).slice(0, 64) : [] }),
  url_invalid: value => new ControlError('invalid_params', {
    credentials: 'URL에 사용자 이름·비밀번호(user:pass@)를 넣을 수 없어요.',
    not_absolute: 'URL은 https://example.com/ 처럼 scheme까지 쓴 절대 주소여야 해요. 검색어나 주소 보정은 하지 않아요.' }[value.reason] ?? 'URL 형식이 올바르지 않아요.',
    { field: 'url', reason: ['credentials', 'not_absolute', 'format'].includes(value.reason) ? value.reason : 'format' }),
  url_scheme: value => new ControlError('unsupported', 'http:, https: URL과 about:blank만 열 수 있어요. 다른 주소로 바꿔 열지 않아요.',
    { field: 'url', reason: 'scheme', scheme: typeof value.scheme === 'string' && /^[a-z][a-z0-9+.-]{0,39}$/.test(value.scheme) ? value.scheme : null }),
  private_disabled: () => new ControlError('unsupported', '이 profile에서는 비공개 창을 쓸 수 없어요.', { reason: 'private_browsing_disabled' }),
  not_ready: () => new ControlError('outcome_unknown', '창을 열라고 했지만 준비되는 것을 보지 못했어요. `beside windows list`로 확인해 주세요(다시 열지 않아요).', { reason: 'window_not_ready' }),
  not_focused: () => new ControlError('refused', '창을 앞으로 가져오라고 했지만 포커스된 것을 보지 못했어요. macOS가 앱 활성화를 허용하지 않았을 수 있어요.', { reason: 'not_focused' }),
  not_selected: () => new ControlError('refused', '탭을 선택하라고 했지만 선택되지 않았어요.', { reason: 'not_selected' }),
  hidden: () => new ControlError('refused', '숨겨진 탭(접힌 그룹 등)은 선택할 수 없어요.', { reason: 'hidden' }),
  index_range: value => new ControlError('invalid_params', `--index는 0부터 ${Number.isSafeInteger(value.max) ? value.max : '창의 탭 수'}까지 쓸 수 있어요(옮긴 뒤 tabs list의 위치).`,
    { field: 'index', max: Number.isSafeInteger(value.max) && value.max >= 0 ? value.max : null }),
  not_movable: value => stateRefusal(value.reason, '옮기지'),
  not_changeable: value => stateRefusal(value.reason, '바꾸지'),
  not_duplicable: value => stateRefusal(value.reason, '복제하지'),
  not_moved: () => new ControlError('refused', 'Firefox가 탭을 그 창으로 옮기지 않았어요. 탭은 원래 자리에 있어요.', { reason: 'not_moved' }),
  // It moved, but not where asked: the tab's row as it is now.
  moved_elsewhere: value => new ControlError('refused', '탭이 옮겨졌지만 요청한 위치가 아니에요. `beside tabs list`로 지금 위치를 확인해 주세요.',
    { reason: 'position', tab: value.tab && !validate(TAB, value.tab) ? JSON.parse(JSON.stringify(value.tab)) : null }),
  id_lost: () => new ControlError('outcome_unknown', '탭을 옮기라고 했지만 옮긴 뒤의 탭을 찾지 못했어요. `beside tabs list`로 확인해 주세요(다시 보내지 마세요).', { reason: 'id_lost' }),
  copy_closed: () => new ControlError('refused', '복사본을 열었지만 답하기 전에 닫혔어요.', { reason: 'copy_closed' }),
  // tabs closed/reopen: an entry of that window's closed tabs that is not there (any more).
  closed_tab_not_found: value => new ControlError('stale_reference', '그 닫은 탭은 이 창의 닫은 탭 목록에 없어요. 이미 다시 열었거나 목록에서 빠졌거나, 다른 창·instance·이전 실행의 ID예요. 다른 탭을 대신 열지 않았어요. `beside tabs closed --window <창 ID>`로 다시 확인해 주세요.',
    { closedTab: CLOSED_TAB_ID.test(value.closedTab) ? value.closedTab : null, window: WINDOW_ID.test(value.window) ? value.window : null }),
  no_closed_tabs: () => new ControlError('refused', '이 창에는 다시 열 닫은 탭이 없어요. 아무것도 열지 않았어요.', { reason: 'no_closed_tabs' }),
  untracked: () => new ControlError('refused', 'Firefox 세션 기록이 이 창을 추적하지 않아요(시작 중이거나 닫히는 중). 아무것도 하지 않았어요.', { reason: 'untracked' }),
  not_reopenable: value => value.reason === 'ai_task'
    ? new ControlError('refused', '이 닫은 탭은 실행 중인 AI 작업의 탭 그룹으로 돌아가요. 대화의 범위가 바뀌므로 다시 열지 않았어요.', { reason: 'ai_task' })
    : new ControlError('refused', '닫는 중인 창에는 닫은 탭을 다시 열지 않아요.', { reason: 'closing' }),
  // Firefox was asked and its list changed, but what it opened could not be seen.
  reopen_unknown: () => new ControlError('outcome_unknown', '닫은 탭을 다시 열라고 했지만 결과를 확인하지 못했어요. `beside tabs list`와 `beside tabs closed`로 확인해 주세요(다시 보내지 마세요).', { reason: 'reopen_unknown' }),
  reopened_closed: () => new ControlError('refused', '닫은 탭을 다시 열었지만 답하기 전에 그 탭이 다시 닫혔어요. 다시 보내지 않았어요. `beside tabs closed`로 확인해 주세요.', { reason: 'closed_again' }),
  // tabs back/forward at the start or end of the tab's history: nothing was done.
  no_history: value => value.direction === 'forward'
    ? new ControlError('refused', '이 탭에는 앞으로 갈 기록이 없어요. 아무것도 하지 않았어요.', { reason: 'at_end' })
    : new ControlError('refused', '이 탭에는 뒤로 갈 기록이 없어요(Firefox는 사용자가 거치지 않은 기록을 건너뛰어요). 아무것도 하지 않았어요.', { reason: 'at_start' }),
  not_loaded: () => new ControlError('refused', '아직 로드하지 않은 탭이라 기록을 읽을 수 없어요. 탭을 대신 로드하지 않아요. `beside tabs reload`나 앱에서 선택해 먼저 로드해 주세요.', { reason: 'not_loaded' }),
  // windows resize/fullscreen.
  resize_invalid: () => new ControlError('invalid_params', '창의 새 위치·크기(--x --y --width --height) 또는 --state 중 하나만, 허용 범위 안에서 써 주세요.', { field: 'window' }),
  not_resizable: value => windowRefusal(value.reason),
  window_closed: () => new ControlError('refused', '요청한 뒤 답하기 전에 창이 닫혔어요. 다시 보내지 않았어요.', { reason: 'window_closed' }),
  // Asked, and the window not seen there in time: it may still get there.
  state_unreached: value => new ControlError('outcome_unknown', '창 상태를 바꾸라고 했지만 끝난 것을 보지 못했어요(전환이 아직 진행 중일 수 있어요). `beside windows list`로 확인해 주세요(다시 보내지 마세요).',
    { reason: 'not_reached', window: windowSeen(value.window) }),
  // A new frame asked, and the window still moving when the wait ended: no bounds to answer with.
  frame_unsettled: value => new ControlError('outcome_unknown', '창 위치·크기를 바꾸라고 했지만 창이 멈추는 것을 보지 못했어요(아직 움직이는 중일 수 있어요). `beside windows list`로 확인해 주세요(다시 보내지 마세요).',
    { reason: 'not_settled', window: windowSeen(value.window) }),
  not_changed: value => value.window !== undefined
    ? new ControlError('refused', 'Firefox가 창의 전체 화면을 바꾸지 않았어요. 창은 그대로예요.', { reason: 'not_changed', window: windowSeen(value.window) })
    : new ControlError('refused', '바꾸라고 했지만 탭의 상태가 바뀌지 않았어요.', { reason: 'not_changed' }),
  // Tab groups.
  group_not_found: value => new ControlError('stale_reference', '그 탭 그룹은 이 instance에 열려 있지 않아요. 해제·닫힘·다른 창으로 옮겨짐(새 그룹 ID가 생겨요)·다른 instance·이전 실행의 ID예요. 다른 그룹을 대신 바꾸지 않았어요. `beside groups list --window <창 ID>`로 다시 확인해 주세요.',
    { group: GROUP_ID.test(value.group) ? value.group : null }),
  group_invalid: value => new ControlError('invalid_params', {
    label: '--label에는 줄바꿈 같은 제어 문자 없이 200자 이하의 이름을 써 주세요.',
    color: '--color에는 Firefox의 그룹 색 이름(blue, purple, cyan, orange, yellow, pink, green, gray, red) 중 하나를 써 주세요.',
    nothing: '바꿀 값(--label --color --collapsed --add --remove)을 하나 이상 써 주세요.',
    collapsed: '--collapsed에는 true나 false를 써 주세요.',
    duplicate: '같은 탭 ID를 두 번 쓸 수 없어요.',
    conflict: '같은 탭을 --add와 --remove에 함께 쓸 수 없어요.',
    emptied: '그룹의 탭을 모두 빼면 Firefox가 그룹을 없애요. 이름·색·접힘을 함께 바꿀 수 없어요.' }[value.reason ?? value.field] ?? '탭 ID 목록이 비었거나 너무 길어요(1~256개).',
    { field: ['tabs', 'add', 'remove', 'label', 'color', 'collapsed', 'group'].includes(value.field) ? value.field : null,
      ...(['duplicate', 'conflict', 'emptied', 'nothing'].includes(value.reason) ? { reason: value.reason } : {}) }),
  not_groupable: value => groupRefusal(value.reason, TAB_ID.test(value.tab) ? { tab: value.tab } : {}),
  not_group_changeable: value => groupRefusal(value.reason),
  groups_unavailable: () => new ControlError('unsupported', '이 브라우저 창에서 Firefox의 탭 그룹 기능을 쓸 수 없어요. 아무것도 바꾸지 않았어요.', { reason: 'groups_unavailable' }),
  // Firefox was asked and the group is not as asked afterwards (or Firefox threw midway).
  group_unconfirmed: () => new ControlError('outcome_unknown', '탭 그룹을 바꾸라고 했지만 결과를 확인하지 못했어요. `beside groups list`와 `beside tabs list`로 확인해 주세요(다시 보내지 마세요).', { reason: 'not_confirmed' }),
  group_partial: value => new ControlError('outcome_unknown', '탭 그룹을 바꾸는 도중에 멈췄어요. 앞에서 바꾼 것은 그대로 두었고 되돌리거나 다시 하지 않았어요. `beside groups list`로 확인해 주세요(다시 보내지 마세요).',
    { reason: 'partial', applied: Array.isArray(value.applied) ? value.applied.filter(item => GROUP_FIELDS.includes(item)) : [], at: GROUP_FIELDS.includes(value.at) ? value.at : null }),
  // Page reads.
  page_not_loaded: () => new ControlError('refused', '아직 로드하지 않은 탭이라 페이지를 읽지 않았어요. 읽으려고 탭을 로드하지 않아요. `beside tabs reload <탭 ID>`나 앱에서 선택해 먼저 로드해 주세요.', { reason: 'not_loaded' }),
  page_unsupported: value => pageRefusal(value.page),
  page_unavailable: () => new ControlError('browser_unavailable', '탭에 지금 읽을 문서가 없어요(문서를 바꾸는 중이거나 탭의 프로세스가 답하지 않아요). 아무것도 바꾸지 않았어요. 잠시 뒤 다시 읽어 주세요.', { reason: 'no_document' }),
  page_timeout: () => new ControlError('browser_unavailable', `페이지가 ${PAGE_LIMITS.timeout / 1000}초 안에 답하지 않았어요(바쁘거나 멈춘 페이지). 아무것도 바꾸지 않았어요.`, { reason: 'page_unresponsive' }),
  document_changed: () => new ControlError('stale_reference', '읽는 동안 탭이 닫혔거나 다른 문서·주소로 바뀌었어요(탐색·새로고침·뒤로/앞으로·주소 변경). 두 문서를 섞은 결과를 내지 않았어요. `beside tabs list`로 확인하고 다시 읽어 주세요.', { reason: 'document_changed' }),
  ...Object.fromEntries(['snapshot_unknown', 'ref_unknown', 'frame_changed', 'element_gone'].map(reason => [reason,
    () => new ControlError('stale_reference', '지정한 snapshot/ref가 이 탭의 현재 요소를 가리키지 않아요. 다른 요소를 대신 조작하지 않았어요.', { reason })])),
  action_invalid: () => new ControlError('invalid_params', 'tab, snapshot, ref 및 이 동작의 bounded 입력을 명시해 주세요.'),
  find_invalid: () => new ControlError('invalid_params', '명시한 tab과 page find 옵션을 확인해 주세요.'),
  scroll_invalid: () => new ControlError('invalid_params', '명시한 tab, 최소 한 축의 CSS px와 viewport/document 또는 snapshot·ref 조합을 확인해 주세요.'),
  wait_invalid: () => new ControlError('invalid_params'),
  wait_tab_closed: () => new ControlError('stale_reference', '지정한 탭이 닫혔거나 이 instance에 없어요.', { reason: 'tab_closed' }),
  wait_timeout: () => new ControlError('wait_timeout', '기한 안에 지정한 페이지 상태를 확인하지 못했어요.', { reason: 'condition_unconfirmed' }),
  wait_unavailable: () => new ControlError('browser_unavailable', '지정한 문서의 상태를 읽을 수 없어요.', { reason: 'page_unresponsive' }),
  wait_protected: () => new ControlError('refused', '지정한 요소가 보호 필드로 바뀌었어요.', { reason: 'protected_element' }),
  wait_busy: () => new ControlError('busy'),
  cancelled: () => new ControlError('cancelled'),
  scroll_refused: value => new ControlError(['document_unknown', 'document_changed', 'frame_changed', 'element_gone', 'tab_moved'].includes(value.reason) ? 'stale_reference' : 'refused',
    '지정한 스크롤 대상을 현재 확인할 수 없거나 스크롤할 수 없는 요소예요. 다른 대상이나 조상을 대신 움직이지 않았어요.', { reason: scrollReason(value.reason) }),
  scroll_unknown: value => new ControlError('outcome_unknown', '스크롤 요청 후 문서·대상·응답을 확정하지 못했어요. 이미 움직였을 수 있고 되돌리지 않았어요. 자동 재시도하지 마세요.', { reason: scrollReason(value.reason) }),
  find_refused: value => new ControlError('refused', {
    find_state: '이 탭에 남은 찾기 상태와 요청이 달라요. 같은 검색어와 대소문자·단어·발음 기호 옵션으로 --mode next 또는 previous를 쓰거나, --mode start로 새로 찾아 주세요.',
    frame_kind: '이 페이지에 HTTP(S) 웹 문서가 아닌 frame이 있어 찾기를 시작할 수 없어요. 비웹 frame을 포함한 페이지는 CLI 찾기 대상이 아니에요.',
  }[findReason(value.reason)] ?? '이 탭에서 요청한 찾기를 시작할 수 없어요.', { reason: findReason(value.reason) }),
  find_unknown: value => new ControlError('outcome_unknown', '찾기 도중 문서·요청 소유권이 바뀌었거나 응답을 확인하지 못했어요. 선택·스크롤·강조 효과가 있을 수 있어요. 자동 재시도하지 마세요.', { reason: findReason(value.reason) }),
  action_refused: value => new ControlError('refused', '이 요소는 요청한 동작을 지원하지 않거나 현재 조작할 수 없어요.', { reason: actionReason(value.reason) }),
  action_interrupted: value => new ControlError('outcome_unknown', '스크롤·포커스 준비 중 대상이 바뀌었거나 준비를 끝내지 못했어요. 페이지의 이벤트 처리 효과가 있을 수 있어요. 상태를 확인하고 자동 재시도하지 마세요.', { reason: actionReason(value.reason) }),
  action_unknown: value => new ControlError('outcome_unknown', '요소 조작의 결과를 확정하지 못했어요. 페이지 효과가 발생했을 수 있어요. tabs list와 새 snapshot으로 확인하고 자동 재시도하지 마세요.',
    { reason: actionReason(value.reason), ...(typeof value.dispatched === 'boolean' ? { dispatched: value.dispatched } : {}) }),
  stopping: () => new ControlError('app_stopping'),
  failed: () => new ControlError('refused', '브라우저가 요청을 처리하지 못했어요.', { reason: 'failed' }),
};
const ACTION_REASONS = new Set(['password', 'file', 'hidden', 'disabled', 'readonly', 'editable', 'field_type', 'select_type', 'multiple',
  'option_ambiguous', 'option_missing', 'option_disabled', 'link_scheme', 'dialog_or_closing', 'deadline', 'document_changed', 'frame_changed',
  'element_gone', 'snapshot_unknown', 'ref_unknown', 'tab_not_found', 'stopping', 'page_timeout', 'action_refused', 'preparation_expired', 'preparation_failed',
  'not_pointable', 'point_changed', 'unsupported_geometry', 'click_unobserved', 'dispatch_failed', 'reply_invalid', 'actor_lost', 'tab_closed', 'busy']);
const actionReason = reason => ACTION_REASONS.has(reason) ? reason : 'unobservable';
const scrollReason = reason => ['deadline', 'document_unknown', 'document_changed', 'frame_changed', 'element_gone', 'tab_moved', 'tab_not_found',
  'stopping', 'page_not_loaded', 'hidden', 'closed_shadow', 'not_scrollable', 'page_kind', 'frame_limit', 'dialog_or_closing', 'busy', 'preparation_expired',
  'coordinate_range', 'reply_invalid', 'actor_lost'].includes(reason) ? reason : 'unobservable';
const findReason = reason => ['busy', 'finder_unavailable', 'frame_limit', 'frame_kind', 'page_kind', 'find_state', 'count_limit', 'dialog_or_closing',
  'deadline', 'superseded', 'tab_closed', 'tab_moved', 'unavailable', 'document_changed', 'reply_invalid', 'actor_lost'].includes(reason) ? reason : 'unobservable';
// Why a page read did not read the tab's document: what it is (details.page).
// Firefox's own pages are not web content and are not read; the others are
// documents this version does not read yet.
const PAGE_REFUSALS = {
  internal: ['unsupported', 'Firefox 내부 페이지(about:, chrome:, resource:, moz-extension:, view-source: 등)는 웹 페이지가 아니라 읽지 않아요.'],
  error: ['unsupported', '탭에 Firefox 오류 페이지(연결 실패·차단 등)가 표시돼 있어요. 사이트의 문서가 아니라 읽지 않았어요. `beside tabs list`의 navigation.errorPage를 확인해 주세요.'],
  blank: ['not_implemented', 'about:blank 문서 읽기는 아직 구현되지 않았어요.'],
  file: ['not_implemented', 'file: 문서 읽기는 아직 구현되지 않았어요.'],
  pdf: ['not_implemented', 'Firefox PDF 보기로 연 문서 읽기는 아직 구현되지 않았어요.'],
  other: ['not_implemented', '이 문서(data:, blob: 같은 HTTP(S)가 아닌 문서나 본문이 없는 문서) 읽기는 아직 구현되지 않았어요.'],
};
function pageRefusal(page) {
  const known = Object.hasOwn(PAGE_REFUSALS, page) ? page : 'other';
  const [code, message] = PAGE_REFUSALS[known];
  return new ControlError(code, message, { reason: 'page_kind', page: known });
}
// A page read as the parent answered it: its declared shape, the tab asked
// for, at most PAGE_LIMITS.bytes, and holding together (frames numbered in
// order with a parent read before them, each element in a frame answered,
// refs once, cut exactly when truncated). Anything else: browser_unavailable.
function pageAnswer(value, tab, snapshot) {
  const shape = snapshot ? PAGE_SNAPSHOT : PAGE_TEXT;
  if (validate(shape, value) || value.tab !== tab || Buffer.byteLength(JSON.stringify(value)) > PAGE_LIMITS.bytes) return null;
  if (value.frames.some((frame, n) => frame.frame !== n + 1 || frame.parent > n) || value.truncated !== value.cut.length > 0 || new Set(value.cut).size !== value.cut.length) return null;
  if (snapshot && (value.elements.some(element => element.frame > value.frames.length) || new Set(value.elements.map(element => element.ref)).size !== value.elements.length)) return null;
  return JSON.parse(JSON.stringify(value));
}
// Why groups create/update/remove did nothing: a rule of Firefox's tab strip or of this control.
const GROUP_REASONS = {
  other_window: '다른 창의 탭은 그 창의 그룹에 넣지 않아요(Firefox는 탭을 이 창으로 옮겨 버려요). 먼저 `beside tabs move`로 옮겨 주세요.',
  hidden: '숨겨진 탭은 그룹에 넣지 않아요.',
  pinned: '고정 탭은 그룹에 넣지 않아요(Firefox는 고정을 풀어 버려요). 먼저 `beside tabs pin <탭 ID> --pinned false`로 풀어 주세요.',
  split_view: '분할 화면의 탭은 그룹에 넣거나 빼지 않아요(Firefox는 분할 화면 전체를 함께 옮겨요).',
  ai_task: 'AI 대화의 작업 그룹이나 작업 탭은 대화의 범위가 바뀌므로 바꾸지 않아요.',
  closing: '닫는 중인 탭이나 창, 그룹은 바꾸지 않아요.',
};
function groupRefusal(reason, extra = {}) {
  const known = Object.hasOwn(GROUP_REASONS, reason) ? reason : null;
  return known ? new ControlError('refused', GROUP_REASONS[known], { reason: known, ...extra }) : new ControlError('refused', '브라우저가 요청을 처리하지 못했어요.', { reason: 'failed' });
}
// Why tabs move/pin/duplicate did nothing: a rule of Firefox's tab strip or of this control.
const STATE_REASONS = {
  hidden: '숨겨진 탭(접힌 그룹 등)은',
  grouped: '탭 그룹·분할 화면 안이나 그 옆으로는(그룹에는 `beside groups update --add`로)',
  closing: '닫는 중인 탭이나 창의 탭은',
  ai_task: 'AI 대화의 작업 탭은 대화의 범위가 바뀌므로',
  private_mismatch: '비공개 창과 일반 창 사이로는(Firefox 규칙)',
  pinned_region: '고정 탭은 고정 구간 밖으로, 고정하지 않은 탭은 고정 구간 안으로',
  not_allowed: 'Firefox가 고정을 허용하지 않는 탭은',
};
// Why windows resize/fullscreen did nothing: the window's state or a rule of this control.
const WINDOW_REASONS = {
  minimized: '최소화된 창이라 위치·크기를 바꾸거나 전체 화면으로 만들지 않아요. 먼저 `--state normal`로 되돌려 주세요.',
  maximized: '최대화된 창이라 위치·크기를 바꾸지 않아요(Firefox는 먼저 보통 상태로 되돌려요). 먼저 `--state normal`로 되돌려 주세요.',
  fullscreen: '전체 화면인 창이라 위치·크기·상태를 바꾸지 않아요. 먼저 `beside windows fullscreen <창 ID> --fullscreen false`로 나와 주세요.',
  page_fullscreen: '창 안의 페이지가 전체 화면이에요. 페이지의 전체 화면은 페이지와 사용자가 정하므로 바꾸지 않아요.',
  changing: '이 창은 지금 크기·상태나 전체 화면이 바뀌는 중이에요(다른 요청이나 앱 화면에서 시작한 전환). 끝난 뒤 `beside windows list`로 확인하고 다시 보내 주세요.',
  closing: '닫는 중인 창은 바꾸지 않아요.',
  off_screen: '그 위치·크기로는 창이 어느 화면에도 보이지 않아요. 화면과 겹치는 값을 써 주세요.',
};
function windowRefusal(reason) {
  const known = Object.hasOwn(WINDOW_REASONS, reason) ? reason : null;
  return known ? new ControlError('refused', WINDOW_REASONS[known], { reason: known }) : new ControlError('refused', '브라우저가 요청을 처리하지 못했어요.', { reason: 'failed' });
}
// A window row in an error's details only when it is well-formed.
const windowSeen = value => value && !validate(WINDOW, value) ? JSON.parse(JSON.stringify(value)) : null;
function stateRefusal(reason, verb) {
  const known = Object.hasOwn(STATE_REASONS, reason) ? reason : 'not_allowed';
  return new ControlError('refused', `${STATE_REASONS[known]} ${verb} 않아요.`, { reason: known });
}
function parentResult(value) {
  if (value && typeof value === 'object' && typeof value.error === 'string') {
    throw Object.hasOwn(PARENT_ERRORS, value.error) ? PARENT_ERRORS[value.error](value) : new ControlError('refused');
  }
  return value;
}
const checked = (schema, value) => {
  if (validate(schema, value)) throw Object.assign(new ControlError('browser_unavailable'), { sent: true });
  return JSON.parse(JSON.stringify(value));
};
// tabs navigate/back/forward/reload: the tab row and the document it showed before.
const navigated = value => {
  const previous = value?.previousDocument;
  if (previous !== null && !(typeof previous === 'string' && DOCUMENT_ID.test(previous))) throw Object.assign(new ControlError('browser_unavailable'), { sent: true });
  return { tab: checked(TAB, value?.tab), previousDocument: previous };
};
const changedTab = value => {
  if (typeof value?.changed !== 'boolean') throw Object.assign(new ControlError('browser_unavailable'), { sent: true });
  return { tab: checked(TAB, value.tab), changed: value.changed };
};

// The parameters of a groups request that were given, and only those.
const groupParams = (params, keys) => Object.fromEntries(keys.filter(key => params[key] !== undefined).map(key => [key, Array.isArray(params[key]) ? [...params[key]] : params[key]]));
const sourcesOf = value => {
  if (!Array.isArray(value) || value.length > 256 || value.some(item => !item || Object.keys(item).length !== 2 || !GROUP_ID.test(item.id) || typeof item.removed !== 'boolean')) throw new Error('not as asked');
  return value.map(item => ({ id: item.id, removed: item.removed }));
};

function abortable(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new ControlError('cancelled'));
  return new Promise((resolve, reject) => {
    const abort = () => reject(new ControlError('cancelled'));
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

const RAW_EVENT = {
  'window.opened': value => ({ window: value.window }),
  'window.changed': value => ({ window: value.window, changes: value.changes }),
  'window.closed': value => ({ window: value.window }),
};
// What the parent reports of a quit it runs for an operation (BesideControl.runQuit).
export const QUIT_PROGRESS = Object.freeze(['asking', 'prompt', 'closing', 'quitting', 'declined', 'refused', 'failed']);
// And of a window/tab close (BesideControl.runClose).
// unguarded: Firefox's close checks were missing or answered neither yes nor no; nothing was closed.
// moved: the tab went to another window (adoptTab) while its close checks
// ran, so nothing was closed (also its window's last tab: Firefox closed that
// window, the tab lives on); aborted: the same while a beforeunload prompt
// was open over it (Firefox closed that prompt; nobody said stay), or, for a
// window, a tab of it moved so with its prompt open and the window stayed
// (a window the move closed is closed).
// changed: a group close whose group's tabs (or owner) changed before its turn
// or while its checks waited: nothing was closed.
// partial: a group close whose Firefox close ran and closed some of its tabs,
// not all (one moved to another window, or stayed); tabs names each, or is
// missing when it is not known how far it got.
export const CLOSE_PROGRESS = Object.freeze(['closing', 'prompt', 'closed', 'declined', 'refused', 'gone', 'unguarded', 'moved', 'aborted', 'changed', 'partial', 'failed']);
// A group close's final step once Firefox's close ran may name what became of
// each of its tabs: { closed, moved, open } tab ids, counts (how many of each,
// whole) and truncated. The parent puts in as many ids as fit one control-event
// line (BesideControl closeTabsWithin, CONTROL_EVENT_LIMIT); a group in Firefox
// has no size bound, so the counts may be larger than any list. Accepted only
// when it holds together: no id twice, no list longer than its count, truncated
// exactly when one is shorter, and the counts what the step says (none closed
// unless partial, where some are and some are not; a move for aborted and
// changed, none for declined and refused).
const CLOSE_TABS_STEPS = new Set(['declined', 'refused', 'aborted', 'changed', 'partial']);
const CLOSE_FATES = ['closed', 'moved', 'open'];
const fateKeys = value => value && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value).sort().join() : null;
const closeTabs = (value, step) => {
  if (fateKeys(value) !== 'closed,counts,moved,open,truncated' || fateKeys(value.counts) !== 'closed,moved,open' || typeof value.truncated !== 'boolean') return null;
  const lists = CLOSE_FATES.map(key => value[key]), counts = CLOSE_FATES.map(key => value.counts[key]);
  if (lists.some(list => !Array.isArray(list) || list.some(id => typeof id !== 'string' || !TAB_ID.test(id)))) return null;
  if (counts.some((count, n) => !Number.isSafeInteger(count) || count < lists[n].length)) return null;
  const all = lists.flat(), [closed, moved] = counts, total = counts.reduce((sum, count) => sum + count, 0);
  if (!Number.isSafeInteger(total) || total < 1 || all.length > GROUP_LIMITS.members || new Set(all).size !== all.length) return null;
  if (value.truncated !== lists.some((list, n) => list.length < counts[n])) return null;
  const fits = step === 'partial' ? closed > 0 && closed < total : closed === 0 && (step === 'aborted' || step === 'changed' ? moved > 0 : moved === 0);
  return fits ? { closed: [...value.closed], moved: [...value.moved], open: [...value.open], counts: { closed, moved, open: counts[2] }, truncated: value.truncated } : null;
};
// One control-event from the parent: { name, data } for the log, { lost: n } for
// events its queue dropped, { progress: { operation, step } } for a quit, or
// null when it is not a known, well-formed event.
export function controlEvent(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.name === 'quit.progress') {
    return Object.keys(raw).length === 3 && typeof raw.operation === 'string' && OPERATION_ID.test(raw.operation) && QUIT_PROGRESS.includes(raw.step)
      ? { progress: { operation: raw.operation, step: raw.step } } : null;
  }
  if (raw.name === 'close.progress') {
    const size = Object.keys(raw).length, tabs = size === 4 && CLOSE_TABS_STEPS.has(raw.step) ? closeTabs(raw.tabs, raw.step) : null;
    return (size === 3 || tabs) && typeof raw.operation === 'string' && OPERATION_ID.test(raw.operation) && CLOSE_PROGRESS.includes(raw.step)
      ? { closeProgress: { operation: raw.operation, step: raw.step, ...(tabs ? { tabs } : {}) } } : null;
  }
  if (raw.name === 'events.lost') {
    return Object.keys(raw).length === 2 && Number.isSafeInteger(raw.count) && raw.count > 0 ? { lost: raw.count } : null;
  }
  if (!Object.hasOwn(RAW_EVENT, raw.name)) return null;
  const data = RAW_EVENT[raw.name](raw);
  if (Object.keys(raw).length !== Object.keys(data).length + 1 || validate(EVENT_DATA[raw.name], data)) return null;
  return { name: raw.name, data: JSON.parse(JSON.stringify(data)) };
}

// isOpen: the parent reads pipe requests only after the service's first
// (ready/failed) line; a request written before it would break startup.
export function browserControl(bridge, isOpen) {
  let listener = null;
  bridge.onControlEvent = raw => listener?.(controlEvent(raw));
  // A failure says whether the request reached the pipe (`sent`): one that was
  // never written did nothing; one that was may have been acted on.
  async function call(op, signal, timeout, received, args = {}, reserveWait = false) {
    if (!isOpen()) throw Object.assign(new ControlError('service_starting'), { sent: false });
    let release = () => {};
    if (reserveWait) {
      const used = pendingWaits.get(bridge) ?? 0;
      if (used >= PAGE_WAIT.concurrent) throw new ControlError('busy');
      pendingWaits.set(bridge, used + 1);
      let released = false;
      release = () => {
        if (released) return;
        released = true;
        const remaining = pendingWaits.get(bridge) - 1;
        if (remaining) pendingWaits.set(bridge, remaining); else pendingWaits.delete(bridge);
      };
    }
    let raw;
    try { raw = bridge.request(op, 'control', args, { timeout, received }); }
    catch (error) { release(); raw = Promise.reject(error); }
    const pending = reserveWait ? Promise.resolve(raw).then(value => { release(); return value; }, error => { release(); throw error; }) : raw;
    if (reserveWait) pending.catch(() => {}); // A synchronous sender can abort before abortable attaches.
    try { return await abortable(pending, signal); }
    catch (error) {
      if (error instanceof ControlError) throw error;
      throw Object.assign(new ControlError('browser_unavailable'), { sent: error?.unsent !== true, refused: error?.refused === true });
    }
  }
  // A request that changes something: no signal (it is not taken back), and
  // once it may have reached the parent, no answer means outcome_unknown.
  async function effect(op, timeout, args, shape) {
    let value;
    try { value = await call(op, undefined, timeout, undefined, args); }
    catch (error) {
      if (error?.sent === true && error?.refused !== true) throw new ControlError('outcome_unknown', '요청이 브라우저에 전달됐지만 답을 받지 못했어요. 상태를 확인하기 전에는 다시 보내지 마세요.', { operation: op.replace('control-', '') });
      if (error?.refused === true) throw new ControlError('refused');
      throw error;
    }
    const result = parentResult(value);
    // Answered, but not in the declared shape: it may have acted.
    try { return shape(result); }
    catch { throw new ControlError('outcome_unknown', '브라우저의 답을 읽지 못했어요. 상태를 확인하기 전에는 다시 보내지 마세요.', { operation: op.replace('control-', '') }); }
  }
  return {
    // listener(event | null): every control-event, checked; null for a malformed one.
    onEvent(fn) { listener = fn; },
    // Asks the parent to start sending window events. Only after the first line.
    async watch() { await call('control-watch', undefined, 5000); },
    state: () => !isOpen() ? 'starting' : bridge.closed ? 'unavailable' : 'ready',
    async identity(signal) {
      const value = await call('control-identity', signal, 2000);
      return { profileName: typeof value?.profileName === 'string' && value.profileName ? value.profileName.slice(0, 200) : null,
        version: typeof value?.version === 'string' ? value.version.slice(0, 64) : null };
    },
    // Hands an accepted app.quit operation to the parent, which answers at once
    // and runs the quit afterwards, reporting its steps as quit.progress events.
    // { accepted: false, reason } when it will not run it.
    async extensionOptions(params, deadline) {
      if (Date.now() >= deadline) throw new ControlError('refused');
      let value;
      try { value = await call('control-extension-options', undefined, Math.max(1, Math.min(15000, deadline - Date.now())), undefined, { ...params, deadline }); }
      catch (error) {
        if (error?.sent === true && error?.refused !== true) throw new ControlError('outcome_unknown');
        throw error;
      }
      if (value?.error) {
        const reasons = { manager_not_ready: '지정 창에 about:addons 관리자를 먼저 열어 주세요.', no_options: '활성 확장에 지원되는 옵션 UI가 없어요.',
          unsupported_window: '지정한 일반 창에서만 옵션을 열 수 있어요.', not_found: '해당 확장을 찾지 못했어요.', deadline: '옵션 요청 기한이 지났어요.',
          target_changed: '요청 중 관리자 대상이 바뀌었어요.', invalid: '옵션 요청 형식이 맞지 않아요.', read_failed: '확장 상태를 읽지 못했어요.' };
        if (value.reason === 'unknown' || !Object.hasOwn(reasons, value.reason)) throw new ControlError('outcome_unknown');
        throw new ControlError('refused', reasons[value.reason], { reason: value.reason });
      }
      if (value?.id !== params.id || value?.window !== params.window || value?.status !== 'requested') throw new ControlError('outcome_unknown');
      return { id: value.id, window: value.window, status: value.status };
    },
    async quit(operation, restart = false) {
      const value = await call('control-quit', undefined, 5000, undefined, { operation, restart });
      if (typeof value?.accepted !== 'boolean') throw Object.assign(new ControlError('browser_unavailable'), { sent: true });
      return { accepted: value.accepted, reason: typeof value.reason === 'string' ? value.reason.slice(0, 40) : null };
    },
    // true: the parent dropped the quit before starting it; false: it had started (or finished).
    async cancelQuit(operation) {
      const value = await call('control-quit-cancel', undefined, 5000, undefined, { operation });
      if (typeof value?.cancelled !== 'boolean') throw Object.assign(new ControlError('browser_unavailable'), { sent: true });
      return value.cancelled;
    },
    // ── Windows and tabs ─────────────────────────────────────────────────
    // A command with an effect is never abandoned on a signal: once written,
    // the parent may act on it, so a missing answer is outcome_unknown.
    async tabs(params, signal) {
      const value = parentResult(await call('control-tabs', signal, 5000, undefined, params));
      if (!Array.isArray(value?.tabs) || value.tabs.length > 4096 || !Number.isSafeInteger(value.total) || typeof value.truncated !== 'boolean' ||
          value.tabs.some(row => validate(TAB, row))) throw new ControlError('browser_unavailable');
      return checked({ type: 'object' }, { tabs: value.tabs, total: value.total, truncated: value.truncated });
    },
    openWindow: params => effect('control-window-open', 12000, { private: params.private === true }, value => ({ window: checked(WINDOW, value?.window) })),
    focusWindow: params => effect('control-window-focus', 5000, { window: params.window }, value => ({ window: checked(WINDOW, value?.window) })),
    // The parent answers once the window was seen as asked, or after its own
    // wait (2s for a frame, 10s for a size state or fullscreen).
    resizeWindow: params => effect('control-window-resize', 12000,
      Object.fromEntries(['window', ...Object.keys(RESIZE_RANGE), 'state'].filter(key => params[key] !== undefined).map(key => [key, params[key]])), value => {
        const asked = Object.keys(value?.requested ?? {}).sort().join(), wanted = Object.keys(params).filter(key => key !== 'window').sort().join();
        if (typeof value?.changed !== 'boolean' || !Array.isArray(value.adjusted) || asked !== wanted || Object.keys(value.requested).some(key => value.requested[key] !== params[key])
            || value.adjusted.some(key => !Object.hasOwn(RESIZE_RANGE, key) || !(key in params)) || value.window?.id !== params.window) throw Object.assign(new ControlError('browser_unavailable'), { sent: true });
        return { window: checked(WINDOW, value.window), changed: value.changed, requested: { ...value.requested }, adjusted: [...value.adjusted] };
      }),
    fullscreenWindow: params => effect('control-window-fullscreen', 12000, { window: params.window, fullscreen: params.fullscreen }, value => {
      if (typeof value?.changed !== 'boolean' || value.window?.id !== params.window) throw Object.assign(new ControlError('browser_unavailable'), { sent: true });
      return { window: checked(WINDOW, value.window), changed: value.changed };
    }),
    openTab: params => effect('control-tab-open', 5000, { url: params.url, ...(params.window !== undefined ? { window: params.window } : {}), select: params.select === true },
      value => ({ tab: checked(TAB, value?.tab) })),
    selectTab: params => effect('control-tab-select', 5000, { tab: params.tab }, value => ({ tab: checked(TAB, value?.tab) })),
    navigateTab: params => effect('control-tab-navigate', 5000, { tab: params.tab, url: params.url }, navigated),
    historyTab: params => effect('control-tab-history', 5000, { tab: params.tab, direction: params.direction }, navigated),
    reloadTab: params => effect('control-tab-reload', 5000, { tab: params.tab, bypassCache: params.bypassCache === true }, navigated),
    moveTab: params => effect('control-tab-move', 5000, { tab: params.tab, index: params.index, ...(params.window !== undefined ? { window: params.window } : {}) }, value => {
      const from = value?.from;
      if (!from || Object.keys(from).length !== 2 || !WINDOW_ID.test(from.windowId) || !Number.isSafeInteger(from.index) || from.index < 0 || typeof value.sourceWindowClosed !== 'boolean') {
        throw Object.assign(new ControlError('browser_unavailable'), { sent: true });
      }
      return { tab: checked(TAB, value.tab), from: { windowId: from.windowId, index: from.index }, sourceWindowClosed: value.sourceWindowClosed };
    }),
    // One window's closed tabs: a read (no effect), bounded by the parent.
    async closedTabs(params, signal) {
      const value = parentResult(await call('control-tabs-closed', signal, 5000, undefined, { window: params.window }));
      if (value?.windowId !== params.window || !Array.isArray(value?.closedTabs) || value.closedTabs.length > 256 || !Number.isSafeInteger(value.total) ||
          typeof value.truncated !== 'boolean' || value.closedTabs.some(row => validate(CLOSED, row) || row.windowId !== params.window)) throw new ControlError('browser_unavailable');
      return checked({ type: 'object' }, { windowId: value.windowId, closedTabs: value.closedTabs, total: value.total, truncated: value.truncated });
    },
    // The parent chooses the entry and reopens it in one step, then answers once
    // SessionStore started restoring it, or after its own wait (5s).
    reopenTab: params => effect('control-tab-reopen', 9000, { window: params.window, ...(params.closedTab !== undefined ? { closedTab: params.closedTab } : {}) }, value => {
      if (!['waiting', 'restoring', 'restored'].includes(value?.restore) || validate(CLOSED, value?.closedTab) || value.closedTab.windowId !== params.window ||
          (params.closedTab !== undefined && value.closedTab.id !== params.closedTab)) throw Object.assign(new ControlError('browser_unavailable'), { sent: true });
      return { tab: checked(TAB, value.tab), closedTab: checked(CLOSED, value.closedTab), restore: value.restore };
    }),
    // The parent answers once SessionStore started restoring the copy, or after its own wait (5s).
    duplicateTab: params => effect('control-tab-duplicate', 9000, { tab: params.tab }, value => {
      if (!['waiting', 'restoring', 'restored'].includes(value?.restore)) throw Object.assign(new ControlError('browser_unavailable'), { sent: true });
      return { tab: checked(TAB, value.tab), source: value.source === null ? null : checked(TAB, value.source), restore: value.restore };
    }),
    // ── Tab groups ───────────────────────────────────────────────────────
    async groups(params, signal) {
      const value = parentResult(await call('control-groups', signal, 5000, undefined, { window: params.window }));
      if (value?.windowId !== params.window || !Array.isArray(value?.groups) || value.groups.length > 256 || !Number.isSafeInteger(value.total) ||
          typeof value.truncated !== 'boolean' || value.groups.some(row => validate(GROUP, row) || row.windowId !== params.window)) throw new ControlError('browser_unavailable');
      return checked({ type: 'object' }, { windowId: value.windowId, groups: value.groups, total: value.total, truncated: value.truncated });
    },
    createGroup: params => effect('control-group-create', 5000, groupParams(params, ['window', 'tabs', 'label', 'color']), value => {
      const group = checked(GROUP, value?.group);
      if (group.windowId !== params.window || group.tabs.length !== params.tabs.length || params.tabs.some(id => !group.tabs.includes(id))) throw new Error('not as asked');
      return { group, sourceGroups: sourcesOf(value.sourceGroups) };
    }),
    updateGroup: params => effect('control-group-update', 5000, groupParams(params, ['group', 'label', 'color', 'collapsed', 'add', 'remove']), value => {
      if (typeof value?.removed !== 'boolean' || (value.group === null) !== value.removed || !Array.isArray(value.changed) || value.changed.length > GROUP_FIELDS.length
          || value.changed.some(item => !GROUP_FIELDS.includes(item)) || new Set(value.changed).size !== value.changed.length) throw new Error('not as asked');
      const group = value.group === null ? null : checked(GROUP, value.group);
      if (group && group.id !== params.group) throw new Error('not as asked');
      return { group, removed: value.removed, changed: [...value.changed], sourceGroups: sourcesOf(value.sourceGroups) };
    }),
    ungroupGroup: params => effect('control-group-ungroup', 5000, { group: params.group }, value => {
      if (value?.mode !== 'ungroup' || value.group !== params.group || !Array.isArray(value.tabs) || value.tabs.length > 1024 || value.tabs.some(id => !TAB_ID.test(id))
          || !Number.isSafeInteger(value.tabCount) || value.tabCount < value.tabs.length || value.tabCount < 1 || typeof value.tabsTruncated !== 'boolean') throw new Error('not as asked');
      return { mode: 'ungroup', group: value.group, tabs: [...value.tabs], tabCount: value.tabCount, tabsTruncated: value.tabsTruncated };
    }),
    pinTab: params => effect('control-tab-pin', 5000, { tab: params.tab, pinned: params.pinned }, value => changedTab(value)),
    muteTab: params => effect('control-tab-mute', 5000, { tab: params.tab, muted: params.muted }, value => changedTab(value)),
    // Hands an accepted window.close/tab.close operation to the parent, which
    // runs it after the closes before it, reporting close.progress events.
    async close(operation, kind, target) {
      const value = await call('control-close', undefined, 5000, undefined, { operation, kind, ...target });
      if (typeof value?.accepted !== 'boolean') throw Object.assign(new ControlError('browser_unavailable'), { sent: true });
      return { accepted: value.accepted, reason: typeof value.reason === 'string' ? value.reason.slice(0, 40) : null };
    },
    async cancelClose(operation) {
      const value = await call('control-close-cancel', undefined, 5000, undefined, { operation });
      if (typeof value?.cancelled !== 'boolean') throw Object.assign(new ControlError('browser_unavailable'), { sent: true });
      return value.cancelled;
    },
    // page text / page snapshot of one tab: a read. The parent answers within
    // its own bound (PAGE_LIMITS.timeout for the page, frames included).
    async readPage(params, snapshot, signal) {
      const value = parentResult(await call(snapshot ? 'control-page-snapshot' : 'control-page-text', signal, PAGE_LIMITS.timeout + 4000, undefined, { tab: params.tab }));
      const page = pageAnswer(value, params.tab, snapshot);
      if (!page) throw new ControlError('browser_unavailable');
      return page;
    },
    async passwords(action, params, { signal, deadline }) {
      const shape = value => {
        const row = checked(PASSWORD_UI_ROWS[action] ?? PASSWORD_ROW, value);
        if (PASSWORD_UI_ROWS[action] && row.window !== params.window) throw new ControlError('browser_unavailable');
        return row;
      };
      const args = { action, params, deadline };
      return action === 'status' ? shape(parentResult(await call('control-passwords', signal, Math.max(1, deadline - Date.now()), undefined, args))) : effect('control-passwords', Math.max(1, deadline - Date.now()), args, shape);
    },
    async pageDialog(params,{signal,deadline}) {
      const shape=value=>{const row=checked(DIALOG_RESULT,value);
        if(row.tab!==params.tab || (row.status==='none' ? row.dialog!==null || row.type!==null || row.accepted!==null : !row.dialog || !row.type) ||
          (row.status==='closed' ? row.dialog!==params.dialog || row.accepted!==(params.action==='accept') : row.accepted!==null) ||
          ((params.action??'status')==='status' ? row.status==='closed' : row.status!=='closed')) throw new Error('invalid dialog reply');
        return row;};
      const args={...params,deadline};
      return (params.action??'status')==='status' ? shape(parentResult(await call('control-page-dialog',signal,Math.max(1,deadline-Date.now()),undefined,args))) : effect('control-page-dialog',Math.max(1,deadline-Date.now()),args,shape);
    },
    async batchControl(name, params, { signal, deadline }) {
      const schema = name === 'page.translate' ? TRANSLATE_RESULT : name.startsWith('ui.') ? BATCH_UI : name === 'page.reader' ? BATCH_READER : name === 'site-data.list' ? BATCH_SITE_LIST : BATCH_SITE_CLEAR;
      const shape = value => { const result = checked(schema,value);
        if (Buffer.byteLength(JSON.stringify(result)) > 65536 || params.window && result.window !== params.window || params.tab && result.tab !== params.tab || params.site && result.site !== params.site) throw new Error('invalid bounded reply');
        return result; };
      const args = {...params,deadline};
      const op = 'control-batch-' + name.replaceAll('.','-');
      return name === 'site-data.list' || name === 'page.translate' && params.action === 'status' ? shape(parentResult(await call(op,signal,Math.max(1,deadline-Date.now()),undefined,args))) : effect(op,Math.max(1,deadline-Date.now()),args,shape);
    },
    async network(action, params, { signal, deadline }) {
      const args = { ...params, deadline: Math.min(deadline, Date.now() + 5000) }, shape = value => checked(NETWORK_RESULT, value);
      return action === 'get' ? shape(parentResult(await call('control-network-get', signal, Math.max(1, args.deadline - Date.now()), undefined, args)))
        : effect('control-network-set', Math.max(1, args.deadline - Date.now()), args, shape);
    },
    async searchEngines(action, params, { signal, deadline }) {
      const shape = value => {
        const result = checked(SEARCH_ENGINES_RESULT, value);
        if (Buffer.byteLength(JSON.stringify(result)) > 32768 || new Set(result.engines.map(e => e.id)).size !== result.engines.length ||
            result.defaultId !== null && !result.engines.some(e => e.id === result.defaultId) ||
            action === 'list' && result.changed || action === 'default' && result.defaultId !== params.id) throw new Error('invalid search reply');
        return result;
      };
      const args = { ...params, deadline: Math.min(deadline, Date.now() + 5000) };
      return action === 'list' ? shape(parentResult(await call('control-search-engines-list', signal, Math.max(1, args.deadline - Date.now()), undefined, args)))
        : effect('control-search-engines-' + action, Math.max(1, args.deadline - Date.now()), args, shape);
    },
    async permissions(action, params, { signal, deadline }) {
      const shape = value => {
        const result = checked(PERMISSIONS_ROW, value);
        const origin = new URL(result.origin);
        if (origin.origin !== result.origin || origin.username || origin.password || result.tab !== params.tab || result.items.length !== 2 ||
            result.items[0].id !== 'geo' || result.items[1].id !== 'desktop-notification' || result.items.some(row => !row.availableStates.length || new Set(row.availableStates).size !== row.availableStates.length ||
              row.scope === 'default' && row.explicit || ['policy', 'global'].includes(row.scope) && !row.locked)) throw new Error('not as asked');
        const row = result.items.find(item => item.id === params.permission);
        if (action !== 'list' && (row.locked || (action === 'set' ? row.state !== params.state : row.explicit || row.scope === 'temporary' || row.state !== row.defaultState))) throw new Error('not applied');
        return result;
      };
      const args = { action, params, deadline };
      return action === 'list' ? shape(parentResult(await call('control-permissions', signal, Math.max(1, deadline - Date.now()), undefined, args))) : effect('control-permissions', Math.max(1, deadline - Date.now()), args, shape);
    },
    async management(domain, action, params, { signal, deadline }) {
      const shape = value => {
        const result = checked(MANAGEMENT_ROWS[domain][action], value);
        if (action === 'list') { if (new Set(result.items.map(x => x.id)).size !== result.items.length) throw new Error('duplicate id'); }
        else if (params.id !== undefined && (result.id ?? result.item?.id) !== params.id) throw new Error('not as asked');
        return result;
      };
      const args = { action, params, deadline }, op = `control-${domain}`;
      return action === 'list' ? shape(parentResult(await call(op, signal, Math.max(1, deadline - Date.now()), undefined, args))) : effect(op, Math.max(1, deadline - Date.now()), args, shape);
    },
    async defaultBrowser(params, { signal, deadline }) {
      const shape = value => {
        const result = checked(DEFAULT_BROWSER_RESULT, value);
        if (result.requested !== (params.set === true)) throw new Error('not as asked');
        return result;
      };
      const args = { params, deadline };
      return params.set === true ? effect('control-default-browser', Math.max(1, deadline - Date.now()), args, shape)
        : shape(parentResult(await call('control-default-browser', signal, Math.max(1, deadline - Date.now()), undefined, args)));
    },
    async history(action, params, { signal, deadline }) {
      const shape = value => {
        const result = checked(HISTORY_ROWS[action], value);
        if (action === 'search' ? result.items.length > (params.limit ?? 50) || new Set(result.items.map(item => item.guid)).size !== result.items.length : result.guid !== params.guid) throw new Error('not as asked');
        return result;
      };
      const args = { action, params, deadline };
      return action === 'search' ? shape(parentResult(await call('control-history', signal, Math.max(1, deadline - Date.now()), undefined, args))) : effect('control-history', Math.max(1, deadline - Date.now()), args, shape);
    },
    async bookmarks(action, params, { signal, deadline }) {
      const shape = value => {
        const result = checked(BOOKMARK_ROWS[action === 'move' ? 'moved' : ['import', 'export'].includes(action) ? 'exchange' : action === 'list' ? 'list' : action === 'remove' ? 'removed' : 'item'], value);
        if (action === 'move') { if (result.guid !== params.guid || result.parentGuid !== params.parentGuid) throw new Error('not as asked'); return result; }
        if (['import', 'export'].includes(action)) { if (result.path !== params.path) throw new Error('not as asked'); return result; }
        if (action === 'list' ? result.items.length > (params.limit ?? 50) || new Set(result.items.map(item => item.guid)).size !== result.items.length : params.guid !== undefined && result.item.guid !== params.guid) throw new Error('not as asked');
        if (action === 'add' && result.item.parentGuid !== 'unfiled_____') throw new Error('not as asked');
        return result;
      };
      const args = { action, params, deadline };
      return action === 'list' ? shape(parentResult(await call('control-bookmarks', signal, Math.max(1, deadline - Date.now()), undefined, args))) : effect('control-bookmarks', Math.max(1, deadline - Date.now()), args, shape);
    },
    async downloads(action, params, { signal, deadline }) {
      if (['pause', 'resume', 'cancel', 'retry', 'open', 'reveal', 'remove'].includes(action)) {
        return effect('control-downloads-write', Math.max(1, deadline - Date.now()), { action, params, deadline }, value => {
          if (!value || Object.keys(value).length !== 3 || value.id !== params.id || value.action !== action ||
              value.status !== (['resume', 'retry', 'open', 'reveal'].includes(action) ? 'accepted' : 'completed')) throw new Error('not as asked');
          return { id: value.id, action, status: value.status, ...(action === 'remove' ? { scope: 'session' } : {}) };
        });
      }
      if (signal.aborted) throw new ControlError('cancelled');
      const token = randomUUID();
      const cancel = () => {
        try { bridge.send({ type: 'browser-request', id: randomUUID(), scope: 'control', op: 'control-downloads-cancel', args: { token } }); }
        catch { /* pipe disconnect disposes the facade */ }
      };
      signal.addEventListener('abort', cancel, { once: true });
      try {
        const { timeout: _timeout, ...nativeParams } = params;
        const value = await call('control-downloads', signal, Math.max(1, deadline - Date.now()) + 250, undefined,
          { action, params: nativeParams, deadline, token }, true);
        if (value?.error) {
          const code = { invalid_request: 'invalid_params', not_found: 'stale_reference', timeout: 'wait_timeout',
            interrupted: 'cancelled', unavailable: 'browser_unavailable', busy: 'busy' }[value.error];
          if (!code || Object.keys(value).length !== 1) throw new ControlError('browser_unavailable');
          throw new ControlError(code, ['timeout', 'interrupted'].includes(value.error) ? '다운로드 관찰을 끝냈어요. 다운로드·파일은 변경하지 않았어요. 같은 ID를 다시 조회할 수 있어요.' : value.error === 'not_found' ? '이 다운로드 ID는 지금 연결에서 찾을 수 없어요. beside downloads list로 새 ID를 확인해 주세요.' : undefined,
            { ...(params.id ? { id: params.id } : {}), reason: value.error });
        }
        const result = checked(action === 'list' ? DOWNLOAD_ROWS.list : DOWNLOAD_ROWS.item, value);
        const items = action === 'list' ? result.items : [result.item];
        const scope = params.scope ?? 'public';
        if (new Set(items.map(item => item.id)).size !== items.length ||
            (action === 'list' ? items.length > (params.limit ?? 50) || result.total < items.length || result.truncated !== (result.total > items.length) ||
              items.some(item => scope !== 'all' && item.private !== (scope === 'private')) : result.item.id !== params.id) ||
            items.some(item => item.state !== (item.succeeded ? 'succeeded' : item.blocked ? 'blocked' : item.error ? 'failed' : item.canceled ? 'canceled' : item.stopped ? 'stopped' : 'downloading') ||
              (item.target.observation === 'unavailable' && (item.target.exists !== null || item.target.size !== null)) ||
              (item.target.observation === 'stat' && item.target.exists === false && item.target.size !== null) ||
              (action !== 'list' && item.target.observation === 'cached') ||
              (action === 'wait' && !(item.stopped || item.succeeded)) ||
              (item.sourceURL !== null && (() => { try { const url = new URL(item.sourceURL); return !['http:', 'https:', 'ftp:'].includes(url.protocol) || !!url.username || !!url.password; } catch { return true; } })()))) {
          throw new ControlError('browser_unavailable');
        }
        return result;
      } finally { signal.removeEventListener('abort', cancel); }
    },
    async waitPage(params, { signal, started, deadline }) {
      if (signal.aborted) throw new ControlError('cancelled');
      const token = randomUUID();
      // Cancellation must travel even when the bridge's pending slots are
      // full. The cancel frame has no pending response slot of its own.
      const cancel = () => {
        try { bridge.send({ type: 'browser-request', id: randomUUID(), scope: 'control', op: 'control-page-wait-cancel', args: { token } }); }
        catch { /* the pipe is closed; its parent disconnect clears waits */ }
      };
      signal.addEventListener('abort', cancel, { once: true });
      try {
        const result = checked(BROWSING_ROWS.pageWait, parentResult(await call('control-page-wait', signal,
          Math.max(1, deadline - Date.now()) + 250, undefined, { ...params, token, started, deadline }, true)));
        if (result.tab !== params.tab || result.snapshot !== params.snapshot || result.ref !== params.ref ||
            (params.ready === 'interactive' ? !['interactive', 'complete'].includes(result.state) : result.state !== (params.ready || params.state)) ||
            result.elapsedMs >= deadline - started) throw new ControlError('browser_unavailable');
        return result;
      } finally { signal.removeEventListener('abort', cancel); }
    },
    pageAction: (params, action) => effect(`control-page-${action}`, PAGE_LIMITS.timeout + 4000, params, value => {
      const result = checked(BROWSING_ROWS.pageAction, value);
      if (result.tab !== params.tab || result.snapshot !== params.snapshot || result.ref !== params.ref || result.action !== action ||
          (action === 'click' ? result.status !== 'dispatched' || result.changed !== null || result.events.click < 1
            : result.status === 'dispatched' || typeof result.changed !== 'boolean' || result.after !== 'same')) throw new Error('not as asked');
      return result;
    }),
    pageFile: (params, action, deadline) => effect('control-page-' + action, 16000, { ...params, deadline }, value => {
      const result = checked(action === 'print' ? BROWSING_ROWS.pagePrint : BROWSING_ROWS.pageSave, value);
      if (result.tab !== params.tab || (action === 'save' && result.output !== params.output)) throw new Error('not as asked');
      return result;
    }),
    pdfPage: (params, deadline) => effect('control-page-pdf', 16000, { ...params, deadline }, value => {
      const result = checked(BROWSING_ROWS.pagePDF, value);
      if (result.tab !== params.tab || result.output !== params.output) throw new Error('not as asked');
      return result;
    }),
    screenshotPage: (params, deadline) => effect('control-page-screenshot', 16000, { ...params, deadline }, value => {
      const result = checked(BROWSING_ROWS.pageScreenshot, value);
      if (result.tab !== params.tab || result.output !== params.output || result.width * result.height > 16777216) throw new Error('not as asked');
      return result;
    }),
    findPage: params => effect('control-page-find', 12000, params, value => {
      const result = checked(BROWSING_ROWS.pageFind, value), count = result.count;
      if (result.tab !== params.tab || result.mode !== (params.mode || 'start') ||
          ((result.status === 'cleared') !== (result.mode === 'clear')) ||
          (['found', 'wrapped'].includes(result.status) !== (result.matchDocument !== null)) ||
          (result.highlight !== (result.mode === 'clear' ? false : params.highlight === true)) ||
          (count.status === 'complete' ? count.total === null || count.current === null || count.current > count.total
            : count.total !== null || count.current !== null) ||
          (count.status === 'complete' && (count.limit < 1 || (['found', 'wrapped'].includes(result.status) ? count.current < 1 : count.current !== 0))) ||
          (count.status === 'limited' && !(count.limit > 0)) ||
          (count.status === 'pending' && count.limit !== null) ||
          (count.status === 'disabled' && ![null, 0].includes(count.limit))) throw new Error('not as asked');
      return result;
    }),
    scrollPage: params => effect('control-page-scroll', PAGE_LIMITS.timeout + 4000, params, value => {
      const result = checked(BROWSING_ROWS.pageScroll, value);
      if (result.tab !== params.tab || result.mode !== (params.mode || 'by') || result.target !== (params.ref ? 'element' : 'viewport') ||
          result.ref !== params.ref || result.snapshot !== params.snapshot || params.document !== undefined && result.document !== params.document ||
          result.changed !== (result.before.x !== result.after.x || result.before.y !== result.after.y)) throw new Error('not as asked');
      return result;
    }),
    // received(): called when the answer's line is read, before any later event line.
    async windows(signal, received) {
      const value = await call('control-windows', signal, 5000, received);
      const rows = Array.isArray(value?.windows) && value.windows.length <= 256 ? value.windows : null;
      if (!rows || rows.some(row => validate(WINDOW, row))) throw new ControlError('browser_unavailable');
      return rows.map(row => ({ ...row }));
    },
  };
}
