import test from 'node:test';
import assert from 'node:assert/strict';
import {PACKAGE_PART} from '../lib/package-stream.js';
import {indexKey,newIndexSalt,parseIndexRoot,stageIndexedBytes,readIndexedBytes,stageIndexedJson,readIndexedJson,makeDomainIndex,stageDomainIndex,loadDomainIndex,stageTotalIndex,loadTotalIndex,compareDomainIndexes,selectedIndexRows} from '../lib/indexed-backup.js';

const salt=newIndexSalt(),key=await indexKey('test-password-123456789',salt);
function memory(){
  const objects=new Map(),reads=[],writes=[];
  return {objects,reads,writes,put:async(id,text)=>{writes.push(id);if(objects.has(id))assert.equal(objects.get(id),text);objects.set(id,text);},get:async id=>{reads.push(id);assert.ok(objects.has(id),'missing object');return objects.get(id);}};
}
async function row(id,value,store,extra={}){
  const data=await stageIndexedJson(value,key,store.put);
  return {id,status:'complete',hash:data.hash,size:data.size,data,...extra};
}
test('v4 root rejects old formats and hides item metadata',async()=>{
  const s=memory(),r=await row('private-agent',{key:'secret-key'},s);
  const d=await stageDomainIndex(makeDomainIndex('agents','complete',[r]),key,s.put);
  const root=await stageTotalIndex({agents:d},key,salt,s.put);
  assert.throws(()=>parseIndexRoot({version:3,kind:'hanako-sync-shards'}));
  assert.deepEqual(parseIndexRoot(JSON.stringify(root)),root);
  const serialized=JSON.stringify([root,...s.objects.values()]);
  assert.ok(!serialized.includes('private-agent'));assert.ok(!serialized.includes('secret-key'));
  assert.deepEqual(await loadDomainIndex(await loadTotalIndex(root,key,s.get),'agents',key,s.get),makeDomainIndex('agents','complete',[r]));
  const wrong=await indexKey('different-password-12345',salt);
  try{await assert.rejects(loadTotalIndex(root,wrong,s.get));}finally{wrong.fill(0);}
});
test('index comparison and selected restore fetch no unrelated item bodies',async()=>{
  const s=memory(),a=await row('a',{value:1},s),b=await row('b',{value:2},s),dep=await row('skill',{script:'x'},s);
  a.dependencies=[{domain:'skills',id:'skill'}];
  const indexes={agents:await stageDomainIndex(makeDomainIndex('agents','complete',[a,b]),key,s.put),skills:await stageDomainIndex(makeDomainIndex('skills','complete',[dep]),key,s.put)};
  const root=await stageTotalIndex(indexes,key,salt,s.put);
  s.reads.length=0;
  const total=await loadTotalIndex(root,key,s.get);
  const remote=await loadDomainIndex(total,'agents',key,s.get);
  const local=makeDomainIndex('agents','complete',[a,b]);
  assert.deepEqual(compareDomainIndexes(local,remote).map(x=>x.kind),['same','same']);
  assert.ok(!s.reads.includes(a.data.root));assert.ok(!s.reads.includes(b.data.root));assert.ok(!s.reads.includes(indexes.skills.root));
  const chosen=await selectedIndexRows(total,[{domain:'agents',id:'a'}],key,s.get);
  assert.deepEqual(chosen.map(x=>x.row.id),['a','skill']);
  assert.ok(!s.reads.includes(a.data.root));assert.ok(!s.reads.includes(dep.data.root));
  for(const x of chosen)await readIndexedJson(x.row.data,key,s.get);
  assert.ok(s.reads.includes(a.data.root));assert.ok(s.reads.includes(dep.data.root));assert.ok(!s.reads.includes(b.data.root));
  await assert.rejects(selectedIndexRows(total,[{domain:'agents',id:'missing'}],key,s.get));
});
test('three way differences distinguish changes, deletes, conflicts and incomplete observations',async()=>{
  const s=memory(),a=await row('a',{x:1},s),b=await row('a',{x:2},s),c=await row('a',{x:3},s);
  const idx=(items,status='complete')=>makeDomainIndex('agents',status,items);
  assert.equal(compareDomainIndexes(idx([b]),idx([a]),idx([a]))[0].kind,'local-change');
  assert.equal(compareDomainIndexes(idx([a]),idx([b]),idx([a]))[0].kind,'remote-change');
  assert.equal(compareDomainIndexes(idx([b]),idx([c]),idx([a]))[0].kind,'conflict');
  assert.equal(compareDomainIndexes(idx([]),idx([a]),idx([a]))[0].kind,'local-delete');
  assert.equal(compareDomainIndexes(idx([a]),idx([]),idx([a]))[0].kind,'remote-delete');
  assert.equal(compareDomainIndexes(idx([],'partial'),idx([a]),idx([a]))[0].kind,'unknown');
  assert.equal(compareDomainIndexes(idx([{...b,status:'partial'}]),idx([a]),idx([a]))[0].kind,'unknown');
  assert.throws(()=>idx([a,a]));
});
test('stream chunking is stable across input boundaries; damaged or missing objects fail',async()=>{
  const s=memory(),raw=Buffer.alloc(PACKAGE_PART+37,13);
  const a=await stageIndexedBytes([raw],key,s.put);
  const count=s.objects.size;
  const b=await stageIndexedBytes([raw.subarray(0,9),raw.subarray(9)],key,s.put);
  assert.deepEqual(a,b);assert.equal(s.objects.size,count);
  const chunks=[];for await(const part of readIndexedBytes(a,key,s.get))chunks.push(Buffer.from(part));
  assert.deepEqual(Buffer.concat(chunks),raw);
  const empty=await stageIndexedBytes([],key,s.put);
  assert.equal(empty.chunks,0);
  for await(const _ of readIndexedBytes(empty,key,s.get))assert.fail('unexpected chunk');
  await assert.rejects(async()=>{for await(const _ of readIndexedBytes({...a,hash:'0'.repeat(64)},key,s.get)){}});
  const old=s.objects.get(a.root);s.objects.set(a.root,old.replace(/"a":"./,'"a":"!'));
  await assert.rejects(async()=>{for await(const _ of readIndexedBytes(a,key,s.get)){}});
  s.objects.delete(a.root);
  await assert.rejects(async()=>{for await(const _ of readIndexedBytes(a,key,s.get)){}});
});
