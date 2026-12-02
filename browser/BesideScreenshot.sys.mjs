// Explicit local PNG export. No download list, tab selection or page script.
// drawSnapshot(null, 1) means the visible viewport at one pixel per CSS px.
export const SCREENSHOT_LIMITS = Object.freeze({ dimension: 8192, pixels: 16777216, bytes: 67108864 });

export async function saveScreenshot({ output, deadline }, { browser, global, alive, watch }) {
  let snapshot, canvas, writing = false;
  const failure = (reason, fileMayExist = false) => ({ error: 'screenshot_failed', reason, fileMayExist });
  const ready = () => alive() && watch.alive();
  const bounded = (width, height) => Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0 &&
    width <= SCREENSHOT_LIMITS.dimension && height <= SCREENSHOT_LIMITS.dimension && width * height <= SCREENSHOT_LIMITS.pixels;
  try {
    if (typeof output !== 'string' || !output.startsWith('/') || output.includes('\0') || output.length > 4096 || !Number.isSafeInteger(deadline)) return failure('invalid');
    if (!ready()) return failure('document_changed');
    if (Date.now() >= deadline) return failure('deadline');
    // Bound the viewport before asking Gecko to allocate its bitmap, then
    // validate the actual bitmap too. No full-page rect or device scale.
    const rect = browser.getBoundingClientRect();
    if (!bounded(Math.ceil(rect.width), Math.ceil(rect.height))) return failure('size_limit');
    snapshot = await global.drawSnapshot(null, 1, 'rgb(255,255,255)');
    if (!ready()) return failure('document_changed');
    const { width, height } = snapshot;
    if (!bounded(width, height)) return failure('size_limit');
    canvas = new OffscreenCanvas(width, height);
    canvas.getContext('2d').drawImage(snapshot, 0, 0);
    snapshot.close(); snapshot = null;
    const blob = await canvas.convertToBlob({ type: 'image/png' });
    if (blob.type !== 'image/png' || blob.size < 24 || blob.size > SCREENSHOT_LIMITS.bytes) return failure('encoding');
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (![137,80,78,71,13,10,26,10].every((n, i) => bytes[i] === n) || view.getUint32(12) !== 0x49484452 ||
        view.getUint32(16) !== width || view.getUint32(20) !== height) return failure('encoding');
    if (!ready()) return failure('document_changed');
    if (Date.now() >= deadline) return failure('deadline');
    // PR_CREATE_FILE | PR_EXCL, no tmpPath: existing files and final symlinks
    // cannot be replaced. A rejected write can leave a partial new file.
    writing = true;
    let written;
    try { written = await IOUtils.write(output, bytes, { mode: 'create' }); }
    catch (error) { return failure(error?.name === 'NoModificationAllowedError' ? 'exists' : 'write_failed', error?.name !== 'NoModificationAllowedError'); }
    if (written !== bytes.byteLength) return failure('write_failed', true);
    if (!ready()) return failure('document_changed', true);
    return { output, bytes: written, width, height, format: 'png' };
  } catch { return failure(writing ? 'write_failed' : 'capture_failed', writing); }
  finally {
    try { snapshot?.close(); } catch { /* an already lost bitmap */ }
    try { if (canvas) { canvas.width = 0; canvas.height = 0; } } finally { watch.release(); }
  }
}
