// Parent-process Downloads facade. Instantiate once per control lifetime.
const MAX_WAIT = 30000;
const MAX_WAITERS = 64;
const clip = (value, max = 2048) => typeof value === 'string' ? value.slice(0, max) : '';
const number = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
function sourceURL(value) {
  try {
    const url = new URL(value);
    if (!['http:', 'https:', 'ftp:'].includes(url.protocol)) return null;
    url.username = ''; url.password = '';
    return url.href.length <= 2048 ? url.href : null;
  } catch { return null; }
}
function row(download, id, isPrivate, target = null) {
  const path = clip(download.target?.path);
  const blocked = !!download.hasBlockedData || !!download.error?.becauseBlocked;
  const state = download.succeeded ? 'succeeded' : blocked ? 'blocked' : download.error ? 'failed' :
    download.canceled ? 'canceled' : download.stopped ? 'stopped' : 'downloading';
  return { id, private: isPrivate, state, name: clip(path.split(/[\\/]/).pop(), 255), path,
    sourceURL: sourceURL(download.source?.url), currentBytes: number(download.currentBytes),
    totalBytes: download.hasProgress ? number(download.totalBytes) : null,
    progress: download.hasProgress && Number.isFinite(download.progress) ? Math.max(0, Math.min(100, download.progress)) : null,
    succeeded: !!download.succeeded, canceled: !!download.canceled, error: !!download.error,
    blocked, stopped: !!download.stopped, hasPartialData: !!download.hasPartialData,
    target: target || { observation: 'cached', exists: !!download.target?.exists, size: number(download.target?.size) } };
}

