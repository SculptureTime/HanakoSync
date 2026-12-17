import {createDecipheriv,randomBytes,randomUUID} from 'node:crypto';
import {writeFramedJson,readFramedJson,isFramedJson,framedLazyObject} from '../framed-json.js';
import {lstat,mkdir,readdir,readFile,rename,rm,writeFile} from 'node:fs/promises';
import {dirname,join,resolve,sep} from 'node:path';
import {gunzipSync} from 'node:zlib';

export const SYNC_DOMAINS = ['providers', 'agents', 'roles', 'settings', 'skills', 'extensions', 'sessions'];
export const DEFAULT_SELECTED_DOMAINS = [...SYNC_DOMAINS];
export const DOMAIN_STATUSES = ['complete', 'excluded', 'partial', 'failed', 'unsupported', 'denied'];
export const TX_STATES = {
  PREPARED: 'PREPARED',
  LOCAL_APPLIED: 'LOCAL_APPLIED',
  REMOTE_COMMITTED: 'REMOTE_COMMITTED',
  VERIFIED: 'VERIFIED',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
  ROLLED_BACK: 'ROLLED_BACK',
  RECOVERY_REQUIRED: 'RECOVERY_REQUIRED',
};

const BACKUP_AAD = Buffer.from('hanako-sync:restore-backup:v1');
const MAX_BACKUPS = 5;
const MODEL_SPEC_WHITELIST = new Set(['id', 'name', 'provider', 'api', 'baseUrl', 'contextWindow', 'maxTokens', 'reasoning', 'reasoningEffort', 'defaultThinkingLevel', 'thinkingLevels', 'xhigh', 'serviceTiers', 'isCurrent', 'input', 'output', 'modalities', 'audio', 'audioTransport', 'audioTransportSupported', 'video', 'videoTransport', 'videoTransportSupported', 'cost', 'compat', 'capabilities', 'tags', 'description', 'enabled', 'temperature', 'topP', 'context', 'maxOutput', 'maxOutputTokens', 'image', 'vision', 'thinkingLevelMap', 'type', 'toolUse', 'visionCapabilities']);
const PROVIDER_EXTRA_WHITELIST = new Set(['name', 'displayName', 'enabled', 'region', 'apiVersion', 'timeoutMs', 'compat', 'defaultModel', 'modelsUrl']);
const PORTABLE_PREFERENCES_WHITELIST = new Set(['primaryAgent', 'locale', 'language', 'theme', 'utility_model', 'appearance', 'experiments']);
const PORTABLE_EXTENSION_WHITELIST = new Set(['id', 'kind', 'name', 'version', 'origin', 'ref', 'hostEnabled', 'enabled']);
// 强化敏感键名匹配，覆盖独立 token / botToken / access_token / jwt / secret / password / cookie / oauth，同时不误伤 token_budget 等非凭据配置键
const SECRET_KEY_PATTERN = /(^(token|tokens|botToken|bot_token)$|(^|[_-])(oauth|jwt|secret|password|passwd|credential|credentials|cookie|cookies|authorization|bearer|private[_-]?key|client[_-]?secret|account[_-]?id|session[_-]?(id|token)|access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?token|auth[_-]?token|bot[_-]?token)($|[_-]))/i;
// 敏感值特征匹配，防止嵌入普通配置字段的密钥或令牌泄露
const SECRET_VALUE_PATTERN = /^(ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{16,}|Bearer\s+\S{12,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})$/;
const FORBIDDEN_FILE_PATTERNS = [/(^|\/)(auth|oauth|credentials?|secrets?|tokens?|session-token)\.(json|yaml|yml)$/i, /\.(key|pem|p12|pfx|crt|cer|sqlite|db|bin|exe|dll|so|dylib|zip|tar|gz|png|jpg|jpeg|webp|gif|mp4|mp3|wav|pdf)$/i, /(^|\/)connection\.(vault\.json|key)$/i, /(^|\/)sync-base\.(vault\.json|key)$/i, /(^|\/)sync-journal\.json$/i];

