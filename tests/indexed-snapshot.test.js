import test from 'node:test';
import assert from 'node:assert/strict';
import {openIndexedRepository} from '../lib/indexed-repository.js';
import {emptyIndexedSnapshot,publishIndexedSnapshot,indexedCatalog,readIndexedSnapshot,compareIndexedSnapshot} from '../lib/indexed-snapshot.js';
function remote(){let root=null,rev=0;const objects=new Map(),reads=[];return {reads,objects,readIndexRoot:async()=>root,readIndexObject:async(id,scope)=>{const p=(scope||'objects')+'/'+id;reads.push(p);if(!objects.has(p))throw Error('missing');return objects.get(p);},putIndexObject:async(id,text,scope)=>{const p=(scope||'objects')+'/'+id;if(objects.has(p))return false;objects.set(p,text);return true;},publishIndexRoot:async(value,sha)=>{assert.equal(sha,root?.sha||null);root={root:value,sha:String(++rev)};return {sha:root.sha};}};}
const pw='test-only-indexed-snapshot-password';
test('snapshot bridge uses catalog only, skips excluded projects/domains and preserves them during publish',async()=>{
  const t=remote();let repo=await openIndexedRepository(t,pw);
  const s=emptyIndexedSnapshot();s.scope=['providers','agents','extensions'];for(const d of s.scope)s.domainStatus[d]='complete';
  s.providers=[{id:'p',models:['m'],api:'openai',baseUrl:'https://example.test',apiKey:'test-secret'}];
  s.agents=[{id:'a',files:{'AGENTS.md':'old'}},{id:'b',files:{'AGENTS.md':'b'}}];s.extensions=[{id:'big',kind:'app',version:'1',files:{data:'huge'}}];
  await publishIndexedSnapshot(repo,s);repo.close();repo=await openIndexedRepository(t,pw);
  t.reads.length=0;const cat=await indexedCatalog(repo,['providers','agents']);
  assert.equal(cat.summary.providers[0].hasKey,true);assert.ok(!JSON.stringify(cat).includes('test-secret'));
  assert.ok(t.reads.every(x=>!x.includes('/resources/')&&!x.includes('/models/')&&!x.startsWith('extensions/')));
  const cmp=await compareIndexedSnapshot(repo,s,['agents'],null);assert.equal(cmp.domainDiff.agents.same,2);
  const old=await repo.domain('agents'),b=old.items.find(x=>x.id==='b');
  t.reads.length=0;const selected=await readIndexedSnapshot(repo,{domains:['agents'],selection:{items:{agents:['b']}}});
  assert.deepEqual(selected.agents,[s.agents[0]]);assert.ok(!t.reads.some(x=>x.startsWith(b.project.scope)));
  selected.agents[0].files['AGENTS.md']='new';
  await publishIndexedSnapshot(repo,selected,{domains:['agents'],selection:{items:{agents:['b']}}});repo.close();
  repo=await openIndexedRepository(t,pw);const all=await readIndexedSnapshot(repo);assert.deepEqual(all.agents,[selected.agents[0],s.agents[1]]);assert.deepEqual(all.extensions,s.extensions);assert.deepEqual(all.providers,s.providers);repo.close();
});

test('restore skips unchecked model and API key encrypted resources, while full reads still verify',async()=>{
  const t=remote();let repo=await openIndexedRepository(t,pw);
  const s=emptyIndexedSnapshot();s.scope=['providers'];s.domainStatus.providers='complete';
  s.providers=[{id:'p',models:['m1','m2'],modelSpecs:{m1:{contextWindow:1000},m2:{contextWindow:2000}},api:'openai',baseUrl:'https://example.test',apiKey:'test-secret'}];
  await publishIndexedSnapshot(repo,s);repo.close();repo=await openIndexedRepository(t,pw);
  t.reads.length=0;
  const selected=await readIndexedSnapshot(repo,{domains:['providers'],selection:{models:[['p','m2']],keys:['p']},projectResources:true});
  const selectedReads=new Set(t.reads);
  assert.deepEqual(selected.providers[0].models,['m1']);assert.equal(selected.providers[0].modelSpecs.m2,undefined);assert.equal(selected.providers[0].apiKey,undefined);
  t.reads.length=0;
  const full=await readIndexedSnapshot(repo,{domains:['providers']});
  assert.deepEqual(full.providers,s.providers);
  assert.ok(new Set(t.reads.filter(x=>!selectedReads.has(x)&&(x.includes('/chunks/')||x.startsWith('objects/')))).size>=3);
  repo.close();
});

