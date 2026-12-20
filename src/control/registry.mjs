// The control command registry. CLI help, `capabilities`, `schema` and the
// broker's dispatch table come from this one list. A command is `available`
// only when a handler implements it; every planned command is reported as
// `not_implemented` and refused, never answered with a placeholder.
//
// Two contracts per available command, kept apart:
//   wireResult  what the app's broker answers for one instance (`method`)
//   cliResult   the `result` of `beside <command> --json` on stdout; status,
//               instances and profiles gather every running instance, so this
//               differs from the wire answer
//   cliStream   for a streaming command (events subscribe): the NDJSON lines of
//               `beside <command> --stream`, never mixed with --json
// Schemas are a small JSON Schema subset checked by validate() below.
import { CLOSED_TAB_ID, ControlError, CURSOR, DOCUMENT_ID, ELEMENT_REF, GROUP_ID, NAVIGATION_ID, EVENT_LIMITS, EVENT_TOPICS, INSTANCE_ID, LAUNCH_ID, LOCATION, OPERATION_ID, OPERATION_LIMITS, PROFILE_ID, PROTOCOL,
  PROTOCOL_VERSION, RESPONSE_FRAME_LIMIT, SNAPSHOT_ID, SUPPORTED_VERSIONS, ERRORS, FRAME_LIMIT, REQUEST_ID, TAB_ID, WINDOW_ID } from './protocol.mjs';
import { AI_READ_COMMANDS } from './ai-read-contract.mjs';
import { AI_TASK_COMMANDS } from './ai-task-contract.mjs';
import { AI_WRITE_COMMANDS } from './ai-write-contract.mjs';
import { SETTINGS_COMMANDS, SETTINGS_TIMEOUT } from './settings-contract.mjs';

export const DOMAINS = Object.freeze({
  D01: '앱 실행·상태·진단', D02: 'profile·container', D03: '창', D04: '탭·탭 그룹', D05: '페이지 읽기·조작',
  D06: '페이지 출력·파일', D07: 'AI 작업·대화', D08: '모델·연결·계정', D09: '첨부', D10: '설정',
  D11: '북마크·기록·검색 엔진', D12: '다운로드', D13: '사이트 권한·사이트 데이터·네트워크', D14: '비밀번호',
  D15: '확장 기능', D16: '패널·화면·단축키', D17: '데이터 백업·이동', D18: '기능 목록·계약·작업·이벤트', D19: 'REPL·MCP',
});

const str = (pattern, extra = {}) => ({ type: 'string', ...(pattern ? { pattern: pattern.source } : {}), ...extra });
const nullable = schema => ({ ...schema, type: [schema.type, 'null'] });
const int = (minimum = 0, maximum = Number.MAX_SAFE_INTEGER) => ({ type: 'integer', minimum, maximum });
const object = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false });
const array = (items, maxItems = 1024) => ({ type: 'array', items, maxItems });
const states = values => ({ type: 'string', enum: values });
const constant = value => ({ type: typeof value, const: value });
const bool = { type: 'boolean' };
const screenshotFields = { tab: str(TAB_ID), window: str(WINDOW_ID), document: str(DOCUMENT_ID), private: bool,
  output: str(/^\/[^\0]*$/, { maxLength: 4096 }), bytes: int(24, 67108864), width: int(1, 8192), height: int(1, 8192), format: constant('png') };
const printFields = { tab: str(TAB_ID), window: str(WINDOW_ID), document: str(DOCUMENT_ID), private: bool, status: constant('requested'), completed: constant(false) };
const saveFields = { tab: str(TAB_ID), window: str(WINDOW_ID), document: str(DOCUMENT_ID), private: bool, output: screenshotFields.output, bytes: int(0, 67108864), format: constant('text'), completed: constant(true) };
const pdfFields = { tab: str(TAB_ID), window: str(WINDOW_ID), document: str(DOCUMENT_ID), private: bool,
  output: screenshotFields.output, bytes: int(32, 67108864), format: constant('pdf') };
const anyOf = (...options) => ({ anyOf: options });
const NULL = { type: 'null' };
const maybe = schema => anyOf(NULL, schema);
export const DEFAULT_BROWSER_RESULT = object({ requested: bool, isDefault: bool });
export const DOWNLOAD_ID = /^[a-f0-9-]{36}:[1-9][0-9]{0,15}$/;
const downloadRow = object({ id: str(DOWNLOAD_ID, { maxLength: 128 }), private: bool,
  state: states(['downloading', 'succeeded', 'failed', 'canceled', 'blocked', 'stopped']),
  name: str(null, { maxLength: 255 }), path: str(null, { maxLength: 2048 }), sourceURL: maybe(str(null, { maxLength: 2048 })),
  currentBytes: maybe(int()), totalBytes: maybe(int()), progress: maybe({ type: 'number', minimum: 0, maximum: 100 }),
  succeeded: bool, canceled: bool, error: bool, blocked: bool, stopped: bool, hasPartialData: bool,
  target: object({ observation: states(['cached', 'stat', 'unavailable']), exists: maybe(bool), size: maybe(int()) }) });
export const DOWNLOAD_ROWS = Object.freeze({ row: downloadRow,
  list: object({ items: array(downloadRow, 100), total: int(), truncated: bool }), item: object({ item: downloadRow }) });
const bookmarkRow = object({ guid: str(/^[A-Za-z0-9_-]{12}$/), parentGuid: str(/^[A-Za-z0-9_-]{12}$/), title: str(null, { maxLength: 4096 }), url: str(/[\s\S]/, { maxLength: 65536 }), dateAdded: str(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/), lastModified: str(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/) });
export const BOOKMARK_ROWS = { moved: object({ guid: str(/^[A-Za-z0-9_-]{12}$/), parentGuid: str(/^[A-Za-z0-9_-]{12}$/), index: int(0, 2147483647), moved: constant(true) }), exchange: object({ path: str(/\S/, { maxLength: 4096 }), count: int(0, 2147483647), completed: constant(true) }), list: object({ items: array(bookmarkRow, 100), truncated: bool }), item: object({ item: bookmarkRow }), removed: object({ item: bookmarkRow, removed: constant(true) }) };
const extensionRow = object({ id: str(/\S/, { maxLength: 256 }), name: str(null, { maxLength: 4096 }), version: str(null, { maxLength: 256 }), active: bool, userDisabled: bool, canEnable: bool, canDisable: bool, canRemove: bool });
const containerRow = object({ id: int(1, 4294967294), name: str(null, { maxLength: 200 }), icon: str(null, { maxLength: 64 }), color: str(null, { maxLength: 64 }) });
export const MANAGEMENT_ROWS = { extensions: { install: object({ id: extensionRow.properties.id, status: states(['installed','cancelled']) }), update: object({ id: extensionRow.properties.id, status: states(['updated','cancelled']) }), list: object({ items: array(extensionRow, 1024) }), enable: object({ id: extensionRow.properties.id, status: constant('enabled') }), disable: object({ id: extensionRow.properties.id, status: constant('disabled') }), remove: object({ id: extensionRow.properties.id, status: constant('removed') }) },
  containers: { list: object({ items: array(containerRow, 1024) }), create: object({ item: containerRow, status: constant('created') }), update: object({ item: containerRow, status: constant('updated') }), remove: object({ id: containerRow.properties.id, status: constant('removed') }) } };