export function normalizeRelPath(relPath) {
  if (typeof relPath !== 'string' || !relPath || relPath.length > 512 || /[\0\r\n]/.test(relPath)) {
    return null;
  }
  const unified = relPath.replaceAll('\\', '/').replace(/^\/+/, '');
  const parts = unified.split('/');
  if (!parts.length || parts.some((p) => !p || p === '.' || p === '..' || p.includes(':'))) {
    return null;
  }
  return parts.join('/');
}

export function isSealedCredentialContent(text) {
  return typeof text === 'string' && /^HANA-SECRET-\d+\./.test(text.trimStart());
}

// Whole-file YAML replacement cannot safely preserve device-bound values.
// Conservative guard: reject known sealed values anywhere, common credential
// field names (including quoted/flow YAML), and recognizable literal secrets.
export function hasAgentLocalCredential(text) {
  if (typeof text !== 'string') return false;
  if (/HANA-SECRET-|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{16,}|Bearer\s+\S{12,}/i.test(text)) return true;
  const keys = text.matchAll(/(?:^|[\s,{])["']?([A-Za-z][A-Za-z0-9_-]*)["']?\s*:/g);
  for (const [, key] of keys) {
    const compact = key.replace(/[_-]/g, '').toLowerCase();
    if (SECRET_KEY_PATTERN.test(key) || /^(?:apikey|authorization|auth|oauth|password|passwd|secret|secrets|credentials?|privatekey|clientsecret|accesstoken|refreshtoken|idtoken|sessiontoken|authtoken|apitoken|bottoken|accountid|cookie|cookies|token|tokens)$/.test(compact)) return true;
  }
  return false;
}

export function isAgentConfigPath(rel) {
  return /^agents\/[^/]+\/config\.ya?ml$/i.test(String(rel).replaceAll('\\', '/'));
}

export function assertAgentConfigPortable(text) {
  if (hasAgentLocalCredential(text)) throw new Error('助手配置包含本机凭据，禁止整文件恢复或覆盖；请保留本机配置');
}

export function assertNotSealedContent(text, label = '目标文件') {
  if (isSealedCredentialContent(text)) {
    throw new Error(label + ' 已启用宿主本机封存格式（HANA-SECRET-），禁止读取或覆盖明文');
  }
}

export function isForbiddenFile(relPath) {
  return FORBIDDEN_FILE_PATTERNS.some((re) => re.test(relPath));
}

export function resolveInside(rootDir, relPath) {
  const safe = normalizeRelPath(relPath);
  if (!safe) {
    throw new Error('非法的相对路径：' + String(relPath));
  }
  const base = resolve(rootDir);
  const full = resolve(base, safe);
  if (full !== base && !full.startsWith(base + sep)) {
    throw new Error('路径越界：' + safe);
  }
  return {safe, full};
}

export async function pathExists(targetPath) {
  try {
    await lstat(targetPath);
    return true;
  } catch {
    return false;
  }
}

export async function atomicWriteText(fullPath, content, {mode} = {}) {
  await mkdir(dirname(fullPath), {recursive: true});
  const tmp = fullPath + '.' + randomUUID() + '.tmp';
  try {
    const opts = mode !== undefined ? {encoding: 'utf8', flag: 'wx', mode} : {encoding: 'utf8', flag: 'wx'};
    await writeFile(tmp, content, opts);
    await rename(tmp, fullPath);
  } finally {
    await rm(tmp, {force: true}).catch(() => {});
  }
}

export function sanitizeModelSpec(model) {
  if (!model || typeof model !== 'object' || Array.isArray(model)) {
    return null;
  }
  const id = typeof model.id === 'string' && model.id.trim() ? model.id.trim() : '';
  if (!id || id.length > 512) {
    return null;
  }
  const out = {id};
  for (const [k, v] of Object.entries(model)) {
    if (k === 'id' || v === undefined || !MODEL_SPEC_WHITELIST.has(k)) {
      continue;
    }
    const clean = sanitizeSafeValue(v);
    if (clean !== undefined) {
      out[k] = clean;
    }
  }
  return out;
}

// Only explicit user-configurable native model fields may be reset to defaults.
// Preserve unknown and host-managed fields; legacy projections are never authoritative.
export const NATIVE_MODEL_RESET_FIELDS = Object.freeze(['name','api','baseUrl','context','contextWindow','maxOutput','maxTokens','maxOutputTokens','image','vision','video','audio','reasoning','xhigh','thinkingLevels','thinkingLevelMap','type','defaultThinkingLevel','compat','toolUse','visionCapabilities']);
export function restoreNativeModelFields(prior, incoming, authoritative = false) {
  const out = prior && typeof prior === 'object' ? {...prior} : {};
  if (!authoritative) return {...out,...incoming};
  const portable = sanitizeModelSpec({...out,id:typeof out.id==='string'?out.id:'model'}) || {};
  // Preserve host-only/unknown properties, replace the entire supported portable model object.
  // An omitted portable property means "use host default", not "keep local override".
  for (const key of Object.keys(portable)) if (key!=='id') delete out[key];
  return {...out,...incoming};
}

// Explicitly configured HTTP headers are portable configuration. Keep values
// in encrypted snapshots only, never pass through generic secret stripping.
export function sanitizeProviderHeaders(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out = {};
  for (const [name, value] of Object.entries(raw)) {
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || name.length > 256 ||
        ['__proto__', 'constructor', 'prototype'].includes(name.toLowerCase())) return undefined;
    const valid = v => typeof v === 'string' && v.length <= 65536 && !/[\r\n\0]/.test(v) && !isSealedCredentialContent(v);
    if (valid(value)) out[name] = value;
    else if (Array.isArray(value) && value.length <= 100 && value.every(valid)) out[name] = [...value];
    else return undefined;
  }
  return out;
}

// The host stores user media models in provider-catalog.json providers[id].media.
// Only model identity and verified portable metadata are exported; no credential
// lanes, runtime-discovered capabilities, command lines or provider-private state.
const MEDIA_KINDS = Object.freeze({image_generation:'imageGeneration',video_generation:'videoGeneration',speech_generation:'speechGeneration',speech_recognition:'speechRecognition'});
const MEDIA_FIELDS = new Set(['id','name','displayName','display_name','protocolId','protocol_id','description']);
export function sanitizePortableMedia(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const result = {};
  const valid = v => typeof v === 'string' && v.trim() && v.length <= 1024 && !hasAgentLocalCredential(v) && !/[\r\n\0]/.test(v);
  for (const [kind,alias] of Object.entries(MEDIA_KINDS)) {
    const config=raw[kind] ?? raw[alias];
    if (!config || !Array.isArray(config.models) || config.models.length>3000) continue;
    const models=[],seen=new Set();
    for (const value of config.models) {
      const id=typeof value==='string'?value:value?.id;
      if (!valid(id)||['__proto__','constructor','prototype'].includes(id)||seen.has(id)) continue;
      seen.add(id);
      if(typeof value==='string'){models.push(id);continue;}
      const entry={id};
      for(const [key,val] of Object.entries(value))if(MEDIA_FIELDS.has(key)&&valid(val))entry[key]=val;
      models.push(entry);
    }
    if(models.length) result[kind]={models};
  }
  return Object.keys(result).length ? result : undefined;
}

// Keep local-only models, unknown host metadata and credentials. A legacy
// snapshot lacking media does not imply deletion; only selected providers write.
export function mergePortableMedia(prior, incoming) {
  const portable=sanitizePortableMedia(incoming);
  if (!portable) return prior;
  const out=prior && typeof prior==='object' && !Array.isArray(prior)?{...prior}:{};
  const idOf=m=>typeof m==='string'?m:m?.id;
  for(const [kind,config] of Object.entries(portable)){
    const alias=MEDIA_KINDS[kind], old=out[kind]??out[alias]??{};
    const models=Array.isArray(old.models)?[...old.models]:[];
    for(const model of config.models){
      const id=idOf(model),index=models.findIndex(m=>idOf(m)===id);
      if(index<0){models.push(model);continue;}
      const previous=models[index];
      if(typeof model==='object')models[index]={...(typeof previous==='object'&&previous!==null?previous:{}),...model};
    }
    out[kind]={...old,models};
    if(alias!==kind)delete out[alias];
  }
  return out;
}

export function sanitizeProviderExtra(raw, {includeHeaders = true} = {}) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return out;
  }
  if (includeHeaders && Object.hasOwn(raw, 'headers')) {
    const headers = sanitizeProviderHeaders(raw.headers);
    if (headers !== undefined) out.headers = headers;
  }
  if (includeHeaders) {
    const media=sanitizePortableMedia(raw.media);
    if(media)out.media=media;
  }
  for (const [k, v] of Object.entries(raw)) {
    if (!PROVIDER_EXTRA_WHITELIST.has(k) || v === undefined) {
      continue;
    }
    const clean = sanitizeSafeValue(v);
    if (clean !== undefined) {
      out[k] = clean;
    }
  }
  return out;
}

