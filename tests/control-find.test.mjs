// Real BesideFind and pinned Firefox FinderParent/FinderChild/Finder methods.
// Only layout/typeaheadfind, IPC and chrome widgets are doubles. Native C++
// layout, selection, focus and macOS clipboards require verify-headless/UI.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { command, validate, capabilities } from '../src/control/registry.mjs';
import { browserControl } from '../src/control/browser.mjs';
import { startControlBroker } from '../src/control/broker.mjs';
import { connect } from '../src/control/client.mjs';
import { readRecords } from '../src/control/discovery.mjs';
import { execFile } from 'node:child_process';
import { mkdtempSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url), native = '.local/beside-build/source/';
function load(file, names, env) {
  const source = readFileSync(new URL(file, root), 'utf8').replace(/^import [\s\S]*?;\n/gm, '').replace(/^export /gm, '');
  return new Function(...Object.keys(env), source + '\nreturn {' + names.join(',') + '};')(...Object.values(env));
}
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
let serial = 0, clockScale = 1, countLimit = 1000;
const clipboard = { global: 'paste sentinel', find: 'find sentinel', writes: 0 };
const Ci = { nsITypeAheadFind: { FIND_FOUND: 0, FIND_NOTFOUND: 1, FIND_WRAPPED: 2, FIND_PENDING: 3,
  FIND_INITIAL: 0, FIND_NEXT: 1, FIND_PREVIOUS: 2, FIND_FIRST: 3, FIND_LAST: 4 }, nsIClipboard: { kFindClipboard: 1 } };
const Services = { startup: { shuttingDown: false }, prefs: { getBoolPref: () => false, getIntPref: () => countLimit },
  clipboard: { kFindClipboard: 1, isClipboardTypeSupported: () => true }, textToSubURI: {} };
const ChromeUtils = { generateQI: () => () => {}, defineESModuleGetters(target) {
  Object.assign(target, { Rect: { fromRect: x => x }, PrivateBrowsingUtils: { isContentWindowPrivate: w => w.private } });
} };
const env = { Services, Ci, ChromeUtils, initSound() {}, playSound() {}, JSWindowActorChild: class {},
  XPCOMUtils: { defineLazyServiceGetter(target) { target.ClipboardHelper = { copyStringToClipboard(text, kind) {
    assert.equal(kind, 1); clipboard.find = text; clipboard.writes++;
  } }; } }, AppConstants: { platform: 'macosx' } };
const { FinderParent } = load(native + 'toolkit/modules/FinderParent.sys.mjs', ['FinderParent'], env);
const { Finder } = load(native + 'toolkit/modules/Finder.sys.mjs', ['Finder'], env);
const { FinderChild } = load(native + 'toolkit/actors/FinderChild.sys.mjs', ['FinderChild'], env);
const { BesideFind, summarizeCounts } = load('browser/BesideFind.sys.mjs', ['BesideFind', 'summarizeCounts'], {
  ...env, FinderParent, setTimeout: (fn, ms) => setTimeout(fn, ms / clockScale), clearTimeout,
});

