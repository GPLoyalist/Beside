// Real parent/helper/adapter/broker/CLI, synthetic native print/storage only.
// These bytes are not CoreGraphics evidence or a page/rendering validation.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync, existsSync, symlinkSync, realpathSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { command, validate } from '../src/control/registry.mjs';
import { browserControl } from '../src/control/browser.mjs';
import { startControlBroker } from '../src/control/broker.mjs';
const root = fileURLToPath(new URL('..', import.meta.url));
const scratch = mkdtempSync(join(root, '.local/worker-browser-pdf-implement-tests-'));
const TAB = 't' + '1'.repeat(16), WINDOW = 'w' + '2'.repeat(16);
function load(file, names, env) {
  const source = readFileSync(join(root, file), 'utf8').replace(/^import [\s\S]*?;\n/gm, '').replace(/^export /gm, '');
  return new Function(...Object.keys(env), source + '\nreturn {' + names.join(',') + '};')(...Object.values(env));
}
function pdf() {
  const head = '%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n';
  return Buffer.from(head + `xref\n0 2\n0000000000 65535 f \n0000000009 00000 n \ntrailer\n<< /Size 2 /Root 1 0 R >>\nstartxref\n${head.length}\n%%EOF\n`);
}
let serial = 0;
function fixture() {
  const f = { prints: 0, writes: 0, closes: 0, released: 0, alive: true, watched: true, bytes: pdf(), selected: 'peer', scroll: 37 };
  const stream = { init(segment, max) { assert.equal(segment, 4096); assert.equal(max, 67108865); },
    getOutputStream(offset) { assert.equal(offset, 0); return { close() { assert(!f.printing, 'stream closed while native print unresolved'); f.closes++; } }; },
    get length() { return f.length ?? f.bytes.length; }, newInputStream(offset) { assert.equal(offset, 0); return {}; } };
  const input = { setInputStream() {}, readArrayBuffer(length, buffer) { new Uint8Array(buffer).set(f.bytes); return f.shortRead ? length - 1 : length; }, close() { f.inputClosed = true; } };
  const Cc = {
    '@mozilla.org/gfx/printsettings-service;1': { getService: () => ({ createNewPrintSettings: () => ({}) }) },
    '@mozilla.org/storagestream;1': { createInstance: () => stream },
    '@mozilla.org/binaryinputstream;1': { createInstance: () => input },
  };
  const Ci = { nsIPrintSettings: { kOutputFormatPDF: 2, kPaperSizeInches: 0, kPortraitOrientation: 0, kOutputDestinationStream: 2 } };
  const IOUtils = { async write(path, bytes, options) {
    f.writes++; assert.deepEqual(options, { mode: 'create' });
    if (f.writeHook) return f.writeHook(path, bytes);
    try { await writeFile(path, bytes, { flag: 'wx' }); return bytes.length; }
    catch (e) { if (e.code === 'EEXIST') e.name = 'NoModificationAllowedError'; throw e; }
  } };
  const { savePDF, validatePDF } = load('browser/BesidePDF.sys.mjs', ['savePDF', 'validatePDF'], { Cc, Ci, IOUtils, Date: { now: () => f.now ?? Date.now() } });
  const global = { innerWindowId: 81 };
  const context = { currentWindowGlobal: global, async print(settings) {
    f.prints++; f.settings = settings; f.printing = true;
    try { await f.hook?.(); } finally { f.printing = false; }
  } };
  const browser = { browsingContext: context, currentURI: { spec: 'https://fixture.test/', scheme: 'https' }, documentURI: { spec: 'https://fixture.test/' } };
  const tab = { linkedPanel: 'loaded', hasAttribute: () => false, linkedBrowser: browser }, win = { private: true, closed: false };
  const { BesideControl } = load('browser/BesideControl.sys.mjs', ['BesideControl'], {
    savePDF, Services: { startup: {} }, ChromeUtils: { generateQI: () => () => {} }, Cc, Ci, Cr: {}, Components: {},
    PrivateBrowsingUtils: { isWindowPrivate: w => w.private }, BesidePages: { controlWatch: () => ({ alive: () => f.watched, release() { f.released++; } }) },
  });
  const parent = Object.create(BesideControl);
  parent.findTab = id => f.alive && id === TAB ? { tab, win } : null; parent.windowId = () => WINDOW;
  f.output = join(scratch, `export ${++serial}.pdf`); f.params = { tab: TAB, output: f.output, deadline: Date.now() + 5000 };
  Object.assign(f, { parent, global, browser, tab, win, validatePDF });
  f.run = () => parent.answer('control-page-pdf', f.params);
  return f;
}
test('exact inactive private tab PDF completes with fixed settings and bounded metadata', async () => {
  const f = fixture(), result = await f.run();
  assert.deepEqual(result, { output: f.output, bytes: f.bytes.length, format: 'pdf', tab: TAB, window: WINDOW, document: 'd81', private: true });
  assert.deepEqual(readFileSync(f.output), f.bytes);
  assert.equal(validate(command('page.pdf').wireResult, { instanceId: 'a'.repeat(24), ...result }), null);
  assert.equal(f.settings.paperWidth, 21 / 2.54); assert.equal(f.settings.paperHeight, 29.7 / 2.54);
  assert.equal(f.settings.marginTop, 1 / 2.54); assert.equal(f.settings.scaling, 1);
  assert.equal(f.settings.shrinkToFit, true); assert.equal(f.settings.printSilent, true);
  assert.equal(f.settings.printBGImages, false); assert.equal(f.settings.usePageRuleSizeAsPaperSize, true);
  assert.equal(f.settings.headerStrCenter, ''); assert.equal(f.released, 1); assert(f.inputClosed);
  assert.deepEqual([f.selected, f.scroll], ['peer', 37]);
});
test('bounded bytes reject oversized, missing EOF, lost offsets, xref stream and short read without output', async () => {
  const original = pdf();
  for (const bytes of [original.subarray(0, original.length - 6), Buffer.from(original.toString().replace('0000000009', '0000000010')),
    Buffer.from(original.toString().replace('xref\n0 2', '2 0 obj\n0 2')), Buffer.from(original.toString().replace('/Size 2', '/Size 3'))]) {
    const f = fixture(); f.bytes = bytes; assert.equal((await f.run()).reason, 'encoding'); assert.equal(f.writes, 0);
  }
  const large = fixture(); large.length = 67108865; assert.equal((await large.run()).reason, 'size_limit'); assert.equal(large.writes, 0);
  const short = fixture(); short.shortRead = true; assert.equal((await short.run()).reason, 'encoding'); assert.equal(short.writes, 0);
});
test('print failure, exact target rejection and changed document leave no output', async () => {
  const closed = fixture(); closed.alive = false; assert.equal((await closed.run()).error, 'tab_not_found');
  const lazy = fixture(); lazy.tab.linkedPanel = ''; assert.equal((await lazy.run()).error, 'page_not_loaded');
  const internal = fixture(); internal.browser.currentURI = { spec: 'about:config', scheme: 'about' }; assert.equal((await internal.run()).error, 'page_unsupported');
  const viewer = fixture(); viewer.global.documentPrincipal = { schemeIs: () => true }; assert.equal((await viewer.run()).error, 'page_unsupported');
  const failed = fixture(); failed.hook = () => { throw Error('private/path'); }; assert.equal((await failed.run()).reason, 'print_failed');
  const changed = fixture(); changed.hook = () => { changed.browser.browsingContext.currentWindowGlobal = {}; }; assert.equal((await changed.run()).reason, 'document_changed');
  for (const f of [closed, lazy, internal, viewer, failed, changed]) { assert.equal(f.writes, 0); assert(!existsSync(f.output)); }
});
test('unsettled print owns stream and busy lease; late deadline never publishes', async () => {
  const f = fixture(); let release; f.hook = () => new Promise(r => { release = r; });
  const pending = f.run(); await Promise.resolve();
  assert.equal(f.closes, 0); assert.equal(f.writes, 0);
  assert.equal((await f.run()).reason, 'busy'); assert.equal(f.prints, 1);
  f.now = f.params.deadline; release(); assert.equal((await pending).reason, 'deadline');
  assert.equal(f.writes, 0); assert.equal(f.parent.pdfInFlight, false); assert.equal(f.released, 1);
});
test('exclusive create preserves existing file/symlink; write failures and post-write stale are uncertain', async () => {
  const f = fixture(); writeFileSync(f.output, 'original'); assert.equal((await f.run()).reason, 'exists'); assert.equal(readFileSync(f.output, 'utf8'), 'original');
  const link = fixture(); symlinkSync(f.output, link.output); assert.equal((await link.run()).reason, 'exists'); assert.equal(readFileSync(f.output, 'utf8'), 'original');
  const partial = fixture(); partial.writeHook = async path => { writeFileSync(path, 'partial'); throw Error('disk secret'); };
  assert.deepEqual(await partial.run(), { error: 'pdf_failed', reason: 'write_failed', fileMayExist: true });
  const changed = fixture(); changed.writeHook = async (path, bytes) => { await writeFile(path, bytes, { flag: 'wx' }); changed.watched = false; return bytes.length; };
  assert.deepEqual(await changed.run(), { error: 'pdf_failed', reason: 'document_changed', fileMayExist: true });
});
test('adapter strictly binds output and target; malformed success never escapes', async () => {
  const f = fixture(), result = await f.run();
  for (const bad of [{ ...result, tab: 't' + '3'.repeat(16) }, { ...result, output: '/other' }, { ...result, base64: 'secret' }, { ...result, format: 'png' }]) {
    await assert.rejects(browserControl({ request: async () => bad }, () => true).pdfPage({ tab: TAB, output: f.output }, Date.now() + 1000), { code: 'outcome_unknown' });
  }
  await assert.rejects(browserControl({ request: async () => ({ error: 'pdf_failed', reason: 'write_failed', fileMayExist: true }) }, () => true).pdfPage({ tab: TAB, output: f.output }, Date.now() + 1000), e => e.code === 'outcome_unknown' && e.details.fileMayExist);
  await assert.rejects(browserControl({ request: async () => ({ error: 'pdf_failed', reason: 'busy', fileMayExist: false }) }, () => true).pdfPage({ tab: TAB, output: f.output }, Date.now() + 1000), e => e.code === 'busy' && e.details.fileMayExist === false);
  await assert.rejects(browserControl({ request: async () => ({ error: 'pdf_failed', reason: 'busy', fileMayExist: true }) }, () => true).pdfPage({ tab: TAB, output: f.output }, Date.now() + 1000), { code: 'outcome_unknown' });
  assert(validate(command('page.pdf').params, { tab: TAB, output: 'relative' }));
});
const cli = (args, directory) => new Promise(resolve => {
  execFile(process.execPath, [join(root, 'cli/beside.mjs'), ...args, '--json'], { cwd: scratch, env: { ...process.env, BESIDE_CONTROL_DIR: directory } }, (error, stdout, stderr) => {
    let json; try { json = JSON.parse(stdout); } catch {}
    resolve({ code: error?.code || 0, json, stdout, stderr });
  });
});
test('real CLI/broker exact replay executes one print/write and resolves cwd path', async t => {
  const f = fixture(), directory = join(mkdtempSync(join(realpathSync('/tmp'), 'worker-browser-pdf-implement-')), 'c');
  const adapter = browserControl({ request: (op, scope, args) => { assert.equal(op, 'control-page-pdf'); assert.equal(scope, 'control'); f.params = args; return f.run(); } }, () => true);
  const broker = await startControlBroker({ directory, profile: { id: 'ab'.repeat(16), idSource: 'profile' }, browser: { ...adapter, identity: async () => ({ version: '157', profileName: null }), windows: async () => [] } });
  t.after(() => broker.close());
  const args = ['page', 'pdf', TAB, '--output', 'cli export.pdf', '--request-id', 'pdf-exact-replay'];
  const first = await cli(args, directory); assert.equal(first.code, 0, JSON.stringify(first));
  const second = await cli(args, directory); assert.equal(second.code, 0, JSON.stringify(second));
  assert.deepEqual(second.json.result, first.json.result); assert.equal(f.prints, 1); assert.equal(f.writes, 1);
  assert.equal(first.json.result.output, resolve(scratch, 'cli export.pdf'));
  const missing = await cli(['page', 'pdf', TAB], directory); assert.equal(missing.json.error.code, 'usage_error'); assert.equal(f.prints, 1);
});
test('CLI wait timeout does not cancel native print; late completion cannot write and replay cannot restart', async t => {
  const f = fixture(), directory = join(mkdtempSync(join(realpathSync('/tmp'), 'worker-browser-pdf-implement-')), 'c');
  let release;
  f.hook = () => new Promise(r => { release = r; });
  const adapter = browserControl({ request: (_op, _scope, args) => { f.params = args; return f.run(); } }, () => true);
  const broker = await startControlBroker({ directory, profile: { id: 'cd'.repeat(16), idSource: 'profile' }, browser: { ...adapter, identity: async () => ({ version: '157', profileName: null }), windows: async () => [] } });
  t.after(() => broker.close());
  const args = ['page', 'pdf', TAB, '--output', 'late.pdf', '--request-id', 'pdf-timeout-replay'];
  const first = await cli([...args, '--timeout', '200ms'], directory);
  assert.equal(first.json.error.code, 'outcome_unknown', JSON.stringify(first));
  assert.equal(f.prints, 1); assert.equal(f.closes, 0); assert.equal(f.writes, 0);
  f.now = f.params.deadline; release();
  const replay = await cli(args, directory);
  assert.equal(replay.json.error.details.reason, 'deadline', JSON.stringify(replay));
  assert.equal(f.prints, 1); assert.equal(f.writes, 0); assert.equal(f.parent.pdfInFlight, false);
  assert(!existsSync(resolve(scratch, 'late.pdf')));
});
