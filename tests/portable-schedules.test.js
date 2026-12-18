import test from 'node:test';
import assert from 'node:assert/strict';
import {projectScheduleStore,planDisabledScheduleRestore,restoreScheduleStore} from '../lib/portable-schedules.js';
const scope={kind:'studio',id:'studio-a'};
const job={id:'job_1',schemaVersion:4,studioId:'studio-a',actorAgentId:'agent-a',type:'every',schedule:60000,label:'定时任务',prompt:'写日报',model:{id:'m',provider:'p'},enabled:true};
test('schedule definition excludes runtime cursors, history and grants',()=>{
  const a=projectScheduleStore({jobs:[{...job,lastRunAt:'old',nextRunAt:'next',authorization:{secret:'do-not-copy'},consecutiveErrors:3}]},scope);
  const b=projectScheduleStore({jobs:[{...job,lastRunAt:'new',nextRunAt:'later',consecutiveErrors:4}]},scope);
  assert.deepEqual(a,b);assert.equal(a.status,'complete');assert.equal(a.rows[0].sourceEnabled,true);
  assert.equal(a.rows[0].id,JSON.stringify(['studio','studio-a','job_1']));
  assert.equal(projectScheduleStore({jobs:[{...job,studioId:'studio-b'}]},{kind:'studio',id:'studio-b'}).rows[0].id===a.rows[0].id,false);
});
test('partial schedule stores never masquerade as authoritative empty stores',()=>{
  assert.equal(projectScheduleStore(null,scope).status,'partial');
  assert.equal(projectScheduleStore({jobs:[]},scope).status,'complete');
  const result=projectScheduleStore({jobs:[job,{...job,label:'duplicate'},{...job,id:'job_2',type:'every',schedule:1},{...job,id:'job_3',executor:{kind:'plugin_action'}}]},scope);
  assert.equal(result.status,'partial');assert.equal(result.rows.length,0);
  assert.deepEqual(result.issues.map(x=>x.reason),['duplicate-id','invalid-schedule','unsupported-executor']);
});
test('scope, context and future schema errors are conservative',()=>{
  const a=projectScheduleStore({jobs:[{...job,executionContext:{cwd:'C:/local',authorizedFolders:['secret-folder']}}]},scope);
  assert.equal(a.status,'partial');assert.equal(a.rows[0].contextRequired,true);
  assert.equal(JSON.stringify(a).includes('secret-folder'),false);
  assert.throws(()=>planDisabledScheduleRestore(a.rows[0],{targetScope:scope,actorAgentId:'agent-b'}),/manual-context/);
  for(const change of [{studioId:'other'},{schemaVersion:5},{prompt:'HANA-SECRET-test'},{trigger:{kind:'cron'}},{executor:{kind:'agent_session',agentId:'different'}}])assert.equal(projectScheduleStore({jobs:[{...job,...change}]},scope).status,'partial');
});
test('restore plan always disables jobs, requires explicit mapping and never backfills expired at jobs',()=>{
  const row=projectScheduleStore({jobs:[job]},scope).rows[0],targetScope={kind:'studio',id:'studio-b'};
  const plan=planDisabledScheduleRestore(row,{targetScope,actorAgentId:'agent-b'});
  assert.equal(plan.sourceEnabled,true);assert.equal(plan.definition.enabled,false);
  assert.equal(plan.definition.actorAgentId,'agent-b');assert.equal(plan.requiresHostConfirmation,true);
  assert.throws(()=>planDisabledScheduleRestore(row,{targetScope}),/target-agent/);
  const at=projectScheduleStore({jobs:[{...job,type:'at',schedule:'2026-01-01T00:00:00Z'}]},scope).rows[0];
  assert.throws(()=>planDisabledScheduleRestore(at,{targetScope,actorAgentId:'agent-b',now:Date.parse('2026-12-17T00:00:00Z')}),/expired-one-time/);
});

