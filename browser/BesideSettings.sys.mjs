// Profile-wide settings exposed through the private parent control pipe.
// These are literal pref values. Two of the native switches invert them.
const CATALOG = new Map([
  ['general.smoothScroll', ['부드러운 스크롤을 사용합니다. 기본값은 OS의 동작 줄이기 설정을 따릅니다.', false]],
  ['general.autoScroll', ['가운데 버튼을 눌러 자동 스크롤을 시작할 수 있게 합니다.', false]],
  ['browser.tabs.warnOnClose', ['여러 탭을 닫는 창 닫기에서 Firefox의 확인 조건을 적용합니다.', false]],
  ['browser.tabs.loadInBackground', ['새 탭으로 여는 링크를 기본적으로 뒤쪽에서 엽니다. 설정 화면의 새 탭으로 전환 스위치와 반대입니다.', true]],
  ['browser.download.useDownloadDir', ['저장 위치를 고르는 일반 다운로드에서 기본 폴더를 사용합니다. 설정 화면의 위치를 항상 물어보기 스위치와 반대입니다.', true]],
]);
const SUPPORTED_OS = new Set(['Darwin', 'Linux', 'WINNT']);
const WINDOW_MS = 5000;
let writing = false;

function validRequest(action, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args) || !Object.hasOwn(args, 'deadline') ||
      !Number.isSafeInteger(args.deadline) || args.deadline <= 0 || args.deadline > Date.now() + WINDOW_MS) return false;
  const keys = Object.keys(args);
  if (action === 'list') return keys.length === 1;
  if (!Object.hasOwn(args, 'key') || !CATALOG.has(args.key)) return false;
  if (action === 'describe' || action === 'get') return keys.length === 2;
  if (action !== 'set' && action !== 'reset') return false;
  if (action === 'set' && (!Object.hasOwn(args, 'value') || typeof args.value !== 'boolean')) return false;
  if (Object.hasOwn(args, 'ifRevision') && (typeof args.ifRevision !== 'string' ||
      args.ifRevision.length !== args.key.length + 5 || !args.ifRevision.startsWith(`${args.key}:`) ||
      !/^[01]{4}$/.test(args.ifRevision.slice(args.key.length + 1)))) return false;
  return keys.every(key => ['key', 'deadline', 'ifRevision'].includes(key) || (action === 'set' && key === 'value'));
}

function readState(prefs, key) {
  if (prefs.getPrefType(key) !== prefs.PREF_BOOL) return null;
  const defaultValue = prefs.getDefaultBranch('').getBoolPref(key);
  const hasUserValue = prefs.prefHasUserValue(key);
  const locked = prefs.prefIsLocked(key);
  const effectiveValue = prefs.getBoolPref(key);
  // Even getBranch returns the default for a locked pref. The flag tells us
  // a user value exists, but the public pref API cannot read it while locked.
  const userValue = hasUserValue && !locked ? effectiveValue : null;
  const source = locked ? 'policy' : hasUserValue ? 'user' : 'default';
  const revision = `${key}:${+defaultValue}${+effectiveValue}${+hasUserValue}${+locked}`;
  return { key, type: 'boolean', defaultValue, userValue, effectiveValue, hasUserValue, locked, source, revision };
}

function attribute(state) {
  const [description, uiInverted] = CATALOG.get(state.key);
  return { ...state, description, uiInverted, platforms: ['darwin', 'linux', 'win32'], scope: 'profile', restartRequired: false };
}

function boundary(deadline, isStopping) {
  if (Services.startup.shuttingDown || isStopping?.()) return 'stopping';
  if (Date.now() >= deadline) return 'deadline';
  return null;
}

function read(action, { key, deadline }, isStopping) {
  try {
    const settings = [];
    for (const name of action === 'list' ? CATALOG.keys() : [key]) {
      const state = readState(Services.prefs, name);
      if (!state) return { error: 'setting_type' };
      settings.push(action === 'get' ? state : attribute(state));
    }
    const stopped = boundary(deadline, isStopping);
    if (stopped) return { error: stopped };
    return action === 'list' ? { settings } : { setting: settings[0] };
  } catch {
    return { error: 'setting_read' };
  }
}

