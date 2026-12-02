import { handleDefaultBrowser } from 'resource:///modules/BesideApp.sys.mjs';
import { handlePageDialog } from 'resource:///modules/BesideDialog.sys.mjs';
import { handleUI } from 'resource:///modules/BesideUI.sys.mjs';
import { handleTranslate } from 'resource:///modules/BesideTranslate.sys.mjs';
import { handleReader } from 'resource:///modules/BesideReader.sys.mjs';
import { handleSiteData } from 'resource:///modules/BesideSiteData.sys.mjs';
// Parent-process control adapter. Answers only the conversation service's
// `control-*` requests on the private pipe (Beside.sys.mjs); pages, the panel
// and the AI tools cannot reach it. Reads: identity, windows, tabs, and window
// events after the service asks for them (control-watch). Effects: the quit of
// an app.quit operation (control-quit), run like the Dock menu's Quit, with its
// steps reported as quit.progress lines; windows and tabs opened, focused,
// selected, navigated, moved back or forward in its history, reloaded,
// moved, duplicated, pinned and muted the way Firefox's own commands do it
// (one tab, never the multiselection); a window resized, moved, minimized,
// maximized, restored or made fullscreen as its window menu and View menu do; a window's closed tabs listed and one
// reopened as History > Recently Closed Tabs does (SessionStore); a window's tab
// groups listed, made, renamed, recolored, collapsed, given or relieved of
// tabs and ungrouped as the tab menu and the group editor do; and the closes
// of window.close/tab.close/group.close operations (control-close), run
// through Firefox's close path one at a time, reported as close.progress lines.
//
// This is the user's direct control (an authenticated CLI), apart from the AI's
// page access in BesidePages: it never widens what a conversation's task may
// touch. Task tabs and task groups are only labelled, never changed here. The
// one read of page content, page text and page snapshot of a tab named by its
// id (control-page-text, control-page-snapshot), is BesidePages' (controlRead):
// here only the tab is found and refused when it is not loaded or not a web
// page; nothing of its content is kept, logged or sent as an event.
//
// Window events are metadata only: window id, private flag, tab count and size
// state. No URL, title, page content or focus. They live in this process only
// until written to the pipe; nothing is stored, private windows included.
//
// Everything Beside writes to the service's stdin goes through one PipeWriter,
// in call order, so a control answer and the events around it reach the
// service in the order they were produced (the service's snapshot cursor
// depends on it).
import { PrivateBrowsingUtils } from 'resource://gre/modules/PrivateBrowsingUtils.sys.mjs';
import { setTimeout, clearTimeout } from 'resource://gre/modules/Timer.sys.mjs';
import { BrowserWindowTracker } from 'resource:///modules/BrowserWindowTracker.sys.mjs';
import { BesidePages } from 'resource:///modules/BesidePages.sys.mjs';
import { BesideFind } from 'resource:///modules/BesideFind.sys.mjs';
import { handleHistory } from 'resource:///modules/BesideHistory.sys.mjs';
import { handlePermissions } from 'resource:///modules/BesidePermissions.sys.mjs';
import { handleBookmarks } from 'resource:///modules/BesideBookmarks.sys.mjs';
import { requestPagePrint, savePageText } from 'resource:///modules/BesidePageFiles.sys.mjs';
import { savePDF } from 'resource:///modules/BesidePDF.sys.mjs';
import { saveScreenshot } from 'resource:///modules/BesideScreenshot.sys.mjs';
import { handleExtensions, handleLocalExtensionInstall } from 'resource:///modules/BesideExtensions.sys.mjs';
import { handleContainers } from 'resource:///modules/BesideContainers.sys.mjs';
import { createDownloadsControl } from 'resource:///modules/BesideDownloads.sys.mjs';
import { handleSettings, handleSearchEngines, handleNetwork } from 'resource:///modules/BesideSettings.sys.mjs';
import { handlePasswords, handlePasswordUI } from 'resource:///modules/BesidePasswords.sys.mjs';
import { handleExtensionOptions } from 'resource:///modules/BesideExtensionOptions.sys.mjs';
import { SitePermissions } from 'resource:///modules/SitePermissions.sys.mjs';
import { SessionStore } from 'moz-src:///browser/components/sessionstore/SessionStore.sys.mjs';

const PROFILE_PREF = 'beside.control.profileId';
const STATES = { 1: 'maximized', 2: 'minimized', 3: 'normal', 4: 'fullscreen' };
const hex = () => Services.uuid.generateUUID().toString().replace(/[{}-]/g, '');
// Changes of one window within this long after the first unreported one are
// sent as one window.changed that counts them (`changes`).
const COALESCE_MS = 100;
// Event lines queued or being written at once; beyond either limit an event is
// dropped, counted, and reported as one events.lost line in its place.
export const PIPE_EVENT_LIMITS = { events: 256, bytes: 64 * 1024 };
// One control-event line the service takes: its UTF-8 bytes without the
// newline (src/browser-bridge.mjs CONTROL_EVENT_LIMIT); a longer one is lost.
export const CONTROL_EVENT_BYTES = 4096;
const CLOSE_FATES = ['closed', 'moved', 'open'];
// What a group close's final step says of the tabs it began with, within one
// control-event line: { closed, moved, open } tab ids, counts (how many of each,
// always whole) and truncated. Every id when the line fits; otherwise as many
// as fit, taken in turn (moved, open, closed; each in the group's order), and
// truncated true (then at least one list is shorter than its count). null when
// not even the counts fit. A group in Firefox has no size bound of its own.
export const closeTabsWithin = (event, members, limit = CONTROL_EVENT_BYTES) => {
  const encoder = new TextEncoder(), bytes = value => encoder.encode(JSON.stringify(value)).byteLength;
  const size = tabs => bytes({ type: 'control-event', event: { ...event, tabs } });
  const counts = { closed: members.closed.length, moved: members.moved.length, open: members.open.length };
  const whole = { closed: [...members.closed], moved: [...members.moved], open: [...members.open], counts, truncated: false };
  if (size(whole) <= limit) return whole;
  const tabs = { closed: [], moved: [], open: [], counts, truncated: true };
  let room = limit - size(tabs), last = null;
  if (room < 0) return null;
  const active = new Set(['moved', 'open', 'closed'].filter(key => members[key].length));
  while (active.size) {
    for (const key of [...active]) {
      const list = tabs[key], id = members[key][list.length], cost = bytes(id) + (list.length ? 1 : 0);
      if (cost > room) { active.delete(key); continue; }
      list.push(id); room -= cost; last = key;
      if (list.length === counts[key]) active.delete(key);
    }
  }
  // Every id fitted only because `true` is shorter than `false`: one fewer, so that truncated holds.
  if (last && CLOSE_FATES.every(key => tabs[key].length === counts[key])) tabs[last].pop();
  return size(tabs) <= limit ? tabs : null;
};
const TAB_EVENTS = ['TabOpen', 'TabClose'];
const WINDOW_EVENTS = ['sizemodechange', 'fullscreen'];
const sameRow = (a, b) => a.id === b.id && a.private === b.private && a.tabCount === b.tabCount && a.state === b.state;
const OPERATION_ID = /^op_[a-f0-9]{24}_[1-9][0-9]{0,8}$/;
// A dialog (CommonDialog: confirmEx, beforeunload) opened while a quit is asked.
const PROMPT_TOPIC = 'common-dialog-loaded';
const PROMPT_REPORTS = 8;
// A tabs list answer stops before this many bytes of rows (truncated): one pipe
// line stays far below the service's 512 KiB, one control frame below 1 MiB.
export const TABS_LIST_BYTES = 384 * 1024;
const TAB_URL = 2048, TAB_TITLE = 200, TAB_ROWS = 4096;
// windows open waits this long for the new window's delayed startup; windows
// focus this long to see the window focused; a close this long for a window
// that was let go but has not closed yet.
const OPEN_WAIT = 10000, FOCUS_WAIT = 2000, CLOSE_WAIT = 5000;
// windows resize: a new frame is answered once the window shows the bounds
// asked, or keeps the same bounds this long (the OS kept a minimum size or
// moved it), at most GEOMETRY_WAIT, never while it still moves then; a size
// state (minimize, maximize, restore) and windows fullscreen wait at most
// STATE_WAIT for Firefox to report the state reached (the macOS animations
// are asynchronous), a size state also for its frame to keep still that long
// (a zoom's frame goes on moving after the state, below).
const GEOMETRY_WAIT = 2000, GEOMETRY_STILL = 200, STATE_WAIT = 10000;
const GEOMETRY = ['x', 'y', 'width', 'height'];
const GEOMETRY_RANGE = { x: [-100000, 100000], y: [-100000, 100000], width: [1, 100000], height: [1, 100000] };
// window.minimize/maximize/restore (nsGlobalWindowInner: the widget's SetSizeMode).
const SIZE_STATES = { minimized: 'minimize', maximized: 'maximize', normal: 'restore' };
const CLOSE_QUEUE = 32;
const CLOSE_KINDS = ['window.close', 'tab.close', 'group.close'];
const INTERNAL_SCHEMES = new Set(['about', 'chrome', 'resource', 'moz-extension', 'view-source', 'jar', 'moz-icon', 'moz-src', 'moz-page-thumb']);
// Documents Firefox shows in place of a page it could not or would not load.
const ERROR_PAGE = /^about:(neterror|certerror|blocked|httpsonlyerror|tabcrashed)\b/;
// What a tab row's (or a closed tab's) page is: from its URL, and a shown error page's document.
const pageKind = (spec, scheme, documentURI = '') => ERROR_PAGE.test(documentURI) ? 'error' : scheme === 'http' || scheme === 'https' ? 'web'
  : spec === 'about:blank' ? 'blank' : scheme === 'file' ? 'file' : INTERNAL_SCHEMES.has(scheme) ? 'internal' : 'other';
// A navigation asked for by tabs open/navigate ends in one of these. After
// its load stopped without a document of its own, or failed before its error
// page, another navigation seen within NAVIGATION_GRACE still names what
// replaced it.
const NAVIGATION_FINAL = new Set(['loaded', 'superseded', 'stopped', 'declined', 'unknown']);
const NAVIGATION_GRACE = 2000;
const NAVIGATION_MASK = () => Ci.nsIWebProgress.NOTIFY_STATE_WINDOW | Ci.nsIWebProgress.NOTIFY_STATE_NETWORK | Ci.nsIWebProgress.NOTIFY_LOCATION;
// PromptParent's dialog events, on the browser of the tab they are over; they
// bubble to its window. The open one says whether it is a beforeunload prompt.
const DIALOG_EVENTS = ['DOMWillOpenModalDialog', 'DOMModalDialogClosed'];
// tabs duplicate waits this long for SessionStore to start restoring the copy.
const DUPLICATE_WAIT = 5000;
// tabs closed lists at most this many entries (and TABS_LIST_BYTES); refs kept
// in memory at most, for all windows (the least recently listed go first);
// tabs reopen waits this long for SessionStore to start restoring the
// reopened tab.
const CLOSED_ROWS = 256, REOPEN_WAIT = 5000;
export const CLOSED_REFS = 4096;
// groups list answers at most this many groups (and TABS_LIST_BYTES), each
// with at most GROUP_MEMBERS tab ids; a label is read and set up to
// GROUP_LABEL characters; one request names at most GROUP_TABS tabs.
const GROUP_ROWS = 256, GROUP_MEMBERS = 1024, GROUP_LABEL = 200, GROUP_TABS = 256;
// Firefox 157's group colors (tabgroup-menu.js MozTabbrowserTabGroupMenu.COLORS).
const GROUP_COLORS = ['blue', 'purple', 'cyan', 'orange', 'yellow', 'pink', 'green', 'gray', 'red'];
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/g;
// The back button skips the entries a person never interacted with
// (nsSHistory::CanGoBackFromEntryAtIndex, CanonicalBrowsingContext::HistoryGo;
// on in Firefox 157). MozBrowser.goBack/goForward pass it as
// requireUserInteraction (BrowserUtils.navigationRequireUserInteraction).
const HISTORY_PREF = 'browser.navigation.requireUserInteraction';
// A back, forward or reload that Firefox did not act on is stopped
// (no_effect), not left requested. "Did not act" means two checks this far
// apart found no load, document, dialog or pending history traversal.
const HISTORY_IDLE = 2000;
// BrowserCommands.reloadSkipCache (kSkipCacheFlags): Shift+Reload.
const SKIP_CACHE = () => Ci.nsIWebNavigation.LOAD_FLAGS_BYPASS_PROXY | Ci.nsIWebNavigation.LOAD_FLAGS_BYPASS_CACHE;
// The request a web progress notification is about: the channel's original
// URI, which Firefox keeps across the redirects of one load.
const originOf = request => {
  try { return request ? request.QueryInterface(Ci.nsIChannel).originalURI ?? null : null; } catch { return null; }
};
// A URI names the asked-for target: the same URI, or (for a target with a
// fragment) the same URI without it, as a channel may carry it.
const sameTarget = (uri, wanted) => {
  try { return Boolean(uri) && (uri.equals(wanted) || (wanted.hasRef && !uri.hasRef && uri.equalsExceptRef(wanted))); } catch { return false; }
};

// One pipe's writes, one at a time and in call order: each starts after the
// previous write's Promise (Subprocess OutputPipe.write) has settled, so at
// most one write is unfinished. Nothing waits synchronously.
//
// Answers (send) are always queued while open; the service bounds them (32
// requests in flight, each line at most 512 KiB). Events (event) count against
// PIPE_EVENT_LIMITS until their write completes; one that does not fit is
// dropped and counted, and the count is written as one events.lost line before
// the next line that is queued, or as soon as there is room. close() drops
// what is still queued; a write in progress cannot be taken back, but its late
// completion or failure changes nothing in this writer, and a new pipe gets a
// new writer.
export class PipeWriter {
  constructor(write, limits = PIPE_EVENT_LIMITS) {
    this.output = write;
    this.limits = { ...PIPE_EVENT_LIMITS, ...limits };
    this.encoder = new TextEncoder();
    this.queue = [];
    this.writing = null;
    this.events = 0; this.eventBytes = 0; this.bytes = 0;
    this.lost = 0;
    this.closed = false;
    this.failed = false;
    this.idle = [];
  }

  // Lines and bytes queued or being written; the event part of them; dropped events not yet reported.
  get pending() {
    return { lines: this.queue.length + (this.writing ? 1 : 0), bytes: this.bytes, events: this.events, eventBytes: this.eventBytes, lost: this.lost };
  }

  send(message) {
    if (this.closed) return false;
    this.report();
    this.push(this.encode(message), false);
    return true;
  }

  event(event) {
    if (this.closed) return false;
    const data = this.encode({ type: 'control-event', event });
    if (this.lost && !this.report(data.byteLength)) { this.lost++; return false; }
    if (!this.fits(1, data.byteLength)) { this.lost++; return false; }
    this.push(data, true);
    return true;
  }

  encode(message) { return this.encoder.encode(JSON.stringify(message) + '\n'); }

  fits(lines, bytes) {
    return this.events + lines <= this.limits.events && this.eventBytes + bytes <= this.limits.bytes;
  }

  // Queues the events.lost line for what was dropped. Before an answer it is
  // queued even past the limits (one short line per answer, so still bounded);
  // otherwise only when it fits together with `next` bytes of the event after it.
  report(next = null) {
    if (!this.lost) return true;
    const data = this.encode({ type: 'control-event', event: { name: 'events.lost', count: this.lost } });
    if (next !== null && !this.fits(2, data.byteLength + next)) return false;
    this.lost = 0;
    this.push(data, true);
    return true;
  }

  push(data, isEvent) {
    const bytes = data.byteLength;
    this.queue.push({ data, bytes, isEvent });
    this.bytes += bytes;
    if (isEvent) { this.events++; this.eventBytes += bytes; }
    if (!this.writing) this.next();
  }

  next() {
    const item = this.queue.shift();
    if (!item) {
      for (const resolve of this.idle.splice(0)) resolve(true);
      return;
    }
    let written;
    try { written = Promise.resolve(this.output(item.data)); } catch (error) { written = Promise.reject(error); }
    this.writing = written.then(() => this.done(item), () => { this.failed = true; this.done(item); });
  }

  done(item) {
    if (this.closed) { this.writing = null; return; }
    this.bytes -= item.bytes;
    if (item.isEvent) { this.events--; this.eventBytes -= item.bytes; }
    // The pipe failed: the reader is gone. Nothing more is written.
    if (this.failed) { this.writing = null; this.close(); return; }
    // Anything still queued was queued before the drop, so the report goes
    // after it. `writing` is still set here, so this only queues it.
    if (this.lost) this.report(0);
    this.writing = null;
    this.next();
  }

