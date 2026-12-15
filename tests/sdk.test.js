import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import app,{inspectNativeRestoreSurface} from '../index.js';
const vendor=new URL('../vendor/hana-sdk/',import.meta.url);
test('vendored official SDK byte integrity matches provenance',()=>{
 const p=JSON.parse(readFileSync(new URL('SDK_PROVENANCE.json',vendor),'utf8'));
 assert.equal(p.version,'1.6.60-beta');assert.equal(p.license,'Apache-2.0');
 for(const [path,sha] of Object.entries(p.files))assert.equal(createHash('sha256').update(readFileSync(new URL(path,vendor))).digest('hex'),sha,path);
});
test('real SDK defineApp adapter awaits route receipt and calls diagnostics without credentials',async()=>{
 const routes={};let ready=false;
 const ctx={dataDir:'/test-only',models:{list:async()=>({models:[{id:'m',provider:'test'}]})},bus:{request:async(verb)=>{if(verb==='model:list')return {models:[{id:'m',provider:'test'}]};assert.equal(verb,'app:capabilities');return {capabilities:[]};}},tools:{},hooks:{},storage:{global:{},agent:()=>({})},media:{},providers:{},routes:{register:f=>{f({get:(p,h)=>routes[p]=h,post:(p,h)=>routes[p]=h});return {ready:Promise.resolve().then(()=>{ready=true;})};}}};
 await app.apply(ctx);assert(ready);
 const h=await routes['/health']({json:x=>x});assert.equal(h.version,JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8')).version);
 const result=await routes['/rpc']({req:{json:async()=>({method:'diagnostics'})},json:x=>x});assert.equal(result.ok,true);assert.equal(result.diagnostics.modelCount,1);
});
test('real SDK rejects unsupported route registration receipt',async()=>{
 const ctx={dataDir:'/test-only',models:{},bus:{request:async()=>({})},tools:{},hooks:{},storage:{global:{},agent:()=>({})},media:{},providers:{},routes:{register:()=>()=>{}}};
 await assert.rejects(app.apply(ctx),e=>e.code==='APP_SDK_HOST_UNSUPPORTED');
});

test('model:list uses official SDK bus and reports actual denial metadata; no fallback or credential calls',async()=>{
 const routes={};let nativeCalls=0;const verbs=[];
 const ctx={dataDir:'/test-only',models:{list:async()=>{nativeCalls++;throw Error('unexpected native list');}},bus:{request:async(verb)=>{verbs.push(verb);if(verb==='model:list'){throw Object.assign(Error('private detail must not leak'),{code:'APP_CAPABILITY_DENIED',capability:'app/models.infer',operation:'model:list',appId:'hanako-sync'});}if(verb==='app:capabilities')return {capabilities:[{capability:'app/models.read',status:'always',enforcement:'hard'}]};throw Error('unexpected verb');}},tools:{},hooks:{},storage:{global:{},agent:()=>({})},media:{},providers:{},routes:{register:f=>{f({get:(p,h)=>routes[p]=h,post:(p,h)=>routes[p]=h});return {ready:Promise.resolve()};}}};
 await app.apply(ctx);
 const result=await routes['/rpc']({req:{json:async()=>({method:'diagnostics'})},json:x=>x});
 assert.equal(result.diagnostics.checks.models.ok,false);
 assert.equal(result.diagnostics.checks.models.metadata.capability,'app/models.infer');
 assert.equal(result.diagnostics.checks.models.metadata.operation,'model:list');
 assert.equal(result.diagnostics.permissionMismatch,true);
 assert.equal(nativeCalls,0);assert.deepEqual(verbs,['model:list','app:capabilities']);
 assert(!JSON.stringify(result).includes('private detail'));
});


test('native restore discovery reports metadata only and never invokes writers or unregistered verbs',async()=>{
 const calls=[];
 const ctx={
   settings:{save:()=>{throw Error('writer must not be called');},read:()=>{throw Error('reader must not be called');},value:'private-settings-content'},
   hooks:{on:()=>{throw Error('hook must not be registered');}},
   roles:{list:()=>{throw Error('role list must not be called');}},
   bus:{request:()=>{throw Error('no speculative request');},listCapabilities:async()=>{
     calls.push('catalog');return [
       {owner:'system',type:'preferences:save',permission:'settings.write',available:true,inputSchema:{properties:{patch:{default:'secret-example'},expectedRevision:{type:'string'}},required:['patch']},description:'secret-description'},
       {owner:'system',type:'role:list',permission:'agent.read',available:true},
       {owner:'plugin',type:'preferences:fake',available:true},
       {owner:'system',type:'session:list',available:true}
     ];
   }}
 };
 const r=await inspectNativeRestoreSurface(ctx,[{capability:'app/settings.write',status:'denied',value:'private-grant-content'}]);
 assert.deepEqual(calls,['catalog']);
 assert.deepEqual(r.surfaces.settings,['read','save']);
 assert.deepEqual(r.surfaces.hooks,['on']);
 assert.equal(r.catalogState,'available');
 assert.deepEqual(r.systemCapabilities.map(x=>x.type),['preferences:save','role:list']);
 assert.deepEqual(r.systemCapabilities[0].inputFields,['expectedRevision','patch']);
 assert.equal(r.settingsWriteVerified,false);assert.equal(r.rolesWriteVerified,false);
 assert(!JSON.stringify(r).includes('secret-'));
 assert(!JSON.stringify(r).includes('private-'));
 assert.equal((await inspectNativeRestoreSurface({bus:{request:()=>{throw Error('no probing');}}})).catalogState,'unavailable');
 assert.equal((await inspectNativeRestoreSurface({bus:{listCapabilities:async()=>{throw Error('denied');}}})).catalogState,'denied-or-failed');
});
