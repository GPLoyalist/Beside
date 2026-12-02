// Parent-process password manager for Beside, built on Firefox's own login
// storage, autofill, prompts and import/export. The conversation document only
// receives switches, counts and excluded hosts. Usernames reach the assistant
// only through task-tab tools; passwords and the unlock password never leave
// the parent process except into the page form Firefox fills.
import { setTimeout, clearTimeout } from 'resource://gre/modules/Timer.sys.mjs';

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  LoginExport: 'resource://gre/modules/LoginExport.sys.mjs',
  LoginHelper: 'resource://gre/modules/LoginHelper.sys.mjs',
  LoginManagerParent: 'resource://gre/modules/LoginManagerParent.sys.mjs',
  MigrationUtils: 'resource:///modules/MigrationUtils.sys.mjs',
  OSKeyStore: 'resource://gre/modules/OSKeyStore.sys.mjs',
  PrivateBrowsingUtils: 'resource://gre/modules/PrivateBrowsingUtils.sys.mjs',
});

// Aside's defaults: auto lock 1 week, auto-submit on, password check 30 days,
// agents allowed while unlocked.
const PREFS = {
  enabled: ['signon.rememberSignons', 'bool'],
  autofill: ['signon.autofillForms', 'bool'],
  autoSubmit: ['beside.passwords.autoSubmit', 'bool', true],
  disableInPrivate: ['beside.passwords.disableInPrivate', 'bool', false],
  insecure: ['signon.autofillForms.http', 'bool'],
  autoLock: ['beside.passwords.autoLockMinutes', 'int', 10080],
  verifyDays: ['beside.passwords.verifyDays', 'int', 30],
  agentAccess: ['beside.passwords.agentAccess', 'string', 'while-unlocked'],
};
const CHOICES = {
  autoLock: [15, 60, 240, 480, 1440, 10080, -1],
  verifyDays: [0, 14, 30, 90],
  agentAccess: ['always', 'while-unlocked', 'never'],
};
const TOUCH_ID = 'beside.passwords.touchId';
const VERIFIED_AT = 'beside.passwords.verifiedAt';
const SUBDOMAINS = 'signon.includeOtherSubdomainsInLookup';
const QUERIES = new Set(['PasswordManager:findLogins', 'PasswordManager:autoCompleteLogins']);
const CAPTURES = new Set(['PasswordManager:onFormSubmit', 'PasswordManager:onPasswordEditedOrGenerated',
  'PasswordManager:ShowDoorhanger', 'PasswordManager:updateDoorhangerSuggestions']);
// macOS composes "<app> is trying to <reason>"; Korean ends with "하려고 합니다".
const REASONS = {
  unlock: '비밀번호 관리자 잠금 해제', enroll: 'Touch ID 잠금 해제 설정', export: '저장된 비밀번호 내보내기',
  clear: '저장된 비밀번호 삭제', agent: 'AI 에이전트의 비밀번호 사용 허용', setPassword: '잠금 비밀번호 설정',
};

const token = () => Cc['@mozilla.org/security/internalkeytoken;1'].createInstance(Ci.nsIPKCS11Token);
const sdr = () => Cc['@mozilla.org/security/sdr;1'].getService(Ci.nsISecretDecoderRing);
const nowSeconds = () => Math.floor(Date.now() / 1000);
const secretPath = () => PathUtils.join(PathUtils.profileDir, 'beside', 'password-unlock.json');
const readPref = ([name, type, fallback]) => type === 'bool' ? Services.prefs.getBoolPref(name, fallback ?? false) :
  type === 'int' ? Services.prefs.getIntPref(name, fallback ?? 0) : Services.prefs.getStringPref(name, fallback ?? '');