function write(action, { key, value, ifRevision, deadline }, isStopping) {
  const unknown = reason => ({ error: 'outcome_unknown', reason });
  const prefs = Services.prefs;
  let before, after;
  try {
    before = readState(prefs, key);
    if (!before) return { error: 'setting_type' };
    if (before.locked || prefs.prefIsLocked(key)) return { error: 'setting_locked' };
    const stopped = boundary(deadline, isStopping);
    if (stopped) return { error: stopped };
    if (ifRevision !== undefined && before.revision !== ifRevision) return { error: 'setting_changed' };
    if (action === 'set' ? before.effectiveValue === value : !before.hasUserValue) {
      return { before, after: before, changed: false };
    }
  } catch {
    return { error: 'setting_read' };
  }

  // Keep the native call, observer notifications and readback in one parent
  // turn. A setter can notify observers synchronously. Errors from this point
  // on may follow an effect. Never compensate or queue another write.
  try {
    if (action === 'set') prefs.setBoolPref(key, value);
    else prefs.clearUserPref(key);
  } catch {
    return unknown('write_failed');
  }
  try {
    after = readState(prefs, key);
    const stopped = boundary(deadline, isStopping);
    if (stopped) return unknown(stopped);
    if (!after) return unknown('readback_failed');
    if (after.locked) return unknown('setting_locked');
    if (after.defaultValue !== before.defaultValue || (action === 'set'
      ? after.effectiveValue !== value : after.hasUserValue || after.effectiveValue !== after.defaultValue)) {
      return unknown('setting_changed');
    }
  } catch {
    return unknown('readback_failed');
  }

  // Use the same active-profile save API as the preferences UI. Gecko may
  // write asynchronously; a successful call is not a durability receipt.
  // clearUserPref also marks native prefs dirty and notifies existing observers.
  try { prefs.savePrefFile(null); }
  catch { return unknown('save_failed'); }
  try {
    const observed = readState(prefs, key);
    const stopped = boundary(deadline, isStopping);
    if (stopped) return unknown(stopped);
    if (!observed) return unknown('readback_failed');
    if (observed.locked) return unknown('setting_locked');
    if (observed.revision !== after.revision) return unknown('setting_changed');
    return { before, after: observed, changed: true };
  } catch {
    return unknown('readback_failed');
  }
}

export function handleSettings(action, args, isStopping) {
  if (!validRequest(action, args)) return { error: 'invalid_params' };
  const stopped = boundary(args.deadline, isStopping);
  if (stopped) return { error: stopped };
  if (!SUPPORTED_OS.has(Services.appinfo.OS)) return { error: 'unsupported' };
  if (action !== 'set' && action !== 'reset') return read(action, args, isStopping);
  if (writing) return { error: 'busy' };
  writing = true;
  try { return write(action, args, isStopping); }
  finally { writing = false; }
}