// 按白名单过滤全局偏好，剥离设备专属的 workspace_ui_state、窗口态与本地绝对路径
export function sanitizePortablePreferences(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!PORTABLE_PREFERENCES_WHITELIST.has(k) || v === undefined) {
      continue;
    }
    const clean = sanitizeSafeValue(v, {keepApiKey: false});
    if (clean !== undefined) {
      out[k] = clean;
    }
  }
  return out;
}

// 按白名单过滤扩展安装清单，剥离设备路径 location、本机批准记录 approval 与凭据
export function sanitizePortableExtensionRecord(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : '';
  if (!id || id === 'hanako-sync') {
    return null;
  }
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,199}$/.test(id) || ['__proto__','constructor','prototype'].includes(id)) return null;
  const out = {id};
  const safeText = v => typeof v==='string' && v.length<=240 && /^[^\\/:?@#\x00-\x1f]+$/.test(v) && !/HANA-SECRET-|ghp_|github_pat_|Bearer\s/i.test(v) && sanitizeSafeValue(v)===v;
  const safeRef = v => typeof v==='string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,239}$/.test(v) && sanitizeSafeValue(v)===v;
  const safeSource = v => {
    if (typeof v!=='string'||v.length>512||sanitizeSafeValue(v)!==v||/HANA-SECRET-|ghp_|github_pat_|Bearer\s/i.test(v))return undefined;
    if (/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(v)&&!v.includes('..'))return v;
    try { const u=new URL(v);if(u.protocol==='https:'&&!u.username&&!u.password&&!u.search&&!u.hash&&!['localhost','127.0.0.1','[::1]'].includes(u.hostname))return u.toString(); } catch {}
    return undefined;
  };
  for (const k of PORTABLE_EXTENSION_WHITELIST) {
    const v=raw[k];
    if(k==='id')continue;
    if(k==='hostEnabled'||k==='enabled'){if(typeof v==='boolean')out.hostEnabled=v;continue;}
    if(k==='ref'?safeRef(v):safeText(v))out[k]=v;
  }
  if(typeof raw.source==='string'){const clean=safeSource(raw.source);if(clean)out.source=clean;}
  else if(raw.source&&typeof raw.source==='object'&&!Array.isArray(raw.source)){
    const source={};
    for(const k of ['repo','repository','url','marketUrl','indexUrl','sourceUrl','manifestUrl','marketplaceUrl']){
      const v=safeSource(raw.source[k]);if(v)source[k]=v;
    }
    for(const k of ['type','kind','marketId','sourceId','marketplaceId','publisher','ref','tag','branch']){
      if(safeRef(raw.source[k]))source[k]=raw.source[k];
    }
    if(Object.keys(source).length)out.source=source;
  }
  return out;
}

