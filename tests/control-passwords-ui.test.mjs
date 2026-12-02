
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
globalThis.ChromeUtils = { defineESModuleGetters() {} };
const source = (await readFile(new URL('../browser/BesidePasswords.sys.mjs', import.meta.url), 'utf8'))
  .replace("import { setTimeout, clearTimeout } from 'resource://gre/modules/Timer.sys.mjs';", '');
const { handlePasswordUI, BesidePasswords } = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
globalThis.Services = { prefs: { prefIsLocked: () => false } };
const state = { enabled:true,autofill:true,autoSubmit:true,disableInPrivate:false,insecure:false,
  autoLock:10080,verifyDays:30,agentAccess:'while-unlocked',match:'domain',locked:false,
  password:'SYNTHETIC_SECRET',excluded:[{origin:'https://private.invalid'}] };
test('exact window GUI unlock/settings and bounded secret-free projection', async () => {
  const win = {}; const calls=[];
  const manager = { unlock: async w => { calls.push(['unlock',w]); return true; },
    set: async (w,k,v,{admit}) => { assert.equal(admit(),true); calls.push([k,w]); state[k]=v; return true; },
    state: async () => state };
  const run=(a,p)=>handlePasswordUI(a,{window:'w1',...p},Date.now()+1000,id=>id==='w1'?win:null,manager);
  assert.deepEqual(await run('unlock',{}),{window:'w1',unlocked:true});
  const result=await run('settings',{key:'autofill',value:false});
  assert.equal(result.settings.autofill,false);
  assert.equal(calls.every(c=>c[1]===win),true);
  assert.equal(JSON.stringify(result).includes('SYNTHETIC_SECRET'),false);
  assert.equal('excluded' in result.settings,false);
  assert.equal((await run('settings',{})).settings.match,'domain');
});
test('cancel/locked/closed/invalid/deadline reject without another effect', async () => {
  let writes=0;const win={};const manager={unlock:async()=>false,set:async()=>{writes++;return true;},state:async()=>({...state,locked:true})};
  const run=(a,p,d=Date.now()+1000,r=()=>win)=>handlePasswordUI(a,{window:'w1',...p},d,r,manager);
  assert.equal((await run('unlock',{})).reason,'auth_cancelled');
  manager.unlock=async()=>true;
  assert.equal((await run('unlock',{})).reason,'native_failed');
  assert.equal((await run('settings',{key:'verifyDays',value:999})).reason,'invalid');
  assert.equal((await run('settings',{key:'autofill',value:true},Date.now()-1)).reason,'deadline');
  assert.equal((await run('settings',{},Date.now()+1000,()=>null)).reason,'window_not_found');
  assert.equal(writes,0);
});
test('real GUI set retains authentication and blocks a late authorized write', async () => {
  const prefs=new Map([['beside.passwords.agentAccess','while-unlocked']]);let writes=0,auth=0,admitted=true;
  globalThis.Services={prefs:{getStringPref:(k,f)=>prefs.get(k)??f,setStringPref:(k,v)=>{writes++;prefs.set(k,v);}}};
  const original=BesidePasswords.reauth;
  try {
    BesidePasswords.reauth=async()=>{auth++;return false;};
    assert.equal(await BesidePasswords.set({},'agentAccess','always'),false);
    BesidePasswords.reauth=async()=>{auth++;admitted=false;return true;};
    assert.equal(await BesidePasswords.set({},'agentAccess','always',{admit:()=>admitted}),false);
    assert.equal(writes,0);assert.equal(auth,2);
    admitted=true;BesidePasswords.reauth=async()=>true;
    assert.equal(await BesidePasswords.set({},'agentAccess','always',{admit:()=>admitted}),true);
    assert.equal(writes,1);
  } finally { BesidePasswords.reauth=original; }
});

test('review: pref lock and expired post-auth admission have no write', async () => {
  const win={}; let locked=true, writes=0;
  globalThis.Services={prefs:{prefIsLocked:()=>locked}};
  const manager={set:async(w,k,v,{admit})=>{await new Promise(r=>setTimeout(r,15)); if(!admit()) return false; writes++;return true;},state:async()=>state};
  const run=d=>handlePasswordUI('settings',{window:'w1',key:'agentAccess',value:'always'},d,()=>win,manager);
  assert.equal((await run(Date.now()+1000)).reason,'locked');
  locked=false; assert.equal((await run(Date.now()+5)).reason,'deadline');
  assert.equal(writes,0);
});
test('review: out-of-menu settings preserve numeric values without normalization',async()=>{
  const stableWindow={}; const result=await handlePasswordUI('settings',{window:'w1'},Date.now()+1000,()=>stableWindow,{state:async()=>({...state,autoLock:37,verifyDays:-3,agentAccess:'future'})});
  assert.equal(result.settings.autoLock,37);assert.equal(result.settings.verifyDays,-3);assert.equal(result.settings.agentAccess,null);
});