// Native search preferences: visible engines only, normal default only.
// No URLs, aliases, extension IDs or search templates cross the control pipe.
let searchWriting = false;
export async function handleSearchEngines(action, args, isStopping) {
  const idOK = value => typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f\u007f\ud800-\udfff]/u.test(value);
  const add = action === 'add';
  const templateOK = value => { try { const u = new URL(value); return value.length <= 4096 && !/[\u0000-\u001f\u007f]/.test(value) && ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password && value.includes('%s'); } catch { return false; } };
  if (!args || typeof args !== 'object' || Array.isArray(args) || !['list', 'default', 'add', 'remove'].includes(action) ||
      !Number.isSafeInteger(args.deadline) || args.deadline <= 0 || args.deadline > Date.now() + WINDOW_MS ||
      Object.keys(args).some(key => !(add ? ['deadline', 'name', 'template'] : ['deadline', 'id']).includes(key)) ||
      (add ? !idOK(args.name) || !args.name.trim() || !templateOK(args.template) : action === 'list' ? Object.hasOwn(args, 'id') : !idOK(args.id))) return { error: 'invalid_params' };
  const stop = () => boundary(args.deadline, isStopping);
  if (stop()) return { error: stop() };
  if (searchWriting) return { error: 'busy' };
  const write = action !== 'list';
  if (write) searchWriting = true;
  let applied = false;
  try {
    // Firefox 157 exports this singleton (Services.search is no longer registered).
    const { SearchService: search } = ChromeUtils.importESModule('moz-src:///toolkit/components/search/SearchService.sys.mjs');
    await search.init();
    if (stop()) return { error: stop() };
    let engines = await search.getVisibleEngines();
    if (stop()) return { error: stop() };
    if (engines.length > 256 || engines.some(e => !idOK(e.id) || typeof e.name !== 'string' || e.name.length > 256) ||
        new Set(engines.map(e => e.id)).size !== engines.length) return { error: 'search_limit' };
    const before = search.defaultEngine?.id ?? null;
    let changed = false;
    if (action === 'add' || action === 'remove') {
      if (!Services.policies.isAllowed('installSearchEngine')) return { error: 'refused' };
      if (add && search.getEngineByName(args.name.trim())) return { error: 'invalid_params', reason: 'duplicate_name' };
      const engine = add ? null : engines.find(e => e.id === args.id);
      if (!add && !engine) return { error: 'engine_not_found' };
      if (!add && (engines.length <= 1 || engine === search.defaultEngine || engine === search.defaultPrivateEngine || engine.isAddonEngine || engine.id.startsWith('policy-'))) return { error: 'refused' };
      if (stop()) return { error: stop() };
      applied = true;
      if (add) await search.addUserEngine({ name: args.name.trim(), url: args.template.trim().replace(/%s/, '{searchTerms}') });
      else await search.removeEngine(engine, search.CHANGE_REASON.USER);
      engines = await search.getVisibleEngines();
      const added = add ? search.getEngineByName(args.name.trim()) : null;
      if (add ? !added || !engines.includes(added) : engines.some(e => e.id === args.id)) return { error: 'outcome_unknown' };
      changed = true;
      if (engines.length > 256 || engines.some(e => !idOK(e.id) || typeof e.name !== 'string' || e.name.length > 256)) return { error: 'outcome_unknown' };
    } else if (write) {
      const engine = engines.find(e => e.id === args.id);
      if (!engine) return { error: 'engine_not_found' };
      const { ExtensionSettingsStore: store } = ChromeUtils.importESModule('resource://gre/modules/ExtensionSettingsStore.sys.mjs');
      await store.initialize();
      // Admission after native readiness, immediately before the GUI setter.
      if (stop()) return { error: stop() };
      if (engine.hidden || !search.visibleEngines.includes(engine)) return { error: 'engine_not_found' };
      applied = true;
      await search.setDefault(engine, search.CHANGE_REASON.USER);
      if (store.getSetting('default_search', 'defaultSearch') !== null) {
        store.select(store.SETTING_USER_SET, 'default_search', 'defaultSearch');
      }
      changed = before !== args.id;
    }
    if (stop()) return { error: applied ? 'outcome_unknown' : stop() };
    const current = search.defaultEngine?.id ?? null;
    if (action === 'default' && current !== args.id) return { error: 'outcome_unknown' };
    const result = { engines: engines.map(e => ({ id: e.id, name: e.name })), defaultId: current, changed };
    if (new TextEncoder().encode(JSON.stringify(result)).length > 32768) return { error: applied ? 'outcome_unknown' : 'search_limit' };
    return result;
  } catch { return { error: applied ? 'outcome_unknown' : 'search_unavailable' }; }
  finally { if (write) searchWriting = false; }
}

