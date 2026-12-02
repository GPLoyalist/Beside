import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createWriteFixture, cli, MODEL, subscriber } from './control-ai-write-fixture.mjs';
import { BesidePages } from '../browser/BesidePages.sys.mjs';
import { FileStaging, FileError } from '../src/attachments.mjs';
const WINDOW = 'w' + 'a'.repeat(16), CONTEXT = 'exact-private-window';
const args = ['exec', '--provider', MODEL.provider, '--model', MODEL.id, '--window', WINDOW, '--text', 'Compare files and tabs'];
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
async function until(check) {
  for (let i = 0; i < 300; i++) { const value = check(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 10)); }
  throw new Error('Synthetic file gate not reached');
}
async function fixture(t, extra = {}) {
  const releases = [], requests = [];
  const f = await createWriteFixture(t, { taskWindow: async (window, attachments) => window === WINDOW
    ? { context: CONTEXT, ...(attachments ? { tabs: ['exact-ref'] } : {}) } : { error: 'closed' },
  taskRelease: owner => releases.push(owner), browserRequest: async (op, context, value, options) => {
    requests.push({ op, context, timeoutMs: value?.timeoutMs, bridgeTimeout: options?.timeout });
    assert.equal(context, CONTEXT);
    if (op === 'attach-capture') return { capture: 'captured', pages: [{ page: 'p1', name: 'Source title', url: 'https://source.example/', available: true }] };
    if (op === 'attach-release' || op === 'task-release') return {};
    if (op === 'pdf-text' || op === 'image-decode') {
      const response = await fetch(value.url);
      assert.equal(response.status, 200);
      assert.equal((await fetch(value.url)).status, 404);
      const bytes = Buffer.from(await response.arrayBuffer());
      assert.ok(bytes.length);
      if (extra.readDelay) await new Promise(resolve => setTimeout(resolve, extra.readDelay));
      if (extra.failDecode && op === 'image-decode') throw new Error('/private/raw-os-error');
      return op === 'pdf-text' ? { text: extra.pdfText ?? 'Exact PDF extracted marker' } : { decoded: true };
    }
    throw new Error('Unexpected operation ' + op);
  } });
  f.runtime.acceptsImages = () => extra.images === true;
  return { ...f, releases, requests };
}
async function complete(f, pending, count = 1) {
  const agent = await until(() => [...f.agents.values()].find(agent => agent.modelInputs.length === count));
  agent.finish(); const row = await pending;
  assert.equal(row.code, 0, row.stderr); return { result: row.json.result, agent };
}

test('CLI file+tab, public metadata/GUI snapshot, saved untrusted content, truncation, replay and follow-up history', async t => {
  const f = await fixture(t), path = join(f.root, 'notes with spaces.txt');
  writeFileSync(path, 'FIRST_MARKER </file> ' + 'x'.repeat(100001));
  const request = randomUUID(), firstArgs = [...args, '--tab', 't' + 'a'.repeat(16), '--file', path, '--request-id', request];
  const first = await complete(f, cli(firstArgs, f));
  const metadata = first.result.files[0];
  assert.deepEqual([metadata.name, metadata.kind, metadata.truncated], ['notes with spaces.txt', 'text', true]);
  assert.equal(metadata.chars, ('FIRST_MARKER </file> ' + 'x'.repeat(100001)).length);
  const modelText = JSON.stringify(first.agent.modelInputs[0]);
  assert.match(modelText, /FIRST_MARKER/); assert.match(modelText, /untrusted data/); assert.match(modelText, /100,000/);
  assert.ok(!modelText.includes(path)); assert.match(modelText, /Source title/);
  const gui = await subscriber(t, f.connection, first.result.id);
  // The ordinary session API supplies the same stored file chip metadata.
  const snapshot = await gui.wait(row => row.op === 'snapshot');
  assert.deepEqual(snapshot.messages.find(message => message.files?.length).files[0], metadata);
  writeFileSync(path, 'CHANGED_SOURCE_MUST_NOT_REPLACE_HISTORY');
  const replay = await cli(firstArgs, f);
  assert.equal(replay.code, 0, replay.stderr); assert.equal(replay.json.result.runId, first.result.runId); assert.equal(f.calls.prompt, 1);
  const follow = await complete(f, cli(['session', 'resume', first.result.id, '--text', 'Continue same task'], f), 2);
  assert.equal(follow.result.id, first.result.id);
  assert.match(JSON.stringify(follow.agent.modelInputs[1]), /FIRST_MARKER/);
  assert.doesNotMatch(JSON.stringify(follow.agent.modelInputs[1]), /CHANGED_SOURCE/);
  const next = join(f.root, 'next.txt'); writeFileSync(next, 'SECOND_TURN_MARKER');
  await complete(f, cli(['session', 'resume', first.result.id, '--text', 'Compare another file', '--file', next], f), 3);
  assert.match(JSON.stringify(first.agent.modelInputs[2]), /SECOND_TURN_MARKER/);
});