function fixture({ private: isPrivate = false } = {}) {
  const tabId = 't' + (++serial).toString(16).padStart(16, '0');
  const f = { contexts: [], calls: [], selected: 'other', focused: false, focusMoves: 0, gone: false, hook: null, watches: 0 };
  function doc(parent, entries) {
    const context = { id: ++serial, parent, children: [], isUnderHiddenEmbedderElement: false };
    context.top = parent?.top || context;
    if (parent) parent.children.push(context);
    const global = { innerWindowId: ++serial, documentURI: { spec: 'https://fixture.test/' + serial } };
    const model = { entries, index: -1, selected: null, highlights: false, findCalls: 0, generation: 0 };
    const childFinder = Object.assign(Object.create(Finder.prototype), { _listeners: [], _searchString: '',
      _iterator: { reset() {}, continueRunning: () => false, stop() {} },
      _getWindow: () => ({ private: isPrivate, KeyboardEvent: class { constructor(_type, data) { Object.assign(this, data); } } }),
      _getResultRect: () => null, _outlineLink() {}, enableSelection() {}, focusContent() {}, keyPress() {},
      removeSelection() { model.selected = null; model.highlights = false; },
      _docShell: { browsingContext: context },
    });
    const fast = { searchString: '', caseSensitive: false, entireWord: false, matchDiacritics: false,
      find(text, _links, mode) {
        model.findCalls++;
        if (model.pending) { this.searchString = text; return Ci.nsITypeAheadFind.FIND_PENDING; }
        const normalize = str => {
          if (!this.matchDiacritics) str = str.normalize('NFD').replace(/\p{M}/gu, '');
          return this.caseSensitive ? str : str.toLowerCase();
        };
        const query = normalize(text);
        const matches = model.entries.filter(e => !e.hidden && !e.password && (this.entireWord
          ? normalize(e.text).split(/\s+/).includes(query) : normalize(e.text).includes(query)));
        model.matches = matches; this.searchString = text;
        let index = mode === 0 || mode === 3 ? 0 : mode === 4 ? matches.length - 1 : model.index + (mode === 2 ? -1 : 1);
        if (!matches.length) { model.selected = null; return 1; }
        const wrapped = index < 0 || index >= matches.length;
        index = (index + matches.length) % matches.length; model.index = index; model.selected = matches[index];
        if (model.selected.editable && f.focused) f.focusMoves++;
        return wrapped ? 2 : 0;
      },
    };
    childFinder._fastFind = fast;
    childFinder._highlighter = { update: async () => ({ highlight: model.highlights, found: !!model.selected }),
      highlight: async enabled => { model.highlights = enabled; return { highlight: enabled, found: !!model.selected }; },
      onHighlightAllChange: enabled => { model.highlights = enabled; }, updateScrollMarks() {}, removeScrollMarks() {} };
    childFinder.requestMatchesCount = async function (word) {
      // Only the layout iterator is doubled: use the real native cached
      // matchesCountLimit getter and count-response normalization.
      const limit = this.matchesCountLimit;
      return this._notifyMatchesCount(word, { current: limit && model.selected ? model.index + 1 : 0,
        total: Math.min(limit, model.matches?.length || 0) });
    };
    const child = new FinderChild(); child._finder = childFinder; child.browsingContext = context;
    const actor = {
      async sendQuery(name, data) {
        f.calls.push(name);
        const result = await child.receiveMessage({ name, data: structuredClone(data) });
        await f.hook?.(name, data, context, result);
        return structuredClone(result);
      },
      sendAsyncMessage(name, data) { f.calls.push(name); child.receiveMessage({ name, data: structuredClone(data) }); },
    };
    global.getActor = name => { assert.equal(name, 'Finder'); return actor; };
    context.currentWindowGlobal = global; context.model = model; context.generation = 0;
    f.contexts.push(context); return context;
  }
  const top = doc(null, [{ text: 'Alpha' }, { text: 'alpha' }, { text: 'alphabet' }, { text: '한글 공백 "인용"' },
    { text: '-leading' }, { text: 'café' }, { text: 'private-value', password: true }, { text: 'hidden', hidden: true }, { text: 'editable', editable: true }]);
  f.addFrame = (entries, parent = top) => doc(parent, entries);
  const browser = { browsingContext: top, focus() { f.focusMoves++; }, documentGlobal: { docShell: { nsILoadContext: { useRemoteSubframes: true } } } };
  browser._remoteFinder = new FinderParent(browser);
  Object.defineProperty(browser, 'finder', { get: () => browser._remoteFinder });
  const bar = { browser, FIND_NORMAL: 0, findMode: 0, _findField: { value: '' },
    hidden: true, _cancelTimers() {}, _enableFindButtons() {}, _updateStatusUI() {}, _updateFindUI() {}, _updateBrowserWithState() {}, _setHighlightAll(v) { this._highlightAll = v; },
    _updateCaseSensitivity() { browser.finder.caseSensitive = this._typeAheadCaseSensitive === 1; },
    _updateDiacriticMatching() { browser.finder.matchDiacritics = this._matchDiacritics === 1; },
    _setEntireWord() { browser.finder.entireWord = this._entireWord; },
    onFindResult(v) { this.result = v; },
    onMatchesCountResult(v) { this.count = v; }, onHighlightFinished(v) { this.highlightResult = v; },
  };
  browser.finder.addResultListener(bar);
  const tab = { linkedBrowser: browser }, win = { gBrowser: { getFindBar: async t => { assert.equal(t, tab); return bar; } } };
  Object.assign(f, { top, tab, win, bar, tabId });
  Object.defineProperty(f, 'finder', { get: () => browser.finder });
  f.args = { current: () => f.gone ? null : { tab: f.tab, win: f.win }, available: () => null,
    watch(context, global, url) { f.watches++; const generation = context.generation; return {
      alive: () => generation === context.generation && context.currentWindowGlobal === global && global.documentURI.spec === url,
      release: () => f.watches--,
    }; } };
  f.find = async (text = 'alpha', extra = {}) => {
    const value = await BesideFind.find({ tab: tabId, ...(text === null ? {} : { text }), ...extra }, f.args);
    return typeof value === 'function' ? value() : value;
  };
  return f;
}