// 递归剥离敏感键与敏感值，禁止 OAuth/Token/JWT/Cookie/密钥进入快照
export function sanitizeSafeValue(value, {keepApiKey = false} = {}) {
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === 'string') {
    if (!keepApiKey && (SECRET_VALUE_PATTERN.test(value.trim()) || /HANA-SECRET-/i.test(value))) {
      return undefined;
    }
    return value;
  }
  if (typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeSafeValue(item, {keepApiKey})).filter((x) => x !== undefined);
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (SECRET_KEY_PATTERN.test(k)) {
      continue;
    }
    if (!keepApiKey && /^api[_-]?key$/i.test(k)) {
      continue;
    }
    const clean = sanitizeSafeValue(v, {keepApiKey});
    if (clean !== undefined) {
      out[k] = clean;
    }
  }
  return out;
}

// 结构化安全 YAML 解析器（拒绝锚点、多行块及不可解析语法，解析后按敏感键/值过滤再序列化）
export function parseAndSanitizeSimpleYaml(text) {
  if (typeof text !== 'string') {
    return null;
  }
  const lines = text.split(/\r?\n/);
  const root = {};
  const stack = [{indent: -1, container: root}];
  let hasContent = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }
    // 拒绝复杂或不安全 YAML 语法（锚点、引用、块标量、内联对象/数组）
    if (/[&*!|>]/.test(trimmed[0]) || /:\s*[|>]\s*$/.test(trimmed)) {
      return null;
    }
    const indent = rawLine.length - rawLine.trimStart().length;
    if (indent % 2 !== 0) {
      return null;
    }
    while (stack.length > 1 && indent <= stack[stack.length - 1].indent) {
      stack.pop();
    }
    const parent = stack[stack.length - 1].container;
    if (trimmed.startsWith('- ')) {
      const valStr = trimmed.slice(2).trim();
      if (!Array.isArray(parent)) {
        return null;
      }
      if (!SECRET_VALUE_PATTERN.test(valStr.replace(/^['"]|['"]$/g, ''))) {
        parent.push(valStr);
      }
      hasContent = true;
      continue;
    }
    const kv = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(trimmed);
    if (!kv || Array.isArray(parent)) {
      return null;
    }
    const key = kv[1];
    const valRaw = kv[2].trim();
    hasContent = true;
    if (SECRET_KEY_PATTERN.test(key) || /^api[_-]?key$/i.test(key)) {
      continue;
    }
    if (valRaw === '') {
      const nextContainer = {};
      parent[key] = nextContainer;
      stack.push({indent, container: nextContainer});
    } else {
      const unquoted = valRaw.replace(/^['"]|['"]$/g, '');
      if (SECRET_VALUE_PATTERN.test(unquoted)) {
        continue;
      }
      parent[key] = valRaw;
    }
  }

  if (!hasContent && lines.some((l) => l.trim() && !l.trim().startsWith('#'))) {
    return null;
  }
  const outLines = [];
  function dump(obj, depth) {
    const pad = '  '.repeat(depth);
    for (const [k, v] of Object.entries(obj)) {
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        if (Object.keys(v).length > 0) {
          outLines.push(pad + k + ':');
          dump(v, depth + 1);
        }
      } else {
        outLines.push(pad + k + ': ' + String(v));
      }
    }
  }
  dump(root, 0);
  return outLines.join('\n') + (outLines.length > 0 ? '\n' : '');
}

// 加密恢复前备份存储（完整记录已有文件及原本不存在的路径，支持彻底回滚）
export function createEncryptedBackupStore(dataDir) {
  function paths() {
    if (typeof dataDir !== 'string' || !dataDir) {
      return null;
    }
    const dir = join(dataDir, 'restore-backups');
    return {dir, key: join(dir, 'backup.key')};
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
      throw new Error('Invalid backup key');
    }
    return key;
  }

  async function openBackup(raw, key) {
    const env = JSON.parse(raw);
    if (env.version !== 1) {
      throw new Error('不支持的备份版本');
    }
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(env.iv, 'base64'));
    decipher.setAAD(BACKUP_AAD);
    decipher.setAuthTag(Buffer.from(env.tag, 'base64'));
    const dec = Buffer.concat([decipher.update(Buffer.from(env.data, 'base64')), decipher.final()]);
    const plain = env.encoding === 'gzip' ? gunzipSync(dec) : dec;
    try {
      return JSON.parse(plain.toString('utf8'));
    } finally {
      dec.fill(0);
      if (plain !== dec) {
        plain.fill(0);
      }
    }
  }

  return {
    async create({hostHome, reason = 'restore', files, fileSource=null,filePaths=null,absentPaths = [], runtime = false, expectedAfter = {}, nativeAgents = null}) {
      const p = paths();
      if (!p) {
        return null;
      }
      await mkdir(p.dir, {recursive: true});
      const id = new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomUUID().slice(0, 6);
      const key = await keyFor(p.key, true);
      try {
        const sortedAbsent = [...new Set(absentPaths)].sort();
        const names=fileSource?[...filePaths].sort():Object.keys(files).sort();
        if(new Set(names).size!==names.length)throw Error('事务备份文件路径重复');
        const body=fileSource?framedLazyObject(async function*(){const expected=new Set(names);for await(const pair of fileSource()){if(!Array.isArray(pair)||!expected.delete(pair[0]))throw Error('事务备份文件路径不一致');yield pair;}if(expected.size)throw Error('事务备份文件不完整');}):files;
        const meta = {
          id,
          createdAt: new Date().toISOString(),
          hostHome,
          reason,
          fileCount:names.length,
          absentCount: sortedAbsent.length,
          filePaths:names,
          absentPaths: sortedAbsent,
          ...(runtime ? {runtime: true} : {}),
          ...(nativeAgents ? {nativeAgentCount:nativeAgents.length} : {}),
        };
        await writeFramedJson(join(p.dir,id+'.enc.json'),{meta,files:body,absentPaths:sortedAbsent,...(runtime?{expectedAfter}:{}),...(nativeAgents?{nativeAgents}:{})},key,'rollback:'+id);
        await atomicWriteText(join(p.dir, id + '.meta.json'), JSON.stringify(meta, null, 2), {mode: 0o600});
        await this.prune();
        return meta;
      } finally {
        key.fill(0);
      }
    },
    async list() {
      const p = paths();
      if (!p || !(await pathExists(p.dir))) {
        return [];
      }
      const names = (await readdir(p.dir)).filter((n) => n.endsWith('.meta.json')).sort().reverse();
      const items = [];
      for (const name of names) {
        try {
          items.push(JSON.parse(await readFile(join(p.dir, name), 'utf8')));
        } catch {
          // 跳过损坏元数据
        }
      }
      return items;
    },
    async load(id) {
      const p = paths();
      if (!p || !/^[A-Za-z0-9_-]{8,80}$/.test(id)) {
        throw new Error('无效的备份 ID');
      }
      const key = await keyFor(p.key, false);
      try {
        const path=join(p.dir,id+'.enc.json');
        if(await isFramedJson(path))return await readFramedJson(path,key,'rollback:'+id);
        // Preserve existing local crash-recovery backups; remote v4 remains unchanged.
        return await openBackup(await readFile(path,'utf8'),key);
      } finally {
        key.fill(0);
      }
    },
    async prune() {
      const p = paths();
      if (!p || !(await pathExists(p.dir))) {
        return;
      }
      const metas = (await readdir(p.dir)).filter((n) => n.endsWith('.meta.json')).sort();
      while (metas.length > MAX_BACKUPS) {
        const oldest = metas.shift();
        const baseId = oldest.replace(/\.meta\.json$/, '');
        await rm(join(p.dir, baseId + '.meta.json'), {force: true}).catch(() => {});
        await rm(join(p.dir, baseId + '.enc.json'), {force: true}).catch(() => {});
      }
    },
  };
}

