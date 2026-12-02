// Explicit CLI page finding through Firefox's FinderParent/FinderChild.
// No DOM text extraction, clipboard prefill, key synthesis or AI references.
import { setTimeout, clearTimeout } from 'resource://gre/modules/Timer.sys.mjs';
import { FinderParent } from 'resource://gre/modules/FinderParent.sys.mjs';

const sessions = new WeakMap(), busy = new Set();
const LIMIT = { text: 2000, frames: 64, timeout: 8000, countWait: 1500 };
const stateKeys = ['_searchString', '_foundSearchString', '_lastFoundBrowsingContext'];
// These native UI messages do not start a new GUI search or change its options.
// They still take ownership away from a pending CLI invocation.
const guiAuxiliaryMessages = new Set(['Finder:KeyPress', 'Finder:EnableSelection',
  'Finder:FocusContent', 'Finder:RemoveSelection', 'Finder:FindbarOpen']);
const fail = reason => { throw Object.assign(new Error('Find interrupted'), { reason }); };

// FinderParent callbacks have no request ID. Run its original algorithms on
// an invocation-local receiver: the native actor queries and continuations
// retain that receiver, even for two searches with identical text. GUI entry
// points also get a generation, so a late CLI callback cannot overwrite GUI.
// Existing calls started before installation still have the original receiver;
// their completion hooks below are retired, not attributed to a new request.
function coordinate(finder) {
  if (sessions.has(finder)) return sessions.get(finder);
  // Take over the browser's native Finder once. A pre-existing doFind may
  // already be suspended inside the old receiver and cannot be tagged after
  // the fact. Keep native selection/state/listeners, retire that receiver's
  // subsequent IPC/UI callbacks, and use a fresh *native* FinderParent. This
  // is Firefox 157's browser-custom-element._remoteFinder, not a new actor.
  const previous = finder, browser = previous._browser;
  if (browser._remoteFinder !== previous) fail('finder_unavailable');
  finder = new FinderParent(browser);
  for (const key of [...stateKeys, '_caseSensitive', '_entireWord', '_matchDiacritics']) finder[key] = previous[key];
  finder._listeners = new Set(previous._listeners);
  browser._remoteFinder = finder;
  for (const method of ['sendMessageToAllContexts', 'sendMessageToContext', 'onResultFound', 'updateHighlightAndMatchCount', 'callListeners']) previous[method] = () => {};
  previous.sendQueryToContext = () => Promise.resolve(undefined);
  const proto = Object.getPrototypeOf(finder);
  const state = { epoch: 0, finder, proto, active: null, pending: 0, saved: Object.fromEntries(stateKeys.map(k => [k, finder[k]])) };
  const invalidate = (reason = 'superseded') => { const active = state.active; state.active = null; state.epoch++; active?.cancel(reason); };
  for (const method of ['doFind', 'highlight', 'requestMatchesCount', 'setToSelection']) {
    finder[method] = function (...args) {
      invalidate();
      const scope = receiver(state);
      // Native fastFind/findAgain do not await doFind. Consume rejection here.
      return Promise.resolve(proto[method].apply(scope, args)).catch(() => {});
    };
  }
  for (const method of ['sendMessageToAllContexts', 'sendMessageToContext']) {
    finder[method] = function (...args) {
      if (state.active || !guiAuxiliaryMessages.has(args[0])) invalidate();
      const result = proto[method].apply(finder, args);
      return result;
    };
  }
  finder.swapBrowser = function (browser) {
    // Native docshell adoption rewires Finder before the tab-ID registry is
    // necessarily updated. This is ownership evidence, not a GUI search.
    const result = proto.swapBrowser.call(finder, browser);
    invalidate('tab_moved');
    state.saved = Object.fromEntries(stateKeys.map(k => [k, finder[k]]));
    return result;
  };
  finder.onFindbarClose = function () {
    invalidate(); state.saved._lastFoundBrowsingContext = null;
    return proto.onFindbarClose.call(finder);
  };
  finder.onResultFound = () => {};
  finder.updateHighlightAndMatchCount = () => {};
  finder.callListeners = () => {};
  finder.sendQueryToContext = function (name, ...args) {
    if (['Finder:Find', 'Finder:Highlight', 'Finder:MatchesCount', 'Finder:UpdateHighlightAndMatchCount'].includes(name)) return Promise.resolve(undefined);
    return proto.sendQueryToContext.call(finder, name, ...args);
  };
  state.invalidate = invalidate;
  sessions.set(finder, state);
  return state;
}

