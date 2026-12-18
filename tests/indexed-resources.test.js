import test from 'node:test';
import assert from 'node:assert/strict';
import {indexKey,newIndexSalt} from '../lib/indexed-backup.js';
import {partitionIndexedProject,stageProjectResources,readProjectResources} from '../lib/indexed-resources.js';
const key=await indexKey('test-index-resource-password',newIndexSalt()),scope='extensions/'+'a'.repeat(64);
function store(){const m=new Map(),reads=[],writes=[];return {m,reads,writes,put:async(id,text,s)=>{const k=(s||'objects')+'/'+id;writes.push(k);m.set(k,text);},get:async(id,s)=>{const k=(s||'objects')+'/'+id;reads.push(k);assert.ok(m.has(k));return m.get(k);}};}
test('resources roundtrip arbitrary JSON including dangerous names, model order and independent files',async()=>{
  const s=store(),value=JSON.parse('{"id":"a","files":{"__proto__":"safe","AGENTS.md":"规则","other":"unchanged"},"models":["m2","m1"],"modelSpecs":{"m1":{"context":123},"m2":{"context":456}},"extra":{"headers":{"Authorization":"secret"}},"userConfig":{"stores":[{"scope":"global","values":{"enabled":true,"large":"abc"}}]},"apiKey":"private"}');
  const one=await stageProjectResources(value,key,scope,s.put);
  assert.deepEqual(await readProjectResources(one,key,scope,s.get),value);
  assert.ok([...s.m.keys()].some(x=>x.includes('/models/')));
  assert.ok([...s.m.keys()].every(x=>!x.includes('AGENTS.md')));
  const before=new Map(one.resources.map(r=>[r.id,r.data]));
  const next=structuredClone(value);next.files['AGENTS.md']='new';next.models.reverse();
  s.reads.length=0;s.writes.length=0;const metrics={resourcesStaged:0,resourcesReused:0};
  const two=await stageProjectResources(next,key,scope,s.put,one,metrics);
  assert.equal(metrics.resourcesStaged,1);assert.ok(metrics.resourcesReused>5);
  assert.equal(s.reads.length,0);assert.deepEqual(await readProjectResources(two,key,scope,s.get),next);
  const unchanged=two.resources.find(r=>r.id===JSON.stringify(['files','other']));
  assert.deepEqual(unchanged.data,before.get(unchanged.id));assert.ok(!s.writes.some(k=>k.startsWith(unchanged.data.scope+'/')));
  assert.deepEqual(await readProjectResources(one,key,scope,s.get),value);
  const tampered=structuredClone(two);tampered.resources[0].data.scope='objects';
  await assert.rejects(readProjectResources(tampered,key,scope,s.get),/资源索引无效/);
});

test('native entries use independent UTC day resources, preserve interleaved graph order and reuse unchanged days',async()=>{
  const s=store(),scope='sessions/'+'b'.repeat(64);
  const value={id:'session',meta:{syncEntryFormat:'session:entries',leafId:'c'},messages:[
    {id:'a',timestamp:'2026-12-15T12:00:00Z',parentId:null},
    {id:'b',timestamp:'2026-12-16T12:00:00Z',parentId:'a'},
    {id:'c',timestamp:'2026-12-15T13:00:00Z',parentId:'a'}],files:{}};
  const one=await stageProjectResources(value,key,scope,s.put);assert.deepEqual(await readProjectResources(one,key,scope,s.get),value);
  const next=structuredClone(value);next.messages[1].content='changed';
  const metrics={resourcesStaged:0,resourcesReused:0};
  const two=await stageProjectResources(next,key,scope,s.put,one,metrics);
  assert.equal(metrics.resourcesStaged,1);assert.ok(metrics.resourcesReused>=2);
  assert.deepEqual(await readProjectResources(two,key,scope,s.get),next);
  const projected=await readProjectResources(two,key,scope,s.get,{include:path=>path[0]!=='messages'||path[1]==='2026-12-15'});
  assert.deepEqual(projected.messages.map(x=>x.id),['a','c']);
});
