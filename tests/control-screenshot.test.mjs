// Real parent/helper/adapter/broker/CLI code with synthetic bitmap and canvas.
// Disk writes below are fixture I/O, not Gecko IOUtils or real page pixels.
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
const scratch = mkdtempSync(join(root, '.local/worker-browser-screenshot-tests-'));
const TAB = 't' + '1'.repeat(16), WINDOW = 'w' + '2'.repeat(16);
function load(file, names, env) {
  const source = readFileSync(join(root, file), 'utf8').replace(/^import [\s\S]*?;\n/gm, '').replace(/^export /gm, '');
  return new Function(...Object.keys(env), source + '\nreturn {' + names.join(',') + '};')(...Object.values(env));
}
let counter = 0;
function fixture() {
  const f = { captures: 0, writes: 0, closed: 0, released: 0, alive: true, watched: true, selected: 'peer', focus: 'peer', scroll: 37, hook: null };
  const png = new Uint8Array(24);
  png.set([137,80,78,71,13,10,26,10]);
  const view = new DataView(png.buffer); view.setUint32(12, 0x49484452); view.setUint32(16, 64); view.setUint32(20, 32);
  const IOUtils = { async write(path, bytes, options) {
    f.writes++; assert.deepEqual(options, { mode: 'create' });
    if (f.writeHook) return f.writeHook(path, bytes);
    try { await writeFile(path, bytes, { flag: 'wx' }); return bytes.length; }
    catch (e) { if (e.code === 'EEXIST') e.name = 'NoModificationAllowedError'; throw e; }
  } };
  class Canvas {
    constructor(width, height) { assert.equal(width, 64); assert.equal(height, 32); f.canvas = this; this.width = width; this.height = height; }
    getContext(type) { assert.equal(type, '2d'); return { drawImage: (...args) => { assert.equal(args[0], f.bitmap); } }; }
    async convertToBlob(options) { assert.equal(options.type, 'image/png'); await f.encodeHook?.(); return new Blob([png], { type: 'image/png' }); }
  }
  const { saveScreenshot } = load('browser/BesideScreenshot.sys.mjs', ['saveScreenshot'], { OffscreenCanvas: Canvas, IOUtils, Date: { now: () => f.now ?? Date.now() } });
  const global = { innerWindowId: 81, documentURI: { spec: 'https://fixture.test/' }, async drawSnapshot(...args) {
    f.captures++; assert.deepEqual(args, [null, 1, 'rgb(255,255,255)']); await f.hook?.();
    return f.bitmap = { width: 64, height: 32, close() { f.closed++; } };
  } };
  const browser = { browsingContext: { currentWindowGlobal: global }, currentURI: { spec: 'https://fixture.test/', scheme: 'https' },
    documentURI: { spec: 'https://fixture.test/' }, getBoundingClientRect: () => ({ width: 64, height: 32 }) };
  const tab = { linkedPanel: 'loaded', hasAttribute: () => false, linkedBrowser: browser };
  const win = { private: true, closed: false };
  const watch = () => ({ alive: () => f.watched, release() { f.released++; } });
  const { BesideControl } = load('browser/BesideControl.sys.mjs', ['BesideControl'], {
    saveScreenshot, Services: { startup: {} }, ChromeUtils: { generateQI: () => () => {} }, Cc: {}, Ci: {}, Cr: {}, Components: {},
    PrivateBrowsingUtils: { isWindowPrivate: w => w.private }, BesidePages: { controlWatch: watch },
  });
  const parent = Object.create(BesideControl);
  parent.findTab = id => f.alive && id === TAB ? { tab, win } : null;
  parent.windowId = () => WINDOW;
  f.output = join(scratch, `shot ${++counter}.png`);
  f.params = { tab: TAB, output: f.output, deadline: Date.now() + 5000 };
  Object.assign(f, { parent, global, browser, tab, win, saveScreenshot, watch, png });
  f.run = () => parent.answer('control-page-screenshot', f.params);
  return f;
}
test('exact inactive private viewport export completes before bounded metadata; GUI state stays unchanged', async () => {
  const f = fixture(); const result = await f.run();
  assert.deepEqual(result, { output: f.output, bytes: 24, width: 64, height: 32, format: 'png', tab: TAB, window: WINDOW, document: 'd81', private: true });
  assert.deepEqual(readFileSync(f.output), Buffer.from(f.png));
  assert.equal(validate(command('page.screenshot').wireResult, { instanceId: 'a'.repeat(24), ...result }), null);
  assert.equal(f.closed, 1); assert.equal(f.released, 1); assert.equal(f.canvas.width, 0);
  assert.deepEqual([f.selected, f.focus, f.scroll], ['peer', 'peer', 37]);
  assert(!JSON.stringify(result).includes('base64'));
});
test('existing file and final symlink refuse without replacing either original', async () => {
  const f = fixture(); writeFileSync(f.output, 'original');
  assert.deepEqual(await f.run(), { error: 'screenshot_failed', reason: 'exists', fileMayExist: false });
  assert.equal(readFileSync(f.output, 'utf8'), 'original');
  const g = fixture(); symlinkSync(f.output, g.output);
  assert.equal((await g.run()).reason, 'exists'); assert.equal(readFileSync(f.output, 'utf8'), 'original');
});
test('closed, lazy, nonweb and changed document refuse without loading or writing', async () => {
  const closed = fixture(); closed.alive = false; assert.equal((await closed.run()).error, 'tab_not_found');
  const lazy = fixture(); lazy.tab.linkedPanel = ''; Object.defineProperty(lazy.tab, 'linkedBrowser', { get() { throw Error('must not load'); } });
  assert.equal((await lazy.run()).error, 'page_not_loaded');
  const internal = fixture(); internal.browser.currentURI = { spec: 'about:config', scheme: 'about' };
  assert.equal((await internal.run()).error, 'page_unsupported');
  const changed = fixture(); changed.hook = () => { changed.browser.browsingContext.currentWindowGlobal = {}; };
  assert.equal((await changed.run()).reason, 'document_changed'); assert.equal(changed.closed, 1); assert.equal(changed.released, 1);
  const roundtrip = fixture(); roundtrip.encodeHook = () => { roundtrip.watched = false; };
  assert.equal((await roundtrip.run()).reason, 'document_changed');
  for (const f of [closed, lazy, internal, changed, roundtrip]) { assert.equal(f.writes, 0); assert(!existsSync(f.output)); }
});
test('deadline before write, size bound and capture failure clean resources; write failure never succeeds', async () => {
  const expired = fixture(); expired.encodeHook = () => { expired.now = expired.params.deadline; };
  assert.equal((await expired.run()).reason, 'deadline'); assert.equal(expired.writes, 0); assert.equal(expired.closed, 1);
  const large = fixture(); large.browser.getBoundingClientRect = () => ({ width: 8193, height: 32 });
  assert.equal((await large.run()).reason, 'size_limit'); assert.equal(large.captures, 0);
  const failed = fixture(); failed.hook = () => { throw Error('/private/path must not escape'); };
  assert.equal((await failed.run()).reason, 'capture_failed'); assert.equal(failed.released, 1);
  const partial = fixture(); partial.writeHook = async path => { writeFileSync(path, 'partial'); throw Error('disk failure secret'); };
  assert.deepEqual(await partial.run(), { error: 'screenshot_failed', reason: 'write_failed', fileMayExist: true });
  assert.equal(readFileSync(partial.output, 'utf8'), 'partial');
  const adapter = browserControl({ request: () => partial.run() }, () => true);
  await assert.rejects(adapter.screenshotPage({ tab: TAB, output: partial.output }, Date.now() + 1000), e => e.code === 'outcome_unknown' && e.details.fileMayExist === true && !e.message.includes('secret'));
  const moved = fixture(); moved.writeHook = async (path, bytes) => { await writeFile(path, bytes, { flag: 'wx' }); moved.watched = false; return bytes.length; };
  assert.deepEqual(await moved.run(), { error: 'screenshot_failed', reason: 'document_changed', fileMayExist: true });
  assert.equal(readFileSync(moved.output).length, 24);
});
test('adapter rejects wrong target/path, extra image payload and impossible area; no unvalidated success', async () => {
  const f = fixture(), result = await f.run();
  for (const bad of [{ ...result, tab: 't' + '3'.repeat(16) }, { ...result, output: '/another' }, { ...result, base64: 'secret' }, { ...result, width: 8192, height: 8192 }]) {
    const adapter = browserControl({ request: async () => bad }, () => true);
    await assert.rejects(adapter.screenshotPage({ tab: TAB, output: f.output }, Date.now() + 1000), { code: 'outcome_unknown' });
  }
  assert(validate(command('page.screenshot').params, { tab: TAB, output: 'relative' }));
  assert(validate(command('page.screenshot').params, { tab: TAB }));
  assert.equal(command('page.screenshot').effect, 'browser');
});

