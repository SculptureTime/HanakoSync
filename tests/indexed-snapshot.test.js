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