function receiver(state, guard = () => {}, cli = null) {
  const { finder, proto, epoch } = state;
  const scope = Object.assign(Object.create(proto), state.saved, {
    _browser: finder._browser, _listeners: finder._listeners,
    _caseSensitive: finder._caseSensitive, _entireWord: finder._entireWord, _matchDiacritics: finder._matchDiacritics,
  });
  const check = () => { guard(); if (state.epoch !== epoch) fail('superseded'); };
  const publish = () => {
    check();
    for (const key of stateKeys) finder[key] = state.saved[key] = scope[key];
  };
  scope.sendQueryToContext = async (name, args, context) => {
    try {
      check();
      if (!cli) {
        // Preserve native GUI traversal: absent global -> {}, actor rejection
        // -> undefined. Only our generation fence applies, not CLI lifetimes.
        state.pending++;
        try {
          const response = await proto.sendQueryToContext.call(scope, name, { ...args }, context);
          check();
          return response;
        } finally { state.pending--; }
      }
      const global = context.currentWindowGlobal;
      if (!global) fail('document_changed');
      // The captured actor, never a replacement document's actor after await.
      if (cli && state.pending >= 128) fail('busy');
      let response;
      state.pending++;
      try { response = await global.getActor('Finder').sendQuery(name, { ...args }); }
      finally { state.pending--; }
      check();
      if (context.currentWindowGlobal !== global) fail('document_changed');
      return response;
    } catch (error) { if (cli) throw error; return undefined; }
  };
  for (const method of ['sendMessageToAllContexts', 'sendMessageToContext']) {
    scope[method] = (...args) => { check(); return proto[method].apply(scope, args); };
  }
  scope.callListeners = (method, args) => {
    try { check(); } catch { return; }
    // Native onFindResult(storeResult=true) may open and focus a hidden
    // findbar after a miss. CLI updates status without that focus path.
    if (cli && method === 'onFindResult') args = [{ ...args[0], storeResult: false }];
    proto.callListeners.call(scope, method, args);
  };
  scope.onResultFound = response => {
    check();
    if (cli && response?.searchString !== cli.text) fail('reply_invalid');
    scope._foundSearchString = response.searchString;
    publish();
    if (cli) cli.result = response;
    proto.onResultFound.call(scope, response);
  };
  if (cli) scope.updateHighlightAndMatchCount = options => {
    check();
    // Do not use FinderParent's partial aggregation: it can publish a prefix
    // when a frame returned null, and adding -1 to another frame hides a cap.
    cli.countPromise = Promise.all(options.list.map(context => scope.sendQueryToContext(options.message, {
      ...options.args, foundInThisFrame: options.foundBrowsingContextId === context.id &&
        options.args.result !== Ci.nsITypeAheadFind.FIND_NOTFOUND,
    }, context))).then(responses => {
      check();
      if (responses.some((r, i) => r?.searchString !== cli.text || r?.browsingContextId !== options.list[i].id)) fail('reply_invalid');
      const count = summarizeCounts(responses, options.foundBrowsingContextId);
      cli.count = count;
      if (count.status === 'complete' || count.status === 'limited') {
        scope.callListeners('onMatchesCountResult', [{ searchString: cli.text, current: count.current ?? 0,
          total: count.status === 'limited' ? -1 : count.total, limit: count.limit }]);
      }
      return count;
    }).catch(error => { cli.countError = error?.reason || 'actor_lost'; });
  };
  scope.check = check;
  scope.publish = publish;
  return scope;
}

export function summarizeCounts(responses, foundId) {
  if (!responses.length || responses.some(r => !r || !Number.isSafeInteger(r.total) || r.total < -1 ||
      !Number.isSafeInteger(r.current) || r.current < 0 || !Number.isSafeInteger(r.limit) || r.limit < 0)) {
    return { status: 'pending', total: null, current: null, limit: null };
  }
  if (responses.some(r => !r.limit)) return { status: 'disabled', total: null, current: null, limit: 0 };
  const limit = Math.min(...responses.map(r => r.limit));
  if (responses.some(r => r.total === -1)) return { status: 'limited', total: null, current: null, limit };
  let total = 0, current = 0;
  for (const r of responses) {
    if (r.current > r.total) return { status: 'pending', total: null, current: null, limit: null };
    if (r.browsingContextId === foundId) current = total + r.current;
    total += r.total;
  }
  return { status: 'complete', total, current, limit };
}

