import {createCipheriv,createDecipheriv,createHash,randomBytes,randomUUID} from 'node:crypto';
import {mkdir,readFile,rename,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {gunzipSync,gzipSync} from 'node:zlib';
import {SYNC_DOMAINS} from './host-store.js';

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
    providers: snapshot.providers || [],
    providerFiles: snapshot.providerFiles || {},
    agents: snapshot.agents || [],
    roles: snapshot.roles || [],
    settings: snapshot.settings || {},
    skills: snapshot.skills || [],
    extensions: snapshot.extensions || [],
    sessions: snapshot.sessions || [],
  };
  return createHash('sha256').update(canonicalJson(body)).digest('hex');
}

function sameValue(a, b) {
  return canonicalJson(a) === canonicalJson(b);
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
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
  return 'complete';
}

function summarizeValue(val, fieldPath) {
  if (val === undefined || val === null) {
    return '不存在';
  }
  if (fieldPath.endsWith('.apiKey')) {
    return val ? '已配置（加密隐藏）' : '未配置';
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

function resolveChoice(conflictId, localVal, remoteVal, ctx, meta) {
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

  if (choice === 'remote') {
    return {choice, value: clone(remoteVal)};
  }
  return {choice, value: clone(localVal)};
}

function recordNonConflictPlan(ctx, {id, domain, entityId, kind, title, detail, localVal, remoteVal, defaultChoice}) {
  ctx.planItems.push({
    id,
    domain,
    entityId,
    kind,
    title,
    detail,
    localSummary: summarizeValue(localVal, id),
    remoteSummary: summarizeValue(remoteVal, id),
    defaultChoice,
  });
}

function mergeLeaf(baseVal, localVal, remoteVal, ctx, conflictId, meta) {
  const localSameBase = sameValue(localVal, baseVal);
  const remoteSameBase = sameValue(remoteVal, baseVal);
  if (sameValue(localVal, remoteVal)) {
    return clone(localVal);
  }
  if (localSameBase && !remoteSameBase) {
    const chosen = ctx.decisions?.[conflictId];
    recordNonConflictPlan(ctx, {id: conflictId, ...meta, kind: 'modify', detail: '远端已更新', localVal, remoteVal, defaultChoice: 'remote'});
    return chosen === 'local' || chosen === 'skip' ? clone(localVal) : clone(remoteVal);
  }
  if (!localSameBase && remoteSameBase) {
    const chosen = ctx.decisions?.[conflictId];
    recordNonConflictPlan(ctx, {id: conflictId, ...meta, kind: 'modify', detail: '本地已更新', localVal, remoteVal, defaultChoice: 'local'});
    return chosen === 'remote' ? clone(remoteVal) : clone(localVal);
  }
  const picked = resolveChoice(conflictId, localVal, remoteVal, ctx, meta);
  return picked.value;
}

function mergeRecordMap(baseMap, localMap, remoteMap, ctx, prefix, {deepObjects = false, allowDelete = true, domain = 'settings', entityId = ''} = {}) {
  const b = baseMap && typeof baseMap === 'object' ? baseMap : {};
  const l = localMap && typeof localMap === 'object' ? localMap : {};
  const r = remoteMap && typeof remoteMap === 'object' ? remoteMap : {};
  const keys = [...new Set([...Object.keys(b), ...Object.keys(l), ...Object.keys(r)])].sort();
  const out = {};

  for (const key of keys) {
    const hasB = Object.hasOwn(b, key);
    const hasL = Object.hasOwn(l, key);
    const hasR = Object.hasOwn(r, key);
    const path = prefix + '.' + key;
    const meta = {domain, entityId: entityId || key, title: entityId || key, detail: '配置存在差异'};

    if (hasL && hasR) {
      if (deepObjects && l[key] && r[key] && typeof l[key] === 'object' && typeof r[key] === 'object' && !Array.isArray(l[key]) && !Array.isArray(r[key])) {
        const bObj = hasB && b[key] && typeof b[key] === 'object' && !Array.isArray(b[key]) ? b[key] : {};
        out[key] = mergeRecordMap(bObj, l[key], r[key], ctx, path, {deepObjects: true, allowDelete, domain, entityId: entityId || key});
      } else {
        out[key] = mergeLeaf(hasB ? b[key] : undefined, l[key], r[key], ctx, path, meta);
      }
    } else if (hasL && !hasR) {
      if (!hasB || !allowDelete) {
        const chosen = ctx.decisions?.[path];
        recordNonConflictPlan(ctx, {id: path, ...meta, kind: 'add', detail: '仅本地存在', localVal: l[key], remoteVal: undefined, defaultChoice: 'local'});
        if (chosen !== 'remote' && chosen !== 'skip') {
          out[key] = clone(l[key]);
        }
      } else if (!sameValue(l[key], b[key])) {
        const picked = resolveChoice(path, l[key], undefined, ctx, {...meta, detail: '本地修改而远端已删除'});
        if (picked.value !== undefined) {
          out[key] = picked.value;
        }
      } else {
        const chosen = ctx.decisions?.[path];
        recordNonConflictPlan(ctx, {id: path, ...meta, kind: 'delete', detail: '远端已删除', localVal: l[key], remoteVal: undefined, defaultChoice: 'remote'});
        if (chosen === 'local' || chosen === 'skip') {
          out[key] = clone(l[key]);
        }
      }
    } else if (!hasL && hasR) {
      if (!hasB || !allowDelete) {
        const chosen = ctx.decisions?.[path];
        recordNonConflictPlan(ctx, {id: path, ...meta, kind: 'add', detail: '仅远端存在', localVal: undefined, remoteVal: r[key], defaultChoice: 'remote'});
        if (chosen !== 'local' && chosen !== 'skip') {
          out[key] = clone(r[key]);
        }
      } else if (!sameValue(r[key], b[key])) {
        const picked = resolveChoice(path, undefined, r[key], ctx, {...meta, detail: '本地已删除而远端已修改'});
        if (picked.value !== undefined) {
          out[key] = picked.value;
        }
      } else {
        const chosen = ctx.decisions?.[path];
        recordNonConflictPlan(ctx, {id: path, ...meta, kind: 'delete', detail: '本地已删除', localVal: undefined, remoteVal: r[key], defaultChoice: 'local'});
        if (chosen === 'remote' || chosen === 'skip') {
          out[key] = clone(r[key]);
        }
      }
    }
  }
  return out;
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

function mergeProviderEntity(b, l, r, ctx, allowDelete) {
  const id = l?.id || r?.id || b?.id;
  const mergedSpecs = mergeRecordMap(b?.modelSpecs || {}, l?.modelSpecs || {}, r?.modelSpecs || {}, ctx, 'providers.' + id + '.modelSpecs', {deepObjects: true, allowDelete, domain: 'providers', entityId: id});
  const baseModels = new Set(b?.models || []);
  const localModels = new Set(l?.models || []);
  const remoteModels = new Set(r?.models || []);
  const allModelIds = new Set([...Object.keys(mergedSpecs), ...localModels, ...remoteModels]);
  const mergedModels = [];
  for (const mid of [...allModelIds].sort()) {
    const inB = baseModels.has(mid);
    const inL = localModels.has(mid);
    const inR = remoteModels.has(mid);
    const itemId = 'providers.' + id + '.models.' + mid;
    if (inL && inR) {
      mergedModels.push(mid);
    } else if (inL && !inR) {
      if (!inB || !allowDelete) {
        mergedModels.push(mid);
      } else if (ctx.decisions?.[itemId] === 'local' || ctx.decisions?.[itemId] === 'skip') {
        mergedModels.push(mid);
      } else {
        recordNonConflictPlan(ctx, {id: itemId, domain: 'providers', entityId: id, kind: 'delete', title: id + ' / ' + mid, detail: '远端已移除模型', localVal: mid, remoteVal: undefined, defaultChoice: 'remote'});
      }
    } else if (!inL && inR) {
      if (!inB || !allowDelete) {
        mergedModels.push(mid);
      } else if (ctx.decisions?.[itemId] === 'remote' || ctx.decisions?.[itemId] === 'skip') {
        mergedModels.push(mid);
      } else {
        recordNonConflictPlan(ctx, {id: itemId, domain: 'providers', entityId: id, kind: 'delete', title: id + ' / ' + mid, detail: '本地已移除模型', localVal: undefined, remoteVal: mid, defaultChoice: 'local'});
      }
    } else if (mergedSpecs[mid]) {
      mergedModels.push(mid);
    }
  }
  for (const mid of Object.keys(mergedSpecs)) {
    if (!mergedModels.includes(mid)) {
      delete mergedSpecs[mid];
    }
  }

  const baseUrl = mergeLeaf(b?.baseUrl || '', l?.baseUrl || '', r?.baseUrl || '', ctx, 'providers.' + id + '.baseUrl', {domain: 'providers', entityId: id, title: id, detail: 'Base URL 不同'}) || '';
  const api = mergeLeaf(b?.api || '', l?.api || '', r?.api || '', ctx, 'providers.' + id + '.api', {domain: 'providers', entityId: id, title: id, detail: 'API 类型不同'}) || '';
  const extra = mergeRecordMap(b?.extra || {}, l?.extra || {}, r?.extra || {}, ctx, 'providers.' + id + '.extra', {deepObjects: true, allowDelete, domain: 'providers', entityId: id});

  // 凭据安全合并：未读取本地 Key 时保留远端加密凭据；双方都提供且不同时仅比较状态，不暴露明文
  let apiKey;
  if (l?.apiKey !== undefined && r?.apiKey !== undefined) {
    apiKey = mergeLeaf(b?.apiKey, l.apiKey, r.apiKey, ctx, 'providers.' + id + '.apiKey', {domain: 'providers', entityId: id, title: id, detail: 'API Key 不同'});
  } else if (l?.apiKey !== undefined) {
    apiKey = l.apiKey;
  } else if (r?.apiKey !== undefined) {
    apiKey = r.apiKey;
  }

  const result = {id, models: mergedModels, baseUrl, api};
  if (Object.keys(mergedSpecs).length > 0) {
    result.modelSpecs = mergedSpecs;
  }
  if (Object.keys(extra).length > 0) {
    result.extra = extra;
  }
  if (apiKey !== undefined) {
    result.apiKey = apiKey;
  }
  return result;
}

function mergeKeyedEntities(baseList, localList, remoteList, ctx, domainName, mergeOne, allowDelete) {
  const bMap = new Map((Array.isArray(baseList) ? baseList : []).map((x) => [x.id, x]));
  const lMap = new Map((Array.isArray(localList) ? localList : []).map((x) => [x.id, x]));
  const rMap = new Map((Array.isArray(remoteList) ? remoteList : []).map((x) => [x.id, x]));
  const ids = [...new Set([...bMap.keys(), ...lMap.keys(), ...rMap.keys()])].sort();
  const out = [];
  const stat = {addedFromLocal: 0, addedFromRemote: 0, merged: 0, deleted: 0};

  for (const id of ids) {
    const b = bMap.get(id);
    const l = lMap.get(id);
    const r = rMap.get(id);
    const itemId = domainName + '.' + id;
    const meta = {domain: domainName, entityId: id, title: id};

    if (l && r) {
      out.push(mergeOne(b, l, r, ctx, allowDelete));
      stat.merged++;
    } else if (l && !r) {
      if (!b || !allowDelete) {
        const chosen = ctx.decisions?.[itemId];
        recordNonConflictPlan(ctx, {id: itemId, ...meta, kind: 'add', detail: '仅本地存在', localVal: l, remoteVal: undefined, defaultChoice: 'local'});
        if (chosen !== 'remote' && chosen !== 'skip') {
          out.push(clone(l));
          stat.addedFromLocal++;
        }
      } else if (!sameValue(l, b)) {
        const picked = resolveChoice(itemId, l, undefined, ctx, {...meta, detail: '本地修改而远端已删除'});
        if (picked.value !== undefined) {
          out.push(picked.value);
          stat.merged++;
        } else {
          stat.deleted++;
        }
      } else {
        const chosen = ctx.decisions?.[itemId];
        recordNonConflictPlan(ctx, {id: itemId, ...meta, kind: 'delete', detail: '远端已删除', localVal: l, remoteVal: undefined, defaultChoice: 'remote'});
        if (chosen === 'local' || chosen === 'skip') {
          out.push(clone(l));
        } else {
          stat.deleted++;
        }
      }
    } else if (!l && r) {
      if (!b || !allowDelete) {
        const chosen = ctx.decisions?.[itemId];
        recordNonConflictPlan(ctx, {id: itemId, ...meta, kind: 'add', detail: '仅远端存在', localVal: undefined, remoteVal: r, defaultChoice: 'remote'});
        if (chosen !== 'local' && chosen !== 'skip') {
          out.push(clone(r));
          stat.addedFromRemote++;
        }
      } else if (!sameValue(r, b)) {
        const picked = resolveChoice(itemId, undefined, r, ctx, {...meta, detail: '本地已删除而远端已修改'});
        if (picked.value !== undefined) {
          out.push(picked.value);
          stat.merged++;
        } else {
          stat.deleted++;
        }
      } else {
        const chosen = ctx.decisions?.[itemId];
        recordNonConflictPlan(ctx, {id: itemId, ...meta, kind: 'delete', detail: '本地已删除', localVal: undefined, remoteVal: r, defaultChoice: 'local'});
        if (chosen === 'remote' || chosen === 'skip') {
          out.push(clone(r));
        } else {
          stat.deleted++;
        }
      }
    }
  }
  return {items: out, stat};
}

// 执行全量快照三方双向合并：严格遵循数据域隔离规则，仅在双端均 complete 时允许推断删除
export function mergeSnapshots(base, local, remote, {strategy = 'manual', decisions = {}} = {}) {
  const safeStrategy = ['manual', 'local', 'remote'].includes(strategy) ? strategy : 'manual';
  const ctx = {strategy: safeStrategy, decisions: decisions || {}, conflicts: [], planItems: []};
  const blockedDomains = [];
  const mergedDomainStatus = {};
  const localWritableDomains = [];
  const remoteWritableDomains = [];

  if (!remote) {
    const merged = clone(local);
    merged.version = 2;
    merged.createdAt = new Date().toISOString();
    merged.scope = Array.isArray(local?.scope) ? local.scope : [...SYNC_DOMAINS];
    merged.domainStatus = {...(local?.domainStatus || {})};
    for (const d of SYNC_DOMAINS) {
      if (!merged.domainStatus[d]) {
        merged.domainStatus[d] = merged.scope.includes(d) ? 'complete' : 'excluded';
      }
      if (merged.domainStatus[d] === 'failed') {
        blockedDomains.push({domain: d, reason: '本地读取失败，已阻止该数据域同步'});
      }
    }
    return {
      merged,
      stats: {providers: {addedFromLocal: (merged.providers || []).length, addedFromRemote: 0, merged: 0, deleted: 0}, conflictCount: 0},
      conflicts: [],
      planItems: (merged.providers || []).map((p) => ({
        id: 'providers.' + p.id,
        domain: 'providers',
        entityId: p.id,
        kind: 'add',
        title: p.id,
        detail: '首次上传至空仓库',
        localSummary: summarizeValue(p, 'providers.' + p.id),
        remoteSummary: '不存在',
        defaultChoice: 'local',
      })),
      blockedDomains,
      localWritableDomains: [],
      remoteWritableDomains: merged.scope.filter((d) => merged.domainStatus[d] !== 'failed'),
      localWriteNeeded: false,
      remoteWriteNeeded: true,
    };
  }

  const merged = {
    version: 2,
    createdAt: new Date().toISOString(),
    scope: [...new Set([...(local?.scope || SYNC_DOMAINS), ...(remote?.scope || [])])].filter((d) => SYNC_DOMAINS.includes(d)),
    domainStatus: mergedDomainStatus,
    providers: [],
    providerFiles: {},
    agents: [],
    roles: [],
    settings: {},
    skills: [],
    extensions: [],
    sessions: [],
  };
  const stats = {};

  const domainAccessors = {
    providers: {
      empty: () => [],
      merge: (allowDelete) => {
        const res = mergeKeyedEntities(base?.providers, local?.providers, remote?.providers, ctx, 'providers', mergeProviderEntity, allowDelete);
        merged.providers = res.items;
        merged.providerFiles = mergeRecordMap(base?.providerFiles, local?.providerFiles, remote?.providerFiles, ctx, 'providerFiles', {allowDelete, domain: 'providers', entityId: 'providerFiles'});
        stats.providers = res.stat;
      },
      keepLocal: () => {
        merged.providers = clone(local?.providers || []);
        merged.providerFiles = clone(local?.providerFiles || {});
      },
      keepRemote: () => {
        merged.providers = clone(remote?.providers || []);
        merged.providerFiles = clone(remote?.providerFiles || {});
      },
      equal: (a, b) => sameValue({p: a?.providers || [], f: a?.providerFiles || {}}, {p: b?.providers || [], f: b?.providerFiles || {}}),
    },
    agents: {
      empty: () => [],
      merge: (allowDelete) => {
        const res = mergeKeyedEntities(base?.agents, local?.agents, remote?.agents, ctx, 'agents', (b, l, r, c, del) => ({
          id: l.id,
          profile: mergeLeaf(b?.profile ?? null, l?.profile ?? null, r?.profile ?? null, c, 'agents.' + l.id + '.profile', {domain: 'agents', entityId: l.id, title: l.id, detail: '助手资料不同'}),
          config: l?.config && r?.config && typeof l.config === 'object' && typeof r.config === 'object'
            ? mergeRecordMap(b?.config || {}, l.config, r.config, c, 'agents.' + l.id + '.config', {deepObjects: true, allowDelete: del, domain: 'agents', entityId: l.id})
            : mergeLeaf(b?.config ?? null, l?.config ?? null, r?.config ?? null, c, 'agents.' + l.id + '.config', {domain: 'agents', entityId: l.id, title: l.id, detail: '助手配置不同'}),
          files: mergeRecordMap(b?.files || {}, l?.files || {}, r?.files || {}, c, 'agents.' + l.id + '.files', {allowDelete: del, domain: 'agents', entityId: l.id}),
        }), allowDelete);
        merged.agents = res.items;
        stats.agents = res.stat;
      },
      keepLocal: () => { merged.agents = clone(local?.agents || []); },
      keepRemote: () => { merged.agents = clone(remote?.agents || []); },
      equal: (a, b) => sameValue(a?.agents || [], b?.agents || []),
    },
    roles: {
      empty: () => [],
      merge: (allowDelete) => {
        const res = mergeKeyedEntities(base?.roles, local?.roles, remote?.roles, ctx, 'roles', (b, l, r, c, del) => ({
          id: l.id,
          definition: mergeLeaf(b?.definition ?? null, l?.definition ?? null, r?.definition ?? null, c, 'roles.' + l.id + '.definition', {domain: 'roles', entityId: l.id, title: l.id, detail: '角色定义不同'}),
          files: mergeRecordMap(b?.files || {}, l?.files || {}, r?.files || {}, c, 'roles.' + l.id + '.files', {allowDelete: del, domain: 'roles', entityId: l.id}),
        }), allowDelete);
        merged.roles = res.items;
        stats.roles = res.stat;
      },
      keepLocal: () => { merged.roles = clone(local?.roles || []); },
      keepRemote: () => { merged.roles = clone(remote?.roles || []); },
      equal: (a, b) => sameValue(a?.roles || [], b?.roles || []),
    },
    settings: {
      empty: () => ({}),
      merge: (allowDelete) => {
        merged.settings = mergeRecordMap(base?.settings || {}, local?.settings || {}, remote?.settings || {}, ctx, 'settings', {deepObjects: true, allowDelete, domain: 'settings'});
      },
      keepLocal: () => { merged.settings = clone(local?.settings || {}); },
      keepRemote: () => { merged.settings = clone(remote?.settings || {}); },
      equal: (a, b) => sameValue(a?.settings || {}, b?.settings || {}),
    },
    skills: {
      empty: () => [],
      merge: (allowDelete) => {
        const res = mergeKeyedEntities(base?.skills, local?.skills, remote?.skills, ctx, 'skills', (b, l, r, c, del) => ({
          id: l.id,
          files: mergeRecordMap(b?.files || {}, l?.files || {}, r?.files || {}, c, 'skills.' + l.id + '.files', {allowDelete: del, domain: 'skills', entityId: l.id}),
        }), allowDelete);
        merged.skills = res.items;
        stats.skills = res.stat;
      },
      keepLocal: () => { merged.skills = clone(local?.skills || []); },
      keepRemote: () => { merged.skills = clone(remote?.skills || []); },
      equal: (a, b) => sameValue(a?.skills || [], b?.skills || []),
    },
    extensions: {
      empty: () => [],
      merge: (allowDelete) => {
        const res = mergeKeyedEntities(base?.extensions, local?.extensions, remote?.extensions, ctx, 'extensions', (b, l, r, c, del) => ({
          id: l.id,
          source: l.source || r.source || 'plugins',
          dataRoot: l.dataRoot || r.dataRoot || 'plugin-data',
          manifest: mergeLeaf(b?.manifest ?? null, l?.manifest ?? null, r?.manifest ?? null, c, 'extensions.' + l.id + '.manifest', {domain: 'extensions', entityId: l.id, title: l.id, detail: '扩展信息不同'}),
          config: mergeLeaf(b?.config ?? null, l?.config ?? null, r?.config ?? null, c, 'extensions.' + l.id + '.config', {domain: 'extensions', entityId: l.id, title: l.id, detail: '扩展配置不同'}),
          files: mergeRecordMap(b?.files || {}, l?.files || {}, r?.files || {}, c, 'extensions.' + l.id + '.files', {allowDelete: del, domain: 'extensions', entityId: l.id}),
        }), allowDelete);
        merged.extensions = res.items;
        stats.extensions = res.stat;
      },
      keepLocal: () => { merged.extensions = clone(local?.extensions || []); },
      keepRemote: () => { merged.extensions = clone(remote?.extensions || []); },
      equal: (a, b) => sameValue(a?.extensions || [], b?.extensions || []),
    },
    sessions: {
      empty: () => [],
      merge: (allowDelete) => {
        const res = mergeKeyedEntities(base?.sessions, local?.sessions, remote?.sessions, ctx, 'sessions', (b, l, r, c, del) => ({
          id: l.id,
          meta: mergeLeaf(b?.meta ?? null, l?.meta ?? null, r?.meta ?? null, c, 'sessions.' + l.id + '.meta', {domain: 'sessions', entityId: l.id, title: l.id, detail: '会话元数据不同'}),
          messages: mergeSessionMessages(b?.messages, l?.messages, r?.messages, del),
          files: mergeRecordMap(b?.files || {}, l?.files || {}, r?.files || {}, c, 'sessions.' + l.id + '.files', {allowDelete: del, domain: 'sessions', entityId: l.id}),
        }), allowDelete);
        merged.sessions = res.items;
        stats.sessions = res.stat;
      },
      keepLocal: () => { merged.sessions = clone(local?.sessions || []); },
      keepRemote: () => { merged.sessions = clone(remote?.sessions || []); },
      equal: (a, b) => sameValue(a?.sessions || [], b?.sessions || []),
    },
  };

  for (const domain of SYNC_DOMAINS) {
    const lStatus = domainStateOf(local, domain);
    const rStatus = domainStateOf(remote, domain);
    const bStatus = base ? domainStateOf(base, domain) : 'excluded';
    const handler = domainAccessors[domain];

    if (lStatus === 'failed' || rStatus === 'failed') {
      handler.keepRemote();
      mergedDomainStatus[domain] = rStatus === 'complete' ? 'complete' : 'failed';
      blockedDomains.push({domain, reason: lStatus === 'failed' ? '本地读取失败，已暂停该数据域同步' : '远端快照该数据域异常，已跳过'});
      continue;
    }
    if (lStatus === 'unsupported' || rStatus === 'unsupported') {
      handler.keepRemote();
      mergedDomainStatus[domain] = rStatus;
      continue;
    }
    if (lStatus === 'excluded') {
      // 用户未选择同步该数据域：保留远端已有数据，不写回本地，不删除远端
      handler.keepRemote();
      mergedDomainStatus[domain] = rStatus;
      continue;
    }
    if (rStatus === 'excluded') {
      // 远端旧快照未包含该数据域：保留本地数据并补充到远端，不执行删除
      handler.keepLocal();
      mergedDomainStatus[domain] = lStatus;
      if (!handler.equal(remote, merged)) {
        remoteWritableDomains.push(domain);
      }
      continue;
    }

    // 只有双端均为 complete 且基准也完整时，才允许推断删除
    const allowDelete = lStatus === 'complete' && rStatus === 'complete' && bStatus === 'complete';
    handler.merge(allowDelete);
    mergedDomainStatus[domain] = lStatus === 'complete' && rStatus === 'complete' ? 'complete' : 'partial';
    if (!handler.equal(local, merged)) {
      localWritableDomains.push(domain);
    }
    if (!handler.equal(remote, merged)) {
      remoteWritableDomains.push(domain);
    }
  }

  stats.conflictCount = ctx.conflicts.length;
  return {
    merged,
    stats,
    conflicts: ctx.conflicts,
    planItems: ctx.planItems,
    blockedDomains,
    localWritableDomains,
    remoteWritableDomains,
    localWriteNeeded: localWritableDomains.length > 0,
    remoteWriteNeeded: remoteWritableDomains.length > 0,
  };
}

// 加密持久化上次同步的基准快照，供下次三方双向合并使用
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

  async function atomicWrite(targetPath, text) {
    const tmp = targetPath + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(tmp, text, {flag: 'wx', mode: 0o600});
      await rename(tmp, targetPath);
    } finally {
      await rm(tmp, {force: true}).catch(() => {});
    }
  }

  return {
    load: (repo) => serial(async () => {
      const p = paths();
      if (!p) {
        return null;
      }
      let raw;
      try {
        raw = await readFile(p.vault, 'utf8');
      } catch (e) {
        if (e.code === 'ENOENT') {
          return null;
        }
        return null;
      }
      let key;
      let plain;
      try {
        const env = JSON.parse(raw);
        if (env.version !== 1) {
          return null;
        }
        key = await keyFor(p.key, false);
        const iv = Buffer.from(env.iv, 'base64');
        const tag = Buffer.from(env.tag, 'base64');
        const decipher = createDecipheriv('aes-256-gcm', key, iv);
        decipher.setAAD(BASE_AAD);
        decipher.setAuthTag(tag);
        const rawBytes = Buffer.concat([decipher.update(Buffer.from(env.data, 'base64')), decipher.final()]);
        plain = env.encoding === 'gzip' ? gunzipSync(rawBytes) : rawBytes;
        const state = JSON.parse(plain.toString('utf8'));
        if (repo && state.repo && state.repo !== repo) {
          return null;
        }
        return state;
      } catch {
        return null;
      } finally {
        key?.fill(0);
        plain?.fill(0);
      }
    }),
    save: (repo, sha, snapshot) => serial(async () => {
      const p = paths();
      if (!p) {
        return;
      }
      let key;
      let compressed;
      try {
        await mkdir(dataDir, {recursive: true});
        let exists = true;
        try {
          await readFile(p.vault);
        } catch (e) {
          if (e.code === 'ENOENT') {
            exists = false;
          } else {
            throw e;
          }
        }
        key = await keyFor(p.key, !exists);
        compressed = gzipSync(Buffer.from(JSON.stringify({repo, sha, updatedAt: new Date().toISOString(), snapshot})));
        const iv = randomBytes(12);
        const cipher = createCipheriv('aes-256-gcm', key, iv);
        cipher.setAAD(BASE_AAD);
        const data = Buffer.concat([cipher.update(compressed), cipher.final()]);
        await atomicWrite(p.vault, JSON.stringify({
          version: 1,
          encoding: 'gzip',
          iv: iv.toString('base64'),
          tag: cipher.getAuthTag().toString('base64'),
          data: data.toString('base64'),
        }));
      } finally {
        key?.fill(0);
        compressed?.fill(0);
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
