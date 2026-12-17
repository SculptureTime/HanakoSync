import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {client} from '../lib/github.js';
import {openIndexedRepository} from '../lib/indexed-repository.js';
import {emptyIndexedSnapshot,publishIndexedSnapshot,readIndexedSnapshot} from '../lib/indexed-snapshot.js';
const digest=s=>createHash('sha1').update(s).digest('hex');
const blob=s=>digest('blob '+Buffer.byteLength(s)+'\0'+s);
function mock(){
  const trees=new Map(),commits=new Map(),blobs=new Map(),requests=[];
  let head,branch='main',losePatch=false,interrupt=false,conflict=false,seq=0;
  const saveTree=files=>{
    const root={};
    for(const [path,content] of files){let node=root;const segments=path.split('/');for(const k of segments.slice(0,-1))node=node[k]??={};node[segments.at(-1)]=content;}
    function walk(node){const rows=Object.entries(node).sort(([a],[b])=>a.localeCompare(b)).map(([path,v])=>{
      if(typeof v==='string'){const sha=blob(v);blobs.set(sha,v);return {path,type:'blob',mode:'100644',sha};}
      return {path,type:'tree',mode:'040000',sha:walk(v)};
    });const sha=digest(JSON.stringify(rows));trees.set(sha,{sha,tree:rows,truncated:false});return sha;}
    return walk(root);
  };
  function files(tree,prefix='',out=new Map()){
    for(const row of trees.get(tree).tree){const p=prefix+row.path;if(row.type==='tree')files(row.sha,p+'/',out);else out.set(p,blobs.get(row.sha));}return out;
  }
  function saveCommit(tree,parents=[]){const sha=digest(JSON.stringify([tree,parents,seq++])),value={sha,tree:{sha:tree},parents:parents.map(sha=>({sha}))};commits.set(sha,value);return value;}
  head=saveCommit(saveTree(new Map([['README.md','test repository']]))).sha;
  const response=(status,body)=>({status,ok:status>=200&&status<300,json:async()=>body,headers:{get:()=>null}});
  const read=()=>files(commits.get(head).tree.sha);
  async function fetch(url,opt){
    const u=new URL(url),p=u.pathname.split('/repos/test/private')[1],method=opt.method,body=opt.body?JSON.parse(opt.body):null;requests.push({p,method,body});
    if(p==='')return response(200,{private:true,default_branch:branch});
    if(p.startsWith('/git/ref/heads/'))return response(200,{object:{type:'commit',sha:head}});
    if(p.startsWith('/git/commits/')&&method==='GET')return response(200,commits.get(p.split('/').at(-1)));
    if(p.startsWith('/git/trees/')&&method==='GET')return response(200,trees.get(p.split('/').at(-1)));
    if(p==='/git/trees'&&method==='POST'){
      if(interrupt){interrupt=false;throw Error('simulated interruption');}
      const next=files(body.base_tree);for(const x of body.tree){assert.equal(x.mode,'100644');assert.equal(x.type,'blob');assert.equal(typeof x.content,'string');assert.ok(!next.has(x.path));next.set(x.path,x.content);}
      return response(201,trees.get(saveTree(next)));
    }
    if(p==='/git/commits'&&method==='POST')return response(201,saveCommit(body.tree,body.parents));
    if(p.startsWith('/git/refs/heads/')&&method==='PATCH'){
      assert.equal(body.force,false);
      if(conflict){conflict=false;const next=read();next.set('unrelated.txt','another writer');head=saveCommit(saveTree(next),[head]).sha;}
      const commit=commits.get(body.sha);if(commit?.parents[0]?.sha!==head)return response(422,{});
      head=body.sha;if(losePatch){losePatch=false;throw Error('response lost after ref update');}
      return response(200,{object:{type:'commit',sha:head}});
    }
    if(p.startsWith('/contents/')){
      const path=p.slice('/contents/'.length),map=read(),old=map.get(path);
      if(method==='GET')return old===undefined?response(404,{}):response(200,{type:'file',encoding:'base64',sha:blob(old),size:Buffer.byteLength(old),content:Buffer.from(old).toString('base64')});
      assert.equal(path,'manifest.json','batch must not use per-object Contents PUT');
      assert.equal(body.branch,'main');if((old===undefined?null:blob(old))!==(body.sha||null))return response(409,{});
      const content=Buffer.from(body.content,'base64').toString('utf8');map.set(path,content);head=saveCommit(saveTree(map),[head]).sha;return response(200,{content:{sha:blob(content)}});
    }
    throw Error('unexpected '+method+' '+p);
  }
  return {api:client('test/private','test-token-123456789',fetch),requests,read,losePatch:()=>losePatch=true,interrupt:()=>interrupt=true,conflict:()=>conflict=true,switchBranch:()=>branch='other'};
}
const password='test-only-batch-password-123',salt='a'.repeat(32);
function fixture(){
  const s=emptyIndexedSnapshot();s.scope=['agents'];s.domainStatus.agents='complete';s.agents=Array.from({length:24},(_,i)=>({id:'a'+i,files:{'AGENTS.md':'rule '+i}}));return s;
}
test('production repository uses bounded Git Data batches, authenticates ref loss and publishes only one root',async()=>{
  const t=mock(),api={...t.api,initialIndexSalt:async()=>salt};
  t.losePatch();
  let repo=await openIndexedRepository(api,password);
  try{
    const result=await publishIndexedSnapshot(repo,fixture());assert.ok(result.metrics.batch.batches>0);assert.ok(result.metrics.batch.created>64);
    const patches=t.requests.filter(x=>x.method==='PATCH'),rootWrites=t.requests.filter(x=>x.method==='PUT');
    assert.equal(patches.length,result.metrics.batch.batches);assert.equal(rootWrites.length,1);assert.ok(patches.length<result.metrics.objectsUploaded/10);
    assert.ok(t.requests.filter(x=>x.p==='/git/trees'&&x.method==='POST').every(x=>x.body.tree.length<=64&&Buffer.byteLength(JSON.stringify(x.body))<2*1024*1024+2048));
    repo.close();repo=await openIndexedRepository(api,password);assert.equal((await readIndexedSnapshot(repo)).agents.length,24);
    const before=t.requests.filter(x=>x.method==='PATCH').length;
    assert.equal((await publishIndexedSnapshot(repo,fixture())).unchanged,true);assert.equal(t.requests.filter(x=>x.method==='PATCH').length,before);
    console.log('GIT_BATCH_PERFORMANCE',JSON.stringify({encryptedObjects:result.metrics.objectsUploaded,stagingCommits:patches.length,rootCommits:rootWrites.length,transport:api.indexMetrics()}));
  }finally{repo.close();}
});
test('batch commit failure or concurrent ref does not publish root; retry reuses staged objects',async()=>{
  const t=mock(),api={...t.api,initialIndexSalt:async()=>salt};
  const initial=await api.beginIndexBatch(null);
  for(let i=0;i<64;i++)await initial.putIndexObject(digest('a'+i).padEnd(64,'a'),'encrypted-'+i);
  await initial.finish();
  assert.equal(t.read().has('manifest.json'),false);const staged=t.read().size;
  let retry=await api.beginIndexBatch(null);
  for(let i=0;i<64;i++)assert.equal(await retry.putIndexObject(digest('a'+i).padEnd(64,'a'),'encrypted-'+i),false);
  await assert.rejects(retry.putIndexObject(digest('a0').padEnd(64,'a'),'different'),/冲突/);await retry.abort();
  assert.equal(t.read().size,staged);
  retry=await api.beginIndexBatch(null);await retry.putIndexObject('b'.repeat(64),'new');
  t.interrupt();await assert.rejects(retry.finish());await retry.abort();assert.equal(t.read().size,staged);
  retry=await api.beginIndexBatch(null);await retry.putPackageObject('c'.repeat(64),'package');
  t.conflict();await assert.rejects(retry.finish());await retry.abort();assert.equal(t.read().has('manifest.json'),false);assert.equal(t.read().get('unrelated.txt'),'another writer');assert.ok(![...t.read().keys()].some(x=>x.includes('c'.repeat(64))));
  retry=await api.beginIndexBatch(null);await retry.putPackageObject('c'.repeat(64),'package');await retry.finish();assert.ok([...t.read().keys()].some(x=>x.includes('c'.repeat(64))));
  retry=await api.beginIndexBatch(null);t.switchBranch();await assert.rejects(retry.finish(),/默认分支/);await retry.abort();
});
