import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
function fixture() {
 const values = new Map(Object.entries({ type: 0, http: '', http_port: 0, ssl: '', ssl_port: 0, socks: '', socks_port: 0, socks_version: 5, no_proxies_on: 'localhost', autoconfig_url: '', share_proxy_settings: false }).map(([k,v]) => ['network.proxy.'+k,v]));
 const f = { values, writes: [], locked: new Set(), permitted: true, engines: [{ id:'default', name:'Default' }, { id:'other',name:'Other' }], calls:[], hidden:[], extension:false };
 const prefs = { getIntPref:k=>values.get(k), getStringPref:k=>values.get(k), getBoolPref:k=>values.get(k), prefIsLocked:k=>f.locked.has(k), setIntPref(k,v){ f.writes.push([k,v]); values.set(k,v); }, setStringPref(k,v){ f.writes.push([k,v]); values.set(k,v); }, savePrefFile(){ if(f.failSave) throw Error('/private/secret'); } };
 const search = { init:async()=>{}, getEngineByName:name=>[...f.engines,...f.hidden].find(e=>e.name===name)||null, getVisibleEngines:async()=>[...f.engines], get visibleEngines(){return f.engines;}, get defaultEngine(){return f.engines[0];}, get defaultPrivateEngine(){return f.engines[0];}, CHANGE_REASON:{USER:1},
 async addUserEngine(info){ f.calls.push(info); if(f.noAdd)return; f.engines.push({id:'new',name:info.name}); }, async removeEngine(e){ f.calls.push(e.id); if(f.noRemove)return; f.engines=f.engines.filter(x=>x!==e); } };
 const Services={ prefs, startup:{shuttingDown:false}, io:{isValidHostname:s=>/^[a-z0-9.-]+$/i.test(s)}, policies:{isAllowed:()=>f.permitted} };
 const ChromeUtils={importESModule:path=>path.includes('SearchService')?{SearchService:search}:{ExtensionSettingsStore:{initialize:async()=>{},getSetting:()=>f.extension?{id:'extension'}:null}}};
 const body=readFileSync(new URL('../browser/BesideSettings.sys.mjs',import.meta.url),'utf8').replace(/^export /gm,'');
 const api=new Function('Services','ChromeUtils',body+'\nreturn {handleNetwork,handleSearchEngines};')(Services,ChromeUtils);
 f.network=(action,args={})=>api.handleNetwork(action,{deadline:Date.now()+1000,...args});
 f.search=(action,args={})=>api.handleSearchEngines(action,{deadline:Date.now()+1000,...args});
 return f;
}
test('user template add and exact remove return actual list, preserve default and peer',async()=>{
 const f=fixture(); const added=await f.search('add',{name:' My engine ',template:'https://search.test/?q=%s'});
 assert.equal(added.engines.at(-1).id,'new'); assert.deepEqual(f.calls[0],{name:'My engine',url:'https://search.test/?q={searchTerms}'});
 assert.equal((await f.search('remove',{id:'default'})).error,'refused');
 assert.equal((await f.search('remove',{id:'missing'})).error,'engine_not_found');
 const removed=await f.search('remove',{id:'new'}); assert.deepEqual(removed.engines.map(x=>x.id),['default','other']); assert.equal(removed.changed,true);
});
test('search rejects credentials invalid fields and policy before effects',async()=>{
 const f=fixture();
 for(const args of [{name:'x',template:'https://u:secret@search.test/?q=%s'},{name:'x',template:'https://search.test/'},{name:'x',template:'file:///x%s'},{name:'x',template:'https://search.test/?q=%s',extra:true}]) assert.equal((await f.search('add',args)).error,'invalid_params');
 f.permitted=false; assert.equal((await f.search('add',{name:'x',template:'https://search.test/?q=%s'})).error,'refused');
 assert.deepEqual(f.calls,[]);
});
test('network exact fields, mode last, readback and peers unchanged',async()=>{
 const f=fixture(); const r=await f.network('set',{mode:'manual',http:'proxy.test',httpPort:8080});
 assert.equal(r.values.mode,'manual'); assert.equal(r.values.http,'proxy.test'); assert.equal(r.values.bypass,'localhost');
 assert.equal(f.writes.at(-1)[0],'network.proxy.type'); assert.equal(f.writes.length,3);
 assert.equal((await f.network('get')).values.httpPort,8080);
});
test('network credentials locks shared extension deadline and fixed unknown',async()=>{
 const f=fixture();
 for(const args of [{pac:'https://u:secret@pac.test/x'},{http:'u:secret@proxy.test'},{mode:'manual',http:'proxy.test',httpPort:0},{mode:'bad'},{}]) assert.equal((await f.network('set',args)).error,'invalid_params');
 f.locked.add('network.proxy.type'); assert.equal((await f.network('set',{mode:'system'})).error,'setting_locked'); f.locked.clear();
 f.values.set('network.proxy.share_proxy_settings',true); assert.equal((await f.network('set',{http:'proxy.test'})).error,'refused'); f.values.set('network.proxy.share_proxy_settings',false);
 f.extension=true; assert.equal((await f.network('set',{mode:'system'})).error,'refused'); f.extension=false;
 assert.equal((await f.network('set',{mode:'system',deadline:Date.now()-1})).error,'deadline'); assert.equal(f.writes.length,0);
 f.values.set('network.proxy.autoconfig_url','https://u:secret@pac.test/x'); assert.equal((await f.network('get')).values.pac,null);
 f.failSave=true; assert.deepEqual(await f.network('set',{mode:'system'}),{error:'outcome_unknown'});
});

