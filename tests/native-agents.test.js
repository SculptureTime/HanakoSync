import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {planFileRestore,planNativeAgentSync} from '../lib/merge.js';
import {applySnapshotToHost,restoreFromEncryptedBackup,createEncryptedBackupStore,createSyncJournal,TX_STATES} from '../lib/host-store.js';
import {nativeAgentConfigFields} from '../lib/native-agents.js';
import {apply} from '../index.js';
import {seal} from '../lib/core.js';
const make=(n)=>({version:2,createdAt:'2026-12-15T00:00:00Z',scope:['agents'],domainStatus:{agents:'complete'},providers:[],agents:[{id:'a',config:{memory:{token_budget:n}},files:{}}]});
test('native config-only restore appears in plan and respects priority and selection',()=>{
  const options={domains:['agents'],nativeConfig:true,mode:'merge'};
  const local=make(100),remote=make(200);
  const preferLocal=planFileRestore(local,remote,{...options,strategy:'local'});
  assert.equal(preferLocal.nativeAgentChanges.length,0);
  const plan=planFileRestore(local,remote,{...options,strategy:'remote'});
  assert.equal(plan.items.length,1);assert.deepEqual(plan.changedDomains,['agents']);
  assert.deepEqual(plan.nativeAgentChanges,[{id:'a',before:{memory:{token_budget:100}},after:{memory:{token_budget:200}}}]);
  assert.deepEqual(planFileRestore(local,remote,{...options,strategy:'remote',selection:{items:{agents:['a']}}}).nativeAgentChanges,[]);
  remote.agents[0].files['config.yaml']='memory: test';
  const filePlan=planFileRestore(local,remote,{...options,strategy:'remote'});
  assert.equal(filePlan.nativeAgentChanges.length,0);
});
test('native config is restricted to reversible portable sections',()=>{
  assert.deepEqual(nativeAgentConfigFields({memory:{token_budget:100},plugin:{enabled:false},token:'secret'},{memory:{token_budget:200,extra:true},plugin:{enabled:true},token:'other',newField:1}),[]);
});
test('native restore prefers SDK before runtime, verifies and restores encrypted history',async()=>{
  const root=await mkdtemp(join(tmpdir(),'hanako-native-agent-'));
  try{
    const dataDir=root,hostHome=join(root,'missing');let value=100,calls=0;
    const ctx={dataDir,agents:{list:async()=>({agents:[{id:'a'}]}),config:async()=>({config:{memory:{token_budget:value}}}),updateConfig:async({partial})=>{calls++;value=partial.memory.token_budget;return {ok:true};}},runtime:{start:async()=>{throw Error('runtime write must not run');}}};
    const changes=planFileRestore(make(100),make(200),{domains:['agents'],nativeConfig:true}).nativeAgentChanges;
    const result=await applySnapshotToHost(ctx,make(200),{hostHome,dataDir,domains:['agents'],nativeAgentChanges:changes});
    assert.equal(value,200);assert.equal(calls,1);assert.equal(result.restartRecommended,false);assert.equal(result.sdkVerified,true);
    const backup=await createEncryptedBackupStore(dataDir).load(result.backupId);
    assert.deepEqual(backup.nativeAgents,changes);
    assert(!(await readFile(join(dataDir,'sync-journal.json'),'utf8')).includes('token_budget'));
    await restoreFromEncryptedBackup({ctx,dataDir,backupId:result.backupId,hostHome});
    assert.equal(value,100);
    await assert.rejects(applySnapshotToHost(ctx,make(200),{hostHome,dataDir,domains:['agents','skills'],nativeAgentChanges:changes}),/分开确认/);
  }finally{await rm(root,{recursive:true,force:true});}
});
test('native failure compensates, and private agents are rejected before mutation',async()=>{
  const root=await mkdtemp(join(tmpdir(),'hanako-native-comp-'));
  try{
    let value=100,priv=false,calls=0;
    const ctx={dataDir:root,agents:{list:async()=>({agents:[{id:'a',visibility:priv?'plugin_private':'user'}]}),config:async()=>({config:{memory:{token_budget:value}}}),updateConfig:async({partial})=>{calls++;value=partial.memory.token_budget===200?199:partial.memory.token_budget;return {ok:true};}}};
    const changes=planFileRestore(make(100),make(200),{domains:['agents'],nativeConfig:true}).nativeAgentChanges;
    const opts={hostHome:join(root,'missing'),dataDir:root,domains:['agents'],nativeAgentChanges:changes};
    await assert.rejects(applySnapshotToHost(ctx,make(200),opts),/回读校验不一致/);
    assert.equal(value,100);assert.equal((await createSyncJournal(root).read()).state,TX_STATES.ROLLED_BACK);
    priv=true;const prev=calls;await assert.rejects(applySnapshotToHost(ctx,make(200),opts),/普通用户助手/);assert.equal(calls,prev);
  }finally{await rm(root,{recursive:true,force:true});}
});

