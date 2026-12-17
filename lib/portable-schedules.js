// Portable schedule definitions only. No filesystem, host mutation or job execution.
// Contract: OpenHanako v1.6.60-beta lib/desk/cron-store.ts and automation-normalizer.ts.
const record=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const validId=x=>typeof x==='string'&&x.length>0&&x.length<=512&&!/[\x00-\x1f\x7f]/.test(x)&&x.trim()===x;
function scheduleValue(job){
  if(job.type==='every'&&Number.isSafeInteger(job.schedule)&&job.schedule>=60000)return job.schedule;
  if(job.type==='at'&&typeof job.schedule==='string'&&/^\d{4}-\d\d-\d\dT/.test(job.schedule)&&/(?:Z|[+-]\d\d:\d\d)$/i.test(job.schedule)&&Number.isFinite(Date.parse(job.schedule)))return job.schedule;
  if(job.type==='cron'&&typeof job.schedule==='string'&&job.schedule.trim()&&job.schedule.length<=512&&!/[\r\n\0]/.test(job.schedule))return job.schedule;
  throw Error('invalid-schedule');
}

function portableModel(value){
  if(value===undefined||value===null||value==='')return '';
  if(validId(value))return value;
  if(record(value)&&validId(value.id)&&validId(value.provider)&&Object.keys(value).every(k=>['id','provider'].includes(k)))return {id:value.id,provider:value.provider};
  throw Error('invalid-model');
}

function projectScheduleStore(document,scope){
  if(!record(scope)||!['studio','agent'].includes(scope.kind)||!validId(scope.id))throw Error('invalid-schedule-scope');
  if(!record(document)||!Array.isArray(document.jobs))return {status:'partial',rows:[],issues:[{reason:'invalid-store'}]};
  const counts=new Map();
  for(const job of document.jobs)if(record(job)&&validId(job.id))counts.set(job.id,(counts.get(job.id)||0)+1);
  const rows=[],issues=[],seen=new Set();
  for(const job of document.jobs){
    const id=record(job)&&validId(job.id)?job.id:null;
    if(id&&seen.has(id))continue;
    if(id)seen.add(id);
    try{
      if(!id)throw Error('invalid-id');
      if(counts.get(id)!==1)throw Error('duplicate-id');
      if(job.schemaVersion!==undefined&&(!Number.isInteger(job.schemaVersion)||job.schemaVersion<1||job.schemaVersion>4))throw Error('unsupported-schema');
      if(job.studioId!=null&&(scope.kind!=='studio'||job.studioId!==scope.id))throw Error('scope-mismatch');
      if(job.executor!=null&&(!record(job.executor)||job.executor.kind!=='agent_session'))throw Error('unsupported-executor');
      const actor=job.actorAgentId??job.executor?.agentId??job.legacyRef?.agentId??(scope.kind==='agent'?scope.id:null);
      if(actor!==null&&!validId(actor))throw Error('invalid-actor');
      if(job.actorAgentId&&job.executor?.agentId&&job.actorAgentId!==job.executor.agentId)throw Error('actor-mismatch');
      const prompt=job.prompt??job.executor?.prompt;
      if(typeof prompt!=='string'||!prompt.trim()||prompt.includes('HANA-SECRET-'))throw Error('unsupported-prompt');
      if(job.enabled!==undefined&&typeof job.enabled!=='boolean')throw Error('invalid-enabled');
      if(job.label!==undefined&&typeof job.label!=='string')throw Error('invalid-label');
      if(job.mode!==undefined&&typeof job.mode!=='string')throw Error('invalid-mode');
      const schedule=scheduleValue(job);
      const model=portableModel(job.model??job.executor?.model);
      const context=job.executionContext??job.executor?.executionContext;
      const contextRequired=context!=null&&(!record(context)||Object.values(context).some(v=>v!==null&&v!==undefined&&v!==''&&(!Array.isArray(v)||v.length>0)));
      const trigger=job.trigger;
      if(trigger!=null&&(!record(trigger)||trigger.kind!==job.type))throw Error('unsupported-trigger');
      const expected=job.type==='every'?'intervalMs':job.type==='cron'?'expression':'schedule';
      if(trigger&&trigger[expected]!==undefined&&trigger[expected]!==schedule)throw Error('trigger-mismatch');
      const extraTrigger=Boolean(trigger&&Object.keys(trigger).some(k=>!['kind',expected].includes(k)));
      const row={id:JSON.stringify([scope.kind,scope.id,id]),name:job.label||prompt.slice(0,30),scope:{kind:scope.kind,id:scope.id},jobId:id,actorAgentId:actor,type:job.type,schedule,prompt,model,mode:job.mode||'isolated',sourceEnabled:job.enabled!==false,contextRequired,requiresTriggerReview:extraTrigger};
      if(contextRequired||extraTrigger)issues.push({id,reason:contextRequired?'context-mapping-required':'trigger-review-required'});
      rows.push(row);
    }catch(e){issues.push({id,reason:e.message});}
  }
  return {status:issues.length?'partial':'complete',rows,issues};
}

function planDisabledScheduleRestore(row,{targetScope,actorAgentId,now=Date.now()}={}){
  if(!record(row)||!record(row.scope)||!validId(row.jobId)||row.id!==JSON.stringify([row.scope.kind,row.scope.id,row.jobId]))throw Error('invalid-schedule-record');
  if(!record(targetScope)||!['studio','agent'].includes(targetScope.kind)||!validId(targetScope.id))throw Error('target-scope-required');
  if(row.contextRequired||row.requiresTriggerReview)throw Error('manual-context-or-trigger-review-required');
  if(!validId(actorAgentId))throw Error('target-agent-required');
  if(typeof row.prompt!=='string'||!row.prompt.trim()||row.prompt.includes('HANA-SECRET-')||typeof row.name!=='string'||typeof row.sourceEnabled!=='boolean')throw Error('invalid-schedule-record');
  if(!Number.isFinite(now))throw Error('invalid-time');
  const schedule=scheduleValue(row);
  if(row.type==='at'&&Date.parse(schedule)<=now)throw Error('expired-one-time-job');
  return {sourceId:row.id,targetScope:{kind:targetScope.kind,id:targetScope.id},sourceEnabled:row.sourceEnabled,requiresHostConfirmation:true,definition:{type:row.type,schedule,prompt:row.prompt,label:row.name,model:portableModel(row.model),mode:typeof row.mode==='string'&&row.mode?row.mode:'isolated',actorAgentId,enabled:false}};
}
export {projectScheduleStore,planDisabledScheduleRestore};
