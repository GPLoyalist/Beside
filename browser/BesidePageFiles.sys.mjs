// Native print UI admission and the GUI's formatted-text persist path.
// No selected-tab fallback, serializer, download fetcher or file-picker bypass.
export function requestPagePrint({ deadline }, { browser, win, alive }) {
  if (!Number.isSafeInteger(deadline)) return { error: 'invalid_params' };
  if (!alive()) return { error: 'document_changed' };
  if (Date.now() >= deadline) return { error: 'deadline' };
  // Never turn this explicitly interactive command into silent printing.
  if (Services.prefs.getBoolPref('print.always_print_silent', false)) return { error: 'refused' };
  if (!win.PrintUtils || win.PrintUtils.getPreviewBrowser(browser)) return { error: 'refused' };
  try {
    win.PrintUtils.startPrintWindow(browser.browsingContext);
    // startPrintWindow does not expose the eventual print/cancel outcome.
    return { status: 'requested', completed: false };
  } catch { return { error: 'outcome_unknown' }; }
}

export async function savePageText({ output, deadline }, { browser, win, alive, watch }) {
  let directory, document, persist, timer, admitted = false, moved = false;
  // nsIWebBrowserPersist requires the source to have finished loading.
  const ready = () => alive() && watch.alive() && browser.webProgress?.isLoadingDocument !== true;
  try {
    if (typeof output !== 'string' || !output.startsWith('/') || output.length > 4096 || output.includes('\0') || !Number.isSafeInteger(deadline)) return { error: 'invalid_params' };
    if (!ready()) return { error: 'document_changed' };
    if (Date.now() >= deadline) return { error: 'deadline' };
    // Refuse ordinary path mistakes before native persistence starts. The later
    // noOverwrite move also checks existence, but is not an atomic reservation.
    if (await IOUtils.exists(output)) return { error: 'refused' };
    if ((await IOUtils.stat(PathUtils.parent(output))).type !== 'directory') return { error: 'refused' };
    directory = await IOUtils.createUniqueDirectory(PathUtils.tempDir, 'beside-page-text', 0o700);
    const stage = PathUtils.join(directory, 'page.txt');
    document = await new Promise((resolve, reject) => browser.frameLoader.startPersistence(browser.browsingContext, {
      onDocumentReady: resolve, onError: reject,
    }));
    if (!document || document.contentType !== 'text/html') return { error: 'page_unsupported', page: 'other' };
    if (!ready()) return { error: 'document_changed' };
    if (Date.now() >= deadline) return { error: 'deadline' };
    persist = Cc['@mozilla.org/embedding/browser/nsWebBrowserPersist;1'].createInstance(Ci.nsIWebBrowserPersist);
    const flags = Ci.nsIWebBrowserPersist;
    persist.persistFlags = flags.PERSIST_FLAGS_FROM_CACHE | flags.PERSIST_FLAGS_AUTODETECT_APPLY_CONVERSION;
    const file = Cc['@mozilla.org/file/local;1'].createInstance(Ci.nsIFile);
    file.initWithPath(stage);
    await new Promise((resolve, reject) => {
      persist.progressListener = {
        QueryInterface: ChromeUtils.generateQI(['nsIWebProgressListener', 'nsISupportsWeakReference']),
        onStateChange(_progress, _request, state, status) {
          if (!(state & Ci.nsIWebProgressListener.STATE_STOP) || !(state & Ci.nsIWebProgressListener.STATE_IS_NETWORK)) return;
          Components.isSuccessCode(status) ? resolve() : reject(Error('persist'));
        },
        onProgressChange() {}, onLocationChange() {}, onStatusChange() {}, onSecurityChange() {}, onContentBlockingEvent() {},
      };
      // Cancellation asks native persistence to stop; retain the document/stage
      // until native terminal callback, even if the broker stops waiting first.
      timer = win.setTimeout(() => { try { persist.cancelSave(); } catch {} }, Math.max(1, deadline - Date.now()));
      admitted = true;
      persist.saveDocument(document, Services.io.newFileURI(file), null, 'text/plain',
        flags.ENCODE_FLAGS_FORMATTED | flags.ENCODE_FLAGS_ABSOLUTE_LINKS | flags.ENCODE_FLAGS_NOFRAMES_CONTENT, 80);
    });
    win.clearTimeout(timer); timer = null;
    if (!ready() || Date.now() >= deadline) return { error: 'outcome_unknown' };
    const stat = await IOUtils.stat(stage);
    if (stat.type !== 'regular' || !Number.isSafeInteger(stat.size) || stat.size > 67108864) return { error: 'refused' };
    if (!ready() || Date.now() >= deadline) return { error: 'outcome_unknown' };
    await IOUtils.move(stage, output, { noOverwrite: true }); moved = true;
    const final = await IOUtils.stat(output);
    if (final.type !== 'regular' || final.size !== stat.size || !ready()) return { error: 'outcome_unknown' };
    return { output, bytes: final.size, format: 'text', completed: true };
  } catch { return { error: admitted || moved ? 'outcome_unknown' : 'refused' }; }
  finally {
    if (timer) win.clearTimeout(timer);
    if (persist) persist.progressListener = null;
    try { document?.close(); } catch {}
    if (directory) { try { await IOUtils.remove(directory, { recursive: true }); } catch {} }
    watch.release();
  }
}
