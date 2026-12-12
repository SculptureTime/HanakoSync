import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createConnectionStore} from '../lib/connection-store.js';
import {apply} from '../index.js';
const fake={repo:'owner/test-repo',token:'fake-token-not-real-12345',password:'fake-password-not-real-12345'};
async function fixture(t){const dir=await mkdtemp(join(tmpdir(),'hanako-sync-test-'));t.after(()=>rm(dir,{recursive:true,force:true}));return dir;}
test('local connection persists across store instances without plaintext, and clear removes both files',async t=>{
 const dir=await fixture(t);const store=createConnectionStore(dir);
 assert.equal(await store.load(),null);await store.save(fake);
 const raw=await readFile(join(dir,'connection.vault.json'),'utf8');
 for(const value of Object.values(fake))assert(!raw.includes(value));
 assert.deepEqual(await createConnectionStore(dir).load(),fake);
 await store.clear();assert.equal(await createConnectionStore(dir).load(),null);
 await assert.rejects(readFile(join(dir,'connection.key')),e=>e.code==='ENOENT');
});
test('tampered vault rejected and missing key does not overwrite existing vault',async t=>{
 const dir=await fixture(t);const store=createConnectionStore(dir);await store.save(fake);
 const path=join(dir,'connection.vault.json');const e=JSON.parse(await readFile(path,'utf8'));e.tag=Buffer.alloc(16).toString('base64');await writeFile(path,JSON.stringify(e));
 await assert.rejects(store.load(),/无法解密/);
 await rm(join(dir,'connection.key'));const before=await readFile(path,'utf8');
 await assert.rejects(store.save(fake),/保存失败/);assert.equal(await readFile(path,'utf8'),before);
});
test('connection RPC roundtrip returns saved values only to app route, no-store, without model or network calls',async t=>{
 const dir=await fixture(t),routes={};
 await apply({dataDir:dir,routes:{register:async f=>f({get:(p,h)=>routes[p]=h,post:(p,h)=>routes[p]=h})}});
 const rpc=(method,params={})=>routes['/rpc']({req:{json:async()=>({method,params})},header:(k,v)=>{assert.equal(k,'Cache-Control');assert.equal(v,'no-store');},json:x=>x});
 assert.equal((await rpc('connection.load')).connection,null);
 assert.deepEqual(await rpc('connection.save',fake),{app:'hanako-sync',ok:true,saved:true});
 assert.deepEqual((await rpc('connection.load')).connection,fake);
 assert.equal((await rpc('connection.clear')).cleared,true);assert.equal((await rpc('connection.load')).connection,null);
});