const cli = (args, directory, cwd = root) => new Promise(resolve => {
  execFile(process.execPath, [join(root, 'cli/beside.mjs'), ...args, '--json'], { cwd, env: { ...process.env, BESIDE_CONTROL_DIR: directory } }, (error, stdout, stderr) => {
    let json; try { json = JSON.parse(stdout); } catch { /* report the raw failure below */ }
    resolve({ code: error?.code || 0, json, stdout, stderr });
  });
});
test('real CLI/broker replay and timeout use one capture/write; cwd output and metadata only', async t => {
    const f = fixture(), directory = join(mkdtempSync(join(realpathSync('/tmp'), 'worker-browser-screenshot-')), 'c'), id = 'screenshot-request-1';
  let release;
  f.hook = () => new Promise(resolve => { release = resolve; });
  const adapter = browserControl({ request: (op, scope, args) => {
    assert.equal(op, 'control-page-screenshot'); assert.equal(scope, 'control');
    f.params = args; return f.run();
  } }, () => true);
  const broker = await startControlBroker({ directory, profile: { id: 'ab'.repeat(16), idSource: 'profile' },
    browser: { ...adapter, identity: async () => ({ version: '157', profileName: null }), windows: async () => [] } });
  t.after(() => broker.close());
  const first = await cli(['page', 'screenshot', TAB, '--output', 'cli shot.png', '--request-id', id, '--timeout', '500'], directory, scratch);
  assert.equal(first.json?.error?.code, 'outcome_unknown', JSON.stringify(first));
  assert.equal(f.captures, 1); assert.equal(f.writes, 0);
  release();
  const replay = await cli(['page', 'screenshot', TAB, '--output', 'cli shot.png', '--request-id', id], directory, scratch);
  assert.equal(replay.code, 0, JSON.stringify(replay));
  assert.equal(replay.json.result.output, resolve(scratch, 'cli shot.png'));
  assert.equal(f.captures, 1); assert.equal(f.writes, 1);
  assert.equal(readFileSync(replay.json.result.output).length, 24);
  const missing = await cli(['page', 'screenshot', TAB], directory);
  assert.equal(missing.json?.error?.code, 'usage_error'); assert.equal(f.captures, 1);
  t.diagnostic(JSON.stringify({ timeout: first.json, replay: replay.json, captures: f.captures, writes: f.writes }));
});
