import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
const source=fs.readFileSync(new URL('../browser/BesideUI.sys.mjs',import.meta.url),'utf8').replace('export async function','async function');
function fixture(){
 const calls=[],win={closed:false,document:{getElementById:()=>({getAttribute:()=> '420'})}};
 const panel={open:false,mode:'side',setOpen(v){calls.push(['open',v]);this.open=v;},setMode(v){calls.push(['mode',v]);this.mode=v;},resize(v,p){calls.push(['width',v,p]);},command(...v){calls.push(v);this.open=true;this.mode='full';}};
 const Services={startup:{shuttingDown:false}};
 const context=vm.createContext({Services,ChromeUtils:{importESModule:()=>({Beside:{panels:new Map([[win,panel]])}})}});
 vm.runInContext(source+';globalThis.invoke=handleUI;',context);
 const control={findWindow:id=>id==='w1'?win:null};
 return {calls,win,panel,Services,invoke:(action,params={})=>context.invoke(control,action,{window:'w1',deadline:Date.now()+5000,...params})};
}
test('panel invokes existing mode/open/resize; read has no effects',async()=>{
 const f=fixture(); assert.equal((await f.invoke('panel')).delivery,'observed');assert.equal(f.calls.length,0);
 const result=await f.invoke('panel',{mode:'full',open:true,width:500});assert.equal(result.open,true);
 assert.deepEqual(f.calls,[['mode','full'],['open',true],['width',500,true]]);
});
test('conversation uses exact existing command and reports request, never loaded session',async()=>{
 const f=fixture();for(const view of ['session','history','new','settings']){
 const id='12345678-1234-1234-1234-123456789abc'; const r=await f.invoke('conversation',{view,...(view==='session'?{id}:{})});assert.equal(r.delivery,'requested');assert.equal(f.calls.at(-1)[0],view);if(view==='session')assert.equal(f.calls.at(-1)[1],id);
 }
});
test('UI malformed params, missing window and shutdown refuse before effects; thrown effect unknown',async()=>{
 const f=fixture();for(const args of [{width:900},{open:'yes'},{mode:'bad'},{extra:true}])assert.equal((await f.invoke('panel',args)).error,'invalid_params');
 assert.equal((await f.invoke('conversation',{view:'session',id:'missing'})).error,'invalid_params');
 assert.equal((await f.invoke('panel',{window:'w2'})).error,'window_not_found');f.Services.startup.shuttingDown=true;assert.equal((await f.invoke('panel',{open:true})).error,'batch_refused');assert.equal(f.calls.length,0);
 f.Services.startup.shuttingDown=false;f.panel.setOpen=()=>{throw Error('SECRET')};assert.equal((await f.invoke('panel',{open:true})).error,'outcome_unknown');
});