test('media models have independent catalog identities and excluded resources remain unread and preserved',async()=>{
  const {projectSelection,preserveSelection}=await import('../lib/merge.js');
  const t=remote();let repo=await openIndexedRepository(t,pw);
  const s=emptyIndexedSnapshot();s.scope=['providers'];s.domainStatus.providers='complete';
  s.providers=[{id:'p',models:['chat'],api:'openai',baseUrl:'https://example.test',extra:{media:{image_generation:{models:[{id:'same',displayName:'Image'},{id:'skip',displayName:'Excluded image'}]},video_generation:{models:[{id:'same',displayName:'Video'}]}}}}];
  try{
    await publishIndexedSnapshot(repo,s);repo.close();repo=await openIndexedRepository(t,pw);
    const cat=await indexedCatalog(repo,['providers']);assert.deepEqual(cat.inventory.providers[0].mediaModels,[{kind:'image_generation',id:'same'},{kind:'image_generation',id:'skip'},{kind:'video_generation',id:'same'}]);
    const selection={mediaModels:[['p','image_generation','skip'],['p','video_generation','same']]};
    t.reads.length=0;const chosen=await readIndexedSnapshot(repo,{domains:['providers'],selection,projectResources:true});const reads=new Set(t.reads);
    assert.deepEqual(chosen.providers[0].extra.media,{image_generation:{models:[{id:'same',displayName:'Image'}]}});
    t.reads.length=0;assert.deepEqual((await readIndexedSnapshot(repo)).providers,s.providers);assert.ok(t.reads.some(x=>x.includes('/media-models/')&&!reads.has(x)));
    const projected=projectSelection(s,selection);assert.deepEqual(projected.providers,chosen.providers);
    projected.providers[0].extra.media.image_generation.models[0].displayName='Changed';
    const preserved=preserveSelection(projected,s,selection);
    assert.deepEqual(preserved.providers[0].extra.media.image_generation.models,[{id:'same',displayName:'Changed'},{id:'skip',displayName:'Excluded image'}]);
    assert.deepEqual(preserved.providers[0].extra.media.video_generation.models,[{id:'same',displayName:'Video'}]);
  }finally{repo.close();}
});
test('installation catalog retains sanitized source and exact package identity',async()=>{
  const {packagePlan}=await import('../lib/install-packages.js');
  const t=remote();let repo=await openIndexedRepository(t,pw);
  try{
    const s=emptyIndexedSnapshot();s.scope=['extensions'];s.domainStatus.extensions='complete';
    s.extensions=[{id:'app-a',kind:'app',version:'1.0.0',installScope:'device',source:{repo:'owner/source',publisher:'Owner'},packageHint:{repo:'owner/source',sha256:'a'.repeat(64)}}];
    await publishIndexedSnapshot(repo,s);repo.close();repo=await openIndexedRepository(t,pw);
    const cat=await indexedCatalog(repo,['extensions']);assert.deepEqual(cat.snapshot.extensions[0].source,s.extensions[0].source);
    assert.equal(cat.snapshot.extensions[0].packageHint.sha256,'a'.repeat(64));
    assert.equal(packagePlan(s,cat.snapshot)[0].installed,true);
    const reordered=structuredClone(s);reordered.extensions[0].source={publisher:'Owner',repo:'owner/source'};assert.equal(packagePlan(reordered,cat.snapshot)[0].installed,true);
    const other=structuredClone(s);other.extensions[0].source.repo='other/source';assert.equal(packagePlan(other,cat.snapshot)[0].installed,false);
  }finally{repo.close();}
});