// Hold an actual FinderChild response after the native methods computed it.
// No wall-clock race: release the stale reply only after the replacement work.
function holdReply(f, message) {
  let enter, release;
  const entered = new Promise(resolve => { enter = resolve; });
  const released = new Promise(resolve => { release = resolve; });
  f.hook = async name => {
    if (name !== message) return;
    f.hook = null; enter(); await released;
  };
  return { entered, release };
}
const guiFind = f => f.finder.doFind(false, { searchString: 'alpha', findBackwards: false, linksOnly: false, drawOutline: false });
const flushReplies = () => new Promise(resolve => setImmediate(resolve));

test('GUI native traversal skips absent globals but stops on actor rejection, before and after CLI coordination', async () => {
  for (const failure of ['absent', 'rejected']) {
    const results = [];
    for (const coordinated of [false, true]) {
      const f = fixture();
      if (coordinated) assert.equal((await f.find()).status, 'found');
      f.top.model.entries = [];
      const middle = f.addFrame([]), last = f.addFrame([{ text: 'alpha' }]);
      if (failure === 'absent') middle.currentWindowGlobal = null;
      else middle.currentWindowGlobal.getActor = () => ({ sendQuery: async () => { throw new Error('actor lost'); } });
      delete f.bar.result; delete f.bar.count;
      await guiFind(f); await flushReplies();
      results.push({ result: f.bar.result?.result ?? null, matchedLast: !!last.model.selected,
        visits: f.contexts.map(c => c.model.findCalls), ownerIsLast: f.finder._lastFoundBrowsingContext === last });
      // The first CLI call adds one top visit, unrelated to this GUI search.
      if (coordinated) results.at(-1).visits[0]--;
    }
    assert.deepEqual(results[1], results[0], failure);
    assert.equal(results[0].matchedLast, failure === 'absent');
    assert.equal(results[0].result, failure === 'absent' ? Ci.nsITypeAheadFind.FIND_FOUND : null);
    assert.equal(results[0].ownerIsLast, failure === 'absent');
  }
  const cli = fixture(); cli.addFrame([]).currentWindowGlobal = null;
  assert.equal((await cli.find()).reason, 'frame_kind'); assert.equal(cli.calls.length, 0);
  const racing = fixture(), middle = racing.addFrame([]);
  racing.hook = async name => { if (name === 'Finder:Find') middle.currentWindowGlobal = null; };
  assert.equal((await racing.find()).reason, 'document_changed');
});

const guiAuxiliary = {
  keyPress: f => f.finder.keyPress({ keyCode: 34, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false }),
  enableSelection: f => f.finder.enableSelection(),
  focusContent: f => f.finder.focusContent(),
  removeSelection: f => f.finder.removeSelection(true),
  open: f => f.finder.onFindbarOpen(),
};
test('GUI ordinary messages preserve pending native count and highlight callbacks, with native controls', async () => {
  for (const [name, send] of Object.entries(guiAuxiliary)) {
    const results = [];
    for (const coordinated of [false, true]) {
      const f = fixture();
      if (coordinated) await f.find();
      delete f.bar.count; delete f.bar.highlightResult;
      const held = holdReply(f, 'Finder:UpdateHighlightAndMatchCount');
      const finding = guiFind(f); await held.entered;
      send(f); held.release(); await finding; await flushReplies();
      results.push({ count: f.bar.count, highlight: f.bar.highlightResult, focusMoves: f.focusMoves });
    }
    assert.equal(results[0].count?.total, 3, name);
    assert.equal(results[0].count?.current, 1, name);
    assert.equal(results[0].highlight?.found, true, name);
    assert.deepEqual(results[1], results[0], name);
  }
});

test('GUI auxiliary messages still yield CLI ownership without cancelling the new GUI callbacks', async () => {
  for (const [name, send] of Object.entries(guiAuxiliary)) {
    const f = fixture(), held = holdReply(f, 'Finder:Find');
    const old = f.find(); await held.entered;
    send(f);
    const guiHeld = holdReply(f, 'Finder:UpdateHighlightAndMatchCount');
    const gui = guiFind(f); await guiHeld.entered;
    assert.equal((await old).reason, 'superseded', name);
    held.release(); await flushReplies();
    guiHeld.release(); await gui; await flushReplies();
    assert.equal(f.bar.count.total, 3, name);
    assert.equal(f.bar.result.storeResult, true, name);
    assert.equal(f.watches, 0, name);
  }
});