// A fixed projection of Firefox's Connection Settings, never proxy credentials.
const NETWORK = {
  mode: ['type', 'int'], http: ['http', 'string'], httpPort: ['http_port', 'int'],
  ssl: ['ssl', 'string'], sslPort: ['ssl_port', 'int'], socks: ['socks', 'string'], socksPort: ['socks_port', 'int'],
  socksVersion: ['socks_version', 'int'], bypass: ['no_proxies_on', 'string'], pac: ['autoconfig_url', 'string'],
};
const MODES = { direct: 0, manual: 1, pac: 2, auto: 4, system: 5 };
let networkWriting = false;
function networkValue(key, value) {
  if (key === 'mode') return Object.hasOwn(MODES, value);
  if (key.endsWith('Port')) return Number.isInteger(value) && value >= 0 && value <= 65535;
  if (key === 'socksVersion') return value === 4 || value === 5;
  if (typeof value !== 'string' || value.length > 4096 || /[\u0000-\u001f\u007f]/.test(value)) return false;
  if (['http', 'ssl', 'socks'].includes(key)) return value === '' || value.length <= 253 && !/[@/:?#\\]/.test(value) && Services.io.isValidHostname(value);
  if (key === 'pac') { try { const u = new URL(value); return ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password; } catch { return value === ''; } }
  return key === 'bypass' && !/[@\\]/.test(value);
}
function networkRead() {
  const p = Services.prefs, values = {}, locked = [];
  for (const [key, [suffix, type]] of Object.entries(NETWORK)) {
    const pref = `network.proxy.${suffix}`;
    let value = type === 'int' ? p.getIntPref(pref) : p.getStringPref(pref);
    if (key === 'mode') value = Object.keys(MODES).find(k => MODES[k] === value) ?? 'unsupported';
    // Existing invalid/credential-bearing strings are not reflected to clients.
    values[key] = networkValue(key, value) ? value : null;
    if (p.prefIsLocked(pref)) locked.push(key);
  }
  return { values, locked, shared: p.getBoolPref('network.proxy.share_proxy_settings'), changed: [] };
}
export async function handleNetwork(action, args, isStopping) {
  if (!['get', 'set'].includes(action) || !args || Array.isArray(args) || !Number.isSafeInteger(args.deadline) || args.deadline <= 0 || args.deadline > Date.now() + WINDOW_MS ||
      Object.keys(args).some(k => k !== 'deadline' && (action !== 'set' || !Object.hasOwn(NETWORK, k) || !networkValue(k, args[k]))) ||
      action === 'set' && Object.keys(args).length < 2) return { error: 'invalid_params' };
  const stop = boundary(args.deadline, isStopping);
  if (stop) return { error: stop };
  if (networkWriting) return { error: 'busy' };
  if (action === 'set') networkWriting = true;
  let applied = false;
  try {
    const before = networkRead();
    if (action === 'get') return before;
    const { ExtensionSettingsStore: store } = ChromeUtils.importESModule('resource://gre/modules/ExtensionSettingsStore.sys.mjs');
    await store.initialize();
    if (store.getSetting('prefs', 'proxy.settings')?.id) return { error: 'refused' };
    const keys = Object.keys(args).filter(k => k !== 'deadline');
    if (keys.some(k => before.locked.includes(k))) return { error: 'setting_locked' };
    const next = { ...before.values, ...args };
    // Shared HTTP/HTTPS UI backup semantics are not changed by this command.
    if (before.shared && keys.some(k => ['http', 'httpPort', 'ssl', 'sslPort'].includes(k))) return { error: 'refused' };
    if (next.mode === 'pac' && !next.pac || next.mode === 'manual' && ['http', 'ssl', 'socks'].some(k => next[k] && !next[`${k}Port`])) return { error: 'invalid_params' };
    networkWriting = true;
    const stopped = boundary(args.deadline, isStopping);
    if (stopped) return { error: stopped };
    // Mode last, as in Connection Settings: configure fields before activation.
    const changed = keys.filter(k => before.values[k] !== args[k]).sort((a, b) => +(a === 'mode') - +(b === 'mode'));
    for (const key of changed) {
      const [suffix, type] = NETWORK[key], pref = `network.proxy.${suffix}`;
      if (Services.prefs.prefIsLocked(pref)) return { error: applied ? 'outcome_unknown' : 'setting_locked' };
      applied = true;
      if (type === 'int') Services.prefs.setIntPref(pref, key === 'mode' ? MODES[args[key]] : args[key]);
      else Services.prefs.setStringPref(pref, args[key]);
    }
    if (applied) Services.prefs.savePrefFile(null);
    const after = networkRead();
    if (boundary(args.deadline, isStopping) || changed.some(k => after.values[k] !== args[k])) return { error: applied ? 'outcome_unknown' : 'deadline' };
    return { ...after, changed };
  } catch { return { error: applied ? 'outcome_unknown' : 'search_unavailable' }; }
  finally { networkWriting = false; }
}
