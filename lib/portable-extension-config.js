// Portable user configuration only. The local-machine runtime is used with
// the user's existing backup/restore grant. Never read auth files, approval
// ledgers, arbitrary app data, databases, or sealed settings. The documented
// v2 KV location is recognized only for installed same-version apps.
import {hasAgentLocalCredential} from './host/adapter.js';
const object=x=>x!==null&&typeof x==='object'&&!Array.isArray(x)&&Object.getPrototypeOf(x)===Object.prototype;
const idOK=x=>typeof x==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.-]{0,199}$/.test(x)&&!x.includes('..')&&!['__proto__','prototype','constructor'].includes(x.toLowerCase());
const keyOK=x=>typeof x==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.-]{0,199}$/.test(x)&&!['__proto__','constructor','prototype'].includes(x.toLowerCase())&&!/(?:token|secret|password|passwd|credential|authorization|oauth|cookie|session|permission|approval|trust|grant|private.?key|api.?key|auth|account.?id|machine.?id|device.?id|node.?id|workspace|mount|path|directory|cache|history|runtime|process|command|script|executable|headers|^env$|^args$|^enabled$|^auto.?start$|^configVersion$)/i.test(x);
const standard=new Set(['config','settings','preferences','options','userConfig','userSettings','userPreferences','appSettings','theme','locale','language','appearance','display','layout','fontSize','sortOrder','pageSize']);
const jsonEqual=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
export function installationSourceKey(source){
  function sorted(v){if(Array.isArray(v))return v.map(sorted);if(object(v))return Object.fromEntries(Object.keys(v).sort().map(k=>[k,sorted(v[k])]));return v;}
  return JSON.stringify(sorted(source??null));
}
export function sameInstallation(a,b){
  if(!a||!b||!a.version||!b.version||a.id!==b.id||a.kind!==b.kind||a.version!==b.version||a.installScope!==b.installScope||a.ref!==b.ref||installationSourceKey(a.source)!==installationSourceKey(b.source))return false;
  const x=a.packageHint?.sha256,y=b.packageHint?.sha256;
  return !x||!y||x===y;
}
export function portableInstallation(x){
  if(!x||!idOK(x.id)||typeof x.version!=='string'||!x.version||x.version.length>200)return null;
  const out={id:x.id,kind:x.kind,version:x.version,installScope:x.installScope};
  if(x.ref!==undefined)out.ref=x.ref;
  if(x.source!==undefined)out.source=x.source;
  if(x.packageHint?.sha256)out.packageHint={sha256:x.packageHint.sha256};
  return out;
}
export function configStorePath(id,scope,agentId){
  if(!idOK(id)||id==='hanako-sync'||id==='mcp')throw Error('非法扩展配置目标');
  if(scope==='global')return 'app-data/'+id+'/storage/global.json';
  if(scope==='agent'&&idOK(agentId))return 'app-data/'+id+'/storage/agent-'+agentId+'.json';
  throw Error('不支持的扩展配置作用域');
}
export function isPortableConfigPath(rel){
  const m=/^app-data\/([^/]+)\/storage\/(global|agent-([^/]+))\.json$/.exec(rel);
  if(!m)return false;
  try{return configStorePath(m[1],m[2]==='global'?'global':'agent',m[3])===rel;}catch{return false;}
}
export function declaredConfigKeys(manifest){
  const keys=new Set(standard);
  const add=(name,def)=>{
    if(!keyOK(name)||!object(def))return;
    if(def.sensitive===true||def.secret===true||['password','secret','token','file','directory','path'].includes(def.type)){keys.delete(name);return;}
    keys.add(name);
  };
  // Only the installed manifest can authorize named configuration keys.
  const settings=manifest?.contributes?.settings;
  const groups=Array.isArray(settings)?settings:object(settings)?Object.values(settings):[];
  for(const group of groups){
    if(!object(group))continue;
    const fields=group.fields??group.properties;
    if(Array.isArray(fields))for(const field of fields)add(field?.key??field?.id,field);
    else if(object(fields))for(const [name,def] of Object.entries(fields))add(name,def);
  }
  return keys;
}
function portableValue(value,depth=0){
  if(depth>12)return {ok:false};
  if(value===null||typeof value==='boolean'||typeof value==='number'&&Number.isFinite(value))return {ok:true,value};
  if(typeof value==='string'){
    if(value.length>65536||hasAgentLocalCredential(value)||/^\s*(?:[A-Za-z]:[\\/]|[\\/]{1,2}|~[\\/]|file:)/i.test(value)||/[\x00-\x08\x0b-\x1f]/.test(value))return {ok:false};
    if(/^[a-z][a-z0-9+.-]*:\/\//i.test(value)){
      try{const u=new URL(value);if(!['https:','http:'].includes(u.protocol)||u.username||u.password||u.search||u.hash||['localhost','127.0.0.1','[::1]'].includes(u.hostname))return {ok:false};}catch{return {ok:false};}
    }
    return {ok:true,value};
  }
  if(Array.isArray(value)){
    if(value.length>2000)return {ok:false};
    const out=[];
    for(const entry of value){const x=portableValue(entry,depth+1);if(!x.ok||x.partial)return {ok:false};out.push(x.value);}
    return {ok:true,value:out};
  }
  if(!object(value))return {ok:false};
  const out={};let partial=false;
  for(const [k,v] of Object.entries(value)){
    if(!keyOK(k)){partial=true;continue;}
    const x=portableValue(v,depth+1);
    if(!x.ok){partial=true;continue;}
    if(x.partial)partial=true;
    out[k]=x.value;
  }
  return {ok:true,value:out,partial};
}
export function parseConfigStore(text){
  if(typeof text!=='string'||/^\s*HANA-SECRET-/i.test(text))throw Error('扩展配置已封存');
  const parsed=JSON.parse(text);
  if(!object(parsed))throw Error('扩展 KV 存储结构未验证');
  // Do not guess wrapper semantics or overwrite storage schema metadata.
  if(Object.hasOwn(parsed,'values')||Object.hasOwn(parsed,'entries')||Object.hasOwn(parsed,'schemaVersion'))throw Error('扩展 KV 包装结构未验证');
  return parsed;
}
export function collectPortableConfig(store,allowed){
  const values={};let partial=false;
  for(const [key,value] of Object.entries(store)){
    if(!allowed.has(key)||!keyOK(key)){partial=true;continue;}
    const p=portableValue(value);
    if(!p.ok){partial=true;continue;}
    values[key]=p.value;
    if(p.partial)partial=true;
  }
  return {values,partial};
}
// Preserve unknown and restricted target keys recursively. Never replace an
// object or array containing local-only data with a different primitive.
function overlay(old,incoming){
  const p=portableValue(incoming);
  if(!p.ok||p.partial||!jsonEqual(p.value,incoming))return {value:old,skipped:true};
  if(object(incoming)){
    if(old!==undefined&&!object(old)){const local=portableValue(old);if(!local.ok||local.partial)return {value:old,skipped:true};}
    const out=object(old)?{...old}:{};let skipped=false;
    for(const [k,v] of Object.entries(incoming)){
      const next=overlay(Object.hasOwn(out,k)?out[k]:undefined,v);
      if(next.skipped)skipped=true;
      if(next.value!==undefined)out[k]=next.value;
    }
    return {value:out,skipped};
  }
  if(old!==undefined){const local=portableValue(old);if(!local.ok||local.partial)return {value:old,skipped:true};}
  return {value:incoming,skipped:false};
}
export function restorePortableConfig(old,incoming,allowed){
  if(!object(incoming))throw Error('扩展配置备份格式非法');
  const out={...old};let skipped=0,applied=0;
  for(const [k,v] of Object.entries(incoming)){
    if(!allowed.has(k)||!keyOK(k)){skipped++;continue;}
    const next=overlay(Object.hasOwn(old,k)?old[k]:undefined,v);
    if(next.skipped)skipped++;
    if(!jsonEqual(next.value,old[k])){out[k]=next.value;applied++;}
  }
  return {data:out,skipped,applied};
}
export function mergePreviousPortableConfig(item,prior){
  if(!sameInstallation(item,prior)||!prior.userConfig)return item;
  if(!item.userConfig)return {...item,userConfig:prior.userConfig};
  if(!['partial','unsupported'].includes(item.userConfig.status))return item;
  const stores=new Map((prior.userConfig.stores||[]).map(x=>[x.scope+':'+(x.agentId||''),x]));
  for(const x of item.userConfig.stores||[]){
    const k=x.scope+':'+(x.agentId||''),old=stores.get(k);
    const values=restorePortableConfig(old?.values||{},x.values,new Set(Object.keys(x.values||{}))).data;
    stores.set(k,{...x,values});
  }
  return {...item,userConfig:{version:1,status:item.userConfig.status,stores:[...stores.values()]}};
}

export function preservePreviousRole(role,prior){
  if(role.resourceStatus!=='partial'||!sameInstallation(role.installation,prior?.installation))return role;
  return {...role,files:{...prior.files,...role.files},images:{...prior.images,...role.images}};
}
