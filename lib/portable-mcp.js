// 1.6.60-beta MCP config store: plugin-data/mcp/config.json, key "mcp".
// Never migrate device-sealed values, OAuth/session credentials or approvals.
// Ordinary API keys are a separate, explicitly selected encrypted data item.
import {hasAgentLocalCredential} from './host/adapter.js';
export const MCP_CONFIG='mcp-connectors.json',MCP_KEYS='mcp-credentials.json',MCP_KEY_SELECTION='@mcp-api-keys';
const plain=x=>!!x&&typeof x==='object'&&!Array.isArray(x)&&Object.getPrototypeOf(x)===Object.prototype;
const idSafe=x=>typeof x==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.-]{0,199}$/.test(x)&&!['__proto__','constructor','prototype'].includes(x.toLowerCase());
const safeText=x=>typeof x==='string'&&x.length<=2048&&!/[\r\n\0]/.test(x)&&!hasAgentLocalCredential(x)&&!/^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(x);
const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
export function parseMcpStore(text){
  if(/^\s*HANA-SECRET-/i.test(text))throw Error('MCP 配置已封存，不能直接恢复');
  const root=JSON.parse(text);
  if(!plain(root)||!plain(root.mcp))throw Error('MCP 存储结构未验证');
  const conf=root.mcp,rows=conf.connectors??conf.servers;
  if(!Array.isArray(rows))throw Error('MCP 连接器列表不合法');
  if(Array.isArray(conf.connectors)&&Array.isArray(conf.servers)&&!equal(conf.connectors,conf.servers))throw Error('MCP 连接器双列表不一致');
  const seen=new Set();
  for(const x of rows){if(!plain(x)||!idSafe(x.id)||seen.has(x.id.toLowerCase()))throw Error('MCP 连接器 ID 不合法或重复');seen.add(x.id.toLowerCase());}
  return {root,conf,rows};
}
function endpoint(s){
  if(!safeText(s))return undefined;
  try{const u=new URL(s);if(!['http:','https:'].includes(u.protocol)||u.username||u.password||u.search||u.hash)return undefined;return s;}catch{return undefined;}
}
const pathFree=v=>safeText(v)&&!/[\\\x00]/.test(v)&&!/(^|[ =])(?:[A-Za-z]:[\\/]|\/|~\/)/.test(v);
const safeArgs=args=>Array.isArray(args)&&args.length<=100&&args.every(v=>pathFree(v)&&!/(?:token|secret|password|api[-_]?key|authorization|cookie|bearer|--header|^-H$)/i.test(v)&&(!v.includes('://')||endpoint(v)))?[...args]:undefined;
const forbiddenName=/(?:token|secret|password|passwd|api[-_]?key|authorization|cookie|oauth|bearer|credential|private[-_]?key|session|auth)/i;
// ENV values that influence executable search, proxying, native loading or
// device-local filesystem locations are intentionally never imported.
const safeEnvName=k=>/^[A-Z_][A-Z0-9_]{0,127}$/.test(k)&&!forbiddenName.test(k)&&!/(?:^PATH$|_PATH$|^HOME$|^USERPROFILE$|^TMP|^TEMP|^PWD$|^SHELL$|^COMSPEC$|^LD_|^DYLD_|^NODE_OPTIONS$|^PYTHONPATH$|^PYTHONHOME$|^JAVA_TOOL_OPTIONS$|^JDK_JAVA_OPTIONS$|^_JAVA_OPTIONS$|PROXY|SSL_CERT|CA_BUNDLE|^GIT_|^SSH_|^BASH_ENV$|^ENV$|^RUBYOPT$|^PERL5OPT$|^PSMODULEPATH$)/i.test(k);
const safeHeaderName=k=>/^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/.test(k)&&!forbiddenName.test(k)&&!(/^(?:host|connection|content-length|transfer-encoding|upgrade|proxy-.*|forwarded|x-forwarded-.*|origin|referer|set-cookie)$/i.test(k));
function safeRecord(raw,allowed){
  if(!plain(raw))return undefined;
  const out={},seen=new Set();
  for(const [k,v] of Object.entries(raw)){
    const name=k.toLowerCase();if(seen.has(name))return undefined;seen.add(name);
    if(allowed(k)&&pathFree(v)&&v.length<=1024)out[k]=v;
  }
  return out;
}
export function portableMcpConnector(x){
  if(!plain(x)||!idSafe(x.id)||!['remote','streamable-http','sse','stdio'].includes(x.transport))return null;
  const out={id:x.id,transport:x.transport};
  for(const k of ['name','description'])if(safeText(x[k]))out[k]=x[k];
  for(const k of ['timeout','timeoutMs','connectTimeoutMs','requestTimeoutMs'])if(typeof x[k]==='number'&&Number.isFinite(x[k])&&x[k]>0&&x[k]<=3600000)out[k]=x[k];
  if(typeof x.autoReconnect==='boolean')out.autoReconnect=x.autoReconnect;
  if(typeof x.enabled==='boolean')out.enabled=x.enabled;
  if(x.authType==='none')out.authType='none';
  if(x.transport==='stdio'){
    if(typeof x.command!=='string'||!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,100}$/.test(x.command))return null;
    out.command=x.command;
    const args=safeArgs(x.args);if(args)out.args=args;
    const env=safeRecord(x.env,safeEnvName);if(env)out.env=env;
  }else{
    const url=endpoint(x.url??x.baseUrl);if(!url)return null;out.url=url;
    const headers=safeRecord(x.headers,safeHeaderName);if(headers)out.headers=headers;
  }
  return out;
}
export function portableMcpRows(rows){return rows.map(portableMcpConnector).filter(Boolean);}
export function portableMcpOptions(conf){
  const out={};if(typeof conf?.enabled==='boolean')out.enabled=conf.enabled;
  if(typeof conf?.deferEnabled==='boolean')out.deferEnabled=conf.deferEnabled;
  if(Number.isSafeInteger(conf?.deferThreshold)&&conf.deferThreshold>0)out.deferThreshold=conf.deferThreshold;
  return out;
}
// Upstream 1.6.60-beta normalizes empty auth fields and an empty OAuth
// object into every connector. Empty placeholders do not constitute auth.
const nonempty=v=>v!==undefined&&v!==null&&v!==''&&v!==false&&v!==0;
function emptyAuthObject(v){return v===undefined||v===null||plain(v)&&Object.values(v).every(x=>!nonempty(x));}
export function portableMcpCoverage(rows,projected){
  const byId=new Map(projected.map(x=>[x.id,x]));
  const reasons=[];
  for(const row of rows){const p=byId.get(row.id);if(!p){reasons.push({id:row.id,reason:'连接目标不可移植'});continue;}
    if(row.transport==='stdio'&&(row.cwd||row.args!==undefined&&!safeArgs(row.args)))reasons.push({id:row.id,reason:'本机路径或启动参数需手动确认'});
    if(!keyAuthMode(row))reasons.push({id:row.id,reason:'本机认证需重新配置'});
    for(const [field,allowed] of [['env',safeEnvName],['headers',safeHeaderName]])if(plain(row[field])&&Object.entries(row[field]).some(([k,v])=>!(allowed(k)&&pathFree(v)&&v.length<=1024)&&!(keyAuthMode(row)&&(field==='env'?keyEnv(k):keyHeader(k))&&isOrdinaryKey(v))))reasons.push({id:row.id,reason:'部分环境变量或请求头不可移植'});
  }
  return {status:reasons.length?'partial':'complete',reasons};
}
export function initialMcpStore(){return JSON.stringify({mcp:{enabled:false,deferEnabled:true,deferThreshold:10,connectors:[]}});}
function isOrdinaryKey(value){
  return typeof value==='string'&&value.length>0&&value.length<=16384&&!/[\s\0]|HANA-SECRET-|^\*+$|^Bearer|^gh[pousr]_|^github_pat_|^eyJ[^.]*\.[^.]+\./i.test(value);
}
function keyAuthMode(x){
  if(!plain(x))return false;
  if(x.authType!==undefined&&!['api-key','apiKey','apikey','none'].includes(x.authType))return false;
  if(x.authMode!==undefined&&!['api-key','apiKey','apikey','none'].includes(x.authMode))return false;
  if(!emptyAuthObject(x.oauth)||!emptyAuthObject(x.oauthState)||nonempty(x.auth)||['accessToken','refreshToken','authorizationToken','authorization_token','sessionToken','oauthClientId','oauthClientSecret','clientId','clientSecret'].some(k=>nonempty(x[k])))return false;
  if(Object.keys(x.headers||{}).some(k=>/^(authorization|cookie|proxy-authorization)$/i.test(k)))return false;
  return true;
}
const keyHeader=k=>/^(?:x-api-key|api-key)$/i.test(k);
const keyEnv=k=>/^(?:API_KEY|[A-Z][A-Z0-9_]{0,100}_API_KEY)$/.test(k)&&!/TOKEN|SESSION|OAUTH|SECRET|PASSWORD|AUTH/i.test(k);
function keyTarget(x){
  const p=portableMcpConnector(x);if(!p)return null;
  if(p.transport==='stdio'){
    const args=safeArgs(x.args??[]);if(!args||x.cwd)return null;
    return {id:p.id,transport:p.transport,command:p.command,args};
  }
  return {id:p.id,transport:p.transport,url:p.url};
}
export function collectMcpCredentialRows(rows){
  const out=[];
  for(const row of rows){
    const target=keyTarget(row);if(!target||!keyAuthMode(row))continue;
    const fields={};
    if(isOrdinaryKey(row.apiKey))fields.apiKey=row.apiKey;
    const keys=(raw,test)=>plain(raw)?Object.fromEntries(Object.entries(raw).filter(([k,v])=>test(k)&&isOrdinaryKey(v))):{};
    const headers=keys(row.headers,keyHeader),env=keys(row.env,keyEnv);
    if(row.transport==='stdio'&&Object.keys(env).length)fields.env=env;
    if(row.transport!=='stdio'&&Object.keys(headers).length)fields.headers=headers;
    if(Object.keys(fields).length)out.push({target,fields});
  }
  return out;
}
function sameTarget(a,b){
  return !!a&&!!b&&a.id===b.id&&a.transport===b.transport&&(a.transport==='stdio'?a.command===b.command&&equal(a.args,b.args):a.url===b.url);
}
function overlayMap(old,incoming,allowed,insensitive=false){
  const out=plain(old)?{...old}:{},keys=new Map(Object.keys(out).map(k=>[insensitive?k.toLowerCase():k,k]));
  let skipped=0;
  for(const [k,v] of Object.entries(incoming||{})){
    if(!allowed(k)){skipped++;continue;}
    const actual=keys.get(insensitive?k.toLowerCase():k)||k;
    if(Object.hasOwn(out,actual)&&!pathFree(out[actual])){skipped++;continue;}
    out[actual]=v;
  }
  return {value:out,skipped};
}
function disableLaunch(x){return {...x,enabled:false,autoStart:false};}
export function restoreMcpStore(raw,incoming,{credentialRows=[],includeKeys=false,options=null}={}){
  const {root,conf,rows}=parseMcpStore(raw);
  if(!Array.isArray(incoming)||!Array.isArray(credentialRows))throw Error('MCP 备份格式不合法');
  const next=rows.map(x=>({...x})),skipped=[],seen=new Set(),changedIds=new Set();
  for(const item of incoming){
    const p=portableMcpConnector(item);
    if(!p||seen.has(p.id.toLowerCase()))throw Error('MCP 备份连接器不合法或重复');
    seen.add(p.id.toLowerCase());
    const index=next.findIndex(x=>x.id.toLowerCase()===p.id.toLowerCase());
    if(index<0){next.push({...p,enabled:false,autoStart:false,permissionMode:'review-all',trustReadOnlyHint:false});changedIds.add(p.id);if(p.enabled!==false)skipped.push({id:p.id,reason:'新连接器已恢复为禁用，确认启动参数和凭据后在宿主启用'});continue;}
    const prev=next[index];
    const same=prev.id===p.id&&prev.transport===p.transport&&(p.transport==='stdio'?prev.command===p.command:(prev.url??prev.baseUrl)===p.url);
    if(!same){skipped.push({id:p.id,reason:'MCP 连接目标不同，保留本机连接与凭据；请在宿主确认修改'});continue;}
    const {args,env,headers,enabled,authType,...metadata}=p;
    // Do not downgrade existing OAuth/bearer or silently turn on a connector.
    // The backup retains enabled intent; actual activation is a host action.
    let updated={...prev,...metadata},launchChanged=false;
    if(enabled===true&&prev.enabled===false)skipped.push({id:p.id,reason:'备份连接器为启用状态，目标机保持禁用，请在宿主确认启用'});
    if(args&&!equal(args,prev.args??[])){
      // Never replace credential-bearing args or an existing local cwd.
      const credentialNames=Object.keys(prev.env||{}).filter(k=>forbiddenName.test(k));
      const replacement=includeKeys&&credentialRows.find(row=>sameTarget(row?.target,{id:p.id,transport:p.transport,command:p.command,args}));
      const covers=credentialNames.every(k=>keyEnv(k)&&isOrdinaryKey(prev.env[k])&&isOrdinaryKey(replacement?.fields?.env?.[k]));
      const directCovered=prev.apiKey===undefined||isOrdinaryKey(prev.apiKey)&&isOrdinaryKey(replacement?.fields?.apiKey);
      if(!safeArgs(prev.args??[])||prev.cwd||!keyAuthMode(prev)||!covers||!directCovered){skipped.push({id:p.id,reason:'本机 MCP 启动参数可能含凭据或路径，保留原值'});}
      else{updated.args=args;launchChanged=true;}
    }
    if(env){
      const merged=overlayMap(prev.env,env,safeEnvName);
      if(merged.skipped)skipped.push({id:p.id,reason:'本机环境变量含不可移植值，保留原值'});
      if(!equal(merged.value,prev.env??{})){updated.env=merged.value;launchChanged=true;}
    }
    if(headers){
      const merged=overlayMap(prev.headers,headers,safeHeaderName,true);
      if(merged.skipped)skipped.push({id:p.id,reason:'本机请求头含不可移植值，保留原值'});
      if(!equal(merged.value,prev.headers??{})){updated.headers=merged.value;launchChanged=true;}
    }
    if(launchChanged||p.enabled===false)updated=disableLaunch(updated);
    if(!equal(updated,prev)){next[index]=updated;changedIds.add(p.id);}
  }
  if(includeKeys){
    const ids=new Set();
    for(const entry of credentialRows){
      const target=entry?.target,fields=entry?.fields;
      if(!idSafe(target?.id)||!plain(fields)||ids.has(target.id.toLowerCase()))throw Error('MCP API Key 备份格式非法');
      ids.add(target.id.toLowerCase());
      const idx=next.findIndex(x=>x.id===target.id);
      if(idx<0||!sameTarget(keyTarget(next[idx]),target)||!keyAuthMode(next[idx])){skipped.push({id:target.id,reason:'MCP API Key 目标不匹配或使用本机认证，未恢复'});continue;}
      const prev=next[idx];let updated={...prev};
      if(Object.hasOwn(fields,'apiKey')){
        if(isOrdinaryKey(fields.apiKey)&&(!prev.apiKey||isOrdinaryKey(prev.apiKey)))updated.apiKey=fields.apiKey;
        else skipped.push({id:target.id,reason:'API Key 已封存或不是普通用户密钥，保留本机值'});
      }
      for(const [kind,allowed] of [['headers',keyHeader],['env',keyEnv]]){
        if(!plain(fields[kind])||kind==='headers'&&target.transport==='stdio'||kind==='env'&&target.transport!=='stdio')continue;
        const out=plain(prev[kind])?{...prev[kind]}:{};
        for(const [k,v] of Object.entries(fields[kind])){
          const actual=kind==='headers'?(Object.keys(out).find(x=>x.toLowerCase()===k.toLowerCase())||k):k;
          if(allowed(k)&&isOrdinaryKey(v)&&(!out[actual]||isOrdinaryKey(out[actual])))out[actual]=v;
          else skipped.push({id:target.id,reason:'部分密钥字段不可移植，保留本机值'});
        }
        if(!equal(out,prev[kind]??{}))updated[kind]=out;
      }
      if(!equal(updated,prev)){updated=disableLaunch(updated);next[idx]=updated;changedIds.add(target.id);}
    }
  }
  const nextConf={...conf};
  const portableOptions=portableMcpOptions(options);
  for(const k of ['deferEnabled','deferThreshold'])if(Object.hasOwn(portableOptions,k))nextConf[k]=portableOptions[k];
  if(portableOptions.enabled===false)nextConf.enabled=false;
  else if(portableOptions.enabled===true&&conf.enabled!==true)skipped.push({id:'@mcp',reason:'备份全局 MCP 为启用状态，目标机保持关闭，请在宿主确认启用'});
  const optionsChanged=!equal(nextConf,conf);
  if(!changedIds.size&&!optionsChanged)return {data:root,changed:0,skipped};
  if(Object.hasOwn(conf,'connectors'))nextConf.connectors=next;
  if(Object.hasOwn(conf,'servers'))nextConf.servers=next;
  return {data:{...root,mcp:nextConf},changed:changedIds.size+(optionsChanged?1:0),skipped};
}
// An unobserved/sealed store is not proof that the user's previous backup
// should be deleted. Likewise, deselecting credentials must not erase them.
export function preserveMcpBackup(next,prior){
  const out={...(next||{})};
  for(const name of [MCP_CONFIG,MCP_KEYS]){
    const prev=prior?.[name],cur=out[name];
    if(!prev)continue;
    if(!cur){out[name]=prev;continue;}
    if(cur.coverage==='partial'&&Array.isArray(cur.data?.connectors)&&Array.isArray(prev.data?.connectors)){
      const id=x=>name===MCP_KEYS?x.target?.id:x.id;
      const map=new Map(prev.data.connectors.map(x=>[id(x),x]));
      for(const x of cur.data.connectors)map.set(id(x),x);
      out[name]={...cur,data:{...cur.data,connectors:[...map.values()]}};
    }
  }
  return out;
}