import {mergeSnapshots,replaceSelectedDomains,snapshotFingerprint} from '../lib/merge.js';
import {localInventory,validateSnapshot} from '../lib/core.js';
import {mockIndexedGithub} from './indexed-fixtures.js';
import {client} from '../lib/github.js';
import {withIndexedRepository,readIndexedSnapshot,indexedCatalog} from '../lib/indexed-snapshot.js';
const snapshot=(rows,status='complete')=>({version:2,createdAt:'2026-12-17T00:00:00Z',scope:['schedules'],domainStatus:{schedules:status},providers:[],schedules:rows});
test('schedule snapshots encrypt independent projects, support selection and never expose prompt in inventory',async()=>{
  const rows=projectScheduleStore({jobs:[job,{...job,id:'other',prompt:'private schedule body'}]},scope).rows,s=validateSnapshot(snapshot(rows));
  const h=mockIndexedGithub(),password='schedule-test-password';
  await h.seed(s,password);
  const back=await h.snapshot(password);assert.deepEqual(back.schedules,rows);
  await withIndexedRepository(client('owner/sync-repo','fake-token-123456789',h.fetch),password,async repo=>{
    const catalog=await indexedCatalog(repo,['schedules']);
    assert.equal(catalog.inventory.schedules.length,2);
    assert(!JSON.stringify(localInventory(s)).includes('private schedule body'));
    const selected=await readIndexedSnapshot(repo,{domains:['schedules'],selection:{items:{schedules:[rows[1].id]}}});
    assert.deepEqual(selected.schedules,[rows[0]]);
  });
  assert([...h.files.keys()].some(x=>x.startsWith('schedules/')));
  assert.notEqual(snapshotFingerprint(s),snapshotFingerprint(snapshot([rows[0]])));
});
test('partial schedule observations preserve prior cloud definitions and ordinary sync never writes local tasks',()=>{
  const rows=projectScheduleStore({jobs:[job,{...job,id:'second'}]},scope).rows;
  const remote=snapshot([rows[0]]),local=snapshot([{...rows[0],prompt:'changed'},rows[1]],'partial');
  const replaced=replaceSelectedDomains(local,remote,['schedules']);
  assert.deepEqual(replaced.snapshot.schedules,rows);
  const base=snapshot([rows[0]]),newRemote=snapshot([{...rows[0],prompt:'cloud change'}]);
  const merged=mergeSnapshots(base,base,newRemote,{strategy:'remote'});
  assert(!merged.localWritableDomains.includes('schedules'));assert.deepEqual(merged.localTarget.schedules,base.schedules);
});

import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createIndexedAppService} from '../lib/indexed-app.js';
import {indexedFixture} from './indexed-fixtures.js';
test('manual schedule definition can be retrieved from authenticated offline history without network',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'hs-manual-cron-')),password='schedule-test-password';
  const rows=projectScheduleStore({jobs:[job,{...job,id:'second'}]},scope).rows;
  const service=createIndexedAppService({dataDir:dir,github:()=>{throw Error('unexpected network');}});
  try{
    const envelope=await indexedFixture(snapshot(rows),password);
    const source=await service.inventory(envelope,password);
    const original=await service.scheduleDefinition(source.envelope,password,rows[0].id);
    assert.deepEqual(original,rows[0]);
    await assert.rejects(service.scheduleDefinition(source.envelope,password,'unknown'));
    await assert.rejects(service.scheduleDefinition(source.envelope,'bad-password-value',rows[0].id));
    assert.equal(planDisabledScheduleRestore(original,{targetScope:scope,actorAgentId:'agent-b'}).definition.enabled,false);
  }finally{await service.clear();await rm(dir,{recursive:true,force:true});}
});

 test('automatic schedule restore updates selected jobs, leaves unrelated tasks intact, imports disabled and is idempotent',()=>{
  const old={jobs:[{...job,label:'old',configRevision:7,executionContext:{cwd:'D:/target'},lastRunAt:'old'},{...job,id:'keep',label:'local-only',enabled:true}],nextNum:1,storeRevision:5};
  const row=projectScheduleStore({jobs:[{...job,prompt:'new prompt',label:'new',executionContext:{cwd:'C:/source'}}]},scope).rows[0];
  const result=restoreScheduleStore(old,[row],scope,{now:Date.parse('2026-12-18T00:00:00Z')});
  assert.equal(result.restored.length,1);const restored=result.document.jobs[0];
  assert.equal(restored.prompt,'new prompt');assert.equal(restored.enabled,false);assert.equal(restored.configRevision,8);assert.equal(restored.lastRunAt,null);assert.deepEqual(restored.executionContext,{cwd:'D:/target'});
  assert.deepEqual(result.document.jobs[1],old.jobs[1]);assert.equal(result.document.storeRevision,6);
  assert.equal(restoreScheduleStore(result.document,[row],scope).restored.length,0);
  assert.throws(()=>restoreScheduleStore(old,[{...row,id:'bad'}],scope));
  const merged=mergeSnapshots(snapshot([projectScheduleStore({jobs:[job]},scope).rows[0]]),snapshot([projectScheduleStore({jobs:[job]},scope).rows[0]]),snapshot([row]),{strategy:'remote',restoreMerge:true});
  assert(merged.localWritableDomains.includes('schedules'));
});
