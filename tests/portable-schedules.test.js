import test from 'node:test';
import assert from 'node:assert/strict';
import {projectScheduleStore,planDisabledScheduleRestore} from '../lib/portable-schedules.js';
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