test("hidden duplicate and unconfirmed native effects never report changed success",async()=>{
 const f=fixture(); f.hidden.push({id:"hidden",name:"Hidden"});
 assert.deepEqual(await f.search("add",{name:"Hidden",template:"https://search.test/?q=%s"}),{error:"invalid_params",reason:"duplicate_name"}); assert.equal(f.calls.length,0);
 f.noAdd=true; assert.equal((await f.search("add",{name:"Missing",template:"https://search.test/?q=%s"})).error,"outcome_unknown");
 f.noRemove=true; assert.equal((await f.search("remove",{id:"other"})).error,"outcome_unknown"); assert.equal(f.engines.length,2);
});

test('parent errors preserve fixed reasons and kebab CLI options reach native params',async()=>{
 const read=path=>readFileSync(new URL('../'+path,import.meta.url),'utf8');
 class ControlError { constructor(code,message,details){Object.assign(this,{code,message,details});} }
 const browser=read('src/control/browser.mjs');
 const table=new Function('ControlError','return '+browser.match(/const PARENT_ERRORS = (\{[\s\S]*?\n\});/)[1])(ControlError);
 assert.equal(table.setting_locked().code,'setting_locked');
 assert.equal(table.invalid_params({}).code,'invalid_params');
 assert.deepEqual(table.invalid_params({reason:'duplicate_name'}).details,{reason:'duplicate_name'});
 assert.equal(table.invalid_params({reason:'/secret'}).details,undefined);
 const cli=read('cli/beside.mjs');
 const options=new Function('return '+cli.match(/const OPTIONS = (\{[\s\S]*?\n\});/)[1])();
 const {parseArgs}=await import('node:util');
 const args=['--http-port','8080','--ssl-port','8443','--socks-port','1080','--socks-version','5'];
 const values=parseArgs({args,options,strict:true}).values;
 assert.throws(()=>parseArgs({args:['--httpPort','8080'],options,strict:true}));
 const registry=read('src/control/registry.mjs');
 const expression=registry.match(/options: action === 'set' \? (Object.keys\(NETWORK_PARAMS\)[^\n]*?) : \[\]/)[1];
 const keys=['httpPort','sslPort','socksPort','socksVersion'];
 const owned=new Function('NETWORK_PARAMS','return '+expression)(Object.fromEntries(keys.map(k=>[k,{}])));
 const section=cli.slice(cli.indexOf("  if (name === 'network.get'"),cli.indexOf("  if (name === 'search-engines.add'"));
 let received;
 const invoke=new Function('name','context','findByName','validate','ControlError','effectResult','displayText',
 'return (async()=>{ const {output}=context; '+section+'})()');
 await invoke('network.set',{values,output:{success(){}}},()=>({options:owned,params:{}}),()=>false,ControlError,async(n,p)=>{received=p;return {values:p};},String);
 assert.deepEqual(received,{httpPort:8080,sslPort:8443,socksPort:1080,socksVersion:5});
});