export const BesideFind = {
  async find(params, { current, watch, available }) {
    const { tab, mode = 'start', text, caseSensitive = false, entireWord = false, matchDiacritics = false, highlight = false } = params;
    if (!['start', 'next', 'previous', 'clear'].includes(mode) ||
        (mode !== 'clear' && (typeof text !== 'string' || !text.length || text.length > LIMIT.text)) ||
        [caseSensitive, entireWord, matchDiacritics, highlight].some(x => typeof x !== 'boolean')) return { error: 'find_invalid' };
    if (busy.has(tab)) return { error: 'find_refused', reason: 'busy' };
    busy.add(tab);
    const watches = [];
    let timer, state, owner, checkLifetime, touched = false, ended = false, deferred = false;
    const cleanup = () => {
      ended = true; clearTimeout(timer);
      if (owner && state?.active === owner) { state.active = null; state.epoch++; }
      for (const w of watches) w.release();
      busy.delete(tab);
    };
    try {
      const initial = current(), browser = initial.tab.linkedBrowser, context = browser.browsingContext;
      let finder = browser.finder;
      if (typeof finder.doFind !== 'function' || typeof finder.gatherBrowsingContexts !== 'function') return { error: 'find_refused', reason: 'finder_unavailable' };
      const countLimit = Services.prefs.getIntPref('accessibility.typeaheadfind.matchesCountLimit', 1000);
      if (countLimit < 0 || countLimit > 10000) return { error: 'find_refused', reason: 'count_limit' };
      const contexts = finder.gatherBrowsingContexts(context);
      if (!contexts.length || contexts.length > LIMIT.frames) return { error: 'find_refused', reason: 'frame_limit' };
      const docs = contexts.map(c => {
        const global = c.currentWindowGlobal, url = global?.documentURI?.spec;
        // Finder's native traversal is deliberately unchanged. Refuse mixed
        // non-web trees rather than searching documents outside this contract.
        if (!global || !/^https?:/i.test(url) || global.documentPrincipal?.schemeIs?.('resource')) fail('frame_kind');
        const lifetime = watch(c, global, url); watches.push(lifetime);
        return { context: c, global, parent: c.parent, lifetime };
      });
      const deadline = Date.now() + LIMIT.timeout;
      let uiCurrent = () => true;
      checkLifetime = () => {
        const now = current();
        if (!now) fail('tab_closed');
        if (now.tab !== initial.tab || now.win !== initial.win || now.tab.linkedBrowser !== browser || finder._browser !== browser) fail('tab_moved');
        const latest = finder.gatherBrowsingContexts(context);
        if (latest.length !== docs.length || docs.some((d, i) => latest[i] !== d.context || !d.lifetime.alive() ||
            d.context.currentWindowGlobal !== d.global || d.context.parent !== d.parent)) fail('document_changed');
      };
      const guard = () => {
        checkLifetime();
        if (ended || Date.now() >= deadline) fail('deadline');
        if (available()) fail('unavailable');
        if (!uiCurrent()) fail('superseded');
      };
      let rejectCancelled;
      const cancelled = new Promise((_, reject) => { rejectCancelled = reject; });
      // Timer is parent-owned; a background page's throttling does not apply.
      timer = setTimeout(() => rejectCancelled(Object.assign(new Error('Find timeout'), { reason: 'deadline' })), LIMIT.timeout);
      const bar = await Promise.race([initial.win.gBrowser.getFindBar(initial.tab), cancelled]);
      guard();
      if (!bar || bar.browser !== browser) fail('tab_moved');
      if (mode === 'next' || mode === 'previous') {
        if (bar._findField.value !== text || finder._searchString !== text || finder._caseSensitive !== caseSensitive ||
            finder._entireWord !== entireWord || finder._matchDiacritics !== matchDiacritics) return { error: 'find_refused', reason: 'find_state' };
      }
      if (sessions.get(finder)?.pending >= 128) return { error: 'find_refused', reason: 'busy' };
      state = coordinate(finder);
      finder = state.finder;
      // Update this tab's actual UI without opening/focusing it or writing
      // global find prefs. No initial-selection/clipboard-prefill calls.
      touched = true;
      bar._cancelTimers();
      if (bar._startFindDeferred) { bar._startFindDeferred.resolve(); bar._startFindDeferred = null; }
      bar.findMode = bar.FIND_NORMAL;
      bar._findField.value = mode === 'clear' ? '' : text;
      bar._findFailedString = null;
      browser._lastSearchString = bar._findField.value;
      if (mode !== 'clear') {
        bar._typeAheadCaseSensitive = caseSensitive ? 1 : 0;
        bar._matchDiacritics = matchDiacritics ? 1 : 0;
        bar._entireWord = entireWord;
        bar._updateCaseSensitivity(); bar._updateDiacriticMatching(); bar._setEntireWord();
      }
      bar._setHighlightAll(mode === 'clear' ? false : highlight, true);
      finder.onHighlightAllChange(mode === 'clear' ? false : highlight);
      bar._enableFindButtons(mode !== 'clear');
      bar._updateFindUI(); bar._updateBrowserWithState();
      bar._updateStatusUI();
      bar.onMatchesCountResult({ total: 0 }); // reset old count in UI, never report it as a result
      state.invalidate();
      owner = { cancel: reason => rejectCancelled(Object.assign(new Error('Find superseded'), { reason })) };
      state.active = owner;
      uiCurrent = () => bar._findField.value === (mode === 'clear' ? '' : text) && bar.findMode === bar.FIND_NORMAL &&
        bar._highlightAll === (mode === 'clear' ? false : highlight) && (mode === 'clear' ||
        (bar._typeAheadCaseSensitive === (caseSensitive ? 1 : 0) && bar._matchDiacritics === (matchDiacritics ? 1 : 0) && bar._entireWord === entireWord));
      const result = { text, result: null, count: null, countPromise: null };
      const scope = receiver(state, guard, result);
      const finish = answer => {
        deferred = true;
        return () => {
          try { scope.check(); return answer; }
          catch (error) { return { error: 'find_unknown', reason: error?.reason || 'actor_lost' }; }
          finally { cleanup(); }
        };
      };
      if (mode === 'clear') {
        // Queries acknowledge the native clearing effects. Never clear either
        // system clipboard, and never call focusContent or findbar.close().
        await Promise.race([Promise.all(contexts.map(async c => {
          await scope.sendQueryToContext('Finder:RemoveSelection', { keepHighlight: false }, c);
          await scope.sendQueryToContext('Finder:FindbarClose', {}, c);
        })), cancelled]);
        scope._searchString = ''; scope._foundSearchString = null; scope._lastFoundBrowsingContext = null;
        if (!bar.hidden) scope.sendMessageToAllContexts('Finder:FindbarOpen');
        scope.publish();
        return finish({ tab, document: 'd' + docs[0].global.innerWindowId, mode, status: 'cleared', matchDocument: null,
          highlight: false, count: { status: 'disabled', total: null, current: null, limit: null } });
      }
      // Finder.onHighlightAllChange does nothing before the lazy highlighter
      // exists. Initialize it through its native query, then set this tab's
      // mode explicitly; never change the profile-wide highlight preference.
      await Promise.race([Promise.all(contexts.map(c => scope.sendQueryToContext('Finder:Highlight', {
        highlight: false, searchString: text, linksOnly: false, useSubFrames: false,
      }, c))), cancelled]);
      scope.sendMessageToAllContexts('Finder:HighlightAllChange', { highlightAll: highlight });
      if (!bar.hidden) scope.sendMessageToAllContexts('Finder:FindbarOpen');
      await Promise.race([state.proto.doFind.call(scope, mode !== 'start', {
        searchString: text, findBackwards: mode === 'previous', linksOnly: false, drawOutline: false,
      }), cancelled]);
      scope.check();
      if (!result.result || ![0, 1, 2, 3].includes(result.result.result)) fail('reply_invalid');
      let countTimer;
      try { if (result.countPromise) await Promise.race([result.countPromise, cancelled,
        new Promise(resolve => { countTimer = setTimeout(resolve, LIMIT.countWait); })]); }
      finally { clearTimeout(countTimer); }
      scope.check();
      if (result.countError && result.countError !== 'actor_lost') fail(result.countError);
      const found = scope._lastFoundBrowsingContext;
      const answer = { tab, document: 'd' + docs[0].global.innerWindowId, mode,
        status: ['found', 'not_found', 'wrapped', 'pending'][result.result.result],
        matchDocument: [0, 2].includes(result.result.result) && found ? 'd' + docs.find(d => d.context === found).global.innerWindowId : null,
        highlight, count: (result.result.result !== Ci.nsITypeAheadFind.FIND_PENDING && result.count) ||
          { status: 'pending', total: null, current: null, limit: null } };
      // The caller writes this immediately. Lifetime watches are held until
      // then; late native continuations are fenced when the owner finishes.
      guard();
      return finish(answer);
    } catch (error) {
      // Native close/options/send entry points can invalidate a generation in
      // the same stack as navigation/adoption. Classify from final ownership
      // and document lifetime before calling that interruption a GUI takeover.
      try { checkLifetime?.(); } catch (lifetimeError) { error = lifetimeError; }
      return { error: touched ? 'find_unknown' : 'find_refused', reason: error?.reason || 'actor_lost' };
    } finally {
      if (!deferred) cleanup();
    }
  },
};
