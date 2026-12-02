// Bounded silent export, not a general PDF parser. Only classic, single xref
// output is supported. Platform/content correctness still requires native QA.
export const PDF_LIMIT = 67108864;

export function validatePDF(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 32 || bytes.length > PDF_LIMIT) return false;
  const ascii = (start, end) => {
    let text = '';
    for (let i = start; i < end; i++) text += String.fromCharCode(bytes[i]);
    return text;
  };
  if (!/^%PDF-1\.[0-9][\r\n]/.test(ascii(0, 10))) return false;
  const tail = /startxref\s+(\d+)\s+%%EOF\s*$/.exec(ascii(Math.max(0, bytes.length - 1024), bytes.length));
  if (!tail) return false;
  let pos = Number(tail[1]);
  if (!Number.isSafeInteger(pos) || pos < 8 || pos >= bytes.length) return false;
  const line = () => {
    const start = pos;
    while (pos < bytes.length && bytes[pos] !== 10 && bytes[pos] !== 13 && pos - start <= 256) pos++;
    if (pos - start > 256 || pos >= bytes.length) throw Error('line');
    const result = ascii(start, pos);
    if (bytes[pos++] === 13 && bytes[pos] === 10) pos++;
    return result;
  };
  try {
    if (line() !== 'xref') return false; // xref streams are unsupported
    const seen = new Set();
    for (;;) {
      const header = line();
      if (header === 'trailer') break;
      const section = /^(\d+) (\d+)\s*$/.exec(header);
      if (!section) return false;
      const first = Number(section[1]), count = Number(section[2]);
      if (!Number.isSafeInteger(first) || count < 1 || first + count > bytes.length / 20) return false;
      for (let n = first; n < first + count; n++) {
        if (seen.has(n)) return false;
        seen.add(n);
        const entry = /^(\d{10}) (\d{5}) ([nf])\s*$/.exec(line());
        if (!entry) return false;
        if (entry[3] === 'n') {
          const offset = Number(entry[1]), generation = Number(entry[2]);
          if (offset < 8 || offset >= Number(tail[1]) ||
              !new RegExp(`^${n} ${generation} obj(?:\\s|$)`).test(ascii(offset, Math.min(offset + 48, bytes.length)))) return false;
        }
      }
    }
    if (bytes.length - pos > 65536) return false;
    const trailer = ascii(pos, bytes.length);
    const size = /\/Size\s+(\d+)\b/.exec(trailer);
    if (!size || Number(size[1]) !== seen.size || /\/(?:Prev|XRefStm)\b/.test(trailer) ||
        !/^\s*<<[\s\S]*>>\s*startxref\s+\d+\s+%%EOF\s*$/.test(trailer)) return false;
    for (let n = 0; n < seen.size; n++) if (!seen.has(n)) return false;
    return true;
  } catch { return false; }
}

export async function savePDF({ output, deadline }, { browser, alive, watch }) {
  let stream, sink, input, writing = false;
  const failure = (reason, fileMayExist = false) => ({ error: 'pdf_failed', reason, fileMayExist });
  const ready = () => alive() && watch.alive();
  try {
    if (typeof output !== 'string' || !output.startsWith('/') || output.includes('\0') || output.length > 4096 || !Number.isSafeInteger(deadline)) return failure('invalid');
    if (!ready()) return failure('document_changed');
    if (Date.now() >= deadline) return failure('deadline');
    const settings = Cc['@mozilla.org/gfx/printsettings-service;1'].getService(Ci.nsIPrintSettingsService).createNewPrintSettings();
    Object.assign(settings, {
      isInitializedFromPrinter: true, isInitializedFromPrefs: true, printerName: 'Beside PDF',
      outputFormat: Ci.nsIPrintSettings.kOutputFormatPDF, printSilent: true,
      paperSizeUnit: Ci.nsIPrintSettings.kPaperSizeInches, paperWidth: 21 / 2.54, paperHeight: 29.7 / 2.54,
      usePageRuleSizeAsPaperSize: true, orientation: Ci.nsIPrintSettings.kPortraitOrientation,
      marginTop: 1 / 2.54, marginBottom: 1 / 2.54, marginLeft: 1 / 2.54, marginRight: 1 / 2.54,
      unwriteableMarginTop: 0, unwriteableMarginBottom: 0, unwriteableMarginLeft: 0, unwriteableMarginRight: 0,
      scaling: 1, shrinkToFit: true, printBGColors: false, printBGImages: false,
      headerStrCenter: '', headerStrLeft: '', headerStrRight: '', footerStrCenter: '', footerStrLeft: '', footerStrRight: '',
      outputDestination: Ci.nsIPrintSettings.kOutputDestinationStream,
    });
    stream = Cc['@mozilla.org/storagestream;1'].createInstance(Ci.nsIStorageStream);
    stream.init(4096, PDF_LIMIT + 1);
    sink = stream.getOutputStream(0);
    settings.outputStream = sink;
    // Do not race this promise: Gecko may still be using the stream after the
    // caller stops waiting. The parent busy lease lasts until this settles.
    await browser.browsingContext.print(settings);
    sink.close();
    if (!ready()) return failure('document_changed');
    if (Date.now() >= deadline) return failure('deadline');
    const length = stream.length;
    if (length > PDF_LIMIT) return failure('size_limit');
    if (!Number.isInteger(length) || length < 32) return failure('encoding');
    input = Cc['@mozilla.org/binaryinputstream;1'].createInstance(Ci.nsIBinaryInputStream);
    input.setInputStream(stream.newInputStream(0));
    const buffer = new ArrayBuffer(length);
    if (input.readArrayBuffer(length, buffer) !== length || !validatePDF(new Uint8Array(buffer))) return failure('encoding');
    if (!ready()) return failure('document_changed');
    if (Date.now() >= deadline) return failure('deadline');
    writing = true;
    let written;
    try { written = await IOUtils.write(output, new Uint8Array(buffer), { mode: 'create' }); }
    catch (error) { return failure(error?.name === 'NoModificationAllowedError' ? 'exists' : 'write_failed', error?.name !== 'NoModificationAllowedError'); }
    if (written !== length) return failure('write_failed', true);
    if (!ready()) return failure('document_changed', true);
    return { output, bytes: written, format: 'pdf' };
  } catch { return failure(writing ? 'write_failed' : 'print_failed', writing); }
  finally {
    // nsIStorageStream has no close method. Its output and input interfaces do.
    try { input?.close(); } catch { /* already closed */ }
    try { sink?.close(); } catch { /* already closed */ }
    watch.release();
  }
}
