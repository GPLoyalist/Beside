import test from 'node:test';
import assert from 'node:assert/strict';
import {createPageDialog} from '../browser/BesideDialog.sys.mjs';
function fixture(type='confirm') {
  const listeners=new Set();let effects=0;
  const bc={isContent:true,currentWindowGlobal:{}};
  const args={modalType:3,owningBrowsingContext:bc,promptType:type,promptPrincipal:{isContentPrincipal:true},ok:false};
  const browser={browsingContext:bc,currentURI:{spec:'http://127.0.0.1/'}};
  const tab={linkedBrowser:browser};
  const win={closed:false,addEventListener:(n,f)=>listeners.add(f),removeEventListener:(n,f)=>listeners.delete(f)};
  const root={getButton:()=>({disabled:false,hidden:false}),acceptDialog:()=>close(true),cancelDialog:()=>close(false)};
  const dialog={args,ui:{loginTextbox:{value:''}}};
  const sub={_openedURL:'chrome://global/content/commonDialog.xhtml',promptID:'id{11111111-1111-1111-1111-111111111111}',_frame:{contentWindow:{Dialog:dialog,document:{getElementById:()=>root}}}};
  const manager={dialogs:[sub]};browser.tabDialogBox={_contentDialogManager:manager};win.gBrowser={selectedTab:tab};
  function close(ok){effects++;args.ok=ok;sub._isClosing=true;manager.dialogs=[];for(const f of [...listeners]) f({target:browser,detail:{owningBrowsingContext:bc,promptType:type,areLeaving:type.startsWith('alert')?undefined:ok}});}
  const control={findTab:id=>id==='tab'?{win,tab}:null};
  const run=createPageDialog({contentModal:3,setTimeout,clearTimeout});
  const invoke=p=>run(control,{tab:'tab',deadline:Date.now()+100,...p});
  return {invoke,args,win,tab,sub,manager,root,dialog,listeners,get effects(){return effects;}};
}
test('status current ID then exact confirm native return',async()=>{const f=fixture();const s=await f.invoke({});assert.equal(s.status,'open');assert.equal(f.effects,0);assert.equal((await f.invoke({action:'accept',dialog:s.dialog})).accepted,true);assert.equal(f.listeners.size,0);});
test('prompt uses textbox only and cancel distinct',async()=>{const f=fixture('prompt');await f.invoke({action:'accept',dialog:f.sub.promptID,value:'한글\ntext'});assert.equal(f.dialog.ui.loginTextbox.value,'한글\ntext');const g=fixture();assert.equal((await g.invoke({action:'cancel',dialog:g.sub.promptID})).accepted,false);});
test('stale ID cannot act on current prompt',async()=>{const f=fixture();assert.equal((await f.invoke({action:'accept',dialog:'old'})).reason,'not_found');assert.equal(f.effects,0);});
test('auth/unload/extension prompt are refused',async()=>{for(const change of [{promptType:'promptPassword'},{inPermitUnload:true},{promptPrincipal:{isContentPrincipal:true,addonPolicy:{}}},{modalType:2}]){const f=fixture();Object.assign(f.args,change);assert.equal((await f.invoke({action:'accept',dialog:f.sub.promptID})).reason,'unsupported');assert.equal(f.effects,0);}});
test('inactive exact tab is refused, no fallback',async()=>{const f=fixture();f.win.gBrowser.selectedTab={};assert.equal((await f.invoke({})).reason,'unsupported');assert.equal(f.effects,0);});
test('click request without native close stays unknown and cleans listener',async()=>{const f=fixture();f.root.acceptDialog=()=>{};const r=await f.invoke({action:'accept',dialog:f.sub.promptID,deadline:Date.now()+10});assert.equal(r.reason,'unknown');assert.equal(f.listeners.size,0);});
test('native abort never becomes accepted',async()=>{const f=fixture();f.args.promptAborted=true;assert.equal((await f.invoke({action:'accept',dialog:f.sub.promptID})).reason,'unknown');assert.equal(f.listeners.size,0);});
test('repeat alertCheck and confirmCheck normalize only type and preserve checkbox',async()=>{
  for(const [type,action] of [['alertCheck','accept'],['confirmCheck','cancel']]) {
    for(const checked of [false,true]) {
      const f=fixture(type);f.args.checked=checked;
      Object.defineProperty(f.dialog.ui,'checkbox',{get(){throw Error('helper must not access native checkbox');}});
      const row=await f.invoke({});assert.equal(row.type,type.replace('Check',''));
      const closed=await f.invoke({action,dialog:row.dialog});
      assert.equal(closed.status,'closed');assert.equal(closed.type,row.type);
      assert.equal(closed.accepted,action==='accept');assert.equal(f.args.checked,checked);assert.equal(f.listeners.size,0);
    }
  }
  const excluded=fixture('confirmEx');assert.equal((await excluded.invoke({})).reason,'unsupported');assert.equal(excluded.effects,0);
});
test('alert close uses native void return while confirm requires matching boolean',async()=>{
  for(const type of ['alert','alertCheck']) {
    const f=fixture(type);assert.equal((await f.invoke({action:'accept',dialog:f.sub.promptID})).accepted,true);
    for(const [ok,aborted,areLeaving] of [[false,false,undefined],[true,true,undefined],[true,false,true]]) {
      const g=fixture(type);g.root.acceptDialog=()=>{
        g.args.ok=ok;g.args.promptAborted=aborted;g.sub._isClosing=true;
        for(const listener of [...g.listeners])listener({target:g.tab.linkedBrowser,detail:{owningBrowsingContext:g.args.owningBrowsingContext,promptType:type,areLeaving}});
      };
      assert.equal((await g.invoke({action:'accept',dialog:g.sub.promptID})).reason,'unknown');assert.equal(g.listeners.size,0);
    }
  }
  const f=fixture('confirm');f.root.acceptDialog=()=>{
    f.args.ok=true;f.sub._isClosing=true;
    for(const listener of [...f.listeners])listener({target:f.tab.linkedBrowser,detail:{owningBrowsingContext:f.args.owningBrowsingContext,promptType:'confirm',areLeaving:undefined}});
  };
  assert.equal((await f.invoke({action:'accept',dialog:f.sub.promptID})).reason,'unknown');
});
