import test from 'node:test';
import assert from 'node:assert/strict';
import { requestPagePrint, savePageText } from '../browser/BesidePageFiles.sys.mjs';
import { command as findByName, validate } from '../src/control/registry.mjs';

function fixture(t, options = {}) {
  const keys = ['Services','IOUtils','PathUtils','Cc','Ci','ChromeUtils','Components'];
  const old = Object.fromEntries(keys.map(k => [k, globalThis[k]]));
  t.after(() => { for (const k of keys) old[k] === undefined ? delete globalThis[k] : globalThis[k] = old[k]; });
  const files = new Map(options.exists ? [['/out.txt', { type:'regular', size:99 }]] : []), calls = [];
  let valid = true, released = 0, closed = 0, preparations = 0;
  const doc = { contentType:'text/html', close() { closed++; } };
  const persist = { saveDocument(d, uri, folder, type, flags, wrap) {
    calls.push(['save', d, uri, folder, type, flags, wrap]);
    if (options.hold) return;
    files.set(uri, { type:'regular', size:17 });
    queueMicrotask(() => this.progressListener.onStateChange(null,null,3, options.fail ? 1 : 0));
  }, cancelSave() { calls.push(['cancel']); this.progressListener.onStateChange(null,null,3,1); } };
  globalThis.Services = { prefs:{ getBoolPref:() => options.silent || false }, io:{ newFileURI:f => f.path } };
  globalThis.PathUtils = { tempDir:'/tmp', join:(a,b) => a+'/'+b, parent:() => '/' };
  globalThis.IOUtils = {
    exists:async p => files.has(p), createUniqueDirectory:async () => '/tmp/owned',
    stat:async p => { if(p==='/'){if(options.parentMissing)throw Error('secret');return {type:options.parentType||'directory'};} calls.push(['stat',p]); if (!files.has(p)) throw Error('secret'); return files.get(p); },
    move:async (a,b,o) => { calls.push(['move',a,b,o]); assert.equal(o.noOverwrite,true); if (options.race) files.set(b,{type:'regular',size:99}); if(files.has(b)) throw Error('secret'); files.set(b,files.get(a)); files.delete(a); },
    remove:async (p,o) => calls.push(['cleanup',p,o]),
  };
  globalThis.Ci = { nsIWebBrowserPersist:{ PERSIST_FLAGS_FROM_CACHE:4,PERSIST_FLAGS_AUTODETECT_APPLY_CONVERSION:8,ENCODE_FLAGS_FORMATTED:16,ENCODE_FLAGS_ABSOLUTE_LINKS:32,ENCODE_FLAGS_NOFRAMES_CONTENT:64 },nsIWebProgressListener:{STATE_STOP:1,STATE_IS_NETWORK:2},nsIFile:{} };
  globalThis.Cc = { '@mozilla.org/embedding/browser/nsWebBrowserPersist;1':{createInstance:() => persist}, '@mozilla.org/file/local;1':{createInstance:() => ({initWithPath(p){this.path=p;}})} };
  globalThis.ChromeUtils = { generateQI:() => function() { return this; } };
  globalThis.Components = { isSuccessCode:n => n===0 };
  const browser={browsingContext:{id:1}, frameLoader:{startPersistence(bc,cb) { preparations++; assert.equal(bc,browser.browsingContext); if(options.stale)valid=false; cb.onDocumentReady(doc); }}};
  const env={browser,alive:()=>valid,watch:{alive:()=>valid,release(){released++;}},win:{setTimeout,clearTimeout,PrintUtils:{getPreviewBrowser:()=>options.preview,startPrintWindow:bc=>{calls.push(['print',bc]);if(options.printThrow)throw Error('secret');}}}};
  return {env,files,calls,persist,get released(){return released;},get closed(){return closed;},get preparations(){return preparations;}};
}
const args=()=>({output:'/out.txt',deadline:Date.now()+10000});

test('print exact browsing context is a request, never print completion; guards preserve native policy',t=>{
  const f=fixture(t);assert.deepEqual(requestPagePrint(args(),f.env),{status:'requested',completed:false});
  assert.deepEqual(f.calls,[['print',f.env.browser.browsingContext]]);
  const result={instanceId:'a'.repeat(24),tab:'t'+'b'.repeat(16),window:'w'+'c'.repeat(16),document:'d1',private:false,status:'requested',completed:false};
  assert.equal(validate(findByName('page.print').wireResult,result),null);
  f.env.win.PrintUtils.getPreviewBrowser=()=>({});assert.equal(requestPagePrint(args(),f.env).error,'refused');
  assert.equal(requestPagePrint({...args(),deadline:0},f.env).error,'deadline');
  assert.equal(f.calls.length,1);
});
test('native formatted text terminal state and no-overwrite commit precede success; close/release and peers preserved',async t=>{
  const f=fixture(t);f.files.set('/peer',{type:'regular',size:3});
  assert.deepEqual(await savePageText(args(),f.env),{output:'/out.txt',bytes:17,format:'text',completed:true});
  assert.equal(f.calls[0][0],'save');assert.deepEqual(f.calls[0].slice(3),[null,'text/plain',112,80]);
  assert.equal(f.files.get('/peer').size,3);assert.equal(f.closed,1);assert.equal(f.released,1);assert.equal(f.persist.progressListener,null);
  assert.equal(f.preparations,1);
  for (const options of [{parentMissing:true},{parentType:'regular'}]) {
    const g=fixture(t,options);
    assert.deepEqual(await savePageText(args(),g.env),{error:'refused'});
    assert.equal(g.preparations,0);assert.equal(g.calls.length,0);assert.equal(g.released,1);
    assert.equal(g.files.has('/out.txt'),false);
  }
});
test('existing target, commit collision and changed document never overwrite or claim completion',async t=>{
  const f=fixture(t,{exists:true});assert.equal((await savePageText(args(),f.env)).error,'refused');assert.equal(f.files.get('/out.txt').size,99);assert.equal(f.calls.length,0);assert.equal(f.released,1);
  const g=fixture(t,{race:true});assert.equal((await savePageText(args(),g.env)).error,'outcome_unknown');assert.equal(g.files.get('/out.txt').size,99);assert.equal(g.closed,1);
  const loading=fixture(t);loading.env.browser.webProgress={isLoadingDocument:true};assert.equal((await savePageText(args(),loading.env)).error,'document_changed');assert.equal(loading.calls.length,0);
  const h=fixture(t,{stale:true});assert.equal((await savePageText(args(),h.env)).error,'document_changed');assert.equal(h.calls.some(c=>c[0]==='save'),false);assert.equal(h.closed,1);
});
test('native failure and deadline cancellation return unknown, hide raw errors and clean terminal native work',async t=>{
  const f=fixture(t,{fail:true});assert.deepEqual(await savePageText(args(),f.env),{error:'outcome_unknown'});assert.equal(f.closed,1);
  const g=fixture(t,{hold:true});assert.deepEqual(await savePageText({...args(),deadline:Date.now()+20},g.env),{error:'outcome_unknown'});
  assert.equal(g.calls.filter(c=>c[0]==='cancel').length,1);assert.equal(g.closed,1);assert.equal(g.released,1);assert.equal(g.persist.progressListener,null);assert.equal(g.files.has('/out.txt'),false);
});