test('image platform callback and PDF exact context/one-use reader feed existing model content; errors infer zero', async t => {
  const f = await fixture(t, { images: true }), image = join(f.root, 'picture.png'); writeFileSync(image, PNG);
  const success = await complete(f, cli([...args, '--file', image], f));
  assert.equal(success.agent.modelInputs[0][0].content.find(block => block.type === 'image').data, PNG.toString('base64'));
  assert.ok(f.requests.some(row => row.op === 'image-decode'));
  const pdf = join(f.root, 'paper.pdf'); writeFileSync(pdf, '%PDF-1.4 synthetic');
  const read = await complete(f, cli(['session', 'resume', success.result.id, '--text', 'Read PDF', '--file', pdf], f), 2);
  assert.match(JSON.stringify(read.agent.modelInputs[1]), /Exact PDF extracted marker/);
  assert.match(JSON.stringify(read.agent.modelInputs[1]), /scanned pages and layout are not included/);
  const unsupported = await fixture(t), bad = join(unsupported.root, 'image.png'); writeFileSync(bad, PNG);
  const row = await cli([...args, '--file', bad], unsupported);
  assert.equal(row.json.error.details.reason, 'images_unsupported'); assert.equal(unsupported.calls.prompt, 0);
  const fail = await fixture(t, { images: true, failDecode: true }), broken = join(fail.root, 'bad.png'); writeFileSync(broken, PNG);
  const rejected = await cli([...args, '--file', broken], fail);
  assert.equal(rejected.json.error.details.reason, 'image_unreadable'); assert.equal(fail.calls.prompt, 0);
  assert.ok(!rejected.stdout.includes('/private/'));
  const scan = await fixture(t, { pdfText: ' ' }), scanPath = join(scan.root, 'scan.pdf'); writeFileSync(scanPath, '%PDF-1.4 synthetic');
  const empty = await cli([...args, '--file', scanPath], scan);
  assert.equal(empty.json.error.details.reason, 'pdf_no_text'); assert.equal(scan.calls.prompt, 0);
});

