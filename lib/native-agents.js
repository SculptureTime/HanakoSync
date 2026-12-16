import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual as equal} from 'node:util';
import {createEncryptedBackupStore,createSyncJournal,sanitizeSafeValue,TX_STATES} from './host/adapter.js';

const record=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const validId=x=>typeof x==='string'&&/^[^\\/:\x00-\x1f]{1,256}$/.test(x)&&!['.','..','__proto__','constructor','prototype'].includes(x);
const blocked=/^(?:id|agentId|agent_id|agent|identity|plugin|visibility|owner.*|lifecycle|state|deletedAt|retiredAt|workspace.*|permissions?|security|auth|oauth|credentials?|secrets?|tokens?|api[_-]?key|__proto__|constructor|prototype)$/i;
// The host's documented models.chat/utility/embedding binding uses an id
// that identifies a model, not an agent. Only these exact paths may contain id.
const modelRole=new Set(['chat','utility','embedding']);
const modelBindingId=path=>path.length===3&&path[0]==='models'&&modelRole.has(path[1])&&path[2]==='id';
const modelBindingValue=x=>typeof x==='string'&&x.trim()===x&&x.length>0&&x.length<=512&&!/[\x00-\x1f\x7f]/.test(x);
const sensitiveKey=k=>/^(?:api[_-]?keys?|access[_-]?tokens?|refresh[_-]?tokens?|bot[_-]?tokens?|client[_-]?secrets?|passwords?|authorization|cookies?|private[_-]?keys?)$/i.test(k);
const safeKey=(k,path)=>!sensitiveKey(k)&&(!blocked.test(k)||modelBindingId(path));
function safeTree(x,path=[]){
  if(modelBindingId(path)&&!modelBindingValue(x))return false;
  if(typeof x==='string')return !/^HANA-SECRET-\d+\./.test(x.trimStart());
  if(Array.isArray(x))return x.every((v,i)=>safeTree(v,[...path,String(i)]));
  if(record(x))return Object.entries(x).every(([k,v])=>safeKey(k,[...path,k])&&safeTree(v,[...path,k]));
  return true;
}
const portable=(x,path=[])=>safeTree(x,path)&&equal(x,sanitizeSafeValue(x,{keepApiKey:false}));
const privateAgent=x=>x?.visibility==='plugin_private'||x?.ownerPluginId||x?.deletedAt||/^(retired|deleted)$/i.test(x?.state||'');
// Existing fields only. Addition/removal of nested keys is not known to be reversible via partial.
function sameShape(a,b,path=[]){
  if(Array.isArray(a)||Array.isArray(b))return Array.isArray(a)&&Array.isArray(b);
  if(record(a)||record(b))return record(a)&&record(b)&&Object.keys(a).length===Object.keys(b).length&&Object.keys(a).every(k=>safeKey(k,[...path,k])&&Object.hasOwn(b,k)&&sameShape(a[k],b[k],[...path,k]));
  return typeof a===typeof b&&(a===null)===(b===null);
}
export function nativeAgentConfigFields(before,after){
  if(!record(before)||!record(after))return [];
  return Object.keys(after).filter(k=>safeKey(k,[k])&&Object.hasOwn(before,k)&&portable(before[k],[k])&&portable(after[k],[k])&&sameShape(before[k],after[k],[k])&&!equal(before[k],after[k]));
}
// Exact documented AppAgentUpdateRequestV2 fields. No config replacement,
// identity, avatar or lifecycle changes through agent:update.
export function nativeAgentProfileProjection(profile){
  if(!record(profile))return {};
  const out={};
  for(const k of ['name','yuan']){
    if(typeof profile[k]==='string'&&profile[k].length<=1024&&portable(profile[k]))out[k]=profile[k];
  }
  if(typeof profile.memoryPolicy?.enabled==='boolean')out.memoryPolicy={enabled:profile.memoryPolicy.enabled};
  if(Array.isArray(profile.toolPolicy?.disabled)&&profile.toolPolicy.disabled.length<=1000&&profile.toolPolicy.disabled.every(x=>typeof x==='string'&&x.length<=240&&portable(x)))out.toolPolicy={disabled:[...profile.toolPolicy.disabled]};
  return out;
}
export function nativeAgentProfileFields(before,after){
  const a=nativeAgentProfileProjection(before),b=nativeAgentProfileProjection(after);
  return Object.keys(b).filter(k=>Object.hasOwn(a,k)&&!equal(a[k],b[k]));
}
export function nativeAgentProfileAvailable(ctx){
  return typeof ctx?.agents?.list==='function'&&typeof ctx?.agents?.profile==='function'&&typeof ctx?.agents?.update==='function';
}
export function nativeAgentSdkAvailable(ctx){
  return ['list','config','updateConfig'].every(k=>typeof ctx?.agents?.[k]==='function');
}
async function readConfig(ctx,id){
  const res=await ctx.agents.config({agentId:id,scope:'all'});
  if(!res||res.error||!record(res.config))throw Error('无法获取助手 '+id+' 的原生配置');
  return res.config;
}
async function readProfile(ctx,id){
  const res=await ctx.agents.profile({agentId:id,scope:'all'});
  const profile=res?.profile??res;
  if(!res||res.error||!record(profile))throw Error('无法获取助手 '+id+' 的原生资料');
  if(privateAgent(profile))throw Error('原生恢复仅允许已有普通用户助手');
  return nativeAgentProfileProjection(profile);
}
const matches=(live,values)=>Object.keys(values).every(k=>Object.hasOwn(live,k)&&equal(live[k],values[k]));
async function verifyBefore(ctx,item,which='before'){
  if(Object.keys(item[which]||{}).length&&!matches(await readConfig(ctx,item.id),item[which]))throw Error('助手配置已变化，请重新预览：'+item.id);
  const profile=item[which==='before'?'profileBefore':'profileAfter']||{};
  if(Object.keys(profile).length&&!matches(await readProfile(ctx,item.id),profile))throw Error('助手资料已变化，请重新预览：'+item.id);
}
export async function prepareNativeAgentChanges(ctx,changes){
  if(typeof ctx?.agents?.list!=='function')throw Error('宿主未提供完整助手原生列表接口');
  const res=await ctx.agents.list({scope:'all'});
  const list=Array.isArray(res)?res:res?.agents;
  if(res?.error||!Array.isArray(list))throw Error('无法确认普通用户助手列表');
  const map=new Map(list.map(x=>[x?.id||x?.agentId,x]));
  const out=[],seen=new Set();
  for(const item of changes){
    const {id,before={},after={},profileBefore={},profileAfter={}}=item||{};
    if(!validId(id)||seen.has(id)||!map.has(id)||privateAgent(map.get(id)))throw Error('原生恢复仅允许已有普通用户助手');
    seen.add(id);
    if(!record(before)||!record(after)||!record(profileBefore)||!record(profileAfter)||(!Object.keys(after).length&&!Object.keys(profileAfter).length)||
      Object.keys(before).length!==Object.keys(after).length||Object.keys(profileBefore).length!==Object.keys(profileAfter).length||
      !Object.keys(after).every(k=>nativeAgentConfigFields(before,after).includes(k))||
      !Object.keys(profileAfter).every(k=>nativeAgentProfileFields(profileBefore,profileAfter).includes(k))||
      !equal(profileBefore,nativeAgentProfileProjection(profileBefore))||!equal(profileAfter,nativeAgentProfileProjection(profileAfter)))throw Error('原生助手恢复字段不受支持或不可逆');
    if(Object.keys(after).length&&!nativeAgentSdkAvailable(ctx))throw Error('宿主未提供完整助手原生配置接口');
    if(Object.keys(profileAfter).length&&!nativeAgentProfileAvailable(ctx))throw Error('宿主未提供完整助手原生资料接口');
    const prepared={id,before:structuredClone(before),after:structuredClone(after),...(Object.keys(profileAfter).length?{profileBefore:structuredClone(profileBefore),profileAfter:structuredClone(profileAfter)}:{})};
    await verifyBefore(ctx,prepared);
    out.push(prepared);
  }
  return out;
}
async function writeAndVerify(ctx,id,values){
  const res=await ctx.agents.updateConfig({agentId:id,scope:'all',partial:structuredClone(values)});
  if(!res||res.error||res.ok===false)throw Error('助手原生更新失败：'+id);
  const live=await readConfig(ctx,id);
  if(!Object.keys(values).every(k=>Object.hasOwn(live,k)&&equal(live[k],values[k])))throw Error('助手原生回读校验不一致：'+id);
}
async function writeProfile(ctx,id,values){
  const res=await ctx.agents.update({agentId:id,scope:'all',...structuredClone(values)});
  if(!res||res.error||res.ok===false)throw Error('助手原生资料更新失败：'+id);
  if(!matches(await readProfile(ctx,id),values))throw Error('助手原生资料回读校验不一致：'+id);
}
async function writeItem(ctx,item,undo=false){
  const config=item[undo?'before':'after']||{},profile=item[undo?'profileBefore':'profileAfter']||{};
  if(undo&&Object.keys(profile).length)await writeProfile(ctx,item.id,profile);
  if(Object.keys(config).length)await writeAndVerify(ctx,item.id,config);
  if(!undo&&Object.keys(profile).length)await writeProfile(ctx,item.id,profile);
  // Both surfaces can reflect the same persistent file. Recheck after the
  // second write so an overlapping update cannot be called a success.
  if(Object.keys(config).length&&!matches(await readConfig(ctx,item.id),config))throw Error('助手原生配置最终回读校验不一致：'+item.id);
  if(Object.keys(profile).length&&!matches(await readProfile(ctx,item.id),profile))throw Error('助手原生资料最终回读校验不一致：'+item.id);
}
// Called only after the enclosing transaction has persisted its encrypted backup.
// No nested journal or backup: a mixed transaction retains the original recovery ID.
export async function executePreparedNativeChanges(ctx,prepared){
  const touched=[];
  try{
    for(const item of prepared){
      await verifyBefore(ctx,item);
      touched.push(item);
      await writeItem(ctx,item);
    }
  }catch(e){
    let recovered=true;
    for(const item of touched.reverse()){
      try{await writeItem(ctx,item,true);}catch{recovered=false;}
    }
    const failure=Error(e?.message||'助手原生恢复失败');failure.recoveryRequired=!recovered;failure.rolledBack=recovered;throw failure;
  }
}
export function nativeAppliedLabels(prepared){
  return prepared.map(x=>(Object.keys(x.profileAfter||{}).length?(Object.keys(x.after).length?'agent:update+update-config:':'agent:update:'):'agent:update-config:')+x.id);
}
// No plaintext config in journal, only an encrypted backup ID. All candidates
// are validated before the first mutation. Roll back only changed sections.
export async function applyNativeAgentConfig(ctx,changes,{hostHome,dataDir,reason='restore-native-agents',finalizeJournal=true}={}){
  if(!dataDir)throw Error('缺少扩展私有数据目录，不能创建加密回滚备份');
  const prepared=await prepareNativeAgentChanges(ctx,changes);
  if(!prepared.length)throw Error('没有可原生恢复的助手配置');
  const journal=createSyncJournal(dataDir),store=createEncryptedBackupStore(dataDir),txId=randomUUID();
  const backup=await store.create({hostHome,reason,files:{},nativeAgents:prepared});
  const tx={txId,type:'sdk-agents',startedAt:new Date().toISOString(),backupId:backup.id,hostHome};
  await journal.write({...tx,state:TX_STATES.PREPARED});
  try{
    await executePreparedNativeChanges(ctx,prepared);
    await journal.write({...tx,state:finalizeJournal?TX_STATES.COMPLETED:TX_STATES.LOCAL_APPLIED});
  }catch(e){
    await journal.write({...tx,state:e.rolledBack?TX_STATES.ROLLED_BACK:TX_STATES.RECOVERY_REQUIRED,error:e.rolledBack?'助手恢复失败，已验证补偿':'助手恢复失败，补偿未完全验证'});
    throw e;
  }
  return {txId,backupId:backup.id,hostHome,applied:{providers:0,models:0,agents:prepared.length,roles:0,settings:0,skills:0,extensions:0,sessions:0},filesWritten:[],filesDeleted:[],sdkApplied:nativeAppliedLabels(prepared),sdkVerified:true,restartRecommended:false,effectMode:'LIVE',warnings:[]};
}
export async function prepareNativeAgentUndo(ctx,loaded){
  const changes=[];
  for(const item of loaded.nativeAgents||[]){
    const before={},after={},profileBefore={},profileAfter={};
    if(Object.keys(item.before||{}).length){
      const live=await readConfig(ctx,item.id);
      for(const key of Object.keys(item.before)){
        if(equal(live[key],item.before[key]))continue;
        if(!equal(live[key],item.after[key]))throw Error('助手配置已发生其他变更，禁止覆盖：'+item.id);
        before[key]=item.after[key];after[key]=item.before[key];
      }
    }
    if(Object.keys(item.profileBefore||{}).length){
      const live=await readProfile(ctx,item.id);
      for(const key of Object.keys(item.profileBefore)){
        if(equal(live[key],item.profileBefore[key]))continue;
        if(!equal(live[key],item.profileAfter[key]))throw Error('助手资料已发生其他变更，禁止覆盖：'+item.id);
        profileBefore[key]=item.profileAfter[key];profileAfter[key]=item.profileBefore[key];
      }
    }
    if(Object.keys(after).length||Object.keys(profileAfter).length)changes.push({id:item.id,before,after,...(Object.keys(profileAfter).length?{profileBefore,profileAfter}:{})});
  }
  return changes.length?prepareNativeAgentChanges(ctx,changes):[];
}
export async function rollbackNativeAgentConfig(ctx,loaded,{hostHome,dataDir,recovery=false}={}){
  const changes=await prepareNativeAgentUndo(ctx,loaded);
  if(!changes.length){
    if(recovery){const journal=createSyncJournal(dataDir),current=await journal.read();if(current?.backupId===loaded.meta.id)await journal.write({...current,state:TX_STATES.ROLLED_BACK,error:null});}
    return {restoredBackupId:loaded.meta.id,newBackupId:null,filesRestored:[],filesRemoved:[],restartRecommended:false};
  }
  const result=await applyNativeAgentConfig(ctx,changes,{hostHome,dataDir,reason:'rollback-native-agents'});
  return {restoredBackupId:loaded.meta.id,newBackupId:result.backupId,filesRestored:[],filesRemoved:[],sdkApplied:result.sdkApplied,restartRecommended:false};
}