const historyRow = object({ guid: str(/^[A-Za-z0-9_-]{12}$/), url: str(/[\s\S]/, { maxLength: 65536 }), title: str(null, { maxLength: 4096 }), lastVisited: str(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/) });
export const PASSWORD_UI_ROWS = {
  ...Object.fromEntries(["import", "export", "clear"].map(action => [action, object({ window: str(WINDOW_ID), status: constant(action === "import" ? "requested" : "completed") })])),
  unlock: object({ window: str(WINDOW_ID), unlocked: constant(true) }),
  settings: object({ window: str(WINDOW_ID), settings: object({ enabled: bool, autofill: bool, autoSubmit: bool, disableInPrivate: bool, insecure: bool,
  autoLock: { type: 'integer' }, verifyDays: { type: 'integer' },
  agentAccess: { type: ['string', 'null'], enum: ['always','while-unlocked','never',null] }, match: states(['domain','host']) }) })
};
export const PASSWORD_ROW = object({ count: int(0, Number.MAX_SAFE_INTEGER), primaryPassword: bool, locked: bool, excluded: array(object({ origin: str(/^https?:\/\//, { maxLength: 300 }) }), 200) });
export const HISTORY_ROWS = { search: object({ items: array(historyRow, 100), truncated: bool }), remove: object({ guid: str(/^[A-Za-z0-9_-]{12}$/), removed: constant(true) }) };
const permissionId = states(['geo', 'desktop-notification']);
const permissionState = states(['ask', 'allow', 'block']);
export const PERMISSIONS_ROW = object({ tab: str(TAB_ID), origin: str(/^https?:\/\/[^\s/@?#]+$/, { maxLength: 4096 }), private: bool,
  items: array(object({ id: permissionId, state: permissionState, defaultState: permissionState, scope: states(['default', 'temporary', 'session', 'persistent', 'policy', 'global']),
    explicit: bool, locked: bool, availableStates: array(permissionState, 3) }), 2) });
const bookmarkURL = str(/^https?:\/\/[^\s]+$/, { maxLength: 65536 });
const bookmarkTitle = str(null, { maxLength: 4096 });
const bookmarkGuid = str(/^[A-Za-z0-9_-]{12}$/);
const downloadsSummary = 'Firefox 다운로드 읽기만 수행. ID는 native 항목과 control 연결 수명에 한정. 다운로드 시작·취소·파일 삭제 없음. wait는 기본 10s/최대 15s 관찰만 종료. wait exit0은 succeeded 및 현재 stat exists=true일 때만; 그 외 종결은 exit2. stat 이후 파일 변화 가능';
// A schema-valued field (the `schema` command describes schemas): checked as an
// object only, so the contract does not have to describe itself.
const SCHEMA_VALUE = { type: 'object' };

const BUILD = nullable(str(/^[a-f0-9]{12}$/));
const ERROR_CODE = states(Object.keys(ERRORS));
const NO_PARAMS = object({});
const INSTANCE_STATE = states(['starting', 'ready', 'degraded', 'stopping']);
const PROFILE_NAME = nullable(str(null, { maxLength: 200 }));
const ID_SOURCE = states(['profile', 'data-path']);
// installation: a digest of the app payload's real path, the same for the
// app and the CLI inside it; two copies of one build differ here.
const appInfo = object({ version: nullable(str(null, { maxLength: 64 })), build: BUILD, installation: nullable(str(LOCATION)) });
const serviceInfo = object({
  control: states(['ready', 'stopping']),
  browser: states(['ready', 'starting', 'unavailable']),
  conversation: object({ state: states(['starting', 'ready', 'failed', 'stopping']), code: str(/^[a-z_]{1,40}$/) }, ['state']),
});
// pid: the service's process; browserPid: the browser parent that started it.
// launchId: set only on the instance an `app start` launched (that call's id).
const instanceSummary = object({
  instance: object({ id: str(INSTANCE_ID), pid: int(1), browserPid: nullable(int(1)), launchId: nullable(str(LAUNCH_ID)),
    startedAt: str(null, { maxLength: 40 }), protocolVersion: int(1), state: INSTANCE_STATE }),
  app: appInfo,
  // location: a digest of the profile folder's real path (`app start --profile-dir` compares it).
  profile: object({ id: str(PROFILE_ID), name: PROFILE_NAME, idSource: ID_SOURCE, location: nullable(str(LOCATION)) }),
  services: serviceInfo,
  clients: int(0, 1024),
});
const profileRow = object({ id: str(PROFILE_ID), name: PROFILE_NAME, idSource: ID_SOURCE, instanceId: str(INSTANCE_ID) });
// A browser window (windows list, open, focus, resize, fullscreen).
//   state     the widget's size state as Firefox reports it (windowState)
//   bounds    its outer frame (title bar and toolbars included, not the page's
//             area): screenX/screenY, outerWidth/outerHeight in CSS pixels of
//             the desktop; on macOS points from the primary screen's top left
//             (a screen left of or above it has negative coordinates). Seen,
//             never copied from a request.
//   fullScreen      Firefox's fullscreen flag (window.fullScreen): set when
//             fullscreen is asked, before the window got there, and also for
//             a page's fullscreen; while it differs from state the window is
//             on its way into or out of fullscreen
//   pageFullscreen  a page of the window is fullscreen (Element.requestFullscreen)
const COORD = int(-1000000, 1000000), EXTENT = int(0, 1000000);
const BOUNDS = object({ x: COORD, y: COORD, width: EXTENT, height: EXTENT });
const windowRow = object({ id: str(WINDOW_ID), private: bool, tabCount: int(0, 100000), focused: bool,
  lastFocused: bool, state: states(['normal', 'maximized', 'minimized', 'fullscreen']), bounds: BOUNDS, fullScreen: bool, pageFullscreen: bool });
const windowList = object({ instanceId: str(INSTANCE_ID), windows: array(windowRow, 256) });
const windowAnswer = object({ instanceId: str(INSTANCE_ID), window: windowRow });
// windows resize: a new frame (any of x, y, width, height; the others kept)
// or a size state, never both. The ranges are this contract's; Firefox and the
// OS may still keep the window otherwise (adjusted).
export const RESIZE_RANGE = Object.freeze({ x: [-100000, 100000], y: [-100000, 100000], width: [1, 100000], height: [1, 100000] });
export const SIZE_STATES = Object.freeze(['normal', 'minimized', 'maximized']);
const resizeParams = object({ window: str(WINDOW_ID), ...Object.fromEntries(Object.entries(RESIZE_RANGE).map(([key, [low, high]]) => [key, int(low, high)])),
  state: states([...SIZE_STATES]) }, ['window']);
// The window afterwards as seen; requested: what was asked (the same keys);
// changed: Firefox was asked (false: it already had that frame or state, and
// nothing was done); adjusted: each asked axis the window came out otherwise
// (its minimum size, the OS), empty for a size state, which succeeds only
// when reached.
const REQUESTED = anyOf(object(Object.fromEntries(Object.keys(RESIZE_RANGE).map(key => [key, COORD])), []), object({ state: states([...SIZE_STATES]) }));
const resizeAnswer = object({ instanceId: str(INSTANCE_ID), window: windowRow, changed: bool, requested: REQUESTED,
  adjusted: array(states(Object.keys(RESIZE_RANGE)), 4) });
// windows fullscreen: the window afterwards; changed false when it already had that value.
const fullscreenAnswer = object({ instanceId: str(INSTANCE_ID), window: windowRow, changed: bool });

// Tabs (tabs list/open/select/navigate/back/forward/reload/close). Every open tab of every
// finished browser window, normal and private, the AI's task tabs and internal
// pages included: none is left out, so an empty list means there is none.
//   owner     user, or ai for a tab a conversation's task opened (BesidePages)
//   page      web (http/https), blank (about:blank), internal (about:, chrome:,
//             resource:, moz-extension:, view-source:), file, error (a load
//             error or blocked page), other (data:, blob:, …)
//   pending   not loaded yet (restored or lazy): nothing was loaded to list it
//   document  the shown document; another value after a navigation
//   dialog    a dialog is open over the tab (beforeunload, alert, …)
//   muted     its sound is muted (the tab's sound indicator; read without loading a lazy tab)
//   navigation  the last navigation tabs open/navigate/back/forward/reload
//             asked for in this tab (null: none), linked to its load by
//             Firefox's own web progress:
//     cause     the command that asked for it: open, navigate, back, forward, reload
//     state     requested (asked, not seen starting) → started → committed
//               (its document is shown) → loaded; or final without success:
//               superseded (another navigation, or a newer request, replaced
//               it), stopped (it ended without finishing its document:
//               stopped, no content, a download, its beforeunload prompt
//               closed by a move to another window; no_effect: a back,
//               forward or reload Firefox did not act on), declined (a person
//               stayed on the page in its beforeunload dialog, or cancelled
//               sending a form again for a reload: repost), unknown (it could
//               not be followed)
//     kind      load (a new document), same_document (a fragment of the page
//               shown), initial (a tab opened on about:blank: its first document)
//     document  the document it committed (null until then)
//     errorPage its document is Firefox's error page for the load
//     reason    why it ended without success
//   history   what the toolbar's Back and Forward would do for this tab
//             (canGoBack, canGoForward: Firefox's own, with its rule that
//             skips entries nobody interacted with); null for a tab not
//             loaded (reading it would load the tab)
// url (at most 2048 characters, urlTruncated) and title (200) come from what
// the tab shows; nothing of them is kept or written anywhere by the app.
export const PAGE_KINDS = Object.freeze(['web', 'blank', 'internal', 'file', 'error', 'other']);
export const NAVIGATION_STATES = Object.freeze(['requested', 'started', 'committed', 'loaded', 'superseded', 'stopped', 'declined', 'unknown']);
export const NAVIGATION_REASONS = Object.freeze(['other_navigation', 'newer_request', 'aborted', 'no_document', 'failed', 'beforeunload', 'prompt_aborted', 'unobservable',
  'no_effect', 'repost']);
export const NAVIGATION_CAUSES = Object.freeze(['open', 'navigate', 'back', 'forward', 'reload']);
const NAVIGATION_ROW = object({ id: str(NAVIGATION_ID), cause: states([...NAVIGATION_CAUSES]), state: states([...NAVIGATION_STATES]), kind: states(['load', 'same_document', 'initial']),
  document: nullable(str(DOCUMENT_ID)), errorPage: bool, reason: maybe(states([...NAVIGATION_REASONS])) });
const tabRow = object({ id: str(TAB_ID), windowId: str(WINDOW_ID), index: int(0, 100000), selected: bool, pinned: bool, hidden: bool, private: bool,
  owner: states(['user', 'ai']), page: states([...PAGE_KINDS]), url: str(null, { maxLength: 2048 }), urlTruncated: bool, title: str(null, { maxLength: 200 }),
  loading: bool, pending: bool, document: nullable(str(DOCUMENT_ID)), dialog: bool, muted: bool, navigation: maybe(NAVIGATION_ROW),
  history: maybe(object({ canGoBack: bool, canGoForward: bool })) });
// total: tabs that matched; truncated: the answer stopped at its size bound (TABS_LIST_BYTES), so `tabs` has fewer.
// Closed tabs (tabs closed, tabs reopen): one window's entries in SessionStore's
// list of closed tabs (History > Recently Closed Tabs; its own tabs and those of
// its closed tab groups, most recently closed first), read from that list and
// nothing else. Only what names and describes an entry leaves the app: never
// its form data, scroll, storage, typed text or other session state.
//   id        CLOSED_TAB_ID: names this entry while it is in the list
//   index     the tab's position (Firefox's tab index) when it was closed
//   pinned    it was pinned (a reopen pins it again)
//   group     it was closed with its tab group (a closed group's tab)
//   url, urlTruncated, title, page: the page it showed (its current history
//             entry) and its tab's label then, bounded as in tabs list
//   closedAt  when it was closed (null when SessionStore has no time for it)
const closedTabRow = object({ id: str(CLOSED_TAB_ID), windowId: str(WINDOW_ID), index: int(0, 100000), pinned: bool, private: bool, group: bool,
  page: states([...PAGE_KINDS]), url: str(null, { maxLength: 2048 }), urlTruncated: bool, title: str(null, { maxLength: 200 }), closedAt: nullable(str(null, { maxLength: 40 })) });
// Tab groups (groups list/create/update/remove): one window's open tab groups as
// its tab strip shows them (gBrowser.tabGroups), never saved or closed groups.
// Only what names and describes a group leaves the app: no tab URL, title or
// session state (tabs list has those, by tab id).
//   id        GROUP_ID: this group element while it is open
//   index     the tabs list position of its first tab
//   label     its name as typed (at most 200 characters, labelTruncated;
//             control characters read as spaces); "" is Firefox's default name
//   color     one of Firefox 157's group colors (MozTabbrowserTabGroupMenu.COLORS);
//             null for a value Firefox 157 does not list (never guessed)
//   collapsed its tabs are folded under its label (a selected tab in it stays shown)
//   active    it holds its window's selected tab
//   owner     user, or ai for the live tab group of a conversation's task
//             (BesidePages): shown, never changed here
//   tabs      its tabs' ids in tab strip order (at most 1024: tabsTruncated);
//             tabCount counts them all
export const GROUP_COLORS = Object.freeze(['blue', 'purple', 'cyan', 'orange', 'yellow', 'pink', 'green', 'gray', 'red']);
export const GROUP_LIMITS = Object.freeze({ label: 200, members: 1024, rows: 256, tabs: 256 });
// A label a request sets: what the group editor's name field takes, without control characters.
export const GROUP_LABEL = /^[^\u0000-\u001f\u007f]*$/;
const groupRow = object({ id: str(GROUP_ID), windowId: str(WINDOW_ID), index: int(0, 100000), label: str(null, { maxLength: GROUP_LIMITS.label }), labelTruncated: bool,
  color: maybe(states([...GROUP_COLORS])), collapsed: bool, active: bool, owner: states(['user', 'ai']), tabs: array(str(TAB_ID), GROUP_LIMITS.members),
  tabCount: int(1, 100000), tabsTruncated: bool });
// Page reads (page text, page snapshot) of one tab the request names: the
// rendered DOM of the document it shows now (BesidePages.controlRead, the
// reading policy of the AI's page reads), not the OS accessibility tree.
//   document  that document (the tab row's document); url, title its own
//   loading   Firefox is loading a document in the tab (this one, or a next
//             one not shown yet)
//   text      its visible text, one line per text node (textTruncated: it
//             stopped at a bound)
//   frames    its visible HTTP(S) frames read, breadth first (frame: 1…, parent:
//             the document it is in, 0 the tab's), each with its own document,
//             url, title and text
//   skippedFrames  frames found and not answered: limit (past the frame or
//             byte bound), notWeb (not an HTTP(S) web document: about:blank,
//             srcdoc, data:, the PDF viewer), changed (navigated or removed
//             while read), failed (no answer in time, or none at all)
//   truncated, cut  a bound was reached (cut: which: text characters of a
//             document, nodes walked, elements, options of a select, frames,
//             bytes of the answer, time)
//   scope     what is read and what never is
// page snapshot adds:
//   snapshot  SNAPSHOT_ID: this read's references, kept by the app
//   elements  its controls (links, buttons, fields, selects; never a password,
//             file or hidden field) in document order, each with a ref
//             (ELEMENT_REF), its frame (0: the tab's document), role, type,
//             name (from its label, never its value) and a select's options
// Every string is bounded (PAGE_LIMITS) and so is the whole answer: its
// JSON, UTF-8, at most PAGE_LIMITS.bytes (the CLI adds only its envelope).
export const PAGE_LIMITS = Object.freeze({ bytes: 384 * 1024, text: 100000, elements: 1000, frames: 16, options: 100, optionValue: 1000, name: 200, title: 200, url: 2048,
  snapshots: 64, snapshotsPerTab: 8, timeout: 8000 });
export const PAGE_CUTS = Object.freeze(['text', 'nodes', 'elements', 'options', 'frames', 'bytes', 'time']);
const PAGE_URL = str(null, { maxLength: PAGE_LIMITS.url }), PAGE_TITLE = str(null, { maxLength: PAGE_LIMITS.title }), PAGE_TEXT = str(null, { maxLength: PAGE_LIMITS.text });
const FRAME_INDEX = int(0, PAGE_LIMITS.frames);
const pageFrame = object({ frame: int(1, PAGE_LIMITS.frames), parent: FRAME_INDEX, document: str(DOCUMENT_ID), url: PAGE_URL, urlTruncated: bool, title: PAGE_TITLE,
  text: PAGE_TEXT, textTruncated: bool });
const pageOption = object({ value: str(null, { maxLength: PAGE_LIMITS.optionValue }), label: str(null, { maxLength: 200 }), disabled: bool });
const pageElement = object({ ref: str(ELEMENT_REF), frame: FRAME_INDEX, role: str(null, { maxLength: 64 }), type: str(null, { maxLength: 64 }), name: str(null, { maxLength: PAGE_LIMITS.name }),
  scrollable: constant(true), options: array(pageOption, PAGE_LIMITS.options), optionsTruncated: bool }, ['ref', 'frame', 'role', 'name']);
const SKIPPED = int(0, 100000);
const pageFields = { tab: str(TAB_ID), document: str(DOCUMENT_ID), url: PAGE_URL, urlTruncated: bool, title: PAGE_TITLE, loading: bool, text: PAGE_TEXT, textTruncated: bool,
  truncated: bool, cut: array(states([...PAGE_CUTS]), PAGE_CUTS.length), frames: array(pageFrame, PAGE_LIMITS.frames),
  skippedFrames: object({ limit: SKIPPED, notWeb: SKIPPED, changed: SKIPPED, failed: SKIPPED }), scope: str(null, { maxLength: 1000 }) };
const pageText = object(pageFields);
const pageSnapshot = object({ ...pageFields, snapshot: str(SNAPSHOT_ID), elements: array(pageElement, PAGE_LIMITS.elements) });
export const PAGE_ACTION_LIMIT = 2000;
const pageTarget = { tab: str(TAB_ID), snapshot: str(SNAPSHOT_ID), ref: str(ELEMENT_REF) };
const pageAction = object({ ...pageTarget, action: states(['click', 'fill', 'select']), frame: FRAME_INDEX, document: str(DOCUMENT_ID),
  status: states(['dispatched', 'matched', 'adjusted', 'rejected']), changed: nullable(bool),
  events: object({ input: int(0, 1000), change: int(0, 1000), click: int(0, 1000) }),
  after: states(['same', 'document_changed', 'frame_changed', 'element_gone', 'tab_closed', 'deadline']) });
const pageFind = object({ tab: str(TAB_ID), document: str(DOCUMENT_ID), mode: states(['start', 'next', 'previous', 'clear']),
  status: states(['found', 'not_found', 'wrapped', 'pending', 'cleared']), matchDocument: nullable(str(DOCUMENT_ID)), highlight: bool,
  count: object({ status: states(['complete', 'limited', 'pending', 'disabled']), total: nullable(int(0, 640000)),
    current: nullable(int(0, 640000)), limit: nullable(int(0, 10000)) }) });
export const PAGE_SCROLL_LIMIT = 10000000;
const scrollNumber = bound => ({ type: 'number', minimum: -bound, maximum: bound });
const scrollAxes = { x: scrollNumber(PAGE_SCROLL_LIMIT), y: scrollNumber(PAGE_SCROLL_LIMIT), mode: states(['by', 'to']) };
const scrollParams = anyOf(...[
  [{ tab: str(TAB_ID), document: str(DOCUMENT_ID) }, ['tab']],
  [pageTarget, ['tab', 'snapshot', 'ref']],
].flatMap(([target, required]) => ['x', 'y'].map(axis => object({ ...target, ...scrollAxes }, [...required, axis]))));
const scrollPosition = object({ x: scrollNumber(1000000000), y: scrollNumber(1000000000) });
const pageScroll = object({ tab: str(TAB_ID), document: str(DOCUMENT_ID), target: states(['viewport', 'element']), mode: states(['by', 'to']),
  snapshot: str(SNAPSHOT_ID), ref: str(ELEMENT_REF), before: scrollPosition, after: scrollPosition, changed: bool },
  ['tab', 'document', 'target', 'mode', 'before', 'after', 'changed']);
export const PAGE_WAIT = Object.freeze({ timeout: 5000, max: 15000, concurrent: 8 });
const READY = states(['interactive', 'complete']);
const ELEMENT_STATE = states(['visible', 'hidden', 'enabled', 'disabled']);
const WAIT_TIMEOUT = int(1, PAGE_WAIT.max);
const waitParams = anyOf(object({ tab: str(TAB_ID), ready: READY, timeout: WAIT_TIMEOUT }, ['tab', 'ready']),
  object({ ...pageTarget, state: ELEMENT_STATE, timeout: WAIT_TIMEOUT }, ['tab', 'snapshot', 'ref', 'state']));
const waitFields = { tab: str(TAB_ID), document: str(DOCUMENT_ID), matched: constant(true), elapsedMs: int(0, PAGE_WAIT.max) };
const waitReady = { ...waitFields, state: READY };
const waitElement = { ...waitFields, snapshot: str(SNAPSHOT_ID), ref: str(ELEMENT_REF), state: ELEMENT_STATE };
const pageWait = anyOf(object(waitReady), object(waitElement));
const waitAnswer = anyOf(...[waitReady, waitElement].map(fields => object({ instanceId: str(INSTANCE_ID), ...fields })));
// The parent's rows, checked again by the broker's adapter (src/control/browser.mjs).
export const BROWSING_ROWS = Object.freeze({ window: windowRow, tab: tabRow, closedTab: closedTabRow, group: groupRow, pageText, pageSnapshot, pageAction, pageFind, pageScroll, pageWait, pageScreenshot: object(screenshotFields), pagePrint: object(printFields), pageSave: object(saveFields), pagePDF: object(pdfFields) });
const tabList = object({ instanceId: str(INSTANCE_ID), tabs: array(tabRow, 4096), total: int(0, 100000), truncated: bool });
// total: entries the window has; truncated: the answer stopped at its bound (rows or bytes).
const closedList = object({ instanceId: str(INSTANCE_ID), windowId: str(WINDOW_ID), closedTabs: array(closedTabRow, 256), total: int(0, 100000), truncated: bool });
// tabs reopen: the reopened tab (a new tab id; SessionStore selects it in its
// window), the entry it came from as it was listed, and how far SessionStore's
// restore of it was seen: waiting (not applied yet), restoring (its history
// and tab state applied, SSTabRestoring; its page may still load), restored
// (SessionStore finished restoring its content, SSTabRestored). The page's own
// load is the tab row's (loading, document).
const reopenAnswer = object({ instanceId: str(INSTANCE_ID), tab: tabRow, closedTab: closedTabRow, restore: states(['waiting', 'restoring', 'restored']) });
const tabAnswer = object({ instanceId: str(INSTANCE_ID), tab: tabRow });
// tabs navigate/back/forward/reload: the tab once the request was made, and the document it showed before.
const navigated = object({ instanceId: str(INSTANCE_ID), tab: tabRow, previousDocument: nullable(str(DOCUMENT_ID)) });
const URL_PARAM = str(null, { maxLength: 4096 });
// What a tabs open/navigate/back/forward/reload call waited for: none (the request only), commit
// (the tab shows a new document) or load (that document finished loading).
const WAITS = ['none', 'commit', 'load'];
// navigation: the one this request started (the tab row's may be a later one by then).
const tabWait = extra => object({ instanceId: str(INSTANCE_ID), tab: tabRow, navigation: maybe(NAVIGATION_ROW), ...extra, wait: states(WAITS),
  reached: states(['requested', 'committed', 'loaded']) });
// tabs move: where the tab was (its window and position before), and whether
// that window is closing because the tab was its last (Firefox closes it).
const moveAnswer = object({ instanceId: str(INSTANCE_ID), tab: tabRow, from: object({ windowId: str(WINDOW_ID), index: int(0, 100000) }), sourceWindowClosed: bool });
// tabs duplicate: the copy (a new tab id), the source as it is now (null if it
// closed meanwhile), and how far SessionStore's restore of the copy was seen:
// waiting (its state not applied yet), restoring (applied; its page may still
// load), restored (SessionStore's SSTabRestored: loaded).
const duplicateAnswer = object({ instanceId: str(INSTANCE_ID), tab: tabRow, source: maybe(tabRow), restore: states(['waiting', 'restoring', 'restored']) });
// tabs pin / tabs mute: the tab afterwards; changed false when it already had that value.
const setAnswer = object({ instanceId: str(INSTANCE_ID), tab: tabRow, changed: bool });
// total: the window's open groups; truncated: the answer stopped at its bound (rows or bytes).
const groupList = object({ instanceId: str(INSTANCE_ID), windowId: str(WINDOW_ID), groups: array(groupRow, GROUP_LIMITS.rows), total: int(0, 100000), truncated: bool });
const TAB_IDS = array(str(TAB_ID), GROUP_LIMITS.tabs);
const GROUP_LABEL_PARAM = str(GROUP_LABEL, { maxLength: GROUP_LIMITS.label });
// A group a request took tabs from (create, update --add: Firefox moves a tab
// out of the group it was in); removed: its last tab left, so Firefox removed it.
const sourceGroups = array(object({ id: str(GROUP_ID), removed: bool }), GROUP_LIMITS.tabs);
const groupCreated = object({ instanceId: str(INSTANCE_ID), group: groupRow, sourceGroups });
// groups update: the group afterwards (null and removed when its last tabs
// were removed: Firefox removes an empty group); changed: what was changed
// (a value it already had, a tab already in it or one not in it to remove is no change).
export const GROUP_FIELDS = Object.freeze(['label', 'color', 'collapsed', 'add', 'remove']);
const groupUpdated = object({ instanceId: str(INSTANCE_ID), group: maybe(groupRow), removed: bool, changed: array(states([...GROUP_FIELDS]), GROUP_FIELDS.length), sourceGroups });
// groups remove --mode ungroup: the group's tabs, still open and in no group, in their order.
const ungrouped = object({ instanceId: str(INSTANCE_ID), mode: constant('ungroup'), group: str(GROUP_ID), tabs: array(str(TAB_ID), GROUP_LIMITS.members),
  tabCount: int(1, 100000), tabsTruncated: bool });

const errorSchema = object({ code: str(/^[a-z_]{1,40}$/), message: str(null, { maxLength: 1000 }), retryable: bool,
  details: { type: 'object' } }, ['code', 'message', 'retryable']);

// Long-running operations (operations list/inspect/wait/cancel). One instance's
// broker owns them, in memory only. `version` grows with every change, so of
// two reports of one operation the higher version is the later state.
//   accepted              the app has it; nothing has been done yet (cancellable)
//   running               in progress (`step` says where)
//   interaction_required  waiting for a person in the app (a dialog is open)
//   succeeded | failed | cancelled   final
//   unknown               final: the app lost track (its browser went away
//                         mid-way); the effect may or may not have happened
export const OPERATION_STATES = Object.freeze(['accepted', 'running', 'interaction_required', 'succeeded', 'failed', 'cancelled', 'unknown']);
export const FINAL_STATES = Object.freeze(['succeeded', 'failed', 'cancelled', 'unknown']);
// app.quit steps: requested (sent to the browser) -> asking (quit-application-requested:
// the browser's own quit checks) -> closing (windows asked to close: unload
// prompts) -> quitting (granted; cannot be taken back). prompt: a dialog opened
// during asking or closing. declined (a person said no), refused (the browser
// said no without asking anyone), failed, lost (the browser went away first).
export const QUIT_STEPS = Object.freeze(['requested', 'asking', 'prompt', 'closing', 'quitting', 'declined', 'refused', 'failed', 'lost']);
// window.close and tab.close steps: requested (sent to the browser; a close
// waits there until the closes before it ended) -> closing (Firefox's own close
// checks run: beforeunload, the many-tabs warning) -> closed (succeeded).
// prompt: a dialog opened meanwhile. declined (a person said no), refused (no
// without asking anyone), gone (the target had closed before its turn),
// changed (group.close: the group's tabs or owner changed while its checks
// waited, or before its turn: a tab joined, left, closed or moved; nothing was closed),
// moved (the tab, also its window's last tab, or for a window that stayed a
// tab whose prompt was open, went to another window meanwhile: nothing was
// closed; its error says moved or prompt_aborted), partial (group.close:
// Firefox's close ran and closed some of the group's tabs, not all; its error,
// outcome_unknown, names them with their counts; a large group's only in part), failed, lost (the browser went away first).
export const CLOSE_STEPS = Object.freeze(['requested', 'closing', 'prompt', 'closed', 'declined', 'refused', 'gone', 'moved', 'changed', 'partial', 'failed', 'lost']);
export const OPERATION_KINDS = Object.freeze(['app.quit', 'app.restart', 'window.close', 'tab.close', 'group.close']);
export const OPERATION = object({ id: str(OPERATION_ID), instanceId: str(INSTANCE_ID), kind: states([...OPERATION_KINDS]),
  state: states([...OPERATION_STATES]), step: states([...new Set([...QUIT_STEPS, ...CLOSE_STEPS])]), cancellable: bool, version: int(1),
  createdAt: str(null, { maxLength: 40 }), updatedAt: str(null, { maxLength: 40 }), error: maybe(errorSchema),
  // What a close operation closes (absent for app.quit).
  target: anyOf(object({ window: str(WINDOW_ID) }), object({ tab: str(TAB_ID) }), object({ group: str(GROUP_ID) })) },
['id', 'instanceId', 'kind', 'state', 'step', 'cancellable', 'version', 'createdAt', 'updatedAt', 'error']);

// Events (events subscribe). Each carries the full current metadata of what
// changed, so applying one that the snapshot already reflects is harmless.
// Window events have no focus, URL, title or page content.
const CURSOR_VALUE = str(CURSOR);
const TOPIC = states([...EVENT_TOPICS]);
const eventWindow = object({ id: str(WINDOW_ID), private: bool, tabCount: int(0, 100000), state: windowRow.properties.state });
const appState = object({ state: INSTANCE_STATE, services: serviceInfo });
export const EVENT_DATA = Object.freeze({
  'app.state': appState,
  'window.opened': object({ window: eventWindow }),
  // changes: how many observed changes of this window were merged into this one event.
  'window.changed': object({ window: eventWindow, changes: int(1, 100000) }),
  'window.closed': object({ window: object({ id: str(WINDOW_ID), private: bool }) }),
  // Events that were not delivered to the log: the subscriber's state may be off.
  'events.lost': object({ reason: states(['invalid_event', 'browser_queue', 'watch_failed']), count: int(1) }, ['reason']),
  // Every change of an operation of this instance, with its full current state.
  'operation.changed': object({ operation: OPERATION }),
});
const EVENT_TOPIC = { 'app.state': 'app', 'window.opened': 'window', 'window.changed': 'window', 'window.closed': 'window', 'events.lost': 'stream',
  'operation.changed': 'operations' };
export const eventTopic = name => EVENT_TOPIC[name];
const eventFields = { instanceId: str(INSTANCE_ID), seq: int(1), cursor: CURSOR_VALUE, at: str(null, { maxLength: 40 }) };
const eventOf = (name, extra = {}) => object({ ...extra, ...eventFields, topic: constant(EVENT_TOPIC[name]), name: constant(name), data: EVENT_DATA[name] });
export const EVENT = anyOf(...Object.keys(EVENT_DATA).map(name => eventOf(name)));
const subscribed = object({ instanceId: str(INSTANCE_ID), profileId: str(PROFILE_ID), cursor: CURSOR_VALUE, resumed: bool,
  topics: array(TOPIC, EVENT_TOPICS.length),
  // Present when the subscription starts fresh (no cursor): the state at `cursor`.
  snapshot: anyOf({ type: 'null' }, object({ app: appState, windows: array(eventWindow, 256), operations: array(OPERATION, OPERATION_LIMITS.kept) })),
  retention: object({ events: int(1), ms: int(1) }) });

// A CLI failure's error: always one of this CLI's codes.
const cliError = object({ ...errorSchema.properties, code: ERROR_CODE }, errorSchema.required);
// `beside events subscribe --stream`: one JSON object per line. First line
// `subscribed` (or a single `error` line when it could not start), then
// `event` lines, last an `end` line with the cursor to continue from.
const STREAM_LINES = {
  subscribed: object({ type: constant('subscribed'), command: constant('events.subscribe'), ...subscribed.properties }, ['type', 'command', ...subscribed.required]),
  event: anyOf(...Object.keys(EVENT_DATA).map(name => eventOf(name, { type: constant('event') }))),
  end: object({ type: constant('end'), cursor: CURSOR_VALUE, error: cliError }),
  error: object({ type: constant('error'), error: cliError }),
};

const commandRow = object({ name: str(null, { maxLength: 128 }), cli: str(null, { maxLength: 128 }), domain: str(/^D\d\d$/),
  status: states(['available', 'not_implemented']), scope: states(['local', 'each-instance', 'instance']), method: str(null, { maxLength: 64 }),
  effect: states(['none', 'app-lifecycle', 'operation', 'browser', 'conversation']), idempotent: bool, output: object({ json: bool, stream: bool }), stage: str(null, { maxLength: 40 }),
  summary: str(null, { maxLength: 400 }) }, ['name', 'cli', 'domain', 'status']);
const capabilityList = object({
  protocol: constant(PROTOCOL), protocolVersion: int(1), supportedVersions: array(int(1), 16),
  platform: object({ os: str(null, { maxLength: 40 }), checked: bool }),
  profiles: object({ scope: constant('running-instances') }),
  features: object({ events: bool, operations: bool, streaming: bool }),
  commands: array(commandRow),
  domains: array(object({ id: str(/^D\d\d$/), title: str(null, { maxLength: 200 }),
    available: array(str(null, { maxLength: 128 })), notImplemented: array(str(null, { maxLength: 128 })) }), 64),
});
const protocolDocument = object({ protocol: constant(PROTOCOL), protocolVersion: int(1), supportedVersions: array(int(1), 16), frameLimit: int(1),
  responseFrameLimit: int(1), transport: str(), frames: SCHEMA_VALUE, requestIds: str(), events: SCHEMA_VALUE, operations: SCHEMA_VALUE, lifecycle: SCHEMA_VALUE,
  browsing: SCHEMA_VALUE,
  errors: { type: 'object' }, cli: SCHEMA_VALUE });
const commandDocument = object({ command: commandRow, wire: { type: ['object', 'null'] }, cli: { type: ['object', 'null'] } });

// What the CLI adds: which instance answered, or that its own registry did.
const fromSource = schema => object({ source: states(['app', 'cli']), instanceId: str(INSTANCE_ID), ...schema.properties }, ['source', ...schema.required]);
// buildMatchesCli / appMatchesCli: the same build / the very app this CLI is part of (null in a source checkout).
const statusRow = object({ instanceId: str(INSTANCE_ID), profileId: str(PROFILE_ID), profileName: PROFILE_NAME, pid: int(1), browserPid: nullable(int(1)),
  launchId: nullable(str(LAUNCH_ID)), state: INSTANCE_STATE, startedAt: str(null, { maxLength: 40 }), protocolVersion: int(1), app: appInfo,
  services: serviceInfo, buildMatchesCli: { type: ['boolean', 'null'] }, appMatchesCli: { type: ['boolean', 'null'] } });
// A record found but not answering (crashed, refused, another version): never trusted, only reported.
const unavailableRow = object({ instanceId: str(INSTANCE_ID), profileId: str(PROFILE_ID), code: ERROR_CODE });
const gathered = { instances: array(statusRow), unavailable: array(unavailableRow), ignoredRecords: int(0) };

// `beside app start`: started (this call or a concurrent one launched it, and
// it answered the control handshake) or running (nothing was launched).
const startResult = object({ outcome: states(['started', 'running']), startedBy: maybe(states(['this', 'other'])), launchId: maybe(str(LAUNCH_ID)),
  app: object({ bundle: str(null, { maxLength: 4096 }), installation: str(LOCATION) }), profile: states(['default', 'directory', 'id']),
  instances: array(statusRow, 64) });
// `beside app quit` and `operations wait`: printed only when the operation
// succeeded. `operation` is its last state as the app reported it; `state` the
// outcome. A quit's success is determined by this client (determinedBy), which
// saw the app grant the quit and then its service and browser processes end
// (exited): an app cannot report its own exit.
const waitResult = object({ operation: OPERATION, state: constant('succeeded'), determinedBy: states(['app', 'client']), exited: { type: ['boolean', 'null'] } });
const operationParams = object({ id: str(OPERATION_ID) });
const operationList = object({ instanceId: str(INSTANCE_ID), operations: array(OPERATION, OPERATION_LIMITS.kept) });
const operationAnswer = object({ operation: OPERATION });
const closeAnswer = object({ operation: OPERATION, joined: bool });

// Implemented commands. `method` is the wire method the CLI calls; `scope`:
// local (CLI only), each-instance (CLI asks every running instance), instance
// (exactly one instance, chosen by --instance/--profile or by being the only one).
export const SEARCH_ENGINES_RESULT = object({ engines: array(object({ id: str(null, { minLength: 1, maxLength: 256 }), name: str(null, { maxLength: 256 }) }), 256), defaultId: { type: ['string', 'null'], maxLength: 256 }, changed: bool });
export const BATCH_UI = object({ window: str(WINDOW_ID), open: bool, mode: states(['side','full']), width: int(300,800), delivery: states(['observed','requested']) });
export const TRANSLATE_RESULT = object({tab:str(TAB_ID),delivery:states(['observed','requested']),state:states(['original','translating','engine-ready','failed']),from:{type:['string','null'],maxLength:64},to:{type:['string','null'],maxLength:64},engineReady:bool,visibleChange:bool,completed:constant(false)});
export const BATCH_READER = object({ tab: str(TAB_ID), supported: bool, active: bool, delivery: states(['observed','requested']) });
export const BATCH_SITE_LIST = object({ scope: constant('base-domain-all-containers'), sites: array(object({site:str(null,{minLength:1,maxLength:253}),usage:int(),cookies:int(),persisted:bool}),512) });
export const BATCH_SITE_CLEAR = object({ scope: constant('base-domain-all-containers'), site: str(null,{minLength:1,maxLength:253}), cleared: constant(true) });
const batchAnswer = schema => object({instanceId:str(INSTANCE_ID),...schema.properties});
export const NETWORK_RESULT = object({ values: object({ mode: { type: ['string', 'null'] }, http: { type: ['string', 'null'], maxLength: 4096 }, httpPort: { type: ['integer', 'null'], minimum: 0, maximum: 65535 }, ssl: { type: ['string', 'null'], maxLength: 4096 }, sslPort: { type: ['integer', 'null'], minimum: 0, maximum: 65535 }, socks: { type: ['string', 'null'], maxLength: 4096 }, socksPort: { type: ['integer', 'null'], minimum: 0, maximum: 65535 }, socksVersion: { type: ['integer', 'null'] }, bypass: { type: ['string', 'null'], maxLength: 4096 }, pac: { type: ['string', 'null'], maxLength: 4096 } }), locked: array(str(), 10), shared: bool, changed: array(str(), 10) });
const NETWORK_PARAMS = { mode: states(['direct', 'manual', 'pac', 'auto', 'system']), http: str(null, { maxLength: 253 }), httpPort: { type: 'integer', minimum: 0, maximum: 65535 }, ssl: str(null, { maxLength: 253 }), sslPort: { type: 'integer', minimum: 0, maximum: 65535 }, socks: str(null, { maxLength: 253 }), socksPort: { type: 'integer', minimum: 0, maximum: 65535 }, socksVersion: { type: 'integer', enum: [4, 5] }, bypass: str(null, { maxLength: 4096 }), pac: str(null, { maxLength: 4096 }) };
export const DIALOG_RESULT = object({tab:str(TAB_ID),dialog:{type:['string','null'],maxLength:128},type:{type:['string','null'],enum:['alert','confirm','prompt',null]},status:states(['none','open','closed']),accepted:{type:['boolean','null']}});
const AVAILABLE = [
  {name:'page.dialog',method:'page.dialog',cli:['page','dialog'],domain:'D05',scope:'instance',effect:'browser',replay:true,idempotent:false,args:['tab'],optionalArgs:['action','dialog','value'],timeout:6000,
    params:object({tab:str(TAB_ID),action:states(['status','accept','cancel']),dialog:str(null,{minLength:1,maxLength:128}),value:str(null,{maxLength:4096})},['tab']),wireResult:batchAnswer(DIALOG_RESULT),cliResult:batchAnswer(DIALOG_RESULT),summary:'선택한 HTTP(S) 탭의 최상위 alert/confirm/prompt status 또는 accept/cancel <dialog ID> [value]. native 닫힘 관찰, 페이지 JS 재개 ACK 아님'},
  {name:'page.translate',method:'page.translate',cli:['page','translate'],domain:'D06',scope:'instance',effect:'browser',replay:true,idempotent:false,args:['tab'],optionalArgs:['action'],options:['from','to'],timeout:6000,
    params:{anyOf:[object({tab:str(TAB_ID),action:states(['status','restore'])},['tab','action']),object({tab:str(TAB_ID),action:constant('translate'),from:str(null,{pattern:'^[A-Za-z0-9-]{1,64}$'}),to:str(null,{pattern:'^[A-Za-z0-9-]{1,64}$'})})]},wireResult:batchAnswer(TRANSLATE_RESULT),cliResult:batchAnswer(TRANSLATE_RESULT),summary:'명시 HTTP(S) HTML 탭 status/translate --from <tag> --to <tag>/restore. 번역은 native 모델·WASM 다운로드 및 기존 상태에 따른 reload 가능; restore는 reload. translating은 엔진/모델 준비 중. 응답은 접수 시점 상태이며 새 요청 완료·실패가 아님; 이후 status 확인'},
  { name:'ui.panel',method:'ui.panel',cli:['ui','panel'],domain:'D16',scope:'instance',effect:'browser',replay:true,idempotent:false,args:['window'],optionalArgs:['action'],options:['width'],timeout:6000,
    params:object({window:str(WINDOW_ID),open:bool,mode:states(['side','full']),width:int(300,800)},['window']),wireResult:batchAnswer(BATCH_UI),cliResult:batchAnswer(BATCH_UI),summary:'지정 창 패널 상태·open/close/side/full 및 --width 300..800(실제 폭은 창에 맞춰 제한)' },
  { name:'ui.conversation',method:'ui.conversation',cli:['ui','conversation'],domain:'D16',scope:'instance',effect:'browser',replay:true,idempotent:false,args:['window','view'],optionalArgs:['id'],timeout:6000,
    params:object({window:str(WINDOW_ID),view:states(['session','history','new','settings']),id:str(null,{pattern:'^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$'})},['window','view']),wireResult:batchAnswer(BATCH_UI),cliResult:batchAnswer(BATCH_UI),summary:'기존 대화 화면에 session <id>/history/new/settings 요청(로드 완료 ACK 아님)' },
  { name:'page.reader',method:'page.reader',cli:['page','reader'],domain:'D06',scope:'instance',effect:'browser',replay:true,idempotent:false,args:['tab'],optionalArgs:['action'],timeout:6000,
    params:object({tab:str(TAB_ID),action:states(['status','on','off','toggle'])},['tab']),wireResult:batchAnswer(BATCH_READER),cliResult:batchAnswer(BATCH_READER),summary:'지정 탭 읽기 모드 status/on/off/toggle. 전환은 native 요청 접수, active는 요청 전 관찰' },
  ...['list','clear'].map(action=>({name:'site-data.'+action,method:'site-data.'+action,cli:['site-data',action],domain:'D13',scope:'instance',effect:action==='list'?'none':'browser',replay:action==='clear',idempotent:false,args:action==='clear'?['site']:[],timeout:16000,
    params:action==='clear'?object({site:str(null,{minLength:1,maxLength:253})}):NO_PARAMS,wireResult:batchAnswer(action==='list'?BATCH_SITE_LIST:BATCH_SITE_CLEAR),cliResult:batchAnswer(action==='list'?BATCH_SITE_LIST:BATCH_SITE_CLEAR),summary:action==='list'?'Firefox 사이트별 용량·쿠키 수(값 제외). 512개 또는 64KiB 초과 시 목록 전체 거절':'목록의 정확 base-domain key 쿠키·저장공간·캐시 삭제. 모든 container/partition, 정확 origin 단위 아님'})),
  ...['get', 'set'].map(action => ({ name: 'network.' + action, method: 'network.' + action, cli: ['network', action], domain: 'D13', scope: 'instance',
    params: action === 'get' ? NO_PARAMS : { anyOf: Object.keys(NETWORK_PARAMS).map(key => ({ ...object(NETWORK_PARAMS), required: [key] })) }, options: action === 'set' ? Object.keys(NETWORK_PARAMS).map(key => key.replace(/[A-Z]/g, letter => '-' + letter.toLowerCase())) : [],
    effect: action === 'get' ? 'none' : 'browser', replay: action === 'set', idempotent: false, timeout: 6000,
    wireResult: object({ instanceId: str(INSTANCE_ID), ...NETWORK_RESULT.properties }), cliResult: object({ instanceId: str(INSTANCE_ID), ...NETWORK_RESULT.properties }),
    summary: 'Firefox 연결 설정의 허용 프록시 필드 조회/변경. PAC·auto는 브라우저 네트워크 동작을 유발할 수 있습니다.' })),
  ...['add', 'remove'].map(action => ({ name: 'search-engines.' + action, method: 'search-engines.' + action, cli: ['search-engines', action], domain: 'D11', scope: 'instance',
    params: action === 'add' ? object({ name: str(null, { minLength: 1, maxLength: 256 }), template: str(null, { minLength: 1, maxLength: 4096 }) }) : object({ id: str(null, { minLength: 1, maxLength: 256 }) }),
    args: action === 'add' ? ['name', 'template'] : ['id'], effect: 'browser', replay: true, idempotent: false, timeout: 6000,
    wireResult: object({ instanceId: str(INSTANCE_ID), ...SEARCH_ENGINES_RESULT.properties }), cliResult: object({ instanceId: str(INSTANCE_ID), ...SEARCH_ENGINES_RESULT.properties }),
    summary: action === 'add' ? 'HTTP(S) %s 템플릿으로 native 사용자 검색엔진 등록' : '정확 native ID 제거. 기본/비공개 기본/마지막/확장 엔진 제외' })),

  ...['list', 'default'].map(action => ({ name: `search-engines.${action}`, method: `search-engines.${action}`, cli: ['search-engines', action], domain: 'D11', scope: 'instance',
    params: action === 'list' ? NO_PARAMS : object({ id: str(null, { minLength: 1, maxLength: 256 }) }),
    optionalArgs: action === 'default' ? ['id'] : [], effect: action === 'list' ? 'none' : 'browser', replay: action !== 'list', idempotent: false, timeout: 6000,
    wireResult: object({ instanceId: str(INSTANCE_ID), ...SEARCH_ENGINES_RESULT.properties }), cliResult: object({ instanceId: str(INSTANCE_ID), ...SEARCH_ENGINES_RESULT.properties }),
    summary: action === 'list' ? '사용 가능한 검색엔진의 native ID·이름과 일반 기본 엔진' : '인자 없음: 현재 일반 기본 엔진 조회. ID 있음: 일반 기본 엔진 선택' })),
  ...AI_READ_COMMANDS,
  ...AI_WRITE_COMMANDS,
  ...AI_TASK_COMMANDS,
  ...Object.entries(SETTINGS_COMMANDS).map(([action, entry]) => {
    const result = object({ instanceId: str(INSTANCE_ID), ...entry.result.properties });
    const summaries = { list: '허용된 Firefox boolean 설정 다섯 개와 현재 상태', describe: '설정 의미·기본값·현재 값과 UI 반전 여부',
      get: '설정의 default/user/effective 값과 현재 상태 비교 토큰',
      set: '설정 하나를 true 또는 false로 변경. --if-revision은 현재 상태 비교', reset: '설정 하나의 user 값을 제거해 현재 기본값으로 복귀. --if-revision은 현재 상태 비교' };
    return { name: `settings.${action}`, method: `settings.${action}`, cli: ['settings', action], domain: 'D10', scope: 'instance',
      ...entry, wireResult: result, cliResult: result, timeout: SETTINGS_TIMEOUT + 1000, replay: entry.effect !== 'none',
      options: entry.effect === 'none' ? [] : ['if-revision'], summary: summaries[action] };
  }),
  { name: 'help', cli: ['help'], domain: 'D18', scope: 'local', summary: '명령과 옵션 설명',
    cliResult: object({ text: str(null, { maxLength: 65536 }) }) },
  { name: 'version', cli: ['version'], domain: 'D01', scope: 'local', summary: 'Beside·CLI 제어 protocol 버전',
    cliResult: object({ version: nullable(str(/^\d+\.\d+\.\d+$/, { maxLength: 64 })),
      cli: object({ protocolVersion: int(1), supportedVersions: array(int(1), 16), build: BUILD }), node: str(/^v\d+\.\d+\.\d+$/) }) },
  { name: 'status', cli: ['status'], domain: 'D01', scope: 'each-instance', method: 'app.status',
    summary: '실행 중인 Beside와 제어·브라우저·대화 서비스 상태. 앱을 실행하지 않음', wireResult: instanceSummary,
    cliResult: object({ running: bool, directory: str(null, { maxLength: 1024 }), ...gathered, cli: object({ protocolVersion: int(1), build: BUILD }) }) },
  { name: 'instances.list', cli: ['instances', 'list'], domain: 'D02', scope: 'each-instance', method: 'app.status',
    summary: '실행 중인 Beside instance 목록', wireResult: instanceSummary, cliResult: object(gathered) },
  { name: 'profiles.list', cli: ['profiles', 'list'], domain: 'D02', scope: 'each-instance', method: 'profiles.list',
    summary: '실행 중인 instance의 profile 목록(실행하지 않은 profile은 포함하지 않음)',
    wireResult: object({ scope: constant('running-instance'), profiles: array(profileRow, 1) }),
    cliResult: object({ scope: constant('running-instances'), complete: constant(false), profiles: array(profileRow), unavailable: array(unavailableRow) }) },
  { name: 'windows.list', cli: ['windows', 'list'], domain: 'D03', scope: 'instance', method: 'windows.list',
    summary: '대상 instance의 브라우저 창 목록(창 ID·비공개 여부·탭 수·상태)', wireResult: windowList, cliResult: windowList },
  { name: 'windows.open', cli: ['windows', 'open'], domain: 'D03', scope: 'instance', method: 'windows.open', effect: 'browser', idempotent: false,
    options: ['private'], timeout: 15000,
    summary: '새 브라우저 창(--private: 비공개 창)을 열고 창이 준비될 때까지 기다림. 새 창은 Firefox 방식대로 앱 안에서 앞에 오지만 앱을 활성화하지는 않음',
    params: object({ private: bool }, []), wireResult: windowAnswer, cliResult: windowAnswer },
  { name: 'windows.focus', cli: ['windows', 'focus'], domain: 'D03', scope: 'instance', method: 'windows.focus', effect: 'browser', args: ['window'],
    summary: '지정한 창을 앞으로 가져와 포커스(필요하면 앱을 활성화). 실제로 포커스된 것을 확인한 뒤 성공',
    params: object({ window: str(WINDOW_ID) }), wireResult: windowAnswer, cliResult: windowAnswer },
  { name: 'windows.resize', cli: ['windows', 'resize'], domain: 'D03', scope: 'instance', method: 'windows.resize', effect: 'browser', args: ['window'],
    options: ['x', 'y', 'width', 'height', 'state'], timeout: 15000,
    summary: '보통 상태인 창의 위치(--x --y)·크기(--width --height, 창 바깥 틀)를 바꾸거나 --state normal|minimized|maximized로 최소화·최대화·되돌리기. 생략한 값은 그대로, 둘을 함께 쓰지 않음. 실제로 본 결과로 답함(창 포커스·앱 활성화는 하지 않음)',
    params: resizeParams, wireResult: resizeAnswer, cliResult: resizeAnswer },
  { name: 'windows.fullscreen', cli: ['windows', 'fullscreen'], domain: 'D03', scope: 'instance', method: 'windows.fullscreen', effect: 'browser', args: ['window'],
    options: ['fullscreen'], timeout: 15000,
    summary: '보기 > 전체 화면과 같이 브라우저 창의 전체 화면을 --fullscreen true|false로 정함(같은 값이면 그대로). 페이지의 전체 화면은 건드리지 않음. 전환이 끝난 것을 본 뒤 답함',
    params: object({ window: str(WINDOW_ID), fullscreen: bool }), wireResult: fullscreenAnswer, cliResult: fullscreenAnswer },
  { name: 'windows.close', cli: ['windows', 'close'], domain: 'D03', scope: 'instance', method: 'windows.close', effect: 'browser', idempotent: false,
    args: ['window'], timeout: 30000,
    summary: '지정한 창을 창 닫기 버튼과 같은 경로(beforeunload·여러 탭 경고)로 닫고, 확인과 실제 닫힘까지 기다림',
    params: object({ window: str(WINDOW_ID) }), wireResult: closeAnswer, cliResult: waitResult },
  { name: 'tabs.list', cli: ['tabs', 'list'], domain: 'D04', scope: 'instance', method: 'tabs.list', options: ['window'],
    summary: '열린 탭 전체(일반·비공개·AI 작업·내부 페이지)의 ID·창·위치·URL·제목·상태. --window로 한 창만',
    params: object({ window: str(WINDOW_ID), tab: str(TAB_ID) }, []), wireResult: tabList, cliResult: tabList },
  { name: 'tabs.open', cli: ['tabs', 'open'], domain: 'D04', scope: 'instance', method: 'tabs.open', effect: 'browser', idempotent: false,
    args: ['url'], options: ['window', 'select', 'wait'], timeout: 30000,
    summary: '창에 새 탭을 뒤에서 열기(--select면 그 창에서 선택). http(s)·about:blank만. 창이 여러 개면 --window 필요',
    params: object({ url: URL_PARAM, window: str(WINDOW_ID), select: bool }, ['url']), wireResult: tabAnswer, cliResult: tabWait({}) },
  { name: 'tabs.select', cli: ['tabs', 'select'], domain: 'D04', scope: 'instance', method: 'tabs.select', effect: 'browser', args: ['tab'],
    summary: '탭을 그 창에서 선택(창 포커스·앱 활성화는 하지 않음). 실제로 선택된 것을 확인한 뒤 성공',
    params: object({ tab: str(TAB_ID) }), wireResult: tabAnswer, cliResult: tabAnswer },
  { name: 'tabs.navigate', cli: ['tabs', 'navigate'], domain: 'D04', scope: 'instance', method: 'tabs.navigate', effect: 'browser', idempotent: false,
    args: ['tab', 'url'], options: ['wait'], timeout: 30000,
    summary: '탭에서 URL 열기(http(s)·about:blank만). 요청 접수, 새 문서, 로드 완료 중 --wait까지 기다림',
    params: object({ tab: str(TAB_ID), url: URL_PARAM }),
    wireResult: navigated, cliResult: tabWait({ previousDocument: nullable(str(DOCUMENT_ID)) }) },
  { name: 'tabs.back', cli: ['tabs', 'back'], domain: 'D04', scope: 'instance', method: 'tabs.back', effect: 'browser', idempotent: false,
    args: ['tab'], options: ['wait'], timeout: 30000,
    summary: '탭의 뒤로 버튼과 같이 그 탭의 기록에서 한 단계 뒤로(사용자가 거치지 않은 기록은 Firefox처럼 건너뜀). 처음이면 거부. --wait까지 기다림',
    params: object({ tab: str(TAB_ID) }), wireResult: navigated, cliResult: tabWait({ previousDocument: nullable(str(DOCUMENT_ID)) }) },
  { name: 'tabs.forward', cli: ['tabs', 'forward'], domain: 'D04', scope: 'instance', method: 'tabs.forward', effect: 'browser', idempotent: false,
    args: ['tab'], options: ['wait'], timeout: 30000,
    summary: '탭의 앞으로 버튼과 같이 그 탭의 기록에서 한 단계 앞으로. 끝이면 거부. --wait까지 기다림',
    params: object({ tab: str(TAB_ID) }), wireResult: navigated, cliResult: tabWait({ previousDocument: nullable(str(DOCUMENT_ID)) }) },
  { name: 'tabs.reload', cli: ['tabs', 'reload'], domain: 'D04', scope: 'instance', method: 'tabs.reload', effect: 'browser', idempotent: false,
    args: ['tab'], options: ['wait', 'bypass-cache'], timeout: 30000,
    summary: '탭 메뉴의 탭 새로고침과 같이 그 탭 하나를 새로고침(--bypass-cache: Shift+새로고침처럼 캐시 무시). 양식 재전송 확인은 사람이 결정. --wait까지 기다림',
    params: object({ tab: str(TAB_ID), bypassCache: bool }, ['tab']), wireResult: navigated, cliResult: tabWait({ previousDocument: nullable(str(DOCUMENT_ID)) }) },
  { name: 'tabs.close', cli: ['tabs', 'close'], domain: 'D04', scope: 'instance', method: 'tabs.close', effect: 'browser', idempotent: false,
    args: ['tab'], timeout: 30000,
    summary: '탭을 Firefox의 탭 닫기 경로(beforeunload 확인)로 닫고 실제 닫힘까지 기다림. 마지막 탭이면 창도 닫힐 수 있음',
    params: object({ tab: str(TAB_ID) }), wireResult: closeAnswer, cliResult: waitResult },
  { name: 'tabs.move', cli: ['tabs', 'move'], domain: 'D04', scope: 'instance', method: 'tabs.move', effect: 'browser', idempotent: false,
    args: ['tab'], options: ['index', 'window'],
    summary: '탭을 그 창 안의 --index 위치로, 또는 --window 창으로 옮김(탭을 끌어 옮기는 것과 같은 Firefox 경로). index는 옮긴 뒤 tabs list의 0부터 센 위치',
    params: object({ tab: str(TAB_ID), window: str(WINDOW_ID), index: int(0, 100000) }, ['tab', 'index']), wireResult: moveAnswer, cliResult: moveAnswer },
  { name: 'tabs.duplicate', cli: ['tabs', 'duplicate'], domain: 'D04', scope: 'instance', method: 'tabs.duplicate', effect: 'browser', idempotent: false,
    args: ['tab'], timeout: 15000,
    summary: '탭 메뉴의 복제와 같은 경로로 바로 뒤에(고정 탭이면 고정 탭들 다음 첫 자리에) 고정하지 않은 복사본을 뒤에서 열고, 복원이 시작될 때까지 기다림(새 탭 ID). 원본은 그대로',
    params: object({ tab: str(TAB_ID) }), wireResult: duplicateAnswer, cliResult: duplicateAnswer },
  { name: 'tabs.closed', cli: ['tabs', 'closed'], domain: 'D04', scope: 'instance', method: 'tabs.closed', options: ['window'],
    summary: '--window 창의 닫은 탭 목록(기록 > 최근에 닫은 탭과 같은 Firefox 보관 목록, 최근 것부터): 닫은 탭 ID·원래 위치·URL·제목. 아무것도 열지 않음',
    params: object({ window: str(WINDOW_ID) }), wireResult: closedList, cliResult: closedList },
  { name: 'tabs.reopen', cli: ['tabs', 'reopen'], domain: 'D04', scope: 'instance', method: 'tabs.reopen', effect: 'browser', idempotent: false,
    optionalArgs: ['closed-tab'], options: ['window'], timeout: 15000,
    summary: '--window 창의 닫은 탭 하나(지정한 닫은 탭 ID, 없으면 가장 최근 것)를 Firefox의 닫은 탭 다시 열기로 그 창에 다시 열고 복원 시작까지 기다림. 연 탭은 그 창에서 선택됨(앱·창은 앞으로 가져오지 않음)',
    params: object({ window: str(WINDOW_ID), closedTab: str(CLOSED_TAB_ID) }, ['window']), wireResult: reopenAnswer, cliResult: reopenAnswer },
  { name: 'tabs.pin', cli: ['tabs', 'pin'], domain: 'D04', scope: 'instance', method: 'tabs.pin', effect: 'browser', args: ['tab'], options: ['pinned'],
    summary: '탭의 고정 여부를 --pinned true|false로 정함(같은 값이면 바꾸지 않음). 고정 탭은 창의 앞쪽 구간으로 옮겨짐',
    params: object({ tab: str(TAB_ID), pinned: bool }), wireResult: setAnswer, cliResult: setAnswer },
  { name: 'tabs.mute', cli: ['tabs', 'mute'], domain: 'D04', scope: 'instance', method: 'tabs.mute', effect: 'browser', args: ['tab'], options: ['muted'],
    summary: '그 탭 하나의 음소거 여부를 --muted true|false로 정함(같은 값이면 바꾸지 않음, 다른 선택 탭은 그대로)',
    params: object({ tab: str(TAB_ID), muted: bool }), wireResult: setAnswer, cliResult: setAnswer },
  { name: 'groups.list', cli: ['groups', 'list'], domain: 'D04', scope: 'instance', method: 'groups.list', options: ['window'],
    summary: '--window 창의 열린 탭 그룹: 그룹 ID·이름·색·접힘·구성 탭 ID(탭 줄 순서)·AI 작업 그룹 여부. 읽기만 하고 접힘·선택·로드는 그대로',
    params: object({ window: str(WINDOW_ID) }), wireResult: groupList, cliResult: groupList },
  { name: 'groups.create', cli: ['groups', 'create'], domain: 'D04', scope: 'instance', method: 'groups.create', effect: 'browser', idempotent: false,
    options: ['window', 'tabs', 'label', 'color'],
    summary: '--window 창의 --tabs 탭들(쉼표로 구분, 적은 순서대로)로 새 탭 그룹을 만듦(탭 메뉴의 새 그룹과 같은 Firefox 경로, 선택·포커스는 그대로). --label 이름, --color 색은 선택',
    params: object({ window: str(WINDOW_ID), tabs: TAB_IDS, label: GROUP_LABEL_PARAM, color: states([...GROUP_COLORS]) }, ['window', 'tabs']),
    wireResult: groupCreated, cliResult: groupCreated },
  { name: 'groups.update', cli: ['groups', 'update'], domain: 'D04', scope: 'instance', method: 'groups.update', effect: 'browser', idempotent: false,
    args: ['group'], options: ['label', 'color', 'collapsed', 'add', 'remove'],
    summary: '그룹의 이름(--label)·색(--color)·접힘(--collapsed true|false)을 정하고 같은 창의 탭을 넣거나(--add) 빼기(--remove, 탭은 닫지 않음). 같은 값이면 그대로. AI 작업 그룹은 바꾸지 않음',
    params: object({ group: str(GROUP_ID), label: GROUP_LABEL_PARAM, color: states([...GROUP_COLORS]), collapsed: bool, add: TAB_IDS, remove: TAB_IDS }, ['group']),
    wireResult: groupUpdated, cliResult: groupUpdated },
  { name: 'groups.remove', cli: ['groups', 'remove'], domain: 'D04', scope: 'instance', method: 'groups.remove', effect: 'browser', idempotent: false,
    args: ['group'], options: ['mode'], timeout: 30000,
    summary: '--mode ungroup: 그룹 메뉴의 그룹 해제(탭·문서·기록은 그대로, 그룹만 없어짐) · --mode close: 그룹 메뉴의 그룹 삭제처럼 구성 탭을 beforeunload 확인을 거쳐 닫고 실제 닫힘까지 기다림. --mode 필수',
    params: object({ group: str(GROUP_ID), mode: states(['ungroup', 'close']) }), wireResult: anyOf(ungrouped, closeAnswer), cliResult: anyOf(ungrouped, waitResult) },
  // Page reads: answered once per request (replay: false), never kept for a
  // later request with the same requestId (that one reads again).
  { name: 'page.text', cli: ['page', 'text'], domain: 'D05', scope: 'instance', method: 'page.text', args: ['tab'], timeout: 15000, replay: false,
    summary: '지정한 탭에 지금 표시된 웹 문서의 렌더링 텍스트(보이는 글·열린 shadow root, 보이는 HTTP(S) frame 16개까지)와 문서 ID·URL·잘림. DOM 기준이며 OS 접근성 트리가 아님. 입력값·비밀번호·숨긴 내용은 읽지 않고, 탭을 로드·선택·스크롤하지 않음',
    params: object({ tab: str(TAB_ID) }), wireResult: object({ instanceId: str(INSTANCE_ID), ...pageText.properties }), cliResult: object({ instanceId: str(INSTANCE_ID), ...pageText.properties }) },
  { name: 'page.snapshot', cli: ['page', 'snapshot'], domain: 'D05', scope: 'instance', method: 'page.snapshot', args: ['tab'], timeout: 15000, replay: false,
    summary: 'page text와 같은 읽기에 조작할 수 있는 요소(링크·버튼·입력란·선택 상자와 scrollable 컨테이너, 필드 이름은 label 기준)와 frame을 더하고, 이후 명령에 쓸 snapshot ID·요소 ref를 줌(그 탭이 같은 문서·URL을 보이는 동안만 유효, AI의 참조와 별개). 아무것도 누르거나 바꾸지 않음',
    params: object({ tab: str(TAB_ID) }), wireResult: object({ instanceId: str(INSTANCE_ID), ...pageSnapshot.properties }), cliResult: object({ instanceId: str(INSTANCE_ID), ...pageSnapshot.properties }) },
  ...['click', 'fill', 'select'].map(action => ({ name: `page.${action}`, cli: ['page', action], domain: 'D05', scope: 'instance', method: `page.${action}`,
    effect: 'browser', idempotent: false, args: ['tab'], options: ['snapshot', 'ref', ...(action === 'fill' ? ['text'] : action === 'select' ? ['value'] : [])], timeout: 15000,
    summary: `명시한 탭·--snapshot·--ref의 원래 요소에 ${action === 'click' ? 'Gecko 문서 내부 마우스 입력' : action === 'fill' ? '--text 문자열 입력(2000자 이하)' : '--value 옵션 선택(단일 select, 2000자 이하)'}. 앱 활성화·탭 선택·자동 재시도 없음. 결과는 전달/값 비교이며 저장·전송·탐색 완료 보장이 아님`,
    params: object({ ...pageTarget, ...(action === 'fill' ? { text: str(null, { maxLength: PAGE_ACTION_LIMIT }) } : action === 'select' ? { value: str(null, { maxLength: PAGE_ACTION_LIMIT }) } : {}) }),
    wireResult: object({ instanceId: str(INSTANCE_ID), ...pageAction.properties }), cliResult: object({ instanceId: str(INSTANCE_ID), ...pageAction.properties }) })),
  { name: 'page.screenshot', cli: ['page', 'screenshot'], domain: 'D06', scope: 'instance', method: 'page.screenshot', effect: 'browser', idempotent: false,
    args: ['tab'], options: ['output'], timeout: 15000,
    summary: '명시 HTTP(S) 탭의 현재 viewport를 새 PNG 파일로 저장(--output 필수, cwd 기준). CSS px당 1 pixel, 최대 8192축/16777216 pixels. 기존 파일·최종 symlink 덮어쓰기, 탭 선택·포커스·스크롤 없음. 화면의 민감정보도 포함될 수 있음. timeout/응답 상실은 outcome_unknown: 파일 확인 전 재시도 금지',
    params: object({ tab: str(TAB_ID), output: screenshotFields.output }),
    wireResult: object({ instanceId: str(INSTANCE_ID), ...screenshotFields }), cliResult: object({ instanceId: str(INSTANCE_ID), ...screenshotFields }) },
  ...['print', 'save'].map(action => ({ name: 'page.' + action, cli: ['page', action], domain: 'D06', scope: 'instance', method: 'page.' + action, effect: 'browser', idempotent: false,
    args: ['tab'], options: action === 'save' ? ['output'] : [], timeout: 15000,
    summary: action === 'print' ? '명시 HTTP(S) 탭의 Firefox 인쇄 UI 요청. requested/completed:false는 인쇄·선택 취소·물리 출력 완료가 아님. silent 설정은 거절. UI는 대상 탭에 생성되며 사람이 그 탭/창을 선택해야 보일 수 있음. native UI가 포커스를 바꿀 수 있음. 자동 재시도 금지.'
      : '명시 HTML 탭을 Firefox formatted text로 --output 새 파일에 저장. 기존 파일/symlink 보존, 최대64MiB 사후 검사. HTML/resources/PDF 저장 아님. native 저장 중 timeout은 outcome_unknown; 파일 확인 전 재시도 금지.',
    params: object({ tab: str(TAB_ID), ...(action === 'save' ? { output: screenshotFields.output } : {}) }),
    wireResult: object({ instanceId: str(INSTANCE_ID), ...(action === 'save' ? saveFields : printFields) }),
    cliResult: object({ instanceId: str(INSTANCE_ID), ...(action === 'save' ? saveFields : printFields) }) })),
  { name: 'page.pdf', cli: ['page', 'pdf'], domain: 'D06', scope: 'instance', method: 'page.pdf', effect: 'browser', idempotent: false,
    args: ['tab'], options: ['output'], timeout: 15000,
    summary: '명시 HTTP(S) 탭을 새 PDF로 silent 저장(--output 필수, cwd 기준). 기본 A4 portrait(사이트 인쇄 CSS 용지 크기 존중)/scale1/1cm/shrinkToFit/background 없음, 최대64MiB. 인쇄 CSS·beforeprint/afterprint 실행 가능. 탭 선택·스크롤·OS 대화상자 없음. 기존 파일·최종 symlink 보존, 없는 상위 폴더 생성 가능. timeout/응답 상실은 outcome_unknown: 파일 확인 전 재시도 금지',
    params: object({ tab: str(TAB_ID), output: pdfFields.output }),
    wireResult: object({ instanceId: str(INSTANCE_ID), ...pdfFields }), cliResult: object({ instanceId: str(INSTANCE_ID), ...pdfFields }) },
  { name: 'page.find', cli: ['page', 'find'], domain: 'D05', scope: 'instance', method: 'page.find', effect: 'browser', idempotent: false,
    args: ['tab'], options: ['text', 'mode', 'case-sensitive', 'entire-word', 'match-diacritics', 'highlight'], timeout: 15000,
    summary: 'Firefox 페이지 찾기: --text 필수(1–2000자), --mode start|next|previous(기본 start), --case-sensitive/--entire-word/--match-diacritics/--highlight true|false(기본 false). --mode clear는 text 없이 찾기 선택·강조 정리. native 스크롤·선택 및 이미 포커스된 콘텐츠의 편집 필드 포커스 이동; 일반 창은 macOS 찾기 전용 clipboard 기록(private 제외). OS 활성화·탭 선택·찾기 막대 포커스 없음. 자동 재시도 금지',
    params: anyOf(object({ tab: str(TAB_ID), mode: { const: 'clear' } }),
      object({ tab: str(TAB_ID), text: str(/[\s\S]/, { maxLength: 2000 }), mode: states(['start', 'next', 'previous']),
        caseSensitive: bool, entireWord: bool, matchDiacritics: bool, highlight: bool }, ['tab', 'text'])),
    wireResult: object({ instanceId: str(INSTANCE_ID), ...pageFind.properties }), cliResult: object({ instanceId: str(INSTANCE_ID), ...pageFind.properties }) },
  { name: 'page.scroll', cli: ['page', 'scroll'], domain: 'D05', scope: 'instance', method: 'page.scroll', effect: 'browser', idempotent: false,
    args: ['tab'], options: ['x', 'y', 'mode', 'document', 'snapshot', 'ref'], timeout: 15000,
    summary: '명시한 탭 viewport의 즉시 스크롤. --x 또는 --y 필수(CSS px, 소수 허용, 각 ±10000000), 음수는 --y=-500. --mode by(기본, 생략 축 0) 또는 to(생략 축 유지). --document로 보이는 HTTP(S) frame viewport, 또는 --snapshot·--ref 쌍으로 scrollable 컨테이너를 지정(서로 배타). 실제 전후 좌표 반환; snap·경계·이후 페이지 변화 가능. 탭 선택·포커스·조상 스크롤·자동 재시도 없음',
    params: scrollParams, wireResult: object({ instanceId: str(INSTANCE_ID), ...pageScroll.properties }, ['instanceId', ...pageScroll.required]),
    cliResult: object({ instanceId: str(INSTANCE_ID), ...pageScroll.properties }, ['instanceId', ...pageScroll.required]) },
  { name: 'page.wait', cli: ['page', 'wait'], domain: 'D05', scope: 'instance', method: 'page.wait', replay: false,
    args: ['tab'], options: ['ready', 'state', 'snapshot', 'ref'], timeout: PAGE_WAIT.timeout,
    summary: '현재 HTTP(S) 문서의 --ready interactive|complete 또는 --snapshot·--ref 요소의 --state visible|hidden|enabled|disabled. 두 방식은 배타적. --timeout 1–15000ms(기본 5s). 같은 bridge의 미완료 wait 전송 최대 8개(초과 busy), 취소 뒤 원래 전송이 끝날 때 자리 반환. 읽기 전용. 문서나 요소가 바뀌면 이전 대기가 끝나며 같은 requestId로 다시 조회할 수 있어요.',
    params: waitParams, wireResult: waitAnswer, cliResult: waitAnswer },
  ...['import', 'export', 'clear'].map(action => ({ name: 'passwords.' + action, cli: ['passwords', action], domain: 'D14', scope: 'instance', method: 'passwords.' + action,
    effect: 'browser', idempotent: false, timeout: 60000, args: [], options: ['window'],
    summary: '명시 --window 필수. import의 window는 요청 창이며 기존 GUI처럼 별도 가져오기 창 열기를 요청합니다(requested는 표시·가져오기 완료 아님). export는 재인증·파일 선택 뒤 CSV 저장, clear는 삭제 확인·재인증 뒤 프로필 저장 로그인 삭제. 앱의 60초 안에 확인·인증·파일 선택을 마치지 못하면 이후 승인해도 저장·삭제 시작 전 deadline 거절. 취소는 완료 아님. --timeout은 CLI 기다림만 종료. 효과 시작 뒤 불명확하면 outcome_unknown이며 같은 requestId로 확인하고 자동 재시도하지 마세요. 비밀번호·CSV·저장경로 반환 없음',
    params: object({ window: str(WINDOW_ID) }),
    wireResult: object({ instanceId: str(INSTANCE_ID), ...PASSWORD_UI_ROWS[action].properties }),
    cliResult: object({ instanceId: str(INSTANCE_ID), ...PASSWORD_UI_ROWS[action].properties }) })),
  ...['unlock', 'settings'].map(action => ({ name: 'passwords.' + action, cli: ['passwords', action], domain: 'D14', scope: 'instance', method: 'passwords.' + action,
    effect: 'browser', idempotent: false, timeout: 60000, args: [], options: action === 'settings' ? ['window','setting','value'] : ['window'],
    summary: '명시 --window 필수. unlock은 기존 사용자 인증 UI를 기다립니다(기본 비밀번호가 없으면 즉시 성공). 앱 인증 예산 60초, CLI 기본 대기 60초. 명시 --timeout은 CLI 대기만 변경. settings는 조회 또는 --setting KEY --value JSON으로 GUI 설정 한 항목 변경. agentAccess always는 기존 재인증. timeout은 UI·효과 취소가 아니며 같은 requestId로 확인하세요. 비밀번호 원문 없음',
    params: action === 'unlock' ? object({ window: str(WINDOW_ID) }) : anyOf(object({ window: str(WINDOW_ID) }), object({
      window: str(WINDOW_ID), key: states(['enabled','autofill','autoSubmit','disableInPrivate','insecure','autoLock','verifyDays','agentAccess','match']),
      value: anyOf(bool, { type: 'integer', enum: [15,60,240,480,1440,10080,-1,0,14,30,90] }, states(['always','while-unlocked','never','domain','host'])) })),
    wireResult: object({ instanceId: str(INSTANCE_ID), ...PASSWORD_UI_ROWS[action].properties }),
    cliResult: object({ instanceId: str(INSTANCE_ID), ...PASSWORD_UI_ROWS[action].properties }) })),
  ...['status', 'lock', 'exclude', 'include'].map(action => ({ name: `passwords.${action}`, cli: ['passwords', action], domain: 'D14', scope: 'instance', method: `passwords.${action}`,
    ...(action === 'status' ? { replay: false } : { effect: 'browser', idempotent: false }),
    args: action === 'exclude' ? ['host'] : action === 'include' ? ['origin'] : [],
    summary: action === 'status' ? '저장 개수·기본 비밀번호 유무·현재 잠금 사실·제외 사이트를 읽습니다. 비밀번호나 사용자명은 조회하지 않습니다.' : 'lock은 현재 잠금 사실을 확인하며 기본 비밀번호가 없으면 잠그지 못합니다. exclude는 사이트 host, include는 정확 제외 origin을 받습니다. 인증창 없음; timeout 뒤 새 ID 자동 재시도 금지',
    params: action === 'exclude' ? object({ host: str(/\S/, { maxLength: 253 }) }) : action === 'include' ? object({ origin: str(/^https?:\/\//, { maxLength: 300 }) }) : object({}),
    wireResult: object({ instanceId: str(INSTANCE_ID), ...PASSWORD_ROW.properties }), cliResult: object({ instanceId: str(INSTANCE_ID), ...PASSWORD_ROW.properties }) })),
  ...['list', 'set', 'reset'].map(action => ({ name: `permissions.${action}`, cli: ['permissions', action], domain: 'D13', scope: 'instance', method: `permissions.${action}`,
    ...(action === 'list' ? { replay: false } : { effect: 'browser', idempotent: false }), args: action === 'list' ? ['tab'] : action === 'set' ? ['tab', 'permission', 'state'] : ['tab', 'permission'],
    summary: '명시 HTTP(S) 탭의 geo(위치)·desktop-notification(알림) 설정. allow|block 또는 reset. 현재 적용값·기본값·저장된 설정·scope·locked 표시. 잠긴 설정은 변경하지 않으며 탭 새로고침·OS 허가·기기 사용 없음. private 창 설정은 해당 private 세션 동안만 유지. timeout은 기다림만 끝내며 요청을 취소하지 않음',
    params: action === 'list' ? object({ tab: str(TAB_ID) }) : object({ tab: str(TAB_ID), permission: permissionId, ...(action === 'set' ? { state: states(['allow', 'block']) } : {}) }),
    wireResult: object({ instanceId: str(INSTANCE_ID), ...PERMISSIONS_ROW.properties }), cliResult: object({ instanceId: str(INSTANCE_ID), ...PERMISSIONS_ROW.properties }) })),
  ...['extensions', 'containers'].flatMap(domain => (domain === 'extensions' ? ['list', 'enable', 'disable', 'remove', 'install', 'update'] : ['list', 'create', 'update', 'remove']).map(action => ({
    name: `${domain}.${action}`, cli: [domain, action], domain: domain === 'extensions' ? 'D15' : 'D02', scope: 'instance', method: `${domain}.${action}`,
    ...(domain === 'extensions' && ['install', 'update'].includes(action) ? { timeout: 60000 } : {}),
    ...(action === 'list' ? { replay: false } : { effect: 'browser', idempotent: false }),
    args: domain === 'extensions' && ['install','update'].includes(action) ? ['id','path'] : action === 'list' || action === 'create' ? [] : ['id'], options: domain === 'extensions' && ['install','update'].includes(action) ? ['window'] : domain === 'containers' && ['create', 'update'].includes(action) ? ['name', 'icon', 'color'] : [],
    summary: domain === 'extensions' ? 'Firefox 확장 exact ID 관리. 내장/정책 고정 작업 거절. remove는 즉시 제거하며 되돌리기 없음. install/update는 exact ID local XPI와 --window의 선택된 about:addons 필요. native 서명/정책/권한 확인 유지. URL/remote update 없음. cancelled는 사람 취소 또는 native 정책 차단이며 설치 성공 아님. 새 권한 없는 업데이트는 확인창 없이 적용될 수 있음. enable/disable은 사용자 설정 확인이며 active 보장 아님; timeout 뒤 같은 requestId 확인' : 'Firefox 고유 컨테이너. UI/정책 지원 환경만, 설정을 켜지 않음. 이름 필수(create), icon/color는 Firefox 제공 값. 사용 중 탭이 있으면 삭제 거절. remove는 identity 제거 확인이며 사이트 데이터 비동기 삭제/디스크 저장 완료 보장 아님',
    params: action === 'list' ? object({}) : domain === 'extensions' ? object({ id: extensionRow.properties.id, ...(['install','update'].includes(action) ? { path: str(/^\//, { maxLength: 4096 }), window: str(WINDOW_ID) } : {}) }) : action === 'remove' ? object({ id: containerRow.properties.id }) :
      object({ ...(action === 'update' ? { id: containerRow.properties.id } : {}), name: str(/\S/, { maxLength: 200 }), icon: str(/\S/, { maxLength: 64 }), color: str(/\S/, { maxLength: 64 }) }, action === 'create' ? ['name'] : ['id']),
    wireResult: object({ instanceId: str(INSTANCE_ID), ...MANAGEMENT_ROWS[domain][action].properties }), cliResult: object({ instanceId: str(INSTANCE_ID), ...MANAGEMENT_ROWS[domain][action].properties })
  }))),
  { name: 'app.default-browser', cli: ['app', 'default-browser'], domain: 'D01', scope: 'instance', method: 'app.default-browser',
    effect: 'browser', idempotent: false, args: [], options: ['set', 'window'],
    params: object({ set: bool, window: str(WINDOW_ID) }, []),
    wireResult: object({ instanceId: str(INSTANCE_ID), requested: bool, isDefault: bool }),
    cliResult: object({ instanceId: str(INSTANCE_ID), requested: bool, isDefault: bool }),
    summary: '같은 Beside bundle ID의 기본 브라우저 여부 조회(특정 앱 사본 경로 판정 아님). --set --window <ID>는 Firefox/OS 설정 요청이며 동의 완료가 아님. requested와 실제 isDefault를 구분. OS 확인을 자동 응답하지 않음' },
  ...['search', 'remove'].map(action => ({ name: `history.${action}`, cli: ['history', action], domain: 'D11', scope: 'instance', method: `history.${action}`,
    ...(action === 'search' ? { replay: false } : { effect: 'browser', idempotent: false }), args: [action === 'search' ? 'text' : 'guid'], options: action === 'search' ? ['limit'] : [],
    summary: 'Firefox View 일반 방문 페이지 검색(숨김 제외), 기본50/최대100, URL당 최근 방문 한 행. remove는 exact page GUID의 모든 방문 제거 완료; 북마크·탭·Back/Forward·사이트 데이터 제외, Undo 보장 없음. timeout 뒤 자동 재시도 금지',
    params: action === 'search' ? object({ text: str(/\S/, { maxLength: 2000 }), limit: int(1, 100) }, ['text']) : object({ guid: bookmarkGuid }),
    wireResult: object({ instanceId: str(INSTANCE_ID), ...HISTORY_ROWS[action].properties }), cliResult: object({ instanceId: str(INSTANCE_ID), ...HISTORY_ROWS[action].properties }) })),
  ...['move', 'import', 'export'].map(action => ({ name: 'bookmarks.' + action, cli: ['bookmarks', action], domain: 'D11', scope: 'instance', method: 'bookmarks.' + action, effect: 'browser', idempotent: false,
    args: [action === 'move' ? 'guid' : 'path'], options: action === 'move' ? ['parent', 'index'] : [],
    summary: '정확 GUID 이동 또는 Firefox HTML 명시 파일 교환. import는 추가만, export는 새 파일만. 시작 후 기다림 종료는 rollback 아님.',
    params: action === 'move' ? object({ guid: bookmarkGuid, parentGuid: bookmarkGuid, index: int(-1, 2147483647) }) : object({ path: str(/^\//, { maxLength: 4096 }) }),
    wireResult: object({ instanceId: str(INSTANCE_ID), ...BOOKMARK_ROWS[action === 'move' ? 'moved' : 'exchange'].properties }),
    cliResult: object({ instanceId: str(INSTANCE_ID), ...BOOKMARK_ROWS[action === 'move' ? 'moved' : 'exchange'].properties }) })),
  ...['list', 'add', 'update', 'remove'].map(action => ({ name: `bookmarks.${action}`, cli: ['bookmarks', action], domain: 'D11', scope: 'instance', method: `bookmarks.${action}`,
    ...(action === 'list' ? { replay: false } : { effect: 'browser', idempotent: false }),
    args: ['update', 'remove'].includes(action) ? ['guid'] : [],
    options: action === 'list' ? ['query', 'limit'] : action === 'remove' ? [] : ['url', 'title'],
    summary: '대상 profile의 Places 북마크. list 기본50/최대100, 검색 limit는 출력만 제한. add는 기타 북마크에 새 GUID 생성(같은 URL 중복 가능), title 생략은 빈 제목. update/remove는 exact bookmark GUID 하나만, 폴더 제외. 새 URL은 HTTP(S)만. GUI Undo 등록 보장 없음',
    params: action === 'list' ? object({ query: str(/[\s\S]/, { maxLength: 2000 }), limit: int(1, 100) }, []) : action === 'add' ? object({ url: bookmarkURL, title: bookmarkTitle }, ['url']) : action === 'remove' ? object({ guid: bookmarkGuid }) : anyOf(object({ guid: bookmarkGuid, title: bookmarkTitle, url: bookmarkURL }, ['guid', 'title']), object({ guid: bookmarkGuid, url: bookmarkURL })),
    wireResult: object({ instanceId: str(INSTANCE_ID), ...BOOKMARK_ROWS[action === 'list' ? 'list' : action === 'remove' ? 'removed' : 'item'].properties }),
    cliResult: object({ instanceId: str(INSTANCE_ID), ...BOOKMARK_ROWS[action === 'list' ? 'list' : action === 'remove' ? 'removed' : 'item'].properties }) })),
  ...['pause', 'resume', 'cancel', 'retry', 'open', 'reveal', 'remove'].map(action => ({ name: `downloads.${action}`, cli: ['downloads', action], domain: 'D12', scope: 'instance',
    method: `downloads.${action}`, effect: 'browser', idempotent: false, args: ['id'],
    summary: ({ pause:'진행 중 다운로드를 멈추고 부분 데이터를 보존', resume:'부분 데이터로 다운로드 재개 요청(accepted는 완료 아님)', cancel:'다운로드 취소와 부분 데이터 제거(완료 파일 삭제 아님)', retry:'실패·취소 항목 다시 받기 요청(accepted는 완료 아님)', open:'완료 파일 열기 요청(accepted는 OS 열람 성공 보장 아님)', reveal:'완료 파일 위치 보이기 요청(accepted는 OS 화면 표시 보장 아님)', remove:'중지된 항목의 session 목록만 제거. 파일·방문 기록 보존; 영구 기록에서 다시 나타날 수 있음' })[action] + '. timeout/Ctrl-C는 기다림만 종료; 같은 instance/requestId로 결과 확인',
    params: object({ id: str(DOWNLOAD_ID, { maxLength: 128 }) }),
    wireResult: object({ instanceId: str(INSTANCE_ID), id: str(DOWNLOAD_ID, { maxLength: 128 }), action: states([action]), status: states([['resume', 'retry', 'open', 'reveal'].includes(action) ? 'accepted' : 'completed']), ...(action === 'remove' ? { scope: constant('session') } : {}) }),
    cliResult: object({ instanceId: str(INSTANCE_ID), id: str(DOWNLOAD_ID, { maxLength: 128 }), action: states([action]), status: states([['resume', 'retry', 'open', 'reveal'].includes(action) ? 'accepted' : 'completed']), ...(action === 'remove' ? { scope: constant('session') } : {}) }) })),
  ...['list', 'show', 'wait'].map(action => ({ name: `downloads.${action}`, cli: ['downloads', action], domain: 'D12', scope: 'instance',
    method: `downloads.${action}`, replay: false, timeout: 10000, summary: downloadsSummary,
    args: action === 'list' ? [] : ['id'], options: action === 'list' ? ['scope', 'limit'] : [],
    params: action === 'list' ? object({ scope: states(['public', 'private', 'all']), limit: int(1, 100) }, [])
      : object({ id: str(DOWNLOAD_ID, { maxLength: 128 }), ...(action === 'wait' ? { timeout: int(1, 15000) } : {}) }, ['id']),
    wireResult: object({ instanceId: str(INSTANCE_ID), ...(action === 'list' ? DOWNLOAD_ROWS.list.properties : DOWNLOAD_ROWS.item.properties) }),
    cliResult: object({ instanceId: str(INSTANCE_ID), ...(action === 'list' ? DOWNLOAD_ROWS.list.properties : DOWNLOAD_ROWS.item.properties) }) })),
  { name: 'capabilities', cli: ['capabilities'], domain: 'D18', scope: 'instance', method: 'app.capabilities', optionalTarget: true,
    summary: '구현된 명령과 미구현 영역', wireResult: capabilityList, cliResult: fromSource(capabilityList) },
  { name: 'events.subscribe', cli: ['events', 'subscribe'], domain: 'D18', scope: 'instance', method: 'events.subscribe', stream: true, options: ['cursor', 'topics'],
    summary: '대상 instance의 앱 상태·창·작업 이벤트를 NDJSON으로 계속 출력(--stream). cursor로 이어 받기',
    params: object({ cursor: CURSOR_VALUE, topics: array(TOPIC, EVENT_TOPICS.length) }, []), wireResult: subscribed, cliStream: STREAM_LINES },
  // options: CLI options only this command takes; args: its positional arguments
  // (optionalArgs: ones that may be left out, after them); timeout: its default --timeout (ms).
  { name: 'app.start', cli: ['app', 'start'], domain: 'D01', scope: 'local', effect: 'app-lifecycle', options: ['profile-dir', 'background'], timeout: 60000,
    summary: '이 CLI가 들어 있는 Beside 앱을 실행하고 제어 연결이 될 때까지 기다림. 이미 실행 중이면 실행하지 않음', cliResult: startResult },
  { name: 'app.restart', cli: ['app', 'restart'], domain: 'D01', scope: 'instance', method: 'app.restart', effect: 'app-lifecycle', idempotent: false, timeout: 60000,
    summary: '지정 instance를 정상 확인 후 native restart. 같은 profile/installation의 새 ready instance를 별도 확인. timeout은 재시도하지 않음',
    wireResult: object({ operation: OPERATION, joined: bool }), cliResult: object({ previousInstance: str(INSTANCE_ID), instance: statusRow, operation: OPERATION, ready: constant(true) }) },
  { name: 'extensions.options', cli: ['extensions', 'options'], domain: 'D15', scope: 'instance', method: 'extensions.options', effect: 'browser', idempotent: false, args: ['id'], options: ['window'],
    summary: '명시 일반 창에 이미 열린 about:addons의 실제 옵션 동작 요청. 관리자 미실행/옵션 없음/private는 거절. requested는 옵션 문서 로드 완료가 아님',
    params: object({ id: str(null, { minLength: 1, maxLength: 256 }), window: str(WINDOW_ID) }),
    wireResult: object({ instanceId: str(INSTANCE_ID), id: str(null, { maxLength: 256 }), window: str(WINDOW_ID), status: constant('requested') }),
    cliResult: object({ instanceId: str(INSTANCE_ID), id: str(null, { maxLength: 256 }), window: str(WINDOW_ID), status: constant('requested') }) },
  { name: 'doctor', cli: ['doctor'], domain: 'D18', scope: 'local', summary: '기존 Beside 상태 endpoint와 CLI build만 비교. 실행·복구·호스트 탐색 없음',
    cliResult: object({ diagnosis: states(['healthy', 'not_running', 'unreachable', 'version_mismatch', 'service_failure']), ...gathered, cli: object({ protocolVersion: int(1), build: BUILD }) }) },
  { name: 'app.quit', cli: ['app', 'quit'], domain: 'D01', scope: 'instance', method: 'app.quit', effect: 'app-lifecycle', idempotent: false, timeout: 30000,
    summary: '대상 instance를 Firefox의 정상 종료 경로로 종료하고, 앱 화면의 확인과 실제 종료까지 기다림',
    wireResult: object({ operation: OPERATION, joined: bool }), cliResult: waitResult },
  { name: 'operations.list', cli: ['operations', 'list'], domain: 'D18', scope: 'instance', method: 'operations.list',
    summary: '대상 instance의 장기 작업 목록(앱 메모리에 있는 동안)', wireResult: operationList, cliResult: operationList },
  { name: 'operations.inspect', cli: ['operations', 'inspect'], domain: 'D18', scope: 'instance', method: 'operations.inspect', args: ['id'],
    summary: '작업 하나의 현재 상태', params: operationParams, wireResult: operationAnswer, cliResult: operationAnswer },
  { name: 'operations.wait', cli: ['operations', 'wait'], domain: 'D18', scope: 'instance', args: ['id'], timeout: 30000,
    summary: '작업이 끝날 때까지 기다림. --timeout·Ctrl-C는 기다리기만 끝냄', cliResult: waitResult },
  { name: 'operations.cancel', cli: ['operations', 'cancel'], domain: 'D18', scope: 'instance', method: 'operations.cancel', args: ['id'], effect: 'operation',
    summary: '아직 시작하지 않은 작업을 취소. 시작했거나 끝난 작업은 not_cancellable', params: operationParams, wireResult: operationAnswer, cliResult: operationAnswer },
  { name: 'schema', cli: ['schema'], domain: 'D18', scope: 'instance', method: 'app.schema', optionalTarget: true,
    summary: '제어 protocol과 명령별 입력·출력 계약', params: object({ command: str(null, { maxLength: 128 }) }, []),
    wireResult: anyOf(protocolDocument, commandDocument), cliResult: anyOf(fromSource(protocolDocument), fromSource(commandDocument)) },
];

// Planned commands from the D01–D19 inventory. Refused with not_implemented
// until their stage adds a handler; the stage is a plan, not a promise.
const PLANNED = {
  D01: ['P09', ['app update-status']],
  D02: ['P07', ['profiles create', 'profiles rename', 'profiles open', 'profiles remove']],
  D05: ['P03', ['page key']],
  D06: ['P03/P07', ['page upload']],
  D09: ['P04', ['attachments add', 'attachments list', 'attachments release']],
  D11: ['P06', []],
  D12: ['P06', []],
  D13: ['P06', []],
  D14: ['P06', ['passwords list', 'passwords fill']],
  D15: ['P07', []],
  D16: ['P05/P07', ['shortcuts list']],
  D17: ['P07', ['data export', 'data import', 'data backup', 'data reset']],
  D19: ['P08', ['repl', 'mcp']],
};

export const COMMANDS = Object.freeze([
  ...AVAILABLE.map(item => Object.freeze({ params: NO_PARAMS, effect: 'none', idempotent: true, stream: false, replay: true, args: [], optionalArgs: [], options: [], ...item, status: 'available' })),
  ...Object.entries(PLANNED).flatMap(([domain, [stage, names]]) => names.map(words => Object.freeze({
    name: words.replace(' ', '.'), cli: words.split(' '), domain, stage, status: 'not_implemented' }))),
]);
const byName = new Map(COMMANDS.map(item => [item.name, item]));
const byMethod = new Map(COMMANDS.filter(item => item.method).map(item => [item.method, item]));
// Wire methods a broker must implement: exactly the available non-local commands.
export const METHODS = Object.freeze([...byMethod.keys()]);
// Planned commands also have a reserved wire method, so a client of another
// version gets not_implemented instead of unknown_command.
const plannedMethods = new Set(COMMANDS.filter(item => item.status === 'not_implemented').map(item => item.name));

export const command = name => byName.get(name);

// Longest CLI word match: ['windows', 'list', 'x'] -> windows.list with ['x'] left.
export function findCommand(words) {
  for (let length = Math.min(3, words.length); length > 0; length--) {
    const name = words.slice(0, length).join('.');
    if (byName.has(name)) return { command: byName.get(name), rest: words.slice(length) };
  }
  return null;
}

export function resolveMethod(method) {
  if (byMethod.has(method)) return byMethod.get(method);
  if (plannedMethods.has(method)) throw new ControlError('not_implemented', undefined, { command: method });
  throw new ControlError('unknown_command', undefined, { method: typeof method === 'string' ? method.slice(0, 64) : null });
}

// A deliberately small validator for this registry's own schemas: type, const,
// enum, string length/pattern, integer range, array items, object properties
// (required, additionalProperties: false) and anyOf.
export function validate(schema, value, path = '$') {
  if (schema.anyOf) {
    const problems = schema.anyOf.map(option => validate(option, value, path));
    return problems.includes(null) ? null : `${path}: matches no alternative (${problems.join('; ')})`;
  }
  const types = Array.isArray(schema.type) ? schema.type : schema.type ? [schema.type] : [];
  const kind = value === null ? 'null' : Array.isArray(value) ? 'array' : Number.isInteger(value) ? 'integer' : typeof value;
  if (types.length && !types.includes(kind) && !(kind === 'integer' && types.includes('number'))) return `${path}: expected ${types.join('|')}`;
  if ('const' in schema && value !== schema.const) return `${path}: unexpected value`;
  if (schema.enum && !schema.enum.includes(value)) return `${path}: unexpected value`;
  if (kind === 'string') {
    if (schema.maxLength !== undefined && value.length > schema.maxLength) return `${path}: too long`;
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) return `${path}: invalid format`;
  }
  if (['integer', 'number'].includes(kind) && (!Number.isFinite(value) || (schema.minimum !== undefined && value < schema.minimum) || (schema.maximum !== undefined && value > schema.maximum))) return `${path}: out of range`;
  if (kind === 'array') {
    if (schema.maxItems !== undefined && value.length > schema.maxItems) return `${path}: too many items`;
    for (let index = 0; schema.items && index < value.length; index++) {
      const problem = validate(schema.items, value[index], `${path}[${index}]`);
      if (problem) return problem;
    }
  }
  if (kind === 'object' && schema.properties) {
    for (const key of schema.required || []) if (!Object.hasOwn(value, key)) return `${path}.${key}: required`;
    for (const [key, item] of Object.entries(value)) {
      if (!Object.hasOwn(schema.properties, key)) { if (schema.additionalProperties === false) return `${path}.${key}: not allowed`; continue; }
      const problem = validate(schema.properties[key], item, `${path}.${key}`);
      if (problem) return problem;
    }
  }
  return null;
}

export function checkParams(entry, params) {
  const problem = validate(entry.params || NO_PARAMS, params ?? {});
  if (problem) throw new ControlError('invalid_params', undefined, { problem });
  return params ?? {};
}

const row = item => ({ name: item.name, cli: item.cli.join(' '), domain: item.domain, status: item.status,
  ...(item.status === 'available' ? { scope: item.scope, ...(item.method ? { method: item.method } : {}), effect: item.effect,
    idempotent: item.idempotent, output: { json: !item.stream, stream: item.stream } } : { stage: item.stage }),
  ...(item.summary ? { summary: item.summary } : {}) });

export function capabilities() {
  return {
    protocol: PROTOCOL, protocolVersion: PROTOCOL_VERSION, supportedVersions: [...SUPPORTED_VERSIONS],
    platform: { os: process.platform, checked: process.platform === 'darwin' },
    // Discovery covers only instances running as this OS user. Stopped profiles are not read.
    profiles: { scope: 'running-instances' },
    features: { events: true, operations: true, streaming: true },
    commands: COMMANDS.map(row),
    domains: Object.entries(DOMAINS).map(([id, title]) => ({ id, title,
      available: COMMANDS.filter(item => item.domain === id && item.status === 'available').map(item => item.name),
      notImplemented: COMMANDS.filter(item => item.domain === id && item.status !== 'available').map(item => item.name) })),
  };
}

// What `beside … --json` prints: exactly one of these objects on stdout. A
// failure's code is always one of this CLI's codes (an unknown code from a
// newer app arrives as internal_error with details.remoteCode).
const CLI_FAILURE = object({ ok: constant(false), error: cliError });
const cliSuccess = (name, result) => object({ ok: constant(true), command: constant(name), result });

// The full CLI stdout contract of one available command: one --json object,
// or for a streaming command the --stream lines.
export function cliOutput(name) {
  const entry = byName.get(name);
  if (entry?.cliStream) {
    const lines = entry.cliStream;
    return { mode: 'stream', line: anyOf(lines.subscribed, ...lines.event.anyOf, lines.end, lines.error), ...lines };
  }
  if (!entry?.cliResult) return null;
  const success = ['exec', 'session.resume', 'session.result', 'session.edit', 'session.compact', 'downloads.wait'].includes(name)
    ? object({ ok: bool, command: constant(name), result: entry.cliResult }) : cliSuccess(name, entry.cliResult);
  return { result: entry.cliResult, stdout: anyOf(success, CLI_FAILURE) };
}

export function schema(name) {
  if (name !== undefined) {
    const entry = byName.get(name);
    if (!entry) throw new ControlError('unknown_command', undefined, { command: String(name).slice(0, 128) });
    if (entry.status !== 'available') return { command: row(entry), wire: null, cli: null };
    return { command: row(entry), wire: entry.method ? { method: entry.method, params: entry.params, result: entry.wireResult } : null, cli: cliOutput(name) };
  }
  return {
    protocol: PROTOCOL, protocolVersion: PROTOCOL_VERSION, supportedVersions: [...SUPPORTED_VERSIONS], frameLimit: FRAME_LIMIT, responseFrameLimit: RESPONSE_FRAME_LIMIT,
    transport: 'Unix domain socket, one JSON object per line (UTF-8)',
    frames: {
      hello: object({ type: { type: 'string', const: 'hello' }, protocol: { type: 'string', const: PROTOCOL }, protocolVersion: int(1),
        supportedVersions: array(int(1), 16), instanceId: str(INSTANCE_ID), nonce: str(/^[a-f0-9]{64}$/) }),
      auth: object({ type: { type: 'string', const: 'auth' }, protocolVersion: int(1), clientNonce: str(/^[a-f0-9]{64}$/),
        proof: str(/^[a-f0-9]{64}$/), client: object({ name: str(null, { maxLength: 64 }), version: str(null, { maxLength: 64 }) }, []) }, ['type', 'protocolVersion', 'clientNonce', 'proof']),
      welcome: object({ type: { type: 'string', const: 'welcome' }, proof: str(/^[a-f0-9]{64}$/), instanceId: str(INSTANCE_ID) }),
      request: object({ type: { type: 'string', const: 'request' }, requestId: str(REQUEST_ID), method: str(null, { maxLength: 64 }),
        target: object({ instance: str(INSTANCE_ID) }, []), params: { type: 'object' } }, ['type', 'requestId', 'method']),
      cancel: object({ type: { type: 'string', const: 'cancel' }, requestId: str(REQUEST_ID) }),
      response: object({ type: { type: 'string', const: 'response' }, requestId: str(REQUEST_ID), ok: { type: 'boolean' },
        result: {}, error: errorSchema, replayed: { type: 'boolean' } }, ['type', 'requestId', 'ok']),
      error: object({ type: { type: 'string', const: 'error' }, error: errorSchema }),
      // A subscription (events.subscribe) is answered by a response, then event
      // frames, then one end frame. A cancel frame ends it with `cancelled`.
      event: object({ type: { type: 'string', const: 'event' }, requestId: str(REQUEST_ID), event: EVENT }),
      end: object({ type: { type: 'string', const: 'end' }, requestId: str(REQUEST_ID), cursor: CURSOR_VALUE, error: errorSchema }),
    },
    requestIds: 'Reusing a requestId with the same method, target and params returns the first answer while this app instance runs; different content is request_id_conflict. A command with an effect (every effect other than none) runs once per requestId: a client that stops waiting (a cancel frame, a closed connection) ends only its own wait, that connection gets outcome_unknown with details.wait cancelled, and the same requestId later answers the real outcome (replayed). Not remembered, so the same requestId may run again: a read that was cancelled, and answers that say nothing was done (app_stopping, service_starting, browser_unavailable, busy). Answers are kept in memory only, at most 512 for 10 minutes after they finished: after a restart a command with effects must be treated as outcome_unknown, never resent automatically. Page reads (page text, page snapshot, page wait) are never kept: a request with the same requestId while one waits joins it, and a later one checks the current page again (page snapshot makes a new snapshot), so no page content stays in the app after its answer. On one connection a requestId is answered once, so a client must not send a requestId that is still waiting on that connection (the app answers request_id_conflict); the bundled client joins such calls itself.',
    events: {
      cursor: CURSOR.source, topics: [...EVENT_TOPICS], names: Object.fromEntries(Object.keys(EVENT_DATA).map(name => [name, EVENT_TOPIC[name]])),
      retention: { events: EVENT_LIMITS.events, ms: EVENT_LIMITS.age, storage: 'memory of the running app instance only' },
      limits: { subscriptions: EVENT_LIMITS.subscriptions, subscriptionsPerConnection: EVENT_LIMITS.subscriptionsPerClient, pendingBytesPerConnection: EVENT_LIMITS.pendingBytes },
      order: 'Events of one instance have increasing seq. Without a cursor the subscription starts with a snapshot of the state at its cursor; events after it follow. An event carries the full current metadata of what changed, so one the snapshot already reflects can be applied again. With a cursor of this instance the events after it are sent again while they are kept.',
      gaps: 'A cursor of another instance is instance_changed; one whose events are no longer kept is cursor_expired; a subscriber that falls behind the retention ends with events_lagged; events.lost marks events the log did not receive. In each case read the state again and subscribe without a cursor. A subscription never moves to another instance.',
      coalescing: 'Changes of one window within about 100 ms are merged into one window.changed whose changes counts them. Focus is not part of the stream.',
    },
    operations: {
      id: OPERATION_ID.source, kinds: [...OPERATION_KINDS], states: [...OPERATION_STATES], final: [...FINAL_STATES], quitSteps: [...QUIT_STEPS], closeSteps: [...CLOSE_STEPS],
      retention: { operations: OPERATION_LIMITS.kept, ms: OPERATION_LIMITS.age, storage: 'memory of the running app instance only' },
      instance: 'An operation id names its instance. After that instance ends (quit, crash, restart) the id reaches nothing: instance_changed, never another instance. A result is never guessed, and nothing is run again on its own.',
      observe: 'operations list/inspect and the operations topic of events subscribe (operation.changed, with the full operation and its version) show the same state. A subscription snapshot lists the kept operations at its cursor.',
      wait: '--timeout and Ctrl-C end only the waiting; the operation goes on. Waiting at interaction_required that runs out of time is interaction_required (exit 4).',
      cancel: 'Only an accepted operation (not yet started by the browser) can be cancelled; the browser decides which came first. Started or finished: not_cancellable. Cancelling a cancelled one answers it again.',
      close: 'window.close and tab.close run Firefox\'s own close path (the close button, the tab\'s close): beforeunload prompts and the many-tabs warning run, and a person can say no (cancelled). Closes run one at a time; a request for a target that is already being closed joins that operation. Success is the target seen closed. A tab that moves to another window while its close checks wait (the app\'s drag; also a window\'s last tab, whose window Firefox then closes) is not closed: the operation fails at step moved (refused, reason prompt_aborted when its prompt was open, else moved), and nobody said stay; a window whose last tab moved out so is closed. Without Firefox\'s own close checks (WindowIsClosing for a window, removeTab for a tab), or with an answer from them that is neither yes nor no, nothing is closed: the operation fails with unsupported. Closing a window\'s last tab closes the window (browser.tabs.closeWindowWithLastTab); on macOS closing the last window does not quit the app.',
      quit: 'app.quit asks the browser to quit the way the Dock menu does: its quit checks and unload prompts run, and a person can say no (cancelled). There is at most one quit per instance; a second request joins it. The app reports up to step quitting (granted); the waiting client reports success only after it saw that and the service and browser processes ended.',
    },
    lifecycle: {
      start: 'app start runs only the Beside.app this CLI is part of, through LaunchServices (/usr/bin/open), and reports started only when the launched instance answers the control handshake with this call\'s launchId. status and the other commands never start the app.',
      profiles: 'Default profile, or --profile-dir (an existing folder, given to Firefox as --profile). --profile matches running instances only; a stopped profile cannot be started by id yet (P07).',
      concurrent: 'Concurrent app start calls for the same app and profile launch once: one launch record per app and profile in the control directory, shared by the waiting calls.',
    },
    browsing: {
      ids: { window: WINDOW_ID.source, tab: TAB_ID.source, document: DOCUMENT_ID.source, group: GROUP_ID.source, snapshot: SNAPSHOT_ID.source, element: ELEMENT_REF.source,
        scope: 'Window, tab and group ids are random per instance and never reused. A tab keeps its id while it is open, also when it moves to another window; after a restart, or for a closed tab, an id names nothing (stale_reference), never another tab. A group id names one open tab group element: once it is gone (its last tab left, ungrouped, closed, or dragged to another window, where Firefox makes a new group with the same name and its own new id here) it names nothing, also when Firefox gives a later group the same group id of its own.' },
      targets: 'A command that changes something names its window or tab. tabs open may leave out --window only when the instance has exactly one browser window; with several it is target_ambiguous, with none refused (open one with windows open). No command falls back to the active tab or the first window.',
      urls: 'tabs open and navigate take an absolute http:, https: or about:blank URL, loaded as typed in the address bar (no inheriting of the current page\'s principal). No search, no fixup of bare host names, no user:password@ URLs (invalid_params). Other schemes (file:, about: pages, chrome:, javascript:, data:, …) are unsupported and never replaced by another URL.',
      focus: 'tabs open opens in the background unless --select (selected in its window, the window is not focused). tabs select selects only. windows open: Firefox orders the new window to the front of the app and makes it its key window, but does not activate the app (macOS). windows focus is the one command that focuses a window, activating the app if needed; it succeeds only when the window is seen focused.',
      waits: 'tabs open/navigate/back/forward/reload --wait: none (the request was taken), commit (the document this request\'s navigation committed is shown), load (that document finished loading). The tab row\'s navigation (id, state) is that navigation as Firefox\'s web progress reports it: its start (the channel whose original URI is the target, also across redirects), its document (a new window global) and its end. Success counts only for it, never for a URL or page kind seen in the tab. A newer request, or another navigation (from the app window, the page or another client) that starts or commits first, supersedes it (superseded); a beforeunload "stay" declines it (cancelled, by user); a load that ends without its document is refused (stopped). A fragment of the shown page is a same_document navigation in that document; a tab opened on about:blank shows its first document (initial). Firefox exposes no id per load, so another navigation to the very same URL that starts in the same instant cannot be told apart. --timeout and Ctrl-C end only the waiting; the load goes on, and nothing is sent again (the same requestId answers the same navigation, read again with tabs list). A dialog over the tab while waiting is reported as interaction_required when the wait runs out.',
      history: 'tabs back and forward are the toolbar\'s Back and Forward for the one named tab (its own browser\'s goBack/goForward, never the selected tab\'s): one step in that tab\'s session history, skipping entries nobody interacted with as Firefox does (browser.navigation.requireUserInteraction; a page opened by tabs open/navigate counts, as typed in the address bar). They take no URL: the entry is a page the tab already showed, of any scheme, so the URL rules of tabs open/navigate do not apply and nothing else can be named. At the start or end of the history (the row\'s history.canGoBack/canGoForward false) they are refused (at_start, at_end) and nothing happens; a tab not loaded yet is refused (not_loaded), never loaded to read its history. tabs reload is the tab menu\'s Reload Tab for that tab alone; --bypass-cache uses Shift+Reload\'s flags (bypass cache and proxy) for it. A tab not loaded is loaded to reload it, as Firefox does. Each is a navigation with its own id (cause back, forward or reload) followed by --wait like tabs navigate: back/forward succeed once the session history is at their entry and its document is shown (a page Firefox kept in its back-forward cache comes back as the document it was; an entry of the same page, a fragment or pushState, is same_document); a reload once a new document marked by Firefox as a reload is shown (or its error page). A beforeunload prompt is the person\'s to answer (stay: cancelled by user). A page sent with POST asks whether to send it again before a reload: Cancel is cancelled by user (repost), and while it is open the wait ends as interaction_required; nothing answers it or sends again. A request Firefox does not act on at all (no load, document, dialog or history traversal for about 4 s) is refused (no_effect), never left requested.',
      lists: 'tabs list answers with every open tab up to its size bound (truncated, total). Window events carry only ids, privacy, tab counts and size state, never URLs or titles.',
      closed: 'tabs closed --window lists that window\'s entries in SessionStore\'s list of closed tabs (History > Recently Closed Tabs: its tabs and its closed tab groups\' tabs, most recently closed first) up to its bound (truncated, total); reading it opens nothing and writes nothing. Its ids (CLOSED_TAB_ID) are random per instance and name one entry: another window\'s, another instance\'s, or one that was reopened, forgotten or dropped meanwhile names nothing (stale_reference), never another entry, also after the list changed order. Only ids, position, pinned, group, url, title and close time leave the app, never form data or other session state; a private window\'s entries are in that window only and kept by Firefox in memory. tabs reopen --window reopens that window\'s entry named, or without one its most recently closed entry, in one step with its choice: Firefox\'s own undoCloseTab into that window (its history, container, pinned state and open tab group come back as Firefox restores them; a closed group\'s tab comes back alone), never another window\'s or a closed window\'s entry. Firefox selects the reopened tab in that window; the window is not focused and the app is not activated. An empty list is refused (no_closed_tabs), a window SessionStore does not track (starting, closing) is refused (untracked), so is one being closed (closing), and an entry that would join a running AI task\'s tab group (ai_task); nothing is opened then. A reopened tab is the user\'s tab, never a conversation task\'s, whatever it was before. One requestId reopens at most one entry; an answer that cannot be read after Firefox acted is outcome_unknown, and nothing is tried again.',
      windows: 'windows resize and windows fullscreen act on the one named window the way its window menu, title bar buttons and View > Enter Full Screen do (Firefox\'s moveResize/resizeTo/moveTo, minimize/maximize/restore, window.fullScreen), never focusing it or activating the app. A window row\'s bounds are its outer frame (title bar and toolbars, not the page area) in CSS pixels of the desktop, macOS points from the primary screen\'s top left (other screens may be negative), as Firefox reports them; a request is never echoed as a result. resize takes a new frame (any of --x --y --width --height, the others kept) or --state normal|minimized|maximized, not both and not nothing (usage_error). A new frame is only for a window in its normal state: Firefox would first put a maximized, minimized or fullscreen window back to normal, so it is refused (reason maximized, minimized, fullscreen), and so is a frame that meets no screen (off_screen); a frame partly off a screen or on another screen is taken. Firefox and the OS may keep the window otherwise (its minimum size, the screen): the answer has the bounds seen and adjusted lists each asked axis that came out otherwise; a window still moving when that wait ends (2 s) gives no bounds: outcome_unknown (not_settled). --state waits until Firefox reports the state reached and the window\'s frame and state then kept still for 200 ms (macOS animates a minimize and the return from the Dock, and moves a zoom\'s frame on after its state shows), so its bounds are the ones seen then, not a promise of later ones; a frame or state that someone keeps changing is not counted done; --state normal is Firefox\'s restore. A fullscreen window takes no size state (refused fullscreen; use windows fullscreen --fullscreen false). fullscreen sets the browser window\'s fullscreen (--fullscreen true|false, never a toggle) and answers at its fullscreen event, the transition done; on macOS that is the native animation into or out of the window\'s own Space, which the person sees. A page\'s fullscreen (pageFullscreen) is the page\'s and the person\'s: both directions are refused (page_fullscreen) and no page is asked anything; a minimized window is not made fullscreen (minimized). The same value or state again asks Firefox nothing (changed false). One change per window at a time: another request for it while one waits, or while Firefox shows a transition on its way (fullScreen differing from state, or its fullscreen event not handled yet; also one asked in the app), is refused (changing); a window being closed is refused (closing). --state and fullscreen check the window again just before Firefox is asked: what changed meanwhile (closed, closing, a page\'s fullscreen, a transition on its way, fullscreen for --state, minimized for fullscreen on) is refused as above with nothing asked, and a window already as asked (the app got there first) is changed false at once (--state: once its frame kept still, refused changing if it leaves that state meanwhile). A change not seen done in time is outcome_unknown with the window as seen, one Firefox dropped is refused (not_changed); the same requestId answers that and never asks again.',
      groups: 'groups list --window reads that window\'s open tab groups as its tab strip has them (gBrowser.tabGroups; saved or closed groups are not listed): id, index (tabs list position of its first tab), label (200 characters, labelTruncated), color (Firefox 157\'s nine; null for another value), collapsed, active (holds the selected tab), owner (ai: the live group of a conversation\'s task) and its tab ids in strip order (1024, tabsTruncated, tabCount), up to 256 groups and the size bound (truncated, total); no URL or title (tabs list has them); reading changes nothing, loads nothing. groups create --window --tabs makes a new group of those tabs of that window through Firefox\'s addTabGroup (the tab menu\'s Add to New Group, without its editor panel or selecting a tab), in the order given, where the first of them was; --label and --color are set as given (no color: Firefox picks an unused one). groups update <group> sets --label, --color, --collapsed true|false (never a toggle) and takes tabs of its window in (--add, at its end: group.addTabs) or out (--remove, right after the group: ungroupTab; never closed), in that order of effects; a value it already has, a tab already in it or one not in it to remove is no change (changed lists what changed); its last tabs out make Firefox remove the group (group null, removed true), so nothing else may be set with that (invalid_params emptied). Collapsing keeps the selection (a selected tab in the group stays shown); nothing focuses the app. A tab Firefox would take along or change to group it is refused with nothing changed: another window\'s (Firefox would adopt it; private ones too), pinned (Firefox would unpin it), hidden, in a split view (Firefox moves the split view whole), a conversation task\'s tab or one in a task\'s group (ai_task), or one being closed (closing); a tab taken from another group of the user leaves it, and an emptied group goes (sourceGroups, removed). A task\'s group and a group holding a task\'s tab are not changed, ungrouped or closed (ai_task). Everything is checked before the first change; if Firefox throws midway the changes made before stay, are reported (outcome_unknown, details.applied and at) and are neither undone nor tried again. groups remove <group> needs --mode, never guessed: ungroup is the group editor\'s Ungroup (group.ungroupTabs: its tabs stay open with their ids, documents and history where the group was; answered at once); close is its Delete Group as a group.close operation: Firefox\'s beforeunload check of the group\'s tabs (runBeforeUnloadForTabs) runs on the tabs it has when its turn comes, a person may stay (cancelled), and only if the group still has exactly those tabs right after it is the group closed (removeTabGroup with that check done: SessionStore keeps it as a closed group); a tab that joined, left, closed or moved meanwhile closes nothing (refused changed; a tab moved with its prompt open: prompt_aborted, nobody said stay). A group holding every tab of its window closes the window (Firefox\'s many-tabs warning may ask, and closing the window asks every tab\'s beforeunload again: a second prompt). Once Firefox\'s close ran the answer is what became of each tab the close began with, in details.closed, moved (alive in another window, same id and document) and open (still in its window), with details.counts (how many of each, always whole) and truncated (true: a large group\'s lists hold only some of its ids, as many as one line from the browser carries; never read a list\'s length as the count): all closed succeeds; none closed is cancelled (a person stayed) or refused (without asking; prompt_aborted: a tab moved with its prompt open, nobody said stay; changed: one moved without), never closed; some closed is outcome_unknown (reason partial, step partial), never undone or closed again. Without Firefox\'s check or close nothing is closed (unsupported). While a group close waits its tabs are not pinned, moved, grouped or ungrouped (closing). One requestId makes, changes, ungroups or closes once.',
      pages: `page text <tab> and page snapshot <tab> read the document the named tab shows now (never the selected tab or another window's): its rendered DOM as BesidePageChild walks it for the AI's reads too, not the OS accessibility tree. Read: visible text nodes of the composed tree from the body (open shadow roots, slotted content once), one line each, and of its visible HTTP(S) frames of any origin (also another process's), breadth first, up to ${PAGE_LIMITS.frames}; page snapshot also lists its controls (a[href], button, input, textarea, select, role button/link, plus scrollable containers marked scrollable:true) that are visible and enabled, in document order, up to ${PAGE_LIMITS.elements}, with a name from aria-label, aria-labelledby, label, placeholder or title (a link or button: its text) and a select's options (value, label, disabled; ${PAGE_LIMITS.options} of ${PAGE_LIMITS.optionValue} characters). Never read: what a field holds (text fields, textareas, selects' current choice, editable content), password, file and hidden fields, hidden, inert or aria-hidden content and what is under it, display:none, visibility hidden/collapse and opacity 0, scripts, styles, noscript and templates, closed shadow roots, canvas and image content, frames that are hidden or have no box, and frames that are not HTTP(S) documents (about:blank, srcdoc, data:, the PDF viewer: skippedFrames.notWeb). Bounds: ${PAGE_LIMITS.text} characters of text per document, 15000 nodes walked per document, ${PAGE_LIMITS.elements} elements, ${PAGE_LIMITS.frames} frames, role and type 64, names and titles 200, URLs 2048 characters, and the whole answer's JSON at most ${PAGE_LIMITS.bytes} bytes of UTF-8, escapes included; at a bound the answer says truncated with cut (which) and the document's textTruncated, and frames past it count in skippedFrames.limit. Within the byte bound the order is the tab's text, its elements, then each frame and its elements; from the first piece that does not fit on, nothing more is answered. A frame that navigates or is removed while it is read is left out (skippedFrames.changed), never mixed in; a read ends its frames at ${PAGE_LIMITS.timeout} ms (cut time, skippedFrames.failed for those not answered). The tab closing or showing another document or URL (a navigation, reload, back or forward, a fragment or pushState) before the answer is stale_reference (document_changed), never a result of two documents. A tab not loaded (lazy, waiting for session restore) is refused (not_loaded) and not loaded; a page that is not a web document is refused with its kind (details.page): internal pages and Firefox's error pages are unsupported, about:blank, file:, data:/blob: (other) and the PDF viewer (pdf) are not_implemented. A page that does not answer in ${PAGE_LIMITS.timeout} ms is browser_unavailable (page_unresponsive). Reading selects, focuses, scrolls, clicks, loads and changes nothing, fires no event in the page, and is not an AI task: it reads AI task tabs too and never reads, spends or clears the AI's element references, nor they its refs. A snapshot (SNAPSHOT_ID) and its element refs (ELEMENT_REF) are this instance's, for any client: they name what they named while the tab shows that document at that URL, and its document is not hidden since (a navigation away, also into the back-forward cache: coming back shows the same document id, its snapshots are gone). A tab moved to another window keeps them (the pagehide of Firefox's browser swap is marked inFrameSwap and does not count). A frame's refs need that frame element to hold the same document too. The app keeps the newest ${PAGE_LIMITS.snapshotsPerTab} snapshots of a tab and ${PAGE_LIMITS.snapshots} in all (older ones name nothing, never another element); every ref of an answer is kept with it. Nothing of a page is kept other than these references, written to a log or sent as an event; a private window's pages are read the same way. page key is not implemented yet. page wait observes the named tab’s current HTTP(S) document at its original URL, or the exact live node of a snapshot/ref. --ready interactive also accepts complete; --ready complete requires complete. --state visible/hidden uses rendered boxes and ancestor visibility, including frame embeddings, without testing viewport intersection or occlusion. --state enabled/disabled checks native or explicit aria-disabled state and requires visible embedding frames. Detach, replacement, navigation or snapshot eviction ends the wait as stale_reference. --timeout is shared by the caller and broker (1–15000 ms, default 5000); expiry is wait_timeout, a closed tab is stale_reference with reason tab_closed. A wait changes no page, selection, focus or AI references. A later request can observe again with the same requestId. page scroll uses native instant scrolling of the explicit tab viewport, current document viewport, or exact snapshot/ref container, with finite bounded CSS pixel axes and observed before/after positions; it does not focus, select tabs or scroll ancestors. page find uses Firefox Finder with explicit text, per-request native callbacks, document/URL lifetime checks and redacted counts; it may scroll/select, move focus within already-focused content and write the native macOS find clipboard in normal windows (not the global paste clipboard or private-window find clipboard). page click/fill/select require explicit tab, snapshot and ref and use an independent CLI preparation token tied to that exact node. They may scroll/focus inside the page, but never select a tab or activate the OS app. click dispatches Gecko document mouse input, fill uses setUserInput for text/search/url/tel/email/number and textarea, and select supports one enabled, uniquely valued option in a single select. Input and option strings are bounded at 2000 UTF-16 units and never echoed; fields are compared in the actor. Results report dispatched/matched/adjusted/rejected, actual value change (null for click), observed input/change/click counts and target lifetime after dispatch. They do not certify saving, submission, popup or navigation completion. Unknown/partial outcomes are outcome_unknown; never retry automatically. CLI actions keep snapshots reusable and do not touch AI refs. Prepared remote document/URL/embedding checks are not a cross-process atomic DOM transaction.`,
      state: 'tabs move, duplicate, pin and mute act on the one named tab the way the tab strip does (dragging a tab, the tab menu\'s Duplicate and Pin, the sound indicator), never on the multiselection and never focusing the app. move --index is the tab\'s 0-based position in tabs list of its window afterwards; pinned tabs come first, a move never pins or unpins and never lands in or next to a tab group or split view (refused). A tab moved to another window keeps its id; a private tab moves between private windows only. A beforeunload prompt open over a tab that moves to another window is closed by Firefox, and the navigation it asked about is refused (prompt_aborted). duplicate opens a copy with a new id, never pinned, in the background, right after the tab; the copy of a pinned tab is placed first after the pinned tabs (Firefox keeps unpinned tabs out of them), not right after it, restored by SessionStore from the tab\'s history; restore says how far that was seen (waiting, restoring, restored). pin and mute set the given value; the same value again changes nothing (changed false). A tab of a conversation\'s task is not moved to another window, pinned or duplicated.',
    },
    // `beside <command> --json`; per-command result schemas are in `schema <command>`.cli.
    cli: { stdout: 'exactly one JSON object; diagnostics go to stderr', success: object({ ok: constant(true), command: str(null, { maxLength: 128 }), result: {} }), failure: CLI_FAILURE,
      // --stream (events subscribe only): NDJSON lines; a start failure is one error line. Never together with --json.
      stream: { stdout: 'one JSON object per line (NDJSON); diagnostics go to stderr', error: STREAM_LINES.error, end: STREAM_LINES.end },
      exitCodes: Object.fromEntries(Object.entries(ERRORS).map(([code, item]) => [code, item.exit])) },
    errors: Object.fromEntries(Object.entries(ERRORS).map(([code, item]) => [code, { exit: item.exit, retryable: item.retryable }])),
  };
}