export function createDownloadsControl(dependencies = {}) {
  const Downloads = dependencies.Downloads || ChromeUtils.importESModule('resource://gre/modules/Downloads.sys.mjs').Downloads;
  const io = dependencies.IOUtils || IOUtils;
  const { setTimeout, clearTimeout } = dependencies.timers || ChromeUtils.importESModule('resource://gre/modules/Timer.sys.mjs');
  const prefix = dependencies.idPrefix || Services.uuid.generateUUID().toString().replace(/[{}]/g, '');
  const ids = new WeakMap(), entries = new Map(), scopes = new Map(), waits = new Set();
  const writing = new WeakSet();
  let serial = 0, disposed = false;
  const notify = () => { for (const wake of [...waits]) wake(); };
  function add(download, privateScope) {
    if (disposed) return;
    let id = ids.get(download);
    if (!id) { id = `${prefix}:${++serial}`; ids.set(download, id); }
    // WeakRef avoids retaining removed/history objects outside the native list.
    entries.set(id, { ref: new WeakRef(download), private: privateScope });
    notify();
  }
  function initialize(privateScope) {
    if (scopes.has(privateScope)) return scopes.get(privateScope).promise;
    const record = { list: null, view: null, promise: null };
    scopes.set(privateScope, record);
    record.promise = (async () => {
      const list = await Downloads.getList(privateScope ? Downloads.PRIVATE : Downloads.PUBLIC);
      if (disposed) return;
      const view = { onDownloadAdded: d => add(d, privateScope), onDownloadChanged: notify,
        onDownloadRemoved(d) { entries.delete(ids.get(d)); ids.delete(d); notify(); } };
      record.list = list; record.view = view;
      await list.addView(view);
      if (disposed) list.removeView(view);
    })();
    return record.promise;
  }
  function exact(id) {
    const entry = entries.get(id), download = entry?.ref.deref();
    return download ? { ...entry, download } : null;
  }
  async function observe(id) {
    const entry = exact(id);
    if (!entry) return { error: 'not_found' };
    const path = entry.download.target?.path;
    let target;
    try {
      const stat = await io.stat(path);
      target = { observation: 'stat', exists: true, size: number(stat.size) };
    } catch (error) {
      target = { observation: error?.name === 'NotFoundError' ? 'stat' : 'unavailable',
        exists: error?.name === 'NotFoundError' ? false : null, size: null };
    }
    if (disposed) return { error: 'unavailable' };
    if (exact(id)?.download !== entry.download) return { error: 'not_found' };
    if (entry.download.target?.path !== path) return { error: 'unavailable' };
    return { item: row(entry.download, id, entry.private, target) };
  }
  async function write(action, params, deadline) {
    const entry = exact(params.id);
    if (!entry) return { error: 'not_found' };
    const d = entry.download;
    if (writing.has(d)) return { error: 'busy' };
    if (['open', 'reveal', 'remove'].includes(action)) {
      if (!d.stopped || d.hasBlockedData || d.error?.becauseBlocked) return { error: 'invalid_state' };
      writing.add(d);
      let started = false;
      try {
        if (action === 'remove') {
          if (Date.now() >= deadline) return { error: 'timeout' };
          // Unlike DownloadsCommon.deleteDownload, never finalize(true),
          // confirmBlock, or delete files/history belonging to the same URL.
          started = true;
          await scopes.get(entry.private).list.remove(d);
          return { id: params.id, action, status: 'completed' };
        }
        const path = d.target?.path;
        const stat = await io.stat(path);
        if (stat.type !== 'regular' || !d.succeeded || d.target?.path !== path || !d.stopped || exact(params.id)?.download !== d) return { error: 'invalid_state' };
        if (Date.now() >= deadline) return { error: 'timeout' };
        const common = dependencies.DownloadsCommon || ChromeUtils.importESModule('moz-src:///browser/components/downloads/DownloadsCommon.sys.mjs').DownloadsCommon;
        if (action === 'open') { started = true; await common.openDownload(d, { openWhere: 'tab' }); }
        else {
          const File = dependencies.File || ChromeUtils.importESModule('resource://gre/modules/FileUtils.sys.mjs').FileUtils.File;
          const file = new File(path);
          started = true;
          common.showDownloadedFile(file);
        }
        return { id: params.id, action, status: 'accepted' };
      } catch { return { error: started ? 'outcome_unknown' : 'invalid_state' }; }
      finally { writing.delete(d); }
    }
    // Match DownloadsViewUI command eligibility; blocked data is never unblocked.
    const allowed = !d.succeeded && !d.hasBlockedData && !d.error?.becauseBlocked && (
      action === 'pause' ? !d.stopped && d.hasPartialData && !d.error :
      action === 'resume' ? d.stopped && d.hasPartialData && !d.error :
      action === 'retry' ? d.stopped && (d.canceled || !!d.error) : d.hasPartialData || !d.stopped);
    if (!allowed) return { error: 'invalid_state' };
    if (disposed || exact(params.id)?.download !== d) return { error: 'not_found' };
    if (Date.now() >= deadline) return { error: 'timeout' };
    writing.add(d);
    try {
      if (action === 'resume' || action === 'retry') {
        // start resolves on transfer completion, not on acceptance. Observe its
        // rejection without waiting; list/show/wait report the native outcome.
        Promise.resolve(d.start()).catch(() => {});
        return { id: params.id, action, status: 'accepted' };
      }
      const cancelled = d.cancel();
      // Invoke immediately, as the GUI does: native removal waits for cancel.
      const removed = action === 'cancel' ? d.removePartialData() : null;
      await Promise.all([cancelled, removed]);
      // cancel() is a no-op for an already stopped failure. Firefox still
      // removes its partial data; it need not set canceled on that path.
      if (d.succeeded || !d.stopped || (!d.canceled && !(action === 'cancel' && d.error)) ||
          (action === 'cancel' && d.hasPartialData)) return { error: 'outcome_unknown' };
      return { id: params.id, action, status: 'completed' };
    } catch { return { error: 'outcome_unknown' }; }
    finally { writing.delete(d); }
  }
  async function handle(action, params = {}, { signal, deadline = Date.now() + 5000 } = {}) {
    if (disposed) return { error: 'unavailable' };
    if (!params || typeof params !== 'object' || Array.isArray(params) ||
        !['list', 'show', 'wait', 'pause', 'resume', 'cancel', 'retry', 'open', 'reveal', 'remove'].includes(action) || !Number.isSafeInteger(deadline) ||
        deadline > Date.now() + MAX_WAIT || deadline <= 0 ||
        Object.keys(params).some(key => !(action === 'list' ? ['scope', 'limit'] : ['id']).includes(key)) ||
        (action === 'list' ? !['public', 'private', 'all'].includes(params.scope ?? 'public') ||
          !Number.isSafeInteger(params.limit ?? 50) || (params.limit ?? 50) < 1 || (params.limit ?? 50) > 100 :
          typeof params.id !== 'string' || params.id.length > 128)) return { error: 'invalid_request' };
    if (signal?.aborted) return { error: 'interrupted' };
    if (deadline <= Date.now()) return { error: 'timeout' };
    // Writes are not observation waiters: no abort listener/timer may claim to
    // undo an admitted native effect. The broker owns the caller wait bound.
    if (['pause', 'resume', 'cancel', 'retry', 'open', 'reveal', 'remove'].includes(action)) return write(action, params, deadline);
    if (waits.size >= MAX_WAITERS) return { error: 'busy' };
    let timer, wake, abort, ended = false, terminalStarted = false;
    let finish;
    const result = new Promise(resolve => { finish = value => { if (!ended) { ended = true; resolve(value); } }; });
    const expired = () => disposed ? { error: 'unavailable' } : signal?.aborted ? { error: 'interrupted' } :
      Date.now() >= deadline ? { error: 'timeout' } : null;
    abort = () => finish({ error: 'interrupted' });
    wake = () => {
      const error = expired();
      if (error) finish(error);
      else if (action === 'wait') {
        const entry = exact(params.id);
        if (!entry) finish({ error: 'not_found' });
        else if (!terminalStarted && (entry.download.stopped || entry.download.succeeded)) {
          terminalStarted = true;
          void observe(params.id).then(value => {
            if (ended) return;
            const error = expired();
            if (error || value.error) { finish(error || value); return; }
            const current = exact(params.id);
            if (!current) { finish({ error: 'not_found' }); return; }
            if (current.download.stopped || current.download.succeeded) finish(value);
            else terminalStarted = false;
          }, () => finish({ error: 'unavailable' }));
        }
      }
    };
    waits.add(wake);
    signal?.addEventListener('abort', abort, { once: true });
    timer = setTimeout(() => finish({ error: 'timeout' }), Math.max(0, deadline - Date.now()));
    const work = async () => {
      if (action === 'list') {
        const scope = params.scope ?? 'public';
        await Promise.all((scope === 'all' ? [false, true] : [scope === 'private']).map(initialize));
        if (ended || expired()) return;
        const candidates = [];
        for (const [id, entry] of entries) {
          const d = entry.ref.deref();
          if (d && (scope === 'all' || entry.private === (scope === 'private'))) {
            candidates.push({ d, id, private: entry.private });
          }
        }
        // Native backfill is oldest first. Stable sort preserves insertion order
        // for equal/missing dates without changing exact object identities.
        const time = d => { const n = d.startTime?.getTime?.(); return Number.isFinite(n) ? n : 0; };
        candidates.sort((a, b) => time(b.d) - time(a.d));
        const items = candidates.slice(0, params.limit ?? 50).map(x => row(x.d, x.id, x.private));
        const total = candidates.length;
        finish({ items, total, truncated: total > items.length });
      } else if (action === 'show') { const value = await observe(params.id); finish(expired() || value); }
      else wake();
    };
    void work().catch(() => finish({ error: 'unavailable' }));
    try {
      return await result;
    } finally {
      ended = true; clearTimeout(timer); waits.delete(wake); signal?.removeEventListener('abort', abort);
    }
  }
  function dispose() {
    if (disposed) return;
    disposed = true; notify();
    for (const record of scopes.values()) if (record.list && record.view) record.list.removeView(record.view);
    entries.clear();
  }
  return { handle, dispose };
}
