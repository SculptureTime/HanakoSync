import {createCipheriv,createDecipheriv,createHash,randomBytes,randomUUID} from 'node:crypto';
import {mkdir,readFile,rename,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {gunzipSync,gzipSync} from 'node:zlib';

const BASE_AAD = Buffer.from('hanako-sync:sync-base:v1');

function canonicalJson(value) {
  if (value === null || value === undefined || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map((item) => canonicalJson(item)).join(',') + ']';
  }
  const keys = Object.keys(value).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
}

function sameValue(a, b) {
  return canonicalJson(a) === canonicalJson(b);
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function pickWinner(localVal, remoteVal, {strategy = 'newest', localTime = 0, remoteTime = 0} = {}) {
  if (strategy === 'local') {
    return {winner: 'local', value: clone(localVal)};
  }
  if (strategy === 'remote') {
    return {winner: 'remote', value: clone(remoteVal)};
  }
  if (remoteTime > localTime) {
    return {winner: 'remote', value: clone(remoteVal)};
  }
  return {winner: 'local', value: clone(localVal)};
}

// 通用标量/叶子节点三方合并
function mergeLeaf(baseVal, localVal, remoteVal, ctx, conflictPath) {
  const localSameBase = sameValue(localVal, baseVal);
  const remoteSameBase = sameValue(remoteVal, baseVal);
  if (sameValue(localVal, remoteVal)) {
    return clone(localVal);
  }
  if (localSameBase && !remoteSameBase) {
    return clone(remoteVal);
  }
  if (!localSameBase && remoteSameBase) {
    return clone(localVal);
  }
  const picked = pickWinner(localVal, remoteVal, ctx);
  ctx.conflicts.push({path: conflictPath, resolution: picked.winner});
  return picked.value;
}

// 递归合并键值映射（适用于文件表、JSON 设置对象、modelSpecs）
function mergeRecordMap(baseMap, localMap, remoteMap, ctx, prefix, {deepObjects = false} = {}) {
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
    if (hasL && hasR) {
      if (deepObjects && l[key] && r[key] && typeof l[key] === 'object' && typeof r[key] === 'object' && !Array.isArray(l[key]) && !Array.isArray(r[key])) {
        const bObj = hasB && b[key] && typeof b[key] === 'object' && !Array.isArray(b[key]) ? b[key] : {};
        out[key] = mergeRecordMap(bObj, l[key], r[key], ctx, path, {deepObjects: true});
      } else {
        out[key] = mergeLeaf(hasB ? b[key] : undefined, l[key], r[key], ctx, path);
      }
    } else if (hasL && !hasR) {
      if (!hasB) {
        out[key] = clone(l[key]);
      } else if (!sameValue(l[key], b[key])) {
        // 本地修改而远端删除：按策略保留或删除，记录冲突
        const picked = pickWinner(l[key], undefined, ctx);
        ctx.conflicts.push({path, resolution: picked.winner});
        if (picked.value !== undefined) {
          out[key] = picked.value;
        }
      }
    } else if (!hasL && hasR) {
      if (!hasB) {
        out[key] = clone(r[key]);
      } else if (!sameValue(r[key], b[key])) {
        const picked = pickWinner(undefined, r[key], ctx);
        ctx.conflicts.push({path, resolution: picked.winner});
        if (picked.value !== undefined) {
          out[key] = picked.value;
        }
      }
    }
  }
  return out;
}

// 聊天记录消息列表按内容去重并按时间排序合并，防止双端同时对话时丢失消息
function mergeSessionMessages(baseMsgs, localMsgs, remoteMsgs) {
  const combined = [...(Array.isArray(localMsgs) ? localMsgs : []), ...(Array.isArray(remoteMsgs) ? remoteMsgs : [])];
  const baseKeys = new Set((Array.isArray(baseMsgs) ? baseMsgs : []).map(messageFingerprint));
  const localKeys = new Set((Array.isArray(localMsgs) ? localMsgs : []).map(messageFingerprint));
  const remoteKeys = new Set((Array.isArray(remoteMsgs) ? remoteMsgs : []).map(messageFingerprint));
  const seen = new Map();
  for (const msg of combined) {
    const key = messageFingerprint(msg);
    const deletedOnLocal = baseKeys.has(key) && !localKeys.has(key);
    const deletedOnRemote = baseKeys.has(key) && !remoteKeys.has(key);
    if (deletedOnLocal || deletedOnRemote) {
      continue;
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

function messageFingerprint(msg) {
  if (msg && typeof msg.id === 'string' && msg.id) {
    return 'id:' + msg.id;
  }
  return 'hash:' + createHash('sha256').update(canonicalJson(msg)).digest('hex').slice(0, 16);
}

function mergeProviderEntity(b, l, r, ctx) {
  const id = l?.id || r?.id || b?.id;
  const mergedSpecs = mergeRecordMap(b?.modelSpecs || {}, l?.modelSpecs || {}, r?.modelSpecs || {}, ctx, 'providers.' + id + '.modelSpecs', {deepObjects: true});
  const baseModels = new Set(b?.models || []);
  const localModels = new Set(l?.models || []);
  const remoteModels = new Set(r?.models || []);
  const allModelIds = new Set([...Object.keys(mergedSpecs), ...localModels, ...remoteModels]);
  const mergedModels = [];
  for (const mid of [...allModelIds].sort()) {
    const inB = baseModels.has(mid);
    const inL = localModels.has(mid);
    const inR = remoteModels.has(mid);
    if (inL && inR) {
      mergedModels.push(mid);
    } else if (inL && !inR) {
      if (!inB) {
        mergedModels.push(mid);
      }
    } else if (!inL && inR) {
      if (!inB) {
        mergedModels.push(mid);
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
  const baseUrl = mergeLeaf(b?.baseUrl || '', l?.baseUrl || '', r?.baseUrl || '', ctx, 'providers.' + id + '.baseUrl') || '';
  const api = mergeLeaf(b?.api || '', l?.api || '', r?.api || '', ctx, 'providers.' + id + '.api') || '';
  const extra = mergeRecordMap(b?.extra || {}, l?.extra || {}, r?.extra || {}, ctx, 'providers.' + id + '.extra', {deepObjects: true});

  // 凭据安全合并：当本地未勾选读取该供应商 Key 时，保留远端已加密备份的 API Key，避免误删凭据
  let apiKey;
  if (l?.apiKey !== undefined && r?.apiKey !== undefined) {
    apiKey = mergeLeaf(b?.apiKey, l.apiKey, r.apiKey, ctx, 'providers.' + id + '.apiKey');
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

function mergeKeyedEntities(baseList, localList, remoteList, ctx, domainName, mergeOne) {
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
    if (l && r) {
      out.push(mergeOne(b, l, r, ctx));
      stat.merged++;
    } else if (l && !r) {
      if (!b) {
        out.push(clone(l));
        stat.addedFromLocal++;
      } else if (!sameValue(l, b)) {
        const picked = pickWinner(l, undefined, ctx);
        ctx.conflicts.push({path: domainName + '.' + id, resolution: picked.winner});
        if (picked.value !== undefined) {
          out.push(picked.value);
          stat.merged++;
        } else {
          stat.deleted++;
        }
      } else {
        stat.deleted++;
      }
    } else if (!l && r) {
      if (!b) {
        out.push(clone(r));
        stat.addedFromRemote++;
      } else if (!sameValue(r, b)) {
        const picked = pickWinner(undefined, r, ctx);
        ctx.conflicts.push({path: domainName + '.' + id, resolution: picked.winner});
        if (picked.value !== undefined) {
          out.push(picked.value);
          stat.merged++;
        } else {
          stat.deleted++;
        }
      } else {
        stat.deleted++;
      }
    }
  }
  return {items: out, stat};
}

// 执行全量快照三方双向合并（支持 v1 与 v2 快照）
export function mergeSnapshots(base, local, remote, {strategy = 'newest'} = {}) {
  const localTime = Date.parse(local?.createdAt || '') || Date.now();
  const remoteTime = Date.parse(remote?.createdAt || '') || 0;
  const ctx = {strategy, localTime, remoteTime, conflicts: []};

  if (!remote) {
    const merged = clone(local);
    merged.version = 2;
    merged.createdAt = new Date().toISOString();
    return {
      merged,
      stats: {providers: {addedFromLocal: merged.providers.length, addedFromRemote: 0, merged: 0, deleted: 0}},
      conflicts: [],
      localWriteNeeded: false,
      remoteWriteNeeded: true,
    };
  }

  const providersRes = mergeKeyedEntities(base?.providers, local?.providers, remote?.providers, ctx, 'providers', mergeProviderEntity);
  const providerFiles = mergeRecordMap(base?.providerFiles, local?.providerFiles, remote?.providerFiles, ctx, 'providerFiles');

  const agentsRes = mergeKeyedEntities(base?.agents, local?.agents, remote?.agents, ctx, 'agents', (b, l, r, c) => ({
    id: l.id,
    profile: mergeLeaf(b?.profile ?? null, l?.profile ?? null, r?.profile ?? null, c, 'agents.' + l.id + '.profile'),
    config: l?.config && r?.config && typeof l.config === 'object' && typeof r.config === 'object'
      ? mergeRecordMap(b?.config || {}, l.config, r.config, c, 'agents.' + l.id + '.config', {deepObjects: true})
      : mergeLeaf(b?.config ?? null, l?.config ?? null, r?.config ?? null, c, 'agents.' + l.id + '.config'),
    files: mergeRecordMap(b?.files || {}, l?.files || {}, r?.files || {}, c, 'agents.' + l.id + '.files'),
  }));

  const rolesRes = mergeKeyedEntities(base?.roles, local?.roles, remote?.roles, ctx, 'roles', (b, l, r, c) => ({
    id: l.id,
    definition: mergeLeaf(b?.definition ?? null, l?.definition ?? null, r?.definition ?? null, c, 'roles.' + l.id + '.definition'),
    files: mergeRecordMap(b?.files || {}, l?.files || {}, r?.files || {}, c, 'roles.' + l.id + '.files'),
  }));

  const settings = mergeRecordMap(base?.settings || {}, local?.settings || {}, remote?.settings || {}, ctx, 'settings', {deepObjects: true});

  const skillsRes = mergeKeyedEntities(base?.skills, local?.skills, remote?.skills, ctx, 'skills', (b, l, r, c) => ({
    id: l.id,
    files: mergeRecordMap(b?.files || {}, l?.files || {}, r?.files || {}, c, 'skills.' + l.id + '.files'),
  }));

  const extensionsRes = mergeKeyedEntities(base?.extensions, local?.extensions, remote?.extensions, ctx, 'extensions', (b, l, r, c) => ({
    id: l.id,
    source: l.source || r.source || 'plugins',
    dataRoot: l.dataRoot || r.dataRoot || 'plugin-data',
    manifest: mergeLeaf(b?.manifest ?? null, l?.manifest ?? null, r?.manifest ?? null, c, 'extensions.' + l.id + '.manifest'),
    config: mergeLeaf(b?.config ?? null, l?.config ?? null, r?.config ?? null, c, 'extensions.' + l.id + '.config'),
    files: mergeRecordMap(b?.files || {}, l?.files || {}, r?.files || {}, c, 'extensions.' + l.id + '.files'),
  }));

  const sessionsRes = mergeKeyedEntities(base?.sessions, local?.sessions, remote?.sessions, ctx, 'sessions', (b, l, r, c) => ({
    id: l.id,
    meta: mergeLeaf(b?.meta ?? null, l?.meta ?? null, r?.meta ?? null, c, 'sessions.' + l.id + '.meta'),
    messages: mergeSessionMessages(b?.messages, l?.messages, r?.messages),
    files: mergeRecordMap(b?.files || {}, l?.files || {}, r?.files || {}, c, 'sessions.' + l.id + '.files'),
  }));

  const merged = {
    version: 2,
    createdAt: new Date().toISOString(),
    providers: providersRes.items,
    providerFiles,
    agents: agentsRes.items,
    roles: rolesRes.items,
    settings,
    skills: skillsRes.items,
    extensions: extensionsRes.items,
    sessions: sessionsRes.items,
  };

  const comparable = (snap) => ({
    providers: snap?.providers || [],
    providerFiles: snap?.providerFiles || {},
    agents: snap?.agents || [],
    roles: snap?.roles || [],
    settings: snap?.settings || {},
    skills: snap?.skills || [],
    extensions: snap?.extensions || [],
    sessions: snap?.sessions || [],
  });

  const localWriteNeeded = !sameValue(comparable(local), comparable(merged));
  const remoteWriteNeeded = !sameValue(comparable(remote), comparable(merged));

  return {
    merged,
    stats: {
      providers: providersRes.stat,
      agents: agentsRes.stat,
      roles: rolesRes.stat,
      skills: skillsRes.stat,
      extensions: extensionsRes.stat,
      sessions: sessionsRes.stat,
      conflictCount: ctx.conflicts.length,
    },
    conflicts: ctx.conflicts,
    localWriteNeeded,
    remoteWriteNeeded,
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