test('GUI search/options/close/adopt retire older GUI replies while the replacement generation remains live', async () => {
  for (const change of ['same-query', 'case', 'word', 'diacritics', 'highlight', 'close', 'adopt']) {
    const f = fixture(); await f.find();
    const held = holdReply(f, 'Finder:UpdateHighlightAndMatchCount');
    const old = guiFind(f); await held.entered; await old;
    delete f.bar.count; delete f.bar.highlightResult;
    if (change === 'case') f.finder.caseSensitive = true;
    if (change === 'word') f.finder.entireWord = true;
    if (change === 'diacritics') f.finder.matchDiacritics = true;
    if (change === 'highlight') f.finder.onHighlightAllChange(true);
    if (change === 'close') f.finder.onFindbarClose();
    if (change === 'adopt') { f.finder.swapBrowser({ ...f.tab.linkedBrowser }); f.finder.addResultListener(f.bar); }
    if (change !== 'same-query') {
      held.release(); await flushReplies();
      assert.equal(f.bar.count, undefined, change); assert.equal(f.bar.highlightResult, undefined, change);
    }
    f.top.model.entries = [{ text: 'alpha' }];
    await guiFind(f); await flushReplies();
    assert.equal(f.bar.count.total, 1, change);
    const count = f.bar.count, highlight = f.bar.highlightResult;
    held.release(); await flushReplies();
    assert.equal(f.bar.count, count, change); assert.equal(f.bar.highlightResult, highlight, change);
  }
});

test('native Finder chain: real selected match, forward/backward/wrap, options, Unicode, no query in result', async () => {
  const f = fixture();
  for (const [mode, status, index] of [['start','found',0], ['next','found',1], ['previous','found',0], ['previous','wrapped',2]]) {
    const r = await f.find('alpha', { mode }); assert.equal(r.status, status); assert.equal(f.top.model.index, index);
    assert.equal(r.count.total, 3); assert.equal(r.count.current, index + 1); assert(!JSON.stringify(r).includes('alpha'));
  }
  assert.equal((await f.find('Alpha', { caseSensitive: true, entireWord: true })).count.total, 1);
  assert.equal((await f.find('alpha', { entireWord: true })).count.total, 2);
  assert.equal((await f.find('cafe')).status, 'found');
  assert.equal((await f.find('cafe', { matchDiacritics: true })).status, 'not_found');
  for (const text of ['한글 공백 "인용"', '-leading']) assert.equal((await f.find(text)).status, 'found');
  for (const text of ['missing', 'hidden', 'private-value']) assert.equal((await f.find(text)).status, 'not_found');
  assert.equal((await f.find('alpha', { mode: 'next' })).reason, 'find_state');
  assert.equal(f.selected, 'other'); assert.equal(f.focusMoves, 0); assert.equal(f.watches, 0);
});

test('nested frames, highlight/clear acknowledgement and private native clipboard isolation', async () => {
  for (const privateWindow of [false, true]) {
    const f = fixture({ private: privateWindow }), a = f.addFrame([{ text: 'frameword' }]), b = f.addFrame([{ text: 'nestedword' }], a);
    const before = clipboard.writes;
    const result = await f.find('nestedword', { highlight: true });
    assert.equal(result.matchDocument, 'd' + b.currentWindowGlobal.innerWindowId); assert.equal(b.model.selected.text, 'nestedword');
    assert(f.contexts.every(c => c.model.highlights));
    assert.equal(clipboard.writes > before, !privateWindow); assert.equal(clipboard.global, 'paste sentinel');
    const clipboardBefore = clipboard.find;
    assert.equal((await f.find(null, { mode: 'clear' })).status, 'cleared');
    assert(f.contexts.every(c => !c.model.selected && !c.model.highlights)); assert.equal(clipboard.find, clipboardBefore);
  }
  const f = fixture(); f.focused = true; await f.find('editable'); assert.equal(f.focusMoves, 1);
});

test('count waits are correlated, missing frames remain pending and caps never become exact totals', async () => {
  assert.deepEqual(summarizeCounts([{ total: -1, current: 1, limit: 1000 }, { total: 2, current: 1, limit: 1000 }], 1),
    { status: 'limited', current: null, total: null, limit: 1000 });
  assert.equal(summarizeCounts([{ total: 1, current: 1, limit: 1000 }, null], 1).status, 'pending');
  const f = fixture(); f.hook = async name => { if (name.includes('UpdateHighlight')) await pause(30); };
  const r = await f.find(); assert.equal(r.count.total, 3);
  clockScale = 100; f.hook = async name => { if (name.includes('UpdateHighlight')) await pause(40); };
  assert.equal((await f.find()).count.status, 'pending'); await pause(50); clockScale = 1;
});