test('explicit offline restore RPC routes config-only change through SDK and reports live success',async()=>{
  const root=await mkdtemp(join(tmpdir(),'hanako-native-rpc-'));
  try{
    let value=100;const routes={};
    await apply({dataDir:root,agents:{list:async()=>({agents:[{id:'a'}]}),config:async()=>({config:{memory:{token_budget:value}}}),updateConfig:async({partial})=>{value=partial.memory.token_budget;return {ok:true};}},routes:{register:async fn=>fn({get:(p,h)=>{routes[p]=h;},post:(p,h)=>{routes[p]=h;}})}});
    const rpc=(method,params)=>routes['/rpc']({req:{json:async()=>({method,params})},json:x=>x});
    const password='test-only-password-123456';
    const envelope=await seal(make(200),password);
    const preview=await rpc('restore.preview',{source:'offline',envelope,password,mode:'remote',domains:['agents'],hostHome:join(root,'missing')});
    assert.equal(preview.ok,true);assert.equal(preview.hostCompatible,true);
    assert(preview.items.some(x=>x.id==='restore-agent-config:'+JSON.stringify(['a','memory'])));
    const report=await rpc('restore.commit',{planId:preview.planId,decisions:{}});
    assert.equal(report.ok,true);assert.equal(report.report.effectMode,'LIVE');assert.equal(value,200);
  }finally{await rm(root,{recursive:true,force:true});}
});