// 脱敏事务日志存储（不记录任何明文凭据，支持崩溃/中断后识别并阻断后续修改）
export function createSyncJournal(dataDir) {
  function journalPath() {
    if (typeof dataDir !== 'string' || !dataDir) {
      return null;
    }
    return join(dataDir, 'sync-journal.json');
  }

  return {
    async read() {
      const jp = journalPath();
      if (!jp || !(await pathExists(jp))) {
        return null;
      }
      try {
        return JSON.parse(await readFile(jp, 'utf8'));
      } catch {
        return null;
      }
    },
    async write(entry) {
      const jp = journalPath();
      if (!jp) {
        return entry;
      }
      const sanitized = {
        txId: entry.txId,
        type: entry.type,
        state: entry.state,
        startedAt: entry.startedAt,
        updatedAt: new Date().toISOString(),
        backupId: entry.backupId || null,
        hostHome: entry.hostHome || null,
        repo: entry.repo || null,
        expectedSha: entry.expectedSha ?? null,
        remoteSha: entry.remoteSha ?? null,
        modifiedFiles: Array.isArray(entry.modifiedFiles) ? entry.modifiedFiles : [],
        createdFiles: Array.isArray(entry.createdFiles) ? entry.createdFiles : [],
        deletedFiles: Array.isArray(entry.deletedFiles) ? entry.deletedFiles : [],
        error: typeof entry.error === 'string' ? entry.error.slice(0, 300) : null,
      };
      await atomicWriteText(jp, JSON.stringify(sanitized, null, 2), {mode: 0o600});
      return sanitized;
    },
    async checkRecovery() {
      const current = await this.read();
      if (!current) {
        return {needsRecovery: false, journal: null};
      }
      const terminal = new Set([TX_STATES.COMPLETED, TX_STATES.ROLLED_BACK, TX_STATES.FAILED]);
      if (!terminal.has(current.state)) {
        const flagged = await this.write({...current, state: TX_STATES.RECOVERY_REQUIRED, error: current.error || '检测到上次未完成的同步或恢复事务'});
        return {needsRecovery: true, journal: flagged};
      }
      return {needsRecovery: current.state === TX_STATES.RECOVERY_REQUIRED, journal: current};
    },
    async clear() {
      const jp = journalPath();
      if (!jp) {
        return;
      }
      await rm(jp, {force: true}).catch(() => {});
    },
  };
}

