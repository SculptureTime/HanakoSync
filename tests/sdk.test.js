import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import app from '../index.js';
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
