// 1.6.60-beta MCP config store: plugin-data/mcp/config.json, key "mcp".
// Never export tokens, headers, env, OAuth state, tool approvals or runtime caches.
import {hasAgentLocalCredential} from './host/adapter.js';
const plain=x=>!!x&&typeof x==='object'&&!Array.isArray(x);
const idSafe=x=>typeof x==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.-]{0,199}$/.test(x)&&!['__proto__','constructor','prototype'].includes(x.toLowerCase());
const safeText=x=>typeof x==='string'&&x.length<=2048&&!/[\r\n\0]/.test(x)&&!hasAgentLocalCredential(x);
export function parseMcpStore(text){
  if(/^\s*HANA-SECRET-/i.test(text))throw Error('MCP 配置已封存，不能直接恢复');
  const root=JSON.parse(text);
  if(!plain(root)||!plain(root.mcp))throw Error('MCP 存储结构未验证');
  const conf=root.mcp, rows=conf.connectors??conf.servers;
  if(!Array.isArray(rows)||rows.length>300)throw Error('MCP 连接器列表不合法');
  const seen=new Set();
  for(const x of rows){if(!plain(x)||!idSafe(x.id)||seen.has(x.id.toLowerCase()))throw Error('MCP 连接器 ID 不合法或重复');seen.add(x.id.toLowerCase());}
  return {root,conf,rows};
}
function endpoint(s){
  if(!safeText(s))return undefined;
  try{const u=new URL(s);if(!['http:','https:'].includes(u.protocol)||u.username||u.password||u.search||u.hash)return undefined;return s;}catch{return undefined;}
}
export function portableMcpConnector(x){
  if(!plain(x)||!idSafe(x.id)||!['remote','streamable-http','sse','stdio'].includes(x.transport))return null;
  const out={id:x.id,transport:x.transport};
  for(const k of ['name','description'])if(safeText(x[k]))out[k]=x[k];
  if(typeof x.timeout==='number'&&Number.isFinite(x.timeout)&&x.timeout>0&&x.timeout<=3600)out.timeout=x.timeout;
  if(typeof x.autoReconnect==='boolean')out.autoReconnect=x.autoReconnect;
  if(x.transport==='stdio'){
    // Only portable executable names; arguments may carry tokens or paths,
    // so no automatic copy of env, args, cwd or executable paths.
    if(typeof x.command!=='string'||!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,100}$/.test(x.command))return null;
    out.command=x.command;
  }else{
    const url=endpoint(x.url??x.baseUrl);if(!url)return null;out.url=url;
  }
  return out;
}
export function portableMcpRows(rows){return rows.map(portableMcpConnector).filter(Boolean);}
export function restoreMcpStore(raw, incoming){
  const {root,conf,rows}=parseMcpStore(raw);
  if(!Array.isArray(incoming)||incoming.length>300)throw Error('MCP 备份格式不合法');
  const next=[...rows], skipped=[],seen=new Set();let changed=0;
  for(const item of incoming){
    const p=portableMcpConnector(item);
    if(!p||seen.has(p.id.toLowerCase()))throw Error('MCP 备份连接器不合法或重复');
    seen.add(p.id.toLowerCase());
    const index=next.findIndex(x=>x.id.toLowerCase()===p.id.toLowerCase());
    if(index<0){next.push({...p,enabled:false,autoStart:false,permissionMode:'review-all',trustReadOnlyHint:false});changed++;continue;}
    const prev=next[index];
    // Never transfer target credentials to a different endpoint/command.
    const same=prev.id===p.id&&prev.transport===p.transport&&(p.transport==='stdio'?prev.command===p.command:(prev.url??prev.baseUrl)===p.url);
    if(!same){skipped.push({id:p.id,reason:'MCP 连接目标不同，保留本机连接与凭据；请在宿主确认修改'});continue;}
    const updated={...prev,...p};
    if(JSON.stringify(updated)!==JSON.stringify(prev)){next[index]=updated;changed++;}
  }
  if(!changed)return {data:root,changed,skipped};
  const nextConf={...conf,connectors:next};
  if(Object.hasOwn(conf,'servers'))nextConf.servers=next;
  return {data:{...root,mcp:nextConf},changed,skipped};
}
