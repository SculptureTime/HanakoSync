import {indexedJsonBlocks} from './indexed-backup.js';
import {writeFramedJson,readFramedJson,isFramedJson} from './framed-json.js';
import {createDecipheriv,createHash,randomBytes} from 'node:crypto';
import {lstat,mkdir,readFile,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {gunzipSync} from 'node:zlib';
import {SYNC_DOMAINS} from './host-store.js';
import {restoreNativeModelFields,sanitizeModelSpec} from './host/adapter.js';
import {nativeAgentConfigFields,nativeAgentProfileFields,nativeAgentProfileProjection} from './native-agents.js';
import {packageIdentity,packageMeta,rolePackageRecord,attachPackageRecords,packageRecords} from './install-packages.js';
import {mergePreviousPortableConfig,sameInstallation,preservePreviousRole} from './portable-extension-config.js';
import {MCP_CONFIG,MCP_KEYS,preserveMcpBackup} from './portable-mcp.js';

const BASE_AAD = Buffer.from('hanako-sync:sync-base:v1');

export function canonicalJson(value) {
  if (value === null || value === undefined || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map((item) => canonicalJson(item)).join(',') + ']';
  }
  const keys = Object.keys(value).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
}

export function snapshotFingerprint(snapshot) {
  if (!snapshot) {
    return 'empty';
  }
  const body = {
    scope: Array.isArray(snapshot.scope) ? [...snapshot.scope].sort() : [],
    domainStatus: snapshot.domainStatus || {},
    providers: snapshot.providers || [],
    providerFiles: snapshot.providerFiles || {},
    agents: snapshot.agents || [],
    roles: snapshot.roles || [],
    settings: snapshot.settings || {},
    skills: snapshot.skills || [],
    extensions: snapshot.extensions || [],
    schedules: snapshot.schedules || [],
    workspaces:snapshot.workspaces||[],
    sessions: snapshot.sessions || [],
  };
  const hash=createHash('sha256');for(const piece of indexedJsonBlocks(body))hash.update(piece);return hash.digest('hex');
}

// Snapshots are JSON-compatible. Compare structurally instead of building
// two complete canonical JSON strings; copy containers without serializing
// the entire snapshot (immutable text values can be shared).
function sameValue(a,b){
  if(a===b)return true;
  if(a===null||b===null||typeof a!=='object'||typeof b!=='object'){
    if(a!==null&&typeof a==='object'||b!==null&&typeof b==='object')return false;
    return JSON.stringify(a)===JSON.stringify(b);
  }
  if(Array.isArray(a)!==Array.isArray(b))return false;
  if(Array.isArray(a)){if(a.length!==b.length)return false;for(let i=0;i<a.length;i++)if(!sameValue(a[i],b[i]))return false;return true;}
  const ak=Object.keys(a),bk=Object.keys(b);if(ak.length!==bk.length)return false;
  return ak.every(k=>Object.hasOwn(b,k)&&sameValue(a[k],b[k]));
}
function clone(value){
  if(value===undefined)return undefined;
  if(value===null||typeof value!=='object')return typeof value==='number'&&!Number.isFinite(value)?null:value;
  if(typeof value.toJSON==='function')return clone(value.toJSON());
  if(Array.isArray(value))return Array.from(value,x=>x===undefined||typeof x==='function'||typeof x==='symbol'?null:clone(x));
  const out={};
  for(const k of Object.keys(value)){const v=value[k];if(v===undefined||typeof v==='function'||typeof v==='symbol')continue;Object.defineProperty(out,k,{value:clone(v),writable:true,configurable:true,enumerable:true});}
  return out;
}

function domainStateOf(snapshot, domain) {
  if (!snapshot) {
    return 'excluded';
  }
  if (snapshot.domainStatus && typeof snapshot.domainStatus[domain] === 'string') {
    return snapshot.domainStatus[domain];
  }
  if (snapshot.version === 1) {
    return domain === 'providers' ? 'complete' : 'excluded';
  }
  if(['schedules','workspaces'].includes(domain)&&!Array.isArray(snapshot[domain]))return 'excluded';
  return 'complete';
}

function summarizeValue(val, fieldPath) {
  if (val === undefined || val === null) {
    return '不存在';
  }
  if (/^sessions(?:\.|$)/.test(fieldPath)) return '会话内容已隐藏（加密同步）';
  if (/^workspaces(?:\.|$)/.test(fieldPath)) return '工作区规则已隐藏（加密同步）';
  if (/^schedules(?:\.|$)/.test(fieldPath)) return '任务定义已隐藏（加密同步）';
  if (/^extensions(?:\.|$)/.test(fieldPath)) return '扩展记录已隐藏（加密同步）';
  if (/^settings\.mcp-(?:credentials|connectors)\.json(?:\.|$)/.test(fieldPath))return 'MCP 配置已隐藏（加密同步）';
  if (fieldPath.endsWith('.apiKey')) {
    return val ? '已配置（加密隐藏）' : '未配置';
  }
  if (/\.headers(?:\.|$)/i.test(fieldPath) || /^providers\..*\.extra(?:\.|$)/i.test(fieldPath) || /^providerFiles(?:\.|$)/.test(fieldPath)) {
    return '配置内容已隐藏（加密同步）';
  }
  if (typeof val === 'string') {
    return val.length > 60 ? val.slice(0, 57) + '...' : val;
  }
  if (typeof val === 'number' || typeof val === 'boolean') {
    return String(val);
  }
  if (Array.isArray(val)) {
    return val.length <= 4 ? val.join(', ') : val.length + ' 项';
  }
  if (typeof val === 'object') {
    if (val.contextWindow !== undefined || val.maxTokens !== undefined) {
      const parts = [];
      if (val.contextWindow !== undefined) {
        parts.push('上下文 ' + val.contextWindow);
      }
      if (val.maxTokens !== undefined) {
        parts.push('输出 ' + val.maxTokens);
      }
      if (val.reasoning !== undefined) {
        parts.push('推理 ' + (val.reasoning ? '开' : '关'));
      }
      return parts.join(' / ');
    }
    if (Array.isArray(val.models)) {
      return val.models.length + ' 个模型' + (val.apiKey ? '（含 Key）' : '');
    }
    if (val.files && typeof val.files === 'object') {
      return Object.keys(val.files).length + ' 个文件';
    }
    const keys = Object.keys(val);
    return keys.length <= 4 ? keys.map((k) => k + '=' + String(val[k])).join(', ') : keys.length + ' 项字段';
  }
  return String(val);
}

// 统一选择语义：local(本地不变/云端更新) | remote(本地更新/云端不变) | skip(本地不变/云端不变/基准不变)
function applyChoiceTriple(choice, baseVal, localVal, remoteVal, ctx, itemId) {
  if (choice === 'skip') {
    ctx.skippedIds.push(itemId);
    return {local: clone(localVal), remote: clone(remoteVal), base: clone(baseVal)};
  }
  if (choice === 'remote') {
    return {local: clone(remoteVal), remote: clone(remoteVal), base: clone(remoteVal)};
  }
  return {local: clone(localVal), remote: clone(localVal), base: clone(localVal)};
}

function resolveConflictTriple(conflictId, baseVal, localVal, remoteVal, ctx, meta) {
  const explicit = ctx.decisions?.[conflictId];
  let choice;
  if (explicit === 'local' || explicit === 'remote' || explicit === 'skip') {
    choice = explicit;
  } else if (ctx.strategy === 'remote') {
    choice = 'remote';
  } else {
    choice = 'local';
  }

  ctx.conflicts.push({
    id: conflictId,
    path: conflictId,
    domain: meta.domain,
    entityId: meta.entityId,
    kind: meta.kind || 'conflict',
    title: meta.title || meta.entityId,
    detail: meta.detail || '双端同时修改',
    localSummary: summarizeValue(localVal, conflictId),
    remoteSummary: summarizeValue(remoteVal, conflictId),
    resolution: choice,
  });

  ctx.planItems.push({
    id: conflictId,
    domain: meta.domain,
    entityId: meta.entityId,
    kind: meta.kind || 'conflict',
    title: meta.title || meta.entityId,
    detail: meta.detail || '双端同时修改',
    localSummary: summarizeValue(localVal, conflictId),
    remoteSummary: summarizeValue(remoteVal, conflictId),
    defaultChoice: choice,
  });

  return applyChoiceTriple(choice, baseVal, localVal, remoteVal, ctx, conflictId);
}

function recordPlanAndResolve(ctx, {id, domain, entityId, kind, title, detail, baseVal, localVal, remoteVal, defaultChoice}) {
  const explicit = ctx.decisions?.[id];
  const choice = explicit === 'local' || explicit === 'remote' || explicit === 'skip' ? explicit : defaultChoice;
  ctx.planItems.push({
    id,
    domain,
    entityId,
    kind,
    title,
    detail,
    localSummary: summarizeValue(localVal, id),
    remoteSummary: summarizeValue(remoteVal, id),
    defaultChoice: choice,
  });
  return applyChoiceTriple(choice, baseVal, localVal, remoteVal, ctx, id);
}

function mergeLeafTriple(baseVal, localVal, remoteVal, ctx, conflictId, meta) {
  const localSameBase = sameValue(localVal, baseVal);
  const remoteSameBase = sameValue(remoteVal, baseVal);
  if (sameValue(localVal, remoteVal)) {
    const v = clone(localVal);
    return {local: v, remote: clone(v), base: clone(v)};
  }
  if (localSameBase && !remoteSameBase) {
    return recordPlanAndResolve(ctx, {id: conflictId, ...meta, kind: 'modify', detail: '远端已更新', baseVal, localVal, remoteVal, defaultChoice: 'remote'});
  }
  if (!localSameBase && remoteSameBase) {
    return recordPlanAndResolve(ctx, {id: conflictId, ...meta, kind: 'modify', detail: '本地已更新', baseVal, localVal, remoteVal, defaultChoice: 'local'});
  }
  return resolveConflictTriple(conflictId, baseVal, localVal, remoteVal, ctx, meta);
}

function mergeRecordMapTriple(baseMap, localMap, remoteMap, ctx, prefix, {deepObjects = false, allowDelete = true, domain = 'settings', entityId = ''} = {}) {
  const b = baseMap && typeof baseMap === 'object' ? baseMap : {};
  const l = localMap && typeof localMap === 'object' ? localMap : {};
  const r = remoteMap && typeof remoteMap === 'object' ? remoteMap : {};
  const keys = [...new Set([...Object.keys(b), ...Object.keys(l), ...Object.keys(r)])].sort();
  const outL = {};
  const outR = {};
  const outB = {};

  function assign(key, triple) {
    if (triple.local !== undefined) {
      outL[key] = triple.local;
    }
    if (triple.remote !== undefined) {
      outR[key] = triple.remote;
    }
    if (triple.base !== undefined) {
      outB[key] = triple.base;
    }
  }

  for (const key of keys) {
    const hasB = Object.hasOwn(b, key);
    const hasL = Object.hasOwn(l, key);
    const hasR = Object.hasOwn(r, key);
    const path = prefix + '.' + key;
    const meta = {domain, entityId: entityId || key, title: entityId || key, detail: '配置存在差异'};

    if (hasL && hasR) {
      if (deepObjects && l[key] && r[key] && typeof l[key] === 'object' && typeof r[key] === 'object' && !Array.isArray(l[key]) && !Array.isArray(r[key])) {
        const bObj = hasB && b[key] && typeof b[key] === 'object' && !Array.isArray(b[key]) ? b[key] : {};
        assign(key, mergeRecordMapTriple(bObj, l[key], r[key], ctx, path, {deepObjects: true, allowDelete, domain, entityId: entityId || key}));
      } else {
        assign(key, mergeLeafTriple(hasB ? b[key] : undefined, l[key], r[key], ctx, path, meta));
      }
    } else if (hasL && !hasR) {
      if (!hasB || !allowDelete) {
        assign(key, recordPlanAndResolve(ctx, {id: path, ...meta, kind: 'add', detail: '仅本地存在', baseVal: hasB ? b[key] : undefined, localVal: l[key], remoteVal: undefined, defaultChoice: 'local'}));
      } else if (!sameValue(l[key], b[key])) {
        assign(key, resolveConflictTriple(path, b[key], l[key], undefined, ctx, {...meta, detail: '本地修改而远端已删除'}));
      } else {
        assign(key, recordPlanAndResolve(ctx, {id: path, ...meta, kind: 'delete', detail: '远端已删除', baseVal: b[key], localVal: l[key], remoteVal: undefined, defaultChoice: 'remote'}));
      }
    } else if (!hasL && hasR) {
      if (!hasB || !allowDelete) {
        assign(key, recordPlanAndResolve(ctx, {id: path, ...meta, kind: 'add', detail: '仅远端存在', baseVal: hasB ? b[key] : undefined, localVal: undefined, remoteVal: r[key], defaultChoice: 'remote'}));
      } else if (!sameValue(r[key], b[key])) {
        assign(key, resolveConflictTriple(path, b[key], undefined, r[key], ctx, {...meta, detail: '本地已删除而远端已修改'}));
      } else {
        assign(key, recordPlanAndResolve(ctx, {id: path, ...meta, kind: 'delete', detail: '本地已删除', baseVal: b[key], localVal: undefined, remoteVal: r[key], defaultChoice: 'local'}));
      }
    }
  }
  return {local: outL, remote: outR, base: outB};
}

function messageFingerprint(msg) {
  if (msg && typeof msg.id === 'string' && msg.id) {
    return 'id:' + msg.id;
  }
  return 'hash:' + createHash('sha256').update(canonicalJson(msg)).digest('hex').slice(0, 16);
}

function mergeSessionMessages(baseMsgs, localMsgs, remoteMsgs, allowDelete) {
  const combined = [...(Array.isArray(localMsgs) ? localMsgs : []), ...(Array.isArray(remoteMsgs) ? remoteMsgs : [])];
  const baseKeys = new Set((Array.isArray(baseMsgs) ? baseMsgs : []).map(messageFingerprint));
  const localKeys = new Set((Array.isArray(localMsgs) ? localMsgs : []).map(messageFingerprint));
  const remoteKeys = new Set((Array.isArray(remoteMsgs) ? remoteMsgs : []).map(messageFingerprint));
  const seen = new Map();
  for (const msg of combined) {
    const key = messageFingerprint(msg);
    if (allowDelete) {
      const deletedOnLocal = baseKeys.has(key) && !localKeys.has(key);
      const deletedOnRemote = baseKeys.has(key) && !remoteKeys.has(key);
      if (deletedOnLocal || deletedOnRemote) {
        continue;
      }
    }
    if (!seen.has(key)) {
      seen.set(key, clone(msg));
    }
  }
  return [...seen.values()].sort((a, b) => {
    const ta = Date.parse(a?.createdAt || a?.timestamp || '') || 0;
    const tb = Date.parse(b?.createdAt || b?.timestamp || '') || 0;
    return ta - tb;
  });
}

// Single-direction recovery: entity identity determines membership; priority
// determines every differing field of a matched entity, including absence.
// This deliberately does not change the three-way synchronization algorithm.
function mergeRestoreProviderDomain(local, backup, ctx, complete) {
  const left = new Map((local || []).map(p => [p.id, p]));
  const right = new Map((backup || []).map(p => [p.id, p]));
  const result = [];
  const stat = {addedFromLocal:0,addedFromRemote:0,merged:0,deleted:0};
  const protectedProvider = p => p && (/oauth|codex/i.test(p.id) || p.isOAuth || /oauth/i.test(p.extra?.authType || '') || p.oauth);
  const safeKey = k => !['__proto__','constructor','prototype'].includes(k);
  function choose(pid, mid, section, field, lv, rv, exact) {
    if (sameValue(lv,rv)) return clone(lv);
    // A partial/old snapshot is not evidence that an uncollected field was absent.
    if (!exact && (lv===undefined || rv===undefined)) return clone(lv===undefined?rv:lv);
    const id='restore-field:'+JSON.stringify([pid,mid,section,field]);
    const title=[pid,mid,field].filter(Boolean).join(' / ');
    const sensitive=section==='extra' || field==='apiKey' || /header|token|secret|credential|password/i.test(field);
    const display=v=>v===undefined?'不存在':sensitive?'已配置（内容隐藏）':summarizeValue(v,'model.'+field);
    const choice=ctx.strategy==='manual' && ['local','remote','skip'].includes(ctx.decisions?.[id])
      ? ctx.decisions[id] : ctx.strategy==='remote'?'remote':'local';
    const item={id,path:id,domain:'providers',entityId:pid,kind:'conflict',title,detail:'配置字段不同',
      localSummary:display(lv),remoteSummary:display(rv),defaultChoice:choice};
    ctx.planItems.push(item);ctx.conflicts.push({...item,resolution:choice});
    if(choice==='skip')ctx.skippedIds.push(id);
    return clone(choice==='remote'?rv:lv);
  }
  function fields(pid,mid,section,l,r,exact,excluded=[]) {
    const out={};
    for(const k of new Set([...Object.keys(l||{}),...Object.keys(r||{})])){
      if(!safeKey(k)||excluded.includes(k))continue;
      const v=choose(pid,mid,section,k,Object.hasOwn(l||{},k)?l[k]:undefined,Object.hasOwn(r||{},k)?r[k]:undefined,exact);
      if(v!==undefined)Object.defineProperty(out,k,{value:v,enumerable:true,writable:true,configurable:true});
    }
    return out;
  }
  function add(pid,mid,value){
    const id='restore-add:'+JSON.stringify([pid,mid]);
    const choice=ctx.strategy==='manual'&&['local','skip'].includes(ctx.decisions?.[id])?ctx.decisions[id]:'remote';
    ctx.planItems.push({id,domain:'providers',entityId:pid,kind:'add',title:mid?pid+' / '+mid:pid,
      detail:mid?'备份独有模型':'备份独有供应商',localSummary:'不存在',remoteSummary:'已备份',defaultChoice:choice});
    if(choice==='skip')ctx.skippedIds.push(id);
    return choice==='remote'?clone(value):undefined;
  }
  for(const pid of [...new Set([...left.keys(),...right.keys()])].sort()){
    if(!safeKey(pid))continue;
    const l=left.get(pid),r=right.get(pid);
    if(protectedProvider(l)||protectedProvider(r)){if(l)result.push(clone(l));continue;}
    if(!r){result.push(clone(l));stat.addedFromLocal++;continue;}
    if(!l){const p=add(pid,null,r);if(p)result.push(p);stat.addedFromRemote++;continue;}
    const native=l.extra?.localProviderPlugin===true||r.extra?.localProviderPlugin===true;
    const exact=complete&&(!native||(l.extra?.localProviderPlugin===true&&r.extra?.localProviderPlugin===true));
    const p={id:pid,models:[],baseUrl:choose(pid,null,'provider','baseUrl',l.baseUrl,r.baseUrl,exact)||'',
      api:choose(pid,null,'provider','api',l.api,r.api,exact)||''};
    const extra=fields(pid,null,'extra',l.extra,r.extra,exact,['localProviderPlugin','authType']);
    if(native)extra.localProviderPlugin=true;
    if(Object.keys(extra).length)p.extra=extra;
    // A missing API Key may mean it was deliberately excluded from backup.
    // Preserve it; actual backed-up keys still participate in conflict selection.
    const key=l.apiKey!==undefined&&r.apiKey!==undefined?choose(pid,null,'provider','apiKey',l.apiKey,r.apiKey,true):r.apiKey??l.apiKey;
    if(key!==undefined)p.apiKey=key;
    const lm=new Set(l.models||[]),rm=new Set(r.models||[]),specs={};
    for(const mid of [...new Set([...lm,...rm])].sort()){
      if(!safeKey(mid))continue;
      let spec;
      if(!rm.has(mid)){spec=clone(l.modelSpecs?.[mid]);}
      else if(!lm.has(mid)){if(!add(pid,mid,mid))continue;spec=clone(r.modelSpecs?.[mid]);}
      else{spec=fields(pid,mid,'model',l.modelSpecs?.[mid],r.modelSpecs?.[mid],exact,['id']);
        if(l.modelSpecs?.[mid]?.id!==undefined||r.modelSpecs?.[mid]?.id!==undefined)spec.id=mid;}
      p.models.push(mid);
      if(spec&&Object.keys(spec).length)Object.defineProperty(specs,mid,{value:spec,enumerable:true,writable:true,configurable:true});
    }
    if(Object.keys(specs).length)p.modelSpecs=specs;
    result.push(p);stat.merged++;
  }
  return {local:result,remote:clone(backup||[]),base:clone(local||[]),stat};
}

function mergeProviderTriple(b, l, r, ctx, allowDelete) {
  const id = l?.id || r?.id || b?.id;
  const specsT = mergeRecordMapTriple(b?.modelSpecs || {}, l?.modelSpecs || {}, r?.modelSpecs || {}, ctx, 'providers.' + id + '.modelSpecs', {deepObjects: true, allowDelete, domain: 'providers', entityId: id});
  const baseModels = new Set(b?.models || []);
  const localModels = new Set(l?.models || []);
  const remoteModels = new Set(r?.models || []);
  const allModelIds = new Set([...Object.keys(specsT.local), ...Object.keys(specsT.remote), ...localModels, ...remoteModels]);
  const modelsL = [];
  const modelsR = [];
  const modelsB = [];

  for (const mid of [...allModelIds].sort()) {
    const inB = baseModels.has(mid);
    const inL = localModels.has(mid);
    const inR = remoteModels.has(mid);
    const itemId = 'providers.' + id + '.models.' + mid;
    if (inL && inR) {
      modelsL.push(mid);
      modelsR.push(mid);
      modelsB.push(mid);
    } else if (inL && !inR) {
      const t = !inB || !allowDelete
        ? recordPlanAndResolve(ctx, {id: itemId, domain: 'providers', entityId: id, kind: 'add', title: id + ' / ' + mid, detail: '仅本地存在模型', baseVal: inB ? mid : undefined, localVal: mid, remoteVal: undefined, defaultChoice: 'local'})
        : recordPlanAndResolve(ctx, {id: itemId, domain: 'providers', entityId: id, kind: 'delete', title: id + ' / ' + mid, detail: '远端已移除模型', baseVal: mid, localVal: mid, remoteVal: undefined, defaultChoice: 'remote'});
      if (t.local) {
        modelsL.push(mid);
      }
      if (t.remote) {
        modelsR.push(mid);
      }
      if (t.base) {
        modelsB.push(mid);
      }
    } else if (!inL && inR) {
      const t = !inB || !allowDelete
        ? recordPlanAndResolve(ctx, {id: itemId, domain: 'providers', entityId: id, kind: 'add', title: id + ' / ' + mid, detail: '仅远端存在模型', baseVal: inB ? mid : undefined, localVal: undefined, remoteVal: mid, defaultChoice: 'remote'})
        : recordPlanAndResolve(ctx, {id: itemId, domain: 'providers', entityId: id, kind: 'delete', title: id + ' / ' + mid, detail: '本地已移除模型', baseVal: mid, localVal: undefined, remoteVal: mid, defaultChoice: 'local'});
      if (t.local) {
        modelsL.push(mid);
      }
      if (t.remote) {
        modelsR.push(mid);
      }
      if (t.base) {
        modelsB.push(mid);
      }
    }
  }

  const baseUrlT = mergeLeafTriple(b?.baseUrl || '', l?.baseUrl || '', r?.baseUrl || '', ctx, 'providers.' + id + '.baseUrl', {domain: 'providers', entityId: id, title: id, detail: 'Base URL 不同'});
  const apiT = mergeLeafTriple(b?.api || '', l?.api || '', r?.api || '', ctx, 'providers.' + id + '.api', {domain: 'providers', entityId: id, title: id, detail: 'API 类型不同'});
  const extraT = mergeRecordMapTriple(b?.extra || {}, l?.extra || {}, r?.extra || {}, ctx, 'providers.' + id + '.extra', {deepObjects: true, allowDelete, domain: 'providers', entityId: id});

  let keyT;
  if (l?.apiKey !== undefined && r?.apiKey !== undefined) {
    keyT = mergeLeafTriple(b?.apiKey, l.apiKey, r.apiKey, ctx, 'providers.' + id + '.apiKey', {domain: 'providers', entityId: id, title: id, detail: 'API Key 不同'});
  } else if (l?.apiKey !== undefined) {
    keyT = {local: l.apiKey, remote: l.apiKey, base: l.apiKey};
  } else if (r?.apiKey !== undefined) {
    keyT = {local: r.apiKey, remote: r.apiKey, base: r.apiKey};
  } else {
    keyT = {local: undefined, remote: undefined, base: undefined};
  }

  function build(models, specs, baseUrl, api, extra, apiKey) {
    const cleanSpecs = {};
    for (const mid of models) {
      if (specs[mid]) {
        cleanSpecs[mid] = specs[mid];
      }
    }
    const obj = {id, models, baseUrl: baseUrl || '', api: api || ''};
    if (Object.keys(cleanSpecs).length > 0) {
      obj.modelSpecs = cleanSpecs;
    }
    if (Object.keys(extra).length > 0) {
      obj.extra = extra;
    }
    if (apiKey !== undefined) {
      obj.apiKey = apiKey;
    }
    return obj;
  }

  return {
    local: build(modelsL, specsT.local, baseUrlT.local, apiT.local, extraT.local, keyT.local),
    remote: build(modelsR, specsT.remote, baseUrlT.remote, apiT.remote, extraT.remote, keyT.remote),
    base: build(modelsB, specsT.base, baseUrlT.base, apiT.base, extraT.base, keyT.base),
  };
}

function mergeKeyedEntitiesTriple(baseList, localList, remoteList, ctx, domainName, mergeOne, allowDelete) {
  const bMap = new Map((Array.isArray(baseList) ? baseList : []).map((x) => [x.id, x]));
  const lMap = new Map((Array.isArray(localList) ? localList : []).map((x) => [x.id, x]));
  const rMap = new Map((Array.isArray(remoteList) ? remoteList : []).map((x) => [x.id, x]));
  const ids = [...new Set([...bMap.keys(), ...lMap.keys(), ...rMap.keys()])].sort();
  const outL = [];
  const outR = [];
  const outB = [];
  const stat = {addedFromLocal: 0, addedFromRemote: 0, merged: 0, deleted: 0};

  function pushTriple(t) {
    if (t.local !== undefined) {
      outL.push(t.local);
    }
    if (t.remote !== undefined) {
      outR.push(t.remote);
    }
    if (t.base !== undefined) {
      outB.push(t.base);
    }
  }

  for (const id of ids) {
    const b = bMap.get(id);
    const l = lMap.get(id);
    const r = rMap.get(id);
    const itemId = domainName + '.' + id;
    const meta = {domain: domainName, entityId: id, title: id};

    if (l && r) {
      pushTriple(mergeOne(b, l, r, ctx, allowDelete));
      stat.merged++;
    } else if (l && !r) {
      if (!b || !allowDelete) {
        pushTriple(recordPlanAndResolve(ctx, {id: itemId, ...meta, kind: 'add', detail: '仅本地存在', baseVal: b, localVal: l, remoteVal: undefined, defaultChoice: 'local'}));
        stat.addedFromLocal++;
      } else if (!sameValue(l, b)) {
        pushTriple(resolveConflictTriple(itemId, b, l, undefined, ctx, {...meta, detail: '本地修改而远端已删除'}));
        stat.merged++;
      } else {
        pushTriple(recordPlanAndResolve(ctx, {id: itemId, ...meta, kind: 'delete', detail: '远端已删除', baseVal: b, localVal: l, remoteVal: undefined, defaultChoice: 'remote'}));
        stat.deleted++;
      }
    } else if (!l && r) {
      if (!b || !allowDelete) {
        pushTriple(recordPlanAndResolve(ctx, {id: itemId, ...meta, kind: 'add', detail: '仅远端存在', baseVal: b, localVal: undefined, remoteVal: r, defaultChoice: 'remote'}));
        stat.addedFromRemote++;
      } else if (!sameValue(r, b)) {
        pushTriple(resolveConflictTriple(itemId, b, undefined, r, ctx, {...meta, detail: '本地已删除而远端已修改'}));
        stat.merged++;
      } else {
        pushTriple(recordPlanAndResolve(ctx, {id: itemId, ...meta, kind: 'delete', detail: '本地已删除', baseVal: b, localVal: undefined, remoteVal: r, defaultChoice: 'local'}));
        stat.deleted++;
      }
    }
  }
  return {local: outL, remote: outR, base: outB, stat};
}

// Explicit unchecked items are excluded from comparison, not interpreted as deletion.
export function normalizeSelection(value) {
  if (value == null) return {items: {}, models: [], mediaModels:[], keys: []};
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('同步项目选择格式不合法');
  const validId = x => typeof x === 'string' && x.length > 0 && x.length <= 512;
  const list = xs => {
    if (!Array.isArray(xs) || xs.length > 10000 || !xs.every(validId)) throw new Error('同步项目选择格式不合法');
    return [...new Set(xs)];
  };
  const items = {};
  if (value.items !== undefined) {
    if (!value.items || typeof value.items !== 'object' || Array.isArray(value.items)) throw new Error('同步项目选择格式不合法');
    for (const [d, ids] of Object.entries(value.items)) {
      if (!SYNC_DOMAINS.includes(d)) throw new Error('未知同步数据域');
      items[d] = list(ids);
    }
  }
  const models = value.models ?? [];
  if (!Array.isArray(models) || models.length > 10000 || !models.every(x => Array.isArray(x) && x.length === 2 && x.every(validId))) throw new Error('模型选择格式不合法');
  const mediaModels=value.mediaModels??[],kinds=new Set(['image_generation','video_generation','speech_generation','speech_recognition']);
  if(!Array.isArray(mediaModels)||!mediaModels.every(x=>Array.isArray(x)&&x.length===3&&x.every(validId)&&kinds.has(x[1])))throw Error('媒体模型选择格式不合法');
  return {items, models: [...new Map(models.map(x => [JSON.stringify(x), x])).values()],mediaModels:[...new Map(mediaModels.map(x=>[JSON.stringify(x),x])).values()],keys: list(value.keys ?? [])};
}
export function hasSelection(value) {
  const s = normalizeSelection(value);
  return s.models.length > 0 || s.mediaModels.length>0 || s.keys.length > 0 || Object.values(s.items).some(x => x.length > 0);
}
function selectionSets(value) {
  const s = normalizeSelection(value);
  return {items: Object.fromEntries(Object.entries(s.items).map(([d, ids]) => [d, new Set(ids)])), models: new Set(s.models.map(x => JSON.stringify(x))), mediaModels:new Set(s.mediaModels.map(x=>JSON.stringify(x))),keys: new Set(s.keys), providerScoped: Boolean(s.items.providers?.length || s.models.length || s.mediaModels.length || s.keys.length)};
}
function excludedModel(sel, provider, model) { return sel.models.has(JSON.stringify([provider, model])); }
const mediaId=m=>typeof m==='string'?m:m?.id;
const excludedMedia=(sel,p,kind,id)=>sel.mediaModels.has(JSON.stringify([p,kind,id]));
function isExcluded(sel, d, id) { return sel.items[d]?.has(id) === true; }
export function projectSelection(snapshot, selection) {
  if (!snapshot || !hasSelection(selection)) return snapshot;
  const sel = selectionSets(selection), out = clone(snapshot);
  for (const d of SYNC_DOMAINS) {
    if (d === 'settings') {
      if (out.settings) out.settings = Object.fromEntries(Object.entries(out.settings).filter(([id]) => !isExcluded(sel,d,id)));
    } else if (Array.isArray(out[d])) out[d] = out[d].filter(x => !isExcluded(sel,d,x.id));
  }
  for (const p of out.providers || []) {
    p.models = (p.models || []).filter(id => !excludedModel(sel,p.id,id));
    if (p.modelSpecs) {
      p.modelSpecs = Object.fromEntries(Object.entries(p.modelSpecs).filter(([id]) => !excludedModel(sel,p.id,id)));
      if (!Object.keys(p.modelSpecs).length) delete p.modelSpecs;
    }
    if(p.extra?.media){for(const [kind,conf] of Object.entries(p.extra.media)){if(!Array.isArray(conf?.models))continue;conf.models=conf.models.filter(x=>!excludedMedia(sel,p.id,kind,mediaId(x)));if(!conf.models.length)delete p.extra.media[kind];}if(!Object.keys(p.extra.media).length)delete p.extra.media;if(!Object.keys(p.extra).length)delete p.extra;}
    if (sel.keys.has(p.id)) delete p.apiKey;
  }
  if (sel.providerScoped) out.providerFiles = {};
  return out;
}
// Reinsert only the receiving side's original excluded data.
export function preserveSelection(target, original, selection) {
  if (!target || !hasSelection(selection)) return target;
  const sel = selectionSets(selection), out = projectSelection(target, selection);
  for (const d of SYNC_DOMAINS) {
    if (!sel.items[d]?.size) continue;
    if (d === 'settings') {
      out.settings = {...(out.settings || {})};
      for (const [id,v] of Object.entries(original?.settings || {})) if (isExcluded(sel,d,id)) Object.defineProperty(out.settings,id,{value:clone(v),enumerable:true,writable:true,configurable:true});
    } else {
      const rows = [...(out[d] || []), ...(original?.[d] || []).filter(x => isExcluded(sel,d,x.id)).map(clone)];
      out[d] = rows.sort((a,b) => a.id.localeCompare(b.id));
    }
  }
  const byId = new Map((out.providers || []).map(p => [p.id,p]));
  for (const old of original?.providers || []) {
    if (isExcluded(sel,'providers',old.id)) continue;
    const excluded = (old.models || []).filter(id => excludedModel(sel,old.id,id));
    const keepKey = sel.keys.has(old.id) && old.apiKey !== undefined;
    const media=Object.entries(old.extra?.media||{}).flatMap(([kind,conf])=>{const rows=(conf?.models||[]).filter(x=>excludedMedia(sel,old.id,kind,mediaId(x)));return rows.length?[[kind,rows]]:[];});
    if (!excluded.length && !keepKey&&!media.length) continue;
    let p = byId.get(old.id);
    if (!p) {
      p = {...clone(old), models: []};
      delete p.modelSpecs;
      delete p.apiKey;
      if(p.extra?.media)delete p.extra.media;
      (out.providers ||= []).push(p);
      byId.set(p.id,p);
    }
    p.models = [...new Set([...(p.models || []), ...excluded])].sort();
    for (const id of excluded) if (Object.hasOwn(old.modelSpecs || {},id)) {
      p.modelSpecs ||= {};
      Object.defineProperty(p.modelSpecs,id,{value:clone(old.modelSpecs[id]),enumerable:true,writable:true,configurable:true});
    }
    if (keepKey) p.apiKey = old.apiKey;
    for(const [kind,rows] of media){p.extra||={};p.extra.media||={};const conf=p.extra.media[kind]||{};const models=new Map((conf.models||[]).map(x=>[mediaId(x),x]));for(const row of rows)models.set(mediaId(row),clone(row));p.extra.media[kind]={...conf,models:[...models.values()]};}
  }
  if (sel.providerScoped) {
    out.providers?.sort((a,b) => a.id.localeCompare(b.id));
    out.providerFiles = clone(original?.providerFiles || {});
  }
  return out;
}
export function selectedWriteTarget(target, original, selection) {
  if (!hasSelection(selection)) return target;
  const sel = selectionSets(selection), out = preserveSelection(target,original,selection);
  for (const d of SYNC_DOMAINS) {
    if (d === 'settings') out.settings = Object.fromEntries(Object.entries(out.settings || {}).filter(([id]) => !isExcluded(sel,d,id)));
    else if (Array.isArray(out[d])) out[d] = out[d].filter(x => !isExcluded(sel,d,x.id));
  }
  for (const p of out.providers || []) if (sel.keys.has(p.id)) delete p.apiKey;
  if (sel.providerScoped) out.providerFiles = {};
  return out;
}

// An incomplete inventory is not evidence of deletion. These individually
// verified records may be backed up without treating the domain as complete.
function partialBackupRecords(s,domain){
  if(domainStateOf(s,domain)!=='partial')return [];
  const rows=Array.isArray(s?.[domain])?s[domain]:[];
  if(domain==='extensions')return rows.filter(x=>x.inventoryFormat==='install-v1'&&x.kind&&x.version&&x.installScope);
  if(domain==='roles')return rows.filter(x=>x.installation?.id===x.id&&x.installation?.version&&x.installation?.kind==='role'&&(Object.keys(x.files||{}).length||Object.keys(x.images||{}).length));
  if(domain==='workspaces')return rows.filter(x=>x.files&&typeof x.name==='string');
  if(domain==='schedules')return rows.filter(x=>x.scope&&x.jobId&&typeof x.prompt==='string');
  if(domain==='agents')return rows.filter(x=>x.visibility==='user'&&(x.profile||x.config));
  return [];
}
function additivePartialBackup(local,remote,domain){
  const out=new Map((remote?.[domain]||[]).map(x=>[x.id,clone(x)]));
  const added=[];
  for(const row of partialBackupRecords(local,domain)){
    // Never replace an existing record on an incomplete observation. Restore
    // and explicit conflict resolution remain available for existing records.
    if(out.has(row.id))continue;
    out.set(row.id,clone(row));added.push(row.id);
  }
  return {rows:[...out.values()],added};
}
// First push can save verified individual records while retaining partial status.
export function filterCompleteDomainsForFirstPush(localSnap, selectedDomains) {
  const selected = new Set(selectedDomains || []);
  const blockedDomains = [];
  const appliedDomains = [];
  const out = {
    version: 2,
    createdAt: new Date().toISOString(),
    scope: [],
    domainStatus: {},
    providers: [],
    providerFiles: {},
    agents: [],
    roles: [],
    settings: {},
    skills: [],
    extensions: [],
    schedules: [],
    workspaces: [],
    sessions: [],
  };
  for (const domain of SYNC_DOMAINS) {
    const st = domainStateOf(localSnap, domain);
    if (!selected.has(domain)) {
      out.domainStatus[domain] = 'excluded';
      continue;
    }
    const partial=partialBackupRecords(localSnap,domain);
    if (st !== 'complete'&&!partial.length) {
      out.domainStatus[domain] = 'excluded';
      blockedDomains.push({domain, status: st, reason: '首次上传已过滤非完整数据域（' + st + '）'});
      continue;
    }
    appliedDomains.push(domain);
    out.scope.push(domain);
    out.domainStatus[domain] = st;
    if(st==='partial'){
      out[domain]=clone(partial);
      blockedDomains.push({domain,status:st,reason:'只备份已验证项目，未读取项目不视为删除'});
      continue;
    }
    if (domain === 'providers') {
      out.providers = clone(localSnap?.providers || []);
      out.providerFiles = clone(localSnap?.providerFiles || {});
    } else if (domain === 'settings') {
      out.settings = clone(localSnap?.settings || {});
    } else {
      out[domain] = clone(localSnap?.[domain] || []);
    }
  }
  return {snapshot: out, blockedDomains, appliedDomains};
}

// 强制覆盖上传专用：仅当本地数据域状态为 complete 时才允许覆盖远端；partial/failed/denied/excluded/unsupported 一律保留远端
export function replaceSelectedDomains(localSnap, remoteSnap, selectedDomains, selection = null) {
  const result = replaceSelectedDomainsCore(projectSelection(localSnap,selection),projectSelection(remoteSnap,selection),selectedDomains);
  result.snapshot = preserveSelection(result.snapshot,remoteSnap,selection);
  const prior=new Map((remoteSnap?.extensions||[]).map(x=>[x.id,x]));
  result.snapshot.extensions=(result.snapshot.extensions||[]).map(x=>mergePreviousPortableConfig(x,prior.get(x.id)));
  const oldRoles=new Map((remoteSnap?.roles||[]).map(x=>[x.id,x]));
  result.snapshot.roles=(result.snapshot.roles||[]).map(x=>preservePreviousRole(x,oldRoles.get(x.id)));
  attachPackageRecords(result.snapshot,packageRecords(remoteSnap).filter(x=>x.packageDomain==='roles'));
  result.snapshot.settings=preserveMcpBackup(result.snapshot.settings,remoteSnap?.settings);
  return result;
}
function replaceSelectedDomainsCore(localSnap, remoteSnap, selectedDomains) {
  const selected = new Set(selectedDomains || []);
  const blockedDomains = [];
  const appliedDomains = [];
  const out = {
    version: 2,
    createdAt: new Date().toISOString(),
    scope: [...new Set([...selected, ...((remoteSnap?.scope || []).filter((d) => !selected.has(d)))])].filter((d) => SYNC_DOMAINS.includes(d)),
    domainStatus: {},
    providers: [],
    providerFiles: {},
    agents: [],
    roles: [],
    settings: {},
    skills: [],
    extensions: [],
    schedules: [],
    workspaces: [],
    sessions: [],
  };
  for (const domain of SYNC_DOMAINS) {
    const localStatus = domainStateOf(localSnap, domain);
    const remoteStatus = domainStateOf(remoteSnap, domain);
    const isSelected = selected.has(domain);
    const allowOverwrite = isSelected && localStatus === 'complete';
    if(isSelected&&localStatus==='partial'){
      const safe=additivePartialBackup(localSnap,remoteSnap,domain);
      if(safe.added.length){
        out[domain]=safe.rows;out.domainStatus[domain]=remoteStatus==='complete'?'complete':'partial';appliedDomains.push(domain);
        blockedDomains.push({domain,status:'partial',reason:'已备份 '+safe.added.length+' 个已验证新项目，远端已有记录保留'});continue;
      }
    }
    if (isSelected && !allowOverwrite) {
      blockedDomains.push({domain, status: localStatus, reason: '本地数据域状态为 ' + localStatus + '，已阻止覆盖远端并保留远端数据'});
    } else if (allowOverwrite) {
      appliedDomains.push(domain);
    }
    const src = allowOverwrite ? localSnap : remoteSnap;
    out.domainStatus[domain] = allowOverwrite ? localStatus : remoteStatus;
    if (domain === 'providers') {
      out.providers = clone(src?.providers || []);
      out.providerFiles = clone(src?.providerFiles || {});
    } else if (domain === 'settings') {
      out.settings = clone(src?.settings || {});
    } else {
      out[domain] = clone(src?.[domain] || []);
    }
  }
  return {snapshot: out, blockedDomains, appliedDomains};
}

// 执行全量快照三方双向合并：输出独立的 localTarget / remoteTarget / baseTarget，严格支持 skip 语义与分域基准隔离
export function mergeSnapshots(base, local, remote, options = {}) {
  const selection = options.selection;
  // Package artifacts are not host configuration.
  const strip=s=>s?{...s,extensions:(s.extensions||[]).map(({packageBackup,...x})=>x),roles:(s.roles||[]).map(({packageBackup,...x})=>x)}:s;
  const b=strip(base),l=strip(local),r=strip(remote);
  if(!options.restoreMerge&&l&&r&&l.domainStatus?.settings==='complete')l.settings=preserveMcpBackup(l.settings,r.settings);
  const result=hasSelection(selection)
    ?mergeSnapshotsCore(projectSelection(b,selection),projectSelection(l,selection),projectSelection(r,selection),options)
    :mergeSnapshotsCore(b,l,r,options);
  if(hasSelection(selection)){
    result.localTarget=preserveSelection(result.localTarget,l,selection);
    result.remoteTarget=preserveSelection(result.remoteTarget,r,selection);
    result.baseTarget=preserveSelection(result.baseTarget,b,selection);
  }
  const previous=new Map((remote?.extensions||[]).map(x=>[x.id,x]));
  result.remoteTarget.extensions=(result.remoteTarget.extensions||[]).map(x=>mergePreviousPortableConfig(x,previous.get(x.id)));
  const previousRoles=new Map((remote?.roles||[]).map(x=>[x.id,x]));
  result.remoteTarget.roles=(result.remoteTarget.roles||[]).map(x=>preservePreviousRole(x,previousRoles.get(x.id)));
  attachPackageRecords(result.remoteTarget,packageRecords(remote).filter(x=>x.packageDomain==='roles'));
  if(!options.restoreMerge&&remote&&l?.domainStatus?.roles==='complete'&&l?.scope?.includes('roles')){
    const selected=new Map((projectSelection(l,selection)?.roles||[]).map(x=>[x.id,rolePackageRecord(x)]));
    const missing=(result.remoteTarget.roles||[]).filter(x=>{const a=rolePackageRecord(x),b=selected.get(x.id);return a&&b&&!packageMeta(x)&&packageIdentity(a)===packageIdentity(b);});
    if(missing.length){if(!result.remoteWritableDomains.includes('roles'))result.remoteWritableDomains.push('roles');result.remoteWriteNeeded=true;
      for(const x of missing)result.planItems.push({id:'roles.'+x.id+'.package',domain:'roles',entityId:x.id,kind:'add',title:x.id,detail:'补齐角色安装包',defaultChoice:'local'});}
  }
  for(const item of result.remoteTarget.extensions||[]){
    const prior=previous.get(item.id);
    if(prior&&packageIdentity(prior)===packageIdentity(item)&&packageMeta(prior))item.packageBackup=prior.packageBackup;
  }
  // Upgrade legacy snapshots once. Explicit push retries missing packages.
  if(!options.restoreMerge&&remote&&l?.domainStatus?.extensions==='complete'&&l?.scope?.includes('extensions')){
    const selected=new Map((projectSelection(l,selection)?.extensions||[]).map(x=>[x.id,x]));
    const missing=(result.remoteTarget.extensions||[]).filter(x=>!packageMeta(x)&&selected.has(x.id)&&packageIdentity(x)===packageIdentity(selected.get(x.id)));
    if(missing.length){
      if(!result.remoteWritableDomains.includes('extensions'))result.remoteWritableDomains.push('extensions');
      result.remoteWriteNeeded=true;
      for(const x of missing)result.planItems.push({id:'extensions.'+x.id+'.package',domain:'extensions',entityId:x.id,kind:'add',title:x.id,detail:'补齐安装包下载链接或本地备份',defaultChoice:'local'});
    }
  }
  result.merged=result.remoteTarget;
  return result;
}
function mergeSnapshotsCore(base, local, remote, {strategy = 'manual', decisions = {}, restoreMerge = false} = {}) {
  const safeStrategy = ['manual', 'local', 'remote'].includes(strategy) ? strategy : 'manual';
  const ctx = {strategy: safeStrategy, decisions: decisions || {}, conflicts: [], planItems: [], skippedIds: []};
  const blockedDomains = [];
  const localWritableDomains = [];
  const remoteWritableDomains = [];
  const now = new Date().toISOString();

  if (!remote) {
    // 公共首次上传过滤核心：无论来自 push/sync/preview/助手预览，仅允许 complete 状态的数据域进入首次上传快照，并为全部数据域生成准确明细
    const requestedScope = Array.isArray(local?.scope) && local.scope.length > 0 ? local.scope : [...SYNC_DOMAINS];
    const filtered = filterCompleteDomainsForFirstPush(local, requestedScope);
    const out = filtered.snapshot;
    out.createdAt = now;
    const firstPlanItems = [];
    const firstStats = {conflictCount: 0};
    for (const domain of filtered.appliedDomains) {
      if (domain === 'settings') {
        const entries = Object.entries(out.settings || {});
        for (const [k, v] of entries) {
          firstPlanItems.push({
            id: 'settings.' + k,
            domain: 'settings',
            entityId: k,
            kind: 'add',
            title: k,
            detail: '首次上传至空仓库',
            localSummary: summarizeValue(v, 'settings.' + k),
            remoteSummary: '不存在',
            defaultChoice: 'local',
          });
        }
        firstStats.settings = {addedFromLocal: entries.length, addedFromRemote: 0, merged: 0, deleted: 0};
      } else {
        const list = Array.isArray(out[domain]) ? out[domain] : [];
        for (const item of list) {
          firstPlanItems.push({
            id: domain + '.' + item.id,
            domain,
            entityId: item.id,
            kind: 'add',
            title: item.id,
            detail: '首次上传至空仓库',
            localSummary: summarizeValue(item, domain + '.' + item.id),
            remoteSummary: '不存在',
            defaultChoice: 'local',
          });
        }
        firstStats[domain] = {addedFromLocal: list.length, addedFromRemote: 0, merged: 0, deleted: 0};
      }
    }
    return {
      merged: out,
      localTarget: clone(out),
      remoteTarget: clone(out),
      baseTarget: clone(out),
      stats: firstStats,
      conflicts: [],
      skippedIds: [],
      planItems: firstPlanItems,
      blockedDomains: filtered.blockedDomains,
      localWritableDomains: [],
      remoteWritableDomains: filtered.appliedDomains,
      localWriteNeeded: false,
      remoteWriteNeeded: filtered.appliedDomains.length > 0,
    };
  }

  function makeEmptySnap() {
    return {
      version: 2,
      createdAt: now,
      scope: [...new Set([...(local?.scope || SYNC_DOMAINS), ...(remote?.scope || [])])].filter((d) => SYNC_DOMAINS.includes(d)),
      domainStatus: {},
      providers: [],
      providerFiles: {},
      agents: [],
      roles: [],
      settings: {},
      skills: [],
      extensions: [],
      schedules: [],
    workspaces: [],
      sessions: [],
    };
  }

  const localTarget = makeEmptySnap();
  const remoteTarget = makeEmptySnap();
  const baseTarget = makeEmptySnap();
  const stats = {};

  function assignDomain(target, domain, src) {
    if (domain === 'providers') {
      target.providers = clone(src?.providers || []);
      target.providerFiles = clone(src?.providerFiles || {});
    } else if (domain === 'settings') {
      target.settings = clone(src?.settings || {});
    } else {
      target[domain] = clone(src?.[domain] || []);
    }
  }

  function domainEqual(domain, a, b) {
    if (domain === 'providers') {
      return sameValue({p: a?.providers || [], f: a?.providerFiles || {}}, {p: b?.providers || [], f: b?.providerFiles || {}});
    }
    if (domain === 'settings') {
      return sameValue(a?.settings || {}, b?.settings || {});
    }
    return sameValue(a?.[domain] || [], b?.[domain] || []);
  }

  const domainMergers = {
    providers: (allowDelete) => {
      const res = restoreMerge
        ? mergeRestoreProviderDomain(local?.providers,remote?.providers,ctx,local?.version===2&&remote?.version===2&&domainStateOf(local,'providers')==='complete'&&domainStateOf(remote,'providers')==='complete')
        : mergeKeyedEntitiesTriple(base?.providers, local?.providers, remote?.providers, ctx, 'providers', mergeProviderTriple, allowDelete);
      const filesT = restoreMerge
        ? {local:clone(local?.providerFiles||{}),remote:clone(remote?.providerFiles||{}),base:clone(base?.providerFiles||{})}
        : mergeRecordMapTriple(base?.providerFiles, local?.providerFiles, remote?.providerFiles, ctx, 'providerFiles', {allowDelete, domain: 'providers', entityId: 'providerFiles'});
      localTarget.providers = res.local;
      localTarget.providerFiles = filesT.local;
      remoteTarget.providers = res.remote;
      remoteTarget.providerFiles = filesT.remote;
      baseTarget.providers = res.base;
      baseTarget.providerFiles = filesT.base;
      stats.providers = res.stat;
    },
    agents: (allowDelete) => {
      const res = mergeKeyedEntitiesTriple(base?.agents, local?.agents, remote?.agents, ctx, 'agents', (b, l, r, c, del) => {
        const pT = mergeLeafTriple(b?.profile ?? null, l?.profile ?? null, r?.profile ?? null, c, 'agents.' + l.id + '.profile', {domain: 'agents', entityId: l.id, title: l.id, detail: '助手资料不同'});
        const cT = l?.config && r?.config && typeof l.config === 'object' && typeof r.config === 'object'
          ? mergeRecordMapTriple(b?.config || {}, l.config, r.config, c, 'agents.' + l.id + '.config', {deepObjects: true, allowDelete: del, domain: 'agents', entityId: l.id})
          : mergeLeafTriple(b?.config ?? null, l?.config ?? null, r?.config ?? null, c, 'agents.' + l.id + '.config', {domain: 'agents', entityId: l.id, title: l.id, detail: '助手配置不同'});
        const fT = mergeRecordMapTriple(b?.files || {}, l?.files || {}, r?.files || {}, c, 'agents.' + l.id + '.files', {allowDelete: del, domain: 'agents', entityId: l.id});
        const hasAvatars = b?.avatars !== undefined || l?.avatars !== undefined || r?.avatars !== undefined;
        const aT = hasAvatars ? mergeRecordMapTriple(b?.avatars || {}, l?.avatars || {}, r?.avatars || {}, c, 'agents.' + l.id + '.avatars', {allowDelete: del, domain: 'agents', entityId: l.id}) : null;
        return {
          local: {id: l.id, profile: pT.local, config: cT.local, files: fT.local, ...(aT ? {avatars: aT.local} : {})},
          remote: {id: l.id, profile: pT.remote, config: cT.remote, files: fT.remote, ...(aT ? {avatars: aT.remote} : {})},
          base: {id: l.id, profile: pT.base, config: cT.base, files: fT.base, ...(aT ? {avatars: aT.base} : {})},
        };
      }, allowDelete);
      localTarget.agents = res.local;
      remoteTarget.agents = res.remote;
      baseTarget.agents = res.base;
      stats.agents = res.stat;
    },
    roles: (allowDelete) => {
      const res = mergeKeyedEntitiesTriple(base?.roles, local?.roles, remote?.roles, ctx, 'roles', (b, l, r, c, del) => {
        if((l.installation||r.installation)&&!sameInstallation(l.installation,r.installation))return mergeLeafTriple(b,l,r,c,'roles.'+l.id,{domain:'roles',entityId:l.id,title:l.id,detail:'角色安装版本或来源不同，整项选择'});
        const dT = mergeLeafTriple(b?.definition ?? null, l?.definition ?? null, r?.definition ?? null, c, 'roles.' + l.id + '.definition', {domain: 'roles', entityId: l.id, title: l.id, detail: '角色定义不同'});
        const roleDelete=del&&l.resourceStatus!=='partial'&&r.resourceStatus!=='partial';
        const fT = mergeRecordMapTriple(b?.files || {}, l?.files || {}, r?.files || {}, c, 'roles.' + l.id + '.files', {allowDelete: roleDelete, domain: 'roles', entityId: l.id});
        const images = l.images||r.images||b?.images?mergeRecordMapTriple(b?.images||{},l.images||{},r.images||{},c,'roles.'+l.id+'.images',{allowDelete:roleDelete,domain:'roles',entityId:l.id}):null;
        return {
          local: {id: l.id, ...(l.installation?{installation:l.installation}:{}), ...((l.resourceStatus||r.resourceStatus)?{resourceStatus:l.resourceStatus==='partial'||r.resourceStatus==='partial'?'partial':'complete'}:{}), definition: dT.local, files: fT.local,...(images?{images:images.local}:{})},
          remote: {id: l.id, ...(l.installation?{installation:l.installation}:{}), ...((l.resourceStatus||r.resourceStatus)?{resourceStatus:l.resourceStatus==='partial'||r.resourceStatus==='partial'?'partial':'complete'}:{}), definition: dT.remote, files: fT.remote,...(images?{images:images.remote}:{})},
          base: {id: l.id, ...(l.installation?{installation:l.installation}:{}), ...((l.resourceStatus||r.resourceStatus)?{resourceStatus:l.resourceStatus==='partial'||r.resourceStatus==='partial'?'partial':'complete'}:{}), definition: dT.base, files: fT.base,...(images?{images:images.base}:{})},
        };
      }, allowDelete);
      localTarget.roles = res.local;
      remoteTarget.roles = res.remote;
      baseTarget.roles = res.base;
      stats.roles = res.stat;
    },
    settings: (allowDelete) => {
      const sT = mergeRecordMapTriple(base?.settings || {}, local?.settings || {}, remote?.settings || {}, ctx, 'settings', {deepObjects: true, allowDelete, domain: 'settings'});
      localTarget.settings = sT.local;
      remoteTarget.settings = sT.remote;
      baseTarget.settings = sT.base;
    },
    skills: (allowDelete) => {
      const res = mergeKeyedEntitiesTriple(base?.skills, local?.skills, remote?.skills, ctx, 'skills', (b, l, r, c, del) => {
        const fT = mergeRecordMapTriple(b?.files || {}, l?.files || {}, r?.files || {}, c, 'skills.' + l.id + '.files', {allowDelete: del, domain: 'skills', entityId: l.id});
        return {
          local: {id: l.id, files: fT.local},
          remote: {id: l.id, files: fT.remote},
          base: {id: l.id, files: fT.base},
        };
      }, allowDelete);
      localTarget.skills = res.local;
      remoteTarget.skills = res.remote;
      baseTarget.skills = res.base;
      stats.skills = res.stat;
    },
    extensions: (allowDelete) => {
      const res = mergeKeyedEntitiesTriple(base?.extensions, local?.extensions, remote?.extensions, ctx, 'extensions', (b, l, r, c, del) => {
        const hasPortableShape = l?.kind !== undefined || r?.kind !== undefined || l?.hostEnabled !== undefined || r?.hostEnabled !== undefined;
        if (hasPortableShape) {
          // Treat each installation record as one coherent package/version/source tuple.
          return mergeLeafTriple(b,l,r,c,'extensions.'+l.id,{domain:'extensions',entityId:l.id,title:l.id,detail:'扩展安装清单不同'});
        }
        const mT = mergeLeafTriple(b?.manifest ?? null, l?.manifest ?? null, r?.manifest ?? null, c, 'extensions.' + l.id + '.manifest', {domain: 'extensions', entityId: l.id, title: l.id, detail: '扩展信息不同'});
        const cT = mergeLeafTriple(b?.config ?? null, l?.config ?? null, r?.config ?? null, c, 'extensions.' + l.id + '.config', {domain: 'extensions', entityId: l.id, title: l.id, detail: '扩展配置不同'});
        const fT = mergeRecordMapTriple(b?.files || {}, l?.files || {}, r?.files || {}, c, 'extensions.' + l.id + '.files', {allowDelete: del, domain: 'extensions', entityId: l.id});
        const src = l.source || r.source || 'plugins';
        const dataRoot = l.dataRoot || r.dataRoot || 'plugin-data';
        return {
          local: {id: l.id, source: src, dataRoot, manifest: mT.local, config: cT.local, files: fT.local},
          remote: {id: l.id, source: src, dataRoot, manifest: mT.remote, config: cT.remote, files: fT.remote},
          base: {id: l.id, source: src, dataRoot, manifest: mT.base, config: cT.base, files: fT.base},
        };
      }, allowDelete);
      localTarget.extensions = res.local;
      remoteTarget.extensions = res.remote;
      baseTarget.extensions = res.base;
      stats.extensions = res.stat;
    },
    workspaces: () => {
      const res=mergeKeyedEntitiesTriple(base?.workspaces,local?.workspaces,remote?.workspaces,ctx,'workspaces',(b,l,r,c)=>mergeLeafTriple(b,l,r,c,'workspaces.'+l.id,{domain:'workspaces',entityId:l.id,title:l.name||l.id,detail:'工作区规则不同（整体选择）'}),false);
      localTarget.workspaces=res.local;remoteTarget.workspaces=res.remote;baseTarget.workspaces=res.base;stats.workspaces=res.stat;
    },
    schedules: (allowDelete) => {
      const res=mergeKeyedEntitiesTriple(base?.schedules,local?.schedules,remote?.schedules,ctx,'schedules',(b,l,r,c)=>mergeLeafTriple(b,l,r,c,'schedules.'+l.id,{domain:'schedules',entityId:l.id,title:l.name||l.id,detail:'定时任务定义不同（整体选择）'}),allowDelete);
      localTarget.schedules=res.local;remoteTarget.schedules=res.remote;baseTarget.schedules=res.base;stats.schedules=res.stat;
    },
    sessions: (allowDelete) => {
      const res = mergeKeyedEntitiesTriple(base?.sessions, local?.sessions, remote?.sessions, ctx, 'sessions', (b, l, r, c, del) => {
        if ([b,l,r].some(s => s?.meta?.syncEntryFormat === 'session:entries')) {
          return mergeLeafTriple(b, l, r, c, 'sessions.' + l.id + '.tree', {domain: 'sessions', entityId: l.id, title: l.id, detail: '原生会话树不同（整体选择，保留顺序与叶节点）'});
        }
        const mT = mergeLeafTriple(b?.meta ?? null, l?.meta ?? null, r?.meta ?? null, c, 'sessions.' + l.id + '.meta', {domain: 'sessions', entityId: l.id, title: l.id, detail: '会话元数据不同'});
        const msgs = mergeSessionMessages(b?.messages, l?.messages, r?.messages, del);
        const fT = mergeRecordMapTriple(b?.files || {}, l?.files || {}, r?.files || {}, c, 'sessions.' + l.id + '.files', {allowDelete: del, domain: 'sessions', entityId: l.id});
        return {
          local: {id: l.id, meta: mT.local, messages: msgs, files: fT.local},
          remote: {id: l.id, meta: mT.remote, messages: clone(msgs), files: fT.remote},
          base: {id: l.id, meta: mT.base, messages: clone(msgs), files: fT.base},
        };
      }, allowDelete);
      localTarget.sessions = res.local;
      remoteTarget.sessions = res.remote;
      baseTarget.sessions = res.base;
      stats.sessions = res.stat;
    },
  };

  for (const domain of SYNC_DOMAINS) {
    const lStatus = domainStateOf(local, domain);
    const rStatus = domainStateOf(remote, domain);
    const bStatus = base ? domainStateOf(base, domain) : 'excluded';

    if (lStatus === 'failed' || lStatus === 'denied' || rStatus === 'failed' || rStatus === 'denied') {
      assignDomain(localTarget, domain, local);
      assignDomain(remoteTarget, domain, remote);
      assignDomain(baseTarget, domain, base);
      localTarget.domainStatus[domain] = lStatus;
      remoteTarget.domainStatus[domain] = rStatus;
      baseTarget.domainStatus[domain] = bStatus;
      blockedDomains.push({domain, reason: lStatus === 'denied' ? '本地权限被拒绝，已暂停该数据域同步' : lStatus === 'failed' ? '本地读取失败，已暂停该数据域同步' : '远端快照该数据域异常，已跳过'});
      continue;
    }
    if (lStatus === 'unsupported' || rStatus === 'unsupported') {
      assignDomain(localTarget, domain, local);
      assignDomain(remoteTarget, domain, remote);
      assignDomain(baseTarget, domain, base);
      localTarget.domainStatus[domain] = lStatus;
      remoteTarget.domainStatus[domain] = rStatus;
      baseTarget.domainStatus[domain] = bStatus;
      continue;
    }
    if (lStatus === 'excluded') {
      // 用户未勾选：保留远端原样、不写回本地、且基准维持原有共同祖先不推进
      assignDomain(localTarget, domain, local);
      assignDomain(remoteTarget, domain, remote);
      assignDomain(baseTarget, domain, base);
      localTarget.domainStatus[domain] = 'excluded';
      remoteTarget.domainStatus[domain] = rStatus;
      baseTarget.domainStatus[domain] = bStatus;
      continue;
    }
    if(!restoreMerge&&['agents','roles','extensions','schedules','workspaces'].includes(domain)&&lStatus==='partial'){
      const safe=additivePartialBackup(local,remote,domain);
      assignDomain(localTarget,domain,local);assignDomain(remoteTarget,domain,remote);assignDomain(baseTarget,domain,base);
      localTarget.domainStatus[domain]=lStatus;remoteTarget.domainStatus[domain]=rStatus;baseTarget.domainStatus[domain]=bStatus;
      if(safe.added.length){
        remoteTarget[domain]=safe.rows;remoteTarget.domainStatus[domain]=rStatus==='complete'?'complete':'partial';remoteWritableDomains.push(domain);
        for(const id of safe.added)ctx.planItems.push({id:domain+'.'+id,domain,entityId:id,kind:'add',title:id,detail:'仅新增已验证项目，不覆盖远端已有记录',defaultChoice:'local'});
      }
      blockedDomains.push({domain,reason:'本地采集不完整；已验证新项目可备份，远端已有记录保留'});continue;
    }
    if (domain==='sessions' && (lStatus === 'partial' || rStatus === 'partial')) {
      // Incomplete role packages and session trees cannot establish deletions or safe replacement.
      assignDomain(localTarget, domain, local);
      assignDomain(remoteTarget, domain, remote);
      assignDomain(baseTarget, domain, base);
      localTarget.domainStatus[domain] = lStatus;
      remoteTarget.domainStatus[domain] = rStatus;
      baseTarget.domainStatus[domain] = bStatus;
      blockedDomains.push({domain, reason: '角色、会话或扩展清单采集不完整，保留两端原有数据'});
      continue;
    }
    if (rStatus === 'excluded') {
      // 远端旧快照未包含该域：保留本地并上传至远端，基准同步推进该域
      assignDomain(localTarget, domain, local);
      assignDomain(remoteTarget, domain, local);
      assignDomain(baseTarget, domain, local);
      localTarget.domainStatus[domain] = lStatus;
      remoteTarget.domainStatus[domain] = lStatus;
      baseTarget.domainStatus[domain] = lStatus;
      if (!domainEqual(domain, remote, remoteTarget)) {
        remoteWritableDomains.push(domain);
      }
      continue;
    }

    const allowDelete = lStatus === 'complete' && rStatus === 'complete' && bStatus === 'complete';
    domainMergers[domain](allowDelete);
    const nextStatus = lStatus === 'complete' && rStatus === 'complete' ? 'complete' : 'partial';
    localTarget.domainStatus[domain] = nextStatus;
    remoteTarget.domainStatus[domain] = nextStatus;
    baseTarget.domainStatus[domain] = nextStatus;
    if (domain==='settings'&&!restoreMerge){
      // MCP is explicit-restore only. Never pretend to apply it via ordinary sync.
      for(const name of [MCP_CONFIG,MCP_KEYS]){
        if(Object.hasOwn(local?.settings||{},name))localTarget.settings[name]=clone(local.settings[name]);else delete localTarget.settings[name];
      }
    }
    if ((['schedules','extensions','roles','sessions','workspaces'].includes(domain)&&!restoreMerge)&&!domainEqual(domain,local,localTarget)) {
      // An installation checklist is not proof of installation on the receiver.
      assignDomain(localTarget,domain,local);
      assignDomain(baseTarget,domain,base);
      baseTarget.domainStatus[domain]=bStatus;
      blockedDomains.push({domain,reason:domain==='schedules'?'定时任务请在恢复页恢复；普通双向同步不直接写入任务':'请在恢复页恢复配置；缺失的角色或扩展需先通过宿主安装'});
    } else if (!domainEqual(domain, local, localTarget)) {
      localWritableDomains.push(domain);
    }
    if (!domainEqual(domain, remote, remoteTarget)) {
      remoteWritableDomains.push(domain);
    }
  }

  stats.conflictCount = ctx.conflicts.length;
  return {
    merged: remoteTarget,
    localTarget,
    remoteTarget,
    baseTarget,
    stats,
    conflicts: ctx.conflicts,
    skippedIds: ctx.skippedIds,
    planItems: ctx.planItems,
    blockedDomains,
    localWritableDomains,
    remoteWritableDomains,
    localWriteNeeded: localWritableDomains.length > 0,
    remoteWriteNeeded: remoteWritableDomains.length > 0,
  };
}

// 加密持久化上次同步的基准快照（含分域状态及待重启验证标记）
export function createSyncStateStore(dataDir) {
  let queue = Promise.resolve();
  function serial(fn) {
    const next = queue.then(fn);
    queue = next.catch(() => {});
    return next;
  }

  function paths() {
    if (typeof dataDir !== 'string' || !dataDir) {
      return null;
    }
    return {key: join(dataDir, 'sync-base.key'), vault: join(dataDir, 'sync-base.vault.json')};
  }

  async function keyFor(keyPath, create) {
    let key;
    try {
      key = await readFile(keyPath);
    } catch (e) {
      if (e.code !== 'ENOENT' || !create) {
        throw e;
      }
      key = randomBytes(32);
      try {
        await writeFile(keyPath, key, {flag: 'wx', mode: 0o600});
      } catch (err) {
        key.fill(0);
        if (err.code !== 'EEXIST') {
          throw err;
        }
        key = await readFile(keyPath);
      }
    }
    if (key.length !== 32) {
      key.fill(0);
      throw new Error('Invalid sync base key');
    }
    return key;
  }


  return {
    load: (repo) => serial(async () => {
      const p = paths();
      if (!p) {
        return null;
      }
      let key,plain,rawBytes;
      try{
        const st=await lstat(p.vault);if(!st.isFile()||st.isSymbolicLink())return null;
        key=await keyFor(p.key,false);
        let state;
        if(await isFramedJson(p.vault))state=await readFramedJson(p.vault,key,'sync-base');
        else{
          // Existing local merge bases remain readable, not remote wire compatibility.
          const env=JSON.parse(await readFile(p.vault,'utf8'));if(env.version!==1)return null;
          const decipher=createDecipheriv('aes-256-gcm',key,Buffer.from(env.iv,'base64'));
          decipher.setAAD(BASE_AAD);decipher.setAuthTag(Buffer.from(env.tag,'base64'));
          rawBytes=Buffer.concat([decipher.update(Buffer.from(env.data,'base64')),decipher.final()]);
          plain=env.encoding==='gzip'?gunzipSync(rawBytes):rawBytes;state=JSON.parse(plain.toString('utf8'));
        }
        if(repo&&state.repo&&state.repo!==repo)return null;
        return state;
      }catch{return null;}
      finally{key?.fill(0);plain?.fill(0);rawBytes?.fill(0);}
    }),
    save: (repo, sha, snapshot, {pendingRestartVerification = false, modelLoadStatus = null, indexSalt = null,expectedModels=undefined} = {}) => serial(async () => {
      const p = paths();
      if (!p) {
        return;
      }
      let key;
      try {
        await mkdir(dataDir, {recursive: true});
        let exists = true;
        try {
          const st=await lstat(p.vault);if(!st.isFile()||st.isSymbolicLink())throw Error('同步基准路径不安全');
        } catch (e) {
          if (e.code === 'ENOENT') {
            exists = false;
          } else {
            throw e;
          }
        }
        key = await keyFor(p.key, !exists);
        const resolvedStatus = ['not_required', 'unverified', 'user_acknowledged', 'verified'].includes(modelLoadStatus)
          ? modelLoadStatus
          : (pendingRestartVerification ? 'unverified' : 'not_required');
        await writeFramedJson(p.vault,{
          repo,sha,indexSalt,updatedAt:new Date().toISOString(),
          pendingRestartVerification:resolvedStatus==='unverified',modelLoadStatus:resolvedStatus,snapshot,
          ...(Array.isArray(expectedModels)?{expectedModels}:{}),
        },key,'sync-base');
      } finally {
        key?.fill(0);
      }
    }),
    clear: () => serial(async () => {
      const p = paths();
      if (!p) {
        return;
      }
      await rm(p.vault, {force: true}).catch(() => {});
      await rm(p.key, {force: true}).catch(() => {});
    }),
  };
}


// Single-direction restore uses receiving-side semantics, not a synthetic
// three-way ancestor. Missing native settings mean default only for complete
// portable native definitions. Never expose credential or header values.
export function nativeRestorePlan(local, target, items = []) {
  const oldProviders = new Map((local?.providers || []).map(p=>[p.id,p]));
  const nativeIds = new Set((target?.providers || []).filter(p=>p.extra?.localProviderPlugin===true || oldProviders.get(p.id)?.extra?.localProviderPlugin===true).map(p=>p.id));
  const out = items.filter(x=>!(x.domain==='providers' && (nativeIds.has(x.entityId) || (!target?.providers?.some(p=>p.id===x.entityId) && x.kind==='delete'))));
  const labels={context:'上下文长度',contextWindow:'上下文长度',maxOutput:'最大输出',maxTokens:'最大输出',maxOutputTokens:'最大输出',image:'视觉',vision:'视觉',video:'视频',audio:'音频',reasoning:'推理',thinkingLevels:'思考档位',thinkingLevelMap:'思考参数映射',api:'API 类型',baseUrl:'Base URL',name:'显示名称'};
  const emit=(p,mid,field,old,next,reset=false,kind='modify')=>{
    if(sameValue(old,next))return;
    const path=JSON.stringify([p.id,mid,field]);
    const sensitive=field==='apiKey'||field==='headers';
    const show=v=>sensitive?(v===undefined?'未配置':'已配置（内容隐藏）'):v===undefined?'未设置（默认值）':typeof v==='boolean'?(v?'开启':'关闭'):typeof v==='object'?summarizeValue(v,'models.'+field):String(v);
    out.push({id:'restore:'+path,domain:'providers',entityId:p.id,kind,title:p.id+(mid?' / '+mid:'')+' / '+(labels[field]||field),detail:reset?'恢复默认值':sensitive?'凭据/请求头变更':kind==='add'?'新增':'配置修改',localSummary:show(old),remoteSummary:show(next),defaultChoice:'remote'});
  };
  for(const p of target?.providers || []){
    if(!nativeIds.has(p.id))continue;
    const old=oldProviders.get(p.id);
    if (/oauth|codex/i.test(p.id)||p.extra?.authType==='oauth'||old?.extra?.authType==='oauth')continue;
    if(!old){emit(p,'','供应商',undefined,'已备份',false,'add');continue;}
    for(const k of ['baseUrl','api'])if(p[k])emit(p,'',k,old[k],p[k]);
    if(p.apiKey!==undefined)emit(p,'','apiKey',old.apiKey,p.apiKey);
    if(Object.hasOwn(p.extra||{},'headers'))emit(p,'','headers',old.extra?.headers,p.extra.headers);
    const before=new Set(old.models||[]);
    for(const mid of p.models||[]){
      if(!before.has(mid)){emit(p,mid,'模型',undefined,'已备份',false,'add');continue;}
      const prior=old.modelSpecs?.[mid]||{};
      const incoming=sanitizeModelSpec({...p.modelSpecs?.[mid],id:mid})||{};
      delete incoming.id;
      const authoritative=target.domainStatus?.providers==='complete'&&p.extra?.localProviderPlugin===true;
      const next=restoreNativeModelFields(prior,incoming,authoritative);
      for(const key of new Set([...Object.keys(prior),...Object.keys(next)]))emit(p,mid,key,prior[key],next[key],Object.hasOwn(prior,key)&&!Object.hasOwn(next,key));
    }
  }
  return out;
}


const FILE_RESTORE_AGENT_FILES=new Set(['config.yaml','identity.md','AGENTS.md','AGENTS.public.md','description.md']);
export function portableRestoreFile(domain,section,name) {
  if(typeof name!=='string'||!name||name.length>400||name.includes('..')||/[\\:\x00-\x1f]/.test(name))return false;
  if(domain==='agents')return section==='avatars'?/^[^/]+\.(png|jpg|jpeg|webp|svg)$/i.test(name):section==='files'&&FILE_RESTORE_AGENT_FILES.has(name);
  if(domain!=='skills'||section!=='files')return false;
  const parts=name.split('/');
  return parts.length<=5&&parts.every(x=>x&&!['__proto__','constructor','prototype'].includes(x)&&x!=='.'&&!['.git','node_modules','.DS_Store'].includes(x)&&!/^\.env(?:\.|$)|^\.api_key$|\.(?:key|pem|p12|pfx|sqlite|db|bin|exe|dll|so|dylib)$/i.test(x)&&! /^(?:auth|oauth|credentials?|secrets?|tokens?)\.(?:json|yaml|yml)$/i.test(x));
}

// Independent one-way file restoration. Files (including YAML and binary
// avatars) are atomic config values; no unsafe text-line merge.
export function planFileRestore(local,backup,{mode='remote',strategy='local',decisions={},selection,domains=['agents','skills'],allowDeletes=false,nativeConfig=false,nativeProfile=false}={}) {
  const l=projectSelection(local,selection)||{},r=projectSelection(backup,selection)||{};
  const items=[],target={},deletes=[],changedDomains=[],nativeAgentChanges=[],nativeBlocked=[];
  for(const d of ['agents','skills']){
    target[d]=[];
    if(!domains.includes(d))continue;
    const ls=domainStateOf(l,d),rs=domainStateOf(r,d);
    if(!['complete','partial'].includes(ls)||!['complete','partial'].includes(rs))continue;
    const old=new Map((l[d]||[]).map(x=>[x.id,x]));
    for(const incoming of r[d]||[]){
      const id=incoming.id;
      if(typeof id!=='string'||!id||['__proto__','constructor','prototype'].includes(id)||id.includes('..')||/[\\/:\x00-\x1f]/.test(id))continue;
      const before=old.get(id);
      if(d==='agents'&&(incoming.visibility==='plugin_private'||incoming.profile?.ownerPluginId||incoming.profile?.deletedAt||before?.visibility==='plugin_private'||before?.profile?.ownerPluginId||before?.profile?.deletedAt))continue;
      const out={...clone(incoming),files:{}};
      if(d==='agents')out.avatars={};
      const canRemove=allowDeletes&&ls==='complete'&&rs==='complete'&&before?.portableFileScope==='runtime-v1'&&incoming.portableFileScope==='runtime-v1';
      let changed=false;
      if(!before){
        if(d==='agents'&&typeof incoming.files?.['config.yaml']!=='string'){
          nativeBlocked.push({domain:d,entityId:id,reason:'缺少助手创建所需 config.yaml，未恢复该助手'});continue;
        }
        if(d==='skills'&&typeof incoming.files?.['SKILL.md']!=='string'){
          nativeBlocked.push({domain:d,entityId:id,reason:'缺少 SKILL.md，未恢复该技能'});continue;
        }
        const itemId='restore-file-entity:'+JSON.stringify([d,id]);
        const choice=mode==='merge'&&strategy==='manual'&&['local','skip'].includes(decisions[itemId])?'skip':'remote';
        items.push({id:itemId,domain:d,entityId:id,kind:'add',title:id,detail:'备份独有项目',localSummary:'不存在',remoteSummary:'已备份',defaultChoice:choice});
        if(choice==='skip')continue;
      }
      for(const section of d==='agents'?['files','avatars']:['files']){
        const a=before?.[section]||{},b=incoming[section]||{};
        for(const name of new Set([...Object.keys(a),...Object.keys(b)])){
          if(!portableRestoreFile(d,section,name))continue;
          const lv=Object.hasOwn(a,name)&&typeof a[name]==='string'?a[name]:undefined;
          const rv=Object.hasOwn(b,name)&&typeof b[name]==='string'?b[name]:undefined;
          if(!before){if(rv!==undefined){out[section][name]=rv;changed=true;}continue;}
          if(sameValue(lv,rv))continue;
          // Never remove identity-critical entry files. Incomplete/legacy backups cannot prove absence.
          const removable=canRemove&&name!=='config.yaml'&&!(d==='skills'&&name==='SKILL.md');
          if(rv===undefined&&!removable)continue;
          if(lv===undefined&&mode==='merge'&&!canRemove){
            items.push({id:'restore-file:'+JSON.stringify([d,id,section,name]),domain:d,entityId:id,kind:'add',title:id+' / '+name,detail:'新增文件（旧版或部分备份）',localSummary:'不存在',remoteSummary:'已备份',defaultChoice:'remote'});
            out[section][name]=rv;changed=true;continue;
          }
          const itemId='restore-file:'+JSON.stringify([d,id,section,name]);
          const choice=mode==='remote'?'remote':strategy==='remote'?'remote':strategy==='local'?'local':
            ['local','remote','skip'].includes(decisions[itemId])?decisions[itemId]:'local';
          const describe=v=>v===undefined?'不存在':section==='avatars'?'已配置头像':'已配置文件（内容隐藏）';
          items.push({id:itemId,domain:d,entityId:id,kind:mode==='merge'?'conflict':'modify',title:id+' / '+name,detail:'文件差异',localSummary:describe(lv),remoteSummary:describe(rv),defaultChoice:choice});
          if(choice!=='remote')continue;
          if(rv!==undefined){out[section][name]=rv;changed=true;}
          else{
            deletes.push(d+'/'+id+'/'+(section==='avatars'?'avatars/':'')+name);changed=true;
          }
        }
      }
      if(d==='agents'&&before&&(nativeConfig||nativeProfile)){
        const fields=nativeConfig?nativeAgentConfigFields(before.config,incoming.config):[];
        const oldConfig={},newConfig={},profileBefore={},profileAfter={};
        // config.yaml is the fallback authority if explicitly selected for file restore.
        if(!Object.hasOwn(out.files,'config.yaml')){
          for(const key of fields){
            const itemId='restore-agent-config:'+JSON.stringify([id,key]);
            const choice=mode==='remote'?'remote':strategy==='remote'?'remote':strategy==='local'?'local':['local','remote','skip'].includes(decisions[itemId])?decisions[itemId]:'local';
            items.push({id:itemId,domain:d,entityId:id,kind:mode==='merge'?'conflict':'modify',title:id+' / '+key,detail:'原生助手配置（即时生效）',localSummary:'已配置（内容隐藏）',remoteSummary:'已配置（内容隐藏）',defaultChoice:choice});
            if(choice==='remote'){oldConfig[key]=clone(before.config[key]);newConfig[key]=clone(incoming.config[key]);}
          }
          const oldProfile=nativeAgentProfileProjection(before.profile),newProfile=nativeAgentProfileProjection(incoming.profile);
          const profileFields=nativeProfile?nativeAgentProfileFields(before.profile,incoming.profile):[];
          for(const key of profileFields){
            const itemId='restore-agent-profile:'+JSON.stringify([id,key]);
            const choice=mode==='remote'?'remote':strategy==='remote'?'remote':strategy==='local'?'local':['local','remote','skip'].includes(decisions[itemId])?decisions[itemId]:'local';
            items.push({id:itemId,domain:d,entityId:id,kind:mode==='merge'?'conflict':'modify',title:id+' / '+key,detail:'原生助手资料（即时生效）',localSummary:'已配置（内容隐藏）',remoteSummary:'已配置（内容隐藏）',defaultChoice:choice});
            if(choice==='remote'){profileBefore[key]=clone(oldProfile[key]);profileAfter[key]=clone(newProfile[key]);}
          }
          if(Object.keys(newConfig).length||Object.keys(profileAfter).length)nativeAgentChanges.push({id,before:oldConfig,after:newConfig,...(Object.keys(profileAfter).length?{profileBefore,profileAfter}:{})});
          const unsupported=[...new Set([...Object.keys(before.config||{}),...Object.keys(incoming.config||{})])].filter(k=>!sameValue(before.config?.[k],incoming.config?.[k])&&!fields.includes(k));
          if(unsupported.length||(!sameValue(before.config,incoming.config)&&!fields.length))nativeBlocked.push({domain:d,entityId:id,reason:'部分配置字段新增、删除或未验证，不能通过原生 partial 安全恢复'});
          if(['name','yuan','memoryPolicy','toolPolicy','description','identity','experiencePolicy'].some(k=>!sameValue(before.profile?.[k],incoming.profile?.[k])&&!profileFields.includes(k)))nativeBlocked.push({domain:d,entityId:id,reason:'部分助手资料没有受支持的原生更新接口或无法安全恢复'});
        }
      }
      if(changed)target[d].push(out);
    }
    if(target[d].length)changedDomains.push(d);
  }
  if(nativeAgentChanges.length&&!changedDomains.includes('agents'))changedDomains.push('agents');
  return {items,target,deletes,changedDomains,nativeAgentChanges,nativeBlocked};
}

/** Select the native executor for SDK-only differences already resolved by the
 * three-way merge. Mixed transactions are identified before any write.
 * Never turn an unrepresented change into a successful native restore. */
export function planNativeAgentSync(local,target,capabilities,domains){
  if(!domains.includes('agents')||!(capabilities?.nativeConfigLive||capabilities?.nativeProfileLive))return null;
  const plan=planFileRestore(local,target,{domains:['agents'],mode:'remote',nativeConfig:capabilities.nativeConfigLive===true,nativeProfile:capabilities.nativeProfileLive===true});
  if(!plan.nativeAgentChanges.length)return null;
  const ids=new Set((local.agents||[]).map(x=>x.id));
  const nextIds=new Set((target.agents||[]).map(x=>x.id));
  const sameIds=ids.size===nextIds.size&&[...ids].every(id=>nextIds.has(id));
  const mixed=domains.some(d=>d!=='agents')||plan.target.agents.length>0||plan.deletes.length>0||!sameIds;
  const blocked=plan.nativeBlocked.length>0||domainStateOf(local,'agents')!=='complete'||domainStateOf(target,'agents')!=='complete';
  // For now mixed sync is limited to existing agents with additive/modified
  // portable files. Reject unrepresented deltas, deletions and config.yaml
  // replacement; do not silently advance the three-way baseline.
  const byId=new Map(plan.target.agents.map(a=>[a.id,a]));
  const localById=new Map((local.agents||[]).map(a=>[a.id,a]));
  const represented=sameIds&&(target.agents||[]).every(next=>{
    const prev=localById.get(next.id),delta=byId.get(next.id);
    return ['files','avatars'].every(section=>[...new Set([...Object.keys(prev?.[section]||{}),...Object.keys(next[section]||{})])].every(key=>{
      const old=prev?.[section]?.[key],value=next[section]?.[key];
      if(sameValue(old,value))return true;
      return key!=='config.yaml'&&value!==undefined&&Object.hasOwn(delta?.[section]||{},key)&&sameValue(delta[section][key],value);
    }));
  });
  const mixedEligible=mixed&&!blocked&&domains.every(d=>d==='agents')&&represented&&plan.deletes.length===0&&plan.target.agents.length>0;
  return {changes:plan.nativeAgentChanges,fileTarget:plan.target.agents,mixed,mixedEligible,blocked,reason:blocked?'助手资料或配置存在无法安全原生恢复的差异':mixed&&!mixedEligible?'混合双向同步存在尚未支持的变更，已禁止写入':'原生助手配置及资料回读验证'};
}