test('native count limit is cached per Finder; a new Finder first reading zero returns disabled', async () => {
  try {
    const old = fixture();
    assert.deepEqual((await old.find()).count, { status: 'complete', current: 1, total: 3, limit: 1000 });
    countLimit = 2;
    const capped = fixture();
    assert.deepEqual((await capped.find()).count, { status: 'limited', current: null, total: null, limit: 2 });
    const unread = fixture(); // Construction alone does not cache the pref.
    countLimit = 0;
    assert.deepEqual((await old.find('alpha', { mode: 'next' })).count, { status: 'complete', current: 2, total: 3, limit: 1000 });
    assert.deepEqual((await capped.find('alpha', { mode: 'next' })).count, { status: 'limited', current: null, total: null, limit: 2 });
    assert.deepEqual((await unread.find()).count, { status: 'disabled', current: null, total: null, limit: 0 });
    assert.equal(unread.top.model.selected.text, 'Alpha');
    countLimit = 1000;
    assert.equal((await unread.find()).count.status, 'disabled');
    assert.equal((await fixture().find()).count.limit, 1000);
  } finally { countLimit = 1000; }
});

test('native swap and final ownership outrank GUI invalidation while pure GUI takeover stays superseded', async () => {
  for (const mode of ['swap', 'close', 'reload', 'roundtrip', 'frame', 'gui']) {
    const f = fixture(), child = f.addFrame([{ text: 'frameword' }]);
    let adopted;
    f.hook = async name => {
      if (name !== 'Finder:Find') return;
      f.hook = null;
      // Real Firefox entry point cancels synchronously before the outer
      // native adoption/navigation stack has finished updating tab ownership.
      if (mode === 'swap') { adopted = { ...f.tab.linkedBrowser }; f.finder.swapBrowser(adopted); }
      else f.finder.onFindbarClose();
      if (mode === 'close') f.gone = true;
      if (mode === 'reload') f.top.currentWindowGlobal = { ...f.top.currentWindowGlobal, innerWindowId: ++serial };
      if (mode === 'roundtrip') f.top.generation++;
      if (mode === 'frame') child.generation++;
    };
    const result = await f.find();
    assert.equal(result.error, 'find_unknown');
    assert.equal(result.reason, mode === 'swap' ? 'tab_moved' : mode === 'close' ? 'tab_closed' : mode === 'gui' ? 'superseded' : 'document_changed', mode);
    assert(!f.calls.includes('Finder:UpdateHighlightAndMatchCount')); assert.equal(f.watches, 0);
    if (adopted) {
      Object.defineProperty(adopted, 'finder', { get: () => adopted._remoteFinder });
      f.tab.linkedBrowser = adopted; f.bar.browser = adopted; f.win = { ...f.win };
      f.finder.addResultListener(f.bar);
      assert.equal((await f.find('alpha', { mode: 'next' })).reason, 'find_state');
      assert.equal((await f.find()).status, 'found');
      assert.equal((await f.find('alpha', { mode: 'next' })).count.current, 2);
    }
  }
});

test('old CLI cancellation cannot retire the still-pending replacement GUI generation', async () => {
  const f = fixture(); let release, entered;
  const ready = new Promise(resolve => { entered = resolve; });
  f.hook = async name => {
    if (name !== 'Finder:Find') return;
    f.hook = async guiName => {
      if (guiName !== 'Finder:Find') return;
      f.hook = null; entered(); await new Promise(resolve => { release = resolve; });
    };
    f.finder.fastFind('alpha', false, false);
  };
  const old = f.find(); await ready;
  assert.equal((await old).reason, 'superseded');
  release(); await pause(10);
  assert.equal(f.bar.result.searchString, 'alpha'); assert.equal(f.bar.result.storeResult, true);
  assert.equal(f.bar.count.total, 3); assert.equal(f.watches, 0);
});