// Aside accepts a bare host: no path, query, credentials or port.
export function normalizeHost(value) {
  if (typeof value !== 'string' || value.length > 253) return null;
  const text = value.trim().toLowerCase();
  if (!text) return null;
  try {
    const url = new URL(text.includes('://') ? text : 'https://' + text);
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.pathname !== '/' ||
        url.search || url.hash || url.username || url.password || url.port) return null;
    return url.hostname;
  } catch { return null; }
}

export const BesidePasswords = {
  initialized: false,
  listeners: new Set(),
  publishTimer: null,
  lockTimer: null,
  unlockedAt: 0,
  unlocking: null,
  biometricLogin: false,
  promptCancelledAt: 0,

  init() {
    if (this.initialized) return;
    this.initialized = true;
    Services.prefs.addObserver('signon.', this);
    Services.prefs.addObserver('beside.passwords.', this);
    for (const topic of ['passwordmgr-storage-changed', 'passwordmgr-crypto-login', 'passwordmgr-crypto-loginCanceled',
      'passwordmgr-primary-pw-changed', 'perm-changed', 'quit-application-granted']) Services.obs.addObserver(this, topic);
    if (token().hasPassword && token().isLoggedIn) this.unlockedAt = Date.now();
    this.scheduleLock();
  },

  observe(subject, topic, data) {
    if (topic === 'quit-application-granted') { clearTimeout(this.lockTimer); return; }
    // "cleared" has no permission subject; other changes must be login exclusions.
    if (topic === 'perm-changed' && subject && subject.QueryInterface(Ci.nsIPermission).type !== 'login-saving') return;
    if (topic === 'passwordmgr-crypto-login') {
      // Typing the unlock password in Firefox's own prompt also counts as the
      // periodic check; a Touch ID unlock does not.
      if (!this.biometricLogin) Services.prefs.setIntPref(VERIFIED_AT, nowSeconds());
      this.unlockedAt = Date.now();
      this.scheduleLock();
    }
    if (topic === 'nsPref:changed' && data === PREFS.autoLock[0]) this.scheduleLock();
    this.publish();
  },

  listen(callback) {
    this.listeners.add(callback);
    return () => this.listeners.delete(callback);
  },

  publish() {
    clearTimeout(this.publishTimer);
    this.publishTimer = setTimeout(async () => {
      if (!this.listeners.size) return;
      const state = await this.state().catch(() => null);
      if (!state) return;
      for (const callback of this.listeners) { try { callback(state); } catch { /* closed panel */ } }
    }, 50);
  },

  locked() {
    const t = token();
    return t.hasPassword && !t.isLoggedIn;
  },

  touchIdAvailable() {
    return lazy.OSKeyStore.canReauth() && token().hasPassword;
  },

  verificationDue() {
    const days = readPref(PREFS.verifyDays);
    return days > 0 && nowSeconds() - Services.prefs.getIntPref(VERIFIED_AT, 0) > days * 86400;
  },

  async state() {
    const t = token();
    let count = 0;
    // Counting reads only the plain index; it never asks for the unlock password.
    try { count = await Services.logins.countLoginsAsync('', '', ''); } catch { /* storage unavailable */ }
    const excluded = [];
    try {
      for (const origin of Services.logins.getAllDisabledHosts().slice(0, 200)) {
        try { const url = new URL(origin); excluded.push({ origin, host: url.protocol === 'https:' ? url.host : url.protocol + '//' + url.host }); }
        catch { /* skip malformed permission */ }
      }
    } catch { /* storage unavailable */ }
    const state = Object.fromEntries(Object.entries(PREFS).map(([key, pref]) => [key, readPref(pref)]));
    return {
      ...state,
      match: Services.prefs.getBoolPref(SUBDOMAINS, true) ? 'domain' : 'host',
      count, excluded,
      primaryPassword: t.hasPassword, locked: t.hasPassword && !t.isLoggedIn,
      canTouchId: lazy.OSKeyStore.canReauth(),
      touchId: Services.prefs.getBoolPref(TOUCH_ID, false) && t.hasPassword,
    };
  },

  // Requests come from the browser-owned conversation document after
  // BesideShellParent verified it. Every value is checked again here.
  async request(win, data) {
    const action = data?.action;
    let result = null;
    const done = (ok, message) => { result = { action, ok, ...(message ? { message } : {}) }; };
    switch (action) {
      case 'state': break;
      case 'set': done(await this.set(win, data.key, data.value)); break;
      case 'unlock': done(await this.unlock(win)); break;
      case 'password': done(await this.passwordDialog(win, data.mode)); break;
      case 'touch-id': done(data.value === true ? await this.enableTouchId(win) : await this.disableTouchId()); break;
      case 'open-list': this.openList(win); done(true); break;
      case 'import': lazy.MigrationUtils.showMigrationWizard(null, { entrypoint: lazy.MigrationUtils.MIGRATION_ENTRYPOINTS.PASSWORDS }); done(true); break;
      case 'export': done(await this.exportCSV(win)); break;
      case 'clear': done(await this.clearAll(win)); break;
      case 'exclude': {
        const host = normalizeHost(data.host);
        if (!host) { done(false, 'invalid-host'); break; }
        Services.logins.setLoginSavingEnabled('https://' + host, false);
        done(true); break;
      }
      case 'include': {
        if (typeof data.origin !== 'string' || data.origin.length > 300 || !Services.logins.getAllDisabledHosts().includes(data.origin)) { done(false); break; }
        Services.logins.setLoginSavingEnabled(data.origin, true);
        done(true); break;
      }
      default: throw new Error('Unknown password action');
    }
    return { state: await this.state(), ...(result ? { result } : {}) };
  },

  async set(win, key, value, { admit = () => true } = {}) {
    if (!admit()) return false;
    if (key === 'match') {
      if (!['domain', 'host'].includes(value)) return false;
      Services.prefs.setBoolPref(SUBDOMAINS, value === 'domain');
      return true;
    }
    const pref = Object.hasOwn(PREFS, key) && PREFS[key];
    if (!pref) return false;
    const [name, type] = pref;
    if (type === 'bool' && typeof value !== 'boolean') return false;
    if (type !== 'bool' && !CHOICES[key]?.includes(value)) return false;
    // The conversation is ordinary content. Widening agent access while locked
    // needs the person at the Mac, not only a message from that document.
    if (key === 'agentAccess' && value === 'always' && readPref(pref) !== 'always' && !await this.reauth(win, REASONS.agent)) return false;
    if (!admit()) return false;
    if (type === 'bool') Services.prefs.setBoolPref(name, value);
    else if (type === 'int') Services.prefs.setIntPref(name, value);
    else Services.prefs.setStringPref(name, value);
    return true;
  },

  openList(win) {
    win.switchToTabHavingURI('about:logins?entryPoint=mainmenu', true, {
      // about:logins adds the selected login's GUID to the fragment. Reuse
      // that page without discarding its selection or opening a duplicate.
      ignoreQueryString: true, ignoreFragment: 'whenComparing',
      triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
    });
  },

  // Firefox's own dialogs collect the unlock password; the conversation never sees it.
  async passwordDialog(win, mode) {
    const t = token();
    const url = mode === 'remove' ? 'chrome://mozapps/content/preferences/removemp.xhtml' :
      mode === 'change' ? 'chrome://mozapps/content/preferences/changemp.xhtml' : null;
    if (!url || (mode === 'remove' && !t.hasPassword)) return false;
    // Firefox asks for device sign-in before a first primary password when OS auth is on.
    if (!t.hasPassword && lazy.LoginHelper.getOSAuthEnabled() && !await this.osReauth(win, REASONS.setPassword)) return false;
    const accepted = await new Promise(resolve => {
      const dialog = win.openDialog(url, '', 'centerscreen,chrome,dialog,titlebar,resizable=no');
      let acceptedOnce = false;
      dialog.addEventListener('load', () => {
        dialog.document.addEventListener('dialogaccept', () => { acceptedOnce = true; });
        dialog.addEventListener('unload', () => resolve(acceptedOnce), { once: true });
      }, { once: true });
    });
    Services.obs.notifyObservers(null, 'passwordmgr-primary-pw-changed');
    // A stored Touch ID secret belongs to the old password. Turn it off rather
    // than risk a failed check that would lock the store.
    if (accepted && Services.prefs.getBoolPref(TOUCH_ID, false)) await this.disableTouchId();
    if (t.hasPassword && t.isLoggedIn) { this.unlockedAt = Date.now(); Services.prefs.setIntPref(VERIFIED_AT, nowSeconds()); }
    this.scheduleLock();
    return accepted;
  },

  async osReauth(win, reason) {
    if (!lazy.OSKeyStore.canReauth()) return true;
    try { return (await lazy.OSKeyStore.ensureLoggedIn(reason, '', win, false)).authenticated; }
    catch { return false; }
  },

  // The unlock password when one is set, otherwise Touch ID or the Mac password.
  async reauth(win, reason) {
    if (token().hasPassword) {
      try {
        return (await lazy.LoginHelper.requestReauth(win.gBrowser.selectedBrowser, null, reason, '', 'beside_settings')).isAuthorized;
      } catch { return false; }
    }
    return this.osReauth(win, reason);
  },

  async readSecret() {
    try {
      const value = await IOUtils.readJSON(secretPath());
      return typeof value?.secret === 'string' && value.secret.length < 4096 ? value.secret : null;
    } catch { return null; }
  },

  async enableTouchId(win) {
    const t = token();
    if (!this.touchIdAvailable()) return false;
    const reply = await Services.prompt.asyncPromptPassword(win.browsingContext, Services.prompt.MODAL_TYPE_WINDOW,
      'Touch ID로 잠금 해제', '비밀번호 관리자의 잠금 비밀번호를 입력하세요. Touch ID로 잠금을 풀 때 이 Mac의 키체인에 암호화해 보관해요.', '');
    const password = reply.getProperty('ok') ? reply.getProperty('pass') : '';
    if (!password) return false;
    this.biometricLogin = true;
    let correct;
    try { correct = sdr().login(password); } finally { this.biometricLogin = false; }
    if (!correct) {
      Services.prompt.asyncAlert(win.browsingContext, Services.prompt.MODAL_TYPE_WINDOW, 'Touch ID로 잠금 해제', '잠금 비밀번호가 맞지 않아요.');
      return false;
    }
    if (!await this.osReauth(win, REASONS.enroll)) return false;
    let secret;
    try { secret = await lazy.OSKeyStore.encrypt(password); } catch { return false; }
    const path = secretPath();
    await IOUtils.makeDirectory(PathUtils.parent(path), { ignoreExisting: true, createAncestors: true, permissions: 0o700 });
    await IOUtils.writeJSON(path, { version: 1, secret }, { tmpPath: path + '.tmp' });
    await IOUtils.setPermissions(path, 0o600);
    Services.prefs.setIntPref(VERIFIED_AT, nowSeconds());
    Services.prefs.setBoolPref(TOUCH_ID, true);
    if (t.isLoggedIn && !this.unlockedAt) { this.unlockedAt = Date.now(); this.scheduleLock(); }
    return true;
  },

  async disableTouchId() {
    await IOUtils.remove(secretPath(), { ignoreAbsent: true });
    Services.prefs.setBoolPref(TOUCH_ID, false);
    return true;
  },

  // Unlock with the stored secret (Touch ID gated unless `silent`), else the
  // Firefox primary password prompt. `automatic` skips the password prompt so a
  // page load does not raise two dialogs.
  async unlock(win, { automatic = false, silent = false } = {}) {
    if (!this.locked()) return true;
    if (this.unlocking) return this.unlocking;
    const pending = (async () => {
      const touch = Services.prefs.getBoolPref(TOUCH_ID, false) && (silent || !this.verificationDue());
      const secret = touch ? await this.readSecret() : null;
      if (secret) {
        if (!silent) {
          // Touch ID (or the Mac password) on top of this window.
          let authenticated = false;
          try { authenticated = (await lazy.OSKeyStore.ensureLoggedIn(REASONS.unlock, '', win, false)).authenticated; }
          catch { /* cancelled */ }
          // A cancelled Touch ID prompt is an answer; do not follow with a password prompt.
          if (!authenticated) return false;
        }
        let password = null;
        try { password = await lazy.OSKeyStore.decrypt(secret, 'beside-passwords'); } catch { /* key removed or replaced */ }
        if (password !== null) {
          this.biometricLogin = true;
          let ok = false;
          try { ok = sdr().login(password) && token().isLoggedIn; } finally { this.biometricLogin = false; }
          if (ok) {
            this.biometricLogin = true;
            try { Services.obs.notifyObservers(null, 'passwordmgr-crypto-login'); } finally { this.biometricLogin = false; }
            return true;
          }
        }
        // The secret no longer opens this store; fall back to the password.
        await this.disableTouchId();
      }
      if (automatic || silent) return false;
      try { await token().login(); } catch { /* cancelled */ }
      if (this.locked()) return false;
      Services.obs.notifyObservers(null, 'passwordmgr-crypto-login');
      return true;
    })();
    this.unlocking = pending;
    try { return await pending; } finally { this.unlocking = null; this.publish(); }
  },

  async lock() {
    clearTimeout(this.lockTimer); this.lockTimer = null; this.unlockedAt = 0;
    const t = token();
    if (t.hasPassword && t.isLoggedIn) await t.logout().catch(() => {});
    this.publish();
  },

  // Aside locks a fixed time after unlocking, not after idle time.
  scheduleLock() {
    clearTimeout(this.lockTimer); this.lockTimer = null;
    const minutes = readPref(PREFS.autoLock), t = token();
    if (!t.hasPassword || !t.isLoggedIn || minutes <= 0) return;
    if (!this.unlockedAt) this.unlockedAt = Date.now();
    const delay = Math.max(0, this.unlockedAt + minutes * 60000 - Date.now());
    this.lockTimer = setTimeout(() => void this.lock(), Math.min(delay, 2 ** 31 - 1));
  },

  async exportCSV(win, { admit = () => true, onEffect = () => {} } = {}) {
    if (!admit()) return false;
    if (!await this.reauth(win, REASONS.export)) return false;
    if (!admit()) return false;
    const picker = Cc['@mozilla.org/filepicker;1'].createInstance(Ci.nsIFilePicker);
    picker.init(win.browsingContext, '비밀번호 내보내기', Ci.nsIFilePicker.modeSave);
    picker.appendFilter('CSV', '*.csv');
    picker.appendFilters(Ci.nsIFilePicker.filterAll);
    picker.defaultString = 'passwords.csv';
    picker.defaultExtension = 'csv';
    const chosen = await new Promise(resolve => picker.open(resolve));
    if (chosen === Ci.nsIFilePicker.returnCancel) return false;
    if (!admit()) return false;
    onEffect();
    await lazy.LoginExport.exportAsCSV(picker.file.path);
    return true;
  },

  async clearAll(win, { admit = () => true, onEffect = () => {} } = {}) {
    if (!admit()) return false;
    const prompt = Services.prompt;
    const reply = await prompt.asyncConfirmEx(win.browsingContext, prompt.MODAL_TYPE_WINDOW,
      '저장된 비밀번호를 모두 삭제할까요?', '이 프로필에 저장된 로그인과 비밀번호가 영구히 삭제돼요. 잠금 비밀번호는 유지돼요.',
      prompt.BUTTON_TITLE_IS_STRING * prompt.BUTTON_POS_0 + prompt.BUTTON_TITLE_CANCEL * prompt.BUTTON_POS_1 + prompt.BUTTON_POS_1_DEFAULT,
      '삭제', null, null, null, false);
    if (reply.getProperty('buttonNumClicked') !== 0) return false;
    if (!admit()) return false;
    if (!await this.reauth(win, REASONS.clear)) return false;
    if (!admit()) return false;
    onEffect();
    await Services.logins.removeAllUserFacingLoginsAsync();
    return true;
  },

  // Excluded sites and private windows get neither fills, suggestions nor save prompts.
  blocked(origin, browser) {
    if (browser && readPref(PREFS.disableInPrivate) && lazy.PrivateBrowsingUtils.isBrowserPrivate(browser)) return 'private-window';
    try { if (origin && !Services.logins.getLoginSavingEnabled(origin)) return 'site-excluded'; } catch { /* invalid origin */ }
    return null;
  },

  // The patched LoginManagerParent awaits beforeLoginRequest only for these.
  handles(name) {
    return QUERIES.has(name) || CAPTURES.has(name);
  },

  // Returns { value } to answer a page's message in Firefox's place, or null to continue.
  async beforeLoginRequest(actor, name, data) {
    if (!this.handles(name)) return null;
    const browser = actor.getRootBrowser();
    const empty = name === 'PasswordManager:findLogins' ? { logins: [], recipes: [] } :
      name === 'PasswordManager:autoCompleteLogins' ? { logins: [] } : undefined;
    if (this.blocked(actor.origin, browser)) return { value: empty };
    if (!QUERIES.has(name) || !this.locked() || Services.logins.uiBusy || !Services.prefs.getBoolPref(TOUCH_ID, false)) return null;
    // Firefox would prompt for the primary password here; offer Touch ID first.
    const automatic = name === 'PasswordManager:findLogins';
    if (automatic && !data?.options?.showPrimaryPassword) return null;
    if (Date.now() - this.promptCancelledAt < 60000) return { value: empty };
    if (await this.unlock(browser?.ownerGlobal, { automatic: true })) return null;
    // Due for the periodic password check: let Firefox ask for the password itself.
    if (this.verificationDue()) return null;
    this.promptCancelledAt = Date.now();
    return { value: empty };
  },

  // Assistant access to saved logins of a task tab's current page.
  async agentAccess(win, browser, origin) {
    if (!lazy.LoginHelper.enabled) return 'password-manager-off';
    const policy = readPref(PREFS.agentAccess);
    if (policy === 'never') return 'assistant-access-off';
    const blocked = this.blocked(origin, browser);
    if (blocked) return blocked;
    if (!this.locked()) return null;
    if (policy !== 'always') return 'locked';
    // "Always allow": use the Touch ID secret without a prompt, else ask the person.
    if (await this.unlock(win, { silent: true }) || await this.unlock(win)) return null;
    return 'locked';
  },

  async agentOperation(op, { win, browser, global, task, args }) {
    const origin = lazy.LoginHelper.getLoginOrigin(browser.currentURI.spec);
    if (!origin) throw new Error('Unsupported page');
    const unavailable = await this.agentAccess(win, browser, origin);
    if (unavailable) return op === 'list_task_logins' ? { available: false, reason: unavailable, logins: [] } : { filled: false, reason: unavailable };
    const logins = await lazy.LoginManagerParent.searchAndDedupeLogins(origin, {
      ignoreActionAndRealm: true, acceptDifferentSubdomains: Services.prefs.getBoolPref(SUBDOMAINS, true),
    });
    if (browser.browsingContext.currentWindowGlobal !== global) throw new Error('Document changed');
    task.logins ||= new Map();
    const guid = login => login.QueryInterface(Ci.nsILoginMetaInfo).guid;
    if (op === 'list_task_logins') {
      task.logins.clear();
      return { available: true, site: origin, logins: logins.slice(0, 20).map(login => {
        const ref = Services.uuid.generateUUID().toString();
        task.logins.set(ref, { guid: guid(login), origin });
        return { login: ref, username: login.username.slice(0, 200) };
      }) };
    }
    const saved = task.logins.get(args.login);
    const login = saved?.origin === origin && logins.find(item => guid(item) === saved.guid);
    if (!login) return { filled: false, reason: 'unknown-login' };
    const page = global.getActor('BesidePage');
    const field = await page.sendQuery('Beside:LoginField');
    if (!field) return { filled: false, reason: 'no-login-form' };
    if (browser.browsingContext.currentWindowGlobal !== global) throw new Error('Document changed');
    // Firefox fills the form in the page's process; the assistant gets booleans only.
    await global.getActor('LoginManager').fillForm({ browser, inputElementIdentifier: field.identifier, loginFormOrigin: origin, login });
    await new Promise(resolve => win.setTimeout(resolve, 100));
    const fields = await page.sendQuery('Beside:LoginFilled');
    return { filled: fields.username || fields.password, fields };
  },
};