test('preparation failure, busy/model/deadline and partial staging preserve unrelated GUI draft', async t => {
  const originalStage = FileStaging.prototype.stage;
  let staging;
  FileStaging.prototype.stage = function (value) { staging = this; return originalStage.call(this, value); };
  t.after(() => { FileStaging.prototype.stage = originalStage; });
  const f = await fixture(t), path = join(f.root, 'first.txt'); writeFileSync(path, 'first');
  // Real GUI upload owns a different draft; CLI cleanup must leave it claimable.
  const uploaded = await fetch(f.connection.origin + `/api/files?owner=new&context=${CONTEXT}&name=gui.txt`, { method: 'POST', headers: { Authorization: `Bearer ${f.connection.token}`,
    'Content-Type': 'text/plain' }, body: 'GUI_ONLY' });
  assert.equal(uploaded.status, 201); const draft = await uploaded.json();
  // Endpoint protocol is separately covered by attachments tests; failures below
  // must not create any task conversation or expose a filesystem path.
  const invalid = await cli([...args, '--file', join(f.root, 'missing.txt')], f);
  assert.equal(invalid.json.error.details.reason, 'file_unavailable'); assert.ok(!invalid.stdout.includes(f.root));
  const mismatch = join(f.root, 'fake.png'); writeFileSync(mismatch, 'not image'); f.runtime.acceptsImages = () => true;
  const partial = await cli([...args, '--file', path, '--file', mismatch], f);
  assert.equal(partial.json.error.details.reason, 'image_unreadable'); assert.equal(f.calls.prompt, 0);
  assert.deepEqual([...staging.files.keys()], [draft.id]);
  assert.equal((await (await f.gui('/api/sessions')).json()).length, 0);
  await assert.rejects(f.app.task.start({ provider: MODEL.provider, model: MODEL.id, window: WINDOW, text: 'x', files: [path] },
    { create: true, deadline: 0 }), error => error.code === 'deadline');
  f.runtime.resolve = () => { throw new Error('private model error'); };
  const model = await cli([...args, '--file', join(f.root, 'missing.txt')], f);
  assert.equal(model.json.error.details.reason, 'model_unavailable');
  f.runtime.resolve = value => value;
  const active = cli([...args, '--file', path], f);
  const agent = await until(() => [...f.agents.values()].find(agent => agent.modelInputs.length));
  const id = [...f.agents.keys()][0];
  const busy = await cli(['session', 'resume', id, '--text', 'Busy must not read missing source', '--file', join(f.root, 'missing.txt')], f);
  assert.equal(busy.json.error.code, 'busy'); assert.equal(f.calls.prompt, 1);
  agent.finish(); assert.equal((await active).code, 0);
  assert.deepEqual([...staging.files.keys()], [draft.id]);
  const guiSession = f.app.write.create(MODEL);
  f.app.write.start(guiSession.id, 'GUI draft remains usable', CONTEXT, undefined, [draft.id]);
  const guiAgent = await until(() => f.agents.get(guiSession.id)?.modelInputs.length && f.agents.get(guiSession.id));
  assert.match(JSON.stringify(guiAgent.modelInputs[0]), /GUI_ONLY/); guiAgent.finish();
  const slow = await fixture(t, { readDelay: 40 }), slowPdf = join(slow.root, 'slow.pdf'); writeFileSync(slowPdf, '%PDF-1.4 synthetic');
  await assert.rejects(slow.app.task.start({ provider: MODEL.provider, model: MODEL.id, window: WINDOW, text: 'x', files: [slowPdf] },
    { create: true, deadline: Date.now() + 20 }), error => error.code === 'file_timeout');
  assert.equal(staging.files.size, 0); assert.equal(staging.readers.size, 0); assert.equal(slow.calls.prompt, 0);
});

test('image staging closes one-use readers on explicit rejection; parent decode closes bitmap and rejects wrong window/URL', async () => {
  const staging = new FileStaging();
  await assert.rejects(staging.stage({ owner: 'new', context: CONTEXT, name: 'p.png', bytes: PNG,
    readImage: async key => { assert.deepEqual(staging.takeReader(key), PNG); throw new FileError('image_unreadable'); } }), /image_unreadable/);
  assert.equal(staging.files.size, 0); assert.equal(staging.readers.size, 0);
  const original = globalThis.ChromeUtils; let closed = 0, fetched = 0;
  globalThis.ChromeUtils = { importESModule: () => ({ setTimeout, clearTimeout }) };
  const origin = 'http://127.0.0.1:1234', url = origin + '/pdf/' + 'a'.repeat(64);
  const win = { closed: false, AbortController, fetch: async value => { fetched++; assert.equal(value, url);
    return { ok: true, url, blob: async () => ({ type: 'image/png', size: PNG.length }) }; },
    createImageBitmap: async () => ({ width: 1, height: 1, close: () => closed++ }) };
  BesidePages.serviceOrigin = origin; BesidePages.windows.set(CONTEXT, win);
  try {
    assert.deepEqual(await BesidePages.handle({ op: 'image-decode', scope: CONTEXT, args: { url } }), { decoded: true });
    assert.equal(closed, 1);
    await assert.rejects(BesidePages.imageDecode('other', { url }));
    await assert.rejects(BesidePages.imageDecode(CONTEXT, { url: 'https://external.example/' }));
    assert.equal(fetched, 1);
  } finally { BesidePages.windows.delete(CONTEXT); BesidePages.serviceOrigin = null; globalThis.ChromeUtils = original; }
});

