import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readdir,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {indexKey,newIndexSalt,stageIndexedJson,makeDomainIndex,stageTotalIndex} from '../lib/indexed-backup.js';
import {createLocalIndexCache,canReuseIndexedObservation} from '../lib/index-cache.js';
import {client} from '../lib/github.js';

test('metadata cache survives recreation, strips arbitrary body fields and isolates scope',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'hanako-index-test-'));
  const key=await indexKey('a-long-test-password-123',newIndexSalt());
  try{
    const data=await stageIndexedJson({secret:'never-store-body'},key,async()=>{});
    const row={id:'agent-private',name:'agent-private',hash:data.hash,size:data.size,status:'complete',data,sourceIdentity:'agent-source',sourceRevision:'rev1',body:'never-store-body'};
    const state={version:4,remoteRevision:'sha1',domains:{agents:makeDomainIndex('agents','complete',[row])}};
    await createLocalIndexCache(dir,'repo-a',key).save(state);
    const loaded=await createLocalIndexCache(dir,'repo-a',key).load();
    assert.equal(loaded.remoteRevision,'sha1');
    const r=loaded.domains.agents.items[0];
    assert.equal(r.sourceRevision,'rev1');assert.ok(!Object.hasOwn(r,'body'));
    assert.equal(await createLocalIndexCache(dir,'repo-b',key).load(),null);
    const root=join(dir,'indexed-cache-v4');
    for(const name of await readdir(root))if(name.endsWith('.json')){
      const raw=await readFile(join(root,name),'utf8');
      assert.ok(!raw.includes('agent-private'));assert.ok(!raw.includes('rev1'));
    }
    assert.equal(canReuseIndexedObservation(r,{...r,trustedRevision:true}),true);
    assert.equal(canReuseIndexedObservation(r,{...r,trustedRevision:false}),false);
    assert.equal(canReuseIndexedObservation(r,{...r,trustedRevision:true,sourceRevision:'rev2'}),false);
    assert.equal(canReuseIndexedObservation(r,{...r,trustedRevision:true,sourceIdentity:'different'}),false);
    await createLocalIndexCache(dir,'repo-a',key).clear();
    assert.equal(await createLocalIndexCache(dir,'repo-a',key).load(),null);
  }finally{key.fill(0);await rm(dir,{recursive:true,force:true});}
});
function mockGit(){
  const files=new Map(),requests=[];let version=0;
  const response=(status,data)=>({status,ok:status>=200&&status<300,json:async()=>data});
  const api=client('example/private','test-token-1234567890',async(url,options)=>{
    const suffix=new URL(url).pathname.split('/repos/example/private')[1];
    const method=options.method;requests.push({suffix,method});
    if(suffix==='')return response(200,{private:true,default_branch:'main'});
    const path=suffix.replace(/^\/contents\//,'');
    if(method==='GET'){
      const old=files.get(path);if(!old)return response(404,{});
      return response(200,{type:'file',encoding:'base64',sha:old.sha,size:Buffer.byteLength(old.text),content:Buffer.from(old.text).toString('base64')});
    }
    const body=JSON.parse(options.body),old=files.get(path);
    if((old?.sha||null)!==(body.sha||null))return response(409,{});
    const sha='revision-'+(++version);files.set(path,{sha,text:Buffer.from(body.content,'base64').toString()});
    return response(200,{content:{sha}});
  });
  return {api,requests,files};
}
test('indexed GitHub transport uses isolated immutable objects and CAS root',async()=>{
  const {api,requests,files}=mockGit(),salt=newIndexSalt(),key=await indexKey('long-test-password-123',salt);
  try{
    assert.equal(await api.readIndexRoot(),null);
    const root=await stageTotalIndex({},key,salt,api.putIndexObject);
    const saved=await api.publishIndexRoot(root,null);
    requests.length=0;
    assert.deepEqual(await api.readIndexRoot(),{sha:saved.sha,root});
    assert.ok(!requests.some(x=>x.suffix.includes('/objects/')));
    assert.equal((await api.publishIndexRoot(root,saved.sha)).unchanged,true);
    await assert.rejects(api.publishIndexRoot(root,null),/远端索引已变化/);
    const p='objects/'+root.root.slice(0,2)+'/'+root.root+'.enc';
    const old=files.get(p).text;
    assert.equal(await api.putIndexObject(root.root,old),false);
    await assert.rejects(api.putIndexObject(root.root,old+'x'),/拒绝覆盖/);
    await assert.rejects(api.publishIndexRoot({...root,root:'0'.repeat(64)},saved.sha),/缺失/);
    assert.equal((await api.readIndexRoot()).sha,saved.sha);
  }finally{key.fill(0);}
});
test('old repository is rejected by indexed entry, without modifying data',async()=>{
  const {api,files,requests}=mockGit();
  files.set('hanako-sync.v1.enc',{sha:'old',text:'legacy'});
  await assert.rejects(api.readIndexRoot(),/旧版备份/);
  assert.ok(requests.every(x=>x.method==='GET'));
});

test('project object transport isolates scoped paths and rejects traversal',async()=>{
  const {api,files,requests}=mockGit(),id='a'.repeat(64),scope='extensions/'+'b'.repeat(64)+'/indexes';
  assert.equal(await api.putIndexObject(id,'ciphertext',scope),true);
  assert.equal(await api.readIndexObject(id,scope),'ciphertext');
  assert.ok(files.has(scope+'/'+id.slice(0,2)+'/'+id+'.enc'));
  assert.equal(await api.putIndexObject(id,'ciphertext',scope),false);
  const before=requests.length;
  await assert.rejects(api.putIndexObject(id,'ciphertext','extensions/../objects'),/路径无效/);
  assert.equal(requests.length,before);
});