// Authenticated control surface: no credential reads or authentication prompts.
export async function handlePasswords(action, params, deadline) {
  const fail = reason => ({ error: 'passwords_failed', reason });
  const keys = action === 'exclude' ? ['host'] : action === 'include' ? ['origin'] : [];
  if (!['status', 'lock', 'exclude', 'include'].includes(action) || !params || typeof params !== 'object' ||
      Array.isArray(params) || Object.keys(params).some(key => !keys.includes(key)) ||
      keys.some(key => typeof params[key] !== 'string')) return fail('invalid');
  if (action === 'exclude' && !normalizeHost(params.host)) return fail('invalid');
  if (action === 'include') {
    try {
      const url = new URL(params.origin);
      if (params.origin.length > 300 || !['http:', 'https:'].includes(url.protocol) ||
          url.origin !== params.origin || url.username || url.password) return fail('invalid');
    } catch { return fail('invalid'); }
  }
  if (!Number.isFinite(deadline) || Date.now() >= deadline) return fail('deadline');
  let started = false;
  try {
    let state;
    if (action === 'status') state = await BesidePasswords.state();
    else {
      started = true;
      if (action === 'lock') { await BesidePasswords.lock(); state = await BesidePasswords.state(); }
      else {
        const reply = await BesidePasswords.request(null, { action, ...params });
        if (!reply.result?.ok) return fail('invalid');
        state = reply.state;
      }
    }
    // Rebuild every row: never forward GUI state, credentials or raw errors.
    const excluded = state.excluded.flatMap(item => {
      try {
        const url = new URL(item.origin);
        if (!['http:', 'https:'].includes(url.protocol) || url.origin !== item.origin ||
            url.username || url.password || item.origin.length > 300) return [];
        return [{ origin: url.origin }];
      } catch { return []; }
    }).slice(0, 200);
    return { count: Number.isSafeInteger(state.count) && state.count >= 0 ? state.count : 0,
      primaryPassword: state.primaryPassword === true, locked: state.locked === true, excluded };
  } catch { return fail(started ? 'native_failed' : 'read_failed'); }
}

