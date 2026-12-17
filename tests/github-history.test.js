import test from 'node:test';
import assert from 'node:assert/strict';
import {client} from '../lib/github.js';
import {emptyIndexedSnapshot,publishIndexedSnapshot} from '../lib/indexed-snapshot.js';
import {openIndexedRepository} from '../lib/indexed-repository.js';
import {createIndexedAppService} from '../lib/indexed-app.js';
const pw='test-only-history-password-123',commit='a'.repeat(40);
test('cloud history restores the pinned commit without reading current objects or writing GitHub',async()=>{
  const objects=new Map();let root=null;
  const api={readIndexRoot:async()=>root,putIndexObject:async(id,text,scope)=>{objects.set((scope||'objects')+'/'+id.slice(0,2)+'/'+id+'.enc',text);return true;},readIndexObject:async(id,scope)=>objects.get((scope||'objects')+'/'+id.slice(0,2)+'/'+id+'.enc'),publishIndexRoot:async value=>{root={sha:'old',root:value};return {sha:'old'};}};
  const repo=await openIndexedRepository(api,pw);
  try{
    const snap=emptyIndexedSnapshot();snap.scope=['agents'];snap.domainStatus.agents='complete';snap.agents=[{id:'a',files:{'AGENTS.md':'old committed body'}}];await publishIndexedSnapshot(repo,snap);
  }finally{repo.close();}
  objects.set('manifest.json',JSON.stringify(root.root));
  const requests=[];
  const fetch=async(url,opt)=>{
    const u=new URL(url),p=u.pathname.split('/repos/owner/private')[1];requests.push({p,ref:u.searchParams.get('ref'),method:opt.method});assert.equal(opt.method,'GET');
    if(p==='')return Response.json({private:true,default_branch:'main'});
    if(p==='/commits'){assert.equal(u.searchParams.get('path'),'manifest.json');return Response.json([{sha:commit,commit:{committer:{date:'2026-12-17T00:00:00Z'}}}]);}
    if(p.startsWith('/contents/')){
      assert.equal(u.searchParams.get('ref'),commit);const v=objects.get(p.slice(10));if(v===undefined)return new Response(null,{status:404});
      return Response.json({type:'file',encoding:'base64',sha:'old',size:Buffer.byteLength(v),content:Buffer.from(v).toString('base64')});
    }
    throw Error('unexpected route');
  };
  const b={repo:'owner/private',token:'test-token-123456789',password:pw,historyCommit:commit};
  const service=createIndexedAppService({github:v=>client(v.repo,v.token,fetch),dataDir:null});
  const history=await service.cloudHistory(b);assert.equal(history.items[0].id,commit);
  const old=await service.cloudAt(b);
  assert.equal((await service.read(old,pw)).agents[0].files['AGENTS.md'],'old committed body');
  assert.ok(requests.filter(x=>x.p.startsWith('/contents/')).every(x=>x.ref===commit));
  await assert.rejects(service.cloudAt({...b,historyCommit:'../main'}));
  await service.clear();
});