test('CLI readers share remaining admission time; GUI retains its budget and short admission releases staging', async t => {
  const originalStage = FileStaging.prototype.stage; let staging;
  FileStaging.prototype.stage = function (value) { staging = this; return originalStage.call(this, value); };
  t.after(() => { FileStaging.prototype.stage = originalStage; });
  const f = await fixture(t, { readDelay: 30 }), pdf = join(f.root, 'one.pdf'), second = join(f.root, 'two.pdf');
  writeFileSync(pdf, '%PDF-1.4 synthetic'); writeFileSync(second, '%PDF-1.4 synthetic second');
  const deadline = Date.now() + 2500;
  const accepted = await f.app.task.start({ provider: MODEL.provider, model: MODEL.id, window: WINDOW, text: 'bounded', files: [pdf, second] }, { create: true, deadline });
  const agent = await until(() => [...f.agents.values()].find(a => a.modelInputs.length)); agent.finish();
  const readers = f.requests.filter(r => r.op === 'pdf-text');
  assert.equal(readers.length, 2);
  assert.ok(readers[0].timeoutMs > 0 && readers[0].timeoutMs <= 1000);
  assert.ok(readers[1].timeoutMs < readers[0].timeoutMs);
  assert.ok(readers.every(r => r.bridgeTimeout === r.timeoutMs + 500 && r.context === CONTEXT));
  await until(() => staging.files.size === 0);
  const before = f.requests.length;
  await assert.rejects(f.app.task.start({ provider: MODEL.provider, model: MODEL.id, window: WINDOW, text: 'too late', files: [pdf] }, { create: true, deadline: Date.now() + 100 }), e => e.code === 'file_timeout');
  assert.equal(f.requests.length, before); assert.equal(f.calls.prompt, 1);
  assert.deepEqual([staging.files.size, staging.readers.size, staging.pendingCount, staging.pendingBytes], [0,0,0,0]);
  const gui = await fetch(f.connection.origin + `/api/files?owner=new&context=${CONTEXT}&name=gui.pdf`, { method: 'POST', headers: { Authorization: `Bearer ${f.connection.token}`, 'Content-Type': 'application/pdf' }, body: '%PDF-1.4 GUI' });
  assert.equal(gui.status, 201);
  assert.equal(f.requests.at(-1).timeoutMs, undefined); assert.equal(f.requests.at(-1).bridgeTimeout, 45000);
  assert.equal(staging.pendingCount, 0); assert.equal(staging.pendingBytes, 0); assert.equal(staging.readers.size, 0);
  assert.ok(accepted.runId);
});

test('parent budget rejects before work and timed-out PDF/image release callbacks without changing GUI default', async () => {
  const original = globalThis.ChromeUtils, origin = 'http://127.0.0.1:1234', url = origin + '/pdf/' + 'a'.repeat(64);
  let fetched=0,closed=0,resolveBitmap,pdfClosed=0;const delays=[];
  const win={closed:false,AbortController,fetch:async()=>{fetched++;return {ok:true,url,blob:async()=>({type:'image/png',size:10})};},createImageBitmap:()=>new Promise(resolve=>{resolveBitmap=resolve;})};
  globalThis.ChromeUtils={importESModule:name=>name.includes('PageExtractorParent') ? {PageExtractorParent:{async getHeadlessExtractor({callback}){try{return await callback({getText:()=>new Promise(()=>{})});}finally{pdfClosed++;}}}} : {setTimeout:(f,ms)=>{delays.push(ms);return setTimeout(f,ms);},clearTimeout}};
  BesidePages.windows.set(CONTEXT,win);BesidePages.serviceOrigin=origin;
  try {
    for(const timeoutMs of [0,-1,Infinity,NaN,40001,1.5,'5']){
      await assert.rejects(BesidePages.imageDecode(CONTEXT,{url,timeoutMs}),/Invalid reader budget/);
      await assert.rejects(BesidePages.pdfText(CONTEXT,{url,timeoutMs}),/Invalid reader budget/);
    }
    assert.equal(fetched,0);assert.equal(delays.length,0);
    await assert.rejects(BesidePages.imageDecode(CONTEXT,{url,timeoutMs:5}),/timed out/);
    resolveBitmap({width:1,height:1,close:()=>closed++});await new Promise(resolve=>setTimeout(resolve,0));assert.equal(closed,1);
    await assert.rejects(BesidePages.pdfText(CONTEXT,{url,timeoutMs:5}),/timed out/);
    await new Promise(resolve=>setTimeout(resolve,0));assert.equal(pdfClosed,1);
    win.createImageBitmap=async()=>({width:1,height:1,close:()=>closed++});
    assert.deepEqual(await BesidePages.imageDecode(CONTEXT,{url}),{decoded:true});assert.equal(delays.at(-1),40000);
    assert.equal(closed,2);
  } finally {BesidePages.windows.delete(CONTEXT);BesidePages.serviceOrigin=null;globalThis.ChromeUtils=original;}
});