test('native profile update uses documented request fields, verifies and rolls back',async()=>{
  const root=await mkdtemp(join(tmpdir(),'hanako-native-profile-'));
  try{
    const profile={name:'Before',yuan:'yuan-a',memoryPolicy:{enabled:false},toolPolicy:{disabled:['one']},identity:'local identity'};
    const local=make(100),remote=make(100);local.agents[0].profile=structuredClone(profile);remote.agents[0].profile={...structuredClone(profile),name:'After',yuan:'yuan-b',memoryPolicy:{enabled:true},toolPolicy:{disabled:['two']},identity:'remote identity'};
    const plan=planFileRestore(local,remote,{domains:['agents'],nativeProfile:true});
    assert.equal(plan.nativeAgentChanges.length,1);assert.equal(plan.items.length,4);assert(plan.nativeBlocked.length);
    const calls=[];
    const ctx={dataDir:root,agents:{list:async()=>({agents:[{id:'a'}]}),profile:async()=>({profile:structuredClone(profile)}),update:async({agentId,scope,...patch})=>{assert.equal(agentId,'a');assert.equal(scope,'all');calls.push(patch);Object.assign(profile,structuredClone(patch));return {ok:true};}}};
    const res=await applySnapshotToHost(ctx,remote,{hostHome:join(root,'missing'),dataDir:root,domains:['agents'],nativeAgentChanges:plan.nativeAgentChanges});
    assert.deepEqual(res.sdkApplied,['agent:update:a']);assert.equal(profile.name,'After');assert.equal(profile.identity,'local identity');
    assert.deepEqual(calls[0],{name:'After',yuan:'yuan-b',memoryPolicy:{enabled:true},toolPolicy:{disabled:['two']}});
    await restoreFromEncryptedBackup({ctx,dataDir:root,backupId:res.backupId,hostHome:join(root,'missing')});
    assert.deepEqual(profile,local.agents[0].profile);
  }finally{await rm(root,{recursive:true,force:true});}
});
test('profile write partial failure is compensated and verified',async()=>{
  const root=await mkdtemp(join(tmpdir(),'hanako-native-profile-fail-'));
  try{
    const local=make(1),remote=make(1);local.agents[0].profile={name:'Before'};remote.agents[0].profile={name:'After'};
    const plan=planFileRestore(local,remote,{domains:['agents'],nativeProfile:true});
    let name='Before';
    const ctx={dataDir:root,agents:{list:async()=>({agents:[{id:'a'}]}),profile:async()=>({profile:{name}}),update:async p=>{name=p.name==='After'?'Wrong':p.name;return {ok:true};}}};
    await assert.rejects(applySnapshotToHost(ctx,remote,{hostHome:join(root,'missing'),dataDir:root,domains:['agents'],nativeAgentChanges:plan.nativeAgentChanges}),/回读校验不一致/);
    assert.equal(name,'Before');assert.equal((await createSyncJournal(root).read()).state,TX_STATES.ROLLED_BACK);
  }finally{await rm(root,{recursive:true,force:true});}
});
test('resolved three-way target routes native-only change, detects mixed and incomplete plans',()=>{
  const local=make(1),remote=make(2),caps={nativeConfigLive:true,nativeProfileLive:true};
  const p=planNativeAgentSync(local,remote,caps,['agents']);
  assert.equal(p.mixed,false);assert.equal(p.blocked,false);assert.deepEqual(p.changes[0].after,{memory:{token_budget:2}});
  assert.equal(planNativeAgentSync(local,remote,caps,['agents','providers']).mixed,true);
  remote.domainStatus.agents='partial';
  assert.equal(planNativeAgentSync(local,remote,caps,['agents']).blocked,true);
  remote.domainStatus.agents='complete';
  remote.agents[0].files['AGENTS.md']='new prompt';
  const mixed=planNativeAgentSync(local,remote,caps,['agents']);
  assert.equal(mixed.mixed,true);assert.equal(mixed.mixedEligible,true);
  assert.deepEqual(mixed.fileTarget[0].files,{'AGENTS.md':'new prompt'});
  local.agents[0].files['description.md']='local';
  assert.equal(planNativeAgentSync(local,remote,caps,['agents']).mixedEligible,false);
});
test('sync preview and commit route profile/config-only change through encrypted native backup',async()=>{
  const root=await mkdtemp(join(tmpdir(),'hanako-native-sync-'));
  try{
    let value=100,name='Before',writes=0;const routes={};
    const remote=make(200);remote.agents[0].profile={name:'After'};
    const password='test-only-password-123456',envelope=await seal(remote,password);
    const state={sha:'sha-1',content:Buffer.from(envelope).toString('base64')};
    const fetch=async(url,opt)=>{
      if(!url.includes('/contents/'))return Response.json({private:true,default_branch:'main'});
      if(opt.method==='PUT'){const body=JSON.parse(opt.body);assert.equal(body.sha,state.sha);state.sha='sha-2';state.content=body.content;return Response.json({content:{sha:state.sha}});}
      return Response.json({sha:state.sha,type:'file',encoding:'base64',content:state.content,size:state.content.length});
    };
    await apply({dataDir:root,network:{fetch},agents:{list:async()=>({agents:[{id:'a'}]}),config:async()=>({config:{memory:{token_budget:value}}}),profile:async()=>({profile:{name}}),updateConfig:async({partial})=>{writes++;value=partial.memory.token_budget;return {ok:true};},update:async(p)=>{writes++;name=p.name;return {ok:true};}},routes:{register:async fn=>fn({get:(p,h)=>{routes[p]=h;},post:(p,h)=>{routes[p]=h;}})}});
    const rpc=(method,params)=>routes['/rpc']({req:{json:async()=>({method,params})},json:x=>x});
    const preview=await rpc('sync.preview',{repo:'owner/sync-repo',token:'fake-token-123456789',password,domains:['agents'],strategy:'remote',hostHome:join(root,'missing')});
    assert.equal(preview.ok,true,JSON.stringify(preview));assert.equal(preview.hostCompatible,true,JSON.stringify(preview));assert.equal(writes,0);
    const res=await rpc('sync.commit',{planId:preview.planId,decisions:{}});
    assert.equal(res.ok,true,JSON.stringify(res));assert.equal(res.restoreReport.effectMode,'LIVE');assert.equal(value,200);assert.equal(name,'After');assert.equal(writes,2);
    const backup=await createEncryptedBackupStore(root).load(res.restoreReport.backupId);
    assert.equal(backup.nativeAgents[0].profileBefore.name,'Before');
  }finally{await rm(root,{recursive:true,force:true});}
});

