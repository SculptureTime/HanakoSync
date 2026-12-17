import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openIndexedRepository} from '../lib/indexed-repository.js';
import {emptyIndexedSnapshot,publishIndexedSnapshot,readIndexedSnapshot,indexedCatalog} from '../lib/indexed-snapshot.js';
import {pendingIndexSalt,clearPendingIndexSalt} from '../lib/indexed-remote-cache.js';
import {canonicalIndexedJson,indexedJsonPieces,parseIndexRoot} from '../lib/indexed-backup.js';
const password='test-only-index-performance-password';
function remote(){
  const objects=new Map(),reads=[],writes=[];let root=null,revision=0,fail=false,inFlight=0,maxInFlight=0;
  const path=(id,scope)=>(scope||'objects')+'/'+id;
  const api={indexConcurrency:2,readIndexRoot:async()=>root,
    readIndexObject:async(id,scope)=>{const p=path(id,scope);reads.push(p);if(!objects.has(p))throw Error('missing');return objects.get(p);},
    putIndexObject:async(id,text,scope)=>{const p=path(id,scope);writes.push(p);inFlight++;maxInFlight=Math.max(maxInFlight,inFlight);try{await Promise.resolve();if(objects.has(p)){assert.equal(objects.get(p),text);return false;}objects.set(p,text);return true;}finally{inFlight--;}},
    publishIndexRoot:async(value,expected)=>{assert.equal(expected,root?.sha||null);if(fail)throw Error('interrupted before root');root={sha:String(++revision),root:value};return {sha:root.sha};}};
  return {api,objects,reads,writes,current:()=>root,fail:v=>fail=v,maxInFlight:()=>maxInFlight};
}
test('stream canonical JSON matches original ordering, Unicode, escaping and omitted fields',()=>{
  const v={z:'x'.repeat(16382)+'😀\\n\u0000'+'\ud800',a:{'10':2,'2':1,b:undefined},arr:[1,undefined,NaN,{q:'中文'}],nested:{x:false}};
  assert.equal([...indexedJsonPieces(v)].join(''),canonicalIndexedJson(v));
  assert.throws(()=>parseIndexRoot({version:4,kind:'hanako-sync-index',layout:'project-resources-v1',root:'a'.repeat(64),salt:'a'.repeat(32)}),/不支持/);
});
test('large mixed inventory: cross-project chunk sharing, warm indexes, one-resource delta, cold integrity audit',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'hs-index-perf-'));const t=remote(),api={...t.api,indexCacheDir:dir,indexCacheScope:'owner/test'};
  let repo;try{
    const snap=emptyIndexedSnapshot();snap.scope=['agents','extensions','providers'];for(const d of snap.scope)snap.domainStatus[d]='complete';
    const shared=randomBytes(800000).toString('base64');
    snap.agents=Array.from({length:20},(_,i)=>({id:'a'+i,files:{'AGENTS.md':'rule '+i,'large.txt':shared}}));
    snap.extensions=Array.from({length:50},(_,i)=>({id:'e'+i,kind:'app',files:{'payload.txt':shared}}));
    snap.providers=Array.from({length:10},(_,i)=>({id:'p'+i,baseUrl:'https://example.test',api:'openai',models:Array.from({length:10},(_,j)=>'m'+j)}));
    repo=await openIndexedRepository(api,password);const first=await publishIndexedSnapshot(repo,snap);
    assert.ok(first.metrics.chunksReusedBeforeEncryption>=69);
    const largeShared=[...t.objects].filter(([p,v])=>p.startsWith('objects/')&&JSON.parse(v).t==='chunk'&&v.length>600000);
    assert.equal(largeShared.length,2);assert.ok(t.maxInFlight()<=2);assert.ok(t.maxInFlight()>=2);
    repo.close();repo=await openIndexedRepository(api,password);await indexedCatalog(repo,snap.scope);const cold=repo.readMetrics.remoteObjectReads;assert.ok(cold>0);repo.close();
    t.reads.length=0;repo=await openIndexedRepository(api,password);await indexedCatalog(repo,snap.scope);assert.equal(repo.readMetrics.remoteObjectReads,0);assert.ok(repo.readMetrics.indexCacheHits>0);
    const previousRoot=t.current();const current=structuredClone(snap);current.agents[0].files['AGENTS.md']='changed rule';t.writes.length=0;
    const change=await publishIndexedSnapshot(repo,current);assert.equal(change.metrics.bodyReads,1);assert.equal(change.metrics.resourcesStaged,1);assert.ok(change.metrics.resourcesReused>=1);repo.close();
    repo=await openIndexedRepository(api,password);const read=await readIndexedSnapshot(repo,{local:snap,domains:snap.scope});
    assert.deepEqual(read.agents, current.agents.sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0));assert.equal(repo.readMetrics.resourcesDownloaded,1);assert.ok(repo.readMetrics.resourcesLocal>=1);
    const metrics={first:first.metrics,change:change.metrics,deltaRead:{...repo.readMetrics},coldIndexReads:cold,peakConcurrentWrites:t.maxInFlight()};
    console.log('INDEX_PERFORMANCE',JSON.stringify(metrics));
    const audit=await repo.audit();assert.equal(audit.ok,true);assert.equal(audit.projects,80);
    // Shared content removal invalidates all referencing projects, even with warm metadata cache.
    t.objects.delete(largeShared[0][0]);const bad=await repo.audit();assert.equal(bad.ok,false);assert.ok(bad.issues.some(x=>x.domain==='extensions'));
    repo.close();repo=await openIndexedRepository({...t.api,readIndexRoot:async()=>previousRoot},password);await assert.rejects(repo.readProject('agents','a0'));
  }finally{repo?.close();await rm(dir,{recursive:true,force:true});}
});
test('first publication interruption reuses immutable objects with stable pending salt; clearing rotates it',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'hs-index-resume-'));const t=remote(),scope='owner/retry',api={...t.api,initialIndexSalt:()=>pendingIndexSalt(dir,scope)};let repo;
  try{
    const snap=emptyIndexedSnapshot();snap.scope=['agents'];snap.domainStatus.agents='complete';snap.agents=[{id:'a',files:{large:'x'.repeat(600000)}}];
    repo=await openIndexedRepository(api,password);const salt=repo.salt;t.fail(true);await assert.rejects(publishIndexedSnapshot(repo,snap),/interrupted/);assert.equal(t.current(),null);
    const firstCount=t.objects.size;repo.close();repo=await openIndexedRepository(api,password);assert.equal(repo.salt,salt);t.fail(false);const done=await publishIndexedSnapshot(repo,snap);assert.ok(done.metrics.objectsReused>0);assert.ok(t.objects.size<=firstCount+1);repo.close();
    await clearPendingIndexSalt(dir,scope);assert.notEqual(await pendingIndexSalt(dir,scope),salt);
  }finally{repo?.close();await rm(dir,{recursive:true,force:true});}
});