// CLI uses the same GUI methods, with an exact live window and no secret projection.
export async function handlePasswordUI(action, params, deadline, resolveWindow, manager = BesidePasswords) {
  const fail = reason => ({ error: 'passwords_failed', reason });
  if (['import', 'export', 'clear'].includes(action)) {
    if (!params || typeof params.window !== 'string' || Object.keys(params).length !== 1) return fail('invalid');
    const win = resolveWindow(params.window);
    if (!win || win.closed) return fail('window_not_found');
    const rejection = () => win.closed || resolveWindow(params.window) !== win ? 'window_not_found' :
      !Number.isFinite(deadline) || Date.now() >= deadline ? 'deadline' :
      Services.prefs.getBoolPref('pref.privacy.disable_button.view_passwords', false) ||
      (action === 'import' && !Services.policies.isAllowed('profileImport')) ? 'locked' : null;
    const denied = rejection();
    if (denied) return fail(denied);
    let effectStarted = false;
    const onEffect = () => { effectStarted = true; };
    try {
      if (action === 'import') {
        onEffect();
        // As in the existing GUI, a separate native wizard; window is the admitted request owner.
        await lazy.MigrationUtils.showMigrationWizard(null, { entrypoint: lazy.MigrationUtils.MIGRATION_ENTRYPOINTS.PASSWORDS });
      } else {
        const ok = await manager[action === 'export' ? 'exportCSV' : 'clearAll'](win, {
          admit: () => !rejection(), onEffect,
        });
        if (!ok) return fail(effectStarted ? 'native_failed' : rejection() ?? 'auth_cancelled');
      }
      if (rejection()) return fail(effectStarted ? 'native_failed' : rejection());
      return { window: params.window, status: action === 'import' ? 'requested' : 'completed' };
    } catch { return fail(effectStarted ? 'native_failed' : rejection() ?? 'read_failed'); }
  }
  if (!['unlock', 'settings'].includes(action) || !params || typeof params !== 'object' ||
      Array.isArray(params) || typeof params.window !== 'string' ||
      Object.keys(params).some(k => !['window', 'key', 'value'].includes(k)) ||
      (action === 'unlock' && Object.keys(params).length !== 1)) return fail('invalid');
  const writing = Object.hasOwn(params, 'key');
  if (Object.hasOwn(params, 'value') !== writing || (writing && action !== 'settings')) return fail('invalid');
  if (writing) {
    const pref = Object.hasOwn(PREFS, params.key) && PREFS[params.key];
    const valid = params.key === 'match' ? ['domain', 'host'].includes(params.value) :
      pref && (pref[1] === 'bool' ? typeof params.value === 'boolean' : CHOICES[params.key]?.includes(params.value));
    if (!valid) return fail('invalid');
  }
  const win = resolveWindow(params.window);
  if (!win || win.closed) return fail('window_not_found');
  const admit = () => Number.isFinite(deadline) && Date.now() < deadline &&
    !win.closed && resolveWindow(params.window) === win;
  if (!admit()) return fail('deadline');
  const locked = () => writing && Services.prefs.prefIsLocked(params.key === 'match' ? SUBDOMAINS : PREFS[params.key][0]);
  if (locked()) return fail('locked');
  let started = false;
  try {
    if (action === 'unlock') {
      started = true;
      if (!await manager.unlock(win)) return fail('auth_cancelled');
    } else if (writing) {
      started = true;
      if (!await manager.set(win, params.key, params.value, { admit: () => admit() && !locked() })) {
        // set returned false before any setter: authentication/admission did not write.
        if (!win.closed && resolveWindow(params.window) === win && Date.now() >= deadline) return fail('deadline');
        if (win.closed || resolveWindow(params.window) !== win) return fail('window_not_found');
        return fail(locked() ? 'locked' : 'auth_cancelled');
      }
    }
    if (!admit()) return fail(started ? 'native_failed' : 'deadline');
    const state = await manager.state();
    if (!admit()) return fail(started ? 'native_failed' : 'deadline');
    if (action === 'unlock') {
      if (state.locked !== false) return fail('native_failed');
      return { window: params.window, unlocked: true };
    }
    // Only GUI settings: count, usernames, excluded sites and secrets stay private.
    const settings = Object.fromEntries([...Object.keys(PREFS), 'match'].map(k => [k, state[k]]));
    // Unknown existing enum values are unsupported, never normalized or written.
    if (!CHOICES.agentAccess.includes(settings.agentAccess)) settings.agentAccess = null;
    if (writing && settings[params.key] !== params.value) return fail('native_failed');
    return { window: params.window, settings };
  } catch { return fail(started ? 'native_failed' : 'read_failed'); }
}
