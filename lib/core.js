import {randomBytes, scrypt, createCipheriv, createDecipheriv} from 'node:crypto';
import {promisify} from 'node:util';
const derive=promisify(scrypt);
const MAX=750000, AAD=Buffer.from('hanako-sync:v1:scrypt:aes-256-gcm');
export class SyncError extends Error {}
const fail=m=>{throw new SyncError(m)};
const opts={N:65536,r:8,p:1,maxmem:96*1024*1024};
function passwordOK(p){if(typeof p!=='string'||p.length<16||p.length>1024)fail('同步密码至少16字符，建议使用随机密码或长口令');}
function b64(s,n){if(typeof s!=='string'||s.length>MAX*2||!/^[A-Za-z0-9+/]*={0,2}$/.test(s))fail('备份格式不正确');const b=Buffer.from(s,'base64');if(b.toString('base64')!==s||(n!==undefined&&b.length!==n))fail('备份格式不正确');return b;}
function string(v,max=4096){return typeof v==='string'&&v.length<=max?v:'';}
export function validateSnapshot(s){if(!s||s.version!==1||!Array.isArray(s.providers)||s.providers.length>300||typeof s.createdAt!=='string'||!Number.isFinite(Date.parse(s.createdAt)))fail('不支持的快照格式');const ids=new Set();for(const p of s.providers){if(!p||!string(p.id,256)||ids.has(p.id)||!Array.isArray(p.models)||p.models.length>3000||!p.models.every(m=>typeof m==='string'&&m.length>0&&m.length<=512)||typeof p.baseUrl!=='string'||typeof p.api!=='string'||(p.apiKey!==undefined&&(typeof p.apiKey!=='string'||p.apiKey.length>16384)))fail('供应商数据不合法');ids.add(p.id);}return s;}
export async function seal(s,password){passwordOK(password);validateSnapshot(s);const raw=Buffer.from(JSON.stringify(s));if(raw.length>MAX)fail('快照过大');const salt=randomBytes(16),iv=randomBytes(12);const key=await derive(password,salt,32,opts);try{const c=createCipheriv('aes-256-gcm',key,iv);c.setAAD(AAD);const data=Buffer.concat([c.update(raw),c.final()]);return JSON.stringify({version:1,kdf:'scrypt-65536-8-1',cipher:'aes-256-gcm',salt:salt.toString('base64'),iv:iv.toString('base64'),tag:c.getAuthTag().toString('base64'),data:data.toString('base64')});}finally{key.fill(0);raw.fill(0);}}
export async function openSnapshot(envelope,password){passwordOK(password);if(typeof envelope!=='string'||envelope.length>MAX*2)fail('备份过大或格式错误');let e;try{e=JSON.parse(envelope)}catch{fail('备份格式错误')}if(e?.version!==1||e.kdf!=='scrypt-65536-8-1'||e.cipher!=='aes-256-gcm')fail('不支持的加密格式');const salt=b64(e.salt,16),iv=b64(e.iv,12),tag=b64(e.tag,16),data=b64(e.data);if(data.length>MAX)fail('备份过大');const key=await derive(password,salt,32,opts);let raw;try{const d=createDecipheriv('aes-256-gcm',key,iv);d.setAAD(AAD);d.setAuthTag(tag);raw=Buffer.concat([d.update(data),d.final()]);return validateSnapshot(JSON.parse(raw.toString('utf8')));}catch{fail('解密失败：密码错误、数据被修改或格式不兼容');}finally{key.fill(0);raw?.fill(0);}}
export function hostFailure(e,cap=''){
  const msg=typeof e?.message==='string'?e.message:'';
  const code=typeof e?.code==='string'&&/^[A-Z][A-Z0-9_]{2,79}$/.test(e.code)?e.code:'';
  if(e?.kind==='permission'||/denied|permission|capabilit|forbidden|unauthoriz|权限|未授权|拒绝/i.test(msg+' '+code))return '宿主拒绝调用'+(cap?'；请确认 '+cap+' 已授权':'')+(code?'（'+code+'）':'');
  if(/not a function|undefined|not supported|unknown (request|method)|not available/i.test(msg+' '+code))return '宿主接口不可用'+(code?'（'+code+'）':'');
  return '宿主调用失败'+(code?'（'+code+'）':'');
}
// Prefer the official SDK model:list query, not the separate runtime models.list method.
export function errorMetadata(e){
  const result={};
  for(const k of ['code','kind','capability','operation','appId']){
    const v=e?.[k];
    if(typeof v==='string'&&/^[A-Za-z0-9_.:/-]{1,128}$/.test(v))result[k]=v;
  }
  return result;
}
export async function queryModelDirectory(ctx){
  if(typeof ctx.models?.listAvailable==='function')return await ctx.models.listAvailable({});
  if(typeof ctx.models?.list==='function')return await ctx.models.list();
  throw new SyncError('宿主模型目录接口不可用');
}
export async function listModels(ctx){
  try{return await queryModelDirectory(ctx);}
  catch(e){
    const meta=errorMetadata(e);
    const required=meta.capability||'app/models.read';
    throw new SyncError('模型目录：'+hostFailure(e,required),{cause:e});
  }
}
export async function collect(ctx,includeKeys=[],{allowEmpty=false}={}){if(!Array.isArray(includeKeys)||includeKeys.some(x=>typeof x!=='string'))fail('供应商选择错误');const r=await listModels(ctx);if(!Array.isArray(r?.models))fail('宿主返回的模型格式不兼容');const map=new Map();for(const m of r.models){const id=string(m?.provider,256),model=string(m?.id,512);if(!id||!model)continue;if(!map.has(id))map.set(id,{id,models:[],baseUrl:'',api:''});const p=map.get(id);if(!p.models.includes(model))p.models.push(model);}if(!map.size&&!allowEmpty)fail('没有读取到模型，停止备份以免覆盖正常数据');for(const id of includeKeys)if(!map.has(id))fail('选择的供应商不存在，请刷新');for(const p of map.values()){p.models.sort();if(!includeKeys.includes(p.id))continue;let c;try{c=await ctx.bus.request('provider:credentials',{providerId:p.id});}catch(e){fail('provider:credentials：'+hostFailure(e,'app/provider.credentials.read'));}if(c?.error){const errors={service_not_configured:'供应商未配置',account_state_changed:'账号状态已变化，请刷新后重新选择',account_identity_unavailable:'无法确认账号身份',platform_provider_storage_invalid:'宿主凭据存储异常',credential_refresh_failed:'宿主凭据刷新失败'};fail(errors[c.error]||'宿主未返回可用凭据');}if(c?.oauth||c?.accessToken||c?.refreshToken||c?.accountId||/oauth|codex/i.test(p.id))fail('OAuth 或账号绑定凭据不支持同步');if(!c||!string(c.apiKey,16384)||!string(c.baseUrl))fail('当前版本仅支持普通 API Key，暂不支持仅请求头的凭据');p.baseUrl=string(c.baseUrl);p.api=string(c.api);p.apiKey=c.apiKey;}return validateSnapshot({version:1,createdAt:new Date().toISOString(),providers:[...map.values()].sort((a,b)=>a.id.localeCompare(b.id))});}
export function summary(s){return {createdAt:s.createdAt,providers:s.providers.map(p=>({id:p.id,models:p.models,baseUrl:p.baseUrl,api:p.api,hasKey:!!p.apiKey}))};}
export function diff(local,remote){const a=new Map(local.providers.map(p=>[p.id,p])),b=new Map(remote.providers.map(p=>[p.id,p]));return [...new Set([...a.keys(),...b.keys()])].sort().map(id=>{const l=a.get(id),r=b.get(id);return {id,state:!l?'仅远端':!r?'仅本地':JSON.stringify(l.models.slice().sort())===JSON.stringify(r.models.slice().sort())?'模型列表一致':'模型列表有差异',localModels:l?.models||[],remoteModels:r?.models||[],remoteHasKey:!!r?.apiKey};});}