  // Resolves true once everything queued has been written, false after `ms`
  // or when the writer closes first. Never blocks the thread.
  drain(ms) {
    if (this.closed) return Promise.resolve(!this.writing && !this.queue.length && !this.failed);
    if (!this.writing && !this.queue.length) return Promise.resolve(true);
    return new Promise(resolve => {
      const timer = setTimeout(() => finish(false), ms);
      const finish = value => {
        clearTimeout(timer);
        const index = this.idle.indexOf(finish);
        if (index >= 0) this.idle.splice(index, 1);
        resolve(value);
      };
      this.idle.push(finish);
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.queue = [];
    this.lost = 0;
    this.events = this.eventBytes = this.bytes = 0;
    for (const resolve of this.idle.splice(0)) resolve(false);
  }
}

export const BesideControl = {
  // Window ids are random per window, so an id from before a restart never
  // names a different window. They are not the panel's window contexts.
  ids: new WeakMap(),
  // The service pipe's PipeWriter; set while Beside reads that pipe.
  writer: null,
  // window -> { row, changes, timer, listener, unload } while the service watches.
  watching: null,
  // The quit an app.quit operation asked for, until it ends: { id, started, prompts, granted }.
  quitting: null,

  // A random id kept in this profile's prefs: stable across restarts and
  // distinct between profiles, without exposing the profile path.
  profileId() {
    let id = Services.prefs.getStringPref(PROFILE_PREF, '');
    if (!/^[a-f0-9]{32}$/.test(id)) {
      id = hex();
      Services.prefs.setStringPref(PROFILE_PREF, id);
    }
    return id;
  },

  profileName() {
    try {
      return Cc['@mozilla.org/toolkit/profile-service;1'].getService(Ci.nsIToolkitProfileService).currentProfile?.name || null;
    } catch {
      return null; // A profile opened by path (-profile) has no profiles.ini entry.
    }
  },

  windowId(win) {
    let id = this.ids.get(win);
    if (!id) {
      id = 'w' + hex().slice(0, 16);
      this.ids.set(win, id);
    }
    return id;
  },

  // A tab that is closing (TabClose has fired, removal may still animate) no longer counts.
  tabCount(win) {
    let count = 0;
    for (const tab of win.gBrowser.tabs) if (!tab.closing) count++;
    return count;
  },

  row(win) {
    return { id: this.windowId(win), private: PrivateBrowsingUtils.isWindowPrivate(win), tabCount: this.tabCount(win),
      state: STATES[win.windowState] || 'normal' };
  },

  windows() {
    return [...this.liveWindows()].slice(0, 256).map(win => this.windowRow(win));
  },

  // Browser windows that finished starting and are not closed: the ones a
  // command can name. Others (opening, closing) are not listed anywhere.
  *liveWindows() {
    for (const win of Services.wm.getEnumerator('navigator:browser')) {
      if (!win.closed && win.gBrowserInit?.delayedStartupFinished) yield win;
    }
  },

  // bounds, fullScreen and pageFullscreen are for answers only, never events.
  windowRow(win) {
    return { ...this.row(win), focused: Services.focus.activeWindow === win, lastFocused: Services.wm.getMostRecentWindow('navigator:browser') === win,
      bounds: this.bounds(win), fullScreen: win.fullScreen === true, pageFullscreen: Boolean(win.document?.fullscreenElement) };
  },

  // The window's outer frame (title bar and toolbars included, not the page's
  // area) as Firefox gives it to chrome: screenX/screenY, outerWidth/
  // outerHeight in CSS pixels of the desktop (nsGlobalWindowOuter GetScreenXY
  // and GetOuterSize: the widget's screen bounds over its CSS scale). On macOS
  // these are points, from the primary screen's top left; a screen left of or
  // above it has negative coordinates.
  bounds(win) {
    return { x: Math.round(win.screenX), y: Math.round(win.screenY), width: Math.round(win.outerWidth), height: Math.round(win.outerHeight) };
  },

  // Beside.readCommands: the pipe is readable, events may be written to it.
  connect(writer) {
    this.disconnect();
    this.writer = writer;
    this.downloads = createDownloadsControl();
    this.downloadRequests = new Map();
  },

  // The pipe is closing (or `writer`'s pipe, when given: a later pipe's writer
  // is left alone). Listeners go; changes not yet reported are queued first.
  // The writer itself belongs to Beside, which drains and closes it.
  disconnect(writer = this.writer) {
    if (writer !== this.writer) return;
    for (const request of this.downloadRequests?.values() || []) request.abort();
    this.downloadRequests?.clear();
    this.downloads?.dispose();
    this.downloads = null;
    for (const wait of BesidePages.controlWaits?.values() || []) wait.finish({ error: Services.startup.shuttingDown ? 'stopping' : 'cancelled' });
    this.unwatch();
    // Nobody is left to follow a quit or close that has not started: it is dropped.
    if (this.quitting && !this.quitting.started) this.quitting = null;
    this.closes = [];
    this.writer = null;
  },

  // Listeners on the existing finished windows (no event for them: the
  // service's snapshot lists them) and on every window that finishes later.
  watch() {
    if (!this.writer) throw new Error('No control pipe');
    if (this.watching) return;
    this.watching = new Map();
    Services.obs.addObserver(this, 'browser-delayed-startup-finished');
    for (const win of Services.wm.getEnumerator('navigator:browser')) {
      if (!win.closed && win.gBrowserInit?.delayedStartupFinished) this.track(win, false);
    }
  },

  unwatch() {
    if (!this.watching) return;
    Services.obs.removeObserver(this, 'browser-delayed-startup-finished');
    for (const win of [...this.watching.keys()]) this.untrack(win, false);
    this.watching = null;
  },

  observe(win, topic) {
    if (topic === 'browser-delayed-startup-finished' && this.watching) this.track(win, true);
  },

  track(win, announce) {
    if (this.watching.has(win) || win.closed) return;
    // adoptTab (a tab dragged or moved to another window) opens the adopting
    // tab with a TabOpen naming the tab it adopts (detail.adoptedTab), then
    // fires the old tab's TabClose naming the adopting one (adoptedBy), except
    // for its window's last tab: that window closes without it
    // (#beginRemoveTab returns before the TabClose when closeWindow and
    // adoptedByTab, Firefox 157). Either hands the adopting tab what this
    // control keeps for the tab.
    const listener = event => {
      if (event?.type === 'TabOpen' && event.detail?.adoptedTab && event.target) this.adopting(event.detail.adoptedTab, event.target, win);
      if (event?.type === 'TabClose' && event.detail?.adoptedBy && event.target) this.adopted(event.target, event.detail.adoptedBy);
      this.changed(win);
    };
    const entry = { row: this.row(win), changes: 0, timer: null, listener, unload: () => this.untrack(win, true) };
    for (const type of TAB_EVENTS) win.gBrowser.tabContainer.addEventListener(type, entry.listener);
    for (const type of WINDOW_EVENTS) win.addEventListener(type, entry.listener);
    win.addEventListener('unload', entry.unload, { once: true });
    this.watching.set(win, entry);
    if (announce) this.emit({ name: 'window.opened', window: entry.row });
  },

  changed(win) {
    const entry = this.watching?.get(win);
    if (!entry || win.closed) return;
    const row = this.row(win);
    if (sameRow(row, entry.row)) return;
    entry.row = row;
    entry.changes++;
    entry.timer ||= setTimeout(() => this.report(win), COALESCE_MS);
  },

  report(win) {
    const entry = this.watching?.get(win);
    if (!entry) return;
    clearTimeout(entry.timer);
    entry.timer = null;
    if (!entry.changes) return;
    this.emit({ name: 'window.changed', window: entry.row, changes: entry.changes });
    entry.changes = 0;
  },

  // Changes not yet reported are sent before the window's close.
  untrack(win, announce) {
    const entry = this.watching?.get(win);
    if (!entry) return;
    this.report(win);
    try {
      for (const type of TAB_EVENTS) win.gBrowser?.tabContainer?.removeEventListener(type, entry.listener);
      for (const type of WINDOW_EVENTS) win.removeEventListener(type, entry.listener);
      win.removeEventListener('unload', entry.unload);
    } catch { /* a window being torn down */ }
    this.watching.delete(win);
    if (announce) this.emit({ name: 'window.closed', window: { id: entry.row.id, private: entry.row.private } });
  },

  emit(event) {
    this.writer?.event(event);
  },

  // The snapshot barrier. Every finished window is tracked (an untracked one
  // is announced), and every change not yet reported, or not yet seen by a
  // listener, is queued now. The snapshot computed right after this, and
  // written right after these events, is then never followed by an older value.
  settle() {
    if (!this.watching) return;
    for (const win of Services.wm.getEnumerator('navigator:browser')) {
      if (!win.closed && win.gBrowserInit?.delayedStartupFinished) this.track(win, true);
    }
    for (const win of [...this.watching.keys()]) {
      // Closed but not yet unloaded: its last change and its close go before the snapshot that leaves it out.
      if (win.closed) { this.untrack(win, true); continue; }
      this.changed(win);
      this.report(win);
    }
  },

  // ── Windows and tabs (direct control) ──────────────────────────────────
  // Tab ids live on the tab's permanentKey, which Firefox moves with a loaded
  // tab when it is dragged to another window (adoptTab ->
  // swapBrowsersAndCloseOther swaps the browsers' permanentKeys). A tab not
  // loaded yet keeps the new tab's own key there (its state is copied, not
  // its browser), so its id is carried over (carry). The id stays the tab's
  // until it closes. A closing tab is never named.
  tabIds: new WeakMap(),
  // Tabs opened to adopt another (adoptTab's TabOpen: adoptedTab, or the old
  // tab's TabClose: adoptedBy) whose move is not settled yet: tab -> { key:
  // the adopted tab's key, from: the adopted tab }. Settled (settleAdoption)
  // whenever such a tab is named or its navigation looked up, and in a task
  // right after the move: a lookup in between (one asked in the same task,
  // another move's) never names a moved tab by a new id, nor keeps it there.
  adoptions: new WeakMap(),
  // Closes asked by window.close/tab.close operations, run one at a time: each
  // can wait in a nested event loop on a dialog, which must end first.
  closes: [],
  closing: null,
  closeScheduled: false,

  // The key what is kept for the tab lives on, once its move (if it adopted
  // another tab) is settled: while a loaded tab's browsers are about to be
  // swapped, the key it gets then.
  keyOf(tab) {
    return this.settleAdoption(tab) ?? (tab.permanentKey || tab);
  },

  tabId(tab) {
    const key = this.keyOf(tab);
    let id = this.tabIds.get(key);
    if (!id) {
      id = 't' + hex().slice(0, 16);
      this.tabIds.set(key, id);
    }
    return id;
  },

  findWindow(id) {
    if (typeof id !== 'string') return null;
    for (const win of this.liveWindows()) if (this.windowId(win) === id) return win;
    return null;
  },

  findTab(id) {
    if (typeof id !== 'string') return null;
    for (const win of this.liveWindows()) {
      for (const tab of win.gBrowser.tabs) if (!tab.closing && this.tabId(tab) === id) return { win, tab };
    }
    return null;
  },

  // The window a tab opens in: the named one, or the only one there is.
  windowFor(id) {
    if (id !== undefined) return this.findWindow(id) ? { win: this.findWindow(id) } : { error: 'window_not_found', window: id };
    const all = [...this.liveWindows()];
    if (!all.length) return { error: 'no_window' };
    if (all.length > 1) return { error: 'ambiguous_window', windows: all.slice(0, 64).map(win => this.windowId(win)) };
    return { win: all[0] };
  },

  // Tabs that a conversation's task opened (BesidePages); they are only labelled.
  aiTabs() {
    const tabs = new Set();
    try { for (const task of BesidePages.tasks.values()) for (const tab of task.tabs.values()) tabs.add(tab); } catch { /* no tasks */ }
    return tabs;
  },

  // A dialog over the tab: beforeunload, alert/confirm, an auth prompt.
  hasDialog(browser) {
    try {
      const box = browser.tabDialogBox;
      return Boolean(box && (box._tabDialogManager?.hasDialogs || box._contentDialogManager?.hasDialogs));
    } catch { return false; }
  },

  // One tab as the CLI sees it. A tab not loaded yet (lazy or waiting for
  // session restore) is read only through properties that do not load it:
  // its webProgress and documentURI would.
  tabRow(win, tab, index, owners = this.aiTabs()) {
    const browser = tab.linkedBrowser;
    const inserted = Boolean(tab.linkedPanel);
    let spec = '', scheme = '', documentURI = '';
    try { spec = browser.currentURI.spec; scheme = browser.currentURI.scheme; } catch { /* no URI yet */ }
    if (inserted) { try { documentURI = browser.documentURI?.spec || ''; } catch { /* none */ } }
    const page = pageKind(spec, scheme, documentURI);
    let document = null;
    if (inserted) { const inner = browser.browsingContext?.currentWindowGlobal?.innerWindowId; if (Number.isSafeInteger(inner) && inner >= 0) document = 'd' + inner; }
    return {
      id: this.tabId(tab), windowId: this.windowId(win), index, selected: win.gBrowser.selectedTab === tab, pinned: tab.pinned === true, hidden: tab.hidden === true,
      private: PrivateBrowsingUtils.isWindowPrivate(win), owner: owners.has(tab) ? 'ai' : 'user', page,
      url: spec.slice(0, TAB_URL), urlTruncated: spec.length > TAB_URL, title: String(tab.label || '').replace(/\s+/g, ' ').trim().slice(0, TAB_TITLE),
      loading: inserted && browser.webProgress?.isLoadingDocument === true, pending: !inserted || tab.hasAttribute('pending'), document,
      dialog: inserted && this.hasDialog(browser), muted: this.mutedOf(tab), navigation: this.navigationRow(tab, document),
      history: inserted ? this.historyOf(browser) : null,
    };
  },

  // What the toolbar's Back and Forward would do for this tab (browser.js
  // UpdateBackForwardCommands: webNavigation.canGoBack/canGoForward, the
  // first after the user-interaction rule). null for a tab not loaded: its
  // lazy browser would load it to answer.
  historyOf(browser) {
    try {
      const back = browser.canGoBack, forward = browser.canGoForward;
      return typeof back === 'boolean' && typeof forward === 'boolean' ? { canGoBack: back, canGoForward: forward } : null;
    } catch { return null; }
  },

  // What the tab's sound indicator shows: its `muted` attribute, which
  // toggleMuteAudio sets for a loaded and a lazy tab alike (a lazy one is not
  // loaded to read it).
  mutedOf(tab) {
    try { return tab.hasAttribute('muted'); } catch { return false; }
  },

  // The tab's row with its current position.
  tabRowOf(win, tab) {
    let index = 0;
    for (const item of win.gBrowser.tabs) { if (item === tab) break; if (!item.closing) index++; }
    return this.tabRow(win, tab, index);
  },

  listTabs({ window, tab } = {}) {
    if (window !== undefined && !this.findWindow(window)) return { error: 'window_not_found', window };
    if (tab !== undefined && !this.findTab(tab)) return { error: 'tab_not_found', tab };
    const owners = this.aiTabs(), encoder = new TextEncoder(), tabs = [];
    let total = 0, bytes = 0, truncated = false;
    for (const win of [...this.liveWindows()].slice(0, 256)) {
      if (window !== undefined && this.windowId(win) !== window) continue;
      let index = 0;
      for (const item of win.gBrowser.tabs) {
        if (item.closing) continue;
        const position = index++;
        if (tab !== undefined && this.tabId(item) !== tab) continue;
        total++;
        if (truncated) continue;
        const row = this.tabRow(win, item, position, owners);
        const size = encoder.encode(JSON.stringify(row)).byteLength + 1;
        if (bytes + size > TABS_LIST_BYTES || tabs.length >= TAB_ROWS) { truncated = true; continue; }
        bytes += size;
        tabs.push(row);
      }
    }
    return { tabs, total, truncated };
  },

  // page text / page snapshot of the one tab named (never the selected one):
  // the document it shows now, read by BesidePages.controlRead. A tab not
  // loaded (lazy, or waiting for session restore) is refused before anything
  // of its browser that would load it is touched; so is a page that is not a
  // web document (page kind blank, internal, file, error, other; Firefox's PDF
  // viewer, whose document's principal is resource://pdf.js). The answer is
  // made in the step that writes it, once the tab is seen still showing that
  // document at that URL; otherwise document_changed, and a snapshot made for
  // it is dropped. Nothing is selected, focused, scrolled or loaded.
  readPage({ tab: id } = {}, snapshot = false) {
    const found = this.findTab(id);
    if (!found) return { error: 'tab_not_found', tab: id };
    const { tab } = found, browser = tab.linkedBrowser;
    if (!tab.linkedPanel || tab.hasAttribute('pending')) return { error: 'page_not_loaded' };
    let spec = '', scheme = '', documentURI = '';
    try { spec = browser.currentURI.spec; scheme = browser.currentURI.scheme; } catch { /* no URI yet */ }
    try { documentURI = browser.documentURI?.spec || ''; } catch { /* none */ }
    const page = pageKind(spec, scheme, documentURI);
    if (page !== 'web') return { error: 'page_unsupported', page };
    const global = browser.browsingContext?.currentWindowGlobal;
    if (!global) return { error: 'page_unavailable' };
    let viewer = false;
    try { viewer = global.documentPrincipal?.schemeIs?.('resource') === true; } catch { /* a content principal */ }
    if (viewer) return { error: 'page_unsupported', page: 'pdf' };
    const current = () => this.findTab(id)?.tab.linkedBrowser ?? null;
    return BesidePages.controlRead({ tab: id, global, url: spec, snapshot, current }).then(finish => () => {
      const result = typeof finish === 'function' ? finish() : finish;
      if (result?.error) return result;
      const now = current();
      if (!now || now.browsingContext?.currentWindowGlobal !== global || now.currentURI?.spec !== spec) {
        if (result.snapshot) BesidePages.dropControlSnapshot(result.snapshot);
        return { error: 'document_changed' };
      }
      let loading = false;
      try { loading = now.webProgress?.isLoadingDocument === true; } catch { /* not loading */ }
      return { ...result, loading };
    });
  },

  permissions(action, params, deadline) {
    return handlePermissions(action, params, deadline, () => {
      const found = this.findTab(params.tab);
      if (!found) return { error: 'tab_not_found', tab: params.tab };
      const { tab, win } = found;
      if (!tab.linkedPanel || tab.hasAttribute('pending')) return { error: 'page_not_loaded' };
      const browser = tab.linkedBrowser, global = browser.browsingContext?.currentWindowGlobal;
      const page = pageKind(browser.currentURI?.spec, browser.currentURI?.scheme, browser.documentURI?.spec);
      if (page !== 'web' || global?.documentPrincipal?.schemeIs?.('resource')) return { error: 'page_unsupported', page: page === 'web' ? 'pdf' : page };
      if (!global) return { error: 'page_unavailable' };
      const principal = browser.contentPrincipal;
      if (!principal || !(principal.schemeIs('http') || principal.schemeIs('https'))) return { error: 'page_unavailable' };
      const origin = new URL(principal.originNoSuffix).origin;
      const alive = () => !Services.startup.shuttingDown && !this.quitting && this.findTab(params.tab)?.tab === tab &&
        tab.linkedPanel && !tab.hasAttribute('pending') && tab.linkedBrowser === browser &&
        browser.browsingContext?.currentWindowGlobal === global && browser.contentPrincipal === principal;
      return { browser, principal, origin, private: PrivateBrowsingUtils.isWindowPrivate(win), alive };
    });
  },

  async pageFile(args = {}) {
    const found = this.findTab(args.tab);
    if (!found) return { error: 'tab_not_found', tab: args.tab };
    const { tab, win } = found;
    if (!tab.linkedPanel || tab.hasAttribute('pending')) return { error: 'page_not_loaded' };
    const browser = tab.linkedBrowser, global = browser.browsingContext?.currentWindowGlobal;
    const url = browser.currentURI?.spec;
    const page = pageKind(url, browser.currentURI?.scheme, browser.documentURI?.spec);
    if (page !== 'web' || global?.documentPrincipal?.schemeIs?.('resource')) return { error: 'page_unsupported', page: page === 'web' ? 'pdf' : page };
    if (!global) return { error: 'page_unavailable' };
    const alive = () => !Services.startup.shuttingDown && !this.quitting && !win.closed && this.findTab(args.tab)?.tab === tab && this.findTab(args.tab)?.win === win &&
      tab.linkedBrowser === browser && browser.browsingContext?.currentWindowGlobal === global && browser.currentURI?.spec === url;
    let watch;
    try { watch = BesidePages.controlWatch(browser.browsingContext, global, url); }
    catch { return { error: 'page_unavailable' }; }
    if (this.pageFileBusy?.has(tab)) { watch.release(); return { error: 'busy' }; }
    this.pageFileBusy ??= new Set(); this.pageFileBusy.add(tab);
    let result;
    try { result = args.action === 'print' ? requestPagePrint(args, { browser, win, alive }) : await savePageText(args, { browser, win, alive, watch }); }
    finally { this.pageFileBusy.delete(tab); if (args.action === 'print') watch.release(); }
    if (result.error) return result;
    if (!alive()) return { error: 'outcome_unknown' };
    return { ...result, tab: args.tab, window: this.windowId(win), document: 'd' + global.innerWindowId,
      private: PrivateBrowsingUtils.isWindowPrivate(win) };
  },

  async screenshotPage(args = {}) {
    const found = this.findTab(args.tab);
    if (!found) return { error: 'tab_not_found', tab: args.tab };
    const { tab, win } = found;
    if (!tab.linkedPanel || tab.hasAttribute('pending')) return { error: 'page_not_loaded' };
    const browser = tab.linkedBrowser, global = browser.browsingContext?.currentWindowGlobal;
    const url = browser.currentURI?.spec;
    const page = pageKind(url, browser.currentURI?.scheme, browser.documentURI?.spec);
    if (page !== 'web' || global?.documentPrincipal?.schemeIs?.('resource')) return { error: 'page_unsupported', page: page === 'web' ? 'pdf' : page };
    if (!global) return { error: 'page_unavailable' };
    const alive = () => !Services.startup.shuttingDown && !this.quitting && !win.closed && this.findTab(args.tab)?.tab === tab && this.findTab(args.tab)?.win === win &&
      tab.linkedBrowser === browser && browser.browsingContext?.currentWindowGlobal === global && browser.currentURI?.spec === url;
    let watch;
    try { watch = BesidePages.controlWatch(browser.browsingContext, global, url); }
    catch { return { error: 'page_unavailable' }; }
    const result = await saveScreenshot(args, { browser, global, alive, watch });
    if (result.error) return result;
    if (!alive()) return { error: 'screenshot_failed', reason: 'document_changed', fileMayExist: true };
    return { ...result, tab: args.tab, window: this.windowId(win), document: 'd' + global.innerWindowId,
      private: PrivateBrowsingUtils.isWindowPrivate(win) };
  },

  async pdfPage(args = {}) {
    if (this.pdfInFlight) return { error: 'pdf_failed', reason: 'busy', fileMayExist: false };
    const found = this.findTab(args.tab);
    if (!found) return { error: 'tab_not_found', tab: args.tab };
    const { tab, win } = found;
    if (!tab.linkedPanel || tab.hasAttribute('pending')) return { error: 'page_not_loaded' };
    const browser = tab.linkedBrowser, global = browser.browsingContext?.currentWindowGlobal;
    const url = browser.currentURI?.spec;
    const page = pageKind(url, browser.currentURI?.scheme, browser.documentURI?.spec);
    if (page !== 'web' || global?.documentPrincipal?.schemeIs?.('resource')) return { error: 'page_unsupported', page: page === 'web' ? 'pdf' : page };
    if (!global) return { error: 'page_unavailable' };
    const alive = () => !Services.startup.shuttingDown && !this.quitting && !win.closed && this.findTab(args.tab)?.tab === tab && this.findTab(args.tab)?.win === win &&
      tab.linkedBrowser === browser && browser.browsingContext?.currentWindowGlobal === global && browser.currentURI?.spec === url;
    let watch;
    try { watch = BesidePages.controlWatch(browser.browsingContext, global, url); }
    catch { return { error: 'page_unavailable' }; }
    this.pdfInFlight = true;
    let result;
    try { result = await savePDF(args, { browser, global, alive, watch }); }
    finally { this.pdfInFlight = false; }
    if (result.error) return result;
    if (!alive()) return { error: 'pdf_failed', reason: 'document_changed', fileMayExist: true };
    return { ...result, tab: args.tab, window: this.windowId(win), document: 'd' + global.innerWindowId,
      private: PrivateBrowsingUtils.isWindowPrivate(win) };
  },

  // Explicit native page finding; no selected-tab fallback or AI task scope.
  pageFind(args = {}) {
    const id = args.tab, current = () => this.findTab(id);
    const available = () => {
      const found = current();
      if (!found) return { error: 'tab_not_found', tab: id };
      const { tab, win } = found, browser = tab.linkedBrowser;
      if (Services.startup.shuttingDown || this.quitting) return { error: 'stopping' };
      if (this.busyClosing(win, tab) || this.tabRowOf(win, tab).dialog) return { error: 'find_refused', reason: 'dialog_or_closing' };
      if (!tab.linkedPanel || tab.hasAttribute('pending')) return { error: 'page_not_loaded' };
      const page = pageKind(browser.currentURI?.spec, browser.currentURI?.scheme, browser.documentURI?.spec);
      const global = browser.browsingContext?.currentWindowGlobal;
      if (page !== 'web' || global?.documentPrincipal?.schemeIs?.('resource')) return { error: 'find_refused', reason: 'page_kind' };
      if (!global) return { error: 'page_unavailable' };
      return null;
    };
    return available() || BesideFind.find(args, { current, available, watch: (...values) => BesidePages.controlWatch(...values) });
  },

  // Internal read-only ref validation, also used by the independent verifier.
  async pageRef({ tab: id, snapshot, ref } = {}) {
    if (!this.findTab(id)) return { error: 'tab_not_found', tab: id };
    return BesidePages.controlRef({ tab: id, snapshot, ref });
  },
  pageAction(args, action) {
    const { tab: id, snapshot, ref, text, value } = args || {};
    if (typeof id !== 'string' || !/^t[a-f0-9]{16}$/.test(id) || typeof snapshot !== 'string' || !/^s[a-f0-9]{16}$/.test(snapshot) ||
        typeof ref !== 'string' || !/^e[a-f0-9]{16}$/.test(ref) ||
        (action === 'fill' && (typeof text !== 'string' || text.length > 2000)) ||
        (action === 'select' && (typeof value !== 'string' || value.length > 2000))) return { error: 'action_invalid' };
    const available = () => {
      const found = this.findTab(id);
      if (!found) return { error: 'tab_not_found', tab: id };
      if (Services.startup.shuttingDown || this.quitting) return { error: 'stopping' };
      if (this.busyClosing(found.win, found.tab) || this.tabRowOf(found.win, found.tab).dialog) return { error: 'action_refused', reason: 'dialog_or_closing' };
      if (!found.tab.linkedPanel || found.tab.hasAttribute('pending')) return { error: 'page_not_loaded' };
      return null;
    };
    return available() || BesidePages.controlAction({ tab: id, snapshot, ref, action, text, value }, available);
  },
  pageScroll(args = {}) {
    const { tab: id, document, snapshot, ref, x, y, mode = 'by' } = args;
    if (!/^t[a-f0-9]{16}$/.test(id) || !['by', 'to'].includes(mode) || x === undefined && y === undefined ||
        [x, y].some(n => n !== undefined && (!Number.isFinite(n) || Math.abs(n) > 10000000)) ||
        (document !== undefined && (!/^d[0-9]{1,20}$/.test(document) || snapshot !== undefined || ref !== undefined)) ||
        ((snapshot !== undefined || ref !== undefined) && (!/^s[a-f0-9]{16}$/.test(snapshot) || !/^e[a-f0-9]{16}$/.test(ref)))) return { error: 'scroll_invalid' };
    const owner = this.findTab(id);
    if (!owner) return { error: 'tab_not_found', tab: id };
    const available = () => {
      const found = this.findTab(id);
      if (!found) return { error: 'tab_not_found', tab: id };
      if (found.win !== owner.win) return { error: 'scroll_refused', reason: 'tab_moved' };
      if (Services.startup.shuttingDown || this.quitting) return { error: 'stopping' };
      if (!found.tab.linkedPanel || found.tab.hasAttribute('pending')) return { error: 'page_not_loaded' };
      if (this.busyClosing(found.win, found.tab) || this.tabRowOf(found.win, found.tab).dialog) return { error: 'scroll_refused', reason: 'dialog_or_closing' };
      const browser = found.tab.linkedBrowser;
      if (pageKind(browser.currentURI?.spec, browser.currentURI?.scheme, browser.documentURI?.spec) !== 'web' ||
          browser.browsingContext?.currentWindowGlobal?.documentPrincipal?.schemeIs?.('resource')) return { error: 'scroll_refused', reason: 'page_kind' };
      return null;
    };
    return available() || BesidePages.controlScroll({ ...args, mode }, () => this.findTab(id)?.tab.linkedBrowser, available);
  },
  async downloadsRead(args = {}) {
    const { action, params, deadline, token } = args;
    if (!['list', 'show', 'wait'].includes(action)) return { error: 'invalid_request' };
    if (!/^[a-f0-9-]{36}$/.test(token) || !this.downloads || this.downloadRequests.has(token)) return { error: 'unavailable' };
    if (Services.startup.shuttingDown || this.quitting?.granted) return { error: 'unavailable' };
    const controller = new AbortController();
    const requests = this.downloadRequests;
    requests.set(token, controller);
    try { return await this.downloads.handle(action, params, { signal: controller.signal, deadline }); }
    finally { requests.delete(token); }
  },

  pageWait(args = {}) {
    const { tab, ready, state, snapshot, ref, token, started, deadline } = args;
    const documentWait = ['interactive', 'complete'].includes(ready) && state === undefined && snapshot === undefined && ref === undefined;
    const elementWait = ready === undefined && ['visible', 'hidden', 'enabled', 'disabled'].includes(state) &&
      /^s[a-f0-9]{16}$/.test(snapshot) && /^e[a-f0-9]{16}$/.test(ref);
    if (!/^t[a-f0-9]{16}$/.test(tab) || !/^[a-f0-9-]{36}$/.test(token) || !(documentWait || elementWait) ||
        !Number.isSafeInteger(started) || !Number.isSafeInteger(deadline) || started > Date.now() || deadline <= started || deadline - started > 15000) {
      return { error: 'wait_invalid' };
    }
    const find = () => this.findTab(tab)?.tab;
    const status = () => {
      if (Services.startup.shuttingDown || this.quitting?.granted) return 'stopping';
      const target = find();
      if (!target) return 'wait_tab_closed';
      if (!target.linkedPanel || target.hasAttribute('pending')) return 'page_not_loaded';
      return null;
    };
    const error = status();
    if (error) return { error };
    if (Date.now() >= deadline) return { error: 'wait_timeout' };
    const current = () => find()?.linkedBrowser;
    const browser = current();
    const page = pageKind(browser.currentURI?.spec, browser.currentURI?.scheme, browser.documentURI?.spec);
    if (page !== 'web') return { error: 'page_unsupported', page };
    if (browser.browsingContext?.currentWindowGlobal?.documentPrincipal?.schemeIs?.('resource')) return { error: 'page_unsupported', page: 'pdf' };
    return BesidePages.controlWait(args, current, status);
  },

  // What tabs open/navigate load: an absolute http(s) URL without user:password,
  // or about:blank. Nothing is searched for, fixed up or replaced.
  checkURL(value) {
    if (typeof value !== 'string' || !value || value.length > 4096) return { error: 'url_invalid', reason: 'format' };
    let uri;
    try { uri = Services.io.newURI(value); } catch { return { error: 'url_invalid', reason: 'not_absolute' }; }
    if (uri.scheme === 'http' || uri.scheme === 'https') {
      let userPass = '';
      try { userPass = uri.userPass; } catch { /* none */ }
      return userPass ? { error: 'url_invalid', reason: 'credentials' } : { uri };
    }
    if (uri.spec === 'about:blank') return { uri };
    return { error: 'url_scheme', scheme: String(uri.scheme).slice(0, 40) };
  },

  // A load as if typed in the address bar: the system principal starts it and
  // the new document inherits nothing from what the tab showed.
  loadOptions() {
    return { triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(), loadFlags: Ci.nsIWebNavigation.LOAD_FLAGS_DISALLOW_INHERIT_PRINCIPAL };
  },

  until(check, ms) {
    return new Promise(resolve => {
      const end = Date.now() + ms;
      const poll = () => { if (check() || Date.now() >= end) resolve(); else setTimeout(poll, 25); };
      poll();
    });
  },

  // Firefox's new window (BrowserWindowTracker.openWindow, as File > New
  // Window), answered once it finished starting. On macOS it is ordered to the
  // front of the app and made its key window; the app is not activated.
  openWindow({ private: isPrivate = false } = {}) {
    if (Services.startup.shuttingDown || this.quitting) return { error: 'stopping' };
    if (isPrivate && !PrivateBrowsingUtils.enabled) return { error: 'private_disabled' };
    const win = BrowserWindowTracker.openWindow({ private: isPrivate === true });
    return new Promise(resolve => {
      let timer = null;
      const observer = { observe: subject => { if (subject === win) finish(); } };
      const finish = () => {
        clearTimeout(timer);
        Services.obs.removeObserver(observer, 'browser-delayed-startup-finished');
        resolve(() => win.closed || !win.gBrowserInit?.delayedStartupFinished ? { error: 'not_ready' } : { window: this.windowRow(win) });
      };
      Services.obs.addObserver(observer, 'browser-delayed-startup-finished');
      timer = setTimeout(finish, OPEN_WAIT);
    });
  },

  // An explicit focus: the window is raised and focused, and the app is
  // activated (macOS), which window.focus() alone never does. Succeeds only
  // when the window is seen focused.
  focusWindow({ window } = {}) {
    const win = this.findWindow(window);
    if (!win) return { error: 'window_not_found', window };
    win.focus();
    try {
      if ('@mozilla.org/widget/macdocksupport;1' in Cc) Cc['@mozilla.org/widget/macdocksupport;1'].getService(Ci.nsIMacDockSupport).activateApplication(true);
    } catch { /* not macOS, or activation refused: the check below decides */ }
    return this.until(() => win.closed || Services.focus.activeWindow === win, FOCUS_WAIT).then(() => () => {
      if (win.closed) return { error: 'window_not_found', window };
      return Services.focus.activeWindow === win ? { window: this.windowRow(win) } : { error: 'not_focused' };
    });
  },

  // ── Window size, position and state (windows resize, windows fullscreen) ──
  // What the window menu, the title bar's buttons and View > Enter Full Screen
  // do, through Firefox's own chrome-window calls, for the one named window.
  // Nothing here focuses it, raises it or activates the app. Firefox puts a
  // window back to its normal state before giving it a new size
  // (AppWindow::MoveResize: SetSizeMode(Normal); the headless widget also
  // before a move), and leaves fullscreen before minimizing a fullscreen
  // window (nsCocoaWindow::ProcessTransitions), so a window that is not in
  // its normal state gets no new frame, and a fullscreen one no new size
  // state: refused, never done on the way. One change per window at a time
  // (windowChanges), until it was seen done or its wait ended.
  windowChanges: new WeakMap(),

  // Why the window's size or state is not changed now, or null; `own`: the
  // change asking, which does not count against itself.
  windowBusy(win, own = null) {
    const id = this.windowId(win);
    if (this.closing?.window === id || this.closes.some(entry => entry.window === id)) return 'closing';
    const change = this.windowChanges.get(win);
    if (change && change !== own) return 'changing';
    if (win.document?.fullscreenElement) return 'page_fullscreen';
    // window.fullScreen is Firefox's own flag (nsGlobalWindowOuter mFullscreen,
    // set when fullscreen is asked), windowState the widget's once it got
    // there, and the transition ends at the window's fullscreen event
    // (FinishFullscreenChange, after the widget got there): until all three
    // agree a transition is on its way, also one asked in the app. (A
    // minimized window keeps the flag: AppWindow::SizeModeChanged.)
    const state = STATES[win.windowState];
    if (state !== 'minimized' && ((win.fullScreen === true) !== (state === 'fullscreen') || !this.fullscreenShown(win))) return 'changing';
    return null;
  },

  // Whether the window's fullscreen event for its flag was handled: Firefox's
  // own handler of it (FullScreen.toggle, browser-fullScreenAndPointerLock.js,
  // registered at the window's delayed startup) checks View > Enter Full
  // Screen's command to window.fullScreen, and nothing else sets that. A
  // window without that command (not a browser window of Firefox's) has only
  // the flag and the widget to go by, and awaitWindow the events it heard.
  fullscreenShown(win) {
    const command = win.document?.getElementById?.('View:FullScreen');
    return !command || command.hasAttribute('checked') === (win.fullScreen === true);
  },

  // windows resize: a new frame (x, y, width, height: the ones given, the
  // others kept) or a size state (state: normal, minimized, maximized), never both.
  resizeWindow(args = {}) {
    if (Services.startup.shuttingDown || this.quitting) return { error: 'stopping' };
    const win = this.findWindow(args.window);
    if (!win) return { error: 'window_not_found', window: args.window };
    const asked = GEOMETRY.filter(key => args[key] !== undefined), { state } = args;
    if ((state === undefined) === !asked.length || (state !== undefined && !Object.hasOwn(SIZE_STATES, state))
        || asked.some(key => !Number.isSafeInteger(args[key]) || args[key] < GEOMETRY_RANGE[key][0] || args[key] > GEOMETRY_RANGE[key][1])) return { error: 'resize_invalid' };
    const busy = this.windowBusy(win);
    if (busy) return { error: 'not_resizable', reason: busy };
    const now = win.fullScreen === true ? 'fullscreen' : STATES[win.windowState] || 'normal';
    return state === undefined ? this.setBounds(win, now, Object.fromEntries(asked.map(key => [key, args[key]]))) : this.setSizeState(win, state);
  },

  // A new frame for a window in its normal state, through the window's own
  // moveResize/resizeTo/moveTo. Firefox takes it as a system caller's (no
  // 100px floor, no clamping to the screen: nsGlobalWindowOuter
  // CheckSecurityWidthAndHeight/CheckSecurityLeftAndTop) and hands it to the
  // widget, which keeps the window's size constraints (the browser window's
  // minimum width; nsCocoaWindow::DoResize, HeadlessWidget::ConstrainSize);
  // the OS may move it still. Answered with the bounds then seen, once they
  // are the ones asked or stay the same for GEOMETRY_STILL; `adjusted` names
  // each asked axis that came out otherwise. Still moving at GEOMETRY_WAIT
  // (someone else moving it, an OS animation) is no answer of bounds:
  // frame_unsettled, the window as seen.
  setBounds(win, now, requested) {
    if (now !== 'normal') return { error: 'not_resizable', reason: now };
    const asked = Object.keys(requested), before = this.bounds(win), target = { ...before, ...requested };
    if (asked.every(key => before[key] === requested[key])) return { window: this.windowRow(win), changed: false, requested, adjusted: [] };
    if (!this.onScreen(target)) return { error: 'not_resizable', reason: 'off_screen' };
    const moves = 'x' in requested || 'y' in requested, sizes = 'width' in requested || 'height' in requested;
    try {
      if (moves && sizes) win.moveResize(target.x, target.y, target.width, target.height);
      else if (sizes) win.resizeTo(target.width, target.height);
      else win.moveTo(target.x, target.y);
    } catch { return { error: 'failed' }; }
    const change = { timer: null };
    this.windowChanges.set(win, change);
    return new Promise(resolve => {
      const start = Date.now();
      let last = null, still = start;
      const finish = settled => {
        clearTimeout(change.timer);
        if (this.windowChanges.get(win) === change) this.windowChanges.delete(win);
        resolve(() => {
          if (win.closed || this.findWindow(this.windowId(win)) !== win) return { error: 'window_closed' };
          const row = this.windowRow(win);
          if (!settled) return { error: 'frame_unsettled', window: row };
          return { window: row, changed: true, requested, adjusted: asked.filter(key => row.bounds[key] !== requested[key]) };
        });
      };
      const poll = () => {
        if (win.closed) return finish(true);
        const seen = this.bounds(win), key = JSON.stringify([seen, win.windowState]), at = Date.now();
        if (key !== last) { last = key; still = at; }
        if (asked.every(item => seen[item] === requested[item]) || at - still >= GEOMETRY_STILL) return finish(true);
        if (at - start >= GEOMETRY_WAIT) return finish(false);
        change.timer = setTimeout(poll, 25);
      };
      poll();
    });
  },

  // Whether a frame meets a screen: the one it overlaps most
  // (nsIScreenManager.screenForRect, in desktop pixels, which the window's CSS
  // pixels are on macOS). A frame on no screen would leave the window where
  // nobody can reach it; one partly off its screen, or on any other screen
  // (also left of or above the primary one), is the caller's choice.
  onScreen({ x, y, width, height }) {
    try {
      const screen = Cc['@mozilla.org/gfx/screenmanager;1'].getService(Ci.nsIScreenManager).screenForRect(x, y, width, height);
      const left = {}, top = {}, across = {}, down = {};
      screen.GetRectDisplayPix(left, top, across, down);
      if (!(across.value > 0 && down.value > 0)) return true; // No screen known: Firefox's own handling.
      return x < left.value + across.value && x + width > left.value && y < top.value + down.value && y + height > top.value;
    } catch {
      return true;
    }
  },

  // window.minimize/maximize/restore: the window menu's Minimize and Zoom and
  // their way back (cmd_restoreWindow, which leaves fullscreen instead for a
  // fullscreen window: refused here). On macOS a minimize and a return from
  // the Dock are animations Firefox reports later (windowDidMiniaturize,
  // windowDidDeminiaturize). A zoom and its way back ([NSWindow zoom:], from
  // nsCocoaWindow::ProcessTransitions) animate the frame after the call
  // returned, with no end of their own reported: each step is a
  // windowDidResize, and the state is read from the frame then
  // (CocoaWindowDidResize: DispatchSizeModeEvent, isZoomed), so windowState
  // shows maximized before the last steps and normal from the first one.
  // Answered once windowState shows the state asked and the frame and state
  // kept still for GEOMETRY_STILL (the headless widget's frame is there at
  // once); not still by STATE_WAIT is state_unreached. Already in the state
  // asked, Firefox is asked nothing and the answer (changed false) waits the
  // same way for a frame still moving (the app's zoom); anything else
  // meanwhile is someone else's change: refused changing.
  setSizeState(win, state) {
    const requested = { state };
    const answer = (row, changed) => ({ window: row, changed, requested, adjusted: [] });
    // As when taken, and again just before Firefox is asked.
    const verdict = () => {
      const seen = win.fullScreen === true ? 'fullscreen' : STATES[win.windowState] || 'normal';
      return seen === 'fullscreen' ? 'fullscreen' : seen === state ? 'unchanged' : null;
    };
    const first = verdict();
    if (first && first !== 'unchanged') return { error: 'not_resizable', reason: first };
    return this.awaitWindow(win, 'sizemodechange', {
      verdict, reached: () => STATES[win.windowState] === state, act: first ? null : () => win[SIZE_STATES[state]](), answer, still: GEOMETRY_STILL,
    });
  },

  // View > Enter/Exit Full Screen (BrowserCommands.fullScreen sets
  // window.fullScreen): the browser window's fullscreen, never a page's
  // (Element.requestFullscreen, its permission and its exit are the page's
  // and the person's: refused while a page is fullscreen, and no page is
  // asked anything). The same value again asks Firefox nothing. Answered at
  // the window's `fullscreen` event (nsGlobalWindowOuter::
  // FinishFullscreenChange, once the widget got there) with windowState
  // agreeing; on macOS the end of the native animation into or out of the
  // window's own Space. Firefox dropping it (its flag back without that
  // event) is not_changed. Already there (flag, widget and that event's
  // handling, windowBusy), also when the app got there after the request was
  // taken: unchanged, Firefox asked nothing (its setter would do nothing and
  // send no event: nsGlobalWindowOuter::SetFullscreenInternal).
  fullscreenWindow({ window, fullscreen } = {}) {
    if (Services.startup.shuttingDown || this.quitting) return { error: 'stopping' };
    const win = this.findWindow(window);
    if (!win) return { error: 'window_not_found', window };
    if (typeof fullscreen !== 'boolean') return { error: 'resize_invalid' };
    const busy = this.windowBusy(win);
    if (busy) return { error: 'not_resizable', reason: busy };
    const answer = (row, changed) => ({ window: row, changed });
    // As when taken, and again just before Firefox is asked.
    const verdict = () => (win.fullScreen === true) === fullscreen ? 'unchanged' : fullscreen && STATES[win.windowState] === 'minimized' ? 'minimized' : null;
    const first = verdict();
    if (first === 'unchanged') return answer(this.windowRow(win), false);
    if (first) return { error: 'not_resizable', reason: first };
    return this.awaitWindow(win, 'fullscreen', {
      verdict,
      reached: heard => heard && win.fullScreen === fullscreen && (STATES[win.windowState] === 'fullscreen') === fullscreen,
      act: () => { win.fullScreen = fullscreen; },
      answer,
      failed: heard => !heard && win.fullScreen !== fullscreen,
    });
  },

  // Starts one change of the window (act, from the event loop: a native
  // fullscreen transition may wait in a nested one for another window's,
  // nsCocoaWindow::ProcessTransitions) and waits for Firefox to report it:
  // reached(heard), checked at each `type` event of the window after act and
  // every 50ms, for at most STATE_WAIT. failed(heard): Firefox dropped it.
  // Just before act the window is checked again as when the request was
  // taken (the app, the person or a page may have changed it meanwhile):
  // windowBusy, then verdict() — null to go on, 'unchanged' when it is
  // already as asked (answered unchanged), or why it is refused; either way
  // Firefox is asked nothing. A fullscreen flag the app changed meanwhile
  // counts as there only once a fullscreen event came since (or windowBusy
  // saw it handled). answer(row, changed). still: ms the window's frame and
  // state must keep still once there before it counts (0: at once); then an
  // 'unchanged' found just before act, or act null (already as asked when
  // taken), is watched without asking Firefox anything: answered unchanged
  // once still, refused changing if it stops being as asked or is not still
  // by STATE_WAIT. Never a frame not seen still. The window is this change's
  // until then; its listeners and timer go in every case, and act runs at
  // most once.
  awaitWindow(win, type, { verdict, reached, act, answer, failed = () => false, still = 0 }) {
    const change = { timer: null };
    this.windowChanges.set(win, change);
    const taken = win.fullScreen === true;
    return new Promise(resolve => {
      let ended = false, acted = false, watching = false, heard = false, settled = false, frame = null, since = 0;
      const deadline = Date.now() + STATE_WAIT;
      const end = (outcome, reason) => {
        if (ended) return;
        ended = true;
        clearTimeout(change.timer);
        try {
          win.removeEventListener(type, listener);
          win.removeEventListener('fullscreen', settle);
          win.removeEventListener('unload', gone);
        } catch { /* a window being torn down */ }
        if (this.windowChanges.get(win) === change) this.windowChanges.delete(win);
        resolve(() => {
          if (win.closed || this.findWindow(this.windowId(win)) !== win) return { error: 'window_closed' };
          if (outcome === 'not_resizable') return { error: outcome, reason };
          const row = this.windowRow(win);
          if (outcome === 'reached' || outcome === 'unchanged') return answer(row, outcome === 'reached');
          return { error: outcome, window: row };
        });
      };
      // There, and (with still) its frame and state the same for `still` ms.
      const steady = there => {
        if (!there) { frame = null; return false; }
        if (!still) return true;
        const key = JSON.stringify([this.bounds(win), win.windowState, win.fullScreen === true]), at = Date.now();
        if (key !== frame) { frame = key; since = at; }
        return at - since >= still;
      };
      const check = () => {
        if (ended) return;
        clearTimeout(change.timer);
        if (win.closed) return end('window_closed');
        if (watching) {
          if (verdict() !== 'unchanged') return end('not_resizable', 'changing');
          if (steady(true)) return end('unchanged');
          if (Date.now() >= deadline) return end('not_resizable', 'changing');
        } else {
          if (steady(reached(heard))) return end('reached');
          if (failed(heard)) return end('not_changed');
          if (Date.now() >= deadline) return end('state_unreached');
        }
        change.timer = setTimeout(check, still ? 25 : 50);
      };
      const watch = () => { watching = true; check(); };
      const listener = () => { if (acted) { heard = true; check(); } };
      const settle = () => { if (!acted) settled = true; };
      const gone = () => end('window_closed');
      win.addEventListener(type, listener);
      win.addEventListener('fullscreen', settle);
      win.addEventListener('unload', gone, { once: true });
      if (!act) return watch();
      Services.tm.dispatchToMainThread(() => {
        if (ended) return;
        if (win.closed || this.findWindow(this.windowId(win)) !== win) return end('window_closed');
        // A quit asked meanwhile: nothing was done.
        if (Services.startup.shuttingDown || this.quitting) return end('stopping');
        const midway = (win.fullScreen === true) !== taken && !settled && STATES[win.windowState] !== 'minimized';
        const busy = this.windowBusy(win, change) || (midway ? 'changing' : null), now = busy ? null : verdict();
        if (now === 'unchanged' && still) return watch();
        if (busy || now) return end(now === 'unchanged' ? 'unchanged' : 'not_resizable', busy || now);
        acted = true;
        try { act(); } catch { return end('failed'); }
        check();
      });
    });
  },

  // A new tab at the end of the window, not selected unless asked; selecting
  // it never focuses the window.
  openTab({ window, url, select = false } = {}) {
    const target = this.windowFor(window);
    if (target.error) return target;
    const checked = this.checkURL(url);
    if (checked.error) return checked;
    const { win } = target;
    const options = this.loadOptions();
    const tab = win.gBrowser.addTab(checked.uri.spec, { triggeringPrincipal: options.triggeringPrincipal, inBackground: true, skipAnimation: true });
    if (!tab) return { error: 'failed' };
    // addTab starts the load; what Firefox reports of it arrives later (from
    // the content process), so the navigation is followed from here. A tab
    // opened on about:blank loads nothing: its first document is the result.
    const record = this.beginNavigation(tab, checked.uri, null, checked.uri.spec === 'about:blank' ? 'initial' : 'load', 'open');
    if (record.kind === 'load') this.follow(record);
    if (select === true) win.gBrowser.selectedTab = tab;
    return { tab: this.tabRowOf(win, tab) };
  },

  selectTab({ tab: id } = {}) {
    const found = this.findTab(id);
    if (!found) return { error: 'tab_not_found', tab: id };
    if (found.tab.hidden) return { error: 'hidden' };
    found.win.gBrowser.selectedTab = found.tab;
    const now = this.findTab(id);
    if (!now) return { error: 'tab_not_found', tab: id };
    return now.win.gBrowser.selectedTab === now.tab ? { tab: this.tabRowOf(now.win, now.tab) } : { error: 'not_selected' };
  },

  // The load is asked for and followed (beginNavigation); tabs list reports
  // how far this navigation got, in the tab's row.
  navigateTab({ tab: id, url } = {}) {
    const found = this.findTab(id);
    if (!found) return { error: 'tab_not_found', tab: id };
    const checked = this.checkURL(url);
    if (checked.error) return checked;
    const { tab } = found;
    const previous = this.tabRowOf(found.win, tab).document;
    const inserted = Boolean(tab.linkedPanel);
    const record = this.beginNavigation(tab, checked.uri, previous, 'load', 'navigate');
    // An inserted tab is followed before the load is asked for. A tab not yet
    // loaded has no web progress until loadURI inserts it; its notifications
    // still come later, from the content process.
    if (inserted) this.follow(record);
    try { tab.linkedBrowser.loadURI(checked.uri, this.loadOptions()); }
    catch {
      this.endNavigation(record, 'stopped', 'failed');
      return { error: 'failed' };
    }
    if (!inserted) this.follow(record);
    return { tab: this.tabRowOf(found.win, tab), previousDocument: previous };
  },

  // ── History (tabs back, forward, reload) ────────────────────────────────
  // The toolbar's Back/Forward for the one named tab: MozBrowser.goBack/
  // goForward on its own browser (gBrowser.goBack is the selected tab's),
  // one step, Firefox's user-interaction rule included. The entry it goes to
  // is the tab's own session history: any page that tab showed, not a URL
  // given here. It is followed as a navigation (beginNavigation) with that
  // entry: its start (the channel's original URI, or the start Firefox makes
  // up for a page it kept in its back-forward cache: FinishRestore), its
  // document (onLocationChange once the session history's current entry is
  // that one: HistoryCommit comes first, bug 1668126), and its end. A tab not
  // loaded has no session history here; reading it would load the tab.
  historyTab({ tab: id, direction } = {}) {
    if (Services.startup.shuttingDown || this.quitting) return { error: 'stopping' };
    const found = this.findTab(id);
    if (!found) return { error: 'tab_not_found', tab: id };
    if (direction !== 'back' && direction !== 'forward') return { error: 'failed' };
    const { win, tab } = found;
    if (!tab.linkedPanel) return { error: 'not_loaded' };
    if (this.busyClosing(win, tab)) return { error: 'not_changeable', reason: 'closing' };
    const browser = tab.linkedBrowser;
    const target = this.historyTarget(browser, direction);
    if (target.error) return target;
    const previous = this.tabRowOf(win, tab).document;
    const record = this.beginNavigation(tab, target.uris, previous, 'load', direction);
    record.entry = target.entry;
    this.follow(record);
    try { if (direction === 'back') browser.goBack(); else browser.goForward(); }
    catch {
      this.endNavigation(record, 'stopped', 'failed');
      return { error: 'failed' };
    }
    this.watchIdle(record);
    return { tab: this.tabRowOf(win, tab), previousDocument: previous };
  },

  // The entry one step back or forward, as CanonicalBrowsingContext::HistoryGo
  // picks it: from the traversal already asked for, if any, else the current
  // entry; skipping entries without user interaction (not the first or the
  // last) while Firefox's rule is on. Refused as MozBrowser.goBack/goForward
  // would do nothing: canGoBack/canGoForward false.
  historyTarget(browser, direction) {
    let history = null, can = false;
    try {
      can = direction === 'back' ? browser.canGoBack : browser.canGoForward;
      history = browser.browsingContext?.sessionHistory ?? null;
    } catch { return { error: 'not_loaded' }; }
    if (can !== true) return { error: 'no_history', direction };
    if (!history) return { error: 'not_loaded' };
    try {
      const offset = direction === 'back' ? -1 : 1, strict = Services.prefs.getBoolPref(HISTORY_PREF, true);
      let index = (history.requestedIndex >= 0 ? history.requestedIndex : history.index) + offset;
      while (strict && index > 0 && index < history.count - 1 && !history.getEntryAtIndex(index).hasUserInteraction) index += offset;
      if (index < 0 || index >= history.count) return { error: 'no_history', direction };
      const entry = history.getEntryAtIndex(index);
      return { entry: entry.ID, uris: [entry.URI, entry.originalURI].filter(Boolean) };
    } catch { return { error: 'not_loaded' }; }
  },

  // The tab menu's Reload Tab (gBrowser.reloadTab: that tab alone, never the
  // multiselection). With bypassCache, Shift+Reload's flags (reloadSkipCache)
  // for that tab, after the same steps reloadTab takes. A tab not loaded is
  // loaded to reload it, as Firefox's lazy browser does (reload waits for
  // SSTabRestoring; its cache bypass: bypassRestore). A page that was sent
  // with POST asks the person first whether to send it again
  // (nsDocShell::ConfirmRepost); nothing here answers that. Its document is
  // the one whose location change Firefox marks as a reload
  // (LOCATION_CHANGE_RELOAD), or its error page.
  reloadTab({ tab: id, bypassCache = false } = {}) {
    if (Services.startup.shuttingDown || this.quitting) return { error: 'stopping' };
    const found = this.findTab(id);
    if (!found) return { error: 'tab_not_found', tab: id };
    const { win, tab } = found;
    if (this.busyClosing(win, tab)) return { error: 'not_changeable', reason: 'closing' };
    const browser = tab.linkedBrowser, inserted = Boolean(tab.linkedPanel);
    let current = null;
    try { current = browser.currentURI; } catch { /* none */ }
    if (!current) return { error: 'failed' };
    const uris = [current];
    if (inserted) {
      try {
        const history = browser.browsingContext?.sessionHistory;
        const entry = history && history.index >= 0 ? history.getEntryAtIndex(history.index) : null;
        if (entry?.originalURI) uris.push(entry.originalURI);
      } catch { /* the current URI alone */ }
    }
    const previous = this.tabRowOf(win, tab).document;
    const record = this.beginNavigation(tab, uris, previous, 'load', 'reload');
    record.reloadFlag = inserted;
    if (inserted) this.follow(record);
    try {
      if (bypassCache !== true) win.gBrowser.reloadTab(tab);
      else {
        SitePermissions.clearTemporaryBlockPermissions(browser);
        delete browser.authPromptAbuseCounter;
        win.gIdentityHandler?.hidePopup();
        win.gPermissionPanel?.hidePopup();
        browser.reloadWithFlags(SKIP_CACHE());
        if (!inserted) this.bypassRestore(record, browser);
      }
    } catch {
      this.endNavigation(record, 'stopped', 'failed');
      return { error: 'failed' };
    }
    if (!inserted) this.follow(record);
    this.watchIdle(record);
    return { tab: this.tabRowOf(win, tab), previousDocument: previous };
  },

  // A tab not loaded is restored, not reloaded: its lazy browser's reload
  // (on SSTabRestoring) asks the session history first, and SessionStore's
  // listener answers it (#restoreHistory: onHistoryReload ->
  // #restoreTabContentForBrowser, false), which cancels it with its flags
  // (nsSHistory::Reload) and loads the restored entry as a history load
  // instead (initializeRestore -> ReloadCurrentEntry: LOAD_HISTORY, which
  // takes the page from the cache). Shift+Reload's bypass then goes with
  // the tab's browsing context (defaultLoadFlags, what DevTools' Disable
  // Cache sets): its next document load carries it (CalculateChannelLoadFlags,
  // and the parent's check of the content process's flags allows it:
  // kInheritedLoadFlags), sends no-cache, and the page's own requests
  // inherit it (nsLoadGroup), as after Shift+Reload. A restored entry has no
  // POST data to send again (SessionHistory keeps its cacheKey only). It is
  // kept for that document's whole load: the page's frames are browsing
  // contexts made while it loads, which start with the tab's flags
  // (BrowsingContext::CreateDetached) and load their own entries as history
  // loads too (MaybeHandleSubframeHistory: the parent's LOAD_HISTORY), so the
  // flags they were made with are their only bypass (images go with the
  // document's load group instead). Taken back when that load stops, when
  // another load starts in the tab, or when the reload ends otherwise
  // (unbypass); a bypass already there (DevTools) is left as it is.
  bypassRestore(record, browser) {
    const bypass = Ci.nsIRequest.LOAD_BYPASS_CACHE;
    try {
      const context = browser.browsingContext, before = context?.defaultLoadFlags;
      if (!Number.isInteger(before) || before & bypass) return;
      context.defaultLoadFlags = before | bypass;
      record.bypass = { context, before, set: before | bypass, started: false };
    } catch { /* nothing set */ }
  },

  // Back to what the tab had, where it still is what was set: the browsing
  // context set and the tab's now (a process switch may replace it, flags
  // copied: CanonicalBrowsingContext::ReplacedBy), and pages opened from them
  // meanwhile, which started with their opener's flags; each with its frames.
  // A set in the parent goes down the whole tree (BrowsingContext::DidSet's
  // PreOrderWalk), over a frame's own value too, so the tree's values are
  // read first and, top down, each context where it was the bypass set gets
  // the value before it, and each other one its own back (changed elsewhere:
  // kept, with what that gave its frames).
  unbypass(record) {
    const held = record.bypass;
    if (!held) return;
    record.bypass = null;
    let current = null;
    try { current = this.browserOf(record)?.browsingContext ?? null; } catch { /* the tab is gone */ }
    const tops = new Set([held.context, current].filter(Boolean)), opened = [];
    const from = other => {
      for (let opener = other.opener, depth = 0; opener && depth < 8; opener = opener.top.opener, depth++) if (tops.has(opener.top)) return true;
      return false;
    };
    for (const top of tops) {
      try { for (const other of top.group.getToplevels()) if (!tops.has(other) && !opened.includes(other) && from(other)) opened.push(other); }
      catch { /* no group: nothing opened from it */ }
    }
    for (const top of [...tops, ...opened]) {
      let tree;
      try { tree = top.getAllBrowsingContextsInSubtree().filter(context => !context.isDiscarded).map(context => [context, context.defaultLoadFlags]); }
      catch { continue; /* the browsing context is gone */ }
      for (const [context, flags] of tree) {
        const want = flags === held.set ? held.before : flags;
        try { if (!context.isDiscarded && context.defaultLoadFlags !== want) context.defaultLoadFlags = want; }
        catch { /* the browsing context is gone */ }
      }
    }
  },

  // Ends a back, forward or reload still requested when Firefox shows no
  // sign of it: after two checks without a load, document, dialog or history
  // traversal under way (not one: a slow content process may take a moment).
  watchIdle(record) {
    let quiet = 0;
    const check = () => {
      record.idle = null;
      if (record.state !== 'requested' || !record.listener) return;
      const pending = this.awaiting(record);
      if (pending === null) return;
      quiet = pending ? 0 : quiet + 1;
      if (quiet >= 2) { this.endNavigation(record, 'stopped', 'no_effect'); return; }
      record.idle = setTimeout(check, HISTORY_IDLE);
    };
    record.idle = setTimeout(check, HISTORY_IDLE);
  },

  // Whether Firefox is still on it (true), shows nothing of it (false), or the tab is gone (null).
  awaiting(record) {
    const holder = this.holderOf(record);
    if (!holder) return null;
    if (record.prompt || record.dialogs > 0 || !holder.tab.linkedPanel) return true;
    // A lazy tab's reload waits for SessionStore to restore it (SSTabRestoring).
    if (record.cause === 'reload' && !record.reloadFlag && holder.tab.hasAttribute?.('pending')) return true;
    const { browser } = holder;
    try {
      if (this.hasDialog(browser) || browser.webProgress?.isLoadingDocument === true) return true;
      if (record.entry !== null) return (browser.browsingContext?.sessionHistory?.requestedIndex ?? -1) >= 0;
    } catch { return true; }
    return false;
  },

  // For a back or forward: whether the tab's session history is at the
  // entry it asked for, or still traversing to it (HistoryCommit not yet
  // seen); null when that cannot be read.
  atEntry(record) {
    try {
      const history = this.browserOf(record)?.browsingContext?.sessionHistory;
      if (!history) return null;
      const at = index => index >= 0 && index < history.count ? history.getEntryAtIndex(index)?.ID : undefined;
      return at(history.index) === record.entry || at(history.requestedIndex) === record.entry;
    } catch { return null; }
  },

  isTarget(record, uri) {
    return record.targets.some(wanted => sameTarget(uri, wanted));
  },

  // ── Tab state (tabs move, duplicate, pin, mute) ─────────────────────────
  // Firefox's own tab strip operations on the one named tab: what dragging a
  // tab (moveTabBefore/After in its window, adoptTab into another), the tab
  // menu's Duplicate (SessionStore through gBrowser.duplicateTab), Pin/Unpin
  // (pinTab/unpinTab) and the sound indicator (toggleMuteAudio) do. Never the
  // multiselection, never the app's focus. A tab of a conversation's task is
  // not moved to another window, pinned or duplicated: that would take it out
  // of its task's group or give its task a tab it did not open (BesidePages).

  // The tab, its window or its group is being closed by a close operation
  // (or its beforeunload check runs): moving it then would make that close
  // report a closed tab that only moved. A group close names the tabs it
  // checks (members) from its start, also once they left the group.
  busyClosing(win, tab) {
    const windowId = this.windowId(win), tabId = this.tabId(tab), groupId = tab.group ? this.groupIds.get(tab.group) : undefined;
    const names = entry => Boolean(entry) && (entry.tab === tabId || entry.window === windowId || (groupId !== undefined && entry.group === groupId)
      || entry.members?.includes(tabId) === true);
    return tab._pendingPermitUnload === true || names(this.closing) || this.closes.some(names);
  },

  // index: the position the tab has in `tabs list` of that window afterwards
  // (0-based, closing tabs not counted). Pinned tabs come first; a move never
  // pins or unpins (adoptTab would, at the edge of the pinned tabs), and never
  // lands in or next to a tab group or split view (it would join it).
  moveTab({ tab: id, window: windowId, index } = {}) {
    if (Services.startup.shuttingDown || this.quitting) return { error: 'stopping' };
    const found = this.findTab(id);
    if (!found) return { error: 'tab_not_found', tab: id };
    const { win, tab } = found;
    const dest = windowId === undefined ? win : this.findWindow(windowId);
    if (!dest) return { error: 'window_not_found', window: windowId };
    const others = [...dest.gBrowser.tabs].filter(item => !item.closing && item !== tab);
    if (!Number.isSafeInteger(index) || index < 0 || index > others.length) return { error: 'index_range', max: others.length };
    const across = dest !== win;
    const pinned = others.filter(item => item.pinned).length;
    const before = others[index - 1], after = others[index];
    const reason = tab.hidden ? 'hidden' : tab.group || tab.splitview ? 'grouped'
      : this.busyClosing(win, tab) || (across && this.busyClosing(dest, tab)) ? 'closing'
      : across && this.aiTabs().has(tab) ? 'ai_task'
      // swapBrowsersAndCloseOther refuses it: a private tab stays in private windows.
      : across && PrivateBrowsingUtils.isWindowPrivate(win) !== PrivateBrowsingUtils.isWindowPrivate(dest) ? 'private_mismatch'
      : (tab.pinned ? index > pinned : index < pinned) ? 'pinned_region'
      : before?.group || after?.group || before?.splitview || after?.splitview ? 'grouped' : null;
    if (reason) return { error: 'not_movable', reason };
    const from = this.tabRowOf(win, tab).index;
    const key = this.keyOf(tab);
    if (!across) {
      if (from !== index) { if (after) win.gBrowser.moveTabBefore(tab, after); else win.gBrowser.moveTabAfter(tab, before); }
    } else {
      // A beforeunload prompt open over it is closed by the move (its dialog
      // box aborts on the old tab's TabClose, or, for its window's last tab,
      // when that window closes); its navigation does not happen.
      const record = this.navigations.get(key);
      if (record?.prompt && record.state === 'requested') record.promptMoved = true;
      const moved = dest.gBrowser.adoptTab(tab, { tabIndex: after ? dest.gBrowser.tabs.indexOf(after) : dest.gBrowser.tabs.length, selectTab: false });
      if (!moved) { if (record) record.promptMoved = false; return { error: 'not_moved' }; }
      this.carry(key, moved);
    }
    const now = this.findTab(id);
    if (!now) return { error: 'id_lost' };
    const row = this.tabRowOf(now.win, now.tab);
    if (now.win !== dest || row.index !== index) return { error: 'moved_elsewhere', tab: row };
    return { tab: row, from: { windowId: this.windowId(win), index: from }, sourceWindowClosed: across && (win.closed || this.tabCount(win) === 0) };
  },

  // The tab menu's Duplicate: a copy right after the tab, in the background,
  // never pinned: the copy of a pinned tab is the first after the pinned tabs
  // (Firefox keeps an unpinned tab out of them: #insertTabAtIndex). Restored by SessionStore from the tab's session history once the tab's
  // state is flushed (later). Answered when that restore started, or after
  // DUPLICATE_WAIT without it: `restore` says which (waiting, restoring,
  // restored), never more than was seen.
  duplicateTab({ tab: id } = {}) {
    if (Services.startup.shuttingDown || this.quitting) return { error: 'stopping' };
    const found = this.findTab(id);
    if (!found) return { error: 'tab_not_found', tab: id };
    const { win, tab } = found;
    const reason = this.aiTabs().has(tab) ? 'ai_task' : this.busyClosing(win, tab) ? 'closing' : null;
    if (reason) return { error: 'not_duplicable', reason };
    let copy;
    try { copy = win.gBrowser.duplicateTab(tab, true, { inBackground: true, tabIndex: win.gBrowser.tabs.indexOf(tab) + 1 }); }
    catch { return { error: 'failed' }; }
    if (!copy) return { error: 'failed' };
    let restore = 'waiting', wake = null;
    const restoring = () => { if (restore === 'waiting') restore = 'restoring'; wake?.(); };
    const restored = () => { restore = 'restored'; wake?.(); };
    copy.addEventListener('SSTabRestoring', restoring);
    copy.addEventListener('SSTabRestored', restored);
    return new Promise(resolve => {
      const timer = setTimeout(() => wake(), DUPLICATE_WAIT);
      wake = () => {
        wake = null;
        clearTimeout(timer);
        try { copy.removeEventListener('SSTabRestoring', restoring); copy.removeEventListener('SSTabRestored', restored); } catch { /* gone */ }
        resolve(() => {
          const shown = this.findTab(this.tabId(copy)), source = this.findTab(id);
          if (!shown || shown.tab !== copy) return { error: 'copy_closed' };
          return { tab: this.tabRowOf(shown.win, copy), source: source ? this.tabRowOf(source.win, source.tab) : null, restore };
        });
      };
      if (restore !== 'waiting') wake();
    });
  },

  // Sets the tab's pinned state to `pinned`; the same value again changes nothing.
  pinTab({ tab: id, pinned } = {}) {
    if (Services.startup.shuttingDown || this.quitting) return { error: 'stopping' };
    const found = this.findTab(id);
    if (!found) return { error: 'tab_not_found', tab: id };
    const { win, tab } = found;
    const changed = tab.pinned !== pinned;
    if (changed) {
      let spec = '';
      try { spec = tab.linkedBrowser.currentURI.spec; } catch { /* none */ }
      // The tab menu offers no Pin for a hidden tab, about:opentabs or Firefox View.
      const reason = tab.hidden ? 'hidden' : tab.splitview ? 'grouped' : this.aiTabs().has(tab) ? 'ai_task' : this.busyClosing(win, tab) ? 'closing'
        : pinned && (spec === 'about:opentabs' || win.FirefoxViewHandler?.tab === tab) ? 'not_allowed' : null;
      if (reason) return { error: 'not_changeable', reason };
      if (pinned) win.gBrowser.pinTab(tab); else win.gBrowser.unpinTab(tab);
    }
    const now = this.findTab(id);
    if (!now) return { error: 'tab_not_found', tab: id };
    if (now.tab.pinned !== pinned) return { error: 'not_changed' };
    return { tab: this.tabRowOf(now.win, now.tab), changed };
  },

  // Sets the tab's muted state to `muted`, as its sound indicator does for
  // that tab alone; the same value again changes nothing. A lazy tab is not
  // loaded (toggleMuteAudio only sets its attribute until it loads).
  muteTab({ tab: id, muted } = {}) {
    if (Services.startup.shuttingDown || this.quitting) return { error: 'stopping' };
    const found = this.findTab(id);
    if (!found) return { error: 'tab_not_found', tab: id };
    const { tab } = found;
    const changed = this.mutedOf(tab) !== muted;
    if (changed) {
      if (typeof tab.toggleMuteAudio !== 'function') return { error: 'failed' };
      tab.toggleMuteAudio();
    }
    const now = this.findTab(id);
    if (!now) return { error: 'tab_not_found', tab: id };
    // A loaded tab's media controller agrees with what its indicator shows.
    const agrees = !now.tab.linkedPanel || now.tab.linkedBrowser.audioMuted === muted;
    if (this.mutedOf(now.tab) !== muted || !agrees) return { error: 'not_changed' };
    return { tab: this.tabRowOf(now.win, now.tab), changed };
  },

  // ── Tab groups (groups list, create, update, remove) ────────────────────
  // A window's open tab groups as its tab strip has them (gBrowser.tabGroups:
  // the <tab-group> elements, tabgroup.mjs), changed through Firefox's own
  // calls: addTabGroup (the tab menu's Add to New Group, without its editor
  // panel or its selection of the first tab), group.addTabs / gBrowser.ungroupTab
  // (moving a tab in or out), the label, color and collapsed setters (the
  // group editor, a click on the label), group.ungroupTabs (the editor's
  // Ungroup) and removeTabGroup (its Delete Group: the tabs close). Never the
  // multiselection, the selection or the app's focus.
  //
  // A group's id here belongs to its element. Firefox's own group id is a
  // timestamp (addTabGroup), kept when the group is dragged to another window
  // (adoptTabGroup makes a new element with it) and given back by a reopened
  // closed group, so it is never trusted: once the element is gone, or has no
  // open tab left (Firefox removes an empty group in a moment: its
  // MutationObserver), the id names nothing. Only a group listed (or made, or
  // named in an answer) here has an id. A task's own group (BesidePages:
  // task.group while it is connected) and a task's tabs (task.tabs) are the
  // conversation's: listed with owner ai, never changed, joined, emptied,
  // ungrouped or closed here, and a tab of the user never joins them.
  groupIds: new WeakMap(),

  groupId(group) {
    let id = this.groupIds.get(group);
    if (!id) {
      id = 'g' + hex().slice(0, 16);
      this.groupIds.set(group, id);
    }
    return id;
  },

  // A group's open tabs in tab strip order (a closing tab no longer counts).
  members(group) {
    try { return [...group.tabs].filter(tab => !tab.closing); } catch { return []; }
  },

  // The window's open groups: connected and holding an open tab.
  liveGroups(win) {
    const groups = [];
    for (const group of win.gBrowser.tabGroups ?? []) if (group.isConnected && this.members(group).length) groups.push(group);
    return groups;
  },

  findGroup(id) {
    if (typeof id !== 'string') return null;
    for (const win of this.liveWindows()) for (const group of this.liveGroups(win)) if (this.groupIds.get(group) === id) return { win, group };
    return null;
  },

  // The live tab groups of conversations' tasks, by element.
  taskGroups() {
    const groups = new Set();
    try { for (const task of BesidePages.tasks.values()) if (task.group?.isConnected) groups.add(task.group); } catch { /* no tasks */ }
    return groups;
  },

  // Each open tab's position in the window's tabs list.
  positions(win) {
    const map = new Map();
    let index = 0;
    for (const tab of win.gBrowser.tabs) if (!tab.closing) map.set(tab, index++);
    return map;
  },

  groupRow(win, group, owners = this.taskGroups(), positions = this.positions(win)) {
    const tabs = this.members(group), label = String(group.label ?? '').replace(CONTROL_CHARACTERS, ' ');
    return {
      id: this.groupId(group), windowId: this.windowId(win), index: positions.get(tabs[0]) ?? 0,
      label: label.slice(0, GROUP_LABEL), labelTruncated: label.length > GROUP_LABEL,
      color: GROUP_COLORS.includes(group.color) ? group.color : null, collapsed: group.collapsed === true,
      active: tabs.includes(win.gBrowser.selectedTab), owner: owners.has(group) ? 'ai' : 'user',
      tabs: tabs.slice(0, GROUP_MEMBERS).map(tab => this.tabId(tab)), tabCount: tabs.length, tabsTruncated: tabs.length > GROUP_MEMBERS,
    };
  },

  // Reads only: nothing is expanded, selected, loaded or regrouped to list it.
  listGroups({ window } = {}) {
    const win = this.findWindow(window);
    if (!win) return { error: 'window_not_found', window };
    const owners = this.taskGroups(), positions = this.positions(win), encoder = new TextEncoder(), groups = [];
    const all = this.liveGroups(win).map(group => [group, positions.get(this.members(group)[0]) ?? 0]).sort((a, b) => a[1] - b[1]).map(([group]) => group);
    let bytes = 0, truncated = false;
    for (const group of all) {
      const row = this.groupRow(win, group, owners, positions);
      const size = encoder.encode(JSON.stringify(row)).byteLength + 1;
      if (groups.length >= GROUP_ROWS || bytes + size > TABS_LIST_BYTES) { truncated = true; break; }
      bytes += size;
      groups.push(row);
    }
    return { windowId: this.windowId(win), groups, total: all.length, truncated };
  },

  // A label or color a request sets, checked before anything happens. A
  // color must also be one this window's group editor offers.
  groupInput(win, { label, color }) {
    if (label !== undefined && (typeof label !== 'string' || label.length > GROUP_LABEL || /[\u0000-\u001f\u007f]/.test(label))) return { error: 'group_invalid', field: 'label' };
    if (color !== undefined) {
      let offered = null;
      try { offered = win.customElements?.get?.('tabgroup-menu')?.COLORS ?? null; } catch { offered = null; }
      if (!GROUP_COLORS.includes(color) || (Array.isArray(offered) && !offered.includes(color))) return { error: 'group_invalid', field: 'color' };
    }
    return null;
  },

  // Tab ids a request names: one or more, each once, each an open tab.
  groupTabs(ids, field) {
    if (!Array.isArray(ids) || !ids.length || ids.length > GROUP_TABS) return { error: 'group_invalid', field };
    if (new Set(ids).size !== ids.length) return { error: 'group_invalid', field, reason: 'duplicate' };
    const found = [];
    for (const id of ids) {
      const item = this.findTab(id);
      if (!item) return { error: 'tab_not_found', tab: id };
      found.push(item);
    }
    return { found };
  },

  // Why `tab` (of window `home`) does not join a group of `dest` here, or null.
  // Firefox would adopt a tab of another window (across privacy too), unpin
  // a pinned one and take a split view's tabs along: none of that is done
  // behind the request's back.
  joinRefusal(home, dest, tab, aiTabs, tasks) {
    if (home !== dest) return 'other_window';
    if (tab.hidden) return 'hidden';
    if (tab.pinned) return 'pinned';
    if (tab.splitview) return 'split_view';
    if (aiTabs.has(tab) || (tab.group && tasks.has(tab.group))) return 'ai_task';
    if (this.busyClosing(home, tab)) return 'closing';
    return null;
  },

  // The user's groups the tabs are in now (Firefox moves a tab out of its
  // group when it joins another; the group goes once it is empty).
  sourcesOf(tabs, except = null) {
    const sources = [];
    for (const tab of tabs) if (tab.group && tab.group !== except && !sources.includes(tab.group)) sources.push(tab.group);
    return sources;
  },

  sourceRows(sources) {
    return sources.map(group => ({ id: this.groupId(group), removed: !group.isConnected || !this.members(group).length }));
  },

  // Why the group is not changed here (update, ungroup, close), or null.
  groupRefusal(win, group, tasks = this.taskGroups(), aiTabs = this.aiTabs()) {
    const tabs = this.members(group);
    if (tasks.has(group) || tabs.some(tab => aiTabs.has(tab))) return 'ai_task';
    if (tabs.some(tab => this.busyClosing(win, tab))) return 'closing';
    return null;
  },

  // The tab menu's Add to New Group for the tabs named, in that order, all of
  // one window (the one named), as a new group placed where the first of
  // them is. Firefox keeps the selection here; the tab menu would select the
  // first tab and open the group editor. Nothing else is changed: a lazy tab
  // stays unloaded (addTabGroup flushes the tabs' session state, which a
  // browser that is not loaded has none of).
  createGroup({ window, tabs: ids, label, color } = {}) {
    if (Services.startup.shuttingDown || this.quitting) return { error: 'stopping' };
    const win = this.findWindow(window);
    if (!win) return { error: 'window_not_found', window };
    const input = this.groupInput(win, { label, color });
    if (input) return input;
    const read = this.groupTabs(ids, 'tabs');
    if (read.error) return read;
    const aiTabs = this.aiTabs(), tasks = this.taskGroups();
    for (const { win: home, tab } of read.found) {
      const reason = this.joinRefusal(home, win, tab, aiTabs, tasks);
      if (reason) return { error: 'not_groupable', reason, tab: this.tabId(tab) };
    }
    if (typeof win.gBrowser.addTabGroup !== 'function') return { error: 'groups_unavailable' };
    const tabs = read.found.map(item => item.tab), before = tabs.map(tab => tab.group ?? null);
    const sources = this.sourcesOf(tabs);
    let group = null;
    try {
      group = win.gBrowser.addTabGroup(tabs, { insertBefore: tabs[0], ...(label !== undefined ? { label } : {}), ...(color !== undefined ? { color } : {}) });
    } catch {
      // Refused before it moved a tab: nothing happened. Otherwise it is not known how far it got.
      return tabs.every((tab, n) => (tab.group ?? null) === before[n]) ? { error: 'failed' } : { error: 'group_unconfirmed' };
    }
    const members = group ? this.members(group) : [];
    if (!group?.isConnected || members.length !== tabs.length || tabs.some(tab => !members.includes(tab))
        || (label !== undefined && group.label !== label) || (color !== undefined && group.color !== color)) return { error: 'group_unconfirmed' };
    return { group: this.groupRow(win, group), sourceGroups: this.sourceRows(sources) };
  },

  // Sets what is given, never a toggle, in this order: tabs in (group.addTabs,
  // at its end, in the order given), label, color, collapsed, tabs out
  // (gBrowser.ungroupTab: right after the group, in their order; not closed).
  // Everything is checked before the first change. A change Firefox throws on
  // ends the request there: what was changed before it stays changed and is
  // reported (outcome_unknown), nothing is changed back or tried again.
  // Collapsing keeps the selection (a selected tab in the group stays shown).
  updateGroup({ group: id, label, color, collapsed, add, remove } = {}) {
    if (Services.startup.shuttingDown || this.quitting) return { error: 'stopping' };
    const found = this.findGroup(id);
    if (!found) return { error: 'group_not_found', group: id };
    const { win, group } = found;
    if ([label, color, collapsed, add, remove].every(value => value === undefined)) return { error: 'group_invalid', field: 'group', reason: 'nothing' };
    const input = this.groupInput(win, { label, color });
    if (input) return input;
    if (collapsed !== undefined && typeof collapsed !== 'boolean') return { error: 'group_invalid', field: 'collapsed' };
    const adds = add === undefined ? { found: [] } : this.groupTabs(add, 'add');
    if (adds.error) return adds;
    const removes = remove === undefined ? { found: [] } : this.groupTabs(remove, 'remove');
    if (removes.error) return removes;
    if (adds.found.some(item => removes.found.some(other => other.tab === item.tab))) return { error: 'group_invalid', field: 'remove', reason: 'conflict' };
    const aiTabs = this.aiTabs(), tasks = this.taskGroups();
    const refused = this.groupRefusal(win, group, tasks, aiTabs);
    if (refused) return { error: 'not_group_changeable', reason: refused };
    const members = this.members(group);
    // A tab already in the group, or one to take out that is not in it, is no change.
    const adding = [], removing = [];
    for (const { win: home, tab } of adds.found) {
      if (members.includes(tab)) continue;
      const reason = this.joinRefusal(home, win, tab, aiTabs, tasks);
      if (reason) return { error: 'not_groupable', reason, tab: this.tabId(tab) };
      adding.push(tab);
    }
    for (const { tab } of removes.found) {
      if (!members.includes(tab)) continue;
      // Firefox's ungroupTab takes a split view out whole.
      if (tab.splitview) return { error: 'not_groupable', reason: 'split_view', tab: this.tabId(tab) };
      removing.push(tab);
    }
    // Its last tabs out: Firefox removes the group, so nothing else can be set on it.
    const emptied = members.length + adding.length === removing.length;
    if (emptied && [label, color, collapsed].some(value => value !== undefined)) return { error: 'group_invalid', field: 'remove', reason: 'emptied' };
    if ((adding.length && typeof group.addTabs !== 'function') || (removing.length && typeof win.gBrowser.ungroupTab !== 'function')) return { error: 'groups_unavailable' };
    const sources = this.sourcesOf(adding, group);
    const changed = [];
    let step = null;
    try {
      if (adding.length) { step = 'add'; group.addTabs(adding); changed.push('add'); }
      if (label !== undefined && group.label !== label) { step = 'label'; group.label = label; changed.push('label'); }
      if (color !== undefined && group.color !== color) { step = 'color'; group.color = color; changed.push('color'); }
      if (collapsed !== undefined && group.collapsed !== collapsed) { step = 'collapsed'; group.collapsed = collapsed; changed.push('collapsed'); }
      if (removing.length) {
        step = 'remove';
        for (const tab of [...removing].sort((a, b) => members.indexOf(b) - members.indexOf(a))) win.gBrowser.ungroupTab(tab);
        changed.push('remove');
      }
    } catch {
      return changed.length || step ? { error: 'group_partial', applied: changed, at: step } : { error: 'failed' };
    }
    const now = this.members(group), alive = group.isConnected && now.length > 0;
    const seen = alive === !emptied && adding.every(tab => now.includes(tab)) && removing.every(tab => !now.includes(tab) && this.findTab(this.tabId(tab)))
      && (!alive || ((label === undefined || group.label === label) && (color === undefined || group.color === color)
        && (collapsed === undefined || group.collapsed === collapsed)));
    if (!seen) return { error: 'group_partial', applied: changed, at: null };
    return { group: alive ? this.groupRow(win, group) : null, removed: !alive, changed, sourceGroups: this.sourceRows(sources) };
  },

  // The group editor's Ungroup (group.ungroupTabs): its tabs stay open where
  // the group was, in their order, with their documents and history; the
  // group goes. A split view in it comes out whole, as Firefox does.
  ungroupGroup({ group: id } = {}) {
    if (Services.startup.shuttingDown || this.quitting) return { error: 'stopping' };
    const found = this.findGroup(id);
    if (!found) return { error: 'group_not_found', group: id };
    const { win, group } = found;
    const refused = this.groupRefusal(win, group);
    if (refused) return { error: 'not_group_changeable', reason: refused };
    if (typeof group.ungroupTabs !== 'function') return { error: 'groups_unavailable' };
    const tabs = this.members(group), ids = tabs.map(tab => this.tabId(tab));
    try { group.ungroupTabs(); } catch {
      return this.members(group).length === tabs.length ? { error: 'failed' } : { error: 'group_unconfirmed' };
    }
    const alive = group.isConnected && this.members(group).length > 0;
    const kept = ids.every(tabId => { const now = this.findTab(tabId); return now && now.win === win && !now.tab.group; });
    if (alive || !kept) return { error: 'group_unconfirmed' };
    return { mode: 'ungroup', group: id, tabs: ids.slice(0, GROUP_MEMBERS), tabCount: ids.length, tabsTruncated: ids.length > GROUP_MEMBERS };
  },

  // ── Closed tabs (tabs closed, tabs reopen) ──────────────────────────────
  // A window's closed tabs are SessionStore's, the list behind History >
  // Recently Closed Tabs: getClosedTabDataForWindow merges the window's own
  // closed tabs and its closed tab groups' tabs, most recently closed first,
  // and undoCloseTab takes an index into that same list. Firefox's closedId
  // names one entry for the session (#nextClosedId, never handed out again);
  // with its closedAt it is what a ref stands for here, so a ref keeps naming
  // its entry while the list changes order (a later close, a closed group
  // merged in, another entry forgotten or reopened) and names nothing once its
  // entry is gone. Refs are kept in memory only, as ids and times: no URL or
  // title. An entry is saved when its tab closes, or only once the tab's last
  // state arrives from its content process, which may also drop it again
  // (#onFinalTabStateUpdateComplete): the list is read anew for each request.
  closedRefs: new Map(),
  closedKeys: new Map(),

  closedEntries(win) {
    if (!('__SSi' in win)) return { error: 'untracked' };
    let entries;
    try { entries = SessionStore.getClosedTabDataForWindow(win); } catch { return { error: 'untracked' }; }
    return Array.isArray(entries) ? { entries: entries.filter(entry => Number.isSafeInteger(entry?.closedId)) } : { error: 'untracked' };
  },

  closedKey: (windowId, entry) => `${windowId} ${entry.closedId} ${entry.closedAt}`,

  // The ref an entry of this window has, or the one it would get (not kept yet).
  closedRefOf(windowId, entry) {
    const known = this.closedKeys.get(this.closedKey(windowId, entry));
    if (known) return known;
    let ref;
    do ref = 'c' + hex().slice(0, 16); while (this.closedRefs.has(ref));
    return ref;
  },

  // Keeps an entry's ref (closedRefOf) as its most recently used: closedRefs
  // is in order of use, the least recently listed first. Nothing is dropped
  // here: boundClosed does that once an answer is made, so an answer's refs
  // are its last ones.
  closedRef(windowId, entry, ref = this.closedRefOf(windowId, entry)) {
    const key = this.closedKey(windowId, entry);
    this.closedRefs.delete(ref);
    this.closedKeys.set(key, ref);
    this.closedRefs.set(ref, { windowId, closedId: entry.closedId, closedAt: entry.closedAt, key });
    return ref;
  },

  // At most CLOSED_REFS refs: the least recently used go. The answer just
  // made used its refs last and has at most CLOSED_ROWS (< CLOSED_REFS) of
  // them, so it keeps every one.
  boundClosed() {
    for (const ref of [...this.closedRefs.keys()]) {
      if (this.closedRefs.size <= CLOSED_REFS) break;
      this.dropClosed(ref);
    }
  },

  dropClosed(ref) {
    const item = this.closedRefs.get(ref);
    if (item) { this.closedRefs.delete(ref); this.closedKeys.delete(item.key); }
  },

  // One entry as tabs closed lists it: what names and describes it, never its
  // session state (form data, scroll, storage, typed text).
  closedRow(win, entry, ref) {
    const state = entry.state && typeof entry.state === 'object' ? entry.state : {};
    const entries = Array.isArray(state.entries) ? state.entries : [];
    // SessionStore's index is 1-based; its historyIndex clamps it the same way.
    const active = Math.max(0, Math.min((Number.isSafeInteger(state.index) && state.index > 0 ? state.index : entries.length) - 1, entries.length - 1));
    const spec = typeof entries[active]?.url === 'string' ? entries[active].url : '';
    const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(spec)?.[1].toLowerCase() ?? '';
    const at = Number.isFinite(entry.closedAt) ? new Date(entry.closedAt) : null;
    return { id: ref, windowId: this.windowId(win), index: Number.isSafeInteger(entry.pos) && entry.pos >= 0 ? Math.min(entry.pos, 100000) : 0,
      pinned: state.pinned === true, private: PrivateBrowsingUtils.isWindowPrivate(win), group: entry.closedInTabGroupId != null,
      page: pageKind(spec, scheme, spec), url: spec.slice(0, TAB_URL), urlTruncated: spec.length > TAB_URL,
      title: String(entry.title || '').replace(/\s+/g, ' ').trim().slice(0, TAB_TITLE), closedAt: at && !Number.isNaN(at.getTime()) ? at.toISOString() : null };
  },

  // One window's closed tabs, most recently closed first, up to CLOSED_ROWS and
  // TABS_LIST_BYTES. Reading opens and writes nothing. Only the rows answered
  // get a ref (or keep theirs, now most recently used); an entry past the
  // bound keeps a ref it has, as it is still in the list.
  listClosed({ window } = {}) {
    const win = this.findWindow(window);
    if (!win) return { error: 'window_not_found', window };
    const read = this.closedEntries(win);
    if (read.error) return read;
    const windowId = this.windowId(win), encoder = new TextEncoder(), closedTabs = [];
    let bytes = 0, truncated = false;
    for (const entry of read.entries) {
      const row = this.closedRow(win, entry, this.closedRefOf(windowId, entry));
      const size = encoder.encode(JSON.stringify(row)).byteLength + 1;
      if (bytes + size > TABS_LIST_BYTES || closedTabs.length >= CLOSED_ROWS) { truncated = true; break; }
      bytes += size;
      this.closedRef(windowId, entry, row.id);
      closedTabs.push(row);
    }
    // Entries gone from this window's list, and windows gone: their refs name nothing.
    const live = new Set([...this.liveWindows()].map(item => this.windowId(item)));
    const listed = new Set(read.entries.map(entry => this.closedKey(windowId, entry)));
    for (const [ref, item] of [...this.closedRefs]) if (!live.has(item.windowId) || (item.windowId === windowId && !listed.has(item.key))) this.dropClosed(ref);
    this.boundClosed();
    return { windowId, closedTabs, total: read.entries.length, truncated };
  },

  // Live AI task groups of this window (BesidePages): a closed tab that would
  // come back into one is not reopened.
  aiGroups(win) {
    const groups = new Set();
    try { for (const task of BesidePages.tasks.values()) if (task.win === win && task.group?.isConnected && task.group.id != null) groups.add(String(task.group.id)); } catch { /* no tasks */ }
    return groups;
  },

  // History > Recently Closed Tabs' reopen of one entry (SessionStore.undoCloseTab
  // with that window as source and target, so it comes back at its position):
  // the named entry, or without one the most recently closed, chosen and
  // reopened in this one step. SessionStore selects the new tab in that window
  // and restores it (its history, container, pinned state and open tab group);
  // the window is not focused here. Unlike the menu, a lone empty tab of the
  // window is not closed. Answered when the restore started (SSTabRestoring),
  // finished (SSTabRestored), or after REOPEN_WAIT without either.
  reopenTab({ window, closedTab } = {}) {
    if (Services.startup.shuttingDown || this.quitting) return { error: 'stopping' };
    const win = this.findWindow(window);
    if (!win) return { error: 'window_not_found', window };
    const windowId = this.windowId(win);
    const known = closedTab === undefined ? null : this.closedRefs.get(closedTab);
    if (closedTab !== undefined && known?.windowId !== windowId) return { error: 'closed_tab_not_found', closedTab, window };
    if (this.closing?.window === windowId || this.closes.some(item => item.window === windowId)) return { error: 'not_reopenable', reason: 'closing' };
    const read = this.closedEntries(win);
    if (read.error) return read;
    const index = known ? read.entries.findIndex(entry => entry.closedId === known.closedId && entry.closedAt === known.closedAt) : read.entries.length ? 0 : -1;
    if (index < 0) {
      if (!known) return { error: 'no_closed_tabs' };
      this.dropClosed(closedTab);
      return { error: 'closed_tab_not_found', closedTab, window };
    }
    const entry = read.entries[index], ref = closedTab ?? this.closedRef(windowId, entry), row = this.closedRow(win, entry, ref);
    this.boundClosed();
    const group = entry.state?.groupId;
    if (group != null && this.aiGroups(win).has(String(group))) return { error: 'not_reopenable', reason: 'ai_task' };
    let tab = null;
    try { tab = SessionStore.undoCloseTab(win, index, win); } catch { tab = null; }
    const after = this.closedEntries(win);
    const listed = !after.error && after.entries.some(item => item.closedId === entry.closedId && item.closedAt === entry.closedAt);
    // Refused before it acted: the entry is still there and nothing opened.
    if (!tab && listed) return { error: 'failed' };
    this.dropClosed(ref);
    const shown = tab ? this.findTab(this.tabId(tab)) : null;
    if (!shown || shown.tab !== tab || shown.win !== win || listed) return { error: 'reopen_unknown' };
    const id = this.tabId(tab);
    let restore = 'waiting', wake = null;
    const restoring = () => { if (restore === 'waiting') restore = 'restoring'; wake?.(); };
    const restored = () => { restore = 'restored'; wake?.(); };
    tab.addEventListener('SSTabRestoring', restoring);
    tab.addEventListener('SSTabRestored', restored);
    return new Promise(resolve => {
      const timer = setTimeout(() => wake(), REOPEN_WAIT);
      wake = () => {
        wake = null;
        clearTimeout(timer);
        try { tab.removeEventListener('SSTabRestoring', restoring); tab.removeEventListener('SSTabRestored', restored); } catch { /* gone */ }
        resolve(() => {
          const now = this.findTab(id);
          if (!now || now.tab !== tab) return { error: 'reopened_closed' };
          return { tab: this.tabRowOf(now.win, tab), closedTab: row, restore };
        });
      };
      if (restore !== 'waiting') wake();
    });
  },

  // ── Navigations (tabs open, navigate, back, forward, reload) ────────────
  // The last navigation this control asked for in each tab, kept with the
  // tab's permanentKey (so it moves with the tab) until a newer one replaces
  // it. Firefox gives no id for a load, so one is linked to its request by
  // what its web progress reports, in order: its start (STATE_START of the
  // top-level document, whose channel's originalURI is the target, also
  // across redirects), its document (onLocationChange: the new window global),
  // and its end (STATE_STOP). Another navigation that starts or commits in
  // the tab first supersedes it; a beforeunload "stay" declines it. Nothing is
  // guessed: a navigation without such evidence is not reported as done.
  navigations: new WeakMap(),

  // uri: the target, or the URIs one target may be reported by (a history
  // entry's URI and original URI). cause: the command that asked for it.
  // entry: for a back/forward, the session history entry's ID; reloadFlag:
  // its document is reported as a reload (a loaded tab's reload).
  beginNavigation(tab, uri, previous, kind, cause) {
    const key = this.keyOf(tab);
    const before = this.navigations.get(key);
    if (before && !NAVIGATION_FINAL.has(before.state)) this.endNavigation(before, 'superseded', 'newer_request');
    else if (before) this.release(before);
    const targets = Array.isArray(uri) ? uri : [uri];
    const record = { id: 'n' + hex().slice(0, 16), key, uri: targets[0], targets, cause, entry: null, reloadFlag: false, kind, previous,
      state: kind === 'initial' ? 'loaded' : 'requested', document: null,
      errorPage: false, reason: null, foreign: false, failed: false, grace: false, timer: null, idle: null, progress: null, listener: null, wins: [], dialog: null,
      dialogs: 0, dialogWin: null, prompt: false, promptMoved: false, promptWin: null, bypass: null };
    this.navigations.set(key, record);
    return record;
  },

  // The record's listeners: the tab's top-level web progress (the browsing
  // context's: it stays the tab's across process switches and moves to
  // another window) and the dialogs of the windows that held the tab.
  follow(record) {
    const holder = this.holderOf(record);
    const browser = holder?.browser;
    const progress = browser?.webProgress;
    if (typeof progress?.addProgressListener !== 'function') { this.endNavigation(record, 'unknown', 'unobservable'); return; }
    record.listener = {
      onStateChange: (webProgress, request, flags, status) => this.navigationState(record, webProgress, request, flags, status),
      onLocationChange: (webProgress, request, location, flags) => this.navigationLocation(record, webProgress, request, location, flags),
      QueryInterface: ChromeUtils.generateQI(['nsIWebProgressListener', 'nsISupportsWeakReference']),
    };
    record.progress = progress;
    progress.addProgressListener(record.listener, NAVIGATION_MASK());
    // A beforeunload dialog this load opened (DOMWillOpenModalDialog,
    // inPermitUnload), closed with "stay" (PromptParent's DOMModalDialogClosed
    // on the tab's browser: areLeaving false). Heard in the window that holds
    // the tab (a XUL browser has no ownerGlobal), and after a move also in the
    // window it moved to: the close is dispatched to the browser that embeds
    // the page then. A prompt that a move to another window closed (its
    // dialog box aborts on the old tab's TabClose, and an aborted prompt never
    // lets the page unload) stopped the navigation; no person said stay. A
    // window's last tab gets no TabClose: its prompt is aborted when its old
    // window unloads, and the close then reaches the window it moved to. So a
    // prompt closed while the tab is in another window than the one it opened
    // in was closed by a move, whichever way the move was heard.
    // A reload of a page sent with POST asks first whether to send it again
    // (nsDocShell::ConfirmRepost: PromptCollection.confirmRepost, a confirmEx
    // over the tab, which no page can open); "Cancel" (areLeaving false) means
    // no reload, the person's choice. Dialogs open over the tab (dialogs) keep
    // a back, forward or reload waiting (watchIdle).
    record.dialog = event => {
      const detail = event?.detail;
      if (event?.target?.permanentKey !== record.key || NAVIGATION_FINAL.has(record.state)) return;
      if (event.type === 'DOMWillOpenModalDialog') {
        record.dialogs++;
        if (record.state === 'requested') record.dialogWin = this.holderOf(record)?.win ?? null;
        if (detail?.inPermitUnload === true && record.state === 'requested') { record.prompt = true; record.promptWin = record.dialogWin; }
        return;
      }
      record.dialogs = Math.max(0, record.dialogs - 1);
      const now = this.holderOf(record)?.win ?? null;
      if (detail?.promptType === 'confirmEx' && record.cause === 'reload' && record.state === 'requested' && detail.areLeaving === false) {
        const moved = Boolean(record.dialogWin && now && now !== record.dialogWin);
        this.endNavigation(record, moved ? 'stopped' : 'declined', moved ? 'prompt_aborted' : 'repost');
        return;
      }
      if (detail?.promptType !== 'beforeunload') return;
      const moved = record.promptMoved || Boolean(record.prompt && record.promptWin && now && now !== record.promptWin);
      record.prompt = record.promptMoved = false;
      record.promptWin = null;
      if (detail.areLeaving === false && record.state === 'requested') this.endNavigation(record, moved ? 'stopped' : 'declined', moved ? 'prompt_aborted' : 'beforeunload');
    };
    this.hear(record, holder.win);
  },

  hear(record, win) {
    for (const type of DIALOG_EVENTS) win.addEventListener(type, record.dialog, true);
    record.wins.push(win);
  },

  // After the tab moved: its record also hears the window that holds it now,
  // and follows the web progress of the browser it has there.
  rehome(record) {
    const holder = this.holderOf(record);
    if (!holder || !record.listener) return;
    if (!record.wins.includes(holder.win)) this.hear(record, holder.win);
    if (!holder.tab.linkedPanel) return;
    const progress = holder.browser.webProgress;
    if (progress === record.progress || typeof progress?.addProgressListener !== 'function') return;
    try { record.progress?.removeProgressListener(record.listener); } catch { /* the old browser is gone */ }
    record.progress = progress;
    progress.addProgressListener(record.listener, NAVIGATION_MASK());
  },

  // `tab` is closing because `by` (in another window) adopted it.
  adopted(tab, by) {
    const key = this.keyOf(tab);
    const record = this.navigations.get(key);
    if (record?.prompt && record.state === 'requested') record.promptMoved = true;
    // The adopting tab is already in its window: the closed prompt's event,
    // whenever it comes, is dispatched there.
    if (record?.listener) {
      for (const win of this.liveWindows()) if (win.gBrowser.tabs.includes(by) && !record.wins.includes(win)) this.hear(record, win);
    }
    // Its TabOpen may not have been heard (a window not tracked yet). A tab
    // whose state is copied (pending) is settled now; a loaded tab's browsers
    // (and their permanentKeys) are swapped after TabClose.
    if (!this.adoptions.has(by)) this.adoptions.set(by, { key, from: tab });
    this.settleAdoption(by);
    Services.tm.dispatchToMainThread(() => this.settleAdoption(by, true));
  },

  // `by` opened in `win` to adopt `tab` (TabOpen, before the browsers are
  // swapped: the move may still be refused, and then `by` is removed). The
  // tab's navigation also hears `win`, where the prompt's close is dispatched
  // once the page is there; whether its prompt was closed by a move is decided
  // by where the tab is then (dialog). What is kept for the tab is carried
  // once the move is settled, when `by` is still open. `tab` may itself have
  // adopted a tab just before (moved on again): that move is settled first.
  adopting(tab, by, win) {
    const key = this.keyOf(tab);
    this.adoptions.set(by, { key, from: tab });
    const record = this.navigations.get(key);
    if (record?.listener && !record.wins.includes(win)) this.hear(record, win);
    Services.tm.dispatchToMainThread(() => this.settleAdoption(by, true));
  },

  // The move of the tab that `tab` adopted is settled once that tab left its
  // window (closing, removed, or its window closed: a window's last tab gets
  // no TabClose) and, when their browsers are swapped (the adopted tab was
  // not pending: swapBrowsersAndCloseOther's isPending), once `tab` has the
  // swapped key; until that swap (within the move: its TabClose comes first)
  // that key is the tab's (returned). Before the adopted tab left it is the
  // one its id names; a move refused (adoptTab removes `tab`) carries
  // nothing. A moved tab already closing again (also adopted on) still gets
  // what was kept, for whatever adopts it. `last`: the task after the move,
  // when nothing is about to be swapped any more. It only reads the tabs:
  // none is loaded, selected or focused.
  settleAdoption(tab, last = false) {
    const adoption = this.adoptions.get(tab);
    if (!adoption) return null;
    const { key, from } = adoption;
    const home = from.documentGlobal ?? from.ownerDocument?.defaultView;
    if (!from.closing && from.isConnected && home?.closed !== true) {
      if (tab.closing || !tab.isConnected) this.adoptions.delete(tab);
      return null;
    }
    if (!last && !tab.closing && (tab.permanentKey || tab) !== key && !from.hasAttribute?.('pending') && (from.permanentKey || from) === key) return key;
    this.adoptions.delete(tab);
    this.carry(key, tab);
    return null;
  },

  // What was kept with `key` (the tab's id, its navigation) is the adopting
  // tab's: the same key when Firefox swapped the browsers, or carried over to
  // its own key when it copied a tab that was not loaded.
  carry(key, tab) {
    if (!tab) return;
    const now = tab.permanentKey || tab;
    if (now !== key) {
      // The moved tab's id, also over one its own key got while it opened
      // (named before its move was settled): it is that tab now.
      const id = this.tabIds.get(key);
      if (id) this.tabIds.set(now, id);
      const kept = this.navigations.get(key);
      if (kept && !this.navigations.has(now)) { this.navigations.set(now, kept); kept.key = now; }
    }
    if (tab.closing) return;
    const record = this.navigations.get(now);
    if (record) this.rehome(record);
  },

  // The open tab a navigation is kept with: its window, tab and browser.
  holderOf(record) {
    for (const win of this.liveWindows()) for (const tab of win.gBrowser.tabs) if (!tab.closing && this.keyOf(tab) === record.key) return { win, tab, browser: tab.linkedBrowser };
    return null;
  },

  browserOf(record) {
    return this.holderOf(record)?.browser ?? null;
  },

  release(record) {
    this.unbypass(record);
    record.grace = false;
    clearTimeout(record.timer);
    clearTimeout(record.idle);
    record.timer = record.idle = null;
    try { record.progress?.removeProgressListener(record.listener); } catch { /* the tab is gone */ }
    for (const win of record.wins) {
      try { for (const type of DIALOG_EVENTS) win.removeEventListener(type, record.dialog, true); } catch { /* the window is gone */ }
    }
    record.wins = [];
    record.progress = record.listener = record.dialog = record.promptWin = record.dialogWin = null;
  },

  endNavigation(record, state, reason = null) {
    this.unbypass(record);
    record.state = state;
    record.reason = reason;
    // Stopped before its own document: keep watching a moment for the navigation that may have replaced it.
    if (state === 'stopped' && reason === 'aborted' && record.progress) {
      record.grace = true;
      clearTimeout(record.timer);
      record.timer = setTimeout(() => this.release(record), NAVIGATION_GRACE);
      return;
    }
    this.release(record);
  },

  // The document this navigation committed: the tab's window global then,
  // when it is a new one.
  commit(record, kind, errorPage) {
    const inner = this.browserOf(record)?.browsingContext?.currentWindowGlobal?.innerWindowId;
    const document = Number.isSafeInteger(inner) && inner >= 0 ? 'd' + inner : null;
    record.document = kind === 'same_document' ? document : document !== record.previous ? document : null;
    record.kind = kind;
    record.errorPage = errorPage;
    record.state = 'committed';
  },

  navigationState(record, webProgress, request, flags, status) {
    if ((NAVIGATION_FINAL.has(record.state) && !record.grace) || !webProgress?.isTopLevel) return;
    const W = Ci.nsIWebProgressListener;
    // The top-level document's load (its window and network), not a subresource's.
    if (!(flags & W.STATE_IS_WINDOW) || !(flags & W.STATE_IS_NETWORK)) return;
    const origin = originOf(request), ours = this.isTarget(record, origin);
    if (flags & W.STATE_START) {
      // A lazy tab's bypass is for its restore's load (bypassRestore): any
      // other load starting in the tab ends it (a second start is a new load:
      // the parent's web progress drops a process switch's repeated one).
      if (record.bypass && (!ours || record.bypass.started || record.grace)) this.unbypass(record);
      else if (record.bypass) record.bypass.started = true;
      if (record.grace) { if (!ours) { record.state = 'superseded'; record.reason = 'other_navigation'; this.release(record); } return; }
      if (ours) { if (record.state === 'requested') record.state = 'started'; return; }
      // The error page of this navigation's own failed load.
      if (record.failed && ERROR_PAGE.test(origin?.spec ?? '')) return;
      // A load that began before this one reached the tab (this one replaces it), or one that replaced this one.
      if (record.state === 'requested') record.foreign = true;
      else this.endNavigation(record, 'superseded', 'other_navigation');
      return;
    }
    // That load's stop: the page and its frames have loaded (their loads keep the document's onload, and so this stop, waiting).
    if (flags & W.STATE_STOP && record.bypass?.started) this.unbypass(record);
    if (!(flags & W.STATE_STOP) || record.grace) return;
    // Before this navigation was seen starting, a stop is an earlier load's.
    if (record.state === 'requested') return;
    if (record.state === 'committed') {
      if (status === Cr.NS_BINDING_ABORTED && !record.errorPage) this.endNavigation(record, 'stopped', 'aborted');
      else this.endNavigation(record, 'loaded');
      return;
    }
    // Started, no document yet.
    if (status === Cr.NS_BINDING_ABORTED) this.endNavigation(record, 'stopped', 'aborted');
    else if (Components.isSuccessCode(status)) this.endNavigation(record, 'stopped', 'no_document');
    else if (!record.failed) {
      // A failed load shows its error page next; without one it stopped.
      record.failed = true;
      record.timer = setTimeout(() => { if (record.state === 'started') this.endNavigation(record, 'stopped', 'failed'); }, NAVIGATION_GRACE);
    }
  },

  navigationLocation(record, webProgress, request, location, flags) {
    if ((NAVIGATION_FINAL.has(record.state) && !record.grace) || !webProgress?.isTopLevel) return;
    const W = Ci.nsIWebProgressListener;
    // SessionStore restoring the tab sets the URI of the document it has
    // (RestoreDocShellState -> SetCurrentURIForSessionStore: no request, no
    // load): no navigation's document, and no other navigation. A lazy tab's
    // reload hears it before its load starts (SSTabRestoring, then the load).
    if (flags & W.LOCATION_CHANGE_SESSION_STORE) return;
    if (flags & W.LOCATION_CHANGE_SAME_DOCUMENT) {
      // A fragment of the page shown (or, for a back or forward, an entry of
      // this document: a fragment or a pushState): the navigation ends in the
      // same document. A reload never does.
      if (record.state === 'requested' && !record.foreign && !record.grace && record.cause !== 'reload' && this.isTarget(record, location) && (record.entry === null || this.atEntry(record) !== false)) {
        this.commit(record, 'same_document', false);
        this.endNavigation(record, 'loaded');
      }
      return;
    }
    if (record.grace) { record.state = 'superseded'; record.reason = 'other_navigation'; this.release(record); return; }
    const origin = originOf(request), errorPage = Boolean(flags & W.LOCATION_CHANGE_ERROR_PAGE);
    // Without a request, the tab's initial about:blank document under another
    // URI is not a load's document: nothing has loaded in the tab yet.
    if (!origin && !errorPage && this.initialDocument(record)) return;
    if (record.state === 'committed') { this.endNavigation(record, 'superseded', 'other_navigation'); return; }
    // This navigation's document: its request (redirects included), or (no
    // request reported, nothing else started) its target. An error page is
    // Firefox's answer to the load that started (or failed) here: its request
    // is that load's, or one of Firefox's own error documents.
    // A back or forward's document is shown once the session history is at
    // its entry (a page at the same URL elsewhere in the history is not it);
    // a loaded tab's reload's document is marked as a reload.
    const ours = (errorPage ? (origin && !ERROR_PAGE.test(origin.spec) ? this.isTarget(record, origin) : record.failed || record.state === 'started')
      : origin ? this.isTarget(record, origin) : !record.foreign && this.isTarget(record, location))
      && (record.entry === null || this.atEntry(record) !== false)
      && (!record.reloadFlag || errorPage || Boolean(flags & W.LOCATION_CHANGE_RELOAD));
    if (ours) {
      this.commit(record, 'load', errorPage);
      // After its load's stop (failed), Firefox reports no stop for the error
      // page (Firefox 157): its document is the end, once it is known.
      if (errorPage && record.failed) this.errorPageShown(record);
      return;
    }
    // The first document of a new tab, before its load reports anything.
    if (record.state === 'requested' && !record.foreign && !origin && location?.spec === 'about:blank') return;
    this.endNavigation(record, 'superseded', 'other_navigation');
  },

  // Whether the tab shows its initial about:blank document (WindowGlobalParent.isInitialDocument).
  initialDocument(record) {
    try { return this.browserOf(record)?.browsingContext?.currentWindowGlobal?.isInitialDocument === true; }
    catch { return false; }
  },

  // The error page of a load that already stopped: loaded with its document.
  // Until that document is known the record stays committed and followed.
  errorPageShown(record) {
    if (record.document !== null) this.endNavigation(record, 'loaded');
  },

  // The tab's last navigation as the CLI sees it (null: none asked here).
  navigationRow(tab, document) {
    const record = this.navigations.get(this.keyOf(tab));
    if (!record) return null;
    // A tab opened on about:blank shows its first document. A committed load
    // whose new window global was not known yet gets it once it is.
    if (record.kind === 'initial' && record.document === null) record.document = document;
    if (record.kind === 'load' && record.state === 'committed' && record.document === null && document !== null && document !== record.previous) {
      record.document = document;
      if (record.errorPage && record.failed) this.errorPageShown(record);
    }
    return { id: record.id, cause: record.cause, state: record.state, kind: record.kind, document: record.document, errorPage: record.errorPage, reason: record.reason };
  },

  // ── Closes (window.close, tab.close) ────────────────────────────────────
  // Accepted here and run in a later task, one at a time, like a quit.
  requestClose(args) {
    const { operation: id, kind } = args || {};
    if (typeof id !== 'string' || !OPERATION_ID.test(id) || !CLOSE_KINDS.includes(kind)) throw new Error('Invalid operation');
    if (Services.startup.shuttingDown || this.quitting) return { accepted: false, reason: 'stopping' };
    const present = kind === 'window.close' ? this.findWindow(args.window) : kind === 'tab.close' ? this.findTab(args.tab) : this.findGroup(args.group);
    if (!present) return { accepted: false, reason: 'gone' };
    // A task's group, or a group holding a task's tab, is the conversation's.
    if (kind === 'group.close' && this.groupRefusal(present.win, present.group) === 'ai_task') return { accepted: false, reason: 'ai_task' };
    if (this.closes.length >= CLOSE_QUEUE) return { accepted: false, reason: 'busy' };
    this.closes.push({ id, kind, window: args.window, tab: args.tab, group: args.group });
    this.scheduleClose();
    return { accepted: true };
  },

  // At most one task waits to run the next close.
  scheduleClose() {
    if (this.closing || this.closeScheduled || !this.closes.length) return;
    this.closeScheduled = true;
    Services.tm.dispatchToMainThread(() => { this.closeScheduled = false; void this.nextClose(); });
  },

  // Only a close still waiting for its turn can be dropped.
  cancelClose(id) {
    const index = this.closes.findIndex(entry => entry.id === id);
    if (index < 0) return { cancelled: false };
    this.closes.splice(index, 1);
    return { cancelled: true };
  },

  // members (a group close once Firefox's close ran, unless all closed): the
  // ids of its tabs closed, moved and open, sent within one control-event line
  // (closeTabsWithin: whole counts, ids as many as fit). Never left out for size:
  // the final step always fits (without tabs only if not even the counts do).
  closeProgress(id, step, members = null) {
    const event = { name: 'close.progress', operation: id, step };
    const tabs = members ? closeTabsWithin(event, members) : null;
    this.writer?.send({ type: 'control-event', event: { ...event, ...(tabs ? { tabs } : {}) } });
  },

  async nextClose() {
    if (this.closing) return;
    const entry = this.closes.shift();
    if (!entry) return;
    this.closing = entry;
    try { await this.runClose(entry); }
    finally {
      this.closing = null;
      this.scheduleClose();
    }
  },

  // What the tab's close button does (removeTab: beforeunload, and for the
  // window's last tab the window's close checks), and what the window's close
  // button does (WindowIsClosing: the many-tabs warning and every tab's
  // beforeunload, then close). A person deciding in a dialog is reported
  // (prompt); their "no" is declined, a "no" without any dialog is refused.
  // Nothing here answers or skips a dialog.
  //
  // A tab can be moved to another window while its beforeunload check waits
  // (a drag in the app: adoptTab). Firefox then fires the tab's TabClose
  // (adoptedBy), which aborts the prompt over it (TabDialogBox); removeTab
  // returns with the old tab element closing and gone, while the page lives
  // on in the other window with the same id. The window's last tab gets no
  // TabClose (#beginRemoveTab returns before it when the move closes the
  // window): its window closes, which aborts the prompt, and its old element
  // is left in that closed window. Either way the tab is not closed: found
  // alive in another window, it is moved (aborted when the prompt was open),
  // and no person said stay. A window close whose check was stopped by a move
  // that left the window open is aborted the same way; a window the move
  // closed is closed (its tab lives on elsewhere).
  async runClose(entry) {
    if (entry.kind === 'group.close') return this.runGroupClose(entry);
    let prompts = 0;
    const observer = { observe: (_subject, topic) => { if (topic === PROMPT_TOPIC && prompts < PROMPT_REPORTS) { prompts++; this.closeProgress(entry.id, 'prompt'); } } };
    let step = 'failed', closed = null, letGo = false, moves = null;
    Services.obs.addObserver(observer, PROMPT_TOPIC);
    const moved = () => {
      const seen = moves ? [...moves.seen] : [];
      // No TabClose for it (its window's last tab): the tab itself, alive in another window.
      if (!seen.length && moves?.tab) {
        const now = this.findTab(entry.tab);
        if (now && now.win !== moves.win) seen.push({ prompt: moves.prompting.has(moves.key) });
      }
      return seen.length ? (seen.some(item => item.prompt) ? 'aborted' : moves.tab ? 'moved' : null) : null;
    };
    try {
      if (entry.kind === 'tab.close') {
        const found = this.findTab(entry.tab);
        if (!found) step = 'gone';
        // Without Firefox's own tab close (and its beforeunload check) nothing is closed.
        else if (typeof found.win.gBrowser?.removeTab !== 'function') step = 'unguarded';
        else {
          this.closeProgress(entry.id, 'closing');
          const { win, tab } = found;
          moves = this.watchMoves(win, tab);
          win.gBrowser.removeTab(tab, { animate: false });
          closed = () => win.closed || tab.closing || !tab.isConnected;
        }
      } else {
        const win = this.findWindow(entry.window);
        if (!win) step = 'gone';
        // The window's close checks (beforeunload, the many-tabs warning) are
        // required: without them, or with an answer that is not yes or no,
        // the window is not closed.
        else if (typeof win.WindowIsClosing !== 'function') step = 'unguarded';
        else {
          this.closeProgress(entry.id, 'closing');
          moves = this.watchMoves(win, null);
          const verdict = win.WindowIsClosing();
          if (typeof verdict !== 'boolean') step = 'unguarded';
          else {
            letGo = verdict;
            if (letGo && !win.closed) win.close();
            closed = () => win.closed;
          }
        }
      }
      // A window its checks let go may finish closing a moment later.
      if (letGo && !closed()) await this.until(closed, CLOSE_WAIT);
      // A tab that moved is never closed by this; a window is aborted only when its check said no.
      const away = entry.kind === 'tab.close' || !letGo ? moved() : null;
      if (away) step = away;
      else if (closed) step = closed() ? 'closed' : prompts ? 'declined' : 'refused';
    } catch {
      step = moved() ?? (closed?.() ? 'closed' : 'failed');
    } finally {
      Services.obs.removeObserver(observer, PROMPT_TOPIC);
      moves?.stop();
    }
    this.closeProgress(entry.id, step);
  },

  // The group editor's Delete Group (removeTabGroup): its tabs close, the
  // group with them (SessionStore keeps it as a closed group, History >
  // Recently Closed). Firefox's own beforeunload check for those tabs
  // (runBeforeUnloadForTabs, what removeTabGroup runs first) asks first, and a
  // person may stay. removeTabGroup then closes the group's tabs as they are by
  // then, unchecked; so its check is run here on the tabs the group had when
  // the close began, and the group is closed (removeTabGroup, its check
  // skipped) only if it still has exactly those tabs, in the same step. A tab
  // that joined, left, closed or moved to another window meanwhile closes
  // nothing (changed; a moved tab whose prompt was open: aborted, nobody said
  // stay). A group holding every tab of its window closes its window as
  // Firefox does (closeWindow: its many-tabs warning, then the window's
  // canClose, CanCloseWindow, which asks every tab's beforeunload again, in
  // nested event loops inside removeTabGroup). So once removeTabGroup was
  // called, the answer is what became of each tab the close began with: alive
  // in another window (moved; its prompt open then: aborted, never a person's
  // stay), still in its window (open: a person stayed, or the close was
  // refused), or closed; some closed and some not is partial, each named.
  // Without Firefox's check or its close nothing is closed (unguarded).
  async runGroupClose(entry) {
    let prompts = 0, asked = 0, since = 0, step = 'failed', settled = null, fates = null, moves = null, tabs = [], keys = [], win = null;
    const observer = { observe: (_subject, topic) => { if (topic !== PROMPT_TOPIC) return; asked++; if (prompts < PROMPT_REPORTS) { prompts++; this.closeProgress(entry.id, 'prompt'); } } };
    Services.obs.addObserver(observer, PROMPT_TOPIC);
    // A tab of the group alive in another window now (its TabClose with
    // adoptedBy, or, a window's last tab, none: found by its id elsewhere).
    const away = () => {
      const seen = moves ? [...moves.seen] : [];
      if (!seen.length) {
        entry.members?.forEach((id, n) => { const now = this.findTab(id); if (now && now.win !== win) seen.push({ prompt: moves?.prompting.has(keys[n]) === true }); });
      }
      return seen.length ? (seen.some(item => item.prompt) ? 'aborted' : 'changed') : null;
    };
    // After removeTabGroup: each tab the close began with.
    const outcome = () => {
      const members = { closed: [], moved: [], open: [] };
      let aborted = false;
      entry.members.forEach((id, n) => {
        const now = this.findTab(id), seen = moves?.seen.find(item => item.key === keys[n]);
        if (now && now.win === win && !win.closed) members.open.push(id);
        else if (now || seen) {
          members.moved.push(id);
          if (seen ? seen.prompt : moves?.prompting.has(keys[n]) === true) aborted = true;
        } else members.closed.push(id);
      });
      if (members.closed.length === entry.members.length) return { step: 'closed', members: null };
      if (members.closed.length) return { step: 'partial', members };
      return { step: aborted ? 'aborted' : members.moved.length ? 'changed' : asked > since ? 'declined' : 'refused', members };
    };
    try {
      const found = this.findGroup(entry.group);
      if (!found) step = 'gone';
      else {
        win = found.win;
        const { group } = found, gBrowser = win.gBrowser;
        tabs = this.members(group);
        keys = tabs.map(tab => tab.permanentKey ?? tab);
        entry.members = tabs.map(tab => this.tabId(tab));
        if (typeof gBrowser.runBeforeUnloadForTabs !== 'function' || typeof gBrowser.removeTabGroup !== 'function') step = 'unguarded';
        else if (this.groupRefusal(win, group, this.taskGroups(), this.aiTabs()) === 'ai_task') step = 'changed';
        else {
          this.closeProgress(entry.id, 'closing');
          moves = this.watchMoves(win, null, tabs);
          const cancel = await gBrowser.runBeforeUnloadForTabs(tabs);
          const now = group.isConnected && !win.closed ? this.members(group) : [];
          const same = now.length === tabs.length && tabs.every(tab => now.includes(tab) && !tab.closing)
            && this.groupRefusal(win, group, this.taskGroups(), this.aiTabs()) !== 'ai_task';
          const moved = away();
          if (typeof cancel !== 'boolean') step = 'unguarded';
          else if (moved) step = moved;
          else if (cancel) step = prompts ? 'declined' : 'refused';
          else if (!same) step = 'changed';
          else {
            since = asked;
            settled = () => win.closed || tabs.every(tab => tab.closing || !tab.isConnected);
            gBrowser.removeTabGroup(group, { skipPermitUnload: true, animate: false });
          }
        }
      }
      // Closing the window's every tab closes the window a moment later.
      if (settled && !settled()) await this.until(settled, CLOSE_WAIT);
      if (settled) fates = outcome();
    } catch {
      // Firefox's close ran (some of it): never nothing-closed; not known how far, partial without names.
      if (settled) { try { fates = outcome(); } catch { fates = { step: 'partial', members: null }; } }
      else step = away() ?? 'failed';
    } finally {
      Services.obs.removeObserver(observer, PROMPT_TOPIC);
      moves?.stop();
    }
    if (fates) this.closeProgress(entry.id, fates.step, fates.members);
    else this.closeProgress(entry.id, step);
  },

  // While a close runs: the tabs of `win` (only `tab`, when given) that
  // another window adopted (TabClose with adoptedBy; never fired for the
  // window's last tab, see runClose), and whether a beforeunload prompt was
  // open over each then (PromptParent's DOMWillOpenModalDialog with
  // inPermitUnload on its browser, not yet closed by DOMModalDialogClosed in
  // this window: after a move its close goes to the browser in the other
  // window). Matched by the browser's permanentKey, which is still the tab's
  // own when its TabClose fires; `key` is the tab's before its close.
  // members (a group close): only those tabs, by their keys before the close.
  watchMoves(win, tab, members = null) {
    const prompting = new Set(), own = tab?.permanentKey ?? null;
    const keys = members ? new Set(members.map(item => item.permanentKey ?? item)) : null;
    const seen = [];
    const dialog = event => {
      const key = event?.target?.permanentKey ?? null;
      if (!key || (tab && key !== own) || (keys && !keys.has(key))) return;
      if (event.type === 'DOMWillOpenModalDialog') { if (event.detail?.inPermitUnload === true) prompting.add(key); }
      else if (event.detail?.promptType === 'beforeunload') prompting.delete(key);
    };
    const close = event => {
      const target = event?.target;
      if (!event?.detail?.adoptedBy || !target || (tab && target !== tab) || (members && !members.includes(target))) return;
      seen.push({ key: target.permanentKey, prompt: prompting.has(target.permanentKey) });
    };
    for (const type of DIALOG_EVENTS) win.addEventListener(type, dialog, true);
    win.gBrowser.tabContainer.addEventListener('TabClose', close);
    return {
      seen, tab, win, prompting, key: own,
      stop: () => {
        try { for (const type of DIALOG_EVENTS) win.removeEventListener(type, dialog, true); } catch { /* the window is gone */ }
        try { win.gBrowser.tabContainer.removeEventListener('TabClose', close); } catch { /* the window is gone */ }
      },
    };
  },

  // ── Quit (app.quit) ─────────────────────────────────────────────────────
  // Accepted here, run in a later task: the quit's checks can open dialogs and
  // wait in a nested event loop, which must not hold this answer back.
  requestQuit(id, restart = false) {
    if (typeof id !== 'string' || !OPERATION_ID.test(id)) throw new Error('Invalid operation');
    if (Services.startup.shuttingDown) return { accepted: false, reason: 'stopping' };
    if (this.quitting) return { accepted: false, reason: 'busy' };
    const entry = { id, restart: restart === true, started: false, prompts: 0, granted: false };
    this.quitting = entry;
    Services.tm.dispatchToMainThread(() => this.runQuit(entry));
    return { accepted: true };
  },

  // Whether the quit was dropped before it started; once started it runs to its end.
  cancelQuit(id) {
    if (this.quitting?.id !== id || this.quitting.started) return { cancelled: false };
    this.quitting = null;
    return { cancelled: true };
  },

  // Never dropped like a window event: an operation's outcome depends on it.
  progress(id, step) {
    this.writer?.send({ type: 'control-event', event: { name: 'quit.progress', operation: id, step } });
  },

  // What the Dock menu's Quit does (globalOverlay.js canQuitApplication, then
  // goQuitApplication): the quit-application-requested observers (open-tabs
  // and downloads prompts) may cancel, then every window is asked to close
  // (beforeunload prompts) and the quit is granted or not. A person deciding
  // in a dialog is reported (prompt); their "no" is declined, a "no" without
  // any dialog is refused. Nothing here answers or skips a dialog.
  runQuit(entry) {
    if (this.quitting !== entry) return; // Cancelled first.
    entry.started = true;
    const observer = {
      observe: (_subject, topic) => {
        if (topic === PROMPT_TOPIC && entry.prompts < PROMPT_REPORTS) { entry.prompts++; this.progress(entry.id, 'prompt'); }
        if (topic === 'quit-application-granted' && !entry.granted) { entry.granted = true; this.progress(entry.id, 'quitting'); }
      },
    };
    Services.obs.addObserver(observer, PROMPT_TOPIC);
    Services.obs.addObserver(observer, 'quit-application-granted');
    let step = 'failed';
    try {
      this.progress(entry.id, 'asking');
      try {
        Cc['@mozilla.org/browser/browserglue;1'].getService(Ci.nsISupports).wrappedJSObject._registerQuitSource('OS');
      } catch { /* the quit source only tunes which quit warning applies */ }
      const cancelQuit = Cc['@mozilla.org/supports-PRBool;1'].createInstance(Ci.nsISupportsPRBool);
      Services.obs.notifyObservers(cancelQuit, 'quit-application-requested', entry.restart ? 'restart' : null);
      if (cancelQuit.data) step = entry.prompts ? 'declined' : 'refused';
      else {
        this.progress(entry.id, 'closing');
        step = Services.startup.quit(Ci.nsIAppStartup.eAttemptQuit | (entry.restart ? Ci.nsIAppStartup.eRestart : 0)) || entry.granted ? 'quitting' : entry.prompts ? 'declined' : 'refused';
      }
    } catch {
      step = entry.granted ? 'quitting' : 'failed';
    } finally {
      Services.obs.removeObserver(observer, PROMPT_TOPIC);
      Services.obs.removeObserver(observer, 'quit-application-granted');
      if (this.quitting === entry) this.quitting = null;
    }
    if (step !== 'quitting') this.progress(entry.id, step);
    else if (!entry.granted) { entry.granted = true; this.progress(entry.id, 'quitting'); }
  },

  answer(op, args) {
    if (op === 'control-default-browser') return handleDefaultBrowser(args.params, args.deadline, id => this.findWindow(id));
    if (op === 'control-extension-options') return handleExtensionOptions(this, args);
    if (op === 'control-batch-ui-panel' || op === 'control-batch-ui-conversation') return handleUI(this,op.endsWith('panel')?'panel':'conversation',args);
    if (op === 'control-page-dialog') return handlePageDialog(this,args);
    if (op === 'control-batch-page-translate') return handleTranslate(this,args);
    if (op === 'control-batch-page-reader') return handleReader(this,args);
    if (op === 'control-batch-site-data-list' || op === 'control-batch-site-data-clear') return handleSiteData(op.endsWith('list')?'list':'clear',args,()=>Boolean(this.quitting));
    if (op === 'control-passwords') return ['unlock', 'settings', 'import', 'export', 'clear'].includes(args.action)
      ? handlePasswordUI(args.action, args.params, args.deadline, id => this.findWindow(id))
      : handlePasswords(args.action, args.params, args.deadline);
    if (op === 'control-permissions') return this.permissions(args.action, args.params, args.deadline);
    if (op === 'control-history') return handleHistory(args.action, args.params, args.deadline);
    if (op === 'control-extensions') {
      if (['install', 'update'].includes(args.action)) {
        const win = this.findWindow(args.params.window);
        if (!win || win.closed || PrivateBrowsingUtils.isWindowPrivate(win)) return { error: 'management_failed', reason: 'unsupported' };
        const browser = win.gBrowser.selectedBrowser, doc = browser.contentDocument;
        if (browser.currentURI?.spec !== 'about:addons' || !doc) return { error: 'management_failed', reason: 'unsupported' };
        return handleLocalExtensionInstall(args.action, args.params, args.deadline, { browser, uri: doc.documentURIObject,
          alive: () => !win.closed && this.findWindow(args.params.window) === win && win.gBrowser.selectedBrowser === browser && browser.contentDocument === doc });
      }
      return handleExtensions(args.action, args.params, args.deadline);
    }
    if (op === 'control-containers') return handleContainers(args.action, args.params, args.deadline);
    if (op === 'control-bookmarks') return handleBookmarks(args.action, args.params, args.deadline);
    if (op === 'control-downloads-write') {
      if (!this.downloads || Services.startup.shuttingDown || this.quitting?.granted ||
          !['pause', 'resume', 'cancel', 'retry', 'open', 'reveal', 'remove'].includes(args?.action)) return { error: 'downloads_refused' };
      return this.downloads.handle(args.action, args.params, { deadline: args.deadline }).then(value => {
        if (!value.error) return value;
        return { error: value.error === 'outcome_unknown' ? 'downloads_unknown' : 'downloads_refused', reason: value.error };
      });
    }
    if (op === 'control-downloads') return this.downloadsRead(args);
    if (op === 'control-downloads-cancel') { this.downloadRequests?.get(args?.token)?.abort(); return null; }
    if (op === 'control-task-tabs-release') {
      BesidePages.releaseTaskMentions(args?.owner, args?.tabs);
      return {};
    }
    if (op === 'control-task-context') {
      const win = typeof args?.window === 'string' && this.findWindow(args.window);
      if (!win) return { error: 'window_not_found' };
      for (const [context, owner] of BesidePages.windows) if (owner === win && !win.closed) {
        if (args.tabs === undefined) return { context };
        if (!Array.isArray(args.tabs) || !args.tabs.length || args.tabs.length > 5 || new Set(args.tabs).size !== args.tabs.length) return { error: 'invalid_tabs' };
        const tabs = args.tabs.map(id => this.findTab(id));
        if (tabs.some(found => !found || found.win !== win)) return { error: 'tab_wrong_window_or_closed' };
        const selected = BesidePages.taskMentions(win, tabs.map(found => found.tab), args.owner);
        return selected.error ? selected : { context, tabs: selected.tabs };
      }
      return { error: 'window_not_ready' };
    }
    if (['control-network-get', 'control-network-set'].includes(op)) {
      return handleNetwork(op.slice('control-network-'.length), args, () => Boolean(this.quitting));
    }
    if (['control-search-engines-list', 'control-search-engines-default', 'control-search-engines-add', 'control-search-engines-remove'].includes(op)) {
      return handleSearchEngines(op.slice('control-search-engines-'.length), args, () => Boolean(this.quitting));
    }
    if (['control-settings-list', 'control-settings-describe', 'control-settings-get', 'control-settings-set', 'control-settings-reset'].includes(op)) {
      return handleSettings(op.slice('control-settings-'.length), args, () => Boolean(this.quitting));
    }
    if (op === 'control-quit') return this.requestQuit(args?.operation, args?.restart);
    if (op === 'control-quit-cancel') return this.cancelQuit(args?.operation);
    if (op === 'control-close') return this.requestClose(args);
    if (op === 'control-close-cancel') return this.cancelClose(args?.operation);
    if (op === 'control-tabs') return this.listTabs(args);
    if (op === 'control-window-open') return this.openWindow(args);
    if (op === 'control-window-focus') return this.focusWindow(args);
    if (op === 'control-window-resize') return this.resizeWindow(args);
    if (op === 'control-window-fullscreen') return this.fullscreenWindow(args);
    if (op === 'control-tab-open') return this.openTab(args);
    if (op === 'control-tab-select') return this.selectTab(args);
    if (op === 'control-tab-navigate') return this.navigateTab(args);
    if (op === 'control-tab-history') return this.historyTab(args);
    if (op === 'control-tab-reload') return this.reloadTab(args);
    if (op === 'control-tab-move') return this.moveTab(args);
    if (op === 'control-tab-duplicate') return this.duplicateTab(args);
    if (op === 'control-tab-pin') return this.pinTab(args);
    if (op === 'control-tab-mute') return this.muteTab(args);
    if (op === 'control-tabs-closed') return this.listClosed(args);
    if (op === 'control-tab-reopen') return this.reopenTab(args);
    if (op === 'control-groups') return this.listGroups(args);
    if (op === 'control-group-create') return this.createGroup(args);
    if (op === 'control-group-update') return this.updateGroup(args);
    if (op === 'control-group-ungroup') return this.ungroupGroup(args);
    if (op === 'control-page-text') return this.readPage(args, false);
    if (op === 'control-page-snapshot') return this.readPage(args, true);
    if (op === 'control-page-print' || op === 'control-page-save') return this.pageFile({ ...args, action: op === 'control-page-print' ? 'print' : 'save' });
    if (op === 'control-page-pdf') return this.pdfPage(args);
    if (op === 'control-page-screenshot') return this.screenshotPage(args);
    if (op === 'control-page-click') return this.pageAction(args, 'click');
    if (op === 'control-page-fill') return this.pageAction(args, 'fill');
    if (op === 'control-page-select') return this.pageAction(args, 'select');
    if (op === 'control-page-find') return this.pageFind(args);
    if (op === 'control-page-scroll') return this.pageScroll(args);
    if (op === 'control-page-wait') return this.pageWait(args);
    if (op === 'control-page-wait-cancel') {
      BesidePages.controlWaits.get(args?.token)?.finish({ error: 'cancelled' });
      return null;
    }
    if (op === 'control-identity') return { profileName: this.profileName(), version: Services.appinfo.version };
    if (op === 'control-windows') {
      this.settle();
      return { windows: this.windows() };
    }
    if (op === 'control-watch') {
      this.watch();
      return { watching: true };
    }
    throw new Error('Unknown control operation');
  },

  // Answers one control request on the pipe, in the same synchronous step that
  // computes it: no event can be queued between a snapshot and its answer. An
  // answer that waits (windows open, focus) settles to a function, and the
  // value is computed by it in the step that writes it. It goes to the pipe the
  // request came on, never to a later one.
  respond({ id, op, args }) {
    const writer = this.writer;
    const send = compute => {
      let response;
      try { response = { ok: true, value: compute() }; }
      catch { response = { ok: false }; }
      writer?.send({ type: 'browser-result', id, ...response });
    };
    let value;
    try { value = this.answer(op, args); }
    catch { send(() => { throw new Error('refused'); }); return; }
    if (typeof value?.then !== 'function') { send(() => value); return; }
    value.then(result => send(() => typeof result === 'function' ? result() : result), () => send(() => { throw new Error('refused'); }));
  },
};
