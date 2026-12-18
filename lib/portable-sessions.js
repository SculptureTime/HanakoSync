// Session entries are a graph, not a transcript. Preserve order and parent IDs.
import {createHash} from 'node:crypto';
export function sessionEntryDay(entry){
  const raw=entry?.timestamp??entry?.message?.timestamp;
  if(typeof raw!=='string'&&typeof raw!=='number')return 'undated';
  const d=new Date(raw);return Number.isFinite(d.getTime())?d.toISOString().slice(0,10):'undated';
}
export function sessionDays(entries){return [...new Set((entries||[]).map(sessionEntryDay))].sort();}
export function nativeSessionFile(row,agentId,cwd=''){
  if(row?.meta?.syncEntryFormat!=='session:entries'||row.meta.agentId!==agentId||row.meta.ownerPluginId||['private','plugin_private'].includes(row.meta.visibility)||row.meta.agentDeleted||!Array.isArray(row.messages)||!row.messages.length||row.meta.entryRedacted===true)throw Error('会话来源或正文不完整');
  if(row.meta.domain&&row.meta.domain!=='desktop'||row.meta.kind&&row.meta.kind!=='chat')throw Error('非普通桌面会话');
  const entries=row.messages,header=entries[0]?.type==='session'?entries[0]:null,body=header?entries.slice(1):entries;
  const seen=new Set();
  for(const e of body){
    if(!e||typeof e.type!=='string'||typeof e.id!=='string'||!e.id||seen.has(e.id)||!(e.parentId===null||seen.has(e.parentId)))throw Error('会话树条目或父节点不完整');
    seen.add(e.id);
  }
  // Hana stores a non-tail branch head in its own manifest database.
  // Do not fake that protected database or silently switch the active branch.
  let ordered=body;
  if((body.at(-1)?.id??null)!==row.meta.leafId){
    // A genuine terminal fork can be moved to the physical tail without
    // changing any parent edge. A selected internal node cannot: preserve
    // its archive and require a native branch-head interface instead.
    const leaf=body.find(e=>e.id===row.meta.leafId);
    if(!leaf||body.some(e=>e.parentId===leaf.id))throw Error('非尾部活动分支需原生分支接口，保留备份未写入');
    ordered=[...body.filter(e=>e!==leaf),leaf];
  }
  if(Object.keys(row.files||{}).length)throw Error('外部附件尚未验证原生恢复');
  const hash=createHash('sha256').update(row.id).digest('hex');
  const timestamp=header?.timestamp||body[0]?.timestamp;
  if(typeof timestamp!=='string'||!Number.isFinite(Date.parse(timestamp)))throw Error('会话时间无效');
  const id=hash.slice(0,8)+'-'+hash.slice(8,12)+'-4'+hash.slice(13,16)+'-8'+hash.slice(17,20)+'-'+hash.slice(20,32);
  const safeHeader={type:'session',version:3,id,timestamp,cwd};
  const text=[safeHeader,...ordered].map(e=>JSON.stringify(e)).join('\n')+'\n';
  return {name:'hanakosync-'+hash+'.jsonl',text};
}
