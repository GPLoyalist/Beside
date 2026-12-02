import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
const source = await readFile(new URL('../browser/BesideTranslate.sys.mjs',import.meta.url),'utf8');
function fixture() {
  const calls=[];
  const actor={languageState:{requestedLanguagePair:null,detectedLanguages:{docLangTag:'es'},isEngineReady:false,hasVisibleChange:false,error:null},
    translate(pair,auto){calls.push(['translate',pair,auto]);this.languageState.requestedLanguagePair=pair;return Promise.resolve();},restorePage(){calls.push(['restore']);}};
  const global={}, browser={browsingContext:{currentWindowGlobal:global},currentURI:{spec:'https://fixture.invalid/'},documentContentType:'text/html',webProgress:{isLoadingDocument:false}};
  const tab={linkedBrowser:browser,linkedPanel:'owned',hasAttribute:()=>false},win={closed:false};
  const control={findTab:()=>({tab,win}),aiTabs:()=>new Set(),busyClosing:()=>false};
  const native={AIFeature:{isEnabled:true},getIsTranslationsEngineSupported:()=>true,getTranslationsActor:b=>{assert.equal(b,browser);return actor;},getSupportedLanguages:async()=>({sourceLanguages:[{langTagKey:'es'}],targetLanguages:[{langTagKey:'en'}]})};
  const context=vm.createContext({Services:{startup:{}},ChromeUtils:{importESModule:uri=>{assert.equal(uri,'resource://gre/actors/TranslationsParent.sys.mjs');return {TranslationsParent:native};}},Date,Promise});
  vm.runInContext(source.replace('export async function handleTranslate','async function handleTranslate')+'\nthis.handle=handleTranslate;',context);
  const run=(args={})=>context.handle(control,{tab:'tab:owned',deadline:Date.now()+2000,...args});
  return {run,calls,actor,native,browser,tab,control,win};
}
test('exact actor request, original/status, ready and failed observations never claim whole-page completion',async()=>{
  const f=fixture();const before=await f.run();assert.equal(before.state,'original');assert.equal(before.from,'es');assert.equal(f.calls.length,0);
  const result=await f.run({action:'translate',from:'es',to:'en'});assert.equal(result.delivery,'requested');assert.equal(result.state,'translating');assert.equal(result.completed,false);
  assert.equal(f.calls.length,1);assert.equal(f.calls[0][0],'translate');assert.equal(f.calls[0][2],false);assert.equal(f.calls[0][1].targetLanguage,'en');
  f.actor.languageState.isEngineReady=true;f.actor.languageState.hasVisibleChange=true;assert.equal((await f.run()).state,'engine-ready');assert.equal((await f.run()).completed,false);
  f.actor.languageState.error=new Error('SECRET payload');const failed=await f.run();assert.equal(failed.state,'failed');assert.ok(!JSON.stringify(failed).includes('SECRET'));
  assert.equal((await f.run({action:'translate',from:'es',to:'en'})).error,'batch_refused');assert.equal(f.calls.length,1);
});
test('admission and asynchronous catalog boundary preserve unrelated tab/document and refuse unsupported language',async()=>{
  const f=fixture();assert.equal((await f.run({action:'translate',from:'es',to:'xx'})).error,'invalid_params');assert.equal(f.calls.length,0);
  assert.equal((await f.run({action:'translate',from:'es',to:'es'})).error,'invalid_params');
  assert.equal((await f.run({action:'restore',from:'es'})).error,'invalid_params');
  f.native.AIFeature.isEnabled=false;assert.equal((await f.run()).error,'translate_unsupported');f.native.AIFeature.isEnabled=true;
  f.tab.hasAttribute=()=>true;assert.equal((await f.run()).error,'page_not_loaded');f.tab.hasAttribute=()=>false;
  assert.equal((await f.run({deadline:Date.now()-1})).error,'batch_refused');
  let release;f.native.getSupportedLanguages=()=>new Promise(resolve=>{release=resolve;});
  const pending=f.run({action:'translate',from:'es',to:'en'});f.browser.browsingContext.currentWindowGlobal={};release({sourceLanguages:[{langTagKey:'es'}],targetLanguages:[{langTagKey:'en'}]});
  assert.equal((await pending).error,'batch_refused');assert.equal(f.calls.length,0);
});
test('restore uses native reload request; protected tab and thrown effects do not claim completion',async()=>{
  const f=fixture();f.control.aiTabs=()=>new Set([f.tab]);assert.equal((await f.run({action:'restore'})).error,'batch_refused');assert.equal(f.calls.length,0);
  f.control.aiTabs=()=>new Set();assert.equal((await f.run({action:'restore'})).error,'batch_refused');assert.equal(f.calls.length,0);f.actor.languageState.hasVisibleChange=true;f.actor.languageState.error=new Error('partial');const r=await f.run({action:'restore'});assert.equal(r.delivery,'requested');assert.equal(r.completed,false);assert.equal(f.calls[0][0],'restore');
  f.actor.restorePage=()=>{throw new Error('SECRET raw');};const unknown=await f.run({action:'restore'});assert.equal(unknown.error,'outcome_unknown');assert.ok(!JSON.stringify(unknown).includes('SECRET'));
});