// 事务式批量写入宿主文件：记录完整前置状态（含不存在的路径），失败时严格回滚并校验回滚结果
export async function executeTransactionalWrite({
  hostHome,
  dataDir,
  operations,
  reason = 'restore',
  txId = randomUUID(),
  writeHook = null,
  rollbackHook = null,
}) {
  const backupStore = createEncryptedBackupStore(dataDir);
  const journal = createSyncJournal(dataDir);
  const preState = {};
  const absentPaths = [];
  const createdFiles = [];
  const modifiedFiles = [];
  const deletedFiles = [];

  for (const op of operations) {
    const {safe, full} = resolveInside(hostHome, op.relPath);
    if (isForbiddenFile(safe)) {
      throw new Error('拒绝写入受保护文件：' + safe);
    }
    if (isAgentConfigPath(safe) && op.action !== 'delete') assertAgentConfigPortable(op.content);
    if (await pathExists(full)) {
      const info = await lstat(full);
      if (info.isSymbolicLink() || !info.isFile()) {
        throw new Error('目标路径不是常规文件：' + safe);
      }
      preState[safe] = await readFile(full, 'utf8');
      if (isAgentConfigPath(safe)) assertAgentConfigPortable(preState[safe]);
    } else {
      preState[safe] = null;
      absentPaths.push(safe);
    }
  }

  const backupFiles = {};
  for (const [rel, val] of Object.entries(preState)) {
    if (val !== null) {
      backupFiles[rel] = val;
    }
  }
  const backupMeta = await backupStore.create({hostHome, reason, files: backupFiles, absentPaths});

  const tx = {
    txId,
    type: reason,
    state: TX_STATES.PREPARED,
    startedAt: new Date().toISOString(),
    backupId: backupMeta?.id || null,
    hostHome,
    modifiedFiles: [],
    createdFiles: [],
    deletedFiles: [],
    error: null,
  };
  await journal.write(tx);

  try {
    for (const op of operations) {
      const {safe, full} = resolveInside(hostHome, op.relPath);
      if (typeof writeHook === 'function') {
        await writeHook(op, safe);
      }
      if (op.action === 'delete') {
        if (await pathExists(full)) {
          await rm(full, {force: true});
          deletedFiles.push(safe);
        }
      } else {
        const existed = preState[safe] !== null;
        await atomicWriteText(full, op.content);
        if (existed) {
          modifiedFiles.push(safe);
        } else {
          createdFiles.push(safe);
        }
      }
      tx.modifiedFiles = [...modifiedFiles];
      tx.createdFiles = [...createdFiles];
      tx.deletedFiles = [...deletedFiles];
      await journal.write(tx);
    }

    for (const op of operations) {
      const {safe, full} = resolveInside(hostHome, op.relPath);
      if (op.action === 'delete') {
        if (await pathExists(full)) {
          throw new Error('删除验证失败：' + safe);
        }
      } else {
        const readBack = await readFile(full, 'utf8');
        if (readBack !== op.content) {
          throw new Error('写入一致性验证失败：' + safe);
        }
        if (safe.endsWith('.json')) {
          JSON.parse(readBack);
        }
      }
    }

    tx.state = TX_STATES.LOCAL_APPLIED;
    await journal.write(tx);
    return {txId, backupId: backupMeta?.id || null, modifiedFiles, createdFiles, deletedFiles};
  } catch (err) {
    // 严格回滚并逐文件校验回滚结果，任何回滚失败必须标记 RECOVERY_REQUIRED
    const rollbackErrors = [];
    for (const safe of [...createdFiles].reverse()) {
      const {full} = resolveInside(hostHome, safe);
      try {
        if (typeof rollbackHook === 'function') {
          await rollbackHook('delete', safe);
        }
        await rm(full, {force: true});
        if (await pathExists(full)) {
          rollbackErrors.push('未能删除新建文件：' + safe);
        }
      } catch (re) {
        rollbackErrors.push('回滚新建文件失败 ' + safe + '：' + (re?.message || '未知错误'));
      }
    }
    for (const safe of [...modifiedFiles, ...deletedFiles].reverse()) {
      const orig = preState[safe];
      if (typeof orig !== 'string') {
        continue;
      }
      const {full} = resolveInside(hostHome, safe);
      try {
        if (typeof rollbackHook === 'function') {
          await rollbackHook('restore', safe);
        }
        await atomicWriteText(full, orig);
        const verify = await readFile(full, 'utf8');
        if (verify !== orig) {
          rollbackErrors.push('回滚内容校验不一致：' + safe);
        }
      } catch (re) {
        rollbackErrors.push('回滚原始文件失败 ' + safe + '：' + (re?.message || '未知错误'));
      }
    }

    if (rollbackErrors.length > 0) {
      tx.state = TX_STATES.RECOVERY_REQUIRED;
      tx.error = '回滚未完全成功，需人工恢复：' + rollbackErrors.join('; ');
      await journal.write(tx);
      const fatal = new Error(tx.error);
      fatal.rolledBack = false;
      fatal.recoveryRequired = true;
      fatal.backupId = backupMeta?.id || null;
      throw fatal;
    }

    tx.state = TX_STATES.ROLLED_BACK;
    tx.error = err?.message || '事务写入失败并已回滚';
    await journal.write(tx);
    const wrapped = new Error('恢复过程失败，已自动回滚全部变更：' + (err?.message || '未知错误'));
    wrapped.rolledBack = true;
    wrapped.backupId = backupMeta?.id || null;
    throw wrapped;
  }
}
