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
 const ctx={dataDir:'/test-only',models:{list:async()=>({models:[{id:'m',provider:'test'}]})},bus:{request:async(verb)=>{assert.equal(verb,'app:capabilities');return {capabilities:[]};}},tools:{},hooks:{},storage:{global:{},agent:()=>({})},media:{},providers:{},routes:{register:f=>{f({get:(p,h)=>routes[p]=h,post:(p,h)=>routes[p]=h});return {ready:Promise.resolve().then(()=>{ready=true;})};}}};
 await app.apply(ctx);assert(ready);
 const h=await routes['/health']({json:x=>x});assert.equal(h.version,'0.1.5');
 const result=await routes['/rpc']({req:{json:async()=>({method:'diagnostics'})},json:x=>x});assert.equal(result.ok,true);assert.equal(result.diagnostics.modelCount,1);
});
test('real SDK rejects unsupported route registration receipt',async()=>{
 const ctx={dataDir:'/test-only',models:{},bus:{request:async()=>({})},tools:{},hooks:{},storage:{global:{},agent:()=>({})},media:{},providers:{},routes:{register:()=>()=>{}}};
 await assert.rejects(app.apply(ctx),e=>e.code==='APP_SDK_HOST_UNSUPPORTED');
});
