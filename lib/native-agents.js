import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual as equal} from 'node:util';
import {createEncryptedBackupStore,createSyncJournal,sanitizeSafeValue,TX_STATES} from './host/adapter.js';

const record=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const validId=x=>typeof x==='string'&&/^[^\\/:\x00-\x1f]{1,256}$/.test(x)&&!['.','..','__proto__','constructor','prototype'].includes(x);
const blocked=/^(?:id|agentId|agent_id|agent|identity|plugin|visibility|owner.*|lifecycle|state|deletedAt|retiredAt|workspace.*|permissions?|security|auth|oauth|credentials?|secrets?|tokens?|api[_-]?key|__proto__|constructor|prototype)$/i;
const safeTree=x=>typeof x==='string'?!/^HANA-SECRET-\d+\./.test(x.trimStart()):Array.isArray(x)?x.every(safeTree):record(x)?Object.entries(x).every(([k,v])=>!blocked.test(k)&&safeTree(v)):true;
const portable=x=>safeTree(x)&&equal(x,sanitizeSafeValue(x,{keepApiKey:false}));
const privateAgent=x=>x?.visibility==='plugin_private'||x?.ownerPluginId||x?.deletedAt||/^(retired|deleted)$/i.test(x?.state||'');
// Existing fields only. Addition/removal of nested keys is not known to be reversible via partial.
function sameShape(a,b){
  if(Array.isArray(a)||Array.isArray(b))return Array.isArray(a)&&Array.isArray(b);
  if(record(a)||record(b))return record(a)&&record(b)&&Object.keys(a).length===Object.keys(b).length&&Object.keys(a).every(k=>!blocked.test(k)&&Object.hasOwn(b,k)&&sameShape(a[k],b[k]));
  return typeof a===typeof b&&(a===null)===(b===null);
}
export function nativeAgentConfigFields(before,after){
  if(!record(before)||!record(after))return [];
  return Object.keys(after).filter(k=>!blocked.test(k)&&Object.hasOwn(before,k)&&portable(before[k])&&portable(after[k])&&sameShape(before[k],after[k])&&!equal(before[k],after[k]));
}
export function nativeAgentSdkAvailable(ctx){
  return ['list','config','updateConfig'].every(k=>typeof ctx?.agents?.[k]==='function');
}
async function readConfig(ctx,id){
  const res=await ctx.agents.config({agentId:id,scope:'all'});
  if(!res||res.error||!record(res.config))throw Error('无法获取助手 '+id+' 的原生配置');
  return res.config;
}
async function preflight(ctx,changes){
  if(!nativeAgentSdkAvailable(ctx))throw Error('宿主未提供完整助手原生配置接口');
  const res=await ctx.agents.list({scope:'all'});
  const list=Array.isArray(res)?res:res?.agents;
  if(res?.error||!Array.isArray(list))throw Error('无法确认普通用户助手列表');
  const map=new Map(list.map(x=>[x?.id||x?.agentId,x]));
  const out=[],seen=new Set();
  for(const item of changes){
    const {id,before,after}=item||{};
    if(!validId(id)||seen.has(id)||!map.has(id)||privateAgent(map.get(id)))throw Error('原生恢复仅允许已有普通用户助手');
    seen.add(id);
    if(!record(before)||!record(after)||!Object.keys(after).length||Object.keys(before).length!==Object.keys(after).length||
        !Object.keys(after).every(k=>nativeAgentConfigFields(before,after).includes(k)))throw Error('原生助手恢复字段不受支持或不可逆');
    const live=await readConfig(ctx,id);
    if(!Object.keys(before).every(k=>Object.hasOwn(live,k)&&equal(live[k],before[k])))throw Error('助手配置已变化，请重新预览：'+id);
    out.push({id,before:structuredClone(before),after:structuredClone(after)});
  }
  return out;
}
async function writeAndVerify(ctx,id,values){
  const res=await ctx.agents.updateConfig({agentId:id,scope:'all',partial:structuredClone(values)});
  if(!res||res.error||res.ok===false)throw Error('助手原生更新失败：'+id);
  const live=await readConfig(ctx,id);
  if(!Object.keys(values).every(k=>Object.hasOwn(live,k)&&equal(live[k],values[k])))throw Error('助手原生回读校验不一致：'+id);
}
// No plaintext config in journal, only an encrypted backup ID. All candidates
// are validated before the first mutation. Roll back only changed sections.
export async function applyNativeAgentConfig(ctx,changes,{hostHome,dataDir,reason='restore-native-agents',finalizeJournal=true}={}){
  if(!dataDir)throw Error('缺少扩展私有数据目录，不能创建加密回滚备份');
  const prepared=await preflight(ctx,changes);
  if(!prepared.length)throw Error('没有可原生恢复的助手配置');
  const journal=createSyncJournal(dataDir),store=createEncryptedBackupStore(dataDir),txId=randomUUID();
  const backup=await store.create({hostHome,reason,files:{},nativeAgents:prepared});
  const tx={txId,type:'sdk-agents',startedAt:new Date().toISOString(),backupId:backup.id,hostHome};
  await journal.write({...tx,state:TX_STATES.PREPARED});
  const touched=[];
  try{
    for(const item of prepared){
      const live=await readConfig(ctx,item.id);
      if(!Object.keys(item.before).every(k=>equal(live[k],item.before[k])))throw Error('助手配置已变化，请重新预览：'+item.id);
      touched.push(item);
      await writeAndVerify(ctx,item.id,item.after);
    }
    await journal.write({...tx,state:finalizeJournal?TX_STATES.COMPLETED:TX_STATES.LOCAL_APPLIED});
  }catch(e){
    let recovered=true;
    for(const item of touched.reverse()){
      try{await writeAndVerify(ctx,item.id,item.before);}catch{recovered=false;}
    }
    await journal.write({...tx,state:recovered?TX_STATES.ROLLED_BACK:TX_STATES.RECOVERY_REQUIRED,error:recovered?'助手恢复失败，已验证补偿':'助手恢复失败，补偿未完全验证'});
    const failure=Error(e?.message||'助手原生恢复失败');failure.recoveryRequired=!recovered;failure.rolledBack=recovered;throw failure;
  }
  return {txId,backupId:backup.id,hostHome,applied:{providers:0,models:0,agents:prepared.length,roles:0,settings:0,skills:0,extensions:0,sessions:0},filesWritten:[],filesDeleted:[],sdkApplied:prepared.map(x=>'agent:update-config:'+x.id),sdkVerified:true,restartRecommended:false,effectMode:'LIVE',warnings:[]};
}
export async function rollbackNativeAgentConfig(ctx,loaded,{hostHome,dataDir,recovery=false}={}){
  const changes=[];
  for(const item of loaded.nativeAgents||[]){
    const live=await readConfig(ctx,item.id),before={},after={};
    for(const key of Object.keys(item.before)){
      if(equal(live[key],item.before[key]))continue;
      if(!equal(live[key],item.after[key]))throw Error('助手配置已发生其他变更，禁止覆盖：'+item.id);
      before[key]=item.after[key];after[key]=item.before[key];
    }
    if(Object.keys(after).length)changes.push({id:item.id,before,after});
  }
  if(!changes.length){
    if(recovery){const journal=createSyncJournal(dataDir),current=await journal.read();if(current?.backupId===loaded.meta.id)await journal.write({...current,state:TX_STATES.ROLLED_BACK,error:null});}
    return {restoredBackupId:loaded.meta.id,newBackupId:null,filesRestored:[],filesRemoved:[],restartRecommended:false};
  }
  const result=await applyNativeAgentConfig(ctx,changes,{hostHome,dataDir,reason:'rollback-native-agents'});
  return {restoredBackupId:loaded.meta.id,newBackupId:result.backupId,filesRestored:[],filesRemoved:[],sdkApplied:result.sdkApplied,restartRecommended:false};
}