test('document/URL/frame/close/move races refuse exact owner and suppress late callbacks', async () => {
  for (const mode of ['reload', 'roundtrip', 'frame', 'close', 'move']) {
    const f = fixture(); const child = f.addFrame([{ text: 'frameword' }]); let triggered = false;
    f.hook = async name => {
      if (name !== 'Finder:Find' || triggered) return; triggered = true;
      if (mode === 'reload') f.top.currentWindowGlobal = { ...f.top.currentWindowGlobal, innerWindowId: ++serial };
      if (mode === 'roundtrip') f.top.generation++;
      if (mode === 'frame') child.generation++;
      if (mode === 'close') f.gone = true;
      if (mode === 'move') f.win = { ...f.win };
    };
    const r = await f.find(); assert.equal(r.error, 'find_unknown');
    assert.equal(r.reason, mode === 'close' ? 'tab_closed' : mode === 'move' ? 'tab_moved' : 'document_changed');
    assert(!f.calls.includes('Finder:UpdateHighlightAndMatchCount')); assert.equal(f.watches, 0);
  }
});

test('GUI identical-text takeover, two clients, late timeout and reply-time navigation', async () => {
  const f = fixture(); let release, started;
  const gate = new Promise(resolve => { started = resolve; });
  f.hook = async name => { if (name !== 'Finder:Find') return; f.hook = null; started(); await new Promise(resolve => { release = resolve; }); };
  const old = f.find(); await gate;
  assert.equal((await f.find()).reason, 'busy');
  f.finder.fastFind('alpha', false, false); await pause(5); release();
  assert.equal((await old).reason, 'superseded'); assert.equal(f.bar.result.searchString, 'alpha');
  assert.equal(f.bar.result.storeResult, true); // GUI keeps native semantics
  const g = fixture(); clockScale = 100;
  g.hook = async name => { if (name === 'Finder:Find') await pause(120); };
  assert.equal((await g.find()).reason, 'deadline'); await pause(130);
  assert(!g.calls.includes('Finder:UpdateHighlightAndMatchCount')); clockScale = 1;
  const h = fixture(), result = await BesideFind.find({ tab: h.tabId, text: 'alpha' }, h.args);
  h.top.generation++; assert.equal(result().reason, 'document_changed'); assert.equal(h.watches, 0);
});

test('an in-flight GUI receiver predating CLI adoption cannot send later frame searches or overwrite the new GUI state', async () => {
  const f = fixture(); f.addFrame([{ text: 'old-gui' }]); let release, entered;
  const ready = new Promise(resolve => { entered = resolve; });
  f.hook = async name => { if (name !== 'Finder:Find') return; f.hook = null; entered(); await new Promise(resolve => { release = resolve; }); };
  const previous = f.finder;
  previous.fastFind('old-gui', false, false); await ready;
  assert.equal((await f.find('alpha')).status, 'found');
  const count = f.calls.length;
  release(); await pause(10);
  assert.notEqual(previous, f.finder); assert.equal(f.calls.length, count);
  assert.equal(f.bar._findField.value, 'alpha'); assert.equal(f.bar.result.searchString, 'alpha');
  assert.equal(f.finder.searchString, 'alpha'); assert.equal((await f.find('alpha', { mode: 'next' })).count.current, 2);
});

test('GUI text/options change without a find callback invalidates the pending CLI; clear keeps native option and bar visibility state', async () => {
  const f = fixture();
  f.hook = async name => { if (name === 'Finder:Find') { f.bar._findField.value = 'new GUI input'; } };
  assert.equal((await f.find()).reason, 'superseded');
  assert.equal(f.bar._findField.value, 'new GUI input');
  f.hook = null; f.bar.hidden = false;
  await f.find('Alpha', { caseSensitive: true });
  assert.equal((await f.find(null, { mode: 'clear' })).status, 'cleared');
  assert.equal(f.bar._typeAheadCaseSensitive, 1); assert.equal(f.bar.hidden, false);
  assert(f.calls.includes('Finder:FindbarOpen'));
});

test('a later request after native browser adoption keeps the native next-match state', async () => {
  const f = fixture(); await f.find('alpha');
  const browser = { ...f.tab.linkedBrowser };
  delete browser.finder; Object.defineProperty(browser, 'finder', { get: () => browser._remoteFinder });
  f.finder.swapBrowser(browser); f.finder.addResultListener(f.bar);
  f.tab.linkedBrowser = browser; f.bar.browser = browser; f.win = { ...f.win };
  const result = await f.find('alpha', { mode: 'next' });
  assert.equal(result.status, 'found'); assert.equal(result.count.current, 2); assert.equal(f.top.model.index, 1);
});

