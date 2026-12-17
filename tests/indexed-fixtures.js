// V4 test fixtures use actual encryption and repository logic. The mock is
// path-aware and enforces immutable objects, independent SHA CAS and lost PUT.
import assert from 'node:assert/strict';
import {openIndexedRepository} from '../lib/indexed-repository.js';
import {publishIndexedSnapshot,readIndexedSnapshot,withIndexedRepository} from '../lib/indexed-snapshot.js';
import {client} from '../lib/github.js';
import {OFFLINE_INDEX_MAGIC} from '../lib/indexed-offline.js';

export async function indexedFixture(snapshot,password){
  let root=null;const records=new Map();
  const path=(id,scope)=>(scope||'objects')+'/'+id;
  const transport={
    readIndexRoot:async()=>root,
    readIndexObject:async(id,scope)=>{const x=records.get(path(id,scope));if(!x)throw Error('missing');return x.text;},
    putIndexObject:async(id,text,scope)=>{const k=path(id,scope);if(records.has(k)){assert.equal(records.get(k).text,text);return false;}records.set(k,{kind:'index',id,...(scope===undefined?{}:{scope}),text});return true;},
    publishIndexRoot:async(value,sha)=>{assert.equal(sha,root?.sha||null);root={root:value,sha:'fixture'};return {sha:root.sha};}
  };
  const repo=await openIndexedRepository(transport,password);
  try{await publishIndexedSnapshot(repo,snapshot);assert.ok(root);return OFFLINE_INDEX_MAGIC+'\n'+JSON.stringify(root.root)+'\n'+[...records.values()].map(x=>JSON.stringify(x)).join('\n')+'\n';}
  finally{repo.close();}
}
export function mockIndexedGithub(){
  const files=new Map(),requests=[],state={puts:0,rootPuts:0,failNextPutWithCommit:false};
  Object.defineProperty(state,'sha',{get:()=>files.get('manifest.json')?.sha||null,set:value=>{assert.ok(files.has('manifest.json'));files.get('manifest.json').sha=value;}});
  let seq=0;
  async function fetch(url,opt){
    if(url.includes('/git/'))return new Response(null,{status:404}); // Explicit Contents-only test transport.
    if(!url.includes('/contents/'))return Response.json({private:true,default_branch:'main'});
    const path=new URL(url).pathname.split('/contents/')[1],prior=files.get(path);
    requests.push({path,method:opt.method});
    if(opt.method==='PUT'){
      const body=JSON.parse(opt.body);
      if((body.sha??null)!==(prior?.sha??null))return new Response(null,{status:409});
      state.puts++;
      const isRoot=path==='manifest.json',sha=isRoot?'sha-'+(++state.rootPuts):'object-'+(++seq);
      files.set(path,{sha,text:Buffer.from(body.content,'base64').toString('utf8')});
      if(isRoot&&state.failNextPutWithCommit){state.failNextPutWithCommit=false;throw Error('network timeout after root commit');}
      return Response.json({content:{sha}});
    }
    return prior?Response.json({sha:prior.sha,type:'file',encoding:'base64',content:Buffer.from(prior.text).toString('base64'),size:Buffer.byteLength(prior.text)}):new Response(null,{status:404});
  }
  function seedEnvelope(envelope,sha='sha-seeded'){
    const lines=envelope.trimEnd().split('\n');assert.equal(lines[0],OFFLINE_INDEX_MAGIC);
    files.clear();files.set('manifest.json',{sha,text:lines[1]});
    for(const line of lines.slice(2)){
      const x=JSON.parse(line);if(x.kind==='index')files.set((x.scope||'objects')+'/'+x.id.slice(0,2)+'/'+x.id+'.enc',{sha:'fixture-'+(++seq),text:x.text});
    }
  }
  async function seed(snapshot,password,sha){seedEnvelope(await indexedFixture(snapshot,password),sha);}
  async function snapshot(password){return withIndexedRepository(client('owner/sync-repo','fake-token-123456789',fetch),password,r=>readIndexedSnapshot(r));}
  return {state,files,requests,fetch,seed,seedEnvelope,snapshot};
}
