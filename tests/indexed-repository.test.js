import test from 'node:test';
import assert from 'node:assert/strict';
import {openIndexedRepository} from '../lib/indexed-repository.js';
import {makeDomainIndex} from '../lib/indexed-backup.js';

function fakeRemote(){
  let current=null,seq=0;const objects=new Map(),reads=[],writes=[];
  const api={
    readIndexRoot:async()=>current,
    readIndexObject:async id=>{reads.push(id);if(!objects.has(id))throw Error('missing');return objects.get(id);},
    putIndexObject:async(id,text)=>{writes.push(id);if(objects.has(id)){assert.equal(objects.get(id),text);return false;}objects.set(id,text);return true;},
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
  const old=await repo.domain('agents'),aRoot=old.items[0].data.root,bRoot=old.items[1].data.root;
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
