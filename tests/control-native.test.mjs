// The browser parent's side of window events, run from its real source:
// browser/BesideControl.sys.mjs (listeners, coalescing, the snapshot barrier,
// PipeWriter) and Beside.readCommands/shutdown, with small Firefox API
// fixtures (windows with tab containers and DOM-style listeners, observers,
// a Subprocess-style pipe whose writes complete when the test says so). The
// service side is the real BrowserBridge, control adapter and broker. Firefox
// itself is verify-headless's job (build/verify_cli.py).
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { execFile } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ERRORS, RESPONSE_FRAME_LIMIT } from '../src/control/protocol.mjs';
import { cliOutput, validate } from '../src/control/registry.mjs';
import { BrowserBridge, CONTROL_EVENT_LIMIT } from '../src/browser-bridge.mjs';
import { browserControl } from '../src/control/browser.mjs';
import { startControlBroker } from '../src/control/broker.mjs';
import { connect } from '../src/control/client.mjs';
import { readRecords } from '../src/control/discovery.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const controlDir = () => join(mkdtempSync(join(realpathSync('/tmp'), 'beside-test-')), 'c');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (check, ms = 5000) => { const end = Date.now() + ms; while (!(await check())) { if (Date.now() > end) throw new Error('timed out'); await pause(5); } };
const turn = () => new Promise(resolve => setImmediate(resolve));
const decode = data => new TextDecoder().decode(data);

// A parent module's real source, with its imports passed in as values.
function load(file, names, imports) {
  const source = readFileSync(join(root, file), 'utf8').replace(/^import [^;]*;\n/gm, '').replace(/^export (const|class) /gm, '$1 ');
  return new Function(...Object.keys(imports), `${source}\nreturn { ${names.join(', ')} };`)(...Object.values(imports));
}

class Target {
  constructor() { this.listeners = []; }
  addEventListener(type, fn, options) { this.listeners.push({ type, fn, once: options?.once === true }); }
  removeEventListener(type, fn) { this.listeners = this.listeners.filter(item => item.type !== type || item.fn !== fn); }
  dispatch(type, event = { type }) {
    for (const item of this.listeners.filter(entry => entry.type === type)) {
      if (item.once) this.removeEventListener(type, item.fn);
      item.fn(event);
    }
  }
}

// What Firefox's web progress reports of a top-level document load
// (nsIWebProgressListener), and the nsresult codes a load ends with. The
// flags are the ones Firefox 157 gave the parent in the app: a start
// 0xF0001 (983041), a stop 0xC0010 (786448).
const W = { STATE_START: 0x1, STATE_STOP: 0x10, STATE_IS_REQUEST: 0x10000, STATE_IS_DOCUMENT: 0x20000, STATE_IS_NETWORK: 0x40000, STATE_IS_WINDOW: 0x80000,
  LOCATION_CHANGE_SAME_DOCUMENT: 0x1, LOCATION_CHANGE_ERROR_PAGE: 0x2, LOCATION_CHANGE_RELOAD: 0x4, LOCATION_CHANGE_SESSION_STORE: 0x10 };
const START = W.STATE_START | W.STATE_IS_REQUEST | W.STATE_IS_DOCUMENT | W.STATE_IS_NETWORK | W.STATE_IS_WINDOW, STOP = W.STATE_STOP | W.STATE_IS_NETWORK | W.STATE_IS_WINDOW;
const NS_BINDING_ABORTED = 0x804B0002, NS_ERROR_UNKNOWN_HOST = 0x804B001E, NS_ERROR_CONNECTION_REFUSED = 0x804B000D;
const NETERROR = 'about:neterror?e=dnsNotFound';

// Windows, tabs and observers as Firefox delivers them to the adapter, and
// the quit path's services: observer notifications, nsIAppStartup.quit (set
// env.quit to script it), main-thread dispatch (env.hold queues it for the
// test to run), PRBool and BrowserGlue's quit source.
function firefox() {
  const windows = [], observers = new Set(), dispatched = [], quitSources = [], quits = [], activations = [];
  let inner = 100;
  // nsIURI as Services.io.newURI makes it: absolute URLs only.
  const uri = value => {
    const url = new URL(value), spec = url.href, bare = text => text.replace(/#.*$/, '');
    return { spec, scheme: url.protocol.slice(0, -1), userPass: url.username || url.password ? `${url.username}:${url.password}` : '', hasRef: spec.includes('#'),
      equals: other => other?.spec === spec, equalsExceptRef: other => typeof other?.spec === 'string' && bare(other.spec) === bare(spec) };
  };
  // The request of a progress notification (RemoteWebProgressRequest): its channel's original URI.
  const request = origin => origin === null ? null : { originalURI: uri(origin), QueryInterface() { return this; } };
  // A tab and its browser. A lazy one (not inserted: no linkedPanel) counts
  // every read of a property that would load it in Firefox (webProgress, documentURI).
  // share: the loaded tab another window adopts (adoptTab -> swapDocShells):
  // the new tab element embeds the same browsing context (its document, web
  // progress and load), so it shares that tab's state.
  // A browsing context other than a tab's top-level one: a frame (its parent's
  // child) or a page opened from another (opener). A set in the parent goes
  // down to its frames (BrowsingContext::DidSet: PreOrderWalk).
  class Frame {
    constructor(parent, flags, opener = null) { this.parent = parent; this.flags = flags; this.opener = opener; this.children = []; this.isDiscarded = false; }
    get top() { return this.parent ? this.parent.top : this; }
    get group() { return this.top === this && this.opener ? this.opener.top.group : this.top.group; }
    get defaultLoadFlags() { return this.flags; }
    set defaultLoadFlags(value) { this.flags = value; for (const child of this.children) child.defaultLoadFlags = value; }
    getAllBrowsingContextsInSubtree() { return [this, ...this.children.flatMap(child => child.getAllBrowsingContextsInSubtree())]; }
    // A frame inside this one (an iframe of its document): made with its flags.
    add() { const child = new Frame(this, this.flags); this.children.push(child); return child; }
  }
  // A tab's top-level browsing context, its flags state.loadFlags while it is
  // the tab's (then its own, discarded: retire); its group's top-level
  // contexts are it and the pages opened from it. A set goes down to every
  // frame, over the frame's own value (BrowsingContext::DidSet in the parent:
  // PreOrderWalk), as Frame's does; the subtree is listed top down (PreOrderWalk).
  const topContext = state => {
    let own = null;
    const context = { isDiscarded: false, children: [], opener: null,
      get top() { return context; },
      get group() { return { getToplevels: () => [context, ...state.popups] }; },
      get currentWindowGlobal() { return state.global; }, get sessionHistory() { return env.sessionHistory(state); },
      get defaultLoadFlags() { return own ? own.flags : state.loadFlags; },
      set defaultLoadFlags(value) { if (own) own.flags = value; else state.loadFlags = value; for (const child of context.children) child.defaultLoadFlags = value; },
      getAllBrowsingContextsInSubtree() { return [context, ...context.children.flatMap(child => child.getAllBrowsingContextsInSubtree())]; },
      retire() { own = { flags: state.loadFlags }; context.isDiscarded = true; } };
    return context;
  };
  function makeTab(win, url = 'about:blank', { lazy = false, label = '', permanentKey = {}, share = null } = {}) {
    const state = share?.state ?? { url, loading: false, global: lazy ? null : { innerWindowId: ++inner }, error: null, dialog: false, loads: [], timers: [], inflight: null, mediaMuted: false,
      history: null, loadFlags: 0, starts: [], context: null, frames: [], images: [], popups: [] };
    // The session history in the parent (SHIP): entries with their IDs, the current index, a traversal asked for (requested).
    if (!lazy && !share) state.history = { entries: [{ ID: ++env.entryIds, url, origin: url, interacted: false, global: state.global, post: false, bfcache: false }], index: 0, requested: -1 };
    // documentGlobal: the window of the tab's document (Node.documentGlobal, chrome only), also once it closed.
    const tab = Object.assign(new Target(), { closing: false, isConnected: true, pinned: false, hidden: false, label, permanentKey, documentGlobal: win, linkedPanel: lazy ? '' : 'panel-' + inner,
      attributes: new Set(lazy ? ['pending'] : []), state, beforeunload: share?.beforeunload ?? false, group: null, splitview: null, hasAttribute(name) { return tab.attributes.has(name); },
      // The sound indicator (MozTabbrowserTab.toggleMuteAudio): a lazy browser's
      // audioMuted is the tab's attribute, and only a loaded one has a media controller to mute.
      toggleMuteAudio() {
        env.toggles.push(tab);
        if (tab.linkedBrowser.audioMuted) { if (tab.linkedPanel) state.mediaMuted = false; tab.attributes.delete('muted'); }
        else { if (tab.linkedPanel) state.mediaMuted = true; tab.attributes.add('muted'); }
      } });
    const touch = () => { if (!tab.linkedPanel) env.lazyReads++; };
    // The top-level BrowsingContextWebProgress: the same object for the tab's life.
    const progress = share?.progress ?? { isTopLevel: true, listeners: new Set(), get isLoadingDocument() { return state.loading; },
      addProgressListener(listener, mask) { progress.listeners.add(listener); env.progressMasks.push(mask); },
      removeProgressListener(listener) { progress.listeners.delete(listener); } };
    tab.progress = progress;
    tab.linkedBrowser = {
      // A XUL <browser> in Firefox 157 has no ownerGlobal; its window is its document's.
      permanentKey, ownerDocument: { defaultView: win },
      get audioMuted() { return tab.linkedPanel ? state.mediaMuted : tab.attributes.has('muted'); },
      get currentURI() { return uri(state.url); },
      get documentURI() { touch(); return state.error ? { spec: state.error } : uri(state.url); },
      get webProgress() { touch(); return progress; },
      // The tab's browsing context: its document, its session history and its
      // default load flags (BrowsingContext.defaultLoadFlags, which every
      // document load in it adds to its own: state.starts), the same one
      // until a process switch replaces it (tab.web.replace).
      get browsingContext() {
        if (!state.global) return null;
        return state.context ??= topContext(state);
      },
      // MozBrowser.canGoBack/canGoForward (RemoteWebNavigation over nsSHistory:
      // CanGoBackFromEntryAtIndex keeps Firefox's user-interaction rule).
      get canGoBack() {
        touch();
        const h = state.history;
        if (!h) return undefined;
        if (!env.requireInteraction) return h.index > 0;
        return h.entries.slice(0, h.index).some(entry => entry.interacted);
      },
      get canGoForward() { touch(); const h = state.history; return h ? h.index < h.entries.length - 1 : undefined; },
      // MozBrowser.goBack/goForward: only when it can (canGoBack/canGoForward); the traversal is Firefox's (env.traverse).
      goBack() { touch(); env.goes.push(['back', tab]); if (tab.linkedBrowser.canGoBack) env.traverse(tab, -1); },
      goForward() { touch(); env.goes.push(['forward', tab]); if (tab.linkedBrowser.canGoForward) env.traverse(tab, 1); },
      // A lazy browser's reload/reloadWithFlags (#createLazyBrowser) inserts it and reloads on SSTabRestoring.
      reload() { tab.linkedBrowser.reloadWithFlags(0); },
      reloadWithFlags(flags) {
        if (!tab.linkedPanel) {
          tab.addEventListener('SSTabRestoring', () => tab.linkedBrowser.reloadWithFlags(flags), { once: true });
          env.insert(tab);
          return;
        }
        env.reload(tab, flags);
      },
      get tabDialogBox() { return state.dialog ? { _tabDialogManager: { hasDialogs: true } } : undefined; },
      loadURI(target, options) {
        if (!tab.linkedPanel) env.insert(tab, false);
        state.loads.push({ spec: target.spec, options });
        // A load the system principal asks for counts as the person's interaction with the entry it leaves (nsDocShell::LoadURI).
        if (options?.triggeringPrincipal?.system && state.history) state.history.entries[state.history.index].interacted = true;
        // A page with a beforeunload handler asks first (PromptParent's tab
        // dialog: DOMWillOpenModalDialog on the browser, bubbling to its window).
        if (tab.beforeunload) {
          state.dialog = true; tab.unload = () => env.navigate(tab, target.spec); env.notify({}, 'common-dialog-loaded');
          windows.find(item => item.gBrowser.tabs.includes(tab))?.dispatch('DOMWillOpenModalDialog',
            { type: 'DOMWillOpenModalDialog', target: tab.linkedBrowser, detail: { inPermitUnload: true, tabPrompt: true } });
          return;
        }
        env.navigate(tab, target.spec);
      },
    };
    // Notifications as the parent receives them from the content process.
    const notify = (method, ...args) => { for (const listener of [...progress.listeners]) listener[method]?.(progress, ...args); };
    tab.web = {
      // The load's channel has its flags before its start is reported: the
      // browsing context's default load flags and its load type's (a loaded
      // tab's Shift+Reload: LOAD_RELOAD_BYPASS_CACHE, state.nextLoadType), which its frames' loads take too.
      start(origin) { state.loadType = state.nextLoadType ?? 0; state.nextLoadType = 0; state.starts.push(state.loadFlags | state.loadType); state.loading = true; state.inflight = origin; notify('onStateChange', request(origin), START, 0); },
      // late: the location is reported before the browser's window global is the new one.
      // global: the document (a page from the back-forward cache comes back as the one it was); flags: added location flags.
      commit(spec, { origin = spec, errorPage = false, late = false, global = null, flags = 0 } = {}) {
        state.url = spec; state.error = errorPage ? NETERROR : null;
        if (state.context) { for (const child of state.context.children) child.isDiscarded = true; state.context.children = []; }
        if (!late) state.global = global ?? { innerWindowId: ++inner };
        notify('onLocationChange', request(origin), uri(spec), (errorPage ? W.LOCATION_CHANGE_ERROR_PAGE : 0) | flags);
        if (late) state.global = { innerWindowId: ++inner };
      },
      fragment(spec) { state.url = spec; notify('onLocationChange', null, uri(spec), W.LOCATION_CHANGE_SAME_DOCUMENT); },
      // SessionStore restoring the tab (RestoreDocShellState -> SetCurrentURIForSessionStore): the
      // URI of the initial document set, no request, nothing loaded (LOCATION_CHANGE_SESSION_STORE).
      sessionStore(spec) { state.url = spec; notify('onLocationChange', null, uri(spec), W.LOCATION_CHANGE_SESSION_STORE); },
      stop(origin, status = 0) { state.loading = false; state.inflight = null; notify('onStateChange', request(origin), STOP, status); },
      // A frame the page loads (an <iframe> parsed in it, env.Frame): a browsing
      // context made then, with the tab's default load flags as its content
      // process has them (BrowsingContext::CreateDetached), whose document
      // loads its own session history entry, a history load like its parent's
      // (MaybeHandleSubframeHistory): its channel's flags are that context's
      // (state.frames). Reported on its own (not top-level) web progress.
      frame(origin, parent = state.context) {
        const child = new Frame(parent, parent.defaultLoadFlags);
        parent.children.push(child);
        state.frames.push({ child, flags: child.defaultLoadFlags | (state.loadType ?? 0) });
        const web = { isTopLevel: false };
        for (const listener of [...progress.listeners]) {
          listener.onStateChange?.(web, request(origin), START, 0);
          listener.onLocationChange?.(web, request(origin), uri(origin), 0);
          listener.onStateChange?.(web, request(origin), STOP, 0);
        }
        return child;
      },
      // An image of the page: its request joins the document's load group,
      // whose flags are the document channel's (nsLoadGroup::SetDefaultLoadRequest).
      image() { state.images.push(state.starts.at(-1)); },
      // A page opened from `opener` (window.open): a top-level context of the
      // same group, with its opener's flags.
      popup(opener = state.context) { const opened = new Frame(null, opener.defaultLoadFlags, opener); state.popups.push(opened); return opened; },
      // A process switch that replaces the tab's browsing context
      // (CanonicalBrowsingContext::ReplacedBy: the flags copied); the old one is discarded.
      replace() { const old = state.context; old.retire(); state.context = topContext(state); },
      // A frame inside the page: its own (not top-level) web progress.
      subframe(origin) {
        const frame = { isTopLevel: false };
        for (const listener of [...progress.listeners]) {
          listener.onStateChange?.(frame, request(origin), START, 0);
          listener.onLocationChange?.(frame, request(origin), uri(origin), 0);
          listener.onStateChange?.(frame, request(origin), STOP, 0);
        }
      },
    };
    return tab;
  }
  const Services = {
    startup: { shuttingDown: false, quit(mode) { quits.push(mode); return env.quit(mode); } },
    tm: { dispatchToMainThread(fn) { if (env.hold) dispatched.push(fn); else setImmediate(fn); } },
    uuid: { generateUUID: () => ({ toString: () => `{${randomBytes(16).toString('hex')}}` }) },
    wm: { getEnumerator: () => [...windows], getMostRecentWindow: () => windows.at(-1) ?? null },
    focus: { activeWindow: null },
    obs: { addObserver(observer) { observers.add(observer); }, removeObserver(observer) { observers.delete(observer); },
      notifyObservers(subject, topic, data) { for (const observer of [...observers]) observer.observe(subject, topic, data); } },
    prefs: { getStringPref: () => '', setStringPref() {}, getBoolPref: (name, value) => name === 'browser.navigation.requireUserInteraction' ? env.requireInteraction : value },
    appinfo: { version: '157.0.1' },
    io: { newURI: value => uri(value) },
    scriptSecurityManager: { getSystemPrincipal: () => ({ system: true }) },
  };
  const Cc = {
    '@mozilla.org/supports-PRBool;1': { createInstance: () => ({ data: false }) },
    '@mozilla.org/browser/browserglue;1': { getService: () => ({ wrappedJSObject: { _registerQuitSource: source => quitSources.push(source) } }) },
    // macOS: activating the app makes its key window the active one, when the OS lets it.
    '@mozilla.org/widget/macdocksupport;1': { getService: () => ({ activateApplication(ignore) {
      activations.push(ignore);
      if (env.activation) { env.appActive = true; Services.focus.activeWindow = env.keyWindow; }
    } }) },
    // ScreenManager::ScreenForRect: the screen the rect overlaps most, else the first; rects in desktop pixels.
    '@mozilla.org/gfx/screenmanager;1': { getService: () => ({ screenForRect(x, y, width, height) {
      const area = s => Math.max(0, Math.min(x + width, s.left + s.width) - Math.max(x, s.left)) * Math.max(0, Math.min(y + height, s.top + s.height) - Math.max(y, s.top));
      const best = env.screens.reduce((most, s) => area(s) > area(most) ? s : most, env.screens[0]);
      return { GetRectDisplayPix(left, top, across, down) { left.value = best.left; top.value = best.top; across.value = best.width; down.value = best.height; } };
    } }) },
  };
  const Ci = { nsISupports: {}, nsISupportsPRBool: {}, nsIAppStartup: { eAttemptQuit: 2 }, nsIMacDockSupport: {}, nsIScreenManager: {},
    nsIWebNavigation: { LOAD_FLAGS_DISALLOW_INHERIT_PRINCIPAL: 0x40000, LOAD_FLAGS_BYPASS_CACHE: 0x100, LOAD_FLAGS_BYPASS_PROXY: 0x200 },
    nsIChannel: {}, nsIRequest: { LOAD_BYPASS_CACHE: 0x200 }, nsIWebProgressListener: W, nsIWebProgress: { NOTIFY_STATE_NETWORK: 0x4, NOTIFY_STATE_WINDOW: 0x8, NOTIFY_LOCATION: 0x80 } };
  const Cr = { NS_BINDING_ABORTED };
  const Components = { isSuccessCode: status => (status >>> 0) < 0x80000000 };
  const ChromeUtils = { generateQI: () => function QueryInterface() { return this; } };
  // SessionStore's closed tabs (History > Recently Closed Tabs) as Firefox 157
  // keeps them (browser/components/sessionstore/SessionStore.sys.mjs). Each
  // tracked window (__SSi) has _closedTabs and closedGroups. A closing tab's
  // state is saved at once when it is worth keeping (#shouldSaveTabState;
  // env.ss.deferSave: not yet), and its last state from the content process
  // arrives later (ss.flush: #onFinalTabStateUpdateComplete), which may save it
  // only then, or drop it. Each save takes the next closedId (never reused) and
  // goes in by closedAt, most recent first, at most max_tabs_undo (25; ss.maxTabsUndo) outside
  // groups. getClosedTabDataForWindow clones the window's tabs and its closed
  // groups' tabs merged by closedAt (#getStateForClosedTabsAndClosedGroupTabs);
  // undoCloseTab takes an index into that list: it checks the target's privacy,
  // removes the entry (and an emptied group), adds a tab at the entry's position
  // when source and target are one window (pinned, in its group if that is open),
  // selects it, then restores it: its history, SSTabRestoring once a promise
  // settled, its page's load (it is selected), SSTabRestored.
  const ss = {
    nextId: 0, clock: Date.UTC(2026, 10, 29), maxTabsUndo: 25, windows: new Map(), dying: new Map(), tracked: 0, undos: [], pending: [], deferSave: false, holdRestore: false, restores: [], fail: null,
    track(win) { win.__SSi = 'window' + ++ss.tracked; ss.windows.set(win, { _closedTabs: [], closedGroups: [], isPrivate: win.private }); },
    // TabState.collect: the tab's history and state, session state included (never listed).
    stateOf(tab) {
      const h = tab.state.history;
      const entries = h ? h.entries.map(entry => ({ url: entry.url, title: tab.label, hasUserInteraction: entry.interacted })) : [{ url: tab.state.url, title: tab.label }];
      return { entries, index: (h ? h.index : 0) + 1, pinned: tab.pinned === true, userContextId: tab.userContextId ?? 0, groupId: tab.group?.id ?? null,
        formdata: { id: { field: 'form-secret' } }, storage: { 'https://example.test': { token: 'storage-secret' } }, scroll: { scroll: '0,10' }, userTypedValue: tab.typed ?? '' };
    },
    shouldSave(state) {
      const url = state.entries[0]?.url;
      return Boolean(url) && !(state.entries.length === 1 && ['about:blank', 'about:home', 'about:newtab', 'about:privatebrowsing'].includes(url) && !state.userTypedValue);
    },
    save(closedTabs, tabData) {
      let index = tabData.closedInTabGroupId ? closedTabs.length : closedTabs.findIndex(item => item.closedAt < tabData.closedAt);
      if (index < 0) index = closedTabs.length;
      tabData.closedId = ss.nextId++;
      closedTabs.splice(index, 0, tabData);
      if (!tabData.closedInTabGroupId && closedTabs.length > ss.maxTabsUndo) closedTabs.splice(ss.maxTabsUndo);
    },
    // A tab closed in this window, made up (a test's own entries, as with
    // setWindowState): saved as #saveClosedTabData saves one.
    saveClosed(win, url, title = url) {
      ss.save(ss.windows.get(win)._closedTabs, { state: { entries: [{ url, title }], index: 1, pinned: false, userContextId: 0, groupId: null }, title, pos: 0,
        closedAt: ss.clock += 1000, closedInGroup: false, closedInTabGroupId: null, sourceWindowId: win.__SSi });
    },
    entryOf(win, tab, group = null) {
      return { state: ss.stateOf(tab), title: tab.label, pos: win.gBrowser.tabs.indexOf(tab), closedAt: ss.clock += 1000, closedInGroup: false,
        closedInTabGroupId: group, sourceWindowId: win.__SSi };
    },
    onTabClose(win, tab) {
      const data = ss.windows.get(win);
      if (!data) return;
      const tabData = ss.entryOf(win, tab);
      if (!ss.deferSave && ss.shouldSave(tabData.state)) ss.save(data._closedTabs, tabData);
      ss.pending.push({ data, tabData });
    },
    // The closing tabs' last states arrive (change: what they say).
    flush(change = () => {}) {
      for (const { data, tabData } of ss.pending.splice(0)) {
        change(tabData.state);
        const index = data._closedTabs.indexOf(tabData), keep = ss.shouldSave(tabData.state);
        if (keep && index < 0) ss.save(data._closedTabs, tabData);
        else if (!keep && index >= 0) data._closedTabs.splice(index, 1);
      }
    },
    // A tab group closed with its tabs (#onTabGroupRemoveRequested): one closed group, first.
    closeGroup(win, group, tabs) {
      const data = ss.windows.get(win);
      const closed = { id: group.id, closedAt: ss.clock += 1000, tabs: [] };
      for (const tab of tabs) {
        const tabData = ss.entryOf(win, tab, group.id);
        if (ss.shouldSave(tabData.state)) ss.save(closed.tabs, tabData);
      }
      data.closedGroups.unshift(closed);
      for (const tab of tabs) { tab.closing = true; win.gBrowser.tabs.splice(win.gBrowser.tabs.indexOf(tab), 1); tab.isConnected = false; }
      win.gBrowser.tabGroups.splice(win.gBrowser.tabGroups.indexOf(group), 1);
      group.isConnected = false;
    },
    unified(data) {
      const result = [];
      let g = 0, t = 0;
      while (g < data.closedGroups.length || t < data._closedTabs.length) {
        const group = data.closedGroups[g], tab = data._closedTabs[t];
        if (g < data.closedGroups.length && (t >= data._closedTabs.length || group.closedAt > tab.closedAt)) {
          group.tabs.forEach((item, index) => { item._originalStateIndex = index; item._originalGroupStateIndex = g; result.push(item); });
          g++;
        } else { tab._originalStateIndex = t; delete tab._originalGroupStateIndex; result.push(tab); t++; }
      }
      return result;
    },
    // A window whose close SessionStore handled (onClose: __SSi gone) still
    // answers from DyingWindowCache until it is gone (#getClonedDataForWindow).
    getClosedTabDataForWindow(win) {
      const data = '__SSi' in win ? ss.windows.get(win) : ss.dying.get(win);
      if (!data) throw new Error('Window is not tracked');
      return structuredClone(ss.unified(data));
    },
    // SessionStore's onClose of a window that is not gone yet: untracked, its data in DyingWindowCache.
    closing(win) { ss.dying.set(win, ss.windows.get(win)); const id = win.__SSi; delete win.__SSi; return () => { win.__SSi = id; ss.dying.delete(win); }; },
    // The History menu's Forget (forgetClosedTab: an index into the window's own _closedTabs).
    forgetClosedTab(win, index) { ss.windows.get(win)._closedTabs.splice(index, 1); },
    undoCloseTab(source, index, target) {
      ss.undos.push({ source, index, target });
      const data = ss.windows.get(source);
      if (!data || !('__SSi' in target)) throw new Error('NS_ERROR_INVALID_ARG');
      if (data.isPrivate !== target.private) throw new Error("Target window doesn't have the same privateness as the source window");
      if (ss.fail === 'before') throw new Error('NS_ERROR_INVALID_ARG');
      const item = ss.unified(data)[index || 0];
      if (!item) throw new Error('Invalid index: not in the closed tabs');
      const set = item._originalGroupStateIndex === undefined ? data._closedTabs : data.closedGroups[item._originalGroupStateIndex].tabs;
      set.splice(item._originalStateIndex, 1);
      data.closedGroups = data.closedGroups.filter(group => group.tabs.length);
      if (ss.fail === 'after') throw new Error('addTrustedTab failed');
      const { state } = item, gBrowser = target.gBrowser;
      const tab = makeTab(target, 'about:blank', { label: '' });
      tab.pinned = state.pinned; tab.userContextId = state.userContextId;
      tab.group = gBrowser.tabGroups.find(group => group.id == state.groupId) ?? null;
      // Tabbrowser keeps pinned tabs first (#insertTabAtIndex).
      const pins = gBrowser.pinnedTabCount;
      let at = source === target ? Math.min(item.pos, gBrowser.tabs.length) : gBrowser.tabs.length;
      at = tab.pinned ? Math.min(at, pins) : Math.max(at, pins);
      gBrowser.tabs.splice(at, 0, tab);
      gBrowser.tabContainer.dispatch('TabOpen', { type: 'TabOpen', target: tab });
      gBrowser.selectedTab = tab;
      const active = Math.min(Math.max(state.index - 1, 0), state.entries.length - 1), url = state.entries[active].url;
      const restore = () => {
        if (!tab.isConnected) return;
        tab.state.history = { entries: state.entries.map(entry => ({ ID: ++env.entryIds, url: entry.url, origin: entry.url, interacted: entry.hasUserInteraction === true,
          global: null, post: false, bfcache: false })), index: active, requested: -1 };
        tab.label = item.title;
        tab.web.sessionStore(url);
        Promise.resolve().then(() => {
          if (!tab.isConnected) return;
          tab.dispatch('SSTabRestoring');
          setTimeout(() => {
            if (!tab.isConnected) return;
            tab.web.start(url);
            tab.web.commit(url);
            tab.state.history.entries[active].global = tab.state.global;
            tab.dispatch('SSTabRestored');
            tab.web.stop(url);
          }, 5).unref();
        });
      };
      if (ss.holdRestore) ss.restores.push(restore); else restore();
      return tab;
    },
  };
  const env = {
    Services, Cc, Ci, Cr, Components, ChromeUtils, ss, windows, observers, dispatched, quitSources, quits, activations, hold: false, makeTab, lazyReads: 0,
    progressMasks: [], redirects: {}, manual: false,
    // The app is in the background unless a test says otherwise; activation is allowed.
    appActive: false, activation: true, keyWindow: null, loadSteps: [5, 20],
    // A load as Firefox runs it, reported later from the content process: a
    // load in progress is aborted, then this one starts, commits its document
    // (after the redirects in env.redirects) and finishes. A host under
    // .invalid fails as Firefox 157 reported it in the app: its stop (an
    // error status), then its error page's document (the same request), and
    // no stop after that. A fragment of the shown page moves within the
    // document. env.manual: the test reports.
    navigate(tab, spec) {
      const { state } = tab;
      for (const timer of state.timers.splice(0)) clearTimeout(timer);
      if (env.manual) return;
      // The load goes on while a tab embeds its browsing context (also after a move to another window).
      const embedded = () => windows.some(item => item.gBrowser.tabs.some(other => other.state === state && !other.closing));
      const later = (fn, ms) => { const timer = setTimeout(() => { if (embedded()) fn(); }, ms); timer.unref(); state.timers.push(timer); };
      const shown = uri(state.url);
      if (spec.includes('#') && shown.equalsExceptRef(uri(spec))) { later(() => { env.addEntry(tab, spec, spec); tab.web.fragment(spec); }, 1); return; }
      state.loading = true;
      const [commit, finish] = env.loadSteps, final = env.redirects[spec] ?? spec;
      later(() => {
        if (state.inflight) tab.web.stop(state.inflight, NS_BINDING_ABORTED);
        tab.web.start(spec);
        later(() => {
          if (/\.invalid\//.test(final)) {
            tab.web.stop(spec, NS_ERROR_UNKNOWN_HOST);
            tab.web.commit(final, { origin: spec, errorPage: true });
            return;
          }
          // HistoryCommit reaches the parent before the location change (bug 1668126).
          env.addEntry(tab, final, spec, { global: { innerWindowId: ++inner } });
          tab.web.commit(final, { origin: spec, global: state.history.entries[state.history.index].global });
          later(() => tab.web.stop(spec), finish);
        }, commit);
      }, 1);
    },
    // The person answers a beforeunload dialog over the tab: stay or leave (PromptParent's DOMModalDialogClosed).
    answerUnload(tab, leave) {
      tab.state.dialog = false;
      const win = windows.find(item => item.gBrowser.tabs.includes(tab));
      win.dispatch('DOMModalDialogClosed', { type: 'DOMModalDialogClosed', target: tab.linkedBrowser, detail: { promptType: 'beforeunload', areLeaving: leave } });
      if (leave) tab.unload(); else tab.stay?.();
      tab.unload = tab.stay = null;
    },
    // ── Session history (SHIP), as the parent sees it ─────────────────────
    // nsISHistory of the tab's top browsing context: index, count, the
    // traversal asked for (requestedIndex) and entries (ID, URI, originalURI,
    // hasUserInteraction).
    entryIds: 0, requireInteraction: true, goes: [], reloads: [], reloadTabs: [], permissionResets: [], dropHistory: false,
    sessionHistory(state) {
      const h = state.history;
      if (!h) return null;
      return { get index() { return h.index; }, get count() { return h.entries.length; }, get requestedIndex() { return h.requested; },
        getEntryAtIndex(i) { const entry = h.entries[i]; if (!entry) throw new Error('NS_ERROR_FAILURE');
          return { ID: entry.ID, URI: uri(entry.url), originalURI: entry.origin ? uri(entry.origin) : null, hasUserInteraction: entry.interacted }; } };
    },
    // A load that commits adds an entry after the current one (the ones after it go).
    addEntry(tab, url, origin, { global = null } = {}) {
      const h = tab.state.history;
      h.entries.splice(h.index + 1);
      h.entries.push({ ID: ++env.entryIds, url, origin, interacted: false, global: global ?? tab.state.global, post: false, bfcache: false });
      h.index = h.entries.length - 1; h.requested = -1;
    },
    // Tabbrowser #insertBrowser of a lazy tab (TabBrowserInserted): its
    // browser with the initial about:blank document, still pending. SessionStore
    // then restores it as Firefox 157 did in the app (lazyTrace): the history
    // (restoreFromParent), the URI of that same initial document
    // (SetCurrentURIForSessionStore), SSTabRestoring (#restoreHistoryComplete:
    // the lazy browser's reload runs then); the load itself is env.reload's
    // (restoring). restore: false for loadURI, which loads it. env.manual: the
    // test reports each step (tab.web.sessionStore, SSTabRestoring).
    insert(tab, restore = true) {
      const { state } = tab;
      tab.linkedPanel = 'panel-' + ++inner;
      state.global = { innerWindowId: ++inner, isInitialDocument: true };
      state.history ??= { entries: [{ ID: ++env.entryIds, url: state.url, origin: state.url, interacted: false, global: null, post: false, bfcache: false }], index: 0, requested: -1 };
      if (!restore || env.manual) return;
      const later = (fn, ms) => { const timer = setTimeout(fn, ms); timer.unref(); state.timers.push(timer); };
      later(() => {
        tab.web.sessionStore(state.url);
        later(() => tab.dispatch('SSTabRestoring'), 1);
      }, 1);
    },
    // CanonicalBrowsingContext::HistoryGo -> nsSHistory: the entry (skipping
    // ones without interaction while the rule is on), beforeunload first
    // (WindowGlobalParent::PermitUnload: a stay resets the requested index),
    // then the load: the same document (a fragment or pushState entry: a
    // location change only), the back-forward cache (FinishRestore: a made-up
    // start for the entry, the index updated, the old document shown again,
    // its location change and stop from the content process), or a load like
    // any other (its HistoryCommit before its location change). env.dropHistory:
    // HistoryGo drops it (same epoch): nothing at all happens.
    traverse(tab, offset) {
      const { state } = tab, h = state.history;
      let index = (h.requested >= 0 ? h.requested : h.index) + offset;
      while (env.requireInteraction && index > 0 && index < h.entries.length - 1 && !h.entries[index].interacted) index += offset;
      if (index < 0 || index >= h.entries.length || env.dropHistory) return;
      const entry = h.entries[index];
      h.requested = index;
      const go = () => {
        for (const timer of state.timers.splice(0)) clearTimeout(timer);
        if (env.manual) return;
        const later = (fn, ms) => { const timer = setTimeout(fn, ms); timer.unref(); state.timers.push(timer); };
        if (entry.global && entry.global === state.global) {
          later(() => { h.index = index; h.requested = -1; tab.web.fragment(entry.url); }, 1);
          return;
        }
        later(() => {
          if (state.inflight) tab.web.stop(state.inflight, NS_BINDING_ABORTED);
          tab.web.start(entry.origin ?? entry.url);
          later(() => {
            h.index = index; h.requested = -1;
            if (!entry.bfcache) entry.global = { innerWindowId: ++inner };
            tab.web.commit(entry.url, { origin: entry.origin ?? entry.url, global: entry.global });
            later(() => tab.web.stop(entry.origin ?? entry.url), env.loadSteps[1]);
          }, env.loadSteps[0]);
        }, 1);
      };
      if (tab.beforeunload && entry.global !== state.global) { env.askUnload(tab, go); tab.stay = () => { h.requested = -1; }; return; }
      go();
    },
    // PromptParent's beforeunload dialog over the tab (DOMWillOpenModalDialog, inPermitUnload).
    askUnload(tab, leave) {
      tab.state.dialog = true; tab.unload = leave; env.notify({}, 'common-dialog-loaded');
      windows.find(item => item.gBrowser.tabs.includes(tab))?.dispatch('DOMWillOpenModalDialog',
        { type: 'DOMWillOpenModalDialog', target: tab.linkedBrowser, detail: { inPermitUnload: true, tabPrompt: true } });
    },
    // webNavigation.reload(flags) -> nsDocShell: a page sent with POST asks
    // first (ConfirmRepost: confirmEx over the tab; env.answerRepost), then
    // beforeunload, then the current entry loads again: a new document whose
    // location change carries LOCATION_CHANGE_RELOAD.
    // A tab SessionStore is restoring (still pending) is not reloaded:
    // SessionStore's onHistoryReload cancels the reload, its flags with it
    // (nsSHistory::Reload), and restores the entry as a history load
    // (initializeRestore -> ReloadCurrentEntry: LOAD_HISTORY), the cache
    // preferred unless the browsing context's default load flags say
    // otherwise (state.starts); as Firefox 157 did in the app: its start (no
    // longer pending), its document (a location change without the reload
    // flag), SSTabRestored, its stop.
    reload(tab, flags) {
      const { state } = tab, h = state.history, entry = h.entries[h.index], restoring = tab.attributes.has('pending');
      env.reloads.push({ tab, flags, restoring, cancelled: restoring });
      const go = () => {
        for (const timer of state.timers.splice(0)) clearTimeout(timer);
        if (env.manual) return;
        const later = (fn, ms) => { const timer = setTimeout(fn, ms); timer.unref(); state.timers.push(timer); };
        later(() => {
          if (state.inflight) tab.web.stop(state.inflight, NS_BINDING_ABORTED);
          tab.attributes.delete('pending');
          // A restore's history load has no bypass of its own (LOAD_HISTORY); a reload's skip-cache flag is its load type's.
          state.nextLoadType = !restoring && flags & 0x100 ? 0x200 : 0;
          tab.web.start(entry.origin ?? entry.url);
          later(() => {
            entry.global = { innerWindowId: ++inner };
            tab.web.commit(entry.url, { origin: entry.origin ?? entry.url, global: entry.global, flags: restoring ? 0 : W.LOCATION_CHANGE_RELOAD });
            // The page's image and frames (env.pageFrames), loaded before its stop.
            if (env.pageFrames) { tab.web.image(); for (const origin of env.pageFrames) tab.web.frame(origin); }
            if (restoring) tab.dispatch('SSTabRestored');
            later(() => tab.web.stop(entry.origin ?? entry.url), env.loadSteps[1]);
          }, env.loadSteps[0]);
        }, 1);
      };
      const unload = () => { if (tab.beforeunload) env.askUnload(tab, go); else go(); };
      if (entry.post) {
        state.dialog = true; env.notify({}, 'common-dialog-loaded');
        windows.find(item => item.gBrowser.tabs.includes(tab))?.dispatch('DOMWillOpenModalDialog',
          { type: 'DOMWillOpenModalDialog', target: tab.linkedBrowser, detail: { inPermitUnload: false, tabPrompt: true } });
        tab.repost = resend => {
          state.dialog = false; tab.repost = null;
          windows.find(item => item.gBrowser.tabs.includes(tab))?.dispatch('DOMModalDialogClosed',
            { type: 'DOMModalDialogClosed', target: tab.linkedBrowser, detail: { promptType: 'confirmEx', areLeaving: resend } });
          if (resend) unload();
        };
        return;
      }
      unload();
    },
    // BrowserWindowTracker: the window exists at once, finishes its delayed startup later.
    tracker: { openWindow({ private: isPrivate = false } = {}) {
      const win = env.open({ private: isPrivate, later: true, url: isPrivate ? 'about:privatebrowsing' : 'about:home' });
      setTimeout(() => env.finish(win), 10);
      return win;
    } },
    // Firefox's quit: by default every window closes and the quit is granted.
    quit() { env.notify(null, 'quit-application-granted'); return true; },
    notify: (subject, topic) => Services.obs.notifyObservers(subject, topic),
    // A quit-application-requested observer (BrowserGlue, downloads): decide(cancel) may open a dialog and cancel.
    onQuitRequested(decide) {
      const observer = { observe: (subject, topic) => { if (topic === 'quit-application-requested') decide(subject); } };
      observers.add(observer);
      return observer;
    },
    open({ tabs = 1, private: isPrivate = false, later = false, url = 'about:home' } = {}) {
      const win = Object.assign(new Target(), { closed: false, windowState: 3, private: isPrivate, gBrowserInit: { delayedStartupFinished: false } });
      const gBrowser = { tabs: [], tabContainer: new Target(), selectedTab: null, tabGroups: [],
        // about:blank loads nothing: the tab shows its first document.
        addTab(spec, options) { env.addTabCalls.push({ spec, options }); const tab = env.addTab(win, 'about:blank'); if (spec !== 'about:blank') env.navigate(tab, spec); return tab; },
        removeTab: (tab, options) => env.removeTab(win, tab, options),
        // The tab menu's Reload Tab: that tab's browser.reload(), after resetting its temporary permissions.
        reloadTab(tab) { env.reloadTabs.push(tab); env.permissionResets.push(tab.linkedBrowser); tab.linkedBrowser.reload(); },
        get pinnedTabCount() { let n = 0; while (gBrowser.tabs[n]?.pinned) n++; return n; },
        moveTabBefore: (tab, target) => env.moveNextTo(win, tab, target, true),
        moveTabAfter: (tab, target) => env.moveNextTo(win, tab, target, false),
        adoptTab: (tab, options) => env.adoptTab(win, tab, options),
        duplicateTab: (tab, now, options) => env.duplicateTab(win, tab, now, options),
        // pinTab: shown, then to the end of the pinned tabs; unpinTab: the first unpinned one.
        pinTab(tab) {
          env.pins.push(['pin', tab]);
          if (tab.pinned) return;
          tab.hidden = false;
          const pinnedCount = gBrowser.pinnedTabCount;
          gBrowser.tabs.splice(gBrowser.tabs.indexOf(tab), 1); gBrowser.tabs.splice(pinnedCount, 0, tab);
          tab.pinned = true; tab.group = null; tab.dispatch('TabPinned');
        },
        unpinTab(tab) {
          env.pins.push(['unpin', tab]);
          if (!tab.pinned) return;
          gBrowser.tabs.splice(gBrowser.tabs.indexOf(tab), 1); tab.pinned = false;
          gBrowser.tabs.splice(gBrowser.pinnedTabCount, 0, tab); tab.dispatch('TabUnpinned');
        },
        // Tab groups (Tabbrowser.addTabGroup, removeTabGroup, ungroupTab, runBeforeUnloadForTabs): env.groups.
        addTabGroup: (tabs, options) => env.groups.add(win, tabs, options),
        removeTabGroup: (group, options) => env.groups.removeGroup(win, group, options),
        ungroupTab: tab => env.groups.ungroupTab(win, tab),
        runBeforeUnloadForTabs: tabs => env.groups.beforeUnload(win, tabs) };
      win.gBrowser = gBrowser;
      for (let n = 0; n < tabs; n++) gBrowser.tabs.push(makeTab(win, url));
      gBrowser.selectedTab = gBrowser.tabs[0] ?? null;
      // window.focus(): raises the window and makes it the app's key window; it
      // is the active window only while the app is active (macOS makeKeyAndOrderFront).
      win.focus = () => { env.keyWindow = win; if (env.appActive) Services.focus.activeWindow = win; };
      win.close = () => { if (!win.closed) env.close(win); };
      // The window's close checks (browser.js WindowIsClosing); a test may replace them.
      win.WindowIsClosing = () => env.windowClosing(win);
      env.shape(win);
      windows.push(win);
      ss.track(win);
      if (!later) env.finish(win);
      return win;
    },
    finish(win) {
      win.gBrowserInit.delayedStartupFinished = true;
      for (const observer of [...observers]) observer.observe(win, 'browser-delayed-startup-finished');
    },
    windowClosing: () => true,
    addTabCalls: [], moves: [], adoptions: [], duplicates: [], restores: [], pins: [], toggles: [], holdRestore: false, untracked: false,
    // Tabbrowser #moveTabNextTo: a pinned tab stays among the pinned ones, an unpinned one after them.
    moveNextTo(win, tab, target, before) {
      const { tabs } = win.gBrowser;
      env.moves.push({ tab, target, before });
      const pinnedCount = win.gBrowser.pinnedTabCount;
      if (tab.pinned && !target?.pinned) { target = tabs[pinnedCount - 1]; before = false; }
      else if (!tab.pinned && target?.pinned) { target = tabs[pinnedCount]; before = true; }
      if (target === tab) return;
      tabs.splice(tabs.indexOf(tab), 1);
      tabs.splice(target ? tabs.indexOf(target) + (before ? 0 : 1) : tabs.length, 0, tab);
      win.gBrowser.tabContainer.dispatch('TabMove', { type: 'TabMove', target: tab });
    },
    // Tabbrowser.adoptTab: a new tab at tabIndex (pinned at the edge of the
    // pinned tabs; its TabOpen names the tab it adopts: adoptedTab), then
    // swapBrowsersAndCloseOther. That refuses a private tab for a normal
    // window (and back): the new tab is removed, null. Otherwise
    // #beginRemoveTab(adoptedByTab, closeWindowWithLastTab: true) runs on the
    // old tab. For any tab but its window's last, the old tab is closing and
    // its TabClose (adoptedBy) fires, which aborts the dialogs over it
    // (TabDialogBox); it is removed after the swap. The window's last tab
    // returns before that (closeWindow && adoptedByTab): no TabClose, not
    // closing; its window is closed at the end of the swap (window.close():
    // closed at once, FinalClose, torn down in a later task), and that
    // window's unload aborts the prompt (SubDialog _onUnload), the old tab
    // element left in it. A loaded tab's browsers are swapped, with their
    // permanentKeys, while a lazy tab's state is copied into a new lazy tab
    // that keeps its own key. An aborted prompt's DOMModalDialogClosed
    // (PromptParent's finally, later) goes to the browser that embeds the page
    // by then: the one in this window.
    adoptTab(win, tab, { tabIndex, selectTab = false } = {}) {
      const source = windows.find(item => item.gBrowser.tabs.includes(tab));
      env.adoptions.push({ tab, tabIndex, selectTab });
      const lazy = !tab.linkedPanel, numPinned = win.gBrowser.pinnedTabCount;
      const copy = makeTab(win, tab.state.url, { lazy, label: tab.label, share: lazy ? null : tab });
      copy.pinned = tabIndex < numPinned || (tab.pinned && tabIndex === numPinned);
      win.gBrowser.tabs.splice(tabIndex, 0, copy);
      win.gBrowser.tabContainer.dispatch('TabOpen', { type: 'TabOpen', target: copy, detail: { adoptedTab: tab } });
      if (source.private !== win.private) { env.closeTab(win, copy); return null; }
      const last = !source.gBrowser.tabs.some(item => !item.closing && item !== tab);
      const abort = () => {
        if (!tab.state.dialog) return;
        tab.state.dialog = false; tab.unload = null; tab.promptAborted = true;
        // Here before any task the parent dispatched meanwhile.
        queueMicrotask(() => windows.find(item => item.gBrowser.tabs.includes(copy))?.dispatch('DOMModalDialogClosed',
          { type: 'DOMModalDialogClosed', target: copy.linkedBrowser, detail: { promptType: 'beforeunload', areLeaving: false } }));
      };
      if (!last) {
        tab.closing = true;
        source.gBrowser.tabContainer.dispatch('TabClose', { type: 'TabClose', target: tab, detail: { adoptedBy: copy } });
        abort();
      }
      // swapBrowsersAndCloseOther: a pending tab's state is copied (isPending), any other's browsers are swapped.
      if (!tab.hasAttribute('pending')) {
        const own = copy.permanentKey;
        copy.permanentKey = copy.linkedBrowser.permanentKey = tab.permanentKey;
        tab.permanentKey = tab.linkedBrowser.permanentKey = own;
      }
      if (tab.attributes.has('muted')) copy.attributes.add('muted');
      if (last) {
        source.closed = true;
        env.soon(() => { env.close(source); abort(); });
      } else {
        source.gBrowser.tabs.splice(source.gBrowser.tabs.indexOf(tab), 1);
        tab.isConnected = false;
        if (source.gBrowser.selectedTab === tab) source.gBrowser.selectedTab = source.gBrowser.tabs.find(item => !item.closing);
      }
      if (selectTab) win.gBrowser.selectedTab = copy;
      return copy;
    },
    // A task of Firefox's own: run in the nested event loop of a
    // beforeunload check when one is waiting (removeTab), else later.
    soon(fn) { if (env.nested) env.inLoop.push(fn); else setImmediate(fn); },
    nested: 0, inLoop: [],
    // SessionStore.duplicateTab: a blank, busy tab now (in the tab's group,
    // never pinned); once the tab's state is flushed (later; env.holdRestore
    // keeps it in env.restores) the copy is restored: SSTabRestoring, its
    // page loads, SSTabRestored.
    duplicateTab(win, tab, now, options = {}) {
      env.duplicates.push({ tab, now, options });
      if (env.untracked) throw new Error('Default view is not tracked');
      const copy = makeTab(win, 'about:blank');
      copy.attributes.add('busy'); copy.group = tab.group;
      win.gBrowser.tabs.splice(Math.max(options.tabIndex ?? win.gBrowser.tabs.length, win.gBrowser.pinnedTabCount), 0, copy);
      win.gBrowser.tabContainer.dispatch('TabOpen', { type: 'TabOpen', target: copy });
      if (options.inBackground === false) win.gBrowser.selectedTab = copy;
      const url = tab.state.url;
      const restore = () => {
        if (!copy.isConnected) return;
        copy.dispatch('SSTabRestoring');
        env.navigate(copy, url);
        setTimeout(() => { if (copy.isConnected) { copy.attributes.delete('busy'); copy.dispatch('SSTabRestored'); } }, 60).unref();
      };
      if (env.holdRestore) env.restores.push(restore); else setTimeout(restore, 5).unref();
      return copy;
    },
    addTab(win, url = 'about:blank', options) { const tab = makeTab(win, url, options); win.gBrowser.tabs.push(tab); win.gBrowser.tabContainer.dispatch('TabOpen'); return tab; },
    // TabClose fires on the tab while it is marked closing (no adoptedBy: not
    // a move); it is removed afterwards without an event.
    closeTab(win, tab = win.gBrowser.tabs.find(item => !item.closing)) {
      tab.closing = true;
      ss.onTabClose(win, tab);
      win.gBrowser.tabContainer.dispatch('TabClose', { type: 'TabClose', target: tab, detail: { adoptedBy: undefined, skipSessionStore: false } });
      win.gBrowser.tabs.splice(win.gBrowser.tabs.indexOf(tab), 1);
      tab.isConnected = false;
      if (win.gBrowser.selectedTab === tab) win.gBrowser.selectedTab = win.gBrowser.tabs[0] ?? null;
    },
    // Tabbrowser.removeTab: a loaded tab with a beforeunload handler asks
    // first (permitUnload: _pendingPermitUnload, a prompt over the tab from
    // PromptParent: DOMWillOpenModalDialog on its browser, in a nested event
    // loop where env.beforeunloadAnswer runs, then the tasks queued meanwhile
    // (env.soon); env.stay says the person stays, DOMModalDialogClosed). A tab
    // adopted by another window meanwhile is closing when permitUnload
    // returns (its TabClose aborted the prompt), or, its window's last tab,
    // its prompt was aborted by that window's close: nothing more is closed
    // (#beginRemoveTab: aTab.closing || !permitUnload). The window's last tab
    // closes the window (browser.tabs.closeWindowWithLastTab).
    removeTab(win, tab, options) {
      env.removals.push({ options });
      if (tab.closing) return;
      if (tab.beforeunload && tab.linkedPanel) {
        tab._pendingPermitUnload = true; tab.state.dialog = true; tab.promptAborted = false;
        win.dispatch('DOMWillOpenModalDialog', { type: 'DOMWillOpenModalDialog', target: tab.linkedBrowser, detail: { inPermitUnload: true, tabPrompt: true } });
        env.notify({}, 'common-dialog-loaded');
        env.nested++;
        try { env.beforeunloadAnswer?.(); while (env.inLoop.length) env.inLoop.shift()(); } finally { env.nested--; }
        tab._pendingPermitUnload = false;
        if (tab.closing || tab.promptAborted) return;
        tab.state.dialog = false;
        win.dispatch('DOMModalDialogClosed', { type: 'DOMModalDialogClosed', target: tab.linkedBrowser, detail: { promptType: 'beforeunload', areLeaving: !env.stay } });
        if (env.stay) return;
      }
      if (win.gBrowser.tabs.filter(item => !item.closing).length === 1) { win.close(); return; }
      env.closeTab(win, tab);
    },
    removals: [],
    // Tab groups as Firefox 157 keeps them (tabbrowser/Tabbrowser.sys.mjs,
    // content/tabgroup.mjs): a <tab-group> holds its tabs, which are one run
    // of the tab strip (gBrowser.tabs here, tab.group their group).
    // addTabGroup throws for no tabs, takes an unused color (nextUnusedColor)
    // and a timestamp id unless given (env.groups.nativeId forces one), puts
    // the group before insertBefore (its group, when it has one) and moves the
    // tabs in, in the order given (group.addTabs: a pinned tab is unpinned
    // first, a tab of another window adopted: not expected here, it throws);
    // a group with no tab is removed and null returned. group.addTabs appends
    // at its end; ungroupTab puts the tab right after the group; ungroupTabs
    // does that from its last tab to its first. A group left without a tab
    // goes a moment later (its MutationObserver: a microtask). The setters of
    // label, color and collapsed set the value only (collapsed changes no
    // selection). runBeforeUnloadForTabs asks each loaded tab with a
    // beforeunload handler in turn, as removeTab does (a nested event loop,
    // env.beforeunloadAnswer, env.stay), and is true when one stays (or its
    // prompt was aborted by a move). removeTabGroup runs that check unless
    // skipPermitUnload, then closes the group's tabs as they are by then:
    // SessionStore keeps a closed group, each tab gets its TabClose; all of
    // the window's tabs close the window instead (closeWindowWithLastTab:
    // env.windowClosing decides, as its many-tabs warning).
    groups: {
      calls: [], sets: [], checks: [], nativeId: null, throwOn: null,
      colors: ['blue', 'purple', 'cyan', 'orange', 'yellow', 'pink', 'green', 'gray', 'red'],
      ownerOf: tab => windows.find(item => item.gBrowser.tabs.includes(tab)) ?? null,
      make(win, { id, color, label = '', collapsed = false }) {
        const values = { label, color, collapsed };
        const group = { id, isConnected: true, win,
          get tabs() { return win.gBrowser.tabs.filter(tab => tab.group === group); },
          get label() { return values.label; }, set label(value) { env.groups.set(group, 'label', value); values.label = value; },
          get color() { return values.color; }, set color(value) { env.groups.set(group, 'color', value); values.color = value; },
          get collapsed() { return values.collapsed; }, set collapsed(value) { env.groups.set(group, 'collapsed', value); values.collapsed = Boolean(value); },
          addTabs(tabs) { env.groups.calls.push(['addTabs', group, [...tabs]]); env.groups.join(win, group, tabs, null); },
          ungroupTabs() { env.groups.calls.push(['ungroupTabs', group]); const tabs = group.tabs; for (let n = tabs.length - 1; n >= 0; n--) env.groups.ungroupTab(win, tabs[n], false); } };
        return group;
      },
      set(group, field, value) { if (env.groups.throwOn === field) throw new Error('setter failed'); env.groups.sets.push([group, field, value]); },
      // The group's MutationObserver: an empty group removes itself.
      sweep() {
        queueMicrotask(() => {
          for (const win of windows) for (const group of [...win.gBrowser.tabGroups]) {
            if (group.isConnected && !group.tabs.length) { win.gBrowser.tabGroups.splice(win.gBrowser.tabGroups.indexOf(group), 1); group.isConnected = false; }
          }
        });
      },
      // Moves `tabs` into `group`, before `anchor` (a tab: addTabGroup) or after its last tab.
      join(win, group, tabs, anchor) {
        const strip = win.gBrowser.tabs;
        for (const tab of tabs) {
          if (env.groups.ownerOf(tab) !== win) throw new Error('adoptTab not expected here');
          if (tab.pinned) win.gBrowser.unpinTab(tab);
        }
        const moved = tabs.filter(tab => !tab.pinned);
        let at;
        if (anchor) at = strip.indexOf(anchor) - strip.slice(0, strip.indexOf(anchor)).filter(tab => moved.includes(tab)).length;
        const rest = strip.filter(tab => !moved.includes(tab));
        if (!anchor) { const last = rest.filter(tab => tab.group === group).at(-1); at = last ? rest.indexOf(last) + 1 : rest.length; }
        rest.splice(at, 0, ...moved);
        strip.splice(0, strip.length, ...rest);
        for (const tab of moved) tab.group = group;
        env.groups.sweep();
      },
      add(win, tabs, { id = null, color = null, label = '', insertBefore = null } = {}) {
        env.groups.calls.push(['addTabGroup', [...(tabs ?? [])], { id, color, label, insertBefore }]);
        if (!tabs?.length) throw new Error('Cannot create tab group with zero tabs or split views');
        const used = windows.flatMap(item => item.gBrowser.tabGroups.map(group => group.color));
        const group = env.groups.make(win, { id: id ?? env.groups.nativeId ?? `${Date.now()}-${Math.round(Math.random() * 100)}`,
          color: color ?? env.groups.colors.find(item => !used.includes(item)) ?? 'blue', label });
        const anchor = insertBefore?.group ? insertBefore.group.tabs[0] : insertBefore;
        win.gBrowser.tabGroups.push(group);
        env.groups.join(win, group, tabs, anchor);
        win.gBrowser.tabGroups.sort((a, b) => win.gBrowser.tabs.indexOf(a.tabs[0]) - win.gBrowser.tabs.indexOf(b.tabs[0]));
        if (!group.tabs.length) { win.gBrowser.tabGroups.splice(win.gBrowser.tabGroups.indexOf(group), 1); group.isConnected = false; return null; }
        return group;
      },
      ungroupTab(win, tab, record = true) {
        if (record) env.groups.calls.push(['ungroupTab', tab]);
        const group = tab.group;
        if (!group) return;
        const strip = win.gBrowser.tabs, rest = strip.filter(item => item !== tab), last = rest.filter(item => item.group === group).at(-1);
        rest.splice(last ? rest.indexOf(last) + 1 : strip.indexOf(tab), 0, tab);
        strip.splice(0, strip.length, ...rest);
        tab.group = null;
        env.groups.sweep();
      },
      async beforeUnload(win, tabs) {
        env.groups.checks.push([...tabs]);
        await null;
        for (const tab of tabs) {
          if (!tab.beforeunload || !tab.linkedPanel || tab.closing) continue;
          const owner = env.groups.ownerOf(tab) ?? win;
          tab._pendingPermitUnload = true; tab.state.dialog = true; tab.promptAborted = false;
          owner.dispatch('DOMWillOpenModalDialog', { type: 'DOMWillOpenModalDialog', target: tab.linkedBrowser, detail: { inPermitUnload: true, tabPrompt: true } });
          env.notify({}, 'common-dialog-loaded');
          env.nested++;
          try { env.beforeunloadAnswer?.(); while (env.inLoop.length) env.inLoop.shift()(); } finally { env.nested--; }
          tab._pendingPermitUnload = false;
          if (tab.closing || tab.promptAborted) return true;
          tab.state.dialog = false;
          owner.dispatch('DOMModalDialogClosed', { type: 'DOMModalDialogClosed', target: tab.linkedBrowser, detail: { promptType: 'beforeunload', areLeaving: !env.stay } });
          if (env.stay) return true;
        }
        return false;
      },
      async removeGroup(win, group, options = {}) {
        env.groups.calls.push(['removeTabGroup', group, { ...options }]);
        if (!options.skipPermitUnload && await env.groups.beforeUnload(win, group.tabs)) return;
        const tabs = group.tabs;
        if (tabs.length === win.gBrowser.tabs.filter(tab => !tab.closing).length) {
          if (env.windowClosing(win) && env.groups.canClose(win) && !win.closed) win.close();
          return;
        }
        const data = ss.windows.get(win), closed = { id: group.id, closedAt: ss.clock += 1000, tabs: [] };
        for (const tab of tabs) { const tabData = ss.entryOf(win, tab, group.id); if (ss.shouldSave(tabData.state)) ss.save(closed.tabs, tabData); }
        data?.closedGroups.unshift(closed);
        for (const tab of tabs) {
          tab.closing = true;
          win.gBrowser.tabContainer.dispatch('TabClose', { type: 'TabClose', target: tab, detail: { adoptedBy: undefined, skipSessionStore: true } });
          win.gBrowser.tabs.splice(win.gBrowser.tabs.indexOf(tab), 1);
          tab.isConnected = false;
          if (win.gBrowser.selectedTab === tab) win.gBrowser.selectedTab = win.gBrowser.tabs[0] ?? null;
        }
        env.groups.sweep();
      },
      // removeTabs of every tab of the window is closeWindow(true, warnAboutClosingWindow):
      // its window.close() runs the window's canClose (browser.js CanCloseWindow;
      // only removeTab of the last tab sets skipNextCanClose), so every loaded
      // browser with a beforeunload handler is asked again, each in a nested
      // event loop, the tabs the window has by then. A prompt aborted by a move
      // stops it (the window stays, unless the move closed it).
      canClose(win) {
        for (const tab of [...win.gBrowser.tabs]) {
          if (win.closed) return false;
          if (!tab.beforeunload || !tab.linkedPanel || tab.closing || !win.gBrowser.tabs.includes(tab)) continue;
          tab._pendingPermitUnload = true; tab.state.dialog = true; tab.promptAborted = false;
          win.dispatch('DOMWillOpenModalDialog', { type: 'DOMWillOpenModalDialog', target: tab.linkedBrowser, detail: { inPermitUnload: true, tabPrompt: true } });
          env.notify({}, 'common-dialog-loaded');
          env.nested++;
          try { env.beforeunloadAnswer?.(); while (env.inLoop.length) env.inLoop.shift()(); } finally { env.nested--; }
          tab._pendingPermitUnload = false;
          if (tab.closing || tab.promptAborted) return false;
          tab.state.dialog = false;
          win.dispatch('DOMModalDialogClosed', { type: 'DOMModalDialogClosed', target: tab.linkedBrowser, detail: { promptType: 'beforeunload', areLeaving: !env.stay } });
          if (env.stay) return false;
        }
        return !win.closed;
      },
      // A group as the app has it (the user made it, or a session restore did), with its tabs.
      open(win, tabs, options = {}) { return env.groups.add(win, tabs, { insertBefore: tabs[0], ...options }); },
    },
    resize(win, state) { win.windowState = state; win.dispatch('sizemodechange'); },
    // A window's frame and size state as Firefox 157 keeps them on macOS
    // (nsCocoaWindow, AppWindow), read through the chrome window: screenX/Y,
    // outerWidth/Height. A frame keeps the window's minimum size (the browser
    // window's min-width) and env.osNudge may move it further (the OS); it
    // shows at once or after env.frameDelay. A new size first puts the window
    // back to its normal state (AppWindow::MoveResize: SetSizeMode(Normal)),
    // counted in env.normalized. Minimize and the return from the Dock end
    // after env.animation ms (windowDidMiniaturize/Deminiaturize; never with
    // env.stall); each change is a sizemodechange. A zoom and its way back are
    // at once (the headless widget) or, with env.zoomSteps, Cocoa's animated
    // [NSWindow zoom:]: the frame moves in that many steps env.zoomStep ms
    // apart after the call, and the state is read from the frame at each
    // step (isZoomed): maximized from the last step but one, normal from the
    // first.
    // window.fullScreen is set at once (mFullscreen), the widget gets there
    // after env.animation (sizemodechange), then, env.eventDelay later, the
    // fullscreen event (FinishFullscreenChange), whose first handler is
    // Firefox's own (FullScreen.toggle: View:FullScreen checked as the flag;
    // win.noCommand: a window without that command); env.fullscreenRefused:
    // the flag goes back without that event. Screens: the primary and one
    // left of and above it.
    screens: [{ left: 0, top: 0, width: 1512, height: 982 }, { left: -1920, top: -300, width: 1920, height: 1080 }],
    frames: [], modes: [], fullscreens: [], normalized: [], animation: 20, eventDelay: 5, stall: false, frameDelay: 0, osNudge: null, fullscreenRefused: false, zoomSteps: 0, zoomStep: 30,
    shape(win) {
      const n = windows.length;
      Object.assign(win, { frame: { x: 40 + 30 * n, y: 60 + 20 * n, width: 1200, height: 800 }, minSize: { width: 500, height: 120 }, normalFrame: null,
        zoomed: false, flag: false, before: 3, noCommand: false, command: { checked: false, hasAttribute: name => name === 'checked' && win.command.checked } });
      win.document = { fullscreenElement: null, getElementById: id => id === 'View:FullScreen' && !win.noCommand ? win.command : null };
      for (const [name, key] of [['screenX', 'x'], ['screenY', 'y'], ['outerWidth', 'width'], ['outerHeight', 'height']]) Object.defineProperty(win, name, { get: () => win.frame[key] });
      Object.defineProperty(win, 'fullScreen', { get: () => win.flag, set: value => env.toFullscreen(win, value) });
      win.moveTo = (x, y) => env.reframe(win, 'moveTo', { x, y });
      win.resizeTo = (width, height) => env.reframe(win, 'resizeTo', { width, height });
      win.moveResize = (x, y, width, height) => env.reframe(win, 'moveResize', { x, y, width, height });
      for (const how of ['minimize', 'maximize', 'restore']) win[how] = () => env.sizeMode(win, how);
    },
    later(fn) { if (!env.stall) setTimeout(fn, env.animation); },
    sizemode(win, state) { win.windowState = state; win.dispatch('sizemodechange'); },
    reframe(win, call, asked) {
      env.frames.push([win, call, { ...asked }]);
      if ('width' in asked && win.windowState !== 3) { env.normalized.push(win); env.unzoom(win); }
      const next = { ...win.frame, ...asked };
      next.width = Math.max(win.minSize.width, next.width); next.height = Math.max(win.minSize.height, next.height);
      Object.assign(next, env.osNudge?.(next));
      const show = () => { win.frame = next; win.dispatch('resize'); };
      if (env.frameDelay) setTimeout(show, env.frameDelay); else show();
    },
    zoom(win) { win.normalFrame = { ...win.frame }; win.zoomed = true; env.glide(win, { x: 0, y: 25, width: 1512, height: 957 }, 1, env.zoomSteps - 1); },
    unzoom(win) {
      const zoomed = win.zoomed;
      win.zoomed = false;
      if (zoomed) env.glide(win, { ...win.normalFrame }, 3, 1); else env.sizemode(win, 3);
    },
    glide(win, to, state, at) {
      const steps = env.zoomSteps, from = { ...win.frame };
      if (!steps) { win.frame = to; env.sizemode(win, state); return; }
      let n = 0;
      const step = () => {
        if (win.closed) return;
        n++;
        win.frame = n === steps ? to : Object.fromEntries(Object.keys(to).map(key => [key, Math.round(from[key] + (to[key] - from[key]) * n / steps)]));
        win.dispatch('resize');
        if (n === Math.max(1, at)) env.sizemode(win, state);
        if (n < steps) setTimeout(step, env.zoomStep);
      };
      setTimeout(step, env.zoomStep);
    },
    // Back from the Dock: zoomed again if it was (Cocoa keeps the zoom), then `then`.
    deminiaturize(win, then) { env.later(() => { env.sizemode(win, win.zoomed ? 1 : 3); then(); }); },
    sizeMode(win, how) {
      env.modes.push([win, how]);
      const state = win.windowState;
      if (how === 'minimize') { if (state !== 2) env.later(() => env.sizemode(win, 2)); return; }
      const finish = () => { if (how === 'maximize' && !win.zoomed) env.zoom(win); if (how === 'restore' && win.zoomed) env.unzoom(win); };
      if (state === 2) env.deminiaturize(win, finish); else finish();
    },
    toFullscreen(win, value) {
      env.fullscreens.push([win, value]);
      if (win.flag === value) return;
      win.flag = value;
      if (env.fullscreenRefused) { env.later(() => { win.flag = !value; }); return; }
      env.later(() => {
        if (value) { win.before = win.windowState; if (win.windowState === 3) win.normalFrame = { ...win.frame }; win.frame = { x: 0, y: 0, width: 1512, height: 982 }; env.sizemode(win, 4); }
        else { win.frame = win.before === 1 ? { x: 0, y: 25, width: 1512, height: 957 } : { ...win.normalFrame }; env.sizemode(win, win.before); }
        setTimeout(() => { win.command.checked = win.flag; win.dispatch('fullscreen'); }, env.eventDelay);
      });
    },
    close(win) {
      win.dispatch('unload'); win.closed = true; windows.splice(windows.indexOf(win), 1); ss.windows.delete(win); delete win.__SSi;
      for (const tab of win.gBrowser.tabs) tab.isConnected = false;
      if (Services.focus.activeWindow === win) Services.focus.activeWindow = null;
    },
    listeners: () => windows.reduce((sum, win) => sum + win.listeners.length + win.gBrowser.tabContainer.listeners.length, 0),
  };
  return env;
}

function parent(env, pages = { tasks: new Map(), handled: [], async handle(request) { pages.handled.push(request.op); return { op: request.op }; } }) {
  const native = load('browser/BesideControl.sys.mjs', ['BesideControl', 'PipeWriter', 'PIPE_EVENT_LIMITS', 'TABS_LIST_BYTES', 'CLOSED_REFS', 'CONTROL_EVENT_BYTES', 'closeTabsWithin'],
    { Services: env.Services, Cc: env.Cc, Ci: env.Ci, Cr: env.Cr, Components: env.Components, ChromeUtils: env.ChromeUtils, PrivateBrowsingUtils: { isWindowPrivate: win => win.private, enabled: env.privateBrowsing !== false, permanentPrivateBrowsing: false },
      setTimeout, clearTimeout, createDownloadsControl: () => ({ dispose() {} }), BrowserWindowTracker: env.tracker, BesidePages: pages, SessionStore: env.ss,
      SitePermissions: { clearTemporaryBlockPermissions: browser => env.permissionResets.push(browser) } });
  const { Beside } = load('browser/Beside.sys.mjs', ['Beside'], { Services: env.Services, Subprocess: {}, AsyncShutdown: {}, setTimeout, clearTimeout,
    attachPanel: () => ({}), BesidePages: pages, BesidePasswords: {}, BesideControl: native.BesideControl, PipeWriter: native.PipeWriter });
  return { ...native, Beside, pages };
}

// A Subprocess-style process. stdin.write(Uint8Array) returns a Promise that
// settles a turn later, or only when the test releases it (stalled). What it
// writes reaches `input` (the service's reading end) as written, in one chunk
// per turn (joined), or cut in the middle of lines (split).
function pipe(mode = 'each') {
  const input = new PassThrough(), lines = [], readers = [], delivered = [];
  let carry = '', scheduled = false;
  const flush = () => { scheduled = false; if (carry) { input.write(carry); carry = ''; } };
  const deliver = text => {
    delivered.push(text);
    const all = carry + text;
    const cut = mode === 'each' ? all.length : mode === 'joined' ? 0 : carry.length + Math.ceil(text.length / 2);
    if (cut) input.write(all.slice(0, cut));
    carry = all.slice(cut);
    if (carry && !scheduled) { scheduled = true; setImmediate(flush); }
  };
  const proc = {
    input, delivered, writes: 0, outstanding: 0, most: 0, stalled: false, held: [], closedWith: undefined, killed: false,
    stdin: {
      write(data) {
        assert.ok(data instanceof Uint8Array, 'the parent writes encoded bytes');
        proc.writes++; proc.outstanding++; proc.most = Math.max(proc.most, proc.outstanding);
        const text = decode(data);
        return new Promise((resolve, reject) => {
          const complete = (ok = true) => {
            proc.outstanding--;
            if (ok) { deliver(text); resolve({ bytesWritten: data.byteLength }); }
            else reject(Object.assign(new Error('File closed'), { errorCode: 1 }));
          };
          if (proc.stalled) proc.held.push(complete); else setImmediate(complete);
        });
      },
      async close(force = false) { proc.closedWith = force; if (force) for (const complete of proc.held.splice(0)) complete(false); },
    },
    stdout: {
      readString() { return lines.length ? Promise.resolve(lines.shift()) : new Promise(resolve => readers.push(resolve)); },
      async close() {},
    },
    stderr: { async close() {} },
    async kill() { proc.killed = true; proc.send(''); },
    // A line from the service to the parent ('' ends the pipe).
    send(line) { if (readers.length) readers.shift()(line); else lines.push(line); },
    release() { proc.stalled = false; for (const complete of proc.held.splice(0)) complete(); },
  };
  return proc;
}

// The parent and the service connected by one pipe, with the real broker.
async function system(t, { mode = 'each', setup = () => {} } = {}) {
  const env = firefox();
  setup(env);
  const native = parent(env);
  const proc = pipe(mode);
  const bridge = new BrowserBridge(proc.input, message => proc.send(JSON.stringify(message) + '\n'));
  void native.Beside.readCommands(proc, '');
  const directory = controlDir();
  const broker = await startControlBroker({ directory, profile: { id: 'c3'.repeat(16), idSource: 'profile' }, browser: browserControl(bridge, () => true) });
  t.after(async () => { await broker.close(); bridge.close(); proc.send(''); });
  broker.changed();
  await until(() => native.BesideControl.watching);
  return { env, native, proc, bridge, broker, directory };
}

async function subscription(t, directory) {
  const connection = await connect(readRecords(directory).records[0]);
  t.after(() => connection.close());
  const result = { order: [], events: [], ack: null, end: null };
  await connection.subscribe('events.subscribe', {}, {
    onStart: ack => { result.order.push('subscribed'); result.ack = ack; },
    onEvent: event => { result.order.push('event'); result.events.push(event); },
    onEnd: value => { result.order.push('end'); result.end = value; },
  });
  return result;
}
const seqOf = cursor => Number(cursor.split('.')[1]);
const key = row => JSON.stringify([row.id, row.private, row.tabCount, row.state]);
// The windows a client knows: its snapshot, then its events up to `seq`.
function apply(snapshot, events, seq) {
  const state = new Map(snapshot.windows.map(row => [row.id, key(row)]));
  for (const event of events) {
    if (event.seq > seq) break;
    assert.notEqual(event.name, 'events.lost', 'no event may be lost here');
    if (event.topic !== 'window') continue;
    if (event.name === 'window.closed') state.delete(event.data.window.id);
    else state.set(event.data.window.id, key(event.data.window));
  }
  return [...state.values()].sort();
}
const truth = native => native.BesideControl.windows().map(key).sort();
const caughtUp = (client, seq) => () => (client.events.at(-1)?.seq ?? seqOf(client.ack.cursor)) >= seq;

for (const mode of ['each', 'joined', 'split']) {
  test(`snapshot barrier (${mode} pipe chunks): changes before a snapshot are written before its answer, none after it; snapshot plus later events is the real state`, { timeout: 20000 }, async t => {
    let w1;
    const { env, native, directory } = await system(t, { mode, setup: env => { w1 = env.open({ tabs: 1 }); } });
    const a = await subscription(t, directory);
    assert.deepEqual(a.ack.snapshot.windows.map(key).sort(), truth(native));
    // Within the coalescing interval, right before the next snapshot: a private
    // window opens and gets two tabs, another window opens and closes, the first
    // window gets a tab and is maximized.
    const w2 = env.open({ tabs: 1, private: true });
    env.addTab(w2); env.addTab(w2);
    const w3 = env.open();
    env.close(w3);
    // Closed with a change still being coalesced, its unload not yet delivered.
    const w4 = env.open();
    env.addTab(w4);
    w4.closed = true; env.windows.splice(env.windows.indexOf(w4), 1);
    env.addTab(w1); env.resize(w1, 1);
    const b = await subscription(t, directory);
    assert.deepEqual(b.ack.snapshot.windows.map(key).sort(), truth(native));
    // Nothing happened since b's snapshot, so a second snapshot names the same
    // position: no event about earlier changes was written after b's answer.
    const c = await subscription(t, directory);
    assert.equal(c.ack.cursor, b.ack.cursor);
    assert.deepEqual(c.ack.snapshot.windows, b.ack.snapshot.windows);
    await until(caughtUp(a, seqOf(b.ack.cursor)));
    assert.deepEqual(apply(a.ack.snapshot, a.events, seqOf(b.ack.cursor)), b.ack.snapshot.windows.map(key).sort());
    const before = a.events.filter(event => event.seq <= seqOf(b.ack.cursor));
    const id1 = native.BesideControl.windowId(w1);
    const id3 = before.find(event => event.name === 'window.opened' && !event.data.window.private && event.data.window.id !== id1)?.data.window.id;
    assert.ok(id3 && !native.BesideControl.windows().some(row => row.id === id3));
    assert.ok(before.some(event => event.name === 'window.closed' && event.data.window.id === id3), 'the window opened and closed before the snapshot is reported');
    const id4 = native.BesideControl.windowId(w4);
    assert.deepEqual(before.filter(event => event.data.window?.id === id4).map(event => event.name), ['window.opened', 'window.changed', 'window.closed']);
    w4.dispatch('unload');
    await pause(150);
    assert.equal(b.events.length, 0, 'b has no event: every change happened before its snapshot');

    // After the snapshot: a tab, a tab closing, and the private window closing.
    env.addTab(w2); env.closeTab(w1);
    const d = await subscription(t, directory);
    env.close(w2);
    const e = await subscription(t, directory);
    for (const [barrier, client] of [[d, a], [d, b], [d, c], [e, a], [e, b], [e, c], [e, d]]) {
      await until(caughtUp(client, seqOf(barrier.ack.cursor)));
      assert.deepEqual(apply(client.ack.snapshot, client.events, seqOf(barrier.ack.cursor)), barrier.ack.snapshot.windows.map(key).sort());
    }
    assert.deepEqual(e.ack.snapshot.windows.map(key).sort(), truth(native));
    for (const client of [a, b, c, d, e]) assert.deepEqual(client.order.slice(0, 1), ['subscribed']);
    assert.ok(seqOf(d.ack.cursor) > seqOf(b.ack.cursor) && seqOf(e.ack.cursor) > seqOf(d.ack.cursor));
  });
}

test('PipeWriter: one unfinished write at a time; events bounded by count and bytes even when no write completes; answers are kept; the drop is reported in place', async () => {
  const env = firefox();
  const { PipeWriter, PIPE_EVENT_LIMITS } = parent(env);
  let calls = 0;
  const stuck = new PipeWriter(() => { calls++; return new Promise(() => {}); });
  const closed = { name: 'window.closed', window: { id: 'w' + '1'.repeat(16), private: false } };
  let accepted = 0;
  for (let batch = 0; batch < 8; batch++) for (let n = 0; n < 256; n++) if (stuck.event(closed)) accepted++;
  assert.equal(calls, 1, 'one write started; the rest wait for it');
  assert.ok(stuck.pending.events <= PIPE_EVENT_LIMITS.events && stuck.pending.eventBytes <= PIPE_EVENT_LIMITS.bytes);
  assert.equal(stuck.pending.lines, accepted);
  assert.equal(stuck.pending.lost, 2048 - accepted);
  // An answer is never dropped, and the loss is reported before it.
  assert.equal(stuck.send({ type: 'browser-result', id: 'r1', ok: true, value: {} }), true);
  const queued = stuck.queue.map(item => JSON.parse(decode(item.data)));
  assert.deepEqual(queued.slice(-2).map(item => item.type === 'browser-result' ? item.id : item.event.name), ['events.lost', 'r1']);
  assert.equal(queued.at(-2).event.count, 2048 - accepted);
  assert.equal(stuck.pending.lost, 0);
  // The byte bound holds with a smaller budget.
  const small = new PipeWriter(() => new Promise(() => {}), { events: 1000, bytes: 1024 });
  for (let n = 0; n < 100; n++) small.event(closed);
  assert.ok(small.pending.eventBytes <= 1024 && small.pending.events < 100 && small.pending.lost > 0);
  assert.equal(await stuck.drain(20), false, 'a drain that cannot finish ends at its bound');
  stuck.close();
  assert.equal(stuck.event(closed), false);
  assert.deepEqual(stuck.pending, { lines: 1, bytes: 0, events: 0, eventBytes: 0, lost: 0 });
});

test('PipeWriter: writes in order after each completion; dropped events are reported where they were dropped; late completion or failure after close changes nothing', async () => {
  const env = firefox();
  const { PipeWriter } = parent(env);
  const written = [], settle = [];
  let open = 0, most = 0;
  const writer = new PipeWriter(data => new Promise((resolve, reject) => {
    written.push(JSON.parse(decode(data))); open++; most = Math.max(most, open);
    settle.push({ resolve: () => { open--; resolve(); }, reject: error => { open--; reject(error); } });
  }), { events: 3, bytes: 64 * 1024 });
  const event = n => ({ name: 'window.closed', window: { id: 'w' + String(n).repeat(16), private: false } });
  const names = () => written.map(item => item.type === 'browser-result' ? item.id : item.event.name === 'events.lost' ? `lost:${item.event.count}` : item.event.window.id[1]);
  assert.deepEqual([1, 2, 3, 4, 5].map(n => writer.event(event(n))), [true, true, true, false, false]);
  assert.deepEqual(names(), ['1']);
  settle[0].resolve(); await turn();
  // Room for one more line only: the report waits until it fits.
  assert.deepEqual(names(), ['1', '2']);
  settle[1].resolve(); await turn();
  // The report is queued behind 3; still one write at a time.
  assert.deepEqual(names(), ['1', '2', '3']);
  assert.equal(most, 1);
  assert.equal(writer.event(event(6)), true);
  writer.send({ type: 'browser-result', id: 'r', ok: true });
  for (let n = 2; n < 6; n++) { settle[n].resolve(); await turn(); }
  assert.deepEqual(names(), ['1', '2', '3', 'lost:2', '6', 'r']);
  assert.equal(most, 1);
  assert.equal(await writer.drain(1000), true);
  assert.deepEqual(writer.pending, { lines: 0, bytes: 0, events: 0, eventBytes: 0, lost: 0 });

  // A failed write: the pipe's reader is gone, the writer stops.
  writer.event(event(7)); writer.event(event(8));
  settle[6].reject(new Error('File closed')); await turn();
  assert.equal(writer.closed, true);
  assert.equal(written.length, 7);
  assert.equal(writer.event(event(9)), false);
  // Closed while a write is unfinished: its late completion writes nothing more.
  const late = [];
  const other = new PipeWriter(() => new Promise(resolve => { late.push(resolve); }));
  other.event(event(1)); other.event(event(2));
  other.close();
  late[0](); await turn();
  assert.equal(late.length, 1);
  assert.deepEqual(other.pending, { lines: 0, bytes: 0, events: 0, eventBytes: 0, lost: 0 });
});

test('a stalled service pipe: the parent keeps at most one write unfinished, drops past its bound, and the service learns exactly how many events it lost; AI answers still arrive', { timeout: 20000 }, async t => {
  const { env, native, proc, bridge, directory } = await system(t, { setup: env => { env.open(); } });
  const a = await subscription(t, directory);
  proc.stalled = true;
  let produced = 0;
  for (let n = 0; n < 400; n++) { env.close(env.open({ private: n % 2 === 0 })); produced += 2; }
  const writer = native.Beside.writer;
  assert.equal(proc.held.length, 1);
  assert.equal(proc.most, 1, 'never more than one write unfinished');
  assert.ok(writer.pending.events <= native.PIPE_EVENT_LIMITS.events && writer.pending.eventBytes <= native.PIPE_EVENT_LIMITS.bytes);
  assert.ok(writer.pending.lost > 0);
  // An AI page answer is queued (with the loss report before it), never dropped.
  const page = bridge.request('read', 'scope-1');
  await until(() => writer.pending.lost === 0);
  assert.equal(proc.held.length, 1);
  proc.release();
  assert.deepEqual(await page, { op: 'read' });
  const barrier = await subscription(t, directory);
  await until(caughtUp(a, seqOf(barrier.ack.cursor)));
  const windowEvents = a.events.filter(event => event.topic === 'window').length;
  const lost = a.events.filter(event => event.name === 'events.lost');
  assert.ok(lost.length >= 1 && lost.every(event => event.data.reason === 'browser_queue'));
  assert.equal(windowEvents + lost.reduce((sum, event) => sum + event.data.count, 0), produced);
  assert.equal(proc.most, 1);
});

test('shutdown: pending changes are written first; a service that stops reading is closed by force within the bound; the next pipe gets its own writer', { timeout: 20000 }, async () => {
  // A reading service: the unreported change reaches it before stdin closes normally.
  {
    const env = firefox();
    const win = env.open();
    const native = parent(env);
    const proc = pipe();
    void native.Beside.readCommands(proc, JSON.stringify({ type: 'browser-request', id: 'w', op: 'control-watch' }) + '\n');
    await until(() => native.BesideControl.watching);
    native.Beside.process = proc;
    env.addTab(win);
    await native.Beside.shutdown();
    const lines = proc.delivered.map(text => JSON.parse(text));
    assert.deepEqual(lines.map(line => line.type === 'browser-result' ? line.id : line.event.name), ['w', 'window.changed']);
    assert.equal(proc.closedWith, false);
    assert.equal(env.listeners(), 0, 'every window listener is removed');
    assert.equal(env.observers.size, 0);
  }
  // A service that never completes a write: shutdown ends within its bound and closes by force.
  {
    const env = firefox();
    const win = env.open();
    const native = parent(env);
    const proc = pipe();
    void native.Beside.readCommands(proc, JSON.stringify({ type: 'browser-request', id: 'w', op: 'control-watch' }) + '\n');
    await until(() => native.BesideControl.watching && proc.delivered.length === 1);
    native.Beside.process = proc;
    proc.stalled = true;
    for (let n = 0; n < 50; n++) env.close(env.open());
    env.addTab(win);
    const started = Date.now();
    await native.Beside.shutdown();
    assert.ok(Date.now() - started < 2500, 'bounded');
    assert.equal(proc.closedWith, true);
    assert.equal(proc.held.length, 0, 'the unfinished write was failed by the forced close');
    assert.equal(native.Beside.writer, null);
  }
  // A new pipe: the old one's late completion writes nothing more, and events go to the new one only.
  {
    const env = firefox();
    env.open();
    const native = parent(env);
    const first = pipe(), second = pipe();
    const watch = JSON.stringify({ type: 'browser-request', id: 'w', op: 'control-watch' }) + '\n';
    void native.Beside.readCommands(first, watch);
    await until(() => native.BesideControl.watching && first.delivered.length === 1);
    first.stalled = true;
    env.close(env.open()); env.close(env.open());
    assert.equal(first.held.length, 1);
    const firstWriter = native.Beside.writer;
    void native.Beside.readCommands(second, watch);
    await until(() => native.BesideControl.watching && second.delivered.length === 1);
    assert.equal(firstWriter.closed, true);
    first.release(); first.send('');
    await turn();
    assert.equal(first.writes, 2, 'nothing was written to the old pipe after it was replaced');
    env.close(env.open());
    await until(() => second.delivered.length === 3);
    assert.deepEqual(second.delivered.slice(1).map(text => JSON.parse(text).event.name), ['window.opened', 'window.closed']);
    assert.equal(native.Beside.writer.closed, false);
    second.send('');
    await until(() => native.Beside.writer === null);
  }
});

// ── app.quit through the parent's real quit path ─────────────────────────────
async function quitting(t, setup = () => {}) {
  const world = await system(t, { setup });
  const connection = await connect(readRecords(world.directory).records[0]);
  t.after(() => connection.close());
  const stream = await subscription(t, world.directory);
  const steps = () => stream.events.filter(event => event.name === 'operation.changed').map(event => [event.data.operation.state, event.data.operation.step]);
  return { ...world, connection, stream, steps };
}
const lineOf = text => JSON.parse(text);
const progressOf = proc => proc.delivered.map(lineOf).filter(line => line.type === 'control-event' && line.event.name === 'quit.progress').map(line => line.event.step);

test('app.quit in the parent: answered first, then run as the Dock menu quits (quit request, then eAttemptQuit); each step reaches the operation in pipe order', { timeout: 20000 }, async t => {
  const world = await quitting(t);
  const { result } = await world.connection.request('app.quit');
  assert.deepEqual([result.joined, result.operation.state, result.operation.step], [false, 'accepted', 'requested']);
  await until(() => world.broker.operations[0]?.step === 'quitting');
  await until(() => world.steps().length === 4);
  assert.deepEqual(world.steps(), [['accepted', 'requested'], ['running', 'asking'], ['running', 'closing'], ['running', 'quitting']]);
  assert.deepEqual(world.env.quits, [2], 'nsIAppStartup.quit(eAttemptQuit), once');
  assert.deepEqual(world.env.quitSources, ['OS']);
  // The answer to control-quit was written before any of the quit's progress.
  const lines = world.proc.delivered.map(lineOf);
  const answer = lines.findIndex(line => line.type === 'browser-result' && line.value?.accepted === true);
  const first = lines.findIndex(line => line.type === 'control-event' && line.event.name === 'quit.progress');
  assert.ok(answer >= 0 && answer < first, 'answered before it ran');
  assert.deepEqual(progressOf(world.proc), ['asking', 'closing', 'quitting'], 'granted is reported once');
  // Granted is as far as the app reports; a second quit joins it.
  assert.equal((await world.connection.request('app.quit')).result.joined, true);
  assert.equal(world.native.BesideControl.quitting, null);
  assert.deepEqual([...world.env.observers], [world.native.BesideControl], 'the quit observers are removed');
});

test('app.quit in the parent: a dialog and a "no" is declined (cancelled by the user); a "no" without a dialog is refused; a beforeunload dialog while closing; an exception fails; nothing answers a dialog', { timeout: 30000 }, async t => {
  const cases = [
    ['open-tabs prompt, cancelled', world => world.onQuitRequested(cancel => { world.notify({}, 'common-dialog-loaded'); cancel.data = true; }), ['asking', 'prompt', 'declined'], ['cancelled', 'declined'], 0],
    ['vetoed without a dialog', world => world.onQuitRequested(cancel => { cancel.data = true; }), ['asking', 'refused'], ['failed', 'refused'], 0],
    ['beforeunload prompt, stay', world => { world.quit = () => { world.notify({}, 'common-dialog-loaded'); return false; }; }, ['asking', 'closing', 'prompt', 'declined'], ['cancelled', 'declined'], 1],
    ['a window refuses silently', world => { world.quit = () => false; }, ['asking', 'closing', 'refused'], ['failed', 'refused'], 1],
    ['prompt, then quit', world => world.onQuitRequested(() => world.notify({}, 'common-dialog-loaded')), ['asking', 'prompt', 'closing', 'quitting'], ['running', 'quitting'], 1],
    ['quit throws', world => { world.quit = () => { throw new Error('NS_ERROR_FAILURE'); }; }, ['asking', 'closing', 'failed'], ['failed', 'failed'], 1],
  ];
  for (const [label, setup, progress, final, quitCalls] of cases) {
    const world = await quitting(t, setup);
    const { result } = await world.connection.request('app.quit');
    await until(() => progressOf(world.proc).length === progress.length);
    await until(() => { const op = world.broker.operations.find(item => item.id === result.operation.id); return op.state === final[0] && op.step === final[1]; });
    assert.deepEqual(progressOf(world.proc), progress, label);
    assert.equal(world.env.quits.length, quitCalls, label);
    const op = world.broker.operations[0];
    if (final[0] === 'cancelled') assert.deepEqual(op.error.details, { by: 'user' }, label);
    // interaction_required was reported while the dialog was open.
    if (progress.includes('prompt')) await until(() => world.steps().some(([state]) => state === 'interaction_required'));
  }
});

test('app.quit in the parent: cancelled before it starts never runs; a cancel during it (as a nested event loop would deliver it) is too late; shutting down or a closed pipe refuses or drops it', { timeout: 30000 }, async t => {
  {
    const world = await quitting(t, firefoxWorld => { firefoxWorld.hold = true; });
    const { result } = await world.connection.request('app.quit');
    await until(() => world.env.dispatched.length === 1);
    const cancelled = await world.connection.request('operations.cancel', { params: { id: result.operation.id } });
    assert.deepEqual([cancelled.result.operation.state, cancelled.result.operation.error.details], ['cancelled', { by: 'client' }]);
    world.env.dispatched.shift()();
    await pause(50);
    assert.deepEqual(world.env.quits, [], 'a cancelled quit never asks Firefox to quit');
    assert.deepEqual(progressOf(world.proc), []);
  }
  {
    let id = null, late = null, control = null;
    const world = await quitting(t, firefoxWorld => firefoxWorld.onQuitRequested(cancel => {
      firefoxWorld.notify({}, 'common-dialog-loaded');
      // While the dialog is open the parent still answers the pipe: a cancel now finds it started.
      late = control.answer('control-quit-cancel', { operation: id });
      cancel.data = true;
    }));
    control = world.native.BesideControl;
    world.env.hold = true;
    const { result } = await world.connection.request('app.quit');
    id = result.operation.id;
    await until(() => world.env.dispatched.length === 1);
    world.env.dispatched.shift()();
    assert.deepEqual(late, { cancelled: false });
    await until(() => world.broker.operations[0].state === 'cancelled');
    assert.deepEqual(world.broker.operations[0].error.details, { by: 'user' });
    await assert.rejects(world.connection.request('operations.cancel', { params: { id: `op_${world.broker.instanceId}_99` } }), { code: 'operation_not_found' });
    // Already cancelled (by the person): answered again as it is.
    assert.deepEqual((await world.connection.request('operations.cancel', { params: { id } })).result.operation.error.details, { by: 'user' });
  }
  {
    const world = await quitting(t, firefoxWorld => { firefoxWorld.Services.startup.shuttingDown = true; });
    const { result } = await world.connection.request('app.quit');
    await until(() => world.broker.operations[0].state === 'failed');
    assert.deepEqual([world.broker.operations[0].error.code, world.env.quits.length], ['app_stopping', 0]);
    assert.equal(result.operation.id, world.broker.operations[0].id);
  }
  {
    const world = await quitting(t, firefoxWorld => { firefoxWorld.hold = true; });
    await world.connection.request('app.quit');
    await until(() => world.env.dispatched.length === 1);
    world.native.BesideControl.disconnect();
    world.env.dispatched.shift()();
    assert.deepEqual(world.env.quits, [], 'nobody follows it any more: dropped');
  }
});

test('quit progress lines are answers, not events: with the event queue full and the pipe stalled they are kept, after the loss report', { timeout: 20000 }, async t => {
  const world = await quitting(t);
  world.proc.stalled = true;
  for (let n = 0; n < 400; n++) world.env.close(world.env.open());
  await world.connection.request('app.quit');
  world.proc.release();
  await until(() => world.broker.operations[0]?.step === 'quitting', 8000);
  assert.deepEqual(progressOf(world.proc), ['asking', 'closing', 'quitting']);
  await until(() => world.stream.events.some(event => event.name === 'events.lost'));
});

// ── Windows and tabs: the real CLI process -> broker -> pipe -> parent ───────
// The CLI runs as its own process, through the launch boundary (it can never
// reach LaunchServices); the parent is the real BesideControl on the fixtures.
const BOUNDARY = pathToFileURL(join(root, 'tests/launch-boundary.mjs')).href;
function beside(directory, args) {
  return new Promise(resolve => {
    execFile(process.execPath, [`--import=${BOUNDARY}`, join(root, 'cli/beside.mjs'), ...args, '--json'],
      { env: { PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8', BESIDE_CONTROL_DIR: directory }, encoding: 'utf8', timeout: 30000, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const json = (() => { try { return JSON.parse(stdout); } catch { return null; } })();
        resolve({ code: error ? error.code : 0, stdout, stderr, json });
      });
  });
}
// One --json object within the command's declared contract, with its code's exit.
async function run(world, name, args) {
  const result = await beside(world.directory, args);
  assert.equal(result.stdout.trim().split('\n').length, 1, result.stdout + result.stderr);
  assert.equal(validate(cliOutput(name).stdout, result.json), null, JSON.stringify(result.json));
  assert.equal(result.code, result.json.ok ? 0 : ERRORS[result.json.error.code].exit, result.stderr);
  return result.json;
}
const ok = json => { assert.equal(json.ok, true, JSON.stringify(json.error)); return json.result; };
const failed = (json, code) => { assert.equal(json.ok, false); assert.equal(json.error.code, code, JSON.stringify(json.error)); return json.error; };
const windowIdOf = (world, win) => world.native.BesideControl.windowId(win);
const tabIdOf = (world, tab) => world.native.BesideControl.tabId(tab);
const closeSteps = proc => proc.delivered.map(lineOf).filter(line => line.type === 'control-event' && line.event.name === 'close.progress').map(line => line.event.step);

test('tabs list: every tab of every window (normal, private, AI task, internal, error, not yet loaded) with stable ids; nothing is loaded to list it, nothing is hidden', { timeout: 30000 }, async t => {
  const world = await system(t, { setup: ff => { ff.open({ tabs: 0 }); ff.open({ tabs: 0, private: true }); } });
  const ff = world.env;
  const [main, secret] = ff.windows;
  const web = ff.addTab(main, 'https://example.test/a', { label: '  예시   페이지 ' });
  const prefs = ff.addTab(main, 'about:preferences', { label: '설정' });
  const lazy = ff.addTab(main, 'https://example.test/restored', { lazy: true, label: '복원 대기' });
  const failing = ff.addTab(main, 'https://example.test/x'); failing.state.error = 'about:neterror?e=connectionFailure';
  const file = ff.addTab(main, 'file:///Users/someone/notes.txt');
  const task = ff.addTab(main, 'https://example.test/task'); task.pinned = true;
  const hidden = ff.addTab(main, 'https://example.test/hidden'); hidden.hidden = true;
  const privateTab = ff.addTab(secret, 'https://example.test/private');
  main.gBrowser.selectedTab = web;
  world.native.pages.tasks.set('scope', { tabs: new Map([['ai', task]]) });
  const list = ok(await run(world, 'tabs.list', ['tabs', 'list']));
  assert.equal(list.instanceId, world.broker.instanceId);
  assert.deepEqual([list.total, list.truncated, list.tabs.length], [8, false, 8]);
  const byId = new Map(list.tabs.map(row => [row.id, row]));
  const row = tab => byId.get(tabIdOf(world, tab));
  assert.deepEqual([row(web).page, row(web).selected, row(web).title, row(web).index, row(web).windowId], ['web', true, '예시 페이지', 0, windowIdOf(world, main)]);
  assert.deepEqual([row(prefs).page, row(prefs).url], ['internal', 'about:preferences']);
  assert.deepEqual([row(lazy).page, row(lazy).pending, row(lazy).loading, row(lazy).document], ['web', true, false, null]);
  assert.equal(ff.lazyReads, 0, 'listing never touches what would load a lazy tab');
  assert.equal(row(failing).page, 'error');
  assert.equal(row(file).page, 'file');
  assert.deepEqual([row(task).owner, row(task).pinned, row(web).owner], ['ai', true, 'user']);
  assert.equal(row(hidden).hidden, true);
  assert.deepEqual([row(privateTab).private, row(privateTab).windowId], [true, windowIdOf(world, secret)]);
  assert.ok(list.tabs.every(item => /^t[a-f0-9]{16}$/.test(item.id) && (item.document === null || /^d\d+$/.test(item.document))));
  // --window narrows; an id of a window that is not there is a stale reference, not an empty list.
  const one = ok(await run(world, 'tabs.list', ['tabs', 'list', '--window', windowIdOf(world, secret)]));
  assert.deepEqual(one.tabs.map(item => item.id), [tabIdOf(world, privateTab)]);
  failed(await run(world, 'tabs.list', ['tabs', 'list', '--window', 'w' + '0'.repeat(16)]), 'stale_reference');
  failed(await run(world, 'tabs.list', ['tabs', 'list', '--window', 'nope']), 'usage_error');
  // A tab dragged to another window: Firefox moves its permanentKey to the new tab element; the id stays.
  const moved = ff.addTab(secret, 'https://example.test/a', { permanentKey: web.permanentKey });
  ff.closeTab(main, web);
  const after = ok(await run(world, 'tabs.list', ['tabs', 'list']));
  assert.equal(after.tabs.find(item => item.id === row(web).id).windowId, windowIdOf(world, secret));
  assert.equal(tabIdOf(world, moved), row(web).id);
  // Window events carry no URL or title (the explicit list is a different scope).
  const stream = await subscription(t, world.directory);
  assert.ok(stream.ack.snapshot.windows.every(item => Object.keys(item).sort().join() === 'id,private,state,tabCount'));
});

test('tabs list: a very large answer stops at its byte bound with the real total, and fits one control frame', { timeout: 30000 }, async t => {
  const world = await system(t, { setup: ff => ff.open({ tabs: 0 }) });
  const [win] = world.env.windows;
  for (let n = 0; n < 400; n++) world.env.addTab(win, `https://example.test/${n}/${'p'.repeat(3000)}`, { label: '제목'.repeat(200) });
  const result = await beside(world.directory, ['tabs', 'list']);
  const list = ok(result.json);
  assert.deepEqual([list.total, list.truncated], [400, true]);
  assert.ok(list.tabs.length > 50 && list.tabs.length < 400, String(list.tabs.length));
  assert.ok(list.tabs.every(row => row.url.length === 2048 && row.urlTruncated && row.title.length === 200));
  assert.ok(Buffer.byteLength(result.stdout) < RESPONSE_FRAME_LIMIT && Buffer.byteLength(result.stdout) < world.native.TABS_LIST_BYTES + 4096);
});

test('tabs open: in the background by default, selected only with --select (never the window\'s focus), loaded as typed; the target window is named or the only one; URLs are not fixed up or swapped', { timeout: 60000 }, async t => {
  const world = await system(t, { setup: ff => ff.open({ tabs: 1 }) });
  const ff = world.env;
  const [win] = ff.windows;
  const before = win.gBrowser.selectedTab;
  // The only window: --window may be left out. --wait load: the new document finished loading.
  const opened = ok(await run(world, 'tabs.open', ['tabs', 'open', 'https://example.test/one', '--wait', 'load']));
  assert.deepEqual([opened.reached, opened.wait, opened.tab.url, opened.tab.loading, opened.tab.selected], ['loaded', 'load', 'https://example.test/one', false, false]);
  assert.equal(win.gBrowser.selectedTab, before, 'the user\'s tab stays selected');
  assert.deepEqual(ff.addTabCalls.at(-1).options, { triggeringPrincipal: { system: true }, inBackground: true, skipAnimation: true });
  const selected = ok(await run(world, 'tabs.open', ['tabs', 'open', 'about:blank', '--select']));
  assert.deepEqual([selected.tab.selected, selected.tab.page, selected.reached], [true, 'blank', 'loaded']);
  assert.deepEqual([ff.Services.focus.activeWindow, ff.activations], [null, []], 'selecting a tab never focuses the window or activates the app');
  // --wait none: the request only.
  assert.equal(ok(await run(world, 'tabs.open', ['tabs', 'open', 'https://example.test/quick', '--wait', 'none'])).reached, 'requested');
  // A page that fails to load still committed a document: the error page.
  const broken = ok(await run(world, 'tabs.open', ['tabs', 'open', 'https://broken.invalid/', '--wait', 'load']));
  assert.deepEqual([broken.reached, broken.tab.page], ['loaded', 'error']);
  const count = win.gBrowser.tabs.length;
  // Refused URLs open nothing and are never replaced by another URL.
  for (const [url, code, reason] of [['example.com', 'invalid_params', 'not_absolute'], ['https://user:secret@example.test/', 'invalid_params', 'credentials'],
    ['file:///etc/hosts', 'unsupported', 'scheme'], ['javascript:alert(1)', 'unsupported', 'scheme'], ['about:preferences', 'unsupported', 'scheme'],
    ['data:text/html,hi', 'unsupported', 'scheme'], ['chrome://browser/content/browser.xhtml', 'unsupported', 'scheme']]) {
    const error = failed(await run(world, 'tabs.open', ['tabs', 'open', url]), code);
    assert.equal(error.details.reason, reason, url);
    assert.ok(!JSON.stringify(error).includes('secret'), 'the password is not echoed');
  }
  assert.equal(win.gBrowser.tabs.length, count);
  // Two windows: no default; a named one works; with none it says so.
  const other = ff.open({ tabs: 1 });
  const ambiguous = failed(await run(world, 'tabs.open', ['tabs', 'open', 'https://example.test/']), 'target_ambiguous');
  assert.deepEqual(ambiguous.details.windows.sort(), [windowIdOf(world, win), windowIdOf(world, other)].sort());
  assert.equal(win.gBrowser.tabs.length, count, 'nothing opened in either');
  const named = ok(await run(world, 'tabs.open', ['tabs', 'open', 'https://example.test/two', '--window', windowIdOf(world, other)]));
  assert.equal(named.tab.windowId, windowIdOf(world, other));
  ff.close(win); ff.close(other);
  assert.equal(failed(await run(world, 'tabs.open', ['tabs', 'open', 'https://example.test/']), 'refused').details.reason, 'no_window');
  failed(await run(world, 'tabs.open', ['tabs', 'open', 'https://example.test/', '--wait', 'forever']), 'usage_error');
  failed(await run(world, 'tabs.list', ['tabs', 'list', '--select']), 'usage_error');
});

test('tabs open/navigate: the same requestId opens once; --timeout ends only the wait (the load goes on, nothing is sent again); a dialog over the tab is interaction_required', { timeout: 60000 }, async t => {
  const world = await system(t, { setup: ff => ff.open({ tabs: 1 }) });
  const ff = world.env;
  const [win] = ff.windows;
  const first = ok(await run(world, 'tabs.open', ['tabs', 'open', 'https://example.test/once', '--request-id', 'open-1']));
  const again = ok(await run(world, 'tabs.open', ['tabs', 'open', 'https://example.test/once', '--request-id', 'open-1']));
  assert.equal(again.tab.id, first.tab.id);
  assert.equal(ff.addTabCalls.length, 1, 'one tab for one requestId');
  failed(await run(world, 'tabs.open', ['tabs', 'open', 'https://example.test/other', '--request-id', 'open-1']), 'request_id_conflict');
  // A load that does not finish in time: wait_timeout with how far it got; the request is not repeated.
  ff.loadSteps = [5, 60000];
  const slow = failed(await run(world, 'tabs.navigate', ['tabs', 'navigate', first.tab.id, 'https://example.test/slow', '--wait', 'load', '--timeout', '600ms']), 'wait_timeout');
  assert.deepEqual([slow.details.reached, slow.details.tab], ['committed', first.tab.id]);
  const tab = win.gBrowser.tabs.find(item => tabIdOf(world, item) === first.tab.id);
  assert.equal(tab.state.loads.length, 1, 'navigated once');
  assert.deepEqual(tab.state.loads[0].options, { triggeringPrincipal: { system: true }, loadFlags: 0x40000 });
  // A dialog (beforeunload) over the tab holds the navigation.
  ff.loadSteps = [60000, 10];
  tab.state.dialog = true;
  const held = failed(await run(world, 'tabs.navigate', ['tabs', 'navigate', first.tab.id, 'https://example.test/held', '--timeout', '500ms']), 'interaction_required');
  assert.equal(held.details.reached, 'requested');
});

test('tabs navigate and select: a lazy tab loads only when navigated; a closed or foreign id is a stale reference; select changes only the selection', { timeout: 60000 }, async t => {
  const world = await system(t, { setup: ff => ff.open({ tabs: 1 }) });
  const ff = world.env;
  ff.loadSteps = [5, 400];
  const [win] = ff.windows;
  const lazy = ff.addTab(win, 'https://example.test/restored', { lazy: true });
  const id = tabIdOf(world, lazy);
  const moved = ok(await run(world, 'tabs.navigate', ['tabs', 'navigate', id, 'https://example.test/next']));
  assert.deepEqual([moved.previousDocument, moved.reached, moved.tab.url, moved.tab.loading], [null, 'committed', 'https://example.test/next', true]);
  const again = ok(await run(world, 'tabs.navigate', ['tabs', 'navigate', id, 'about:blank', '--wait', 'load']));
  assert.notEqual(again.previousDocument, again.tab.document);
  assert.deepEqual([again.tab.page, again.reached], ['blank', 'loaded']);
  failed(await run(world, 'tabs.navigate', ['tabs', 'navigate', id, 'file:///etc/hosts']), 'unsupported');
  // select: the tab only; the window is not focused and the app not activated.
  const chosen = ok(await run(world, 'tabs.select', ['tabs', 'select', id]));
  assert.equal(chosen.tab.selected, true);
  assert.equal(win.gBrowser.selectedTab, lazy);
  assert.deepEqual([ff.Services.focus.activeWindow, ff.activations.length], [null, 0]);
  const hidden = ff.addTab(win, 'https://example.test/h'); hidden.hidden = true;
  assert.equal(failed(await run(world, 'tabs.select', ['tabs', 'select', tabIdOf(world, hidden)]), 'refused').details.reason, 'hidden');
  // Closed (by the person, meanwhile) or never of this instance: nothing else is chosen instead.
  ff.closeTab(win, lazy);
  for (const target of [id, 't' + 'f'.repeat(16)]) {
    assert.equal(failed(await run(world, 'tabs.select', ['tabs', 'select', target]), 'stale_reference').details.tab, target);
    failed(await run(world, 'tabs.navigate', ['tabs', 'navigate', target, 'https://example.test/']), 'stale_reference');
  }
  assert.notEqual(win.gBrowser.selectedTab, lazy);
  failed(await run(world, 'tabs.select', ['tabs', 'select', 'w' + 'f'.repeat(16)]), 'usage_error');
});

test('windows open and focus: open waits for the new window and does not activate the app; only focus does, and succeeds only when the window is seen focused', { timeout: 60000 }, async t => {
  const world = await system(t, { setup: ff => ff.open({ tabs: 1 }) });
  const ff = world.env;
  const opened = ok(await run(world, 'windows.open', ['windows', 'open']));
  assert.deepEqual([opened.window.private, opened.window.focused, opened.window.tabCount], [false, false, 1]);
  assert.deepEqual(ff.activations, [], 'opening activates nothing');
  const secret = ok(await run(world, 'windows.open', ['windows', 'open', '--private']));
  assert.equal(secret.window.private, true);
  const listed = ok(await run(world, 'windows.list', ['windows', 'list']));
  assert.deepEqual(listed.windows.map(row => row.id).sort(), [windowIdOf(world, ff.windows[0]), opened.window.id, secret.window.id].sort());
  const focused = ok(await run(world, 'windows.focus', ['windows', 'focus', opened.window.id]));
  assert.deepEqual([focused.window.id, focused.window.focused], [opened.window.id, true]);
  assert.deepEqual(ff.activations, [true]);
  // The OS does not let the app come forward: not reported as focused.
  ff.appActive = false; ff.activation = false;
  ff.Services.focus.activeWindow = null;
  assert.equal(failed(await run(world, 'windows.focus', ['windows', 'focus', secret.window.id]), 'refused').details.reason, 'not_focused');
  failed(await run(world, 'windows.focus', ['windows', 'focus', 'w' + '0'.repeat(16)]), 'stale_reference');
  failed(await run(world, 'windows.open', ['windows', 'open', '--select']), 'usage_error');
});

// ── Window size, position and state (windows resize, windows fullscreen) ──
const resize = (world, win, ...args) => run(world, 'windows.resize', ['windows', 'resize', windowIdOf(world, win), ...args]);
const fullscreen = (world, win, value, ...args) => run(world, 'windows.fullscreen', ['windows', 'fullscreen', windowIdOf(world, win), '--fullscreen', value, ...args]);
const framesOf = (ff, win) => ff.frames.filter(([target]) => target === win).map(([, call, asked]) => [call, asked]);
const bare = row => row.bounds;

test('windows resize: a new frame for the named window through its own moveTo/resizeTo/moveResize, answered with the bounds seen (never the request); the window\'s minimum size and the OS are reported as adjusted; the same frame again asks nothing; a frame on no screen and bad or missing values are refused before Firefox is asked', { timeout: 60000 }, async t => {
  const world = await system(t, { setup: ff => { ff.open({ tabs: 1 }); ff.open({ tabs: 2 }); } });
  const ff = world.env;
  const [win, other] = ff.windows;
  const untouched = { ...other.frame };
  // windows list: the outer frame Firefox reports, for every window.
  const listed = ok(await run(world, 'windows.list', ['windows', 'list']));
  assert.deepEqual(listed.windows.map(bare), ff.windows.map(item => item.frame));
  assert.deepEqual(listed.windows.map(row => [row.fullScreen, row.pageFullscreen]), [[false, false], [false, false]]);
  // A size only: resizeTo, the top left kept.
  let result = ok(await resize(world, win, '--width', '900', '--height', '700'));
  assert.deepEqual([result.changed, result.requested, result.adjusted, bare(result.window)], [true, { width: 900, height: 700 }, [], { ...win.frame, width: 900, height: 700 }]);
  assert.deepEqual(framesOf(ff, win), [['resizeTo', { width: 900, height: 700 }]]);
  // A position only, on the screen left of and above the primary one (negative coordinates): moveTo.
  result = ok(await resize(world, win, '--x=-1500', '--y=-100'));
  assert.deepEqual([result.changed, result.adjusted, bare(result.window)], [true, [], { x: -1500, y: -100, width: 900, height: 700 }]);
  assert.deepEqual(framesOf(ff, win).at(-1), ['moveTo', { x: -1500, y: -100 }]);
  // Both: one moveResize; an axis not given is kept.
  result = ok(await resize(world, win, '--x', '100', '--width', '1000'));
  assert.deepEqual([bare(result.window), framesOf(ff, win).at(-1)], [{ x: 100, y: -100, width: 1000, height: 700 }, ['moveResize', { x: 100, y: -100, width: 1000, height: 700 }]]);
  // The same frame again: nothing asked.
  const asked = ff.frames.length;
  result = ok(await resize(world, win, '--x', '100', '--width', '1000'));
  assert.deepEqual([result.changed, result.adjusted, ff.frames.length], [false, [], asked]);
  // Below the window's minimum size: Firefox keeps 500; the answer says so, the request is not copied.
  result = ok(await resize(world, win, '--width', '200'));
  assert.deepEqual([result.changed, result.requested, result.adjusted, result.window.bounds.width], [true, { width: 200 }, ['width'], 500]);
  // The OS moves it (under the menu bar): seen and reported.
  ff.osNudge = next => ({ y: Math.max(25, next.y) });
  result = ok(await resize(world, win, '--y', '0'));
  assert.deepEqual([result.adjusted, result.window.bounds.y], [['y'], 25]);
  ff.osNudge = null;
  // A frame that shows later: the answer waits for it (bounded), never the old one.
  ff.frameDelay = 80;
  result = ok(await resize(world, win, '--height', '640'));
  assert.deepEqual([result.adjusted, result.window.bounds.height, win.frame.height], [[], 640, 640]);
  ff.frameDelay = 0;
  // On no screen at all: refused, nothing asked; partly off a screen is the caller's.
  const before = ff.frames.length;
  assert.equal(failed(await resize(world, win, '--x', '50000', '--y', '50000'), 'refused').details.reason, 'off_screen');
  assert.equal(failed(await resize(world, win, '--x=-5000'), 'refused').details.reason, 'off_screen');
  assert.equal(ok(await resize(world, win, '--x', '1400')).window.bounds.x, 1400);
  assert.equal(ff.frames.length, before + 1);
  // Usage: something to change, never both kinds, integers in range; refused before anything is sent.
  for (const args of [[], ['--state', 'normal', '--width', '900'], ['--state', 'fullscreen'], ['--state', 'big'], ['--width', '0'], ['--width', 'wide'], ['--width', '1.5'],
    ['--x', '-5'], ['--x=-100001'], ['--height', '100001'], ['--fullscreen', 'true'], ['--index', '1']]) failed(await resize(world, win, ...args), 'usage_error');
  failed(await run(world, 'windows.resize', ['windows', 'resize', '--width', '900']), 'usage_error');
  failed(await run(world, 'windows.resize', ['windows', 'resize', 'w' + '0'.repeat(16), '--width', '900']), 'stale_reference');
  assert.equal(ff.frames.length, before + 1);
  // The other window was never touched; nothing was focused or activated, and no size state changed.
  assert.deepEqual([other.frame, ff.frames.some(([target]) => target === other), ff.modes, ff.normalized], [untouched, false, [], []]);
  assert.deepEqual([ff.Services.focus.activeWindow, ff.activations], [null, []]);
  // The same requestId: one frame, the first answer again.
  const once = ff.frames.length;
  const first = ok(await resize(world, win, '--width', '1100', '--request-id', 'frame-1'));
  ff.reframe(win, 'moveTo', { x: 300 });
  const again = await resize(world, win, '--width', '1100', '--request-id', 'frame-1');
  assert.deepEqual([ok(again), ff.frames.length], [first, once + 2]);
  failed(await resize(world, win, '--width', '1200', '--request-id', 'frame-1'), 'request_id_conflict');
});

test('windows resize --state: Firefox\'s minimize/maximize/restore of the named window, answered once windowState shows it (a minimize and the return from the Dock end later); never a new frame for a window not in its normal state (Firefox would put it back first), the normal bounds come back on restore; one change per window at a time; events keep only the size state', { timeout: 60000 }, async t => {
  const world = await system(t, { setup: ff => { ff.open({ tabs: 1 }); ff.open({ tabs: 1 }); } });
  const ff = world.env;
  const [win, other] = ff.windows;
  const normal = { ...win.frame };
  const events = await subscription(t, world.directory);
  // Maximize (a zoom, at once).
  let result = ok(await resize(world, win, '--state', 'maximized'));
  assert.deepEqual([result.changed, result.requested, result.adjusted, result.window.state, bare(result.window)], [true, { state: 'maximized' }, [], 'maximized', { x: 0, y: 25, width: 1512, height: 957 }]);
  // A maximized window gets no new frame (Firefox would restore it first): refused, nothing asked.
  for (const args of [['--width', '900'], ['--x', '10']]) assert.equal(failed(await resize(world, win, ...args), 'refused').details.reason, 'maximized');
  assert.deepEqual([ff.frames, ff.normalized], [[], []]);
  // The same state again: nothing asked.
  const modes = ff.modes.length;
  assert.equal(ok(await resize(world, win, '--state', 'maximized')).changed, false);
  assert.equal(ff.modes.length, modes);
  // Back to normal: Firefox's restore, with the bounds it had.
  result = ok(await resize(world, win, '--state', 'normal'));
  assert.deepEqual([result.changed, result.window.state, bare(result.window)], [true, 'normal', normal]);
  // Minimize: answered only once Firefox reports it (an animation), not when asked.
  ff.animation = 150;
  const asked = Date.now();
  result = ok(await resize(world, win, '--state', 'minimized'));
  assert.ok(Date.now() - asked >= 140, 'answered after the animation');
  assert.equal(result.window.state, 'minimized');
  for (const args of [['--width', '900'], ['--y', '10']]) assert.equal(failed(await resize(world, win, ...args), 'refused').details.reason, 'minimized');
  // From the Dock to maximized: back first (normal on the way), then the zoom; only the state asked counts.
  result = ok(await resize(world, win, '--state', 'maximized'));
  assert.equal(result.window.state, 'maximized');
  // A maximized window minimized and restored is normal again, with its normal bounds (Cocoa unzooms after the Dock).
  ok(await resize(world, win, '--state', 'minimized'));
  result = ok(await resize(world, win, '--state', 'normal'));
  assert.deepEqual([result.window.state, bare(result.window)], ['normal', normal]);
  // One change at a time: a second request for the window while one waits is refused and asks nothing; another window is not held up.
  const pending = resize(world, win, '--state', 'minimized');
  await until(() => ff.modes.filter(([target, how]) => target === win && how === 'minimize').length === 3);
  const during = ff.modes.length;
  assert.equal(failed(await resize(world, win, '--state', 'maximized'), 'refused').details.reason, 'changing');
  assert.equal(failed(await fullscreen(world, win, 'true'), 'refused').details.reason, 'changing');
  assert.equal(ok(await resize(world, other, '--width', '700')).window.bounds.width, 700);
  assert.equal(ff.modes.length, during);
  assert.equal(ok(await pending).window.state, 'minimized');
  ok(await resize(world, win, '--state', 'normal'));
  ff.animation = 20;
  // Events: the size state of each change, never bounds or fullscreen flags.
  const mine = () => events.events.filter(event => event.name === 'window.changed' && event.data.window.id === windowIdOf(world, win));
  await until(() => ['minimized', 'maximized', 'normal'].every(state => mine().some(event => event.data.window.state === state)));
  const changes = events.events.filter(event => event.name === 'window.changed');
  assert.ok(changes.every(event => Object.keys(event.data.window).sort().join() === 'id,private,state,tabCount'));
  assert.deepEqual([ff.normalized, ff.Services.focus.activeWindow, ff.activations], [[], null, []], 'nothing restored on the way, focused or activated');
});

test('windows resize --state that Firefox does not finish in time is outcome_unknown with the window as seen, never retried; the window that closes meanwhile is refused; listeners and timers go either way; a quit asked before Firefox was asked does nothing', { timeout: 60000 }, async t => {
  const world = await system(t, { setup: ff => { ff.open({ tabs: 1 }); ff.open({ tabs: 1 }); } });
  const ff = world.env;
  const [win, other] = ff.windows;
  const listeners = ff.listeners();
  ff.stall = true;
  const error = failed(await resize(world, win, '--state', 'minimized', '--request-id', 'stall-1'), 'outcome_unknown');
  assert.deepEqual([error.details.reason, error.details.window.state, error.details.window.id], ['not_reached', 'normal', windowIdOf(world, win)]);
  assert.equal(ff.listeners(), listeners, 'its listeners are gone');
  assert.deepEqual(ff.modes.map(([target, how]) => [target === win, how]), [[true, 'minimize']], 'Firefox was asked once, never again after the wait');
  // The same requestId answers that again and asks Firefox nothing more.
  const modes = ff.modes.length;
  assert.equal(failed(await resize(world, win, '--state', 'minimized', '--request-id', 'stall-1'), 'outcome_unknown').details.reason, 'not_reached');
  assert.equal(ff.modes.length, modes);
  ff.stall = false;
  // Closed while it waits: refused (window_closed), nothing left listening.
  ff.animation = 300;
  const pending = resize(world, win, '--state', 'minimized');
  await until(() => ff.modes.length === modes + 1);
  win.close();
  assert.equal(failed(await pending, 'refused').details.reason, 'window_closed');
  assert.deepEqual(win.listeners.map(item => item.type), [], 'nothing left listening on the closed window');
  failed(await resize(world, win, '--state', 'normal'), 'stale_reference');
  // Asked, then the app starts quitting before Firefox is asked: app_stopping, nothing done.
  ff.hold = true;
  const held = resize(world, other, '--state', 'maximized');
  await until(() => ff.dispatched.length === 1);
  ff.Services.startup.shuttingDown = true;
  ff.dispatched.shift()();
  ff.hold = false;
  failed(await held, 'app_stopping');
  assert.deepEqual([other.windowState, ff.modes.filter(([target]) => target === other)], [3, []]);
  ff.Services.startup.shuttingDown = false;
});

test('windows fullscreen: View > Enter Full Screen for the named window (window.fullScreen), answered at its fullscreen event with the state there, never a toggle; a fullscreen window keeps its fullscreen (no frame or size state); a page\'s fullscreen and a transition on its way are refused; a direction change waits its turn; one requestId asks once, also after its client stopped waiting; Firefox dropping it is refused', { timeout: 90000 }, async t => {
  const world = await system(t, { setup: ff => { ff.open({ tabs: 1 }); ff.open({ tabs: 1 }); } });
  const ff = world.env;
  const [win, other] = ff.windows;
  const normal = { ...win.frame };
  ff.animation = 120;
  let result = ok(await fullscreen(world, win, 'true'));
  assert.deepEqual([result.changed, result.window.state, result.window.fullScreen, result.window.pageFullscreen, bare(result.window)], [true, 'fullscreen', true, false, { x: 0, y: 0, width: 1512, height: 982 }]);
  assert.deepEqual(ff.fullscreens, [[win, true]]);
  // The same value again: nothing asked.
  assert.equal(ok(await fullscreen(world, win, 'true')).changed, false);
  assert.equal(ff.fullscreens.length, 1);
  // A fullscreen window: no new frame, no size state (Firefox would leave fullscreen first).
  for (const args of [['--width', '900'], ['--state', 'normal'], ['--state', 'minimized'], ['--state', 'maximized']]) assert.equal(failed(await resize(world, win, ...args), 'refused').details.reason, 'fullscreen');
  assert.deepEqual([ff.frames, ff.modes, ff.normalized, win.flag, win.windowState], [[], [], [], true, 4]);
  // Out of it: the normal bounds again.
  result = ok(await fullscreen(world, win, 'false'));
  assert.deepEqual([result.changed, result.window.state, result.window.fullScreen, bare(result.window)], [true, 'normal', false, normal]);
  assert.equal(ok(await fullscreen(world, win, 'false')).changed, false);
  // While Firefox's flag is set and the widget not there yet (also a transition asked in the app), nothing is changed.
  win.flag = true;
  assert.equal(failed(await fullscreen(world, win, 'false'), 'refused').details.reason, 'changing');
  assert.equal(failed(await resize(world, win, '--width', '900'), 'refused').details.reason, 'changing');
  win.flag = false;
  // A page's fullscreen is the page's and the person's: refused both ways, no flag set.
  win.document.fullscreenElement = { localName: 'video' };
  assert.equal(ok(await run(world, 'windows.list', ['windows', 'list'])).windows.find(row => row.id === windowIdOf(world, win)).pageFullscreen, true);
  for (const value of ['true', 'false']) assert.equal(failed(await fullscreen(world, win, value), 'refused').details.reason, 'page_fullscreen');
  win.document.fullscreenElement = null;
  // A maximized window comes back maximized; a minimized one is not made fullscreen.
  ok(await resize(world, other, '--state', 'maximized'));
  ok(await fullscreen(world, other, 'true'));
  assert.equal(ok(await fullscreen(world, other, 'false')).window.state, 'maximized');
  ok(await resize(world, other, '--state', 'minimized'));
  assert.equal(failed(await fullscreen(world, other, 'true'), 'refused').details.reason, 'minimized');
  // A direction change while one is on its way: refused, the first one ends as asked.
  const calls = ff.fullscreens.length;
  const entering = fullscreen(world, win, 'true');
  await until(() => ff.fullscreens.length === calls + 1);
  assert.equal(failed(await fullscreen(world, win, 'false'), 'refused').details.reason, 'changing');
  assert.equal(ok(await entering).window.state, 'fullscreen');
  assert.equal(ff.fullscreens.length, calls + 1);
  // A client that stops waiting: the transition goes on, and the same requestId answers its end without asking again.
  const connection = await connect(readRecords(world.directory).records[0]);
  t.after(() => connection.close());
  const leave = { window: windowIdOf(world, win), fullscreen: false };
  await assert.rejects(connection.request('windows.fullscreen', { requestId: 'fs-1', params: leave }, { signal: AbortSignal.timeout(20) }), { code: 'cancelled' });
  await until(() => win.windowState === 3 && !world.native.BesideControl.windowChanges.has(win));
  // Answered from the first request (replayed, or joined while its answer is still on its way to the broker).
  const replay = await connection.request('windows.fullscreen', { requestId: 'fs-1', params: leave });
  assert.deepEqual([replay.result.changed, replay.result.window.state, ff.fullscreens.length], [true, 'normal', calls + 2]);
  assert.equal(ok(await fullscreen(world, win, 'false', '--request-id', 'fs-1')).changed, true);
  assert.equal(ff.fullscreens.length, calls + 2);
  // Two calls with one requestId at once: one transition.
  const params = { window: windowIdOf(world, win), fullscreen: true };
  const both = await Promise.all([connection.request('windows.fullscreen', { requestId: 'fs-2', params }), connection.request('windows.fullscreen', { requestId: 'fs-2', params })]);
  assert.deepEqual([both[0].result, ff.fullscreens.length], [both[1].result, calls + 3]);
  ok(await fullscreen(world, win, 'false'));
  // Firefox drops it (its flag back without the fullscreen event): refused, the window as it is.
  ff.fullscreenRefused = true;
  const dropped = failed(await fullscreen(world, win, 'true'), 'refused');
  assert.deepEqual([dropped.details.reason, dropped.details.window.fullScreen, dropped.details.window.state], ['not_changed', false, 'normal']);
  ff.fullscreenRefused = false;
  // The app starts fullscreen after the request was taken but before Firefox
  // is asked, still on its way then: refused (changing), Firefox not asked by
  // the request; the app's transition ends as it would.
  ff.hold = true;
  const raced = fullscreen(world, win, 'true');
  await until(() => ff.dispatched.length === 1);
  const appCalls = ff.fullscreens.length;
  win.fullScreen = true;
  ff.hold = false;
  ff.dispatched.shift()();
  assert.equal(failed(await raced, 'refused').details.reason, 'changing');
  assert.equal(ff.fullscreens.length, appCalls + 1, 'only the app\'s');
  await until(() => win.command.checked);
  assert.equal(win.windowState, 4);
  ok(await fullscreen(world, win, 'false'));
  // Usage: an explicit value, never a toggle.
  for (const args of [[], ['--fullscreen'], ['--fullscreen', 'toggle'], ['--fullscreen', 'true', '--state', 'normal']]) {
    failed(await run(world, 'windows.fullscreen', ['windows', 'fullscreen', windowIdOf(world, win), ...args]), 'usage_error');
  }
  assert.deepEqual([ff.Services.focus.activeWindow, ff.activations], [null, []], 'nothing focused or activated');
});

test('windows resize --state is answered with the frame the window keeps: a macOS zoom and its way back move the frame after windowState shows the state (Cocoa\'s animated [NSWindow zoom:]), so the answer waits for frame and state to keep still (also back from the Dock), the window the request\'s meanwhile (changing); a state the app reached while its frame still moves is unchanged once still; a frame or state someone keeps changing is never counted done; a new frame still moving when its wait ends is outcome_unknown, never adjusted', { timeout: 90000 }, async t => {
  const world = await system(t, { setup: ff => { ff.open({ tabs: 1 }); ff.open({ tabs: 1 }); } });
  const ff = world.env, C = world.native.BesideControl;
  const [win, other] = ff.windows;
  const normal = { ...win.frame }, zoomed = { x: 0, y: 25, width: 1512, height: 957 };
  const listeners = ff.listeners();
  // The answer's bounds are the window's right then and 300ms later; the window is free again.
  const final = async (result, frame) => {
    assert.deepEqual([bare(result.window), win.frame], [frame, frame]);
    await pause(300);
    assert.deepEqual(win.frame, frame, 'nothing moved after the answer');
    assert.deepEqual([C.windowChanges.has(win), ff.listeners()], [false, listeners]);
  };
  // Headless: the frame is there with the state.
  let result = ok(await resize(world, win, '--state', 'maximized'));
  assert.deepEqual([result.changed, result.window.state], [true, 'maximized']);
  await final(result, zoomed);
  await final(ok(await resize(world, win, '--state', 'normal')), normal);
  // macOS: the frame moves in 8 steps after the call; maximized shows before the last one, normal from the first.
  ff.zoomSteps = 8;
  // Normal → maximized → normal.
  result = ok(await resize(world, win, '--state', 'maximized'));
  assert.deepEqual([result.changed, result.window.state], [true, 'maximized']);
  await final(result, zoomed);
  result = ok(await resize(world, win, '--state', 'normal'));
  assert.deepEqual([result.changed, result.window.state], [true, 'normal']);
  await final(result, normal);
  // The state there, the frame still moving: the window is still the request's (changing), nothing more asked.
  ff.zoomStep = 100;
  const pending = resize(world, win, '--state', 'maximized');
  await until(() => win.windowState === 1);
  assert.notDeepEqual(win.frame, zoomed, 'still moving');
  let modes = ff.modes.length;
  assert.equal(failed(await resize(world, win, '--state', 'normal'), 'refused').details.reason, 'changing');
  assert.equal(ff.modes.length, modes);
  await final(ok(await pending), zoomed);
  ff.zoomStep = 30;
  // Maximized → minimized → normal: back from the Dock zoomed, then unzoomed.
  assert.equal(ok(await resize(world, win, '--state', 'minimized')).window.state, 'minimized');
  result = ok(await resize(world, win, '--state', 'normal'));
  assert.deepEqual([result.changed, result.window.state], [true, 'normal']);
  await final(result, normal);
  // The app's zoom back (the title bar) shows normal at its first step: --state normal asks nothing and answers once still.
  ok(await resize(world, win, '--state', 'maximized'));
  win.restore();
  await until(() => win.windowState === 3);
  modes = ff.modes.length;
  result = ok(await resize(world, win, '--state', 'normal'));
  assert.deepEqual([result.changed, result.window.state, ff.modes.length], [false, 'normal', modes]);
  await final(result, normal);
  // Taken while maximized, the app's zoom back started before Firefox is asked: the same.
  ok(await resize(world, win, '--state', 'maximized'));
  ff.hold = true;
  const raced = resize(world, win, '--state', 'normal');
  await until(() => ff.dispatched.length === 1);
  win.restore();
  await until(() => win.windowState === 3);
  modes = ff.modes.length;
  ff.hold = false;
  ff.dispatched.shift()();
  result = ok(await raced);
  assert.deepEqual([result.changed, result.window.state, ff.modes.length], [false, 'normal', modes]);
  await final(result, normal);
  // Already normal, and someone maximizes it while the frame is watched: refused changing, nothing asked.
  ff.zoomSteps = 0;
  ff.frameDelay = 0;
  ff.hold = false;
  const watched = resize(world, win, '--state', 'normal');
  await until(() => C.windowChanges.has(win));
  modes = ff.modes.length;
  ff.sizemode(win, 1);
  assert.equal(failed(await watched, 'refused').details.reason, 'changing');
  assert.deepEqual([ff.modes.length, C.windowChanges.has(win), ff.listeners()], [modes, false, listeners]);
  ff.sizemode(win, 3);
  // Someone moves the window once the state is there: answered once it keeps still, with the frame then (never one not seen).
  ok(await resize(world, win, '--state', 'maximized'));
  const drag = (target, ms) => new Promise(resolve => {
    const end = Date.now() + ms;
    const timer = setInterval(() => { if (Date.now() > end) { clearInterval(timer); resolve(); } else target.frame = { ...target.frame, x: target.frame.x + 1 }; }, 40);
  });
  const moved = resize(world, win, '--state', 'normal');
  await until(() => win.windowState === 3);
  const dragged = drag(win, 400), started = Date.now();
  result = ok(await moved);
  await dragged;
  assert.ok(Date.now() - started >= 400, 'not while it moved');
  assert.ok(result.window.bounds.x > normal.x);
  await final(result, { ...win.frame });
  // Never still (someone keeps moving it), or another state afterwards (someone minimized it): outcome_unknown, the window as seen.
  const restless = resize(world, win, '--state', 'maximized');
  await until(() => win.windowState === 1);
  const dragging = drag(win, 11000);
  const taken = resize(world, other, '--state', 'maximized');
  await until(() => other.windowState === 1);
  ff.sizemode(other, 2);
  const [lost, left] = [failed(await restless, 'outcome_unknown'), failed(await taken, 'outcome_unknown')];
  assert.deepEqual([lost.details.reason, lost.details.window.state, left.details.reason, left.details.window.state], ['not_reached', 'maximized', 'not_reached', 'minimized']);
  await dragging;
  assert.deepEqual([C.windowChanges.has(win), C.windowChanges.has(other), ff.listeners()], [false, false, listeners]);
  ff.sizemode(other, 3);
  ok(await resize(world, win, '--state', 'normal'));
  // A new frame not shown before its wait ends while the window keeps moving: outcome_unknown (not_settled), never adjusted.
  ff.frameDelay = 3000;
  const width = win.frame.width;
  const framing = resize(world, win, '--width', '900');
  await until(() => ff.frames.length === 1);
  const jiggle = drag(win, 2600);
  const unsettled = failed(await framing, 'outcome_unknown');
  assert.deepEqual([unsettled.details.reason, unsettled.details.window.bounds.width], ['not_settled', width]);
  await jiggle;
  ff.frameDelay = 0;
  await until(() => win.frame.width === 900);
  assert.equal(C.windowChanges.has(win), false);
  assert.deepEqual([ff.Services.focus.activeWindow, ff.activations], [null, []], 'nothing focused or activated');
});

test('windows resize --state and windows fullscreen check the window again just before Firefox is asked: a fullscreen, page fullscreen, closing, minimized or closed window that became so meanwhile is refused and asked nothing; a state the app already reached is unchanged (no setter, no wait for an event that cannot come); a transition still on its way (flag, widget or its fullscreen event not there yet) is changing; listeners, timers and the window\'s mark go each time', { timeout: 90000 }, async t => {
  const world = await system(t, { setup: ff => { for (let n = 0; n < 3; n++) ff.open({ tabs: 1 }); } });
  const ff = world.env, C = world.native.BesideControl;
  const [win, other, spare] = ff.windows;
  let listeners = ff.listeners();
  // Taken with Firefox's main-thread task held; `meanwhile` is the app, a page or a close; then the task runs.
  const held = async (start, meanwhile) => {
    ff.hold = true;
    const pending = start();
    await until(() => ff.dispatched.length === 1);
    await meanwhile();
    const calls = { modes: ff.modes.length, fullscreens: ff.fullscreens.length }, at = Date.now();
    ff.hold = false;
    ff.dispatched.shift()();
    const answer = await pending;
    return { answer, modes: ff.modes.length - calls.modes, fullscreens: ff.fullscreens.length - calls.fullscreens, elapsed: Date.now() - at };
  };
  const clean = target => {
    assert.equal(C.windowChanges.has(target), false, 'the window\'s mark is gone');
    assert.equal(ff.listeners(), listeners, 'its listeners are gone');
  };
  const refused = (seen, reason) => {
    assert.deepEqual([failed(seen.answer, 'refused').details.reason, seen.modes, seen.fullscreens], [reason, 0, 0], reason);
  };
  const done = async target => until(() => target.command.checked === target.flag && (target.windowState === 4) === target.flag);

  // --state minimized taken on a normal window, then:
  // the app made it fullscreen (all the way): refused as fullscreen, no minimize (macOS would leave fullscreen for it).
  let seen = await held(() => resize(world, win, '--state', 'minimized'), async () => { win.fullScreen = true; await done(win); });
  refused(seen, 'fullscreen'); clean(win);
  ok(await fullscreen(world, win, 'false'));
  // a page went fullscreen: refused, the page asked nothing.
  seen = await held(() => resize(world, win, '--state', 'minimized'), () => { win.document.fullscreenElement = { localName: 'video' }; });
  refused(seen, 'page_fullscreen'); clean(win);
  win.document.fullscreenElement = null;
  // a close of the window started: refused.
  seen = await held(() => resize(world, win, '--state', 'minimized'), () => { C.closing = { window: windowIdOf(world, win) }; });
  refused(seen, 'closing'); clean(win);
  C.closing = null;
  // the app's fullscreen is on its way (the flag set, the widget not there): changing.
  seen = await held(() => resize(world, win, '--state', 'minimized'), () => { win.fullScreen = true; });
  assert.equal(seen.fullscreens, 0);
  assert.deepEqual([failed(seen.answer, 'refused').details.reason, seen.modes], ['changing', 0]);
  clean(win);
  await done(win);
  ok(await fullscreen(world, win, 'false'));
  // the app minimized it already: unchanged, Firefox not asked again.
  seen = await held(() => resize(world, win, '--state', 'minimized'), () => ff.sizemode(win, 2));
  assert.deepEqual([ok(seen.answer).changed, ok(seen.answer).window.state, seen.modes], [false, 'minimized', 0]);
  clean(win);
  // the window was closed: window_closed.
  seen = await held(() => resize(world, spare, '--state', 'maximized'), () => spare.close());
  assert.deepEqual([failed(seen.answer, 'refused').details.reason, seen.modes], ['window_closed', 0]);
  assert.deepEqual(spare.listeners.map(item => item.type), [], 'nothing left listening on the closed window');
  listeners = ff.listeners();
  // Nothing changed in between: Firefox is asked once, as before.
  seen = await held(() => resize(world, win, '--state', 'normal'), () => {});
  assert.deepEqual([ok(seen.answer).changed, ok(seen.answer).window.state, seen.modes], [true, 'normal', 1]);
  clean(win);

  // windows fullscreen --fullscreen true taken on a normal window, then:
  // the app minimized it: refused as minimized, no flag set.
  seen = await held(() => fullscreen(world, win, 'true'), () => ff.sizemode(win, 2));
  refused(seen, 'minimized'); clean(win);
  assert.equal(win.flag, false);
  ff.sizemode(win, 3);
  // a page went fullscreen, or a close started: refused, nothing set.
  seen = await held(() => fullscreen(world, win, 'true'), () => { win.document.fullscreenElement = { localName: 'video' }; });
  refused(seen, 'page_fullscreen'); clean(win);
  win.document.fullscreenElement = null;
  seen = await held(() => fullscreen(world, win, 'true'), () => { C.closing = { window: windowIdOf(world, win) }; });
  refused(seen, 'closing'); clean(win);
  C.closing = null;
  assert.equal(win.flag, false);

  // The app got there all the way first (flag, widget, its fullscreen event): unchanged at once, the
  // setter not called (it would do nothing and send no event); both ways; the same requestId answers it again.
  seen = await held(() => fullscreen(world, win, 'true', '--request-id', 'fs-ahead-on'), async () => { win.fullScreen = true; await done(win); });
  assert.deepEqual([ok(seen.answer).changed, ok(seen.answer).window.state, ok(seen.answer).window.fullScreen, seen.fullscreens], [false, 'fullscreen', true, 0]);
  assert.ok(seen.elapsed < 1000, `answered at once (${seen.elapsed}ms)`);
  clean(win);
  const calls = ff.fullscreens.length;
  assert.deepEqual(ok(await fullscreen(world, win, 'true', '--request-id', 'fs-ahead-on')), ok(seen.answer));
  assert.equal(ff.fullscreens.length, calls, 'the replay asks nothing');
  seen = await held(() => fullscreen(world, win, 'false'), async () => { win.fullScreen = false; await done(win); });
  assert.deepEqual([ok(seen.answer).changed, ok(seen.answer).window.state, ok(seen.answer).window.fullScreen, seen.fullscreens], [false, 'normal', false, 0]);
  assert.ok(seen.elapsed < 1000);
  clean(win);
  // The widget there but its fullscreen event not yet (FinishFullscreenChange comes after): changing,
  // at the request's start as well as just before Firefox is asked; nothing asked by the request.
  ff.eventDelay = 400;
  win.fullScreen = true;
  await until(() => win.windowState === 4);
  assert.equal(failed(await fullscreen(world, win, 'true'), 'refused').details.reason, 'changing');
  await done(win);
  seen = await held(() => fullscreen(world, win, 'false'), async () => { win.fullScreen = false; await until(() => win.windowState === 3); });
  assert.deepEqual([failed(seen.answer, 'refused').details.reason, seen.fullscreens], ['changing', 0]);
  clean(win);
  await done(win);
  ff.eventDelay = 5;
  // A window without Firefox's command: the fullscreen events heard since the request was taken decide.
  other.noCommand = true;
  ff.eventDelay = 400;
  seen = await held(() => fullscreen(world, other, 'true'), async () => { other.fullScreen = true; await until(() => other.windowState === 4); });
  assert.deepEqual([failed(seen.answer, 'refused').details.reason, seen.fullscreens], ['changing', 0]);
  await until(() => other.command.checked);
  ok(await fullscreen(world, other, 'false'));
  ff.eventDelay = 5;
  seen = await held(() => fullscreen(world, other, 'true'), async () => {
    const event = new Promise(resolve => other.addEventListener('fullscreen', resolve, { once: true }));
    other.fullScreen = true; await event;
  });
  assert.deepEqual([ok(seen.answer).changed, ok(seen.answer).window.state, seen.fullscreens], [false, 'fullscreen', 0]);
  clean(other);
  ok(await fullscreen(world, other, 'false'));
  other.noCommand = false;
  // The app went there and back before Firefox is asked: the window is as when taken, so it is asked once and changed.
  seen = await held(() => fullscreen(world, win, 'true'), async () => { win.fullScreen = true; await done(win); win.fullScreen = false; await done(win); });
  assert.deepEqual([ok(seen.answer).changed, ok(seen.answer).window.state, seen.fullscreens], [true, 'fullscreen', 1]);
  clean(win);
  seen = await held(() => fullscreen(world, win, 'false'), () => {});
  assert.deepEqual([ok(seen.answer).changed, ok(seen.answer).window.state, seen.fullscreens], [true, 'normal', 1]);
  clean(win);
  assert.deepEqual([ff.Services.focus.activeWindow, ff.activations], [null, []], 'nothing focused or activated');
});

test('windows close and tabs close: Firefox\'s close path as an operation; a beforeunload "stay" is the person\'s cancel, "leave" closes; the last tab closes its window', { timeout: 60000 }, async t => {
  const world = await system(t, { setup: ff => { ff.open({ tabs: 3 }); ff.open({ tabs: 1 }); } });
  const ff = world.env;
  const [win, other] = ff.windows;
  const [plain, guarded, third] = win.gBrowser.tabs;
  // A plain tab: closed, through removeTab without skipping its unload checks.
  const closed = ok(await run(world, 'tabs.close', ['tabs', 'close', tabIdOf(world, plain)]));
  assert.deepEqual([closed.operation.kind, closed.operation.state, closed.operation.step, closed.operation.target], ['tab.close', 'succeeded', 'closed', { tab: tabIdOf(world, plain) }]);
  assert.deepEqual(ff.removals.at(-1).options, { animate: false });
  assert.equal(plain.isConnected, false);
  // beforeunload: the person stays -> cancelled by the user (exit 7); the tab is still there.
  guarded.beforeunload = true; ff.stay = true;
  assert.equal(failed(await run(world, 'tabs.close', ['tabs', 'close', tabIdOf(world, guarded)]), 'cancelled').details.by, 'user');
  assert.equal(guarded.isConnected, true);
  // ... leaves -> closed; interaction_required was reported while the dialog was open.
  ff.stay = false;
  const stream = await subscription(t, world.directory);
  ok(await run(world, 'tabs.close', ['tabs', 'close', tabIdOf(world, guarded)]));
  await until(() => stream.events.some(event => event.name === 'operation.changed' && event.data.operation.state === 'interaction_required'));
  // The last tab of a window closes the window.
  ok(await run(world, 'tabs.close', ['tabs', 'close', tabIdOf(world, third)]));
  assert.equal(win.closed, true);
  failed(await run(world, 'windows.close', ['windows', 'close', windowIdOf(world, win)]), 'stale_reference');
  // A window: its own close checks decide. No without a dialog is refused; with a dialog, declined.
  ff.windowClosing = () => false;
  failed(await run(world, 'windows.close', ['windows', 'close', windowIdOf(world, other)]), 'refused');
  ff.windowClosing = () => { ff.notify({}, 'common-dialog-loaded'); return false; };
  failed(await run(world, 'windows.close', ['windows', 'close', windowIdOf(world, other)]), 'cancelled');
  assert.equal(other.closed, false);
  ff.windowClosing = () => true;
  const gone = ok(await run(world, 'windows.close', ['windows', 'close', windowIdOf(world, other)]));
  assert.deepEqual([gone.operation.kind, gone.operation.target], ['window.close', { window: windowIdOf(world, other) }]);
  assert.equal(other.closed, true);
  assert.deepEqual(closeSteps(world.proc).filter(step => step !== 'prompt'),
    ['closing', 'closed', 'closing', 'declined', 'closing', 'closed', 'closing', 'closed', 'closing', 'refused', 'closing', 'declined', 'closing', 'closed']);
  assert.deepEqual(world.native.pages.handled, [], 'no control request reached the AI\'s page access');
});

test('closes: one at a time even when a dialog waits in a nested event loop; a queued close can be cancelled and never runs; the same target joins; a target closed before its turn is gone', { timeout: 60000 }, async t => {
  const world = await system(t, { setup: ff => ff.open({ tabs: 5 }) });
  const ff = world.env;
  const [win] = ff.windows;
  const [a, b, c, d] = win.gBrowser.tabs;
  const control = world.native.BesideControl;
  const connection = await connect(readRecords(world.directory).records[0]);
  t.after(() => connection.close());
  const close = async tab => (await connection.request('tabs.close', { params: { tab: tabIdOf(world, tab) } })).result;
  const stateOf = id => world.broker.operations.find(op => op.id === id);
  ff.hold = true;
  const first = await close(a);
  const joined = await close(a);
  assert.deepEqual([joined.joined, joined.operation.id], [true, first.operation.id]);
  const second = await close(b), third = await close(c);
  assert.equal(ff.dispatched.length, 1, 'one task waits to run the next close');
  // Cancel the third while it waits for its turn: it never runs.
  const cancelled = (await connection.request('operations.cancel', { params: { id: third.operation.id } })).result.operation;
  assert.deepEqual([cancelled.state, cancelled.error.details], ['cancelled', { by: 'client' }]);
  // The first close's dialog spins a nested event loop: the next close's task, run inside it, does not start.
  a.beforeunload = true;
  const seen = [];
  ff.beforeunloadAnswer = () => { void control.nextClose(); seen.push([control.closing.id, b.isConnected]); };
  ff.dispatched.shift()();
  await until(() => stateOf(first.operation.id).state === 'succeeded');
  assert.deepEqual(seen, [[first.operation.id, true]]);
  await until(() => ff.dispatched.length === 1);
  ff.dispatched.shift()();
  await until(() => stateOf(second.operation.id).state === 'succeeded');
  assert.equal(c.isConnected, true, 'the cancelled close never ran');
  assert.equal(ff.dispatched.length, 0);
  await assert.rejects(connection.request('operations.cancel', { params: { id: second.operation.id } }), { code: 'not_cancellable' });
  // Closed by the person before its turn: gone (stale_reference); nothing else is closed instead.
  const late = await close(d);
  await until(() => ff.dispatched.length === 1);
  ff.closeTab(win, d);
  const left = win.gBrowser.tabs.length;
  ff.dispatched.shift()();
  await until(() => stateOf(late.operation.id).state === 'failed');
  assert.deepEqual([stateOf(late.operation.id).step, stateOf(late.operation.id).error.code], ['gone', 'stale_reference']);
  assert.equal(win.gBrowser.tabs.length, left);
  // A pipe that goes away drops the closes still waiting: nobody follows them.
  const waiting = await close(c);
  world.native.BesideControl.disconnect();
  ff.dispatched.shift()?.();
  await pause(20);
  assert.equal(c.isConnected, true);
  assert.notEqual(stateOf(waiting.operation.id).state, 'succeeded');
});

test('an effect is not taken back: a client that stops waiting still gets the browser\'s real answer for its requestId later, never a second window', { timeout: 30000 }, async t => {
  const world = await system(t, { setup: ff => ff.open({ tabs: 1 }) });
  const ff = world.env;
  const connection = await connect(readRecords(world.directory).records[0]);
  t.after(() => connection.close());
  const pending = connection.request('windows.open', { requestId: 'win-1', params: {} }, { signal: AbortSignal.timeout(1) });
  await assert.rejects(pending, { code: 'cancelled' });
  await until(() => ff.windows.length === 2 && ff.windows[1].gBrowserInit.delayedStartupFinished);
  await pause(50);
  // The abandoned request ran to its end and is remembered: the same requestId is answered from it.
  const replay = await connection.request('windows.open', { requestId: 'win-1', params: {} });
  assert.equal(replay.replayed, true);
  assert.equal(replay.result.window.id, windowIdOf(world, ff.windows[1]));
  assert.equal(ff.windows.length, 2, 'not opened again');
});

// ── Navigations: the request's own navigation, as Firefox's web progress reports it ──
const tabById = (world, id) => {
  for (const win of world.env.windows) for (const tab of win.gBrowser.tabs) if (tabIdOf(world, tab) === id) return tab;
  return null;
};
// The CLI's wait sees the tab between the test's notifications (it reads every 100 ms).
const settle = () => pause(250);

test('tabs navigate waits for its own navigation: before its document nothing counts (an existing blank tab, the same URL); redirects, its error page and a fragment do', { timeout: 60000 }, async t => {
  const world = await system(t, { setup: ff => ff.open({ tabs: 1, url: 'about:blank' }) });
  const ff = world.env;
  const [win] = ff.windows;
  const tab = win.gBrowser.tabs[0], id = tabIdOf(world, tab);
  // An existing blank tab asked for about:blank again: its old blank document is not the new one.
  ff.manual = true;
  for (const wait of ['commit', 'load']) {
    const early = failed(await run(world, 'tabs.navigate', ['tabs', 'navigate', id, 'about:blank', '--wait', wait, '--timeout', '400ms']), 'wait_timeout');
    assert.deepEqual([early.details.reached, early.details.navigation.state], ['requested', 'requested']);
  }
  const blank = run(world, 'tabs.navigate', ['tabs', 'navigate', id, 'about:blank', '--wait', 'load']);
  await until(() => tab.state.loads.length === 3);
  await settle();
  tab.web.start('about:blank');
  await settle();
  // A frame inside the page loading changes nothing.
  tab.web.subframe('https://frame.test/inner');
  await settle();
  tab.web.commit('about:blank');
  await settle();
  tab.web.stop('about:blank');
  const done = ok(await blank);
  assert.deepEqual([done.reached, done.navigation.state, done.navigation.kind], ['loaded', 'loaded', 'load']);
  assert.notEqual(done.navigation.document, done.previousDocument);
  assert.equal(done.navigation.document, done.tab.document);
  assert.ok(ff.progressMasks.every(mask => mask === (0x4 | 0x8 | 0x80)));
  ff.manual = false;

  // The same URL again: a new document, not the one already shown.
  ok(await run(world, 'tabs.navigate', ['tabs', 'navigate', id, 'https://example.test/a', '--wait', 'load']));
  const same = ok(await run(world, 'tabs.navigate', ['tabs', 'navigate', id, 'https://example.test/a', '--wait', 'load']));
  assert.notEqual(same.navigation.document, same.previousDocument);
  // A redirect is the same navigation: its channel keeps the original URI.
  ff.redirects['https://example.test/r'] = 'https://example.test/final';
  const redirected = ok(await run(world, 'tabs.navigate', ['tabs', 'navigate', id, 'https://example.test/r', '--wait', 'load']));
  assert.deepEqual([redirected.tab.url, redirected.navigation.state, redirected.reached], ['https://example.test/final', 'loaded', 'loaded']);
  // A failed load ends in its own error page.
  const broken = ok(await run(world, 'tabs.navigate', ['tabs', 'navigate', id, 'https://broken.invalid/', '--wait', 'load']));
  assert.deepEqual([broken.tab.page, broken.navigation.errorPage, broken.reached], ['error', true, 'loaded']);
  // A fragment of the shown page: the same document.
  ok(await run(world, 'tabs.navigate', ['tabs', 'navigate', id, 'https://example.test/final', '--wait', 'load']));
  const fragment = ok(await run(world, 'tabs.navigate', ['tabs', 'navigate', id, 'https://example.test/final#part', '--wait', 'load']));
  assert.deepEqual([fragment.navigation.kind, fragment.reached, fragment.tab.url], ['same_document', 'loaded', 'https://example.test/final#part']);
  assert.equal(fragment.navigation.document, fragment.previousDocument);
  // A new tab opened on about:blank shows its first document: that is its result.
  const fresh = ok(await run(world, 'tabs.open', ['tabs', 'open', 'about:blank', '--wait', 'load']));
  assert.deepEqual([fresh.navigation.kind, fresh.reached], ['initial', 'loaded']);
});

test('tabs navigate never reports another navigation as its own: the app window or the page taking the tab first, a newer request (also to the same URL), a beforeunload "stay", a closed tab; a timeout and the same requestId read the same navigation', { timeout: 90000 }, async t => {
  const world = await system(t, { setup: ff => ff.open({ tabs: 1, url: 'https://old.test/' }) });
  const ff = world.env;
  const [win] = ff.windows;
  const tab = win.gBrowser.tabs[0], id = tabIdOf(world, tab);
  const wanted = 'https://wanted.test/requested', gui = 'https://unrelated.test/gui-navigation';
  ff.manual = true;
  const navigate = (url, ...extra) => run(world, 'tabs.navigate', ['tabs', 'navigate', id, url, '--wait', 'load', '--timeout', '10s', ...extra]);
  const asked = n => until(() => tab.state.loads.length === n);
  // Started, then another navigation began (its start hidden while this one
  // loaded): this one was aborted and the other one's document came.
  let pending = navigate(wanted);
  await asked(1); await settle();
  tab.web.start(wanted); await settle();
  tab.web.stop(wanted, NS_BINDING_ABORTED);
  tab.web.commit(gui, { origin: gui });
  tab.web.stop(gui);
  let error = failed(await pending, 'superseded');
  assert.deepEqual([error.details.reason, error.details.navigation.document], ['other_navigation', null]);
  // Started, then another start reported: superseded at once.
  pending = navigate(wanted);
  await asked(2); await settle();
  tab.web.start(wanted); await settle();
  tab.web.start(gui);
  assert.equal(failed(await pending, 'superseded').details.reason, 'other_navigation');
  // Another document committed before this navigation was seen starting.
  pending = navigate(wanted);
  await asked(3); await settle();
  tab.web.start(gui);
  tab.web.commit(gui, { origin: gui });
  assert.equal(failed(await pending, 'superseded').details.reason, 'other_navigation');
  // Committed, then replaced before it finished loading: committed counts for --wait commit only.
  pending = navigate(wanted);
  await asked(4); await settle();
  tab.web.start(wanted); tab.web.commit(wanted); await settle();
  tab.web.start(gui);
  error = failed(await pending, 'superseded');
  assert.deepEqual([error.details.reached, error.details.navigation.state], ['committed', 'superseded']);
  assert.match(error.details.navigation.document, /^d\d+$/);
  // An earlier load still reported before this one started is replaced by it: this one succeeds.
  pending = navigate(wanted);
  await asked(5); await settle();
  tab.web.start('https://earlier.test/'); tab.web.stop('https://earlier.test/', NS_BINDING_ABORTED);
  tab.web.start(wanted); tab.web.commit(wanted); tab.web.stop(wanted);
  assert.equal(ok(await pending).reached, 'loaded');

  // A slow A, then B in the same tab (another client): A is superseded by the
  // newer request, B is followed on its own, also when both name one URL.
  for (const second of ['https://b.test/', 'https://a.test/']) {
    const loads = tab.state.loads.length;
    const a = navigate('https://a.test/');
    await asked(loads + 1); await settle();
    tab.web.start('https://a.test/'); await settle();
    const b = navigate(second);
    assert.equal(failed(await a, 'superseded').details.reason, 'newer_request');
    await asked(loads + 2);
    tab.web.stop('https://a.test/', NS_BINDING_ABORTED);
    tab.web.start(second); tab.web.commit(second); tab.web.stop(second);
    const result = ok(await b);
    assert.deepEqual([result.reached, result.tab.url], ['loaded', second]);
  }

  // A timeout ends only the wait; the same requestId reads the same navigation (never sent again).
  const loads = tab.state.loads.length;
  const late = failed(await run(world, 'tabs.navigate', ['tabs', 'navigate', id, wanted, '--request-id', 'nav-late', '--timeout', '300ms']), 'wait_timeout');
  tab.web.start(wanted); tab.web.commit(wanted); tab.web.stop(wanted);
  const replayed = ok(await run(world, 'tabs.navigate', ['tabs', 'navigate', id, wanted, '--request-id', 'nav-late', '--wait', 'load']));
  assert.deepEqual([replayed.navigation.id, replayed.reached, tab.state.loads.length], [late.details.navigation.id, 'loaded', loads + 1]);

  // beforeunload: the person stays (cancelled by the user), or leaves (the navigation goes on).
  ff.manual = false;
  tab.beforeunload = true;
  pending = run(world, 'tabs.navigate', ['tabs', 'navigate', id, 'https://next.test/', '--wait', 'load']);
  await until(() => tab.state.dialog); await settle();
  ff.answerUnload(tab, false);
  error = failed(await pending, 'cancelled');
  assert.deepEqual([error.details.by, error.details.reason], ['user', 'beforeunload']);
  pending = run(world, 'tabs.navigate', ['tabs', 'navigate', id, 'https://next.test/', '--wait', 'load']);
  await until(() => tab.state.dialog); await settle();
  ff.answerUnload(tab, true);
  assert.equal(ok(await pending).tab.url, 'https://next.test/');
  tab.beforeunload = false;

  // The tab closed while waiting: a stale reference, nothing else reported.
  ff.manual = true;
  pending = navigate('https://gone.test/');
  await until(() => tab.state.loads.at(-1).spec === 'https://gone.test/'); await settle();
  ff.closeTab(win, tab);
  assert.equal(failed(await pending, 'stale_reference').details.tab, id);
  assert.deepEqual(world.native.pages.handled, [], 'no control request reached the AI\'s page access');
});

test('Firefox 157 as the app reported it: a refused connection ends in its own error page with no stop after it; a beforeunload "stay" is seen in the tab\'s window although its browser has no ownerGlobal', { timeout: 60000 }, async t => {
  const world = await system(t, { setup: ff => ff.open({ tabs: 1, url: 'http://127.0.0.1:8000/browse' }) });
  const ff = world.env;
  const [win] = ff.windows;
  const tab = win.gBrowser.tabs[0], id = tabIdOf(world, tab);
  const refused = 'http://127.0.0.1:9/closed';
  ff.manual = true;
  const navigate = (url, wait = 'load') => run(world, 'tabs.navigate', ['tabs', 'navigate', id, url, '--wait', wait, '--timeout', '5s']);
  // Its start, its stop (connection refused), its error page's document (the same request, a new window global); nothing after.
  let pending = navigate(refused);
  await until(() => tab.state.loads.length === 1); await settle();
  tab.web.start(refused); await settle();
  tab.web.stop(refused, NS_ERROR_CONNECTION_REFUSED); await settle();
  tab.web.commit(refused, { errorPage: true });
  let done = ok(await pending);
  assert.deepEqual([done.reached, done.navigation.state, done.navigation.kind, done.navigation.errorPage, done.tab.page, done.tab.loading],
    ['loaded', 'loaded', 'load', true, 'error', false]);
  assert.match(done.navigation.document, /^d\d+$/);
  assert.equal(done.navigation.document, done.tab.document);
  assert.notEqual(done.navigation.document, done.previousDocument);
  // The error page's document before the failed load's stop: loaded at that stop.
  pending = navigate(refused);
  await until(() => tab.state.loads.length === 2); await settle();
  tab.web.start(refused);
  tab.web.commit(refused, { errorPage: true }); await settle();
  tab.web.stop(refused, NS_ERROR_CONNECTION_REFUSED);
  done = ok(await pending);
  assert.deepEqual([done.reached, done.navigation.errorPage], ['loaded', true]);
  // An error page another load's request shows is not this navigation's.
  pending = navigate(refused);
  await until(() => tab.state.loads.length === 3); await settle();
  tab.web.start(refused);
  tab.web.stop(refused, NS_ERROR_CONNECTION_REFUSED); await settle();
  tab.web.commit('https://other.invalid/', { errorPage: true });
  assert.equal(failed(await pending, 'superseded').details.reason, 'other_navigation');
  // Its error page reported before the tab's window global is the new one: loaded once that document is.
  pending = navigate(refused);
  await until(() => tab.state.loads.length === 4); await settle();
  tab.web.start(refused);
  tab.web.stop(refused, NS_ERROR_CONNECTION_REFUSED);
  tab.web.commit(refused, { errorPage: true, late: true });
  done = ok(await pending);
  assert.deepEqual([done.reached, done.navigation.errorPage, done.navigation.document], ['loaded', true, done.tab.document]);
  assert.notEqual(done.navigation.document, done.previousDocument);
  // A failed load whose error page never came: it stopped, not loaded.
  pending = navigate(refused);
  await until(() => tab.state.loads.length === 5); await settle();
  tab.web.start(refused);
  tab.web.stop(refused, NS_ERROR_CONNECTION_REFUSED);
  assert.equal(failed(await pending, 'refused').details.reason, 'failed');

  // beforeunload "stay": PromptParent's DOMModalDialogClosed reaches the tab's
  // window (the browser's ownerDocument.defaultView; ownerGlobal is undefined).
  assert.equal(tab.linkedBrowser.ownerGlobal, undefined);
  ff.manual = false;
  tab.state.url = 'http://127.0.0.1:8000/unload';
  tab.beforeunload = true;
  pending = navigate('http://127.0.0.1:8000/browse?step=after');
  await until(() => tab.state.dialog); await settle();
  assert.equal(win.listeners.filter(item => item.type === 'DOMModalDialogClosed').length, 1);
  ff.answerUnload(tab, false);
  const error = failed(await pending, 'cancelled');
  assert.deepEqual([error.details.by, error.details.reason, error.details.navigation.state, tab.state.url], ['user', 'beforeunload', 'declined', 'http://127.0.0.1:8000/unload']);
  // Its listeners are gone with it.
  assert.equal(win.listeners.filter(item => item.type === 'DOMModalDialogClosed').length, 0);
  assert.equal(tab.progress.listeners.size, 0);
  tab.beforeunload = false;
});

test('windows close without Firefox\'s close checks (WindowIsClosing missing or answering neither yes nor no) closes nothing and says so', { timeout: 30000 }, async t => {
  const world = await system(t, { setup: ff => { ff.open({ tabs: 1 }); ff.open({ tabs: 1 }); } });
  const ff = world.env;
  const [win, other] = ff.windows;
  let closes = 0;
  const close = win.close;
  win.close = () => { closes++; close(); };
  delete win.WindowIsClosing;
  const error = failed(await run(world, 'windows.close', ['windows', 'close', windowIdOf(world, win)]), 'unsupported');
  assert.equal(error.details.operation.error.details.reason, 'close_checks_unavailable');
  win.WindowIsClosing = () => undefined;
  failed(await run(world, 'windows.close', ['windows', 'close', windowIdOf(world, win)]), 'unsupported');
  assert.deepEqual([closes, win.closed], [0, false]);
  // A tab whose window has no tabbrowser close path either.
  const removeTab = other.gBrowser.removeTab;
  other.gBrowser.removeTab = undefined;
  failed(await run(world, 'tabs.close', ['tabs', 'close', tabIdOf(world, other.gBrowser.tabs[0])]), 'unsupported');
  other.gBrowser.removeTab = removeTab;
  assert.deepEqual(closeSteps(world.proc), ['unguarded', 'closing', 'unguarded', 'unguarded']);
  // With them, the same window closes as before.
  win.WindowIsClosing = () => true;
  ok(await run(world, 'windows.close', ['windows', 'close', windowIdOf(world, win)]));
  assert.deepEqual([closes, win.closed], [1, true]);
});

// ── Tab state: tabs move, duplicate, pin, mute ─────────────────────────────
// The fixtures follow Firefox 157's Tabbrowser: moveTabBefore/After keep
// pinned tabs first; adoptTab fires the adopting tab's TabOpen (adoptedTab)
// and, except for its window's last tab, the old tab's TabClose (adoptedBy)
// before swapping a loaded tab's browsers (and permanentKeys), copies a lazy
// tab into a new lazy one with its own key, refuses private <-> normal, closes
// the old window with its last tab and aborts the dialogs over the tab (on
// TabClose, or when that window closes); SessionStore
// restores a duplicate later (SSTabRestoring, SSTabRestored); pinTab/unpinTab
// and toggleMuteAudio act on the one tab.
const stripOf = (world, win) => win.gBrowser.tabs.filter(item => !item.closing).map(item => tabIdOf(world, item));
const listed = async (world, id) => ok(await run(world, 'tabs.list', ['tabs', 'list'])).tabs.find(row => row.id === id) ?? null;
const dialogListeners = win => win.listeners.filter(item => item.type === 'DOMModalDialogClosed' || item.type === 'DOMWillOpenModalDialog').length;

test('tabs move in its window: to the tabs list position asked (moveTabBefore/After), the same position again moves nothing; pinned tabs stay first; out of range, hidden, grouped and bad or missing --index move nothing', { timeout: 60000 }, async t => {
  const world = await system(t, { setup: ff => ff.open({ tabs: 1, url: 'https://example.test/a' }) });
  const ff = world.env;
  const [win] = ff.windows;
  const a = win.gBrowser.tabs[0];
  const [b, c, d] = ['b', 'c', 'd'].map(name => ff.addTab(win, `https://example.test/${name}`));
  const ids = tabs => tabs.map(tab => tabIdOf(world, tab));
  const move = (tab, ...args) => run(world, 'tabs.move', ['tabs', 'move', tabIdOf(world, tab), ...args]);
  const selected = win.gBrowser.selectedTab, document = (await listed(world, tabIdOf(world, d))).document;
  let moved = ok(await move(d, '--index', '0'));
  assert.deepEqual([moved.tab.id, moved.tab.index, moved.tab.windowId, moved.tab.document, moved.from, moved.sourceWindowClosed],
    [tabIdOf(world, d), 0, windowIdOf(world, win), document, { windowId: windowIdOf(world, win), index: 3 }, false]);
  assert.deepEqual(stripOf(world, win), ids([d, a, b, c]));
  assert.deepEqual([win.gBrowser.selectedTab, ff.Services.focus.activeWindow, ff.activations], [selected, null, []], 'the selection and the app\'s focus stay');
  // Already there: Firefox is not asked to move it.
  const asked = ff.moves.length;
  assert.equal(ok(await move(d, '--index', '0')).tab.index, 0);
  assert.equal(ff.moves.length, asked);
  ok(await move(d, '--index', '3'));
  assert.deepEqual([stripOf(world, win), ff.moves.at(-1).before, ff.moves.at(-1).target], [ids([a, b, c, d]), false, c]);
  ok(await move(a, '--index', '2'));
  assert.deepEqual(stripOf(world, win), ids([b, c, a, d]));
  // Refused, nothing moved.
  const strip = stripOf(world, win);
  const range = failed(await move(a, '--index', '4'), 'invalid_params');
  assert.deepEqual([range.details.field, range.details.max], ['index', 3]);
  for (const args of [[], ['--index', '-1'], ['--index', 'x'], ['--index', '1.5'], ['--index', '0', '--pinned', 'true']]) failed(await move(a, ...args), 'usage_error');
  failed(await run(world, 'tabs.move', ['tabs', 'move', 't' + '0'.repeat(16), '--index', '0']), 'stale_reference');
  failed(await move(a, '--index', '0', '--window', 'w' + '0'.repeat(16)), 'stale_reference');
  a.hidden = true;
  assert.equal(failed(await move(a, '--index', '0'), 'refused').details.reason, 'hidden');
  a.hidden = false;
  // In a tab group or split view, or right next to one (it would join it).
  c.group = { id: 'group' };
  assert.equal(failed(await move(c, '--index', '0'), 'refused').details.reason, 'grouped');
  assert.equal(failed(await move(d, '--index', '1'), 'refused').details.reason, 'grouped');
  c.group = null;
  assert.deepEqual(stripOf(world, win), strip);
  // Pinned tabs stay first: a move never pins or unpins.
  win.gBrowser.pinTab(a);
  assert.deepEqual(stripOf(world, win), ids([a, b, c, d]));
  assert.equal(failed(await move(b, '--index', '0'), 'refused').details.reason, 'pinned_region');
  assert.equal(failed(await move(a, '--index', '1'), 'refused').details.reason, 'pinned_region');
  moved = ok(await move(d, '--index', '1'));
  assert.deepEqual([stripOf(world, win), moved.tab.pinned, a.pinned], [ids([a, d, b, c]), false, true]);
  win.gBrowser.pinTab(b);
  ok(await move(b, '--index', '0'));
  assert.deepEqual(stripOf(world, win), ids([b, a, d, c]));
});

test('tabs move to another window (adoptTab): the tab keeps its id, document and its navigation in progress, followed there to its end; a lazy tab stays unloaded and keeps its id; the last tab closes its window; private and normal windows do not mix; an AI task tab stays', { timeout: 60000 }, async t => {
  const world = await system(t, { setup: ff => { ff.open({ tabs: 1, url: 'https://example.test/m' }); ff.open({ tabs: 1, url: 'https://example.test/o' }); ff.open({ tabs: 1, private: true, url: 'https://example.test/p' }); } });
  const ff = world.env;
  const [main, other, secret] = ff.windows;
  const b = ff.addTab(main, 'https://example.test/b'), id = tabIdOf(world, b), key = b.permanentKey;
  const otherId = windowIdOf(world, other), shown = other.gBrowser.selectedTab;
  const before = await listed(world, id);
  // A navigation in progress (started, no document yet) when the tab moves.
  ff.manual = true;
  const pending = run(world, 'tabs.navigate', ['tabs', 'navigate', id, 'https://example.test/next', '--wait', 'load', '--timeout', '10s']);
  await until(() => b.state.loads.length === 1); await settle();
  b.web.start('https://example.test/next'); await settle();
  const moved = ok(await run(world, 'tabs.move', ['tabs', 'move', id, '--window', otherId, '--index', '1']));
  assert.deepEqual([moved.tab.id, moved.tab.windowId, moved.tab.index, moved.tab.document, moved.from, moved.sourceWindowClosed, moved.tab.navigation.state],
    [id, otherId, 1, before.document, { windowId: windowIdOf(world, main), index: 1 }, false, 'started']);
  const adopted = other.gBrowser.tabs[1];
  assert.notEqual(adopted, b, 'a new tab element in the other window');
  assert.deepEqual([adopted.permanentKey, ff.adoptions.at(-1).tabIndex, ff.adoptions.at(-1).selectTab], [key, 1, false]);
  assert.deepEqual([other.gBrowser.selectedTab, ff.Services.focus.activeWindow, ff.activations], [shown, null, []]);
  assert.equal(other.listeners.filter(item => item.type === 'DOMModalDialogClosed').length, 1, 'its dialogs are heard in its new window');
  adopted.web.commit('https://example.test/next'); await settle();
  adopted.web.stop('https://example.test/next');
  const done = ok(await pending);
  assert.deepEqual([done.reached, done.tab.windowId, done.navigation.id, done.tab.url], ['loaded', otherId, moved.tab.navigation.id, 'https://example.test/next']);
  assert.deepEqual([dialogListeners(main), dialogListeners(other), adopted.progress.listeners.size], [0, 0, 0], 'nothing is left listening in either window');
  ff.manual = false;
  // A lazy tab: Firefox copies its state into a new lazy tab with that tab's own key; the id is carried over, nothing is loaded.
  const lazy = ff.addTab(main, 'https://example.test/lazy', { lazy: true }), lazyId = tabIdOf(world, lazy);
  const reads = ff.lazyReads;
  const carried = ok(await run(world, 'tabs.move', ['tabs', 'move', lazyId, '--window', otherId, '--index', '0']));
  assert.deepEqual([carried.tab.id, carried.tab.pending, carried.tab.index, ff.lazyReads], [lazyId, true, 0, reads]);
  assert.notEqual(other.gBrowser.tabs[0].permanentKey, lazy.permanentKey);
  assert.deepEqual(stripOf(world, other).slice(0, 1), [lazyId]);
  // Private and normal windows do not mix (swapBrowsersAndCloseOther): refused before asking Firefox.
  const plain = main.gBrowser.tabs[0], adoptions = ff.adoptions.length;
  assert.equal(failed(await run(world, 'tabs.move', ['tabs', 'move', tabIdOf(world, plain), '--window', windowIdOf(world, secret), '--index', '0']), 'refused').details.reason, 'private_mismatch');
  assert.deepEqual([ff.adoptions.length, plain.isConnected], [adoptions, true]);
  // Firefox declining the swap: the tab stays where it was.
  const adopt = other.gBrowser.adoptTab;
  other.gBrowser.adoptTab = () => null;
  assert.equal(failed(await run(world, 'tabs.move', ['tabs', 'move', tabIdOf(world, plain), '--window', otherId, '--index', '0']), 'refused').details.reason, 'not_moved');
  other.gBrowser.adoptTab = adopt;
  assert.equal((await listed(world, tabIdOf(world, plain))).windowId, windowIdOf(world, main));
  // A conversation's task tab is not taken out of its task's window; within it, it moves.
  const task = ff.addTab(main, 'https://example.test/task');
  world.native.pages.tasks.set('scope', { tabs: new Map([['ai', task]]) });
  assert.equal(failed(await run(world, 'tabs.move', ['tabs', 'move', tabIdOf(world, task), '--window', otherId, '--index', '0']), 'refused').details.reason, 'ai_task');
  assert.equal(ok(await run(world, 'tabs.move', ['tabs', 'move', tabIdOf(world, task), '--index', '0'])).tab.owner, 'ai');
  // The last tab of a window: Firefox closes that window after the move.
  const lone = ff.open({ tabs: 1, url: 'https://example.test/lone' });
  const last = ok(await run(world, 'tabs.move', ['tabs', 'move', tabIdOf(world, lone.gBrowser.tabs[0]), '--window', otherId, '--index', '0']));
  assert.equal(last.sourceWindowClosed, true);
  await until(() => lone.closed);
  assert.ok(!ok(await run(world, 'windows.list', ['windows', 'list'])).windows.some(row => row.id === windowIdOf(world, lone)));
});

test('tabs move and beforeunload: a move to another window closes the prompt (Firefox aborts it) and its navigation is refused (prompt_aborted), not a person\'s stay; a drag in the app does the same; the same requestId moves once; racing moves both run; a tab being closed is not moved', { timeout: 60000 }, async t => {
  const world = await system(t, { setup: ff => { ff.open({ tabs: 1, url: 'https://example.test/m' }); ff.open({ tabs: 1, url: 'https://example.test/o' }); } });
  const ff = world.env;
  const [main, other] = ff.windows;
  const guarded = ff.addTab(main, 'http://127.0.0.1:8000/unload'), id = tabIdOf(world, guarded);
  guarded.beforeunload = true;
  const navigate = () => run(world, 'tabs.navigate', ['tabs', 'navigate', id, 'https://example.test/left', '--wait', 'load', '--timeout', '10s']);
  const move = (window, index, ...more) => run(world, 'tabs.move', ['tabs', 'move', id, '--window', windowIdOf(world, window), '--index', String(index), ...more]);
  let pending = navigate();
  await until(() => guarded.state.dialog); await settle();
  ok(await move(other, 1));
  let error = failed(await pending, 'refused');
  assert.deepEqual([error.details.reason, error.details.navigation.state, error.details.navigation.reason], ['prompt_aborted', 'stopped', 'prompt_aborted']);
  const moved = other.gBrowser.tabs[1];
  assert.deepEqual([moved.state.url, moved.state.dialog, dialogListeners(main), dialogListeners(other)], ['http://127.0.0.1:8000/unload', false, 0, 0]);
  // A drag in the app (Firefox's adoptTab, not this control): heard through the window's TabClose (adoptedBy).
  pending = navigate();
  await until(() => moved.state.dialog); await settle();
  const back = main.gBrowser.adoptTab(moved, { tabIndex: 1 });
  error = failed(await pending, 'refused');
  assert.equal(error.details.reason, 'prompt_aborted');
  assert.deepEqual([tabIdOf(world, back), (await listed(world, id)).windowId], [id, windowIdOf(world, main)]);
  // A person's stay after the move is still theirs.
  pending = navigate();
  await until(() => back.state.dialog); await settle();
  ff.answerUnload(back, false);
  assert.deepEqual(Object.values((({ by, reason }) => ({ by, reason }))(failed(await pending, 'cancelled').details)), ['user', 'beforeunload']);
  back.beforeunload = false;
  // The same requestId moves once and answers the same; other content under it conflicts.
  const first = ok(await move(main, 0, '--request-id', 'move-1'));
  const count = ff.moves.length + ff.adoptions.length;
  assert.deepEqual(ok(await move(main, 0, '--request-id', 'move-1')), first);
  assert.equal(ff.moves.length + ff.adoptions.length, count);
  failed(await move(main, 1, '--request-id', 'move-1'), 'request_id_conflict');
  // Two clients at once: each move runs in turn, and the strip is what the last one did.
  const [x, y] = await Promise.all([move(other, 0), move(main, 1)]).then(values => values.map(ok));
  const now = await listed(world, id);
  assert.ok([x, y].some(result => result.tab.windowId === now.windowId && result.tab.index === now.index), JSON.stringify([x.tab, y.tab, now]));
  // A tab whose close waits for its turn is not moved.
  ff.hold = true;
  const closing = run(world, 'tabs.close', ['tabs', 'close', id]);
  await until(() => world.native.BesideControl.closes.length === 1 || world.native.BesideControl.closeScheduled);
  assert.equal(failed(await move(main, 0), 'refused').details.reason, 'closing');
  ff.hold = false;
  for (const fn of ff.dispatched.splice(0)) fn();
  assert.equal(ok(await closing).operation.step, 'closed');
});

test('tabs close while the tab moves to another window with its beforeunload prompt open (a drag in the app: adoptTab): not closed and not a person\'s stay but moved (prompt_aborted), alike in the answer, operations inspect/list and events, also when it was its window\'s last tab; the same requestId does not close again; a window close stopped so is aborted too; a close after the move closes it', { timeout: 60000 }, async t => {
  const world = await system(t, { setup: ff => { ff.open({ tabs: 1, url: 'https://example.test/m' }); ff.open({ tabs: 1, url: 'https://example.test/o' }); } });
  const ff = world.env;
  const [main, other] = ff.windows;
  const guarded = ff.addTab(main, 'http://127.0.0.1:8000/unload'), id = tabIdOf(world, guarded);
  guarded.beforeunload = true;
  const before = await listed(world, id);
  const tabListeners = win => win.gBrowser.tabContainer.listeners.filter(item => item.type === 'TabClose').length;
  const counts = [main, other].map(win => [dialogListeners(win), tabListeners(win)]);
  const stream = await subscription(t, world.directory);
  // In the prompt's nested event loop the person drags the tab to the other window.
  let adopted = null;
  ff.beforeunloadAnswer = () => { ff.beforeunloadAnswer = null; assert.equal(guarded.state.dialog, true); adopted = other.gBrowser.adoptTab(guarded, { tabIndex: 1, selectTab: false }); };
  const close = (target, ...more) => run(world, 'tabs.close', ['tabs', 'close', target, ...more]);
  const first = await close(id, '--request-id', 'close-moved');
  const error = failed(first, 'refused');
  const operation = error.details.operation;
  assert.deepEqual([error.details.reason, operation.kind, operation.state, operation.step, operation.target, operation.error.details],
    ['prompt_aborted', 'tab.close', 'failed', 'moved', { tab: id }, { reason: 'prompt_aborted' }]);
  assert.notEqual(error.details.by, 'user', 'nobody said stay');
  // The page is alive in the other window: the same id and document, its prompt closed.
  const now = await listed(world, id);
  assert.deepEqual([now.windowId, now.index, now.document, now.dialog, adopted.isConnected, guarded.isConnected],
    [windowIdOf(world, other), 1, before.document, false, true, false]);
  assert.deepEqual(closeSteps(world.proc).slice(-3), ['closing', 'prompt', 'aborted']);
  // operations inspect and list, and the events, say the same.
  const inspected = ok(await run(world, 'operations.inspect', ['operations', 'inspect', operation.id])).operation;
  assert.deepEqual(inspected, operation);
  assert.deepEqual(ok(await run(world, 'operations.list', ['operations', 'list'])).operations.find(item => item.id === operation.id), operation);
  await until(() => stream.events.some(event => event.name === 'operation.changed' && event.data.operation.id === operation.id && event.data.operation.state === 'failed'));
  const last = stream.events.filter(event => event.name === 'operation.changed' && event.data.operation.id === operation.id).at(-1).data.operation;
  assert.deepEqual(last, operation);
  assert.ok(stream.events.some(event => event.name === 'operation.changed' && event.data.operation.id === operation.id && event.data.operation.state === 'interaction_required'));
  // The same requestId answers the same and closes nothing.
  const removals = ff.removals.length;
  assert.deepEqual(await close(id, '--request-id', 'close-moved'), first);
  assert.equal(ff.removals.length, removals);
  assert.equal(adopted.isConnected, true);
  assert.deepEqual([main, other].map(win => [dialogListeners(win), tabListeners(win)]), counts, 'the close\'s listeners are gone');
  // A close asked after the move: Firefox's checks there decide; the person leaves -> closed.
  const closed = ok(await close(id));
  assert.deepEqual([closed.operation.state, closed.operation.step, adopted.isConnected], ['succeeded', 'closed', false]);
  // The window's last tab: the move closes that window (adoptTab), the tab still lives on.
  const lone = ff.open({ tabs: 1, url: 'http://127.0.0.1:8000/unload' });
  const only = lone.gBrowser.tabs[0], onlyId = tabIdOf(world, only);
  only.beforeunload = true;
  ff.beforeunloadAnswer = () => { ff.beforeunloadAnswer = null; adopted = main.gBrowser.adoptTab(only, { tabIndex: 1, selectTab: false }); };
  const last2 = failed(await close(onlyId), 'refused');
  assert.deepEqual([last2.details.reason, last2.details.operation.step], ['prompt_aborted', 'moved']);
  await until(() => lone.closed);
  assert.deepEqual([(await listed(world, onlyId)).windowId, adopted.isConnected], [windowIdOf(world, main), true]);
  // A window close whose beforeunload check a move stopped: aborted, not declined; the window stays.
  const holder = ff.open({ tabs: 1, url: 'https://example.test/h' });
  const page = ff.addTab(holder, 'http://127.0.0.1:8000/unload'), pageId = tabIdOf(world, page);
  ff.windowClosing = () => {
    holder.dispatch('DOMWillOpenModalDialog', { type: 'DOMWillOpenModalDialog', target: page.linkedBrowser, detail: { inPermitUnload: true, tabPrompt: true } });
    ff.notify({}, 'common-dialog-loaded');
    page.state.dialog = true;
    adopted = other.gBrowser.adoptTab(page, { tabIndex: 0, selectTab: false });
    return false;
  };
  const stopped = failed(await run(world, 'windows.close', ['windows', 'close', windowIdOf(world, holder)]), 'refused');
  assert.deepEqual([stopped.details.reason, stopped.details.operation.step, holder.closed, (await listed(world, pageId)).windowId],
    ['prompt_aborted', 'moved', false, windowIdOf(world, other)]);
  // A tab moved out after its prompt was answered (leave), while the next
  // tab's prompt is open and the person says no there: declined as before.
  const answered = ff.addTab(holder, 'http://127.0.0.1:8000/unload'), next = ff.addTab(holder, 'http://127.0.0.1:8000/unload');
  const prompt = (tab, type, detail) => holder.dispatch(type, { type, target: tab.linkedBrowser, detail });
  ff.windowClosing = () => {
    prompt(answered, 'DOMWillOpenModalDialog', { inPermitUnload: true, tabPrompt: true }); ff.notify({}, 'common-dialog-loaded');
    prompt(answered, 'DOMModalDialogClosed', { promptType: 'beforeunload', areLeaving: true });
    prompt(next, 'DOMWillOpenModalDialog', { inPermitUnload: true, tabPrompt: true }); ff.notify({}, 'common-dialog-loaded');
    other.gBrowser.adoptTab(answered, { tabIndex: 0, selectTab: false });
    prompt(next, 'DOMModalDialogClosed', { promptType: 'beforeunload', areLeaving: false });
    return false;
  };
  const declined = failed(await run(world, 'windows.close', ['windows', 'close', windowIdOf(world, holder)]), 'cancelled');
  assert.deepEqual([declined.details.by, declined.details.operation.step, holder.closed], ['user', 'declined', false]);
});

test('a window\'s last tab moved by the app (Firefox\'s adoptTab: no TabClose, its window closes and that aborts the prompt): a close asking then is moved (prompt_aborted), never closed; a navigation asking then is stopped (prompt_aborted), not left requested, and a person\'s stay later is theirs; a lazy last tab keeps its id; a window close whose only tab moves out is closed, the tab lives on', { timeout: 60000 }, async t => {
  const world = await system(t, { setup: ff => { ff.open({ tabs: 1, url: 'https://example.test/m' }); } });
  const ff = world.env;
  const [main] = ff.windows;
  const tabEvents = () => main.gBrowser.tabContainer.listeners.filter(item => item.type === 'TabClose').length;
  const counts = () => [dialogListeners(main), tabEvents()];
  const lonely = () => { const win = ff.open({ tabs: 1, url: 'http://127.0.0.1:8000/unload' }); const tab = win.gBrowser.tabs[0]; tab.beforeunload = true; return [win, tab, tabIdOf(world, tab)]; };
  // T3: tabs close of the only tab; in its prompt's nested event loop the app moves it to the main window.
  let [lone, only, id] = lonely();
  const before = await listed(world, id), at = counts();
  let adopted = null, sourceClose = null;
  lone.gBrowser.tabContainer.addEventListener('TabClose', event => { sourceClose = event; });
  ff.beforeunloadAnswer = () => { ff.beforeunloadAnswer = null; assert.equal(only.state.dialog, true); adopted = main.gBrowser.adoptTab(only, { tabIndex: 1, selectTab: false }); };
  const close = (target, ...more) => run(world, 'tabs.close', ['tabs', 'close', target, ...more]);
  const first = await close(id, '--request-id', 'close-last', '--timeout', '10s');
  const error = failed(first, 'refused');
  const operation = error.details.operation;
  assert.deepEqual([error.details.reason, operation.state, operation.step, operation.error.details], ['prompt_aborted', 'failed', 'moved', { reason: 'prompt_aborted' }]);
  assert.notEqual(error.details.by, 'user', 'nobody said stay');
  assert.deepEqual([sourceClose, only.closing, lone.closed], [null, false, true], 'Firefox fired no TabClose for the last tab; its window is closed');
  assert.deepEqual(closeSteps(world.proc).slice(-3), ['closing', 'prompt', 'aborted']);
  let now = await listed(world, id);
  assert.deepEqual([now.windowId, now.index, now.document, now.dialog, adopted.isConnected], [windowIdOf(world, main), 1, before.document, false, true]);
  assert.deepEqual(ok(await run(world, 'operations.inspect', ['operations', 'inspect', operation.id])).operation, operation);
  assert.deepEqual(ok(await run(world, 'operations.list', ['operations', 'list'])).operations.find(item => item.id === operation.id), operation);
  // The same requestId: the same answer, nothing closed again; nothing left listening.
  const removals = ff.removals.length;
  assert.deepEqual(await close(id, '--request-id', 'close-last', '--timeout', '10s'), first);
  assert.deepEqual([ff.removals.length, adopted.isConnected], [removals, true]);
  await until(() => !ff.windows.includes(lone));
  assert.deepEqual(counts(), at);
  // A close asked after the move: Firefox's checks in its new window decide; the person leaves -> closed.
  assert.deepEqual([ok(await close(id)).operation.step, adopted.isConnected], ['closed', false]);
  // T4: tabs navigate of the only tab, the app moving it while the navigation's prompt is open (not in a nested loop).
  [lone, only, id] = lonely();
  const page = await listed(world, id), listening = counts();
  const navigate = target => run(world, 'tabs.navigate', ['tabs', 'navigate', target, 'https://example.test/after-last', '--wait', 'load', '--timeout', '10s']);
  let pending = navigate(id);
  await until(() => only.state.dialog); await settle();
  adopted = main.gBrowser.adoptTab(only, { tabIndex: 1, selectTab: false });
  assert.equal(lone.closed, true);
  const stopped = failed(await pending, 'refused');
  assert.deepEqual([stopped.details.reason, stopped.details.navigation.state, stopped.details.navigation.reason], ['prompt_aborted', 'stopped', 'prompt_aborted']);
  assert.notEqual(stopped.details.by, 'user');
  now = await listed(world, id);
  assert.deepEqual([now.windowId, now.url, now.document, now.dialog, now.navigation.state, adopted.state.loads.length],
    [windowIdOf(world, main), 'http://127.0.0.1:8000/unload', page.document, false, 'stopped', 1]);
  await until(() => !ff.windows.includes(lone));
  assert.deepEqual(counts(), listening, 'the navigation left nothing listening');
  // A person's stay in its new window is theirs.
  pending = navigate(id);
  await until(() => adopted.state.dialog); await settle();
  ff.answerUnload(adopted, false);
  assert.deepEqual((({ by, reason }) => [by, reason])(failed(await pending, 'cancelled').details), ['user', 'beforeunload']);
  adopted.beforeunload = false;
  // A lazy last tab: Firefox copies it into a new lazy tab (its own key) and closes its window; the id is carried, nothing loaded.
  const lazyHome = ff.open({ tabs: 0 });
  const lazy = ff.addTab(lazyHome, 'https://example.test/lazy-last', { lazy: true }), lazyId = tabIdOf(world, lazy);
  const reads = ff.lazyReads;
  const copy = main.gBrowser.adoptTab(lazy, { tabIndex: 0, selectTab: false });
  await settle();
  const carried = await listed(world, lazyId);
  assert.deepEqual([carried?.windowId, carried?.pending, tabIdOf(world, copy), ff.lazyReads, lazyHome.closed], [windowIdOf(world, main), true, lazyId, reads, true]);
  // windows close of a window whose only tab moves out during its check: that window is gone, so it is closed; the tab lives on.
  const [single, alone, aloneId] = lonely();
  ff.windowClosing = () => {
    single.dispatch('DOMWillOpenModalDialog', { type: 'DOMWillOpenModalDialog', target: alone.linkedBrowser, detail: { inPermitUnload: true, tabPrompt: true } });
    ff.notify({}, 'common-dialog-loaded');
    alone.state.dialog = true;
    adopted = main.gBrowser.adoptTab(alone, { tabIndex: 0, selectTab: false });
    return false;
  };
  const gone = ok(await run(world, 'windows.close', ['windows', 'close', windowIdOf(world, single)]));
  ff.windowClosing = () => true;
  assert.deepEqual([gone.operation.step, single.closed, (await listed(world, aloneId))?.windowId], ['closed', true, windowIdOf(world, main)]);
});

test('tabs duplicate: Firefox\'s Duplicate (SessionStore) right after the tab (a pinned tab\'s unpinned copy first after the pinned tabs), in the background, with a new id; the source is unchanged; answered when its restore started or said still waiting; the same requestId makes one copy; a lazy or private tab too; an AI task tab is not duplicated', { timeout: 60000 }, async t => {
  const world = await system(t, { setup: ff => ff.open({ tabs: 1, url: 'https://example.test/m' }) });
  const ff = world.env;
  const [main] = ff.windows;
  const source = ff.addTab(main, 'https://example.test/source'), id = tabIdOf(world, source);
  const selected = main.gBrowser.selectedTab, before = await listed(world, id);
  const copy = ok(await run(world, 'tabs.duplicate', ['tabs', 'duplicate', id, '--request-id', 'dup-1']));
  assert.notEqual(copy.tab.id, id);
  assert.ok(['restoring', 'restored'].includes(copy.restore), copy.restore);
  assert.deepEqual([copy.tab.index, copy.tab.selected, copy.tab.windowId], [before.index + 1, false, before.windowId]);
  assert.deepEqual([copy.source.id, copy.source.url, copy.source.document, copy.source.index, copy.source.selected], [id, before.url, before.document, before.index, before.selected]);
  assert.deepEqual([ff.duplicates.at(-1).now, ff.duplicates.at(-1).options], [true, { inBackground: true, tabIndex: 2 }]);
  assert.deepEqual([main.gBrowser.selectedTab, ff.activations], [selected, []]);
  // SessionStore restores it from the source's history: its page loads.
  const made = main.gBrowser.tabs.find(item => tabIdOf(world, item) === copy.tab.id);
  await until(() => made.state.url === 'https://example.test/source' && !made.state.loading && !made.attributes.has('busy'));
  const row = await listed(world, copy.tab.id);
  assert.deepEqual([row.url, row.navigation], ['https://example.test/source', null]);
  // The same requestId: the first copy's answer, no second copy. A new one: a new copy.
  assert.deepEqual(ok(await run(world, 'tabs.duplicate', ['tabs', 'duplicate', id, '--request-id', 'dup-1'])), copy);
  assert.equal(ff.duplicates.length, 1);
  const second = ok(await run(world, 'tabs.duplicate', ['tabs', 'duplicate', id]));
  assert.deepEqual([ff.duplicates.length, second.tab.id !== copy.tab.id], [2, true]);
  // SessionStore not yet restoring within the wait: said so, never loaded.
  ff.holdRestore = true;
  const waiting = ok(await run(world, 'tabs.duplicate', ['tabs', 'duplicate', id, '--timeout', '15s']));
  assert.deepEqual([waiting.restore, waiting.tab.page, waiting.tab.url], ['waiting', 'blank', 'about:blank']);
  ff.holdRestore = false;
  for (const restore of ff.restores.splice(0)) restore();
  // A lazy tab is duplicated without loading it.
  const lazy = ff.addTab(main, 'https://example.test/lazy', { lazy: true });
  const reads = ff.lazyReads;
  ok(await run(world, 'tabs.duplicate', ['tabs', 'duplicate', tabIdOf(world, lazy)]));
  assert.deepEqual([ff.lazyReads, lazy.linkedPanel], [reads, '']);
  // In a private window, a private copy there.
  const secret = ff.open({ tabs: 1, private: true, url: 'https://example.test/p' });
  const kept = ok(await run(world, 'tabs.duplicate', ['tabs', 'duplicate', tabIdOf(world, secret.gBrowser.tabs[0])]));
  assert.deepEqual([kept.tab.private, kept.tab.windowId], [true, windowIdOf(world, secret)]);
  // The first of two pinned tabs: the copy is never pinned, so Firefox puts it
  // first after the pinned tabs, not right after the tab; both stay pinned.
  const pinned = ff.open({ tabs: 1, url: 'https://example.test/u' });
  const [p1, p2] = ['p1', 'p2'].map(name => ff.addTab(pinned, `https://example.test/${name}`));
  for (const tab of [p1, p2]) ok(await run(world, 'tabs.pin', ['tabs', 'pin', tabIdOf(world, tab), '--pinned', 'true']));
  const unpinned = ok(await run(world, 'tabs.duplicate', ['tabs', 'duplicate', tabIdOf(world, p1)]));
  assert.deepEqual([unpinned.tab.pinned, unpinned.tab.index, unpinned.source.index, unpinned.source.pinned, p1.pinned, p2.pinned], [false, 2, 0, true, true, true]);
  assert.deepEqual(ff.duplicates.at(-1).options, { inBackground: true, tabIndex: 1 }, 'asked right after the tab; Firefox places it');
  // Refused: a task tab, a window SessionStore does not track, a closed tab.
  const task = ff.addTab(main, 'https://example.test/task');
  world.native.pages.tasks.set('scope', { tabs: new Map([['ai', task]]) });
  const count = ff.duplicates.length;
  assert.equal(failed(await run(world, 'tabs.duplicate', ['tabs', 'duplicate', tabIdOf(world, task)]), 'refused').details.reason, 'ai_task');
  assert.equal(ff.duplicates.length, count);
  ff.untracked = true;
  assert.equal(failed(await run(world, 'tabs.duplicate', ['tabs', 'duplicate', id]), 'refused').details.reason, 'failed');
  ff.untracked = false;
  failed(await run(world, 'tabs.duplicate', ['tabs', 'duplicate', 't' + '0'.repeat(16)]), 'stale_reference');
});

// ── Closed tabs: tabs closed, tabs reopen ──────────────────────────────────
// Against the fixture's SessionStore (env.ss): its closed tabs and closed
// groups, saved at the tab's close or only with its last state, merged most
// recent first; undoCloseTab by index into that list, selecting the reopened
// tab and restoring it later (SSTabRestoring, its load, SSTabRestored).
const closedList = (world, win, ...args) => run(world, 'tabs.closed', ['tabs', 'closed', '--window', windowIdOf(world, win), ...args]);
const reopenIn = (world, win, ...args) => run(world, 'tabs.reopen', ['tabs', 'reopen', ...args, '--window', windowIdOf(world, win)]);
// A tab that went from page a to page b (both visited by a person), labelled.
function visited(ff, win, a, b, label) {
  const tab = ff.addTab(win, a, { label });
  tab.state.history.entries[0].interacted = true;
  ff.addEntry(tab, b, b);
  tab.state.url = b;
  return tab;
}

test('tabs closed: the named window\'s entries of SessionStore\'s closed tabs (its closed groups\' tabs merged in), most recent first; an id keeps naming its entry while the list changes and names nothing once it is gone; only ids, position, url, title and time leave the app; reading opens nothing; the window is required, never another one', { timeout: 60000 }, async t => {
  const world = await system(t, { setup: ff => { ff.open({ tabs: 1, url: 'https://example.test/home' }); ff.open({ tabs: 1, url: 'https://example.test/other' }); ff.open({ tabs: 1, private: true, url: 'https://example.test/p' }); } });
  const ff = world.env;
  const [main, other, secret] = ff.windows;
  const ab = visited(ff, main, 'https://example.test/a', 'https://example.test/b', '  B   페이지 ');
  const position = main.gBrowser.tabs.indexOf(ab);
  ff.closeTab(main, ab);
  // An empty tab is not worth keeping (#shouldSaveTabState).
  ff.closeTab(main, ff.addTab(main, 'about:blank'));
  const opened = ff.addTabCalls.length, strips = ff.windows.map(win => win.gBrowser.tabs.length);
  const result = await closedList(world, main);
  const first = ok(result);
  assert.equal(first.total, 1);
  assert.deepEqual(first.closedTabs.map(({ id, ...rest }) => rest), [{ windowId: windowIdOf(world, main), index: position, pinned: false, private: false, group: false,
    page: 'web', url: 'https://example.test/b', urlTruncated: false, title: 'B 페이지', closedAt: new Date(ff.ss.windows.get(main)._closedTabs[0].closedAt).toISOString() }]);
  const [abId] = first.closedTabs.map(row => row.id);
  assert.match(abId, /^c[0-9a-f]{16}$/);
  assert.ok(!JSON.stringify(result).includes('secret'), 'no form data or storage leaves the app');
  assert.deepEqual([ff.addTabCalls.length, ff.windows.map(win => win.gBrowser.tabs.length), ff.ss.undos.length, main.gBrowser.selectedTab === main.gBrowser.tabs[0]],
    [opened, strips, 0, true], 'reading opens nothing and selects nothing');
  // A later close comes first; a closed group's tabs are merged in by the group's time; a forgotten entry goes. The ids stay.
  const later = ff.addTab(main, 'https://example.test/later', { label: 'later' });
  ff.closeTab(main, later);
  const group = { id: 'g1', isConnected: true };
  main.gBrowser.tabGroups.push(group);
  const grouped = ['g-a', 'g-b'].map(name => Object.assign(ff.addTab(main, `https://example.test/${name}`, { label: name }), { group }));
  ff.ss.closeGroup(main, group, grouped);
  const forgotten = ff.addTab(main, 'https://example.test/forgotten');
  ff.closeTab(main, forgotten);
  let rows = ok(await closedList(world, main)).closedTabs;
  assert.deepEqual(rows.map(row => [row.url, row.group]), [['https://example.test/forgotten', false], ['https://example.test/g-a', true], ['https://example.test/g-b', true],
    ['https://example.test/later', false], ['https://example.test/b', false]]);
  assert.equal(rows.at(-1).id, abId);
  const ids = new Map(rows.map(row => [row.url, row.id]));
  ff.ss.forgetClosedTab(main, 0);
  rows = ok(await closedList(world, main)).closedTabs;
  assert.deepEqual(rows.map(row => [row.url, row.id]), [...ids].filter(([url]) => !url.endsWith('/forgotten')));
  // Each window has its own list; a private window's entries are there only.
  ff.closeTab(other, ff.addTab(other, 'https://example.test/elsewhere'));
  ff.closeTab(secret, ff.addTab(secret, 'https://example.test/hidden-page', { label: 'private page' }));
  const elsewhere = ok(await closedList(world, other)).closedTabs, hidden = ok(await closedList(world, secret)).closedTabs;
  assert.deepEqual([elsewhere.map(row => row.url), hidden.map(row => [row.url, row.private])], [['https://example.test/elsewhere'], [['https://example.test/hidden-page', true]]]);
  assert.ok(!ok(await closedList(world, main)).closedTabs.some(row => row.private || row.url.endsWith('/elsewhere')));
  assert.equal(new Set([...rows, ...elsewhere, ...hidden].map(row => row.id)).size, rows.length + 2);
  // Bounded: the rows that fit, the total of the list.
  const crowd = { id: 'crowd', isConnected: true };
  other.gBrowser.tabGroups.push(crowd);
  const many = Array.from({ length: 300 }, (_, n) => Object.assign(ff.addTab(other, `https://example.test/${n}/${'x'.repeat(3000)}`), { group: crowd }));
  ff.ss.closeGroup(other, crowd, many);
  const bounded = ok(await closedList(world, other));
  assert.deepEqual([bounded.total, bounded.truncated, bounded.closedTabs.length < 256, bounded.closedTabs.every(row => row.url.length === 2048 && row.urlTruncated)],
    [301, true, true, true]);
  // The window is named: never another one. Gone, not one, untracked: refused.
  failed(await run(world, 'tabs.closed', ['tabs', 'closed']), 'usage_error');
  failed(await run(world, 'tabs.closed', ['tabs', 'closed', '--window', 'main']), 'usage_error');
  failed(await run(world, 'tabs.closed', ['tabs', 'closed', 'extra', '--window', windowIdOf(world, main)]), 'usage_error');
  assert.equal(failed(await run(world, 'tabs.closed', ['tabs', 'closed', '--window', 'w' + '0'.repeat(16)]), 'stale_reference').details.window, 'w' + '0'.repeat(16));
  const tracked = ff.ss.closing(main);
  assert.equal(failed(await closedList(world, main), 'refused').details.reason, 'untracked');
  tracked();
  assert.equal(ok(await closedList(world, main)).closedTabs.at(-1).id, abId);
});

// A test's own entries (never a person's closed tabs), many more than a list
// answers: max_tabs_undo raised, as a profile may set it.
const crowd = (ff, win, count, url = n => `https://example.test/c/${n}`, title = n => `closed ${n}`) => {
  ff.ss.maxTabsUndo = 5000;
  for (let n = 0; n < count; n++) ff.ss.saveClosed(win, url(n), title(n));
};
const refsHeld = world => world.native.BesideControl.closedRefs;

test('tabs closed past its bounds: every id it answers names its entry right away, though the list is longer than an answer (rows or bytes) and than the refs kept; an entry past the bound keeps its id; the refs kept stay bounded, the least recently listed going first, and a ref that went names nothing', { timeout: 120000 }, async t => {
  const world = await system(t, { setup: ff => { for (let n = 0; n < 3; n++) ff.open({ tabs: 1, url: `https://example.test/w${n}` }); } });
  const ff = world.env, { CLOSED_REFS } = world.native;
  const [big, long] = ff.windows;
  // More entries than refs are kept: the answer's rows are the most recent, and each id is usable at once.
  crowd(ff, big, CLOSED_REFS + 104);
  const first = ok(await closedList(world, big));
  assert.deepEqual([first.total, first.truncated, first.closedTabs.length, first.closedTabs[0].url, first.closedTabs.at(-1).url],
    [CLOSED_REFS + 104, true, 256, `https://example.test/c/${CLOSED_REFS + 103}`, `https://example.test/c/${CLOSED_REFS + 103 - 255}`]);
  assert.equal(new Set(first.closedTabs.map(row => row.id)).size, 256);
  assert.ok(first.closedTabs.every(row => refsHeld(world).has(row.id)), 'every id answered is kept');
  assert.ok(refsHeld(world).size <= CLOSED_REFS);
  for (const row of [first.closedTabs[0], first.closedTabs.at(-1)]) {
    const reopened = ok(await reopenIn(world, big, row.id));
    assert.deepEqual([reopened.closedTab.id, reopened.closedTab.url, reopened.tab.url], [row.id, row.url, row.url]);
  }
  // Rows that end at the byte bound: the same.
  crowd(ff, long, CLOSED_REFS + 104, n => `https://example.test/l/${n}/${'x'.repeat(3000)}`, n => `${n} ${'t'.repeat(300)}`);
  const bytes = ok(await closedList(world, long));
  assert.deepEqual([bytes.total, bytes.truncated, bytes.closedTabs.length < 256, bytes.closedTabs.length > 0], [CLOSED_REFS + 104, true, true, true]);
  assert.ok(bytes.closedTabs.every(row => refsHeld(world).has(row.id)));
  const end = bytes.closedTabs.at(-1);
  assert.equal(ok(await reopenIn(world, long, end.id)).closedTab.id, end.id);
  // An entry pushed past the bound by later closes is still in the list: its id
  // stays, and names it again once it is answered again.
  const kept = first.closedTabs[200];
  crowd(ff, big, 100, n => `https://example.test/later/${n}`);
  const pushed = ok(await closedList(world, big));
  assert.ok(!pushed.closedTabs.some(row => row.id === kept.id) && pushed.truncated);
  assert.ok(refsHeld(world).has(kept.id));
  for (let n = 0; n < 100; n++) ff.ss.forgetClosedTab(big, 0);
  const back = ok(await closedList(world, big)).closedTabs.find(row => row.url === kept.url);
  assert.equal(back?.id, kept.id);
});

test('tabs closed with the refs kept full (other windows listed since): an entry listed before keeps its id next to new ones in the same answer; the least recently listed refs go, never the ones just answered; a ref that went is stale and opens nothing', { timeout: 120000 }, async t => {
  const world = await system(t, { setup: ff => { for (let n = 0; n < 18; n++) ff.open({ tabs: 1, url: `https://example.test/w${n}` }); } });
  const ff = world.env, { CLOSED_REFS } = world.native;
  const [mine, ...others] = ff.windows;
  crowd(ff, mine, 20);
  const before = ok(await closedList(world, mine)).closedTabs.map(row => row.id);
  // Other windows fill the refs kept: 15 lists of 256 and one of 236.
  const fills = [];
  for (const [n, win] of others.slice(0, 16).entries()) {
    crowd(ff, win, n < 15 ? 256 : CLOSED_REFS - 20 - 15 * 256, m => `https://example.test/f${n}/${m}`);
    fills.push(ok(await closedList(world, win)).closedTabs);
  }
  assert.equal(refsHeld(world).size, CLOSED_REFS);
  // Newer closes: answered first, the earlier entries after them, with the same ids.
  crowd(ff, mine, 10, n => `https://example.test/new/${n}`);
  const now = ok(await closedList(world, mine)).closedTabs;
  assert.equal(now.length, 30);
  assert.deepEqual(now.slice(10).map(row => row.id), before);
  assert.ok(now.every(row => refsHeld(world).has(row.id)));
  assert.equal(refsHeld(world).size, CLOSED_REFS);
  // The least recently listed went: that id names nothing, nothing opens.
  const undos = ff.ss.undos.length;
  assert.equal(failed(await reopenIn(world, others[0], fills[0][0].id), 'stale_reference').details.closedTab, fills[0][0].id);
  assert.equal(ff.ss.undos.length, undos);
  // A later list of another window takes the next least recently listed, never the ones just answered.
  crowd(ff, others[16], 256, m => `https://example.test/f16/${m}`);
  ok(await closedList(world, others[16]));
  assert.equal(refsHeld(world).size, CLOSED_REFS);
  assert.ok(now.every(row => refsHeld(world).has(row.id)));
  assert.equal(ok(await reopenIn(world, mine, before[0])).closedTab.id, before[0]);
});

test('tabs reopen: Firefox\'s undoCloseTab of the named entry (or the most recent) into its own window at its place, with a new tab id selected there; the window is not focused; its history, pinned state and open group come back; the same requestId reopens once; a spent, made-up or other window\'s id and an empty list are refused and nothing else is opened', { timeout: 60000 }, async t => {
  const world = await system(t, { setup: ff => { ff.open({ tabs: 1, url: 'https://example.test/home' }); ff.open({ tabs: 1, url: 'https://example.test/other' }); } });
  const ff = world.env;
  const [main, other] = ff.windows;
  const extra = ff.addTab(main, 'https://example.test/x');
  const ab = visited(ff, main, 'https://example.test/a', 'https://example.test/b', 'B');
  ff.addTab(main, 'https://example.test/after');
  const oldId = tabIdOf(world, ab), position = main.gBrowser.tabs.indexOf(ab);
  ff.closeTab(main, ab);
  const [entry] = ok(await closedList(world, main)).closedTabs;
  const selected = main.gBrowser.selectedTab, active = ff.Services.focus.activeWindow;
  const reopened = ok(await reopenIn(world, main, entry.id, '--request-id', 'reopen-1'));
  assert.notEqual(reopened.tab.id, oldId);
  assert.deepEqual([reopened.closedTab, reopened.tab.windowId, reopened.tab.index, reopened.tab.selected, reopened.tab.owner],
    [entry, windowIdOf(world, main), position, true, 'user']);
  assert.ok(['restoring', 'restored'].includes(reopened.restore), reopened.restore);
  assert.deepEqual(ff.ss.undos.map(item => [item.source, item.index, item.target]), [[main, 0, main]]);
  assert.notEqual(main.gBrowser.selectedTab, selected);
  assert.deepEqual([ff.Services.focus.activeWindow, ff.activations], [active, []], 'neither the window nor the app is brought forward');
  // SessionStore restores it from the entry's history: page b, with a as Back.
  const made = main.gBrowser.tabs.find(item => tabIdOf(world, item) === reopened.tab.id);
  await until(() => made.state.url === 'https://example.test/b' && !made.state.loading && made.state.history?.entries.length === 2);
  assert.deepEqual(made.listeners.filter(item => item.type.startsWith('SSTab')), [], 'the restore watch is removed');
  const row = await listed(world, reopened.tab.id);
  assert.deepEqual([row.url, row.history, row.title, row.navigation], ['https://example.test/b', { canGoBack: true, canGoForward: false }, 'B', null]);
  assert.equal(ok(await closedList(world, main)).total, 0);
  // The same requestId: the first answer, nothing reopened again. The spent id names nothing.
  assert.deepEqual(ok(await reopenIn(world, main, entry.id, '--request-id', 'reopen-1')), reopened);
  const tabs = main.gBrowser.tabs.length;
  assert.equal(failed(await reopenIn(world, main, entry.id), 'stale_reference').details.closedTab, entry.id);
  assert.equal(failed(await reopenIn(world, main, 'c' + '0'.repeat(16)), 'stale_reference').details.closedTab, 'c' + '0'.repeat(16));
  assert.deepEqual([ff.ss.undos.length, main.gBrowser.tabs.length], [1, tabs]);
  // Without an id: the most recently closed; then the next; then none is left.
  ff.closeTab(main, extra);
  ff.closeTab(main, made);
  const newest = ok(await reopenIn(world, main));
  assert.deepEqual([newest.closedTab.url, newest.tab.url === 'https://example.test/b' || newest.tab.page === 'blank'], ['https://example.test/b', true]);
  assert.equal(ok(await reopenIn(world, main)).closedTab.url, 'https://example.test/x');
  const count = ff.ss.undos.length;
  assert.equal(failed(await reopenIn(world, main), 'refused').details.reason, 'no_closed_tabs');
  assert.deepEqual([ff.ss.undos.length, main.gBrowser.tabs.length], [count, tabs]);
  // Another window's entry is not this window's: refused, it stays in its own list.
  ff.closeTab(other, ff.addTab(other, 'https://example.test/theirs'));
  const [theirs] = ok(await closedList(world, other)).closedTabs;
  assert.equal(failed(await reopenIn(world, main, theirs.id), 'stale_reference').details.window, windowIdOf(world, main));
  assert.deepEqual([ff.ss.undos.length, ok(await closedList(world, other)).closedTabs.map(item => item.id)], [count, [theirs.id]]);
  // A pinned tab comes back pinned, first; a tab of an open group comes back into it.
  const pinned = ff.addTab(main, 'https://example.test/pinned');
  ok(await run(world, 'tabs.pin', ['tabs', 'pin', tabIdOf(world, pinned), '--pinned', 'true']));
  ff.closeTab(main, pinned);
  const back = ok(await reopenIn(world, main));
  assert.deepEqual([back.closedTab.pinned, back.tab.pinned, back.tab.index], [true, true, 0]);
  const group = { id: 'g-open', isConnected: true };
  main.gBrowser.tabGroups.push(group);
  const member = Object.assign(ff.addTab(main, 'https://example.test/member'), { group });
  ff.closeTab(main, member);
  const rejoined = ok(await reopenIn(world, main));
  assert.equal(main.gBrowser.tabs.find(item => tabIdOf(world, item) === rejoined.tab.id).group, group);
  // The window is named, the id is a closed tab's: checked before anything is sent.
  for (const args of [['tabs', 'reopen'], ['tabs', 'reopen', entry.id], ['tabs', 'reopen', oldId, '--window', windowIdOf(world, main)],
    ['tabs', 'reopen', entry.id, entry.id, '--window', windowIdOf(world, main)]]) failed(await run(world, 'tabs.reopen', args), 'usage_error');
  assert.equal(failed(await run(world, 'tabs.reopen', ['tabs', 'reopen', '--window', 'w' + '0'.repeat(16)]), 'stale_reference').details.window, 'w' + '0'.repeat(16));
});

test('tabs reopen keeps Firefox\'s boundaries and its own answers: private entries in their window only; never into a running AI task\'s group, and a reopened task tab is the user\'s; untracked and closing windows refused; an entry its last state dropped is stale, never replaced; a failure before Firefox acted leaves the entry, after it is outcome_unknown and nothing is tried again; concurrent reopens take one entry each', { timeout: 60000 }, async t => {
  const world = await system(t, { setup: ff => { ff.open({ tabs: 1, url: 'https://example.test/home' }); ff.open({ tabs: 1, private: true, url: 'https://example.test/p' }); } });
  const ff = world.env;
  const [main, secret] = ff.windows;
  // Private: reopened there, private.
  ff.closeTab(secret, ff.addTab(secret, 'https://example.test/private'));
  const [hidden] = ok(await closedList(world, secret)).closedTabs;
  assert.equal(failed(await reopenIn(world, main, hidden.id), 'stale_reference').details.closedTab, hidden.id);
  const kept = ok(await reopenIn(world, secret, hidden.id));
  assert.deepEqual([kept.tab.private, kept.tab.windowId, ff.ss.undos.at(-1).target], [true, windowIdOf(world, secret), secret]);
  // A running AI task's group: refused; the task gone, reopened as the user's tab.
  const aiGroup = { id: 'ai-1', isConnected: true };
  main.gBrowser.tabGroups.push(aiGroup);
  const task = Object.assign(ff.addTab(main, 'https://example.test/task'), { group: aiGroup });
  const keep = Object.assign(ff.addTab(main, 'https://example.test/task-2'), { group: aiGroup });
  world.native.pages.tasks.set('scope', { win: main, tabs: new Map([['a', task], ['b', keep]]), group: aiGroup });
  ff.closeTab(main, task);
  let count = ff.ss.undos.length;
  assert.equal(failed(await reopenIn(world, main), 'refused').details.reason, 'ai_task');
  assert.equal(ff.ss.undos.length, count);
  world.native.pages.tasks.delete('scope');
  const untasked = ok(await reopenIn(world, main));
  assert.deepEqual([untasked.closedTab.url, untasked.tab.owner], ['https://example.test/task', 'user']);
  // Untracked or being closed: refused, nothing sent to SessionStore.
  ff.closeTab(main, ff.addTab(main, 'https://example.test/kept'));
  const tracked = ff.ss.closing(main);
  count = ff.ss.undos.length;
  assert.equal(failed(await reopenIn(world, main), 'refused').details.reason, 'untracked');
  tracked();
  world.native.BesideControl.closes.push({ id: 'op_' + 'a'.repeat(24) + '_1', kind: 'window.close', window: windowIdOf(world, main) });
  assert.equal(failed(await reopenIn(world, main), 'refused').details.reason, 'closing');
  world.native.BesideControl.closes.pop();
  assert.equal(ff.ss.undos.length, count);
  // An entry its last state dropped: its id names nothing, no other entry opens.
  const [keptEntry] = ok(await closedList(world, main)).closedTabs;
  const emptied = ff.addTab(main, 'https://example.test/emptied');
  ff.ss.pending.length = 0;
  ff.closeTab(main, emptied);
  const [gone] = ok(await closedList(world, main)).closedTabs;
  ff.ss.flush(state => { state.entries = [{ url: 'about:blank' }]; state.index = 1; });
  assert.equal(failed(await reopenIn(world, main, gone.id), 'stale_reference').details.closedTab, gone.id);
  assert.deepEqual([ff.ss.undos.length, ok(await closedList(world, main)).closedTabs.map(row => row.id)], [count, [keptEntry.id]]);
  // Saved only with its last state: listed once that arrived.
  ff.ss.deferSave = true;
  ff.closeTab(main, ff.addTab(main, 'https://example.test/late'));
  assert.equal(ok(await closedList(world, main)).total, 1);
  ff.ss.flush();
  ff.ss.deferSave = false;
  assert.equal(ok(await closedList(world, main)).closedTabs[0].url, 'https://example.test/late');
  // Firefox refused before acting: the entry and its id stay. After acting: outcome_unknown, once.
  ff.ss.fail = 'before';
  assert.equal(failed(await reopenIn(world, main, keptEntry.id), 'refused').details.reason, 'failed');
  ff.ss.fail = 'after';
  const [late] = ok(await closedList(world, main)).closedTabs;
  count = ff.ss.undos.length;
  failed(await reopenIn(world, main, late.id, '--request-id', 'reopen-lost'), 'outcome_unknown');
  failed(await reopenIn(world, main, late.id, '--request-id', 'reopen-lost'), 'outcome_unknown');
  ff.ss.fail = null;
  assert.equal(ff.ss.undos.length, count + 1, 'asked once, never again');
  failed(await reopenIn(world, main, late.id), 'stale_reference');
  assert.equal(ok(await reopenIn(world, main, keptEntry.id)).closedTab.id, keptEntry.id);
  // Two requests at once take the two most recent entries, one each; one requestId twice is one reopen.
  for (const name of ['p', 'q', 'r']) ff.closeTab(main, ff.addTab(main, `https://example.test/${name}`));
  count = ff.ss.undos.length;
  const both = await Promise.all([reopenIn(world, main, '--request-id', 'race-1'), reopenIn(world, main, '--request-id', 'race-2')]);
  assert.deepEqual(both.map(ok).map(item => item.closedTab.url).sort(), ['https://example.test/q', 'https://example.test/r']);
  const twice = await Promise.all([reopenIn(world, main, '--request-id', 'race-3'), reopenIn(world, main, '--request-id', 'race-3')]);
  assert.deepEqual([ok(twice[0]), ff.ss.undos.length], [ok(twice[1]), count + 3]);
  assert.equal(twice.map(ok)[0].closedTab.url, 'https://example.test/p');
  // SessionStore not restoring yet within the wait: said so; reopened then closed before the answer: said so.
  ff.closeTab(main, ff.addTab(main, 'https://example.test/s'));
  ff.ss.holdRestore = true;
  const waiting = ok(await reopenIn(world, main, '--timeout', '15s'));
  assert.deepEqual([waiting.restore, waiting.tab.selected], ['waiting', true]);
  for (const restore of ff.ss.restores.splice(0)) restore();
  ff.closeTab(main, ff.addTab(main, 'https://example.test/u'));
  count = ff.ss.undos.length;
  const pending = reopenIn(world, main, '--timeout', '15s');
  await until(() => ff.ss.undos.length > count);
  ff.closeTab(main, main.gBrowser.selectedTab);
  assert.equal(failed(await pending, 'refused').details.reason, 'closed_again');
  ff.ss.holdRestore = false;
  ff.ss.restores.length = 0;
});

test('tabs pin and mute set the value given, never a toggle: the same value again asks Firefox nothing; a pinned tab goes to the end of the pinned tabs, an unpinned one to the first unpinned place; mute is that tab alone, also a lazy tab that stays unloaded', { timeout: 60000 }, async t => {
  const world = await system(t, { setup: ff => ff.open({ tabs: 1, url: 'https://example.test/a' }) });
  const ff = world.env;
  const [win] = ff.windows;
  const a = win.gBrowser.tabs[0];
  const [b, c, d] = ['b', 'c', 'd'].map(name => ff.addTab(win, `https://example.test/${name}`));
  const ids = tabs => tabs.map(tab => tabIdOf(world, tab));
  const pin = (tab, ...args) => run(world, 'tabs.pin', ['tabs', 'pin', tabIdOf(world, tab), ...args]);
  const mute = (tab, ...args) => run(world, 'tabs.mute', ['tabs', 'mute', tabIdOf(world, tab), ...args]);
  let result = ok(await pin(c, '--pinned', 'true'));
  assert.deepEqual([result.changed, result.tab.pinned, result.tab.index, stripOf(world, win)], [true, true, 0, ids([c, a, b, d])]);
  const pins = ff.pins.length;
  result = ok(await pin(c, '--pinned', 'true'));
  assert.deepEqual([result.changed, result.tab.pinned, ff.pins.length], [false, true, pins]);
  ok(await pin(d, '--pinned', 'true'));
  assert.deepEqual(stripOf(world, win), ids([c, d, a, b]));
  result = ok(await pin(c, '--pinned', 'false'));
  assert.deepEqual([result.changed, result.tab.pinned, result.tab.index, stripOf(world, win)], [true, false, 1, ids([d, c, a, b])]);
  for (const args of [[], ['--pinned'], ['--pinned', 'yes'], ['--pinned', '1'], ['--muted', 'true']]) failed(await pin(a, ...args), 'usage_error');
  failed(await run(world, 'tabs.pin', ['tabs', 'pin', 't' + '0'.repeat(16), '--pinned', 'true']), 'stale_reference');
  a.hidden = true;
  assert.equal(failed(await pin(a, '--pinned', 'true'), 'refused').details.reason, 'hidden');
  a.hidden = false;
  // A task tab: its pinned state is not changed (it would leave its task's group); asking for what it has is fine.
  const task = ff.addTab(win, 'https://example.test/task');
  world.native.pages.tasks.set('scope', { tabs: new Map([['ai', task]]) });
  assert.equal(failed(await pin(task, '--pinned', 'true'), 'refused').details.reason, 'ai_task');
  assert.equal(ok(await pin(task, '--pinned', 'false')).changed, false);
  // Mute: the tab named, not the selected or multiselected ones with it.
  win.gBrowser.selectedTab = a;
  a.attributes.add('multiselected'); b.attributes.add('multiselected');
  result = ok(await mute(b, '--muted', 'true'));
  assert.deepEqual([result.changed, result.tab.muted, b.state.mediaMuted, b.attributes.has('muted'), a.attributes.has('muted'), ff.toggles], [true, true, true, true, false, [b]]);
  assert.equal(ok(await mute(b, '--muted', 'true')).changed, false);
  assert.equal(ff.toggles.length, 1, 'the same value is not a toggle');
  result = ok(await mute(b, '--muted', 'false'));
  assert.deepEqual([result.changed, result.tab.muted, b.state.mediaMuted], [true, false, false]);
  for (const args of [[], ['--muted', 'on'], ['--pinned', 'true']]) failed(await mute(b, ...args), 'usage_error');
  // A lazy tab: only its indicator, nothing is loaded; tabs list reads it the same way.
  const lazy = ff.addTab(win, 'https://example.test/lazy', { lazy: true });
  const reads = ff.lazyReads;
  result = ok(await mute(lazy, '--muted', 'true'));
  assert.deepEqual([result.tab.muted, result.tab.pending, lazy.linkedPanel, ff.lazyReads], [true, true, '', reads]);
  assert.deepEqual([(await listed(world, tabIdOf(world, lazy))).muted, (await listed(world, tabIdOf(world, a))).muted, ff.lazyReads], [true, false, reads]);
  // The same requestId with another value conflicts; an indicator whose media controller did not follow is not reported muted.
  ok(await mute(c, '--muted', 'true', '--request-id', 'mute-1'));
  failed(await mute(c, '--muted', 'false', '--request-id', 'mute-1'), 'request_id_conflict');
  const stuck = ff.addTab(win, 'https://example.test/stuck');
  stuck.toggleMuteAudio = () => stuck.attributes.add('muted');
  assert.equal(failed(await mute(stuck, '--muted', 'true'), 'refused').details.reason, 'not_changed');
  assert.deepEqual([ff.Services.focus.activeWindow, ff.activations], [null, []]);
});

test('tabs move carries the navigation itself: without window events watched, the moved tab\'s dialogs are heard in its new window and its load is still followed', { timeout: 20000 }, async () => {
  const env = firefox();
  const main = env.open({ tabs: 1, url: 'https://example.test/m' }), other = env.open({ tabs: 1 });
  const { BesideControl } = parent(env);
  const tab = env.addTab(main, 'https://example.test/b'), id = BesideControl.tabId(tab);
  env.manual = true;
  BesideControl.navigateTab({ tab: id, url: 'https://example.test/next' });
  assert.equal(BesideControl.watching, null);
  const moved = BesideControl.moveTab({ tab: id, window: BesideControl.windowId(other), index: 1 });
  assert.deepEqual([moved.tab.id, moved.tab.windowId], [id, BesideControl.windowId(other)]);
  assert.equal(other.listeners.filter(item => item.type === 'DOMModalDialogClosed').length, 1);
  const adopted = other.gBrowser.tabs[1];
  adopted.web.start('https://example.test/next'); adopted.web.commit('https://example.test/next'); adopted.web.stop('https://example.test/next');
  assert.equal(BesideControl.listTabs({ tab: id }).tabs[0].navigation.state, 'loaded');
  assert.deepEqual([dialogListeners(main), dialogListeners(other)], [0, 0]);
});

// ── tabs back, forward, reload ───────────────────────────────────────────
test('tabs back, forward and reload: the toolbar\'s Back/Forward (one step, Firefox\'s user-interaction rule) and the tab menu\'s Reload Tab on the one named tab, each its own navigation followed to its document; the ends of the history are refused and nothing happens; a page from the back-forward cache, a same-document entry, a duplicate URL and another load of the same URL count only as Firefox reports them', { timeout: 90000 }, async t => {
  const world = await system(t, { setup: ff => ff.open({ tabs: 2, url: 'https://a.test/' }) });
  const ff = world.env;
  const [win] = ff.windows;
  const [tab, other] = win.gBrowser.tabs, id = tabIdOf(world, tab);
  const h = tab.state.history;
  const row = async () => ok(await run(world, 'tabs.list', ['tabs', 'list'])).tabs.find(item => item.id === id);
  const go = (direction, ...extra) => run(world, `tabs.${direction}`, ['tabs', direction, id, '--wait', 'load', ...extra]);
  // Shown since the tab opened, nobody interacted with it: nothing to go back to, nothing is asked of Firefox.
  assert.deepEqual((await row()).history, { canGoBack: false, canGoForward: false });
  assert.equal(failed(await go('back'), 'refused').details.reason, 'at_start');
  // The page itself went on to another page: two entries, but nobody interacted with the first, and
  // Firefox's Back skips it (canGoBack false: the button is disabled). Refused, nothing asked of Firefox.
  ff.navigate(tab, 'https://p.test/');
  await until(() => h.entries.length === 2 && !tab.state.loading);
  assert.deepEqual([(await row()).history, h.index], [{ canGoBack: false, canGoForward: false }, 1]);
  assert.equal(failed(await go('back'), 'refused').details.reason, 'at_start');
  assert.deepEqual(ff.goes, []);
  // A page opened as typed (the system principal) counts as the person's interaction with the page it leaves.
  const first = ok(await run(world, 'tabs.navigate', ['tabs', 'navigate', id, 'https://b.test/', '--wait', 'load']));
  const docB = first.navigation.document;
  assert.deepEqual(first.tab.history, { canGoBack: true, canGoForward: false });
  assert.equal(failed(await go('forward'), 'refused').details.reason, 'at_end');
  assert.deepEqual(ff.goes, []);

  // Back on this tab's own browser while another tab is selected, never the selected one; the selection stays.
  win.gBrowser.selectedTab = other;
  const back = ok(await go('back'));
  assert.deepEqual([back.navigation.cause, back.navigation.state, back.navigation.kind, back.reached, back.tab.url, back.previousDocument],
    ['back', 'loaded', 'load', 'loaded', 'https://p.test/', docB]);
  assert.notEqual(back.navigation.document, docB);
  assert.equal(back.navigation.document, back.tab.document);
  assert.deepEqual(back.tab.history, { canGoBack: false, canGoForward: true });
  assert.deepEqual(ff.goes.map(([direction, item]) => [direction, item === tab]), [['back', true]]);
  assert.equal(win.gBrowser.selectedTab, other);
  const forward = ok(await go('forward'));
  assert.deepEqual([forward.navigation.cause, forward.tab.url, forward.reached, h.index], ['forward', 'https://b.test/', 'loaded', 2]);

  // Reload: Reload Tab for that tab (gBrowser.reloadTab), a new document Firefox marks as a reload.
  const reload = ok(await go('reload'));
  assert.deepEqual([reload.navigation.cause, reload.navigation.kind, reload.reached, reload.tab.url], ['reload', 'load', 'loaded', 'https://b.test/']);
  assert.notEqual(reload.navigation.document, reload.previousDocument);
  assert.deepEqual([ff.reloadTabs.length, ff.reloads.length, ff.reloads[0].flags, h.entries.length], [1, 1, 0, 3]);
  // --bypass-cache: Shift+Reload's flags (bypass cache and proxy) for that tab alone, after the same permission reset.
  const resets = ff.permissionResets.length;
  const hard = ok(await go('reload', '--bypass-cache'));
  assert.deepEqual([hard.reached, ff.reloadTabs.length, ff.reloads.at(-1).flags, ff.permissionResets.length], ['loaded', 1, 0x100 | 0x200, resets + 1]);
  assert.ok(ff.reloads.every(item => item.tab === tab));

  // A page Firefox kept in its back-forward cache comes back as the document it was: its made-up start, then its location change.
  h.entries[1].bfcache = true;
  const cached = 'd' + h.entries[1].global.innerWindowId;
  const restored = ok(await go('back'));
  assert.deepEqual([restored.navigation.document, restored.tab.document, restored.reached], [cached, cached, 'loaded']);
  assert.notEqual(restored.previousDocument, cached);

  // An entry of the shown page (a fragment): back and forward stay in that document (same_document).
  ok(await run(world, 'tabs.navigate', ['tabs', 'navigate', id, 'https://p.test/#part', '--wait', 'load']));
  const inPage = ok(await go('back'));
  assert.deepEqual([inPage.navigation.kind, inPage.reached, inPage.tab.url, inPage.navigation.document], ['same_document', 'loaded', 'https://p.test/', inPage.previousDocument]);
  assert.equal(ok(await go('forward')).tab.url, 'https://p.test/#part');

  // The same URL in two entries: only the entry asked for counts. At C, back's entry (made to have
  // P's URL here) is not the later P2: the session history landing on P2 (forward in the app) is
  // another navigation, although its URL is the one asked for.
  ok(await run(world, 'tabs.navigate', ['tabs', 'navigate', id, 'https://c.test/', '--wait', 'load']));
  ok(await run(world, 'tabs.navigate', ['tabs', 'navigate', id, 'https://p.test/', '--wait', 'load']));
  ok(await go('back'));
  assert.deepEqual([h.index, h.entries.map(entry => entry.url)], [3, ['https://a.test/', 'https://p.test/', 'https://p.test/#part', 'https://c.test/', 'https://p.test/']]);
  h.entries[2].url = h.entries[2].origin = 'https://p.test/';
  ff.manual = true;
  let pending = go('back');
  await until(() => h.requested === 2); await settle();
  tab.web.start('https://p.test/');
  h.index = 4; h.requested = -1;
  tab.web.commit('https://p.test/');
  let error = failed(await pending, 'superseded');
  assert.deepEqual([error.details.reason, error.details.navigation.state], ['other_navigation', 'superseded']);
  // Another load of the very URL a reload asked for, not marked as a reload, is another navigation.
  pending = go('reload');
  await until(() => ff.reloads.length === 3); await settle();
  tab.web.start('https://p.test/');
  tab.web.commit('https://p.test/');
  error = failed(await pending, 'superseded');
  assert.deepEqual([error.details.reason, error.details.navigation.cause], ['other_navigation', 'reload']);
  ff.manual = false;
  assert.deepEqual(world.native.pages.handled, [], 'no control request reached the AI\'s page access');
});

test('tabs back/forward/reload and the person: beforeunload "stay" is theirs (cancelled), "leave" goes on; a reload of a page sent with POST waits for their "resend" (interaction_required while it is open, cancelled on Cancel), nothing answers it; a request Firefox drops is refused (no_effect), never left requested; the same requestId acts once; a newer request, a closed tab and a lazy tab are reported as they are', { timeout: 90000 }, async t => {
  const world = await system(t, { setup: ff => ff.open({ tabs: 1, url: 'https://a.test/' }) });
  const ff = world.env;
  const [win] = ff.windows;
  const tab = win.gBrowser.tabs[0], id = tabIdOf(world, tab);
  const h = tab.state.history;
  const go = (direction, ...extra) => run(world, `tabs.${direction}`, ['tabs', direction, id, '--wait', 'load', ...extra]);
  ok(await run(world, 'tabs.navigate', ['tabs', 'navigate', id, 'https://b.test/', '--wait', 'load']));

  // beforeunload on the page left: the person stays (cancelled by user; the history stays where it was), or leaves.
  tab.beforeunload = true;
  let pending = go('back');
  await until(() => tab.state.dialog); await settle();
  ff.answerUnload(tab, false);
  let error = failed(await pending, 'cancelled');
  assert.deepEqual([error.details.by, error.details.reason, error.details.navigation.cause, h.index, h.requested], ['user', 'beforeunload', 'back', 1, -1]);
  pending = go('back');
  await until(() => tab.state.dialog); await settle();
  ff.answerUnload(tab, true);
  assert.equal(ok(await pending).tab.url, 'https://a.test/');
  tab.beforeunload = false;
  ok(await go('forward'));

  // A page sent with POST: Firefox asks whether to send it again. Open while waiting: interaction_required;
  // Cancel: cancelled by user (repost), and nothing was sent again; Resend: the reload goes on.
  h.entries[h.index].post = true;
  const reloads = ff.reloads.length;
  error = failed(await run(world, 'tabs.reload', ['tabs', 'reload', id, '--request-id', 'repost-1', '--timeout', '600ms']), 'interaction_required');
  assert.equal(error.details.navigation.cause, 'reload');
  assert.equal(tab.state.dialog, true);
  tab.repost(false);
  error = failed(await run(world, 'tabs.reload', ['tabs', 'reload', id, '--request-id', 'repost-1', '--wait', 'load']), 'cancelled');
  assert.deepEqual([error.details.by, error.details.reason, ff.reloads.length], ['user', 'repost', reloads + 1]);
  pending = go('reload');
  await until(() => tab.state.dialog); await settle();
  tab.repost(true);
  assert.equal(ok(await pending).reached, 'loaded');
  h.entries[h.index].post = false;

  // Firefox drops the traversal (HistoryGo, same epoch): no load, document, dialog or traversal: refused, not requested forever.
  ff.dropHistory = true;
  error = failed(await go('back', '--timeout', '15s'), 'refused');
  assert.deepEqual([error.details.reason, error.details.navigation.state, h.index], ['no_effect', 'stopped', 1]);
  ff.dropHistory = false;

  // The same requestId goes back once; a timeout ends only the wait.
  ff.manual = true;
  const goes = ff.goes.length;
  const late = failed(await run(world, 'tabs.back', ['tabs', 'back', id, '--request-id', 'back-1', '--timeout', '300ms']), 'wait_timeout');
  assert.equal(late.details.navigation.cause, 'back');
  const entry = h.entries[0];
  tab.web.start(entry.origin); h.index = 0; h.requested = -1; tab.web.commit(entry.url); tab.web.stop(entry.origin);
  const replayed = ok(await run(world, 'tabs.back', ['tabs', 'back', id, '--request-id', 'back-1', '--wait', 'load']));
  assert.deepEqual([replayed.navigation.id, replayed.reached, ff.goes.length], [late.details.navigation.id, 'loaded', goes + 1]);
  // A newer request in the tab supersedes a forward still requested.
  pending = go('forward');
  await until(() => h.requested === 1); await settle();
  const newer = run(world, 'tabs.navigate', ['tabs', 'navigate', id, 'https://n.test/', '--wait', 'none']);
  assert.equal(failed(await pending, 'superseded').details.reason, 'newer_request');
  ok(await newer);
  ff.manual = false;

  // A tab not loaded: back and forward are refused without loading it (its row says nothing of its history);
  // reload loads it, as Firefox's lazy browser does, and is followed to its document.
  const lazy = ff.addTab(win, 'https://lazy.test/', { lazy: true }), lazyId = tabIdOf(world, lazy);
  const listed = ok(await run(world, 'tabs.list', ['tabs', 'list'])).tabs.find(item => item.id === lazyId);
  assert.deepEqual([listed.history, listed.pending, ff.lazyReads], [null, true, 0]);
  for (const direction of ['back', 'forward']) assert.equal(failed(await run(world, `tabs.${direction}`, ['tabs', direction, lazyId]), 'refused').details.reason, 'not_loaded');
  assert.equal(ff.lazyReads, 0);
  const loaded = ok(await run(world, 'tabs.reload', ['tabs', 'reload', lazyId, '--wait', 'load']));
  assert.deepEqual([loaded.reached, loaded.previousDocument, loaded.tab.url, Boolean(lazy.linkedPanel), ff.lazyReads], ['loaded', null, 'https://lazy.test/', true, 0]);

  // The tab closed while waiting: a stale reference. (The newer load above, never reported, replaced the traversal.)
  ff.manual = true;
  h.requested = -1;
  pending = go('forward');
  await until(() => h.requested >= 0); await settle();
  ff.closeTab(win, tab);
  assert.equal(failed(await pending, 'stale_reference').details.tab, id);
  // An id that names nothing.
  assert.equal(failed(await run(world, 'tabs.reload', ['tabs', 'reload', id]), 'stale_reference').details.tab, id);
  assert.deepEqual(world.native.pages.handled, [], 'no control request reached the AI\'s page access');
});

// H1 (Firefox 157 in the app, lazyTrace): a lazy tab's reload inserts its
// browser (the initial about:blank document, still pending), then SessionStore
// sets that document's URI (a location change with LOCATION_CHANGE_SESSION_STORE,
// no request), fires SSTabRestoring (the reload runs), and only then the load
// starts (no longer pending), shows its own new document (a location change
// without the reload flag) and stops after SSTabRestored. Neither the URI
// SessionStore set nor the initial document is the reload's document, nor
// another navigation; a load of another page meanwhile is.
test('tabs reload of a lazy tab: SessionStore\'s restore (its URI update of the initial document, SSTabRestoring) is neither the reload\'s document nor another navigation; --wait commit is the load\'s own new document, --wait load its end, also with --bypass-cache; another load meanwhile supersedes it', { timeout: 90000 }, async t => {
  const world = await system(t, { setup: ff => ff.open({ tabs: 1, url: 'https://a.test/' }) });
  const ff = world.env;
  const [win] = ff.windows;
  const row = async id => (await listed(world, id));
  const answered = promise => { const seen = { done: false }; promise.then(() => { seen.done = true; }); return seen; };

  // Each step as Firefox reported it, in its order (env.manual: nothing runs by itself).
  const steps = async (wait, extra = []) => {
    ff.manual = true;
    const url = `https://lazy-${ff.reloads.length}.test/`;
    const lazy = ff.addTab(win, url, { lazy: true }), id = tabIdOf(world, lazy);
    const pending = run(world, 'tabs.reload', ['tabs', 'reload', id, '--wait', wait, '--timeout', '20s', ...extra]);
    const seen = answered(pending);
    await until(() => lazy.linkedPanel);
    const initial = lazy.state.global.innerWindowId;
    assert.equal(lazy.state.global.isInitialDocument, true);
    await settle();
    lazy.web.sessionStore(url); await settle();
    let now = await row(id);
    assert.deepEqual([now.navigation.state, now.navigation.document, now.pending, seen.done], ['requested', null, true, false], 'SessionStore\'s URI is not the reload\'s document');
    lazy.dispatch('SSTabRestoring'); await settle();
    assert.deepEqual([ff.reloads.at(-1).tab, ff.reloads.at(-1).restoring], [lazy, true], 'the lazy browser\'s reload runs on SSTabRestoring');
    now = await row(id);
    assert.deepEqual([now.navigation.state, now.navigation.document, seen.done], ['requested', null, false]);
    lazy.attributes.delete('pending');
    lazy.web.start(url); await settle();
    assert.equal(seen.done, false, 'its start is not its document');
    return { lazy, id, url, initial, pending, seen };
  };

  // --wait commit: answered with the load's own new document, never the initial one.
  let { lazy, id, url, initial, pending, seen } = await steps('commit');
  lazy.web.commit(url); await settle();
  const own = lazy.state.global.innerWindowId;
  let result = ok(await pending);
  assert.notEqual(own, initial);
  assert.deepEqual([result.reached, result.navigation.state, result.navigation.document, result.navigation.cause, result.previousDocument, ff.reloads.at(-1).flags],
    ['committed', 'committed', 'd' + own, 'reload', null, 0]);
  lazy.dispatch('SSTabRestored'); lazy.web.stop(url); await settle();
  let shown = await row(id);
  assert.deepEqual([shown.navigation.state, shown.navigation.document, shown.document, shown.pending], ['loaded', 'd' + own, 'd' + own, false]);

  // --wait load with --bypass-cache: Shift+Reload's flags on the same path, answered at its end.
  ({ lazy, id, url, initial, pending, seen } = await steps('load', ['--bypass-cache']));
  lazy.web.commit(url); await settle();
  assert.equal(seen.done, false, '--wait load waits for the end');
  lazy.dispatch('SSTabRestored'); lazy.web.stop(url);
  result = ok(await pending);
  assert.deepEqual([result.reached, result.navigation.state, result.navigation.document, result.tab.document, ff.reloads.at(-1).flags],
    ['loaded', 'loaded', 'd' + lazy.state.global.innerWindowId, 'd' + lazy.state.global.innerWindowId, 0x300]);
  assert.notEqual(result.navigation.document, 'd' + initial);

  // Another page loads in the tab after SessionStore's restore began: the reload was superseded.
  ({ lazy, id, url, pending } = await steps('load'));
  lazy.web.stop(url, 0x804b0002);
  lazy.web.start('https://other.test/'); lazy.web.commit('https://other.test/'); lazy.web.stop('https://other.test/');
  let error = failed(await pending, 'superseded');
  assert.deepEqual([error.details.reason, error.details.navigation.cause], ['other_navigation', 'reload']);
  ({ lazy, id, url, pending } = await steps('commit'));
  lazy.web.commit('https://elsewhere.test/', { origin: 'https://elsewhere.test/' });
  error = failed(await pending, 'superseded');
  assert.equal(error.details.reason, 'other_navigation');

  // Each guard alone: SessionStore's URI over a document that is not the
  // initial one, and a location change without a request over the initial one.
  ff.manual = true;
  for (const variant of ['session-store', 'no-request']) {
    const spec = `https://guard-${variant}.test/`;
    const tab = ff.addTab(win, spec, { lazy: true }), tabId = tabIdOf(world, tab);
    const waiting = run(world, 'tabs.reload', ['tabs', 'reload', tabId, '--wait', 'commit', '--timeout', '20s']);
    const state = answered(waiting);
    await until(() => tab.linkedPanel); await settle();
    if (variant === 'session-store') { tab.state.global.isInitialDocument = false; tab.web.sessionStore(spec); }
    else { tab.state.url = spec; for (const listener of [...tab.progress.listeners]) listener.onLocationChange?.(tab.progress, null, { spec, equals: o => o?.spec === spec, equalsExceptRef: o => o?.spec === spec }, 0); }
    await settle();
    const seenRow = await row(tabId);
    assert.deepEqual([seenRow.navigation.state, seenRow.navigation.document, state.done], ['requested', null, false], variant);
    tab.dispatch('SSTabRestoring'); tab.attributes.delete('pending');
    tab.web.start(spec); tab.web.commit(spec);
    const done = ok(await waiting);
    assert.deepEqual([done.reached, done.navigation.document], ['committed', 'd' + tab.state.global.innerWindowId], variant);
    tab.web.stop(spec);
  }

  // Firefox running it by itself (the fake's own timing, same order): both reloads end loaded with their own document.
  ff.manual = false;
  for (const extra of [[], ['--bypass-cache']]) {
    const tab = ff.addTab(win, `https://auto-${extra.length}.test/`, { lazy: true }), tabId = tabIdOf(world, tab);
    const done = ok(await run(world, 'tabs.reload', ['tabs', 'reload', tabId, '--wait', 'load', ...extra]));
    assert.deepEqual([done.reached, done.navigation.document, done.tab.pending, ff.reloads.at(-1).restoring], ['loaded', 'd' + tab.state.global.innerWindowId, false, true]);
    assert.equal(tab.state.global.isInitialDocument, undefined);
  }
  assert.deepEqual(world.native.pages.handled, [], 'no control request reached the AI\'s page access');
});

test('tabs reload --bypass-cache of a lazy tab: SessionStore cancels the reload with its flags and restores the entry as a history load, so the bypass goes with the tab\'s browsing context for that one load, taken back when it stops or the reload ends; a plain reload and a bypass already there are left as Firefox has them', { timeout: 90000 }, async t => {
  const world = await system(t, { setup: ff => ff.open({ tabs: 1, url: 'https://a.test/' }) });
  const ff = world.env;
  const [win] = ff.windows;
  const BYPASS = 0x200;
  // Up to SessionStore's restore load (env.manual: each step as Firefox reported it in the app).
  const restoring = async (extra, { before = 0 } = {}) => {
    ff.manual = true;
    const url = `https://cache-${ff.reloads.length}-${extra.length}.test/`;
    const lazy = ff.addTab(win, url, { lazy: true }), id = tabIdOf(world, lazy);
    lazy.state.loadFlags = before;
    const pending = run(world, 'tabs.reload', ['tabs', 'reload', id, '--wait', 'load', '--timeout', '20s', ...extra]);
    await until(() => lazy.linkedPanel);
    const set = lazy.state.loadFlags;
    await settle();
    lazy.web.sessionStore(url); await settle();
    lazy.dispatch('SSTabRestoring'); await settle();
    assert.deepEqual([ff.reloads.at(-1).tab, ff.reloads.at(-1).cancelled], [lazy, true], 'SessionStore answers the lazy browser\'s reload');
    return { lazy, id, url, pending, set };
  };
  const finish = (lazy, url) => { lazy.web.commit(url); lazy.dispatch('SSTabRestored'); lazy.web.stop(url); };

  // --bypass-cache: set once the browser is inserted, carried by the restore load, kept while it loads, taken back at its stop.
  let { lazy, url, pending, set } = await restoring(['--bypass-cache']);
  assert.equal(set, BYPASS, 'the browsing context bypasses the cache for the restore');
  lazy.attributes.delete('pending'); lazy.web.start(url); await settle();
  assert.deepEqual([lazy.state.starts, lazy.state.loadFlags], [[BYPASS], BYPASS], 'the restore load bypassed the cache; kept while it loads');
  finish(lazy, url);
  assert.equal(lazy.state.loadFlags, 0, 'nothing is left set after its stop');
  let result = ok(await pending);
  assert.deepEqual([result.reached, result.navigation.document, ff.reloads.at(-1).flags], ['loaded', 'd' + lazy.state.global.innerWindowId, 0x300]);
  // A load after it is Firefox's as before: no bypass.
  lazy.web.start(url); lazy.web.stop(url);
  assert.deepEqual(lazy.state.starts, [BYPASS, 0]);

  // A plain reload: Firefox's restore, the cache preferred; nothing set.
  ({ lazy, url, pending, set } = await restoring([]));
  assert.equal(set, 0);
  lazy.attributes.delete('pending'); lazy.web.start(url); await settle();
  finish(lazy, url);
  ok(await pending);
  assert.deepEqual([lazy.state.starts, lazy.state.loadFlags], [[0], 0]);

  // A bypass already there (DevTools' Disable Cache) is left as it is.
  ({ lazy, url, pending, set } = await restoring(['--bypass-cache'], { before: BYPASS }));
  lazy.attributes.delete('pending'); lazy.web.start(url); await settle();
  finish(lazy, url);
  ok(await pending);
  assert.deepEqual([lazy.state.starts, lazy.state.loadFlags], [[BYPASS], BYPASS]);

  // Changed meanwhile by someone else: not overwritten when taken back.
  ({ lazy, url, pending } = await restoring(['--bypass-cache']));
  lazy.state.loadFlags = BYPASS | 0x1;
  lazy.attributes.delete('pending'); lazy.web.start(url); await settle();
  finish(lazy, url);
  ok(await pending);
  assert.equal(lazy.state.loadFlags, BYPASS | 0x1);

  // Another load starts first: it is the tab's next load (it has the flags), the bypass is taken back then, the reload superseded.
  ({ lazy, url, pending } = await restoring(['--bypass-cache']));
  lazy.attributes.delete('pending');
  lazy.web.start('https://other.test/'); await settle();
  assert.equal(lazy.state.loadFlags, 0);
  lazy.web.commit('https://other.test/'); lazy.web.stop('https://other.test/');
  let error = failed(await pending, 'superseded');
  assert.equal(error.details.reason, 'other_navigation');

  // Ended before any load started (a newer request for the tab): taken back.
  ({ lazy, url, pending } = await restoring(['--bypass-cache']));
  const id = tabIdOf(world, lazy);
  const newer = run(world, 'tabs.reload', ['tabs', 'reload', id, '--timeout', '20s']);
  error = failed(await pending, 'superseded');
  assert.deepEqual([error.details.reason, lazy.state.loadFlags], ['newer_request', 0]);
  // The newer one is the loaded tab's own reload (SessionStore's listener answered the first).
  lazy.attributes.delete('pending'); lazy.web.start(url); lazy.web.commit(url, { flags: W.LOCATION_CHANGE_RELOAD }); lazy.web.stop(url);
  ok(await newer);
  assert.equal(lazy.state.loadFlags, 0);

  // Firefox running it by itself (the fake's own timing): the bypass reaches the restore load only, with --bypass-cache only.
  ff.manual = false;
  for (const extra of [['--bypass-cache'], []]) {
    const tab = ff.addTab(win, `https://auto-cache-${extra.length}.test/`, { lazy: true }), tabId = tabIdOf(world, tab);
    const done = ok(await run(world, 'tabs.reload', ['tabs', 'reload', tabId, '--wait', 'load', ...extra]));
    assert.deepEqual([done.reached, done.navigation.document, done.tab.pending, ff.reloads.at(-1).cancelled], ['loaded', 'd' + tab.state.global.innerWindowId, false, true]);
    assert.deepEqual([tab.state.starts, tab.state.loadFlags], [[extra.length ? BYPASS : 0], 0], extra.join(' '));
  }
  // A loaded tab's Shift+Reload is Firefox's own reload with its flags: nothing set on the browsing context.
  const loaded = win.gBrowser.tabs[0], loadedId = tabIdOf(world, loaded);
  ok(await run(world, 'tabs.reload', ['tabs', 'reload', loadedId, '--wait', 'load', '--bypass-cache']));
  assert.deepEqual([ff.reloads.at(-1).tab, ff.reloads.at(-1).flags, ff.reloads.at(-1).cancelled, loaded.state.loadFlags], [loaded, 0x300, false, 0]);
  assert.deepEqual(world.native.pages.handled, [], 'no control request reached the AI\'s page access');
});

test('tabs reload --bypass-cache of a lazy tab: the page\'s frames are browsing contexts made while it loads, with the tab\'s flags, and load their own entries as history loads, so the bypass is kept until that load stops (also past a --wait commit answer) and taken back from the tab, its frames, a context that replaced it and pages opened meanwhile, each frame keeping a value set elsewhere; another load, an abort or a failure ends it; a plain reload and a loaded tab are Firefox\'s', { timeout: 90000 }, async t => {
  const world = await system(t, { setup: ff => ff.open({ tabs: 1, url: 'https://a.test/' }) });
  const ff = world.env;
  const [win] = ff.windows;
  const BYPASS = 0x200;
  // Up to the restore load's start and its document (env.manual: each step as Firefox reported it in the app).
  const restoring = async (extra, { commit = true } = {}) => {
    ff.manual = true;
    const url = `https://frames-${ff.reloads.length}-${extra.join('')}.test/`;
    const lazy = ff.addTab(win, url, { lazy: true }), id = tabIdOf(world, lazy);
    const pending = run(world, 'tabs.reload', ['tabs', 'reload', id, '--timeout', '20s', ...extra]);
    await until(() => lazy.linkedPanel); await settle();
    lazy.web.sessionStore(url); await settle();
    lazy.dispatch('SSTabRestoring'); await settle();
    lazy.attributes.delete('pending'); lazy.web.start(url); await settle();
    if (commit) { lazy.web.commit(url); lazy.dispatch('SSTabRestored'); await settle(); }
    return { lazy, id, url, pending };
  };

  // --wait load: the page's image (its load group: the document channel's
  // flags) and its frames (made now, their own flags) all bypass the cache; a
  // frame's own stop is not the page's; the page's stop takes it back from
  // the tab and its frames.
  let { lazy, url, pending } = await restoring(['--bypass-cache', '--wait', 'load']);
  lazy.web.image();
  const first = lazy.web.frame(url + 'frame');
  const second = lazy.web.frame(url + 'second');
  assert.deepEqual([lazy.state.starts, lazy.state.images, lazy.state.frames.map(item => item.flags)], [[BYPASS], [BYPASS], [BYPASS, BYPASS]], 'the page, its image and its frames');
  assert.equal(lazy.state.loadFlags, BYPASS, 'kept while the page loads');
  lazy.web.stop(url);
  assert.deepEqual([lazy.state.loadFlags, first.defaultLoadFlags, second.defaultLoadFlags], [0, 0, 0], 'taken back from the tab and its frames');
  let result = ok(await pending);
  assert.deepEqual([result.reached, result.navigation.document], ['loaded', 'd' + lazy.state.global.innerWindowId]);
  // The tab's next load and its frame are Firefox's: no bypass.
  lazy.web.start(url); lazy.web.commit(url); lazy.web.frame(url + 'frame'); lazy.web.stop(url);
  assert.deepEqual([lazy.state.starts.at(-1), lazy.state.frames.at(-1).flags], [0, 0]);

  // --wait commit: answered with the page's document; its frames, loaded after that answer, still bypass the cache.
  ({ lazy, url, pending } = await restoring(['--bypass-cache', '--wait', 'commit']));
  result = ok(await pending);
  assert.deepEqual([result.reached, result.navigation.document], ['committed', 'd' + lazy.state.global.innerWindowId]);
  lazy.web.frame(url + 'frame');
  assert.deepEqual([lazy.state.frames.map(item => item.flags), lazy.state.loadFlags], [[BYPASS], BYPASS]);
  lazy.web.stop(url);
  assert.deepEqual([lazy.state.loadFlags, lazy.state.frames[0].child.defaultLoadFlags], [0, 0]);

  // A page opened meanwhile (from a frame) started with the bypass: taken
  // back too; one whose flags someone else changed (DevTools) is left.
  ({ lazy, url, pending } = await restoring(['--bypass-cache', '--wait', 'load']));
  const frame = lazy.web.frame(url + 'frame');
  const opened = lazy.web.popup(frame), changed = lazy.web.popup();
  assert.deepEqual([opened.defaultLoadFlags, changed.defaultLoadFlags], [BYPASS, BYPASS]);
  changed.defaultLoadFlags = BYPASS | 0x1;
  // A frame of that page with the bypass still (set where nothing goes down, as a content process would): taken back, its page's value kept.
  const left = changed.add(); left.flags = BYPASS;
  lazy.web.stop(url);
  assert.deepEqual([lazy.state.loadFlags, frame.defaultLoadFlags, opened.defaultLoadFlags, changed.defaultLoadFlags, left.defaultLoadFlags], [0, 0, 0, BYPASS | 0x1, 0]);
  ok(await pending);

  // Frames whose flags someone else changed while the page loads (a set in
  // the parent goes down to their frames, over the frames' own: Frame's
  // setter): taking the bypass back from the tab, which goes down too, leaves
  // each its own value, at every depth, and its untouched frames and siblings
  // go back; so for a page opened meanwhile and its frames.
  ({ lazy, url, pending } = await restoring(['--bypass-cache', '--wait', 'load']));
  const OTHER = BYPASS | 0x1, DEEPER = BYPASS | 0x4;
  const a = lazy.web.frame(url + 'a'), b = lazy.web.frame(url + 'b'), c = lazy.web.frame(url + 'c');
  const a1 = lazy.web.frame(url + 'a1', a), a2 = lazy.web.frame(url + 'a2', a), a1x = lazy.web.frame(url + 'a1x', a1);
  const b1 = lazy.web.frame(url + 'b1', b), c1 = lazy.web.frame(url + 'c1', c);
  const page = lazy.web.popup(b), page1 = page.add(), page2 = page.add();
  assert.deepEqual([a, b, c, a1, a2, a1x, b1, c1, page, page1, page2].map(item => item.defaultLoadFlags), Array(11).fill(BYPASS), 'all made with the bypass');
  a.defaultLoadFlags = OTHER;
  assert.deepEqual([a1, a2, a1x].map(item => item.defaultLoadFlags), [OTHER, OTHER, OTHER], 'a set goes down to the frames');
  a1.defaultLoadFlags = DEEPER;
  b1.defaultLoadFlags = 0x1;
  c.flags = OTHER; // set where nothing goes down (as a content process would): its frame keeps the bypass set
  page1.defaultLoadFlags = OTHER;
  lazy.web.stop(url);
  assert.deepEqual([lazy.state.loadFlags, a, a1, a2, a1x, b, b1, c, c1, page, page1, page2].map(item => typeof item === 'number' ? item : item.defaultLoadFlags),
    [0, OTHER, DEEPER, OTHER, DEEPER, 0, 0x1, OTHER, 0, 0, OTHER, 0], 'each frame keeps a value set elsewhere; the bypass set is taken back');
  ok(await pending);

  // A process switch replaced the tab's browsing context (its flags copied): taken back from the one the tab has.
  ({ lazy, url, pending } = await restoring(['--bypass-cache', '--wait', 'load'], { commit: false }));
  const old = lazy.state.context;
  lazy.web.replace();
  lazy.web.commit(url); lazy.dispatch('SSTabRestored');
  lazy.web.frame(url + 'frame');
  assert.deepEqual([lazy.state.loadFlags, lazy.state.frames[0].flags, old.isDiscarded], [BYPASS, BYPASS, true]);
  lazy.web.stop(url);
  assert.deepEqual([lazy.state.loadFlags, lazy.state.frames[0].child.defaultLoadFlags, old.defaultLoadFlags], [0, 0, BYPASS]);
  ok(await pending);

  // Another load starting in the tab (the page's own navigation) takes it back then: that load and its frames are Firefox's.
  ({ lazy, url, pending } = await restoring(['--bypass-cache', '--wait', 'load']));
  lazy.web.start('https://other.test/'); await settle();
  assert.equal(lazy.state.loadFlags, 0);
  lazy.web.commit('https://other.test/'); lazy.web.frame('https://other.test/frame'); lazy.web.stop('https://other.test/');
  assert.equal(lazy.state.frames.at(-1).flags, 0);
  failed(await pending, 'superseded');

  // A second load at the same address (the page reloading itself) is a new
  // load: taken back at its start. Its own document request was made before
  // that start was reported (it still bypasses: the one load the bypass can
  // reach besides the restore's), its frames are Firefox's.
  ({ lazy, url, pending } = await restoring(['--bypass-cache', '--wait', 'load']));
  lazy.web.start(url); await settle();
  assert.equal(lazy.state.loadFlags, 0);
  lazy.web.commit(url); lazy.web.frame(url + 'frame'); lazy.web.stop(url);
  assert.deepEqual([lazy.state.starts, lazy.state.frames.map(item => item.flags)], [[BYPASS, BYPASS], [0]]);
  await pending;

  // Stopped before its document (aborted), or failed: taken back at that stop; the error page is loaded without it.
  ({ lazy, url, pending } = await restoring(['--bypass-cache', '--wait', 'load'], { commit: false }));
  lazy.web.stop(url, NS_BINDING_ABORTED); await settle();
  assert.equal(lazy.state.loadFlags, 0);
  assert.equal(failed(await pending, 'refused').details.reason, 'aborted');
  lazy.web.start('https://after.test/'); lazy.web.commit('https://after.test/'); lazy.web.stop('https://after.test/');
  assert.equal(lazy.state.starts.at(-1), 0);
  ({ lazy, url, pending } = await restoring(['--bypass-cache', '--wait', 'load'], { commit: false }));
  lazy.web.stop(url, NS_ERROR_CONNECTION_REFUSED); await settle();
  assert.equal(lazy.state.loadFlags, 0);
  lazy.web.commit(url, { errorPage: true });
  ok(await pending);
  assert.equal(lazy.state.loadFlags, 0);

  // Firefox running it by itself (the fake's own timing, the page with an
  // image and a frame): with --bypass-cache all three bypass the cache and
  // nothing is left set; a plain restore takes all from the cache.
  ff.manual = false;
  ff.pageFrames = ['https://auto-frame.test/'];
  for (const extra of [['--bypass-cache'], []]) {
    const tab = ff.addTab(win, `https://auto-frames-${extra.length}.test/`, { lazy: true }), tabId = tabIdOf(world, tab);
    const done = ok(await run(world, 'tabs.reload', ['tabs', 'reload', tabId, '--wait', 'load', ...extra]));
    const want = extra.length ? BYPASS : 0;
    assert.deepEqual([done.reached, done.navigation.document, done.tab.pending], ['loaded', 'd' + tab.state.global.innerWindowId, false]);
    assert.deepEqual([tab.state.starts, tab.state.images, tab.state.frames.map(item => item.flags), tab.state.loadFlags, tab.state.frames[0].child.defaultLoadFlags],
      [[want], [want], [want], 0, 0], extra.join(' '));
  }
  // A loaded tab's Shift+Reload: Firefox's own reload, its frames bypassing with its load type; nothing set on the browsing context.
  const loaded = win.gBrowser.tabs[0], loadedId = tabIdOf(world, loaded);
  ok(await run(world, 'tabs.reload', ['tabs', 'reload', loadedId, '--wait', 'load', '--bypass-cache']));
  assert.deepEqual([loaded.state.starts.at(-1), loaded.state.frames.at(-1).flags, loaded.state.loadFlags], [BYPASS, BYPASS, 0]);
  ok(await run(world, 'tabs.reload', ['tabs', 'reload', loadedId, '--wait', 'load']));
  assert.deepEqual([loaded.state.starts.at(-1), loaded.state.frames.at(-1).flags, loaded.state.loadFlags], [0, 0, 0]);
  ff.pageFrames = null;
  assert.deepEqual(world.native.pages.handled, [], 'no control request reached the AI\'s page access');
});

// ── Tab groups (groups list, create, update, remove) ─────────────────────────
const groupsOf = async (world, win) => ok(await run(world, 'groups.list', ['groups', 'list', '--window', windowIdOf(world, win)])).groups;
const groupIdOf = (world, group) => world.native.BesideControl.groupId(group);
const membersOf = (world, group) => group.tabs.map(tab => tabIdOf(world, tab));
const groupCalls = ff => ff.groups.calls.map(([name]) => name);

test('groups list: the named window\'s open tab groups as its tab strip has them (order, label, color, collapsed, the selected tab, member tab ids, a task\'s group as ai), read without changing, selecting or loading anything, within its bounds; the window is required, never another one', { timeout: 120000 }, async t => {
  const world = await system(t, { setup: ff => { ff.open({ tabs: 6 }); ff.open({ tabs: 1 }); ff.open({ tabs: 1 }); ff.open({ tabs: 1 }); } });
  const ff = world.env, [win, other, big, many] = ff.windows;
  const [, b, c, d, e] = win.gBrowser.tabs;
  const lazy = ff.addTab(win, 'https://example.test/lazy', { lazy: true, label: 'lazy' });
  const work = ff.groups.open(win, [b, c], { label: 'Work\tplan', color: 'green' });
  const folded = ff.groups.open(win, [lazy], { label: '', color: 'gray' });
  folded.collapsed = true;
  const task = ff.groups.open(win, [e], { label: 'AI 작업 1', color: 'blue' });
  world.native.pages.tasks.set('scope', { win, tabs: new Map([['ai', e]]), group: task });
  win.gBrowser.selectedTab = c;
  ff.groups.calls.length = 0; ff.groups.sets.length = 0;
  const reads = ff.lazyReads, strip = stripOf(world, win);
  const rows = await groupsOf(world, win);
  const position = tab => stripOf(world, win).indexOf(tabIdOf(world, tab));
  assert.deepEqual(rows, [
    { id: groupIdOf(world, work), windowId: windowIdOf(world, win), index: position(b), label: 'Work plan', labelTruncated: false, color: 'green', collapsed: false,
      active: true, owner: 'user', tabs: membersOf(world, work), tabCount: 2, tabsTruncated: false },
    { id: groupIdOf(world, task), windowId: windowIdOf(world, win), index: position(e), label: 'AI 작업 1', labelTruncated: false, color: 'blue', collapsed: false,
      active: false, owner: 'ai', tabs: [tabIdOf(world, e)], tabCount: 1, tabsTruncated: false },
    { id: groupIdOf(world, folded), windowId: windowIdOf(world, win), index: position(lazy), label: '', labelTruncated: false, color: 'gray', collapsed: true,
      active: false, owner: 'user', tabs: [tabIdOf(world, lazy)], tabCount: 1, tabsTruncated: false }]);
  // Reading changed nothing: no group call or setter, the same strip and selection, the lazy tab not loaded.
  assert.deepEqual([ff.groups.calls, ff.groups.sets, ff.lazyReads, lazy.linkedPanel, win.gBrowser.selectedTab, folded.collapsed], [[], [], reads, '', c, true]);
  assert.deepEqual(stripOf(world, win), strip);
  assert.deepEqual((await groupsOf(world, win)).map(row => row.id), rows.map(row => row.id), 'ids are kept while the groups are');
  assert.deepEqual(await groupsOf(world, other), [], 'another window\'s groups are its own');
  assert.equal(failed(await run(world, 'groups.list', ['groups', 'list']), 'usage_error').details.option, 'window');
  failed(await run(world, 'groups.list', ['groups', 'list', '--window', 'w' + '0'.repeat(16)]), 'stale_reference');
  // A closing tab is not a member; a group with only closing tabs is not listed.
  d.closing = true;
  assert.equal((await groupsOf(world, win)).length, 3);
  d.closing = false;
  // Bounds: a label of 200 characters, 1024 member ids (tabCount all), 256 rows (total all).
  const crowd = Array.from({ length: 1100 }, (_, n) => ff.addTab(big, `https://example.test/m${n}`));
  ff.groups.open(big, crowd, { label: 'L'.repeat(500) });
  const [huge] = await groupsOf(world, big);
  assert.deepEqual([huge.label.length, huge.labelTruncated, huge.tabs.length, huge.tabCount, huge.tabsTruncated], [200, true, 1024, 1100, true]);
  for (let n = 0; n < 300; n++) ff.groups.open(many, [ff.addTab(many, `https://example.test/g${n}`)], { label: `g${n}` });
  const listed = ok(await run(world, 'groups.list', ['groups', 'list', '--window', windowIdOf(world, many)]));
  assert.deepEqual([listed.groups.length, listed.total, listed.truncated, listed.groups[0].label, listed.groups[255].label], [256, 300, true, 'g0', 'g255']);
  assert.deepEqual(world.native.pages.handled, [], 'no control request reached the AI\'s page access');
});

test('a group id names that group element only: once it is ungrouped, emptied, closed or dragged to another window (Firefox makes a new element there with its old Firefox id), or Firefox makes a later group with the same Firefox id, the old id is stale and changes nothing', { timeout: 60000 }, async t => {
  const world = await system(t, { setup: ff => { ff.open({ tabs: 4 }); ff.open({ tabs: 1 }); } });
  const ff = world.env, [win, other] = ff.windows;
  const [, b, c] = win.gBrowser.tabs;
  ff.groups.nativeId = '1764374400000-7';
  const first = ff.groups.open(win, [b, c], { label: 'first' });
  const [row] = await groupsOf(world, win);
  // The person ungroups it in the app; a new group gets the same Firefox id.
  first.ungroupTabs();
  await turn();
  const second = ff.groups.open(win, [b, c], { label: 'second' });
  assert.equal(second.id, first.id, 'Firefox gave its id again');
  const [now] = await groupsOf(world, win);
  assert.notEqual(now.id, row.id);
  ff.groups.calls.length = 0; ff.groups.sets.length = 0;
  for (const args of [['groups.update', ['groups', 'update', row.id, '--label', 'x']], ['groups.remove', ['groups', 'remove', row.id, '--mode', 'ungroup']],
    ['groups.remove', ['groups', 'remove', row.id, '--mode', 'close']]]) {
    assert.equal(failed(await run(world, ...args), 'stale_reference').details.group ?? row.id, row.id);
  }
  assert.deepEqual([ff.groups.calls, ff.groups.sets, second.label, second.tabs.length], [[], [], 'second', 2]);
  // Dragged to another window (adoptTabGroup): a new element there with the same Firefox id and label; the old one is gone.
  const kept = [tabIdOf(world, b), tabIdOf(world, c)];
  const moved = ff.groups.make(other, { id: second.id, color: second.color, label: second.label });
  other.gBrowser.tabGroups.push(moved);
  for (const tab of second.tabs) { const copy = other.gBrowser.adoptTab(tab, { tabIndex: other.gBrowser.tabs.length }); copy.group = moved; }
  await turn();
  failed(await run(world, 'groups.update', ['groups', 'update', now.id, '--label', 'x']), 'stale_reference');
  // The tabs keep their ids there; the group there is another element with its own id.
  const [there] = await groupsOf(world, other);
  assert.deepEqual([there.label, there.tabs, there.id !== now.id, there.id !== row.id], ['second', kept, true, true]);
  assert.deepEqual(await groupsOf(world, win), []);
});

test('groups create: Firefox\'s addTabGroup for the named tabs of the named window, in the order given, placed where the first is, without selecting, focusing or loading anything; a tab taken from another group leaves it (an emptied group goes); the same requestId makes one group', { timeout: 60000 }, async t => {
  const world = await system(t, { setup: ff => ff.open({ tabs: 6 }) });
  const ff = world.env, [win] = ff.windows;
  const [a, , , d, e] = win.gBrowser.tabs;
  const lazy = ff.addTab(win, 'https://example.test/lazy', { lazy: true, label: 'lazy' });
  const old = ff.groups.open(win, [e], { label: 'old', color: 'blue' });
  win.gBrowser.selectedTab = a;
  ff.groups.calls.length = 0;
  const reads = ff.lazyReads;
  const args = ['groups', 'create', '--window', windowIdOf(world, win), '--tabs', [d, lazy, e].map(tab => tabIdOf(world, tab)).join(','), '--label', 'Plan', '--color', 'red', '--request-id', 'group-1'];
  const made = ok(await run(world, 'groups.create', args));
  const [call] = ff.groups.calls;
  assert.deepEqual([call[0], call[1], call[2].insertBefore, call[2].label, call[2].color], ['addTabGroup', [d, lazy, e], d, 'Plan', 'red']);
  const group = win.gBrowser.tabGroups.find(item => item.label === 'Plan');
  assert.deepEqual(made.group, { id: groupIdOf(world, group), windowId: windowIdOf(world, win), index: 3, label: 'Plan', labelTruncated: false, color: 'red', collapsed: false,
    active: false, owner: 'user', tabs: [d, lazy, e].map(tab => tabIdOf(world, tab)), tabCount: 3, tabsTruncated: false });
  assert.deepEqual(made.sourceGroups, [{ id: groupIdOf(world, old), removed: true }]);
  await turn();
  assert.equal(old.isConnected, false, 'Firefox removed the emptied group');
  assert.deepEqual([win.gBrowser.selectedTab, ff.lazyReads, lazy.linkedPanel, ff.pins, ff.adoptions], [a, reads, '', [], []]);
  // The same requestId answers the same group; Firefox is not asked again.
  assert.deepEqual(ok(await run(world, 'groups.create', args)), made);
  assert.equal(groupCalls(ff).filter(name => name === 'addTabGroup').length, 1);
  assert.deepEqual((await groupsOf(world, win)).map(row => row.id), [made.group.id]);
  // Without a color Firefox picks an unused one.
  const picked = ok(await run(world, 'groups.create', ['groups', 'create', '--window', windowIdOf(world, win), '--tabs', tabIdOf(world, a)]));
  assert.deepEqual([picked.group.color, picked.group.label, picked.sourceGroups], ['blue', '', []]);
  assert.equal(win.gBrowser.tabGroups.find(item => item.tabs.includes(a)).color, 'blue');
  assert.deepEqual(world.native.pages.handled, [], 'no control request reached the AI\'s page access');
});

test('groups create and update --add refuse before Firefox is asked, with nothing changed: no or repeated tabs, a closed tab, another window\'s (private too) or a pinned, hidden or split view tab (Firefox would adopt, unpin or move the split view along), a task\'s tab or a tab in a task\'s group, a tab being closed, a color Firefox has not or a label with control characters', { timeout: 90000 }, async t => {
  const world = await system(t, { setup: ff => { ff.open({ tabs: 8 }); ff.open({ tabs: 1, private: true }); ff.open({ tabs: 1 }); } });
  const ff = world.env, [win, secret, other] = ff.windows;
  const [a, b, c, d, e, f, g, h] = win.gBrowser.tabs;
  const aiGroup = ff.groups.open(win, [g], { label: 'AI 작업 1' });
  world.native.pages.tasks.set('scope', { win, tabs: new Map([['ai', e]]), group: aiGroup });
  const mine = ff.groups.open(win, [h], { label: 'mine' });
  const [, mineRow] = await groupsOf(world, win);
  win.gBrowser.pinTab(b);
  c.hidden = true; d.splitview = { tabs: [d] };
  const gone = ff.addTab(win, 'https://example.test/gone');
  const goneId = tabIdOf(world, gone);
  ff.closeTab(win, gone);
  ff.groups.calls.length = 0; ff.groups.sets.length = 0; ff.pins.length = 0;
  const strip = stripOf(world, win);
  const create = (...tabs) => run(world, 'groups.create', ['groups', 'create', '--window', windowIdOf(world, win), '--tabs', tabs.join(',')]);
  const add = (...tabs) => run(world, 'groups.update', ['groups', 'update', mineRow.id, '--add', tabs.join(',')]);
  const id = tab => tabIdOf(world, tab);
  for (const [tab, reason] of [[secret.gBrowser.tabs[0], 'other_window'], [other.gBrowser.tabs[0], 'other_window'], [b, 'pinned'], [c, 'hidden'], [d, 'split_view'],
    [e, 'ai_task'], [g, 'ai_task']]) {
    for (const ask of [create, add]) {
      const error = failed(await ask(id(a), id(tab)), 'refused');
      assert.deepEqual([error.details.reason, error.details.tab], [reason, id(tab)], reason);
    }
  }
  failed(await create(id(a), goneId), 'stale_reference');
  for (const args of [['--tabs', ''], ['--tabs', `${id(a)},${id(a)}`], ['--tabs', 'tab1'], ['--tabs', id(a), '--color', 'teal'], ['--tabs', id(a), '--label', 'two\nlines'],
    ['--tabs', id(a), '--label', 'x'.repeat(201)]]) {
    failed(await run(world, 'groups.create', ['groups', 'create', '--window', windowIdOf(world, win), ...args]), 'usage_error');
  }
  failed(await run(world, 'groups.create', ['groups', 'create', '--tabs', id(a)]), 'usage_error');
  // The app checks the same when a client sends them itself.
  const connection = await connect(readRecords(world.directory).records[0]);
  t.after(() => connection.close());
  const wire = params => connection.request('groups.create', { params: { window: windowIdOf(world, win), ...params } });
  await assert.rejects(wire({ tabs: [] }), { code: 'invalid_params' });
  await assert.rejects(wire({ tabs: [id(a), id(a)] }), error => error.code === 'invalid_params' && error.details.reason === 'duplicate');
  await assert.rejects(wire({ tabs: [id(a)], label: 'a\u0007b' }), { code: 'invalid_params' });
  await assert.rejects(wire({ tabs: [id(a)], color: 'teal' }), { code: 'invalid_params' });
  // A tab being closed (its close waits for its turn) is not grouped.
  ff.hold = true;
  const closing = (await connection.request('tabs.close', { params: { tab: id(f) } })).result.operation;
  assert.equal(failed(await create(id(f)), 'refused').details.reason, 'closing');
  await connection.request('operations.cancel', { params: { id: closing.id } });
  ff.hold = false; ff.dispatched.length = 0;
  assert.deepEqual([ff.groups.calls, ff.groups.sets, ff.pins, ff.adoptions, b.pinned, stripOf(world, win), membersOf(world, mine), membersOf(world, aiGroup)],
    [[], [], [], [], true, strip, [id(h)], [id(g)]]);
});

test('groups update sets what is given, never a toggle: label, color and collapsed through their setters, tabs in at its end (group.addTabs) and out right after it (ungroupTab, never closed); the same values change nothing; collapsing keeps the selection; its last tabs out remove the group; conflicts are refused before anything changes; a task\'s group is not changed', { timeout: 90000 }, async t => {
  const world = await system(t, { setup: ff => ff.open({ tabs: 7 }) });
  const ff = world.env, [win] = ff.windows;
  const [a, b, c, d, e, f, g] = win.gBrowser.tabs;
  const group = ff.groups.open(win, [b, c, d], { label: 'start', color: 'blue' });
  const [row] = await groupsOf(world, win);
  const id = tab => tabIdOf(world, tab);
  const update = (...args) => run(world, 'groups.update', ['groups', 'update', row.id, ...args]);
  win.gBrowser.selectedTab = c;
  const documents = Object.fromEntries((ok(await run(world, 'tabs.list', ['tabs', 'list'])).tabs).map(item => [item.id, item.document]));
  ff.groups.calls.length = 0;
  const set = ok(await update('--label', 'Trip', '--color', 'pink', '--collapsed', 'true'));
  assert.deepEqual([set.changed, set.removed, set.group.label, set.group.color, set.group.collapsed, set.group.active], [['label', 'color', 'collapsed'], false, 'Trip', 'pink', true, true]);
  assert.deepEqual(ff.groups.sets.map(([, field, value]) => [field, value]), [['label', 'Trip'], ['color', 'pink'], ['collapsed', true]]);
  assert.equal(win.gBrowser.selectedTab, c, 'collapsing kept the selected tab');
  // The same values again: nothing set.
  const same = ok(await update('--label', 'Trip', '--color', 'pink', '--collapsed', 'true'));
  assert.deepEqual([same.changed, ff.groups.sets.length], [[], 3]);
  ok(await update('--collapsed', 'false'));
  // Tabs in at its end (one already in it is no change), out right after it, in their order; none closed.
  const moved = ok(await update('--add', `${id(f)},${id(c)}`, '--remove', `${id(b)},${id(d)},${id(a)}`));
  assert.deepEqual([moved.changed, moved.group.tabs], [['add', 'remove'], [id(c), id(f)]]);
  assert.deepEqual(stripOf(world, win), [a, c, f, b, d, e, g].map(id));
  assert.deepEqual(groupCalls(ff), ['addTabs', 'ungroupTab', 'ungroupTab']);
  const after = Object.fromEntries((ok(await run(world, 'tabs.list', ['tabs', 'list'])).tabs).map(item => [item.id, item.document]));
  assert.deepEqual(after, documents, 'every tab open with its document');
  // Refused before anything: nothing to set, a tab both in and out, its last tabs out with a label too.
  const sets = ff.groups.sets.length, calls = ff.groups.calls.length;
  failed(await update(), 'usage_error');
  failed(await update('--add', id(e), '--remove', id(e)), 'usage_error');
  assert.equal(failed(await update('--remove', `${id(c)},${id(f)}`, '--label', 'x'), 'invalid_params').details.reason, 'emptied');
  failed(await update('--collapsed', 'toggle'), 'usage_error');
  const connection = await connect(readRecords(world.directory).records[0]);
  t.after(() => connection.close());
  await assert.rejects(connection.request('groups.update', { params: { group: row.id, add: [id(e)], remove: [id(e)] } }), error => error.details.reason === 'conflict');
  await assert.rejects(connection.request('groups.update', { params: { group: row.id } }), error => error.details.reason === 'nothing');
  assert.deepEqual([ff.groups.sets.length, ff.groups.calls.length], [sets, calls]);
  // Its last tabs out: the tabs stay, Firefox removes the group, and the answer says so.
  const emptied = ok(await update('--remove', `${id(c)},${id(f)}`));
  assert.deepEqual([emptied.group, emptied.removed, emptied.changed], [null, true, ['remove']]);
  await turn();
  assert.deepEqual([group.isConnected, c.isConnected, f.isConnected, c.group, f.group], [false, true, true, null, null]);
  failed(await update('--label', 'again'), 'stale_reference');
  // A task's group, and a group holding a task's tab, are the conversation's.
  const task = ff.groups.open(win, [e], { label: 'AI 작업 1' });
  const user = ff.groups.open(win, [g, a]);
  world.native.pages.tasks.set('scope', { win, tabs: new Map([['ai', e], ['ai2', a]]), group: task });
  for (const target of [task, user]) {
    const listed = (await groupsOf(world, win)).find(item => item.tabs[0] === membersOf(world, target)[0]);
    assert.equal(failed(await run(world, 'groups.update', ['groups', 'update', listed.id, '--label', 'mine']), 'refused').details.reason, 'ai_task');
    assert.equal(failed(await run(world, 'groups.remove', ['groups', 'remove', listed.id, '--mode', 'ungroup']), 'refused').details.reason, 'ai_task');
    assert.equal(failed(await run(world, 'groups.remove', ['groups', 'remove', listed.id, '--mode', 'close']), 'refused').details.reason, 'ai_task');
  }
  assert.deepEqual([task.label, task.tabs.length, user.tabs.length, e.isConnected, a.isConnected], ['AI 작업 1', 1, 2, true, true]);
});

test('groups update stops where Firefox throws: what was changed before stays and is reported (outcome_unknown, applied), nothing is changed back or tried again, and the same requestId answers that again', { timeout: 60000 }, async t => {
  const world = await system(t, { setup: ff => ff.open({ tabs: 3 }) });
  const ff = world.env, [win] = ff.windows;
  const [, b] = win.gBrowser.tabs;
  const group = ff.groups.open(win, [b], { label: 'start', color: 'blue' });
  const [row] = await groupsOf(world, win);
  ff.groups.throwOn = 'color';
  const args = ['groups', 'update', row.id, '--label', 'kept', '--color', 'red', '--collapsed', 'true', '--request-id', 'partial-1'];
  const error = failed(await run(world, 'groups.update', args), 'outcome_unknown');
  assert.deepEqual([error.details.reason, error.details.applied, error.details.at], ['partial', ['label'], 'color']);
  assert.deepEqual([group.label, group.color, group.collapsed], ['kept', 'blue', false]);
  ff.groups.throwOn = null;
  assert.deepEqual(failed(await run(world, 'groups.update', args), 'outcome_unknown').details, error.details);
  assert.deepEqual(ff.groups.sets.map(([, field]) => field), ['label']);
});

test('groups remove --mode ungroup is the group editor\'s Ungroup: the tabs stay open with their ids, documents and order where the group was, the group goes; --mode is required, never guessed; the same requestId ungroups once', { timeout: 60000 }, async t => {
  const world = await system(t, { setup: ff => ff.open({ tabs: 5 }) });
  const ff = world.env, [win] = ff.windows;
  const [a, b, c, d, e] = win.gBrowser.tabs;
  const group = ff.groups.open(win, [c, b, d], { label: 'g' });
  const [row] = await groupsOf(world, win);
  const before = ok(await run(world, 'tabs.list', ['tabs', 'list'])).tabs;
  ff.groups.calls.length = 0;
  for (const args of [[], ['--mode', 'delete']]) failed(await run(world, 'groups.remove', ['groups', 'remove', row.id, ...args]), 'usage_error');
  const connection = await connect(readRecords(world.directory).records[0]);
  t.after(() => connection.close());
  await assert.rejects(connection.request('groups.remove', { params: { group: row.id } }), { code: 'invalid_params' });
  assert.deepEqual(ff.groups.calls, [], 'a missing mode does nothing');
  const args = ['groups', 'remove', row.id, '--mode', 'ungroup', '--request-id', 'ungroup-1'];
  const done = ok(await run(world, 'groups.remove', args));
  assert.deepEqual(done, { instanceId: done.instanceId, mode: 'ungroup', group: row.id, tabs: [c, b, d].map(tab => tabIdOf(world, tab)), tabCount: 3, tabsTruncated: false });
  await turn();
  assert.deepEqual([group.isConnected, groupCalls(ff)], [false, ['ungroupTabs']]);
  assert.deepEqual(stripOf(world, win), [a, c, b, d, e].map(tab => tabIdOf(world, tab)));
  const after = ok(await run(world, 'tabs.list', ['tabs', 'list'])).tabs;
  assert.deepEqual(after.map(item => [item.id, item.document, item.url, item.history]).sort(), before.map(item => [item.id, item.document, item.url, item.history]).sort());
  assert.deepEqual(ok(await run(world, 'groups.remove', args)), done);
  assert.deepEqual(groupCalls(ff), ['ungroupTabs'], 'ungrouped once');
  failed(await run(world, 'groups.remove', ['groups', 'remove', row.id, '--mode', 'ungroup']), 'stale_reference');
  assert.deepEqual(await groupsOf(world, win), []);
});

test('groups remove --mode close is the group editor\'s Delete Group as an operation: Firefox\'s beforeunload check of its tabs first (a person may stay: cancelled), then removeTabGroup closes them (SessionStore keeps the closed group); a group of every tab of its window closes the window; joined while it runs; without Firefox\'s check nothing is closed', { timeout: 90000 }, async t => {
  const world = await system(t, { setup: ff => { ff.open({ tabs: 5 }); ff.open({ tabs: 2 }); ff.open({ tabs: 2 }); } });
  const ff = world.env, [win, whole, bare] = ff.windows;
  const [a, b, c, d] = win.gBrowser.tabs;
  for (const [tab, url] of [[b, 'https://example.test/b'], [c, 'https://example.test/c']]) ff.navigate(tab, url);
  await settle();
  const group = ff.groups.open(win, [b, c], { label: 'g' });
  const [row] = await groupsOf(world, win);
  const close = (id, ...extra) => run(world, 'groups.remove', ['groups', 'remove', id, '--mode', 'close', ...extra]);
  // A person stays: cancelled by the user, nothing closed, the group as it was.
  c.beforeunload = true; ff.stay = true;
  assert.equal(failed(await close(row.id), 'cancelled').details.by, 'user');
  assert.deepEqual([b.isConnected, c.isConnected, group.isConnected, membersOf(world, group).length], [true, true, true, 2]);
  assert.deepEqual(ff.groups.calls.filter(([name]) => name === 'removeTabGroup'), []);
  // Leaves: closed through Firefox's own close, its check not run twice.
  ff.stay = false;
  const done = ok(await close(row.id));
  assert.deepEqual([done.operation.kind, done.operation.state, done.operation.step, done.operation.target], ['group.close', 'succeeded', 'closed', { group: row.id }]);
  assert.deepEqual(ff.groups.calls.filter(([name]) => name === 'removeTabGroup').map(([, , options]) => options), [{ skipPermitUnload: true, animate: false }]);
  assert.deepEqual([b.isConnected, c.isConnected, a.isConnected, d.isConnected], [false, false, true, true]);
  assert.deepEqual(ff.groups.checks.map(tabs => tabs.length), [2, 2]);
  const closed = ok(await run(world, 'tabs.closed', ['tabs', 'closed', '--window', windowIdOf(world, win)])).closedTabs;
  assert.deepEqual(closed.filter(item => item.group).map(item => item.url).sort(), ['https://example.test/b', 'https://example.test/c']);
  failed(await close(row.id), 'stale_reference');
  // Every tab of its window: the window closes (Firefox's closeWindowWithLastTab).
  ff.groups.open(whole, [...whole.gBrowser.tabs]);
  const [all] = await groupsOf(world, whole);
  ok(await close(all.id));
  assert.equal(whole.closed, true);
  // The same group asked twice while it waits: one operation.
  const twin = ff.groups.open(bare, [...bare.gBrowser.tabs].slice(0, 1));
  const [twinRow] = await groupsOf(world, bare);
  const connection = await connect(readRecords(world.directory).records[0]);
  t.after(() => connection.close());
  ff.hold = true;
  const first = (await connection.request('groups.remove', { params: { group: twinRow.id, mode: 'close' } })).result;
  const joined = (await connection.request('groups.remove', { params: { group: twinRow.id, mode: 'close' } })).result;
  assert.deepEqual([joined.joined, joined.operation.id, first.operation.target], [true, first.operation.id, { group: twinRow.id }]);
  // While it waits, its tabs are not pinned (Firefox would take one out of the group), moved, regrouped or ungrouped.
  const member = tabIdOf(world, twin.tabs[0]);
  assert.equal(failed(await run(world, 'tabs.pin', ['tabs', 'pin', member, '--pinned', 'true']), 'refused').details.reason, 'closing');
  assert.equal(failed(await run(world, 'tabs.move', ['tabs', 'move', member, '--index', '1']), 'refused').details.reason, 'grouped');
  assert.equal(failed(await run(world, 'groups.create', ['groups', 'create', '--window', windowIdOf(world, bare), '--tabs', member]), 'refused').details.reason, 'closing');
  assert.equal(failed(await run(world, 'groups.update', ['groups', 'update', twinRow.id, '--label', 'x']), 'refused').details.reason, 'closing');
  assert.equal(failed(await run(world, 'groups.remove', ['groups', 'remove', twinRow.id, '--mode', 'ungroup']), 'refused').details.reason, 'closing');
  // Without Firefox's own check for those tabs nothing is closed.
  const check = bare.gBrowser.runBeforeUnloadForTabs;
  delete bare.gBrowser.runBeforeUnloadForTabs;
  ff.hold = false;
  ff.dispatched.shift()();
  await until(() => world.broker.operations.find(op => op.id === first.operation.id).state === 'failed');
  assert.deepEqual([world.broker.operations.find(op => op.id === first.operation.id).error.code, twin.isConnected, twin.tabs.length], ['unsupported', true, 1]);
  bare.gBrowser.runBeforeUnloadForTabs = check;
  assert.deepEqual(world.native.pages.handled, [], 'no control request reached the AI\'s page access');
});

test('groups remove --mode close never closes what its check did not ask about, and never calls a moved tab closed: a tab that joins the group, leaves it or closes while the check waits closes nothing (changed); one moved to another window with its prompt open is aborted, nobody said stay, and it lives on there; a group gone before its turn is gone', { timeout: 90000 }, async t => {
  const world = await system(t, { setup: ff => { ff.open({ tabs: 6 }); ff.open({ tabs: 1 }); } });
  const ff = world.env, [win, other] = ff.windows;
  const [a, b, c, d, e, f] = win.gBrowser.tabs;
  for (const tab of [b, c, d, e]) { ff.navigate(tab, `https://example.test/${tabIdOf(world, tab)}`); }
  await settle();
  const group = ff.groups.open(win, [b, c]);
  const [row] = await groupsOf(world, win);
  const close = () => run(world, 'groups.remove', ['groups', 'remove', row.id, '--mode', 'close']);
  b.beforeunload = true;
  const changes = [
    ['joins', () => ff.groups.join(win, group, [d], null)],
    ['leaves', () => ff.groups.ungroupTab(win, c)],
    ['closes', () => ff.closeTab(win, c)],
  ];
  for (const [label, change] of changes) {
    ff.beforeunloadAnswer = () => { ff.beforeunloadAnswer = null; change(); };
    const error = failed(await close(), 'refused');
    assert.equal(error.details.reason, 'changed', label);
    assert.deepEqual(ff.groups.calls.filter(([name]) => name === 'removeTabGroup'), [], label);
    assert.equal(b.isConnected, true, label);
    if (label === 'joins') { assert.equal(d.isConnected, true); ff.groups.ungroupTab(win, d); }
    if (label === 'leaves') ff.groups.join(win, group, [c], null);
  }
  // Moved to another window while its prompt is open: Firefox closes the prompt; the tab is there, not closed.
  const moving = tabIdOf(world, b);
  ff.beforeunloadAnswer = () => { ff.beforeunloadAnswer = null; other.gBrowser.adoptTab(b, { tabIndex: 1 }); };
  assert.equal(failed(await close(), 'refused').details.reason, 'prompt_aborted');
  assert.equal(tabById(world, moving).isConnected, true);
  assert.equal(ff.windows.find(item => item.gBrowser.tabs.includes(tabById(world, moving))), other);
  // Gone before its turn (the person ungrouped it): nothing else closed.
  const late = ff.groups.open(win, [e, f]);
  const [lateRow] = (await groupsOf(world, win)).filter(item => item.tabs.includes(tabIdOf(world, e)));
  const connection = await connect(readRecords(world.directory).records[0]);
  t.after(() => connection.close());
  ff.hold = true;
  const queued = (await connection.request('groups.remove', { params: { group: lateRow.id, mode: 'close' } })).result.operation;
  late.ungroupTabs();
  await turn();
  ff.hold = false;
  ff.dispatched.shift()();
  await until(() => world.broker.operations.find(op => op.id === queued.id).state === 'failed');
  const op = world.broker.operations.find(item => item.id === queued.id);
  assert.deepEqual([op.step, op.error.code, e.isConnected, f.isConnected, a.isConnected], ['gone', 'stale_reference', true, true, true]);
});

test('groups remove --mode close of a group of every tab of its window: closing the window asks again (CanCloseWindow, a second prompt in removeTabGroup); a tab moved to another window with that prompt open is moved (prompt_aborted), never closed, also its window\'s last tab; a person staying there is theirs; tabs closed while another moved are a partial close naming each (outcome_unknown); the same requestId closes nothing again; its listeners are gone', { timeout: 90000 }, async t => {
  const world = await system(t, { setup: ff => { ff.open({ tabs: 1 }); ff.open({ tabs: 1 }); ff.open({ tabs: 2 }); ff.open({ tabs: 2 }); ff.open({ tabs: 2 }); } });
  const ff = world.env, [single, other, staying, split, kept] = ff.windows;
  for (const win of [single, staying, split, kept]) for (const tab of win.gBrowser.tabs) ff.navigate(tab, `https://example.test/${tabIdOf(world, tab)}`);
  await settle();
  const tabListeners = win => win.gBrowser.tabContainer.listeners.filter(item => item.type === 'TabClose').length;
  const counts = () => [other, staying, split, kept].filter(win => !win.closed).map(win => [dialogListeners(win), tabListeners(win)]);
  const removals = () => ff.groups.calls.filter(([name]) => name === 'removeTabGroup').length;
  const close = (id, ...extra) => run(world, 'groups.remove', ['groups', 'remove', id, '--mode', 'close', ...extra]);
  // The n-th prompt of this close (the first: runBeforeUnloadForTabs; the second: the window's close).
  const onPrompt = (n, fn) => { let seen = 0; ff.beforeunloadAnswer = () => { if (++seen === n) { ff.beforeunloadAnswer = null; fn(); } }; };
  const before = counts();

  // The window's only tab, moved with the window's second prompt open (G1):
  // Firefox aborts that prompt and the move closes its window; the tab lives on.
  const [only] = single.gBrowser.tabs, onlyId = tabIdOf(world, only);
  only.beforeunload = true;
  ff.groups.open(single, [only]);
  const [g1] = await groupsOf(world, single);
  const page = await listed(world, onlyId);
  let adopted = null;
  onPrompt(2, () => { assert.equal(only.state.dialog, true); adopted = other.gBrowser.adoptTab(only, { tabIndex: 1, selectTab: false }); });
  const first = await close(g1.id, '--request-id', 'g1-moved');
  const error = failed(first, 'refused');
  assert.deepEqual([error.details.reason, error.details.operation.kind, error.details.operation.state, error.details.operation.step],
    ['prompt_aborted', 'group.close', 'failed', 'moved']);
  assert.deepEqual([error.details.closed, error.details.moved, error.details.open], [[], [onlyId], []]);
  assert.notEqual(error.details.by, 'user', 'nobody said stay');
  assert.equal(ff.groups.checks.at(-1).length, 1);
  const now = await listed(world, onlyId);
  assert.deepEqual([now.windowId, now.document, adopted.isConnected, single.closed], [windowIdOf(world, other), page.document, true, true]);
  assert.deepEqual(closeSteps(world.proc).slice(-4), ['closing', 'prompt', 'prompt', 'aborted']);
  // The same requestId answers the same and runs no close again.
  const calls = removals();
  assert.deepEqual(await close(g1.id, '--request-id', 'g1-moved'), first);
  assert.equal(removals(), calls);
  assert.equal(adopted.isConnected, true);

  // A person stays in the window's prompt: cancelled by the user, nothing closed.
  const [s1, s2] = staying.gBrowser.tabs;
  s2.beforeunload = true;
  const stayGroup = ff.groups.open(staying, [s1, s2]);
  const [g2] = await groupsOf(world, staying);
  onPrompt(2, () => { ff.stay = true; });
  assert.equal(failed(await close(g2.id), 'cancelled').details.by, 'user');
  ff.stay = false;
  assert.deepEqual([staying.closed, s1.isConnected, s2.isConnected, membersOf(world, stayGroup).length], [false, true, true, 2]);

  // One tab moved (no prompt over it) while the other's prompt is open, and
  // that one leaves: the window closes with it. Part closed, part alive.
  const [x, y] = split.gBrowser.tabs, xId = tabIdOf(world, x), yId = tabIdOf(world, y);
  y.beforeunload = true;
  ff.groups.open(split, [x, y]);
  const [g3] = await groupsOf(world, split);
  onPrompt(2, () => { other.gBrowser.adoptTab(x, { tabIndex: 0, selectTab: false }); });
  const partial = await close(g3.id, '--request-id', 'g3-partial');
  const part = failed(partial, 'outcome_unknown');
  assert.deepEqual([part.details.reason, part.details.closed, part.details.moved, part.details.open, part.details.operation.state, part.details.operation.step],
    ['partial', [yId], [xId], [], 'unknown', 'partial']);
  assert.match(part.message, /1개/);
  assert.deepEqual([split.closed, (await listed(world, xId))?.windowId, await listed(world, yId)], [true, windowIdOf(world, other), null]);
  const partCalls = removals();
  assert.deepEqual(await close(g3.id, '--request-id', 'g3-partial'), partial);
  assert.equal(removals(), partCalls);

  // The tab with the prompt moved, another stays in its window: that prompt
  // stops the window's close, nothing is closed, the other tab and its group remain.
  const [k1, k2] = kept.gBrowser.tabs, k1Id = tabIdOf(world, k1), k2Id = tabIdOf(world, k2);
  k2.beforeunload = true;
  const keptGroup = ff.groups.open(kept, [k1, k2]);
  const [g4] = await groupsOf(world, kept);
  onPrompt(2, () => { other.gBrowser.adoptTab(k2, { tabIndex: 0, selectTab: false }); });
  const stopped = failed(await close(g4.id), 'refused');
  assert.deepEqual([stopped.details.reason, stopped.details.closed, stopped.details.moved, stopped.details.open], ['prompt_aborted', [], [k2Id], [k1Id]]);
  assert.deepEqual([kept.closed, k1.isConnected, membersOf(world, keptGroup), (await listed(world, k2Id))?.windowId], [false, true, [k1Id], windowIdOf(world, other)]);
  assert.deepEqual([other, staying, kept].map(win => [dialogListeners(win), tabListeners(win)]), [before[0], before[1], before[3]], 'the close\'s listeners are gone');
});

// The close.progress lines the parent wrote, as the service read them (without the newline).
const closeLines = proc => proc.delivered.filter(text => { const line = lineOf(text); return line.type === 'control-event' && line.event.name === 'close.progress'; }).map(text => text.replace(/\n$/, ''));

test('a group close\'s final step within one control-event line (closeTabsWithin): every id when it fits, otherwise the whole counts and as many ids as fit, in turn moved, open, closed, truncated exactly when a list is short; never over the limit the service reads (CONTROL_EVENT_LIMIT)', { timeout: 60000 }, async t => {
  const env = firefox(), { closeTabsWithin, CONTROL_EVENT_BYTES } = parent(env);
  assert.equal(CONTROL_EVENT_BYTES, CONTROL_EVENT_LIMIT, 'the parent and the service read one limit');
  const event = { name: 'close.progress', operation: 'op_' + 'a'.repeat(24) + '_123456789', step: 'partial' };
  const ids = (from, n) => Array.from({ length: n }, (_, k) => 't' + (from + k).toString(16).padStart(16, '0'));
  const bytes = tabs => Buffer.byteLength(JSON.stringify({ type: 'control-event', event: { ...event, tabs } }));
  const small = { closed: ids(0, 1), moved: ids(10, 1), open: [] };
  assert.deepEqual(closeTabsWithin(event, small), { ...small, counts: { closed: 1, moved: 1, open: 0 }, truncated: false });
  // A count only: the lists, taken in turn, hold some of each.
  const huge = { closed: ids(0, 5000), moved: ids(10000, 3000), open: ids(20000, 2000) };
  const bounded = closeTabsWithin(event, huge);
  assert.deepEqual([bounded.counts, bounded.truncated], [{ closed: 5000, moved: 3000, open: 2000 }, true]);
  assert.ok(bytes(bounded) <= CONTROL_EVENT_LIMIT && bytes(bounded) > CONTROL_EVENT_LIMIT - 25, String(bytes(bounded)));
  for (const key of ['closed', 'moved', 'open']) assert.deepEqual(bounded[key], huge[key].slice(0, bounded[key].length), key + ' in the group\'s order');
  assert.ok(Math.max(...['closed', 'moved', 'open'].map(key => bounded[key].length)) - Math.min(...['closed', 'moved', 'open'].map(key => bounded[key].length)) <= 1);
  // Every limit, every split: never over, the counts whole, truncated exactly when a list is short, no id twice.
  for (const [closed, moved, open] of [[0, 0, 300], [0, 1, 259], [150, 150, 0], [1, 0, 0], [0, 3, 0], [40, 2, 190], [196, 0, 0]]) {
    const members = { closed: ids(0, closed), moved: ids(1000, moved), open: ids(2000, open) };
    for (let limit = 120; limit <= 4400; limit += 7) {
      const tabs = closeTabsWithin(event, members, limit);
      if (!tabs) { assert.ok(bytes({ closed: [], moved: [], open: [], counts: { closed, moved, open }, truncated: true }) > limit); continue; }
      assert.ok(bytes(tabs) <= limit, `${limit}: ${bytes(tabs)}`);
      assert.deepEqual(tabs.counts, { closed, moved, open });
      assert.equal(tabs.truncated, ['closed', 'moved', 'open'].some(key => tabs[key].length < members[key].length), `${limit} ${closed}/${moved}/${open}`);
      for (const key of ['closed', 'moved', 'open']) assert.deepEqual(tabs[key], members[key].slice(0, tabs[key].length));
      if (!tabs.truncated) assert.ok(bytes({ ...members, counts: tabs.counts, truncated: false }) <= limit);
    }
  }
});

test('groups remove --mode close of a large group (Firefox gives a group no size bound): its final step always reaches the operation, within one control-event line, with the whole counts and as many tab ids as fit (truncated); a person staying is cancelled, also for 1100 tabs; a partial close split over moved and closed is outcome_unknown with each count; the prompt\'s tab moved is prompt_aborted; operations inspect and wait and the same requestId say the same; nothing is closed again', { timeout: 240000 }, async t => {
  const world = await system(t, { setup: ff => { for (const tabs of [192, 200, 1100, 300, 260, 1]) ff.open({ tabs }); } });
  const ff = world.env, [w192, w200, w1100, wSplit, wPrompt, other] = ff.windows;
  const removals = () => ff.groups.calls.filter(([name]) => name === 'removeTabGroup').length;
  const close = (id, ...extra) => run(world, 'groups.remove', ['groups', 'remove', id, '--mode', 'close', '--timeout', '20s', ...extra]);
  const onPrompt = (n, fn) => { let seen = 0; ff.beforeunloadAnswer = () => { if (++seen === n) { ff.beforeunloadAnswer = null; fn(); } }; };
  const sameOperation = async (error, state, step) => {
    const { operation } = error.details;
    assert.deepEqual([operation.kind, operation.state, operation.step], ['group.close', state, step]);
    assert.deepEqual(ok(await run(world, 'operations.inspect', ['operations', 'inspect', operation.id])).operation, operation);
    const waited = failed(await run(world, 'operations.wait', ['operations', 'wait', operation.id, '--timeout', '1s']), error.code);
    assert.deepEqual([waited.message, waited.details.operation], [error.message, operation]);
    return operation;
  };
  // The ids an answer lists: each once, each one of `of`, every one of them when not truncated.
  const listsOf = (details, members) => {
    const all = [...details.closed, ...details.moved, ...details.open];
    assert.equal(new Set(all).size, all.length);
    for (const key of ['closed', 'moved', 'open']) {
      assert.ok(details[key].length <= details.counts[key]);
      assert.ok(details[key].every(id => members[key].includes(id)), key);
    }
    assert.equal(details.truncated, ['closed', 'moved', 'open'].some(key => details[key].length < details.counts[key]));
    if (!details.truncated) for (const key of ['closed', 'moved', 'open']) assert.deepEqual(details[key], members[key]);
  };
  // The tabs list of `other` (every window together is more than one tabs list answer holds).
  const inOther = async id => ok(await run(world, 'tabs.list', ['tabs', 'list', '--window', windowIdOf(world, other)])).tabs.some(row => row.id === id);
  const grouped = async win => {
    const tabs = [...win.gBrowser.tabs], guarded = tabs.at(-1);
    guarded.beforeunload = true;
    const group = ff.groups.open(win, tabs);
    const [row] = await groupsOf(world, win);
    assert.equal(row.tabCount, tabs.length);
    return { row, group, ids: membersOf(world, group), guarded };
  };

  // A person stays in the window's (second) prompt: cancelled, every tab kept, at 192, 200 and 1100 tabs.
  for (const [win, n] of [[w192, 192], [w200, 200], [w1100, 1100]]) {
    const { row, group, ids } = await grouped(win);
    onPrompt(2, () => { ff.stay = true; });
    const first = await close(row.id, '--request-id', `stay-${n}`);
    ff.stay = false;
    const error = failed(first, 'cancelled');
    assert.equal(error.details.by, 'user');
    assert.deepEqual(error.details.counts, { closed: 0, moved: 0, open: n }, `${n}`);
    listsOf(error.details, { closed: [], moved: [], open: ids });
    if (n > 192) { assert.equal(error.details.truncated, true); assert.match(error.message, new RegExp(`그룹의 탭 ${n}개 중`)); }
    const line = closeLines(world.proc).at(-1);
    assert.ok(Buffer.byteLength(line) <= CONTROL_EVENT_LIMIT, `${n}: ${Buffer.byteLength(line)}`);
    assert.equal(lineOf(line).event.step, 'declined');
    await sameOperation(error, 'cancelled', 'declined');
    assert.deepEqual([win.closed, membersOf(world, group).length], [false, n]);
    const calls = removals();
    assert.deepEqual(await close(row.id, '--request-id', `stay-${n}`), first);
    assert.equal(removals(), calls);
  }

  // Half of 300 tabs moved (no prompt over them) while the prompt's tab
  // asks, and it leaves: the window closes with the rest. Split: 150 and 150.
  {
    const { row, ids, guarded } = await grouped(wSplit);
    const away = ids.slice(0, 150), rest = ids.slice(150);
    onPrompt(2, () => { for (const id of away) other.gBrowser.adoptTab(ff.windows.flatMap(win => win.gBrowser.tabs).find(tab => tabIdOf(world, tab) === id), { tabIndex: 0, selectTab: false }); });
    const first = await close(row.id, '--request-id', 'split-300');
    const error = failed(first, 'outcome_unknown');
    assert.deepEqual([error.details.reason, error.details.counts, error.details.truncated], ['partial', { closed: 150, moved: 150, open: 0 }, true]);
    listsOf(error.details, { closed: rest, moved: away, open: [] });
    assert.ok(error.details.closed.length > 0 && error.details.moved.length > 0, 'each list has some');
    assert.match(error.message, /탭 150개만 닫혔어요\. 150개는 다른 창으로/);
    assert.ok(Buffer.byteLength(closeLines(world.proc).at(-1)) <= CONTROL_EVENT_LIMIT);
    await sameOperation(error, 'unknown', 'partial');
    assert.deepEqual([wSplit.closed, guarded.isConnected], [true, false]);
    assert.ok(await inOther(away[0]) && await inOther(away.at(-1)));
    const calls = removals();
    assert.deepEqual(await close(row.id, '--request-id', 'split-300'), first);
    assert.equal(removals(), calls);
  }

  // The prompt's own tab moved with the prompt open: nobody said stay, nothing closed; 259 stay in the group.
  {
    const { row, group, ids, guarded } = await grouped(wPrompt);
    const guardedId = tabIdOf(world, guarded);
    onPrompt(2, () => { other.gBrowser.adoptTab(guarded, { tabIndex: 0, selectTab: false }); });
    const error = failed(await close(row.id), 'refused');
    assert.deepEqual([error.details.reason, error.details.counts, error.details.truncated, error.details.moved], ['prompt_aborted', { closed: 0, moved: 1, open: 259 }, true, [guardedId]]);
    assert.notEqual(error.details.by, 'user');
    listsOf(error.details, { closed: [], moved: [guardedId], open: ids.filter(id => id !== guardedId) });
    await sameOperation(error, 'failed', 'moved');
    assert.deepEqual([wPrompt.closed, membersOf(world, group).length, await inOther(guardedId)], [false, 259, true]);
  }
  assert.equal(world.proc.delivered.map(lineOf).filter(line => line.type === 'control-event' && line.event.name === 'events.lost').length, 0);
});

// ── Tab ids across moves made in the app ───────────────────────────────────
// Firefox moves tabs to another window one adoptTab at a time (a drag of
// several tabs, adoptTabGroup, a caller's loop): the adopting tab's TabOpen,
// then the old tab's TabClose (adoptedBy; none for its window's last tab),
// then a loaded tab's browsers (and permanentKeys) swapped, or a pending
// tab's state copied into the new tab, which keeps its own key. What this
// control keeps for the tab follows it once the move is settled: also when
// anything names tabs before the task after the move (a lookup asked in the
// same task, the next move's), never a new id for a moved tab, never an id
// twice, never one on a tab a refused move removed.
test('tab ids across moves to another window made in the app (adoptTab) with lookups in between: each lazy tab moved keeps its id at once, looked up before each move or not, its window\'s last one too and moved on again in the same task; loaded tabs keep theirs, their document and the navigation in progress; named during the move it is the tab it was, a refused move names nothing new; no id twice, nothing loaded, selected or focused', { timeout: 60000 }, async t => {
  const world = await system(t, { setup: ff => { ff.open({ tabs: 1, url: 'https://example.test/m' }); ff.open({ tabs: 1, url: 'https://example.test/o' }); ff.open({ tabs: 1, private: true, url: 'https://example.test/p' }); } });
  const ff = world.env, C = world.native.BesideControl;
  const [main, other, secret] = ff.windows;
  const otherId = windowIdOf(world, other);
  const lazyTabs = (n, win = main) => Array.from({ length: n }, (_, i) => ff.addTab(win, `https://example.test/lazy-${ff.adoptions.length}-${i}`, { lazy: true }));
  // Every open tab is named once (a closing one never is).
  const unique = () => {
    const ids = ff.windows.filter(win => !win.closed).flatMap(win => win.gBrowser.tabs).filter(tab => !tab.closing).map(tab => C.tabId(tab));
    assert.equal(new Set(ids).size, ids.length, 'no id twice');
    return ids;
  };
  const named = ids => ids.map(id => C.findTab(id)?.tab ?? null);
  // Each the same (a tab, a key: the very object, never one alike).
  const is = (actual, expected, message = '') => { assert.equal(actual.length, expected.length, message); actual.forEach((item, n) => assert.equal(item, expected[n], `${message} [${n}]`)); };
  const selected = [main, other, secret].map(win => win.gBrowser.selectedTab);
  const untouched = () => {
    is([main, other, secret].map(win => win.gBrowser.selectedTab), selected, 'no selection changed');
    assert.deepEqual([ff.Services.focus.activeWindow, ff.activations], [null, []], 'the app\'s focus stays');
  };
  const reads = ff.lazyReads;

  // Each tab looked up by its id right before its move, from a window
  // listed after the one it moves to: every lookup also names the tabs moved
  // before it (as the window that opened first, there they are seen first).
  const mainId = windowIdOf(world, main), listMain = async () => ok(await run(world, 'tabs.list', ['tabs', 'list', '--window', mainId])).tabs;
  let tabs = lazyTabs(4, other), ids = tabs.map(tab => C.tabId(tab));
  let copies = ids.map(id => main.gBrowser.adoptTab(C.findTab(id).tab, { tabIndex: 1, selectTab: false }));
  assert.ok(copies.every(copy => copy.isConnected && !copy.closing && copy.hasAttribute('pending') && !copy.linkedPanel && copy.permanentKey !== tabs[0].permanentKey));
  assert.ok(tabs.every(tab => !tab.isConnected));
  await settle();
  is(named(ids), copies, 'each id names its moved tab');
  let rows = await listMain();
  is(rows.map(row => row.id), [rows[0].id, ...[...ids].reverse()]);
  assert.ok(rows.slice(1).every(row => row.pending === true && row.windowId === mainId && row.document === null));
  unique();
  // Named in the same task as the moves, right after them.
  tabs = lazyTabs(3, other); ids = tabs.map(tab => C.tabId(tab));
  copies = ids.map(id => main.gBrowser.adoptTab(C.findTab(id).tab, { tabIndex: 1, selectTab: false }));
  is(named(ids), copies, 'each id names its moved tab in the same task');
  unique();
  await settle();
  is(named(ids), copies);
  // The same moves without a lookup in between (every tab found first).
  tabs = lazyTabs(3, other); ids = tabs.map(tab => C.tabId(tab));
  const found = ids.map(id => C.findTab(id).tab);
  copies = found.map(tab => main.gBrowser.adoptTab(tab, { tabIndex: 1, selectTab: false }));
  await settle();
  is(named(ids), copies);
  rows = await listMain();
  is(rows.slice(1, 4).map(row => row.id), [...ids].reverse());
  assert.equal(rows.length, 1 + 4 + 3 + 3);
  unique();
  assert.equal(ff.lazyReads, reads, 'nothing is loaded');
  untouched();

  // Loaded tabs between lazy ones: their browsers (and keys) are swapped;
  // each keeps its id and document, and a navigation in progress is
  // followed in the tab's new window to its end.
  ff.manual = true;
  const b = ff.addTab(main, 'https://example.test/b'), c = ff.addTab(main, 'https://example.test/c'), [lazy] = lazyTabs(1);
  const mixed = [b, lazy, c].map(tab => C.tabId(tab)), keys = [b.permanentKey, c.permanentKey];
  const documents = await Promise.all([b, c].map(tab => listed(world, C.tabId(tab)).then(row => row.document)));
  const pending = run(world, 'tabs.navigate', ['tabs', 'navigate', mixed[0], 'https://example.test/next', '--wait', 'load', '--timeout', '10s']);
  await until(() => b.state.loads.length === 1); await settle();
  b.web.start('https://example.test/next'); await settle();
  copies = mixed.map(id => other.gBrowser.adoptTab(C.findTab(id).tab, { tabIndex: 1, selectTab: false }));
  is(named(mixed), copies);
  is([copies[0].permanentKey, copies[2].permanentKey], keys, 'the loaded tabs\' keys moved with their browsers');
  assert.notEqual(copies[1].permanentKey, lazy.permanentKey);
  unique();
  await settle();
  is(named(mixed), copies);
  const [rowB, rowC] = await Promise.all([mixed[0], mixed[2]].map(id => listed(world, id)));
  is([rowB.windowId, rowB.document, rowB.navigation.state, rowC.windowId, rowC.document], [otherId, documents[0], 'started', otherId, documents[1]]);
  copies[0].web.commit('https://example.test/next'); await settle();
  copies[0].web.stop('https://example.test/next');
  const done = ok(await pending);
  is([done.reached, done.tab.id, done.tab.windowId, done.tab.url], ['loaded', mixed[0], otherId, 'https://example.test/next']);
  ff.manual = false;

  // Named during the move. In its TabOpen the tab that opens is not the
  // moved one yet (the move may still be refused): the id names the tab
  // being moved, the new tab gets one of its own, which names nothing once
  // the move is done. In the old tab's TabClose (the move is done; a
  // loaded tab's browsers are swapped after it) the id names the new tab.
  for (const loaded of [false, true]) {
    const tab = loaded ? ff.addTab(main, 'https://example.test/during') : lazyTabs(1)[0], id = C.tabId(tab), seen = {};
    const opened = event => { if (event.detail?.adoptedTab !== tab) return; seen.open = C.findTab(id)?.tab; seen.own = C.tabId(event.target); };
    const closed = event => { if (event.target !== tab || !event.detail?.adoptedBy) return; seen.close = C.findTab(id)?.tab; seen.by = event.detail.adoptedBy; seen.byId = C.tabId(event.detail.adoptedBy); };
    other.gBrowser.tabContainer.addEventListener('TabOpen', opened);
    main.gBrowser.tabContainer.addEventListener('TabClose', closed);
    const copy = other.gBrowser.adoptTab(tab, { tabIndex: 1, selectTab: false });
    other.gBrowser.tabContainer.removeEventListener('TabOpen', opened);
    main.gBrowser.tabContainer.removeEventListener('TabClose', closed);
    assert.equal(seen.open, tab, `${loaded}: the tab being moved in its TabOpen`);
    assert.notEqual(seen.own, id);
    is([seen.close, seen.by, seen.byId], [copy, copy, id], `${loaded}: the new tab in the TabClose`);
    is([C.tabId(copy), C.findTab(id)?.tab, C.findTab(seen.own)], [id, copy, null]);
    unique();
    await settle();
    is([C.tabId(copy), C.findTab(id)?.tab, C.findTab(seen.own)], [id, copy, null]);
  }

  // A refused move (private and normal windows do not mix): the new tab is
  // removed; the id stays the tab's where it was, named also in between.
  {
    const [tab] = lazyTabs(1), id = C.tabId(tab);
    let during = null;
    const opened = event => { if (event.detail?.adoptedTab === tab) during = C.findTab(id)?.tab; };
    secret.gBrowser.tabContainer.addEventListener('TabOpen', opened);
    assert.equal(secret.gBrowser.adoptTab(C.findTab(id).tab, { tabIndex: 0 }), null);
    secret.gBrowser.tabContainer.removeEventListener('TabOpen', opened);
    is([during, C.findTab(id)?.tab, C.findTab(id)?.win, tab.isConnected], [tab, tab, main, true]);
    unique();
    await settle();
    assert.equal(C.findTab(id)?.tab, tab);
    assert.equal((await listed(world, id)).windowId, windowIdOf(world, main));
  }
  // A loaded tab's refused move, its navigation in progress: that stays the
  // tab's (kept with its own key), followed to its end there.
  {
    ff.manual = true;
    const tab = ff.addTab(main, 'https://example.test/refused'), id = C.tabId(tab), key = tab.permanentKey;
    const pending = run(world, 'tabs.navigate', ['tabs', 'navigate', id, 'https://example.test/stays', '--wait', 'load', '--timeout', '10s']);
    await until(() => tab.state.loads.length === 1); await settle();
    tab.web.start('https://example.test/stays'); await settle();
    assert.equal(secret.gBrowser.adoptTab(C.findTab(id).tab, { tabIndex: 0 }), null);
    await settle();
    is([C.findTab(id)?.tab, tab.permanentKey, C.navigations.get(key)?.key], [tab, key, key]);
    tab.web.commit('https://example.test/stays'); await settle();
    tab.web.stop('https://example.test/stays');
    const done = ok(await pending);
    is([done.reached, done.tab.id, done.tab.windowId], ['loaded', id, windowIdOf(world, main)]);
    ff.manual = false;
    unique();
  }

  // A window's last tab (no TabClose; its window closes with the move),
  // lazy or loaded, looked up right after; then moved on again, in the same
  // task, with and without a lookup in between.
  for (const loaded of [false, true]) {
    const lone = ff.open({ tabs: 1, url: 'https://example.test/lone' });
    await settle();
    let tab = lone.gBrowser.tabs[0];
    if (!loaded) { [tab] = lazyTabs(1, lone); ff.closeTab(lone, lone.gBrowser.tabs[0]); }
    const id = C.tabId(tab), document = loaded ? (await listed(world, id)).document : null;
    is(lone.gBrowser.tabs, [tab]);
    const copy = other.gBrowser.adoptTab(C.findTab(id).tab, { tabIndex: 0, selectTab: false });
    is([lone.closed, C.findTab(id)?.tab, C.findTab(id)?.win], [true, copy, other], `${loaded}: its window's last tab`);
    unique();
    const back = main.gBrowser.adoptTab(C.findTab(id).tab, { tabIndex: 1, selectTab: false });
    assert.equal(C.findTab(id)?.tab, back);
    const again = other.gBrowser.adoptTab(back, { tabIndex: 0, selectTab: false });
    const onward = main.gBrowser.adoptTab(again, { tabIndex: 1, selectTab: false });
    is([C.findTab(id)?.tab, C.findTab(id)?.win], [onward, main], `${loaded}: moved on again`);
    unique();
    await settle();
    const row = await listed(world, id);
    is([row.windowId, row.pending, row.document], [windowIdOf(world, main), !loaded, document]);
    assert.ok(!ok(await run(world, 'windows.list', ['windows', 'list'])).windows.some(item => item.id === windowIdOf(world, lone)));
  }
  // A lazy last tab moved, its new tab moved on at once (nothing named in between).
  {
    const lone = ff.open({ tabs: 1, url: 'https://example.test/lone' });
    await settle();
    const [tab] = lazyTabs(1, lone);
    ff.closeTab(lone, lone.gBrowser.tabs[0]);
    const id = C.tabId(tab);
    const onward = main.gBrowser.adoptTab(other.gBrowser.adoptTab(tab, { tabIndex: 0, selectTab: false }), { tabIndex: 1, selectTab: false });
    is([lone.closed, C.findTab(id)?.tab], [true, onward]);
    unique();
  }
  assert.equal(ff.lazyReads, reads, 'nothing is loaded');
  untouched();
  // What is left to settle after the moves: nothing.
  const left = ff.windows.filter(win => !win.closed).flatMap(win => win.gBrowser.tabs).filter(tab => C.adoptions.has(tab));
  is(left, []);
});

// The large group close's split (lazy tabs moved while the window's prompt
// asks, each looked up by its id right before its move, as in the app): the
// tabs it reports moved are the ones alive in the other window, by those ids.
test('groups remove --mode close with lazy tabs moved to another window while its prompt asks, each looked up right before its move: partial, and every id it reports moved names a tab alive there (also inspect and the same requestId); none of them closed', { timeout: 60000 }, async t => {
  const world = await system(t, { setup: ff => { ff.open({ tabs: 1 }); ff.open({ tabs: 1 }); } });
  // The window they move to opened first: a lookup sees the tabs moved there first.
  const ff = world.env, C = world.native.BesideControl, [other, win] = ff.windows;
  const lazies = Array.from({ length: 8 }, (_, i) => ff.addTab(win, `https://example.test/g-${i}`, { lazy: true }));
  const guarded = ff.addTab(win, 'http://127.0.0.1:8000/unload');
  guarded.beforeunload = true;
  const group = ff.groups.open(win, [...win.gBrowser.tabs]);
  const [row] = await groupsOf(world, win);
  const ids = membersOf(world, group), away = lazies.slice(0, 5).map(tab => C.tabId(tab));
  let seen = 0;
  ff.beforeunloadAnswer = () => { if (++seen === 2) { ff.beforeunloadAnswer = null; for (const id of away) other.gBrowser.adoptTab(C.findTab(id).tab, { tabIndex: 0, selectTab: false }); } };
  const first = await run(world, 'groups.remove', ['groups', 'remove', row.id, '--mode', 'close', '--timeout', '20s', '--request-id', 'g3-lazy']);
  const error = failed(first, 'outcome_unknown');
  const closed = ids.filter(id => !away.includes(id));
  assert.deepEqual([error.details.reason, error.details.counts, error.details.truncated, error.details.moved, error.details.closed],
    ['partial', { closed: closed.length, moved: 5, open: 0 }, false, away, closed]);
  const rows = ok(await run(world, 'tabs.list', ['tabs', 'list', '--window', windowIdOf(world, other)])).tabs;
  for (const id of error.details.moved) {
    const now = C.findTab(id);
    assert.ok(now && now.win === other && !now.tab.closing && now.tab.hasAttribute('pending'), id);
    assert.ok(rows.some(item => item.id === id && item.pending === true), id);
  }
  assert.deepEqual(closed.map(id => C.findTab(id)), closed.map(() => null));
  assert.equal(win.closed, true);
  assert.deepEqual(ok(await run(world, 'operations.inspect', ['operations', 'inspect', error.details.operation.id])).operation, error.details.operation);
  assert.deepEqual(await run(world, 'groups.remove', ['groups', 'remove', row.id, '--mode', 'close', '--timeout', '20s', '--request-id', 'g3-lazy']), first);
  assert.ok(error.details.moved.every(id => C.findTab(id)?.win === other));
});