test('unsupported tree/count limit and schema ownership never produce empty success', async () => {
  const f = fixture(); f.addFrame([]).currentWindowGlobal.documentURI.spec = 'about:blank';
  assert.equal((await f.find()).reason, 'frame_kind'); assert.equal(f.calls.length, 0);
  countLimit = 10001; assert.equal((await fixture().find()).reason, 'count_limit'); countLimit = 1000;
  const c = command('page.find'); assert.equal(c.effect, 'browser'); assert.equal(c.idempotent, false);
  for (const params of [{ tab: f.tabId }, { tab: f.tabId, text: '' }, { tab: f.tabId, mode: 'clear', text: 'x' }]) assert(validate(c.params, params));
  assert.equal(validate(c.params, { tab: f.tabId, mode: 'clear' }), null);
  const answer = await fixture().find();
  const adapter = browserControl({ request: async () => answer }, () => true);
  // The adapter must reject a structurally valid result belonging to another tab.
  await assert.rejects(adapter.findPage({ tab: f.tabId, text: 'alpha' }), { code: 'outcome_unknown' });
});

test('real BesideControl routing requires the named loaded HTTP tab and preserves private/other targets', async () => {
  const f = fixture(); f.tab.linkedPanel = 'panel'; f.tab.hasAttribute = () => false;
  f.tab.linkedBrowser.currentURI = { spec: 'https://fixture.test/', scheme: 'https' };
  f.tab.linkedBrowser.documentURI = { spec: 'https://fixture.test/' };
  const { BesideControl } = load('browser/BesideControl.sys.mjs', ['BesideControl'], { ...env, BesideFind,
    Cc: {}, Cr: {}, Components: {}, setTimeout, clearTimeout, BrowserWindowTracker: {}, PrivateBrowsingUtils: {}, SitePermissions: {}, SessionStore: {},
    BesidePages: { controlWatch: (...args) => f.args.watch(...args) } });
  const control = Object.create(BesideControl);
  control.findTab = id => id === f.tabId ? { tab: f.tab, win: f.win } : null;
  control.busyClosing = () => false; control.tabRowOf = () => ({ dialog: false });
  assert.equal(control.answer('control-page-find', { tab: 't' + 'f'.repeat(16), text: 'alpha' }).error, 'tab_not_found');
  f.tab.hasAttribute = () => true;
  assert.equal(control.pageFind({ tab: f.tabId, text: 'alpha' }).error, 'page_not_loaded'); f.tab.hasAttribute = () => false;
  f.tab.linkedBrowser.documentURI.spec = 'about:neterror';
  assert.equal(control.pageFind({ tab: f.tabId, text: 'alpha' }).reason, 'page_kind');
  f.tab.linkedBrowser.documentURI.spec = 'https://fixture.test/';
  control.tabRowOf = () => ({ dialog: true });
  assert.equal(control.pageFind({ tab: f.tabId, text: 'alpha' }).reason, 'dialog_or_closing'); control.tabRowOf = () => ({ dialog: false });
  const finish = await control.answer('control-page-find', { tab: f.tabId, text: 'alpha' });
  assert.equal(finish().status, 'found'); assert.equal(f.selected, 'other');
});

