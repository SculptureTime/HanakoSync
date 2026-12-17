import test from 'node:test';
import assert from 'node:assert/strict';
import {openIndexedRepository} from '../lib/indexed-repository.js';
import {makeDomainIndex} from '../lib/indexed-backup.js';

function fakeRemote(){
  let current=null,seq=0;const objects=new Map(),reads=[],writes=[];
  const api={
    readIndexRoot:async()=>current,
    readIndexObject:async (id,scope)=>{reads.push(id);const p=(scope||'objects')+'/'+id;if(!objects.has(p))throw Error('missing');return objects.get(p);},
    putIndexObject:async(id,text,scope)=>{writes.push(id);const p=(scope||'objects')+'/'+id;if(objects.has(p)){assert.equal(objects.get(p),text);return false;}objects.set(p,text);return true;},
    publishIndexRoot:async(root,sha)=>{if((current?.sha||null)!==sha)throw Error('CAS');current={sha:'rev'+(++seq),root};return {sha:current.sha};}
  };
  return {api,objects,reads,writes,current:()=>current};
}
const password='index-test-password-long';
function observe(repo,domain,values,status='complete'){
  return makeDomainIndex(domain,status,Object.entries(values).map(([id,value])=>({id,status:'complete',...repo.fingerprint(value)})),{requireData:false});
}
test('index service previews metadata, publishes only changed bodies, and restores selected items',async()=>{
  const r=fakeRemote();let repo=await openIndexedRepository(r.api,password);
  const a={name:'A',nested:{a:1,b:2}},b={name:'B'};
  let observation=observe(repo,'agents',{a,b});
  assert.deepEqual((await repo.preview({agents:observation})).agents.map(x=>x.kind),['local-only','local-only']);
  const initial=await repo.publish({agents:{observation,upserts:[{id:'a',read:async()=>a},{id:'b',read:async()=>b}]}},null);
  assert.equal(initial.metrics.bodyReads,2);repo.close();
  repo=await openIndexedRepository(r.api,password);
  const old=await repo.domain('agents'),aRoot=old.items[0].project.root,bRoot=old.items[1].project.root;
  const updated={name:'B2'};
  observation=observe(repo,'agents',{a:{nested:{b:2,a:1},name:'A'},b:updated});
  r.reads.length=0;r.writes.length=0;
  assert.deepEqual((await repo.preview({agents:observation},{agents:old})).agents.map(x=>x.kind),['same','local-change']);
  assert.ok(!r.reads.includes(aRoot));assert.ok(!r.reads.includes(bRoot));
  const next=await repo.publish({agents:{observation,upserts:[{id:'a',read:async()=>assert.fail('unchanged body read')},{id:'b',read:async()=>updated}]}},repo.sha);
  assert.equal(next.metrics.bodyReads,1);assert.ok(!r.reads.includes(aRoot));assert.ok(!r.writes.includes(aRoot));repo.close();
  repo=await openIndexedRepository(r.api,password);
  r.reads.length=0;const selected=[];
  for await(const item of repo.restore([{domain:'agents',id:'b'}]))selected.push(item);
  assert.deepEqual(selected,[{domain:'agents',id:'b',value:updated}]);assert.ok(!r.reads.includes(aRoot));
  const unchanged=await repo.publish({agents:{observation,upserts:[]}},repo.sha);
  assert.equal(unchanged.unchanged,true);assert.equal(unchanged.metrics.bodyReads,0);
  repo.close();
});
test('stale source, incomplete deletion, and concurrent root never publish',async()=>{
  const r=fakeRemote(),repo=await openIndexedRepository(r.api,password),value={x:1};
  const observation=observe(repo,'agents',{a:value});
  await assert.rejects(repo.publish({agents:{observation,upserts:[{id:'a',read:async()=>({x:2})}]}},null),/预览后/);
  assert.equal(r.current(),null);
  await assert.rejects(repo.publish({agents:{observation:observe(repo,'agents',{},'partial'),removals:['a']}},null),/不可根据/);
  assert.equal(r.current(),null);
  const second=await openIndexedRepository(r.api,password);
  await second.publish({agents:{observation:observe(second,'agents',{a:value}),upserts:[{id:'a',read:async()=>value}]}},null);
  second.close();
  await assert.rejects(repo.publish({agents:{observation,upserts:[{id:'a',read:async()=>assert.fail('stale read')}]}},null),/远端索引已变化/);
  repo.close();
});

test('project directories are opaque, immutable, isolated and metadata changes reuse body',async()=>{
  const r=fakeRemote();let repo=await openIndexedRepository(r.api,password);
  const a={config:'first'},b={config:'second'};
  const observeNamed=(name)=>makeDomainIndex('extensions','complete',[
    {id:'extension/name A',name,status:'complete',...repo.fingerprint(a)},
    {id:'extension B',name:'B',status:'complete',...repo.fingerprint(b)}
  ],{requireData:false});
  await repo.publish({extensions:{observation:observeNamed('A'),upserts:[{id:'extension/name A',read:async()=>a},{id:'extension B',read:async()=>b}]}},null);
  repo.close();repo=await openIndexedRepository(r.api,password);
  const before=await repo.domain('extensions'),first=before.items.find(x=>x.id==='extension/name A'),other=before.items.find(x=>x.id==='extension B');
  assert.match(first.project.scope,/^extensions\/[a-f0-9]{64}\/indexes$/);
  assert.notEqual(first.project.scope,other.project.scope);
  assert.ok([...r.objects.keys()].some(x=>x.startsWith(first.project.scope.replace('/indexes','/resources')+'/')));
  assert.ok([...r.objects.keys()].every(x=>!x.includes('extension/name A')));
  r.reads.length=0;
  const observation=observeNamed('Renamed');
  assert.equal((await repo.preview({extensions:observation},{extensions:before})).extensions.find(x=>x.id===first.id).kind,'local-change');
  const result=await repo.publish({extensions:{observation,upserts:[{id:first.id,read:async()=>assert.fail('metadata-only body read')}]}},repo.sha);
  assert.equal(result.metrics.bodyReads,0);assert.ok(!r.reads.includes(other.project.root));
  repo.close();repo=await openIndexedRepository(r.api,password);
  const after=await repo.domain('extensions'),renamed=after.items.find(x=>x.id===first.id);
  assert.equal(renamed.project.scope,first.project.scope);assert.notEqual(renamed.project.root,first.project.root);
  assert.deepEqual(after.items.find(x=>x.id===other.id),other);
  assert.ok(r.objects.has(first.project.scope+'/'+first.project.root));
  r.reads.length=0;const restored=[];
  for await(const x of repo.restore([{domain:'extensions',id:first.id}]))restored.push(x.value);
  assert.deepEqual(restored,[a]);assert.ok(!r.reads.includes(other.project.root));repo.close();
});
