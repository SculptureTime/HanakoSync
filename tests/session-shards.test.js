import test from 'node:test';
import assert from 'node:assert/strict';
import {seal,openSnapshot} from '../lib/core.js';
import {client} from '../lib/github.js';
import {collectHostDomains} from '../lib/host-store.js';
const password='test-only-password-123456';
const snapshot=(n=0)=>({version:2,createdAt:'2026-12-15T00:00:00Z',scope:['sessions'],domainStatus:{sessions:'complete'},providers:[],sessions:Array.from({length:24},(_,i)=>({id:'private-session-'+i,meta:{leafId:'m'},messages:[{id:'m',content:'private text '+i+(i===0?n:'')}],files:{}}))});
test('v3 shards roundtrip, reuse unchanged ciphertext, tamper and password failure',async()=>{
  const a=snapshot(),e=await seal(a,password,{shardSessions:true});
  assert(!e.includes('private-session-'));assert(!e.includes('private text'));
  assert.deepEqual(await openSnapshot(e,password),a);
  const b=snapshot(1),f=await seal(b,password,{shardSessions:true,previousEnvelope:e});
  const x=JSON.parse(e),y=JSON.parse(f);
  const common=x.root.refs.filter(id=>y.root.refs.includes(id));
  assert(common.length>0);assert(common.length<x.root.refs.length);
  for(const id of common)assert.equal(x.chunks[id],y.chunks[id]);
  assert.deepEqual(await openSnapshot(f,password),b);
  await assert.rejects(openSnapshot(f,'wrong-password-123456'));
  const id=y.root.refs[0];delete y.chunks[id];await assert.rejects(openSnapshot(JSON.stringify(y),password));
});
test('GitHub publishes immutable shards before root; unchanged shards not uploaded; missing shard fails',async()=>{
  let seq=0;const files=new Map(),puts=[];
  const fetch=async(url,opt)=>{
    const path=url.split('/contents/')[1];if(!path)return Response.json({private:true,default_branch:'main'});
    const old=files.get(path);
    if(opt.method==='PUT'){
      const body=JSON.parse(opt.body);if((body.sha??null)!==(old?.sha??null))return new Response(null,{status:409});
      const sha='sha-'+(++seq);files.set(path,{sha,content:body.content});puts.push(path);return Response.json({content:{sha}});
    }
    return old?Response.json({...old,type:'file',encoding:'base64',size:Buffer.from(old.content,'base64').length}):new Response(null,{status:404});
  };
  const gh=client('owner/private','fake-token-123456789',fetch);
  const a=await seal(snapshot(),password,{shardSessions:true});
  const first=await gh.write(a,null);
  assert.equal(puts.at(-1),'hanako-sync.v1.enc');
  assert.deepEqual(await openSnapshot((await gh.read()).envelope,password),snapshot());
  const b=await seal(snapshot(1),password,{shardSessions:true,previousEnvelope:a});
  const prev=puts.length;await gh.write(b,first.sha);
  assert(puts.length-prev<prev);
  await assert.rejects(gh.write(a,first.sha),/变化/);
  const root=JSON.parse(Buffer.from(files.get('hanako-sync.v1.enc').content,'base64').toString());
  files.delete('hanako-sync-shards/'+root.refs[0]+'.enc');await assert.rejects(gh.read(),/缺失/);
});
test('session collection never treats list timestamps as a trusted content revision',async()=>{
  let calls=0,stamp='2026-12-15T00:00:00Z',message='first';const cache=new Map();
  const ctx={sessions:{list:async()=>({sessions:[{id:'a',updatedAt:stamp},{id:'b'}]}),entries:async()=>{calls++;return {entries:[{id:'m',type:'message',content:message}],leafId:'m'};}}};
  await collectHostDomains(ctx,null,['sessions'],{sessionCache:cache});assert.equal(calls,2);
  message='edited without updatedAt';const second=await collectHostDomains(ctx,null,['sessions'],{sessionCache:cache});assert.equal(calls,4);assert.equal(second.domainDiagnostics.sessions.reused,0);assert.equal(second.sessions[0].messages[0].content,message);
  stamp='2026-12-15T01:00:00Z';await collectHostDomains(ctx,null,['sessions'],{sessionCache:cache});assert.equal(calls,6);
});

test('orphan shards after interrupted upload cannot block a fresh retry',async()=>{
  const initial=await seal(snapshot(),password,{shardSessions:true});
  const a=JSON.parse(initial);
  const one=JSON.parse(await seal(snapshot(1),password,{shardSessions:true,previousEnvelope:initial}));
  const two=JSON.parse(await seal(snapshot(1),password,{shardSessions:true,previousEnvelope:initial}));
  const freshOne=one.root.refs.filter(id=>!a.root.refs.includes(id));
  const freshTwo=two.root.refs.filter(id=>!a.root.refs.includes(id));
  assert(freshOne.length>0);assert(freshTwo.length>0);
  assert(freshOne.every(id=>!freshTwo.includes(id)));
  assert.deepEqual(await openSnapshot(JSON.stringify(two),password),snapshot(1));
});

test('shards support raw snapshots over the old 8 MiB limit and preserve UTF-8 boundaries',async()=>{
  const s=snapshot();
  s.sessions[0].messages=[{id:'huge',content:'中文🙂abc'.repeat(900000)}];
  assert(Buffer.byteLength(JSON.stringify(s))>8*1024*1024);
  await assert.rejects(seal(s,password),/快照过大/);
  const encrypted=await seal(s,password,{shardSessions:true});
  assert.deepEqual(await openSnapshot(encrypted,password),s);
});
test('failed shard upload leaves the prior root intact, and a retry publishes a complete root',async()=>{
  let seq=0,fail=false;const files=new Map();
  const fetch=async(url,opt)=>{
    const path=url.split('/contents/')[1];if(!path)return Response.json({private:true,default_branch:'main'});
    const old=files.get(path);
    if(opt.method==='PUT'){
      if(fail&&path==='hanako-sync.v1.enc')return new Response(null,{status:503});
      const body=JSON.parse(opt.body);if((body.sha??null)!==(old?.sha??null))return new Response(null,{status:409});
      const sha='sha-'+(++seq);files.set(path,{sha,content:body.content});return Response.json({content:{sha}});
    }
    return old?Response.json({...old,type:'file',encoding:'base64',size:Buffer.from(old.content,'base64').length}):new Response(null,{status:404});
  };
  const gh=client('owner/private','fake-token-123456789',fetch);
  const initial=await seal(snapshot(),password,{shardSessions:true});const first=await gh.write(initial,null);
  fail=true;await assert.rejects(gh.write(await seal(snapshot(1),password,{shardSessions:true,previousEnvelope:initial}),first.sha));
  assert.equal((await gh.read()).sha,first.sha);
  assert.deepEqual(await openSnapshot((await gh.read()).envelope,password),snapshot());
  fail=false;const retry=await seal(snapshot(1),password,{shardSessions:true,previousEnvelope:initial});
  const next=await gh.write(retry,first.sha);assert.notEqual(next.sha,first.sha);
  assert.deepEqual(await openSnapshot((await gh.read()).envelope,password),snapshot(1));
});