test('real broker/CLI: Unicode argv, required options, two-client replay/conflict and interrupted wait do not repeat native effects', async t => {
  const f = fixture(), other = fixture({ private: true }), directory = join(mkdtempSync(join(realpathSync('/tmp'), 'beside-find-')), 'c');
  const targets = new Map([f, other].map(target => [target.tabId, target]));
  const adapter = browserControl({ request: async (op, _scope, params) => {
    assert.equal(op, 'control-page-find');
    const target = targets.get(params.tab);
    if (!target) return { error: 'tab_not_found', tab: params.tab };
    const result = await BesideFind.find(params, target.args); return typeof result === 'function' ? result() : result;
  } }, () => true);
  const service = await startControlBroker({ directory, profile: { id: 'ab'.repeat(16), idSource: 'profile' },
    browser: { ...adapter, state: () => 'ready', identity: async () => ({ version: '157', profileName: null }), windows: async () => [] } });
  t.after(() => service.close());
  const [record] = readRecords(directory).records;
  const a = await connect(record), b = await connect(record); t.after(() => { a.close(); b.close(); });
  const run = (args, json = true) => new Promise(resolve => execFile(process.execPath, [fileURLToPath(new URL('cli/beside.mjs', root)), ...args, '--instance', record.instanceId, ...(json ? ['--json'] : [])],
    { env: { PATH: '/usr/bin:/bin', BESIDE_CONTROL_DIR: directory }, encoding: 'utf8' }, (err, out, stderr) => resolve({ code: err?.code || 0, out, stderr, ...(json ? { json: JSON.parse(out) } : {}) })));
  for (const text of ['한글 공백 "인용"', '-leading']) {
    const result = await run(['page', 'find', f.tabId, '--text=' + text]); assert.equal(result.code, 0);
    assert.equal(result.json.result.status, 'found'); assert(!result.out.includes(text)); assert(!result.stderr.includes(text));
  }
  for (const args of [[], ['--text='], ['--text=x', '--mode=clear'], ['--text=x', '--highlight=invalid']]) {
    assert.equal((await run(['page', 'find', f.tabId, ...args])).json.error.code, 'usage_error');
  }
  // Representative human CLI calls still pass through the real broker,
  // adapter, BesideFind and pinned native algorithms; no echo-success mock.
  const human = async (label, target, args, expected, code = 0) => {
    const result = await run(['page', 'find', target.tabId, ...args], false);
    assert.equal(result.code, code, label);
    assert.match(result.out + result.stderr, expected, label);
    assert.doesNotMatch(result.out + result.stderr, /alpha|Alpha|private-sentinel|fixture\.test/);
    t.diagnostic(`CLI ${label}: ${(result.out + result.stderr).trim()}`);
  };
  await human('found/complete', f, ['--text=alpha'], /전체 3개 중 1번째/);
  await human('wrapped', f, ['--text=alpha', '--mode=previous'], /끝을 돌아/);
  await human('not_found', f, ['--text=private-sentinel'], /일치.*없.*전체 0개/);
  await human('find_state', f, ['--text=alpha', '--mode=next'], /같은 검색어.*옵션.*--mode start/, 7);
  await human('clear', f, ['--mode=clear'], /선택·강조.*정리/);
  const nonWeb = f.addFrame([]); nonWeb.currentWindowGlobal.documentURI.spec = 'about:blank';
  await human('frame_kind', f, ['--text=alpha'], /HTTP\(S\).*아닌 frame/, 7);
  f.top.children.pop();
  try {
    for (const [limit, expected] of [[2, /한도 2개.*미확정/], [0, /집계.*꺼져/]]) {
      countLimit = limit;
      const target = fixture(); targets.set(target.tabId, target);
      await human(limit ? 'limited' : 'disabled', target, ['--text=alpha'], expected);
    }
    countLimit = 1000;
    f.top.model.pending = true;
    await human('find_pending', f, ['--text=alpha'], /결과 미확정.*개수 미확정.*자동 갱신되지/);
    f.top.model.pending = false;
    clockScale = 10;
    f.hook = async name => { if (name === 'Finder:UpdateHighlightAndMatchCount') await pause(250); };
    await human('count_pending', f, ['--text=alpha'], /찾았어요.*개수 미확정.*자동 갱신되지/);
    await pause(300);
  } finally { countLimit = 1000; clockScale = 1; f.hook = null; f.top.model.pending = false; }
  const params = { tab: f.tabId, text: 'alpha' }, requestId = 'find-replay';
  const first = await a.request('page.find', { params, requestId }), effects = f.top.model.findCalls;
  const replay = await b.request('page.find', { params, requestId });
  assert.deepEqual(first.result, replay.result); assert.equal(replay.replayed, true); assert.equal(f.top.model.findCalls, effects);
  await assert.rejects(b.request('page.find', { params: { ...params, text: 'different' }, requestId }), { code: 'request_id_conflict' });
  assert.equal((await b.request('page.find', { params: { tab: other.tabId, text: 'alpha' } })).result.tab, other.tabId);
  await assert.rejects(a.request('page.find', { params: { tab: 't' + 'f'.repeat(16), text: 'alpha' } }), { code: 'stale_reference' });
  f.hook = async name => { if (name === 'Finder:Find') await pause(220); };
  const timed = await run(['page', 'find', f.tabId, '--text=alpha', '--request-id=find-timeout', '--timeout=80ms']);
  // After dispatch the search may have moved the selection. Retain the request identity for replay.
  assert.equal(timed.code, 7); assert.equal(timed.json.error.code, 'outcome_unknown');
  assert.equal(timed.json.error.details.outcome, 'unknown'); assert.equal(timed.json.error.details.wait, 'timeout');
  assert.equal(timed.json.error.details.requestId, 'find-timeout');
  await pause(250);
  const count = f.top.model.findCalls;
  const recovered = await b.request('page.find', { requestId: 'find-timeout', params: { ...params, mode: 'start', caseSensitive: false, entireWord: false, matchDiacritics: false, highlight: false } });
  assert.equal(recovered.replayed, true); assert.equal(f.top.model.findCalls, count);
});