test('documented model binding IDs are portable but agent identity and credential fields are not',()=>{
  const before={models:{chat:{id:'model-a',provider:'openai',temperature:0.1},utility:{id:'util-a',provider:'local'},embedding:{id:'emb-a',provider:'local'}},memory:{id:'identity'},search:{api_keys:{tavily:'local-only'}}};
  const after={models:{chat:{id:'model-b',provider:'deepseek',temperature:0.5},utility:{id:'util-b',provider:'local'},embedding:{id:'emb-b',provider:'local'}},memory:{id:'changed'},search:{api_keys:{tavily:'remote-only'}}};
  assert.deepEqual(nativeAgentConfigFields(before,after),['models']);
  assert.deepEqual(nativeAgentConfigFields({models:{unknown:{id:'a'}}},{models:{unknown:{id:'b'}}}),[]);
  assert.deepEqual(nativeAgentConfigFields({models:{chat:{id:'a',provider:'p'}}},{models:{chat:{id:'b',provider:'p',temperature:0.4}}}),[]);
  assert.deepEqual(nativeAgentConfigFields({models:{chat:{id:'a',apiKey:'x'}}},{models:{chat:{id:'b',apiKey:'y'}}}),[]);
  assert.deepEqual(nativeAgentConfigFields({models:{chat:{id:'a'}}},{models:{chat:{id:'HANA-SECRET-1.ciphertext'}}}),[]);
});
test('model binding restore verifies SDK payload and rollback without touching other sections',async()=>{
  const root=await mkdtemp(join(tmpdir(),'hanako-native-model-'));
  try{
    const local=make(100),remote=make(100);
    const oldModels={chat:{id:'gpt-5',provider:'openai',temperature:0.2},utility:{id:'util',provider:'local'},embedding:{id:'embed',provider:'local'}};
    const newModels={...structuredClone(oldModels),chat:{id:'deepseek-chat',provider:'deepseek',temperature:0.7}};
    local.agents[0].config.models=oldModels;remote.agents[0].config.models=newModels;
    const plan=planFileRestore(local,remote,{domains:['agents'],nativeConfig:true});
    assert.equal(plan.nativeBlocked.length,0);assert.deepEqual(plan.nativeAgentChanges,[{id:'a',before:{models:oldModels},after:{models:newModels}}]);
    let live={models:structuredClone(oldModels),memory:{token_budget:100},bridge:{telegram:{token:'local-only'}}},calls=[];
    const ctx={dataDir:root,agents:{list:async()=>({agents:[{id:'a'}]}),config:async()=>({config:{models:structuredClone(live.models),memory:live.memory}}),updateConfig:async({partial})=>{calls.push(structuredClone(partial));Object.assign(live,structuredClone(partial));return {ok:true};}}};
    const res=await applySnapshotToHost(ctx,remote,{hostHome:join(root,'missing'),dataDir:root,domains:['agents'],nativeAgentChanges:plan.nativeAgentChanges});
    assert.deepEqual(live.models,newModels);assert.deepEqual(calls[0],{models:newModels});assert.equal(live.bridge.telegram.token,'local-only');
    await restoreFromEncryptedBackup({ctx,dataDir:root,backupId:res.backupId,hostHome:join(root,'missing')});
    assert.deepEqual(live.models,oldModels);assert.equal(live.bridge.telegram.token,'local-only');
  }finally{await rm(root,{recursive:true,force:true});}
});
