import {nativeSessionFile} from '../lib/portable-sessions.js';
import {createHash,randomBytes} from 'node:crypto';
import {writeFramedJson,readFramedJson} from '../lib/framed-json.js';
import {lstat,mkdir,open,readdir,readFile,rename,rm,stat,writeFile} from 'node:fs/promises';
import {basename,dirname,isAbsolute,join,relative,resolve} from 'node:path';
import {
  TX_STATES,
  createEncryptedBackupStore,
  createSyncJournal,
  sanitizePortableExtensionRecord,
  sanitizePortablePreferences,
  sanitizeProviderExtra,
  sanitizeModelSpec,
  restoreNativeModelFields,
  mergePortableMedia,
  hasAgentLocalCredential,
  isAgentConfigPath,
  assertAgentConfigPortable,
} from '../lib/host/adapter.js';

import {projectScheduleStore,restoreScheduleStore} from '../lib/portable-schedules.js';
import {collectExtensionInventory,extensionInstallPlan} from '../lib/extension-inventory.js';
import {parseMcpStore,portableMcpRows,restoreMcpStore,collectMcpCredentialRows,MCP_CONFIG,MCP_KEYS,MCP_KEY_SELECTION,portableMcpOptions,portableMcpCoverage,initialMcpStore} from '../lib/portable-mcp.js';
import {collectLocalPackages} from '../lib/install-packages.js';
import {createIndexedFileReader} from '../lib/indexed-file-cache.js';
import {sameInstallation,portableInstallation,configStorePath,isPortableConfigPath,declaredConfigKeys,parseConfigStore,collectPortableConfig,restorePortableConfig} from '../lib/portable-extension-config.js';

const SEALED_PREFIX = 'HANA-SECRET-';
const SUPPORTED_CATALOG_VERSIONS = new Set([1, 2]);
const MAX_AVATAR_BYTES = 2 * 1024 * 1024;
const MAX_TEXT_BYTES = 1024 * 1024;
const MCP_REL='plugin-data/mcp/config.json';
const MAX_EXTENSION_CONFIG=1024*1024;
const EXT_REGISTRY_RELS=['extensions/installs.json','extensions/studio-installs.json','extensions/studio-local-installs.json'];
const isExtRegistry=rel=>EXT_REGISTRY_RELS.includes(rel);
const roleFileAllowed=rel=>typeof rel==='string'&&rel.split('/').length<=5&&rel.split('/').every(x=>/^[^\\/:\x00-\x1f]+$/.test(x)&&x!=='.'&&x!=='..'&&!x.startsWith('.')&&!['__proto__','constructor','prototype','node_modules'].includes(x.toLowerCase())&&!FORBIDDEN_SECRET_FILE_RE.test(x)&&!/^(?:auth|oauth|credentials?|secrets?|tokens?)\./i.test(x))&&/\.(?:json|yaml|yml|md|txt|png|jpg|jpeg|webp)$/i.test(rel);
const roleIdAllowed=id=>typeof id==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.-]{0,199}$/.test(id)&&!id.includes('..')&&!['__proto__','constructor','prototype'].includes(id.toLowerCase());
const sessionRestorePath=rel=>/^agents\/[A-Za-z0-9][A-Za-z0-9_.-]{0,199}\/sessions\/(?:archived\/)?hanakosync-[a-f0-9]{64}\.jsonl$/.test(rel)&&!rel.includes('..');
const schedulePath=rel=>{const parts=String(rel).split('/');return parts.length===4&&['studios','agents'].includes(parts[0])&&roleIdAllowed(parts[1])&&parts[2]==='desk'&&parts[3]==='cron-jobs.json';};
const rolePathParts=rel=>{
  const parts=String(rel).split('/');
  const offset=parts[0]==='studios'&&roleIdAllowed(parts[1])?2:0;
  return parts[offset]==='roles'&&roleIdAllowed(parts[offset+1])&&roleFileAllowed(parts.slice(offset+2).join('/'))?{id:parts[offset+1],file:parts.slice(offset+2).join('/')}:null;
};
const AGENT_TEXT_FILES = ['config.yaml', 'identity.md', 'AGENTS.md', 'AGENTS.public.md', 'description.md'];
const FORBIDDEN_SECRET_FILE_RE = /(^\.api_key$|^\.env(\..+)?$|\.key$|\.pem$|^credentials(\..+)?$|^auth\.json$)/i;
const FORBIDDEN_HOST_PREFIXES = ['security/', 'auth.json', 'data-epoch.json', 'node-key.json', 'server-node.json', 'server-info.json', 'extensions/installs.json','extensions/studio-installs.json','extensions/studio-local-installs.json','extensions/market-sources.json'];

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

async function hashFile(path){
  const before=await lstat(path,{bigint:true});if(!before.isFile()||before.isSymbolicLink())throw Error('源文件不是常规文件');
  const file=await open(path,'r'),buf=Buffer.alloc(256*1024),hash=createHash('sha256');
  const rev=s=>[s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs,s.mode].map(String).join(':');
  try{
    const initial=await file.stat({bigint:true});if(!initial.isFile()||rev(initial)!==rev(before))throw Error('文件已变化');
    let total=0;for(;;){const {bytesRead}=await file.read(buf,0,buf.length);if(!bytesRead)break;hash.update(buf.subarray(0,bytesRead));total+=bytesRead;}
    const after=await file.stat({bigint:true}),named=await lstat(path,{bigint:true});
    if(named.isSymbolicLink()||!named.isFile()||rev(after)!==rev(initial)||rev(named)!==rev(initial)||BigInt(total)!==initial.size)throw Error('校验期间文件已变化');
    return hash.digest('hex');
  }finally{buf.fill(0);await file.close();}
}
function textOperation(relPath,value,binary,options={}){
  return {relPath,binary,...options,get buf(){return Buffer.from(value,binary?'base64':'utf8');}};
}
function isSafeRelSegment(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= 200 && name !== '.' && name !== '..' && !name.includes('/') && !name.includes('\\');
}

function isForbiddenHostRel(rel) {
  const norm = String(rel || '').replaceAll('\\', '/').replace(/^\/+/, '');
  if (!norm || norm.includes('..')) {
    return true;
  }
  if (/(\.sqlite|\.sqlite-wal|\.sqlite-shm|\.db|\.db-wal|\.db-shm)$/i.test(norm)) {
    return true;
  }
  return FORBIDDEN_HOST_PREFIXES.some((p) => norm === p || norm.startsWith(p));
}

// 拒绝将 app-data、plugin-data 或 .runtime-tmp 误认为真实宿主目录
function isRedirectedOrPrivateDir(dirPath) {
  const norm = String(dirPath || '').replaceAll('\\', '/').toLowerCase();
  return /(^|\/)(app-data|plugin-data|\.runtime-tmp)(\/|$)/.test(norm);
}

// 校验目标路径及其父目录链不存在符号链接或 Windows Junction，且严格位于 root 内
async function assertNoSymlinkOrEscape(rootDir, relPath) {
  const cleanRel = String(relPath || '').replaceAll('\\', '/').replace(/^\/+/, '');
  if (!cleanRel || cleanRel.split('/').some((seg) => !seg || seg === '.' || seg === '..')) {
    throw new Error('非法相对路径：' + String(relPath));
  }
  const absRoot = resolve(rootDir);
  const absTarget = resolve(absRoot, cleanRel);
  const relBack = relative(absRoot, absTarget).replaceAll('\\', '/');
  if (!relBack || relBack.startsWith('..') || relBack.includes(':')) {
    throw new Error('路径越界：' + String(relPath));
  }
  const parts = cleanRel.split('/');
  let cur = absRoot;
  for (const part of parts) {
    cur = join(cur, part);
    try {
      const st = await lstat(cur);
      if (st.isSymbolicLink()) {
        throw new Error('检测到符号链接或目录联接（Junction），已拒绝访问：' + cur);
      }
    } catch (error) {
      if (error?.code === 'ENOENT') {
        break;
      }
      throw error;
    }
  }
  return absTarget;
}

// 原子写入文件：先写同目录临时文件再重命名，避免半写损坏
async function atomicWriteBuffer(filePath, buf) {
  await mkdir(dirname(filePath), {recursive: true});
  const tmpPath = filePath + '.tmp.' + process.pid + '.' + randomBytes(6).toString('hex');
  try {
    await writeFile(tmpPath, buf);
    await rename(tmpPath, filePath);
  } catch (error) {
    await rm(tmpPath, {force: true}).catch(() => {});
    throw error;
  }
}

async function pathExists(p) {
  try {
    await lstat(p);
    return true;
  } catch {
    return false;
  }
}

// 严格校验扩展传入的真实宿主目录（不再使用受管运行时重定向的 os.homedir() 猜测）
async function validateHostHomeArg(explicitHostHome) {
  if (typeof explicitHostHome !== 'string' || !explicitHostHome.trim()) {
    throw new Error('缺少显式传入的真实宿主目录 hostHome（禁止使用受管运行时临时 homedir 推断）');
  }
  const hostHome = resolve(explicitHostHome.trim());
  if (isRedirectedOrPrivateDir(hostHome)) {
    throw new Error('拒绝将 app-data / plugin-data / .runtime-tmp 识别为宿主数据目录：' + hostHome);
  }
  const st = await lstat(hostHome);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error('宿主数据目录必须是真实常规目录（不允许符号链接/Junction）：' + hostHome);
  }
  return hostHome;
}

// 仅检查 provider-catalog.json 及 agents 目录的脱敏元信息，绝不输出任何凭据正文
async function inspectHostMetadataReadonly(hostHome) {
  const meta = {
    exists: true,
    sealed: false,
    catalogVersion: null,
    configuredProviderCount: 0,
    enabledProviderCount: 0,
    modelCount: 0,
    agentCount: 0,
    error: null,
  };
  const catalogPath = join(hostHome, 'provider-catalog.json');
  try {
    const raw = await readFile(catalogPath, 'utf8');
    const trimmed = raw.trimStart();
    if (trimmed.startsWith(SEALED_PREFIX)) {
      meta.sealed = true;
    } else {
      const parsed = JSON.parse(raw);
      const providers = parsed && typeof parsed.providers === 'object' && !Array.isArray(parsed.providers) ? parsed.providers : {};
      meta.catalogVersion = typeof parsed?.catalogVersion === 'number' ? parsed.catalogVersion : null;
      const entries = Object.values(providers);
      meta.configuredProviderCount = entries.length;
      meta.enabledProviderCount = entries.filter((p) => p && p.enabled !== false).length;
      let modelTotal = 0;
      for (const p of entries) {
        if (Array.isArray(p?.models)) {
          modelTotal += p.models.length;
        }
      }
      meta.modelCount = modelTotal;
    }
  } catch (error) {
    if (error?.code === 'ENOENT') {
      meta.exists = false;
    } else {
      meta.error = error?.code || 'CATALOG_READ_FAILED';
    }
  }

  const agentsDir = join(hostHome, 'agents');
  if (await pathExists(agentsDir)) {
    try {
      const entries = await readdir(agentsDir, {withFileTypes: true});
      let count = 0;
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.isSymbolicLink() || !isSafeRelSegment(entry.name)) {
          continue;
        }
        if (await pathExists(join(agentsDir, entry.name, '.deleted-agent.json'))) {
          continue;
        }
        count++;
      }
      meta.agentCount = count;
    } catch {
      // 忽略目录枚举异常，保留 0
    }
  }
  return meta;
}

function isProtectedProvider(id, entry) {
  if (/oauth|codex/i.test(String(id)) || entry?.isOAuth === true || entry?.oauth) return true;
  if ([entry?.authType, entry?.auth_type, entry?.type].some(v => typeof v === 'string' && /oauth/i.test(v))) return true;
  if (Object.keys(entry || {}).some(k => /^(access|refresh|id)[_-]?token$|^account[_-]?id$/i.test(k))) return true;
  const key = entry?.api_key ?? entry?.apiKey;
  return typeof key === 'string' && key.trimStart().startsWith(SEALED_PREFIX);
}

// Hanako 1.6.60 stores local provider definitions separately from credential overlays.
// Only read the documented manifest + definition pair, never executable plugins.
function localProviderStorageId(id) {
  if (typeof id !== 'string' || !id.trim() || id !== id.trim() || id === '.' || id === '..' || /[\\/\0]/.test(id) || ['__proto__','constructor','prototype'].includes(id)) throw new Error('非法本地供应商 ID');
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id) && !id.includes('..') ? id : 'provider-' + sha256(Buffer.from(id)).slice(0,16);
}
async function readProviderPlugins(hostHome, fileHashes = {}, absentPaths = [],reader=null) {
  const result = new Map();
  const root = await assertNoSymlinkOrEscape(hostHome, 'provider-plugins');
  if (!(await pathExists(root))) return result;
  for (const dir of await readdir(root, {withFileTypes:true})) {
    if (!dir.isDirectory() || dir.isSymbolicLink() || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(dir.name) || dir.name.includes('..')) continue;
    const manifestRel = 'provider-plugins/' + dir.name + '/manifest.json';
    const definitionRel = 'provider-plugins/' + dir.name + '/providers/' + dir.name + '.json';
    const mp = await assertNoSymlinkOrEscape(hostHome, manifestRel);
    const dp = await assertNoSymlinkOrEscape(hostHome, definitionRel);
    const hasManifest = await pathExists(mp), hasDefinition = await pathExists(dp);
    if (!hasManifest && !hasDefinition) continue; // empty directory after rollback
    if (!hasManifest || !hasDefinition) throw new Error('本地供应商定义不完整：' + dir.name);
    const safe=b=>!hasAgentLocalCredential(b.toString('utf8'));
    const mb=reader?await reader.read(mp,MAX_TEXT_BYTES,{portable:safe}):await readFile(mp),db=reader?await reader.read(dp,MAX_TEXT_BYTES,{portable:safe}):await readFile(dp);
    if (mb.length > MAX_TEXT_BYTES || db.length > MAX_TEXT_BYTES) throw new Error('本地供应商定义过大');
    const manifest = JSON.parse(mb.toString('utf8')), definition = JSON.parse(db.toString('utf8'));
    const id = manifest.provider;
    if (manifest.type !== 'provider-plugin' || manifest.schemaVersion !== 1 || manifest.id !== dir.name ||
        localProviderStorageId(id) !== dir.name || definition.id !== id || result.has(id)) throw new Error('本地供应商定义格式不兼容：' + dir.name);
    if (definition.models !== undefined && !Array.isArray(definition.models)) throw new Error('本地供应商模型列表格式不兼容：' + dir.name);
    const manifestHash=reader?reader.hash(mb):sha256(mb),definitionHash=reader?reader.hash(db):sha256(db);
    fileHashes[manifestRel]=manifestHash;fileHashes[definitionRel]=definitionHash;
    result.set(id,{manifest,definition,manifestRel,definitionRel,manifestHash,definitionHash});
  }
  return result;
}
function mergeNativeModels(base, overlay) {
  const out = new Map();
  for (const m of [...(Array.isArray(base) ? base : []), ...(Array.isArray(overlay) ? overlay : [])]) {
    const id = typeof m === 'string' ? m : m?.id;
    if (typeof id !== 'string' || !id.trim()) continue;
    const prev = out.get(id);
    out.set(id, typeof m === 'object' ? {...(typeof prev === 'object' ? prev : {}), ...m, id} : (prev || m));
  }
  return [...out.values()];
}
function combinedProvider(overlay, plugin) {
  if (!plugin) return overlay || {};
  const d = plugin.definition;
  return {displayName:d.displayName, authType:d.authType, base_url:d.defaultBaseUrl, api:d.defaultApi,
    ...(overlay || {}), models:mergeNativeModels(d.models, overlay?.models)};
}

function normalizeCatalogProvider(id, rawEntry, includeKeySet) {
  const entry = rawEntry && typeof rawEntry === 'object' && !Array.isArray(rawEntry) ? rawEntry : {};
  const isOAuth = isProtectedProvider(id, entry);
  const baseUrl = typeof entry.base_url === 'string' ? entry.base_url : (typeof entry.baseUrl === 'string' ? entry.baseUrl : '');
  const api = typeof entry.api === 'string' ? entry.api : '';
  const rawKey = typeof entry.api_key === 'string' ? entry.api_key : (typeof entry.apiKey === 'string' ? entry.apiKey : '');
  const hasApiKey = !isOAuth && rawKey.length > 0 && !rawKey.startsWith(SEALED_PREFIX);
  const models = [];
  const modelSpecs = {};
  if (Array.isArray(entry.models)) {
    for (const m of entry.models) {
      if (typeof m === 'string' && m.trim()) {
        models.push(m.trim());
      } else if (m && typeof m === 'object' && typeof m.id === 'string' && m.id.trim()) {
        const mid = m.id.trim();
        models.push(mid);
        const spec = sanitizeModelSpec({...m, id: mid});
        if (spec) {
          delete spec.id;
          if (Object.keys(spec).length > 0) modelSpecs[mid] = spec;
        }
      }
    }
  }
  // User-configured headers belong to the encrypted portable snapshot.
  // Protected OAuth and sealed authentication never leave this device.
  const extra = sanitizeProviderExtra(entry, {includeHeaders: !isOAuth});
  if (!isOAuth && !Object.hasOwn(entry, 'headers')) extra.headers = {};
  extra.enabled = entry.enabled !== false;
  if (isOAuth) extra.authType = 'oauth';
  const provider = {
    id,
    baseUrl,
    api,
    models: [...new Set(models)].sort(),
    configured: true,
    enabled: entry.enabled !== false,
    hasApiKey,
    isOAuth,
  };
  if (Object.keys(modelSpecs).length > 0) {
    provider.modelSpecs = modelSpecs;
  }
  if (Object.keys(extra).length > 0) {
    provider.extra = extra;
  }
  if (hasApiKey && includeKeySet.has(id)) {
    provider.apiKey = rawKey;
  }
  return provider;
}

async function collectSkillFiles(dir, relPrefix = '', depth = 0, out = {}, observation = null, reader = null, hostHome = null) {
  if (depth > 4) {
    if(observation)observation.complete=false;
    return out;
  }
  const entries = await readdir(dir, {withFileTypes: true});
  for (const entry of entries) {
    if (entry.isSymbolicLink() || entry.name === '.git' || entry.name === 'node_modules' || entry.name === '.DS_Store') {
      continue;
    }
    if (FORBIDDEN_SECRET_FILE_RE.test(entry.name) || /^(?:auth|oauth|credentials?|secrets?|tokens?)\.(?:json|yaml|yml)$/i.test(entry.name) || ['__proto__','constructor','prototype'].includes(entry.name)) {
      continue;
    }
    const full = join(dir, entry.name);
    const rel = relPrefix ? relPrefix + '/' + entry.name : entry.name;
    if (entry.isDirectory()) {
      await collectSkillFiles(full, rel, depth + 1, out, observation,reader,hostHome);
    } else if (entry.isFile()) {
      const st = await stat(full);
      if (st.size <= MAX_TEXT_BYTES) {
        if(hostHome)await assertNoSymlinkOrEscape(hostHome,observation.prefix+rel);
        const buf = reader?await reader.read(full,MAX_TEXT_BYTES,{portable:b=>!b.includes(0)&&!hasAgentLocalCredential(b.toString('utf8'))}):await readFile(full);
        if (!buf.includes(0) && Buffer.from(buf.toString('utf8'),'utf8').equals(buf)) {
          out[rel] = buf.toString('utf8');
          if(observation)observation.hashes[observation.prefix+rel]=(reader?reader.hash(buf):sha256(buf));
        } else if(observation)observation.complete=false;
      } else if(observation)observation.complete=false;
    }
  }
  return out;
}

async function appConfigManifest(hostHome,record){
  if(record.kind!=='app'||record.installScope!=='device'||!roleIdAllowed(record.id)||record.id==='hanako-sync'||record.id==='mcp')return null;
  const path=await assertNoSymlinkOrEscape(hostHome,'apps/'+record.id+'/manifest.json');
  if(!await pathExists(path))return null;
  const st=await lstat(path);if(!st.isFile()||st.size>MAX_TEXT_BYTES)return null;
  const manifest=JSON.parse(await readFile(path,'utf8'));
  if(manifest.manifestVersion!==2||manifest.id!==record.id||manifest.version!==record.version)return null;
  return declaredConfigKeys(manifest);
}
async function isPortableAgentScope(hostHome,id){
  if(!roleIdAllowed(id))return false;
  const rel='agents/'+id,dir=await assertNoSymlinkOrEscape(hostHome,rel);
  if(!await pathExists(dir)||!(await lstat(dir)).isDirectory())return false;
  const retired=await assertNoSymlinkOrEscape(hostHome,rel+'/.deleted-agent.json');
  if(await pathExists(retired))return false;
  const path=await assertNoSymlinkOrEscape(hostHome,rel+'/config.yaml');
  if(!await pathExists(path)||!(await lstat(path)).isFile()||(await lstat(path)).size>MAX_TEXT_BYTES)return false;
  const text=await readFile(path,'utf8');
  return !/visibility:\s*["']?plugin_private|ownerPluginId|owner_plugin_id/i.test(text);
}
async function collectAppConfig(hostHome,record,fileHashes,absentPaths,reader=null){
  const stores=[];let partial=false;
  try{
    const allowed=await appConfigManifest(hostHome,record);
    if(!allowed)return {version:1,status:'unsupported',stores};
    const root=await assertNoSymlinkOrEscape(hostHome,'app-data/'+record.id+'/storage');
    const global=configStorePath(record.id,'global');
    if(!await pathExists(root)){absentPaths.push(global);return {version:1,status:'none',stores};}
    if(!(await lstat(root)).isDirectory())throw Error('扩展 KV 目录无效');
    const entries=await readdir(root,{withFileTypes:true});
    if(!entries.some(x=>x.name==='global.json'))absentPaths.push(global);
    for(const x of entries){
      if(x.name!=='global.json'&&!/^agent-.+\.json$/.test(x.name))continue;
      const agentId=x.name==='global.json'?undefined:x.name.slice(6,-5);
      if(!x.isFile()||x.isSymbolicLink()||agentId&&!await isPortableAgentScope(hostHome,agentId)){partial=true;continue;}
      const scope=agentId?'agent':'global',rel=configStorePath(record.id,scope,agentId);
      try{
        const full=await assertNoSymlinkOrEscape(hostHome,rel),st=await lstat(full);
        if(st.size>MAX_EXTENSION_CONFIG)throw Error('扩展配置过大');
        const transform=raw=>collectPortableConfig(parseConfigStore(raw.toString('utf8')),allowed);
        const policy='extension-config-v1:'+JSON.stringify([...allowed].sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b))));
        const {hash,value:projection}=await readProjected(full,MAX_EXTENSION_CONFIG,reader,{policy,transform,portable:safeProjection});
        if(projection.partial)partial=true;
        fileHashes[rel]=hash;
        if(Object.keys(projection.values).length)stores.push({scope,...(agentId?{agentId}:{}),values:projection.values});
      }catch{partial=true;}
    }
    stores.sort((a,b)=>(a.scope+':'+(a.agentId||'')).localeCompare(b.scope+':'+(b.agentId||'')));
    return {version:1,status:partial?'partial':stores.length?'complete':'none',stores};
  }catch{return {version:1,status:'unsupported',stores};}
}

const safeProjection=value=>!hasAgentLocalCredential(JSON.stringify(value));
async function readProjected(path,max,reader,options){
  if(reader)return reader.project(path,max,options);
  const raw=await readFile(path);try{if(raw.length>max)throw Error('源文件过大');return {hash:sha256(raw),value:await options.transform(raw)};}finally{raw.fill(0);}
}
async function handleCollect(req,reader=null) {
  const hostHome = await validateHostHomeArg(req.hostHome);
  const domainSet = new Set(Array.isArray(req.domains) ? req.domains : ['providers', 'agents', 'settings', 'extensions']);
  const includeKeySet = new Set(Array.isArray(req.includeKeys) ? req.includeKeys : []);
  const fileHashes = {};
  const absentPaths = [];
  const warnings = [];
  const domainStatus = {};
  const domainMeta = {};
  const result = {
    dataHome: {path: hostHome, source: req.hostHomeSource || 'explicit'},
    providers: [],
    agents: [],
    roles: [],
    settings: {},
    extensions: [],
    skills: [],
    schedules: [],
    fileHashes,
    absentPaths,
    warnings,
    domainStatus,
    domainMeta,
  };

  if (domainSet.has('providers')) {
    const catalogPath = await assertNoSymlinkOrEscape(hostHome, 'provider-catalog.json');
    if (!(await pathExists(catalogPath))) {
      absentPaths.push('provider-catalog.json');
      domainStatus.providers = 'complete';
      domainMeta.providers = {sourceMode: 'runtime-complete', effectMode: 'RESTART_REQUIRED', sealed: false, catalogVersion: null, configuredCount: 0, enabledCount: 0, modelCount: 0};
    } else {
      let localPlugins=new Map(),pluginError=null;
      try{localPlugins=await readProviderPlugins(hostHome,fileHashes,absentPaths,reader);}catch(e){pluginError=e;}
      const policy='provider-catalog-v1:'+JSON.stringify([...localPlugins].map(([id,x])=>[id,x.manifestHash,x.definitionHash]).sort());
      const transform=rawBuf=>{
        const rawText=rawBuf.toString('utf8');
        if(rawText.trimStart().startsWith(SEALED_PREFIX))return {sealed:true};
        if(pluginError)throw pluginError;
        const parsed=JSON.parse(rawText),cv=parsed?.catalogVersion;
        if(!SUPPORTED_CATALOG_VERSIONS.has(cv))throw Error('不支持的 provider-catalog.json catalogVersion：'+String(cv));
        const rawProviders=parsed.providers&&typeof parsed.providers==='object'&&!Array.isArray(parsed.providers)?parsed.providers:{};
        const deleted=new Set(Array.isArray(parsed.meta?.deletedProviders)?parsed.meta.deletedProviders:[]),list=[];
        for(const id of new Set([...Object.keys(rawProviders),...localPlugins.keys()])){
          if(deleted.has(id))continue;const plugin=localPlugins.get(id),p=normalizeCatalogProvider(id,combinedProvider(rawProviders[id],plugin),includeKeySet);
          if(plugin&&!p.isOAuth)p.extra.localProviderPlugin=true;list.push(p);
        }
        return {sealed:false,cv,list};
      };
      const {hash,value}=await readProjected(catalogPath,Number.MAX_SAFE_INTEGER,reader,{policy,transform,cache:includeKeySet.size===0&&!pluginError,portable:v=>!v.sealed&&safeProjection(v)&&v.list.every(p=>!Object.hasOwn(p,'apiKey')&&!Object.keys(p.extra?.headers||{}).length&&!p.extra?.media)});
      fileHashes['provider-catalog.json']=hash;
      if(value.sealed){
        domainStatus.providers='sealed';
        domainMeta.providers={sourceMode:'sealed-blocked',effectMode:'RESTART_REQUIRED',sealed:true,catalogVersion:null,configuredCount:0,enabledCount:0,modelCount:0};
        warnings.push('provider-catalog.json 已启用 HANA-SECRET 封存，已拒绝离线解码，将回退使用官方 SDK 只读投影');
      }else{
        const {cv,list}=value;
        list.sort((a, b) => a.id.localeCompare(b.id));
        result.providers = list;
        domainStatus.providers = 'complete';
        domainMeta.providers = {
          sourceMode: 'runtime-complete',
          effectMode: 'RESTART_REQUIRED',
          sealed: false,
          catalogVersion: cv,
          configuredCount: list.length,
          enabledCount: list.filter((p) => p.enabled).length,
          modelCount: list.reduce((sum, p) => sum + p.models.length, 0),
          withKeyCount: list.filter((p) => p.hasApiKey).length,
        };
      }
    }
  }

  if (domainSet.has('agents')) {
    const agentsDir = join(hostHome, 'agents');
    let protectedConfigFound = false;
    if (await pathExists(agentsDir)) {
      const entries = await readdir(agentsDir, {withFileTypes: true});
      const agents = [];
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.isSymbolicLink() || !isSafeRelSegment(entry.name)) {
          continue;
        }
        const aDir = join(agentsDir, entry.name);
        if (await pathExists(join(aDir, '.deleted-agent.json'))) {
          continue;
        }
        const files = {};
        let isPrivate = false;
        let complete = true;
        for (const fileName of AGENT_TEXT_FILES) {
          const full = join(aDir, fileName);
          if (!(await pathExists(full))) {
            continue;
          }
          const st = await lstat(full);
          if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_TEXT_BYTES) {
            complete=false;
            continue;
          }
          await assertNoSymlinkOrEscape(hostHome,'agents/'+entry.name+'/'+fileName);
          const buf = reader?await reader.read(full,MAX_TEXT_BYTES,{portable:b=>{const text=b.toString('utf8');return !b.includes(0)&&!hasAgentLocalCredential(text)&&!(fileName==='config.yaml'&&/visibility:\s*["']?plugin_private["']?/i.test(text));}}):await readFile(full);
          const text = buf.toString('utf8');
          if(!Buffer.from(text,'utf8').equals(buf)||buf.includes(0)){complete=false;continue;}
          if (fileName === 'config.yaml' && /visibility:\s*["']?plugin_private["']?/i.test(text)) {
            isPrivate = true;
            break;
          }
          if (fileName === 'config.yaml' && hasAgentLocalCredential(text)) {
            complete = false;
            protectedConfigFound = true;
            warnings.push('助手 ' + entry.name + ' 的 config.yaml 包含本机凭据，已排除整文件');
            continue;
          }
          files[fileName] = text;
          fileHashes['agents/' + entry.name + '/' + fileName] = (reader?reader.hash(buf):sha256(buf));
        }
        if (isPrivate) {
          continue;
        }
        const avatars = {};
        const avatarsDir = join(aDir, 'avatars');
        if (await pathExists(avatarsDir)) {
          await assertNoSymlinkOrEscape(hostHome,'agents/'+entry.name+'/avatars');
          const avEntries = await readdir(avatarsDir, {withFileTypes: true});
          for (const av of avEntries) {
            if (!av.isFile() || av.isSymbolicLink() || !/\.(png|jpg|jpeg|webp|svg)$/i.test(av.name)) {
              continue;
            }
            const avPath = join(avatarsDir, av.name);
            const avStat=await lstat(avPath);
            if(avStat.isSymbolicLink()||avStat.size>MAX_AVATAR_BYTES){complete=false;continue;}
            await assertNoSymlinkOrEscape(hostHome,'agents/'+entry.name+'/avatars/'+av.name);
            const buf = reader?await reader.read(avPath,MAX_AVATAR_BYTES):await readFile(avPath);
            if (buf.length <= MAX_AVATAR_BYTES) {
              avatars[av.name] = buf.toString('base64');
              fileHashes['agents/' + entry.name + '/avatars/' + av.name] = (reader?reader.hash(buf):sha256(buf));
            }
          }
        }
        if (Object.keys(files).length > 0 || Object.keys(avatars).length > 0) {
          agents.push({id: entry.name, visibility: 'user', files, avatars, ...(complete?{portableFileScope:'runtime-v1'}:{})});
        }
      }
      agents.sort((a, b) => a.id.localeCompare(b.id));
      result.agents = agents;
    }
    domainStatus.agents = protectedConfigFound ? 'partial' : 'complete';
    domainMeta.agents = {sourceMode: protectedConfigFound ? 'runtime-partial' : 'runtime-complete', effectMode: 'RESTART_REQUIRED', count: result.agents.length};
  }

  if(domainSet.has('schedules')){
    const approved=Array.isArray(req.scheduleAgents)?new Set(req.scheduleAgents.filter(roleIdAllowed)):null;
    const issues=[],rows=[],studioRefs=new Set(),studioStores=new Set();
    if(!approved)issues.push('未确认普通助手清单');
    else if(approved.size!==new Set(req.scheduleAgents).size)issues.push('部分助手标识不可安全读取');
    async function load(scope){
      const base=(scope.kind==='studio'?'studios/':'agents/')+scope.id+'/desk/cron-jobs.json';
      try{
        const full=await assertNoSymlinkOrEscape(hostHome,base);
        // The host may recover .tmp on next startup; an in-flight store is not authoritative.
        const tmp=await assertNoSymlinkOrEscape(hostHome,base+'.tmp');
        try{await lstat(tmp);issues.push('任务存储正在更新');return;}catch(e){if(e.code!=='ENOENT')throw e;}
        let st;try{st=await lstat(full);}catch(e){if(e.code==='ENOENT')return;throw e;}
        if(!st.isFile()||st.isSymbolicLink()||st.size>4*1024*1024)throw Error('invalid-store');
        // Do not cache the raw cron store (contains authorization and runtime history).
        // The reader verifies the file revision before and after collection.
        const {value:doc}=await readProjected(full,4*1024*1024,reader,{policy:'schedule-store-v1',cache:false,transform:buf=>JSON.parse(buf.toString('utf8'))});
        const projected=projectScheduleStore(doc,scope);
        if(projected.issues.some(x=>!['context-mapping-required','trigger-review-required'].includes(x.reason)))issues.push('部分任务定义不可移植');
        if(scope.kind==='studio'&&Array.isArray(doc?.jobs))studioStores.add(scope.id);
        const legacyRefs=new Map((Array.isArray(doc?.jobs)?doc.jobs:[]).filter(j=>typeof j?.legacyRef?.agentId==='string'&&typeof j?.legacyRef?.jobId==='string').map(j=>[j.id,j.legacyRef]));

        if(scope.kind==='agent'&&doc?.studioCronMigration?.version===1&&doc.studioCronMigration.status==='imported'){
          if(!studioStores.has(doc.studioCronMigration.studioId))issues.push('迁移目标 Studio 未确认');
          return;
        }
        for(const row of projected.rows){
          if(scope.kind==='agent'&&studioRefs.has(JSON.stringify([scope.id,row.jobId])))continue;
          if(!approved?.has(row.actorAgentId)||row.id.length>256||hasAgentLocalCredential(JSON.stringify(row))){issues.push('部分任务身份或内容未通过安全检查');continue;}
          rows.push(row);
          const ref=legacyRefs.get(row.jobId);if(scope.kind==='studio'&&ref)studioRefs.add(JSON.stringify([ref.agentId,ref.jobId]));
        }
      }catch{issues.push('任务存储不可读取或格式未知');}
    }
    if(approved){
      try{
        const dir=await assertNoSymlinkOrEscape(hostHome,'studios');
        for(const entry of await readdir(dir,{withFileTypes:true})){
          if(entry.isSymbolicLink()){issues.push('Studio 路径不安全');continue;}
          if(entry.isDirectory()){if(roleIdAllowed(entry.name))await load({kind:'studio',id:entry.name});else issues.push('Studio 标识不可安全读取');}
        }
      }catch(e){if(e.code!=='ENOENT')issues.push('Studio 清单不可读取');}
      for(const id of approved)await load({kind:'agent',id});
    }
    result.schedules=rows.sort((a,b)=>a.id.localeCompare(b.id));
    domainStatus.schedules=issues.length?'partial':'complete';
    domainMeta.schedules={sourceMode:'runtime-schedule-definitions',effectMode:'RESTART_REQUIRED',count:rows.length,warnings:[...new Set(issues)]};
  }

  if(domainSet.has('workspaces')){
    result.workspaceMounts=[];
    const registry=await assertNoSymlinkOrEscape(hostHome,'studio-mounts.json');
    if(await pathExists(registry))try{
      const raw=JSON.parse(await readFile(registry,'utf8'));
      if(raw.schemaVersion!==1||!Array.isArray(raw.mounts))throw Error('invalid-mount-registry');
      for(const mount of raw.mounts){
        if(mount?.status!=='active'||mount.sourceKind!=='storage'||mount.provider!=='local_fs'||!mount.capabilities?.includes('read'))continue;
        if(!roleIdAllowed(mount.mountId)||!isAbsolute(mount.rootLocator?.path||'')||typeof mount.label!=='string')throw Error('invalid-local-mount');
        result.workspaceMounts.push({id:'mount-'+mount.mountId,name:mount.label,path:mount.rootLocator.path,files:['AGENTS.md','CLAUDE.md']});
      }
    }catch{result.workspaceMounts=[];result.workspaceMountsIncomplete=true;}
  }

  if(domainSet.has('roles')){
    const inventory=await collectExtensionInventory(hostHome,{reader});
    let partial=inventory.roleStatus==='partial';
    async function walk(dir,prefix,role,base,depth=0){
      if(depth>4){role.resourceStatus='partial';return;}
      for(const item of await readdir(dir,{withFileTypes:true})){
        const rel=prefix?prefix+'/'+item.name:item.name;
        if(['.entry.json','.DS_Store','Thumbs.db'].includes(item.name))continue;
        if(item.isSymbolicLink()){role.resourceStatus='partial';continue;}
        const path=join(dir,item.name);
        if(item.isDirectory()){
          if(item.name.startsWith('.')||item.name==='node_modules'){role.resourceStatus='partial';continue;}
          await walk(path,rel,role,base,depth+1);continue;
        }
        if(!item.isFile()||!roleFileAllowed(rel)){role.resourceStatus='partial';continue;}
        const st=await lstat(path),binary=/\.(png|jpg|jpeg|webp)$/i.test(rel);
        if(!st.isFile()||st.isSymbolicLink()||st.size>(binary?MAX_AVATAR_BYTES:MAX_TEXT_BYTES)){role.resourceStatus='partial';continue;}
        await assertNoSymlinkOrEscape(hostHome,base+'/'+rel);
        const buf=reader?await reader.read(path,binary?MAX_AVATAR_BYTES:MAX_TEXT_BYTES,{portable:b=>binary||(!b.includes(0)&&!hasAgentLocalCredential(b.toString('utf8')))}):await readFile(path);
        if(binary){
          if(buf.length>MAX_AVATAR_BYTES){role.resourceStatus='partial';continue;}
          role.images[rel]=buf.toString('base64');
        }else{
          const text=buf.toString('utf8');
          if(buf.length>MAX_TEXT_BYTES||buf.includes(0)||!Buffer.from(text).equals(buf)||hasAgentLocalCredential(text)){role.resourceStatus='partial';continue;}
          role.files[rel]=text;
        }
        fileHashes[base+'/'+rel]=(reader?reader.hash(buf):sha256(buf));
      }
    }
    for(const item of inventory.items.filter(x=>x.kind==='role'&&x.installScope==='studio-local')){
      const base=inventory.placements[item.id];
      if(!base||!roleIdAllowed(item.id)){partial=true;continue;}
      const role={id:item.id,definition:null,installation:portableInstallation(item),files:{},images:{},resourceStatus:'complete'};
      try{await walk(await assertNoSymlinkOrEscape(hostHome,base),'',role,base);}
      catch{role.resourceStatus='partial';}
      if(!role.installation){partial=true;continue;}
      if(item.packageHint)role.installation.packageHint=item.packageHint;
      if(!Object.keys(role.files).length&&!Object.keys(role.images).length)role.resourceStatus='partial';
      result.roles.push(role);
    }
    domainStatus.roles=partial?'partial':inventory.roleStatus;
    const incomplete=result.roles.filter(x=>x.resourceStatus==='partial').length;
    if(incomplete)warnings.push('部分角色资源不可移植，保留以前已备份的资源');
    domainMeta.roles={sourceMode:'runtime-role-files',effectMode:'RESTART_REQUIRED',count:result.roles.length,resourcePartial:incomplete,warnings:inventory.warnings};
  }

  if (domainSet.has('settings')) {
    const prefPath = await assertNoSymlinkOrEscape(hostHome, 'user/preferences.json');
    if (await pathExists(prefPath)) {
      const {hash,value}=await readProjected(prefPath,Number.MAX_SAFE_INTEGER,reader,{policy:'portable-preferences-v1',transform:buf=>sanitizePortablePreferences(JSON.parse(buf.toString('utf8'))),portable:safeProjection});
      fileHashes['user/preferences.json']=hash;
      result.settings['preferences.json']={format:'json',data:value};
    }
    else absentPaths.push('user/preferences.json');
    const userMdPath = await assertNoSymlinkOrEscape(hostHome, 'user/user.md');
    if (await pathExists(userMdPath)) {
      const st=await lstat(userMdPath);
      if(st.size<=MAX_TEXT_BYTES){
        const buf=reader?await reader.read(userMdPath,MAX_TEXT_BYTES,{portable:b=>!hasAgentLocalCredential(b.toString('utf8'))}):await readFile(userMdPath);
        fileHashes['user/user.md']=reader?reader.hash(buf):sha256(buf);
        result.settings['user.md'] = {format: 'text', content: buf.toString('utf8')};
      }else{domainStatus.settings='partial';warnings.push('user.md 超过安全读取边界，未采集');}
    }
    else absentPaths.push('user/user.md');
    // MCP ordinary API keys are separately selected, and never included in list/diagnostics.
    let mcpKeyCount=0,mcpStatus='absent';
    try{
      const mcpPath=await assertNoSymlinkOrEscape(hostHome,MCP_REL);
      if(await pathExists(mcpPath)){
        const withKeys=includeKeySet.has(MCP_KEY_SELECTION);
        const {hash,value}=await readProjected(mcpPath,MAX_TEXT_BYTES,reader,{policy:'mcp-projection-v2',cache:!withKeys,portable:safeProjection,transform:buf=>{
          const parsed=parseMcpStore(buf.toString('utf8')),rows=portableMcpRows(parsed.rows),keys=collectMcpCredentialRows(parsed.rows);
          return {rows,keyCount:keys.length,coverage:portableMcpCoverage(parsed.rows,rows),options:portableMcpOptions(parsed.conf),...(withKeys?{keys}:{})};
        }});
        mcpKeyCount=value.keyCount;mcpStatus=value.coverage.status;
        result.settings[MCP_CONFIG]={format:'json',coverage:mcpStatus,data:{connectors:value.rows,options:value.options}};
        if(withKeys&&value.keys?.length)result.settings[MCP_KEYS]={format:'json',coverage:'partial',data:{connectors:value.keys}};
        fileHashes[MCP_REL]=hash;
        if(value.coverage.reasons.length)warnings.push(...value.coverage.reasons.map(x=>'MCP '+x.id+'：'+x.reason));
      }else absentPaths.push(MCP_REL);
    }catch{mcpStatus='unsupported';warnings.push('MCP 配置封存、不可读或结构未验证，未采集');}
    domainStatus.settings ||= 'complete';
    domainMeta.settings = {sourceMode: 'runtime-complete', effectMode: 'RESTART_REQUIRED', count: Object.keys(result.settings).length,mcpStatus,mcpKeyCount};
  }

  if (domainSet.has('extensions')) {
    const inventory=await collectExtensionInventory(hostHome,{reader});
    result.extensions=inventory.items;
    for(const item of result.extensions)if(item.kind==='app')item.userConfig=await collectAppConfig(hostHome,item,fileHashes,absentPaths,reader);
    domainStatus.extensions=inventory.status;
    domainMeta.extensions={sourceMode:'runtime-inventory',effectMode:'RESTART_REQUIRED',count:inventory.items.length,sources:inventory.sources,warnings:inventory.warnings,configComplete:result.extensions.filter(x=>x.userConfig?.status==='complete').length,configPartial:result.extensions.filter(x=>['partial','unsupported'].includes(x.userConfig?.status)).length};
  }

  if (domainSet.has('skills')) {
    const skillsDir = join(hostHome, 'skills');
    if (await pathExists(skillsDir)) {
      const entries = await readdir(skillsDir, {withFileTypes: true});
      const items = [];
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.isSymbolicLink() || !isSafeRelSegment(entry.name)) {
          continue;
        }
        const observation={complete:true,hashes:fileHashes,prefix:'skills/'+entry.name+'/'};
        const files = await collectSkillFiles(join(skillsDir, entry.name),'',0,{},observation,reader,hostHome);
        if (Object.keys(files).length > 0) {
          items.push({id: entry.name, files, ...(observation.complete?{portableFileScope:'runtime-v1'}:{})});
        }
      }
      items.sort((a, b) => a.id.localeCompare(b.id));
      result.skills = items;
    }
    domainStatus.skills = 'complete';
    domainMeta.skills = {sourceMode: 'runtime-complete', effectMode: 'LIVE', count: result.skills.length};
  }

  return result;
}

function mergeProviderCatalogPayload(existingObj, snapshotProviders, {includeKeys = true, replace = false, preserveLocalModels = false, restoreFields = false} = {}) {
  const existingCatalogVersion = existingObj && typeof existingObj.catalogVersion === 'number' ? existingObj.catalogVersion : 2;
  if (!SUPPORTED_CATALOG_VERSIONS.has(existingCatalogVersion)) {
    throw new Error('目标 provider-catalog.json catalogVersion 不受支持：' + String(existingCatalogVersion));
  }
  const origProviders = existingObj?.providers && typeof existingObj.providers === 'object' && !Array.isArray(existingObj.providers) ? existingObj.providers : {};
  // No implicit provider deletion, even in overwrite mode. Local-only and protected accounts survive.
  const nextProviders = {...origProviders};

  for (const p of snapshotProviders || []) {
    if (!p?.id || typeof p.id !== 'string' || ['__proto__', 'constructor', 'prototype'].includes(p.id)) continue;
    const prev = Object.hasOwn(origProviders, p.id) && origProviders[p.id] && typeof origProviders[p.id] === 'object' ? origProviders[p.id] : {};
    if (isProtectedProvider(p.id, p) || isProtectedProvider(p.id, p.extra) || isProtectedProvider(p.id, prev)) continue;
    // A legacy SDK-only projection has no reliable catalog configuration.
    if (!Object.hasOwn(origProviders, p.id) && !p.baseUrl && !p.api) continue;
    const merged = {...prev};
    if (restoreFields) for(const key of Object.keys(sanitizeProviderExtra(prev))) if(key!=='media')delete merged[key];
    const extra=sanitizeProviderExtra(p.extra);
    const media=extra.media;
    delete extra.media;
    Object.assign(merged,extra);
    if(media)merged.media=mergePortableMedia(prev.media,media);
    if (p.baseUrl || restoreFields) {
      delete merged.baseUrl;
      if(p.baseUrl)merged.base_url = p.baseUrl;else delete merged.base_url;
    }
    if (p.api || restoreFields) {
      if(p.api)merged.api = p.api;else delete merged.api;
    }
    if (typeof p.enabled === 'boolean') {
      merged.enabled = p.enabled;
    }
    if (includeKeys && typeof p.apiKey === 'string' && p.apiKey && !p.apiKey.trimStart().startsWith(SEALED_PREFIX)) {
      merged.api_key = p.apiKey;
      delete merged.apiKey;
    }
    // Otherwise the original key and its field spelling remain untouched.
    const specs = p.modelSpecs && typeof p.modelSpecs === 'object' ? p.modelSpecs : {};
    const ids = [...new Set([...(Array.isArray(p.models) ? p.models : []), ...Object.keys(specs)])].sort();
    if (ids.length > 0) {
      const priorModels = new Map((Array.isArray(prev.models) ? prev.models : []).map(m => [typeof m === 'string' ? m : m?.id, m]));
      const targetIds = preserveLocalModels ? [...new Set([...priorModels.keys(), ...ids])].filter(id=>typeof id==='string'&&id) : ids;
      merged.models = targetIds.map((mid) => {
        const prior = priorModels.get(mid);
        const spec = sanitizeModelSpec({...specs[mid], id: mid});
        if (spec) delete spec.id;
        if(!ids.includes(mid))return prior;
        const next=restoreNativeModelFields(prior,spec||{},restoreFields);
        return Object.keys(next).length ? {...next,id:mid} : mid;
      });
    }
    nextProviders[p.id] = merged;
  }

  return {
    ...(existingObj && typeof existingObj === 'object' ? existingObj : {}),
    catalogVersion: existingCatalogVersion,
    providers: nextProviders,
  };
}

// 统一使用现有 createEncryptedBackupStore（加密落盘，绝不留明文备份）与 createSyncJournal（统一 sync-journal.json）
// Permit a narrow extension disable transaction only. Never construct a
// registration, copy another device's approval, location or integrity, or
// activate a restored executable. Rollback may restore the original local flag.
function assertExtensionFlagOnly(before,after,{rollback=false}={}){
  const old=JSON.parse(before),next=JSON.parse(after);
  const a=old.records,b=next.records;
  if(!a||!b||Array.isArray(a)!==Array.isArray(b)||typeof a!=='object'||typeof b!=='object')throw Error('扩展登记结构不合法');
  const copy=structuredClone(old);
  const keys=Object.keys(a);
  if(keys.length!==Object.keys(b).length)throw Error('禁止新增或删除扩展安装登记');
  for(const key of keys){
    if(!Object.hasOwn(b,key)||!a[key]||!b[key]||typeof a[key]!=='object'||typeof b[key]!=='object')throw Error('扩展登记记录不合法');
    for(const flag of ['hostEnabled','enabled']){
      if(a[key][flag]===b[key][flag])continue;
      if(typeof a[key][flag]!=='boolean'||typeof b[key][flag]!=='boolean'||(!rollback&&b[key][flag]!==false))throw Error('禁止修改扩展授权或自动启用');
      copy.records[key][flag]=b[key][flag];
    }
  }
  if(JSON.stringify(copy)!==JSON.stringify(next))throw Error('扩展登记只允许恢复已有记录的禁用状态');
}

async function handleApply(req) {
  const hostHome = await validateHostHomeArg(req.hostHome);
  if (typeof req.dataDir !== 'string' || !req.dataDir.trim()) {
    throw new Error('缺少 App 私有数据目录 dataDir');
  }
  const dataDir = resolve(req.dataDir);
  if (!dataDir) {
    throw new Error('缺少 App 私有数据目录 dataDir');
  }
  const domains = Array.isArray(req.domains) ? req.domains : [];
  const snapshot = req.snapshot || {};
  const expectedHashes = req.expectedHashes && typeof req.expectedHashes === 'object' ? req.expectedHashes : {};
  const expectedAbsentSet = new Set(Array.isArray(req.expectedAbsent) ? req.expectedAbsent : []);
  const txId = String(req.txId || randomBytes(8).toString('hex'));

  const operations = [];
  const backupStore = createEncryptedBackupStore(dataDir);
  const journal = createSyncJournal(dataDir);
  const skipped = [];
  const appliedDomains = [];
  const restoredExtensionIds=new Set(),restoredScheduleIds=new Set(),restoredSessionIds=new Set();
  let restartRequired = false;
  let originalMixedBackup=null;
  const nativeAgents=req.action==='apply'&&Array.isArray(req.nativeAgents)&&req.nativeAgents.length?req.nativeAgents:null;

  if (req.action === 'rollback') {
    const loaded = await backupStore.load(req.backupId);
    if(req.preserveMixedBackup){
      if(!req.recovery||!loaded.meta?.runtime||!Array.isArray(loaded.nativeAgents)||!loaded.nativeAgents.length)throw Error('无效的混合事务回滚备份');
      originalMixedBackup=loaded.meta;
    }
    if (!loaded.meta?.hostHome || resolve(loaded.meta.hostHome) !== hostHome) throw new Error('历史备份不属于当前宿主目录');
    if (req.recovery && !loaded.expectedAfter) throw new Error('旧版备份缺少事务写后校验信息，不能安全自动回滚；请先检查当前文件');
    const allowed = rel => sessionRestorePath(rel) || schedulePath(rel) || isPortableConfigPath(rel) || isExtRegistry(rel) || rel === 'provider-catalog.json' || ['user/preferences.json','user/user.md',MCP_REL].includes(rel) || Boolean(rolePathParts(rel)) ||
      /^provider-plugins\/[A-Za-z0-9][A-Za-z0-9._-]*\/(?:manifest\.json|providers\/[A-Za-z0-9][A-Za-z0-9._-]*\.json)$/.test(rel) ||
      /^agents\/[^/]+\/(?:config\.yaml|identity\.md|AGENTS\.md|AGENTS\.public\.md|description\.md|avatars\/[^/]+\.(?:png|jpg|jpeg|webp|svg))$/i.test(rel) ||
      /^skills\/[^/]+\/.+/.test(rel);
    const paths = new Set([...Object.keys(loaded.files || {}), ...(loaded.absentPaths || [])]);
    for (const rel of paths) {
      if (!allowed(rel) || (isForbiddenHostRel(rel)&&!isExtRegistry(rel)) || FORBIDDEN_SECRET_FILE_RE.test(basename(rel))) throw new Error('历史备份包含不支持的路径：' + rel);
      const full = await assertNoSymlinkOrEscape(hostHome, rel);
      const exists = await pathExists(full);
      const live = exists ? await readFile(full) : null;
      if (rel === 'provider-catalog.json' && live?.toString('utf8').trimStart().startsWith(SEALED_PREFIX)) throw new Error('目标配置已封存，禁止历史回滚覆盖');
      const hasOriginal = Object.hasOwn(loaded.files || {}, rel);
      const val = loaded.files?.[rel];
      const binary = /^agents\/[^/]+\/avatars\//.test(rel)||(rolePathParts(rel)&&/\.(png|jpg|jpeg|webp)$/i.test(rel));
      if (hasOriginal && typeof val !== 'string' && !(binary && val?.encoding === 'base64' && typeof val.data === 'string')) throw new Error('历史备份文件格式不合法：' + rel);
      const buf = hasOriginal ? (typeof val === 'string' ? Buffer.from(val, 'utf8') : Buffer.from(val.data, 'base64')) : null;
      const before = buf === null ? null : sha256(buf);
      const actual = live === null ? null : sha256(live);
      if (actual === before) continue;
      if ((req.recovery || (['user/preferences.json','user/user.md',MCP_REL].includes(rel)||rolePathParts(rel)||isExtRegistry(rel)||isPortableConfigPath(rel)||schedulePath(rel)||sessionRestorePath(rel))) && (!loaded.expectedAfter || !Object.hasOwn(loaded.expectedAfter, rel) || actual !== loaded.expectedAfter[rel])) throw new Error('恢复冲突：文件在异常事务后已被修改，禁止覆盖：' + rel);
      if(isExtRegistry(rel)){if(!buf||!live)throw Error('禁止新增或删除扩展安装登记');assertExtensionFlagOnly(live.toString('utf8'),buf.toString('utf8'),{rollback:true});}
      operations.push({relPath: rel, buf, binary, remove: !hasOriginal, observedHash: actual, effectMode: 'RESTART_REQUIRED'});
    }
    restartRequired = operations.length > 0;
  } else if (domains.includes('providers') && Array.isArray(snapshot.providers)) {
    const catalogPath = await assertNoSymlinkOrEscape(hostHome, 'provider-catalog.json');
    let existingObj = null;
    let catalogObservedHash = null;
    if (await pathExists(catalogPath)) {
      if (expectedAbsentSet.has('provider-catalog.json')) {
        throw new Error('并发冲突：provider-catalog.json 在预览确认后被新建，已中止写入');
      }
      const rawBuf = await readFile(catalogPath);
      const liveHash = sha256(rawBuf);
      catalogObservedHash = liveHash;
      if (expectedHashes['provider-catalog.json'] && expectedHashes['provider-catalog.json'] !== liveHash) {
        throw new Error('provider-catalog.json 在确认期间已被修改（哈希不一致），已中止写入');
      }
      const rawText = rawBuf.toString('utf8');
      if (rawText.trimStart().startsWith(SEALED_PREFIX)) {
        throw new Error('目标 provider-catalog.json 已启用 HANA-SECRET 封存，禁止在线覆盖或破拆');
      }
      existingObj = JSON.parse(rawText);
    } else if (expectedHashes['provider-catalog.json']) {
      throw new Error('并发冲突：provider-catalog.json 在确认期间已被删除，已中止写入');
    }
    const nextObj = mergeProviderCatalogPayload(existingObj, snapshot.providers, {
      includeKeys: req.includeKeys !== false,
      replace: req.replace === true,
      preserveLocalModels: req.reason === 'restore-remote' || req.reason === 'restore-merge',
      restoreFields: req.restoreDefaults === true && snapshot.version === 2 && snapshot.domainStatus?.providers === 'complete' && ['restore-remote','restore-merge'].includes(req.reason),
    });
    const localPlugins = await readProviderPlugins(hostHome);
    for (const p of snapshot.providers) {
      if (!p?.id || typeof p.id !== 'string' || ['__proto__','constructor','prototype'].includes(p.id)) continue;
      const plugin = localPlugins.get(p.id);
      const overlay = existingObj?.providers?.[p.id] || {};
      if (isProtectedProvider(p.id,p) || isProtectedProvider(p.id,p.extra) || isProtectedProvider(p.id,combinedProvider(overlay,plugin))) {
        // A plugin definition can declare OAuth even if its catalog overlay does not.
        if (Object.hasOwn(existingObj?.providers || {}, p.id)) nextObj.providers[p.id] = overlay;
        else delete nextObj.providers[p.id];
        continue;
      }
      if (!plugin && p.extra?.localProviderPlugin !== true) continue;
      if (!plugin && (!p.baseUrl || !p.api)) throw new Error('本地供应商定义缺少连接参数：' + p.id);
      const storageId = localProviderStorageId(p.id);
      const manifestRel = 'provider-plugins/' + storageId + '/manifest.json';
      const definitionRel = 'provider-plugins/' + storageId + '/providers/' + storageId + '.json';
      // Never overwrite a directory belonging to another provider or an incomplete definition.
      for (const [rel,hash] of [[manifestRel,plugin?.manifestHash ?? null],[definitionRel,plugin?.definitionHash ?? null]]) {
        const full = await assertNoSymlinkOrEscape(hostHome,rel);
        const liveHash = await pathExists(full) ? await hashFile(full) : null;
        if (liveHash !== hash || (expectedHashes[rel] && expectedHashes[rel] !== hash) || (expectedAbsentSet.has(rel) && hash !== null)) throw new Error('本地供应商定义在确认期间已变化：' + rel);
      }
      const previous = plugin?.definition || {};
      const priorModels = mergeNativeModels(previous.models,overlay.models);
      const priorById = new Map(priorModels.map(m=>[typeof m==='string'?m:m.id,m]));
      const specs = p.modelSpecs || {};
      const wanted = [...new Set(Array.isArray(p.models) ? p.models : [])];
      // Legacy incomplete snapshots must not erase a receiving device's native models.
      const ids = wanted.length ? (req.replace === true ? wanted : [...new Set([...priorById.keys(),...wanted])]) : [...priorById.keys()];
      const models = ids.map(mid=>{
        const prior=priorById.get(mid);
        const spec=sanitizeModelSpec({...specs[mid],id:mid});
        if (spec) delete spec.id;
        const authoritative = req.restoreDefaults === true && snapshot.domainStatus?.providers === 'complete' &&
          p.extra?.localProviderPlugin === true && wanted.includes(mid);
        const next = restoreNativeModelFields(prior,spec||{},authoritative);
        return Object.keys(next).length ? {...next,id:mid} : mid;
      });
      const exactProvider=req.restoreDefaults===true && snapshot.domainStatus?.providers==='complete' && p.extra?.localProviderPlugin===true && ['restore-remote','restore-merge'].includes(req.reason);
      const definition = {...previous,id:p.id,displayName:p.extra?.displayName || (exactProvider?p.id:previous.displayName) || p.id,
        authType:previous.authType || 'api-key',defaultBaseUrl:exactProvider?(p.baseUrl||''):(p.baseUrl || previous.defaultBaseUrl || ''),
        defaultApi:exactProvider?(p.api||'openai-completions'):(p.api || previous.defaultApi || 'openai-completions'),models};
      const manifest = plugin?.manifest || {id:storageId,type:'provider-plugin',schemaVersion:1,provider:p.id};
      for (const [rel,value,hash] of [[manifestRel,manifest,plugin?.manifestHash??null],[definitionRel,definition,plugin?.definitionHash??null]]) {
        const buf=Buffer.from(JSON.stringify(value,null,2)+'\n','utf8');
        if (hash !== sha256(buf)) operations.push({relPath:rel,buf,binary:false,observedHash:hash,effectMode:'RESTART_REQUIRED'});
      }
      // The catalog overlay must not shadow native model definitions.
      if (nextObj.providers[p.id]) {
        delete nextObj.providers[p.id].models;
        delete nextObj.providers[p.id].localProviderPlugin;
      }
      if (Array.isArray(nextObj.meta?.deletedProviders)) nextObj.meta={...nextObj.meta,deletedProviders:nextObj.meta.deletedProviders.filter(id=>id!==p.id)};
    }
    operations.push({
      relPath: 'provider-catalog.json',
      observedHash: catalogObservedHash,
      buf: Buffer.from(JSON.stringify(nextObj, null, 2) + '\n', 'utf8'),
      binary: false,
      effectMode: 'RESTART_REQUIRED',
    });
    appliedDomains.push('providers');
    restartRequired = true;
  }

  if (req.action !== 'rollback' && domains.includes('agents') && Array.isArray(snapshot.agents)) {
    for (const agent of snapshot.agents) {
      if (!agent?.id || !isSafeRelSegment(agent.id)) {
        continue;
      }
      const cfgText = agent.files?.['config.yaml'] || '';
      const existingConfig = await assertNoSymlinkOrEscape(hostHome, 'agents/' + agent.id + '/config.yaml');
      const retiredMarker = await assertNoSymlinkOrEscape(hostHome, 'agents/' + agent.id + '/.deleted-agent.json');
      const targetConfig = (await pathExists(existingConfig)) ? await readFile(existingConfig, 'utf8') : '';
      if (agent.visibility === 'plugin_private' || agent.profile?.ownerPluginId || agent.profile?.deletedAt ||
          /visibility:\s*["']?plugin_private["']?/i.test(cfgText) ||
          /visibility:\s*["']?plugin_private["']?/i.test(targetConfig) || await pathExists(retiredMarker)) {
        skipped.push({domain: 'agents', id: agent.id, reason: '跳过 plugin_private 扩展私有助手'});
        continue;
      }
      if (agent.files && typeof agent.files === 'object') {
        for (const [fileName, content] of Object.entries(agent.files)) {
          if (!AGENT_TEXT_FILES.includes(fileName) || typeof content !== 'string') {
            continue;
          }
          const relPath = 'agents/' + agent.id + '/' + fileName;
          const full = await assertNoSymlinkOrEscape(hostHome, relPath);
          const existsNow = await pathExists(full);
          if (expectedAbsentSet.has(relPath) && existsNow) {
            throw new Error('并发冲突：' + relPath + ' 在预览确认后被新建，已中止写入');
          }
          if (expectedHashes[relPath]) {
            if (!existsNow) {
              throw new Error('并发冲突：' + relPath + ' 在确认期间已被删除，已中止写入');
            }
            if (await hashFile(full) !== expectedHashes[relPath]) {
              throw new Error(relPath + ' 在确认期间已被修改（哈希不一致），已中止写入');
            }
          }
          operations.push(textOperation(relPath,content,false,{effectMode:'RESTART_REQUIRED'}));
        }
      }
      if (agent.avatars && typeof agent.avatars === 'object') {
        for (const [avName, b64] of Object.entries(agent.avatars)) {
          if (!isSafeRelSegment(avName) || !/\.(png|jpg|jpeg|webp|svg)$/i.test(avName) || typeof b64 !== 'string') {
            continue;
          }
          const relPath = 'agents/' + agent.id + '/avatars/' + avName;
          await assertNoSymlinkOrEscape(hostHome, relPath);
          const buf = Buffer.from(b64, 'base64');
          if (buf.length > MAX_AVATAR_BYTES) {
            continue;
          }
          operations.push(textOperation(relPath,b64,true,{effectMode:'LIVE'}));
        }
      }
    }
    if (operations.some((op) => op.relPath.startsWith('agents/'))) {
      appliedDomains.push('agents');
      restartRequired = true;
    }
  }

  if (req.action !== 'rollback' && domains.includes('settings')) {
    if (!['restore-remote','restore-merge'].includes(req.reason)) {
      skipped.push({domain:'settings',reason:'OFFLINE_REQUIRED：全局设置仅支持用户确认的单向恢复，自动双向写入未启用'});
    } else {
      const record = x => x !== null && typeof x === 'object' && !Array.isArray(x);
      const merge = (old, incoming) => {
        if (record(incoming) && (record(old) || old === undefined)) {
          const out = {...old};
          for (const [k,v] of Object.entries(incoming)) {
            if (['__proto__','constructor','prototype'].includes(k)) continue;
            out[k] = merge(Object.hasOwn(out,k) ? out[k] : undefined,v);
          }
          return out;
        }
        if (hasAgentLocalCredential(JSON.stringify(old))) throw Error('目标设置含本机凭据，禁止覆盖');
        return incoming;
      };
      const mcpConfig=snapshot.settings?.[MCP_CONFIG],mcpKeys=snapshot.settings?.[MCP_KEYS];
      if(mcpConfig||mcpKeys){
        const full=await assertNoSymlinkOrEscape(hostHome,MCP_REL);
        {
          const old=await pathExists(full)?await readFile(full):null;
          if(old&&old.length>MAX_TEXT_BYTES)throw Error('目标 MCP 配置过大');
          let restored;
          try{
            if(!old&&!mcpConfig)throw Error('不能仅凭凭据创建连接器');
            restored=restoreMcpStore(old?old.toString('utf8'):initialMcpStore(),mcpConfig?.data?.connectors??[],{credentialRows:mcpKeys?.data?.connectors??[],includeKeys:req.includeKeys!==false&&!!mcpKeys,options:mcpConfig?.data?.options});
          }
          catch{skipped.push({domain:'settings',id:MCP_CONFIG,reason:'MCP 配置封存或格式不合法，未写入'});}
          if(restored){
            skipped.push(...restored.skipped.map(x=>({...x,domain:'settings'})));
            if(restored.changed){
              const buf=Buffer.from(JSON.stringify(restored.data,null,2)+'\n');
              if(buf.length>MAX_TEXT_BYTES)throw Error('MCP 配置过大');
              operations.push({relPath:MCP_REL,buf,binary:false,observedHash:old?sha256(old):null,effectMode:'RESTART_REQUIRED'});
            }
          }
        }
      }
      for (const [name, entry] of Object.entries(snapshot.settings || {})) {
        if(name===MCP_CONFIG||name===MCP_KEYS)continue;
        if (!['preferences.json','user.md'].includes(name)) {
          skipped.push({domain:'settings',id:name,reason:'未验证的设置文件，禁止写入'});continue;
        }
        const relPath='user/'+name;
        const full=await assertNoSymlinkOrEscape(hostHome,relPath);
        const old=await pathExists(full)?await readFile(full):null;
        const observedHash=old===null?null:sha256(old);
        let buf;
        if (name==='preferences.json') {
          if (entry?.format!=='json'||!record(entry.data)) throw Error('全局偏好备份格式不合法');
          const incoming=sanitizePortablePreferences(entry.data);
          if (hasAgentLocalCredential(JSON.stringify(incoming))) throw Error('备份设置含本机凭据，禁止导入');
          if (!Object.keys(incoming).length) continue;
          const prior=old===null?{}:JSON.parse(old.toString('utf8'));
          if (!record(prior)) throw Error('目标全局偏好格式不合法，禁止覆盖');
          const next=merge(prior,incoming);
          if (JSON.stringify(next)===JSON.stringify(prior)) continue;
          buf=Buffer.from(JSON.stringify(next,null,2)+'\n');
        } else {
          if (entry?.format!=='text'||typeof entry.content!=='string'||Buffer.byteLength(entry.content)>MAX_TEXT_BYTES) throw Error('用户配置文本备份格式不合法');
          if (/HANA-SECRET-/i.test(entry.content)||/HANA-SECRET-/i.test(old?.toString('utf8')||'')) throw Error('用户配置文本含本机封存凭据，禁止覆盖');
          buf=Buffer.from(entry.content,'utf8');
          if (old?.equals(buf)) continue;
        }
        if (buf.length>MAX_TEXT_BYTES) throw Error('全局设置文件过大');
        operations.push({relPath,buf,binary:false,observedHash,effectMode:'RESTART_REQUIRED'});
      }
      if (operations.some(op=>op.relPath.startsWith('user/')||op.relPath===MCP_REL)) {
        appliedDomains.push('settings');restartRequired=true;
      }
    }
  }
  if(req.action!=='rollback'&&domains.includes('roles')&&Array.isArray(snapshot.roles)&&['restore-remote','restore-merge'].includes(req.reason)){
    const inv=await collectExtensionInventory(hostHome);
    const registered=new Map(inv.items.filter(x=>x.kind==='role'&&x.installScope==='studio-local').map(x=>[x.id,x]));
    for(const role of snapshot.roles){
      if(!roleIdAllowed(role?.id))throw Error('非法角色 ID');
      if(!registered.has(role.id)){skipped.push({domain:'roles',id:role.id,reason:'目标机未安装该角色，请先使用宿主安装原角色包'});continue;}
      const identity=role.installation??(snapshot.extensions||[]).find(x=>x.id===role.id&&x.kind==='role');
      if(!sameInstallation(identity,registered.get(role.id))){skipped.push({domain:'roles',id:role.id,reason:'角色安装版本或来源未匹配，请安装备份中的同版本角色；旧快照需重新备份'});continue;}
      if(role.resourceStatus==='partial')skipped.push({domain:'roles',id:role.id,reason:'备份仅包含部分可移植角色资源，未备份的资源不覆盖'});
      const base=inv.placements[role.id];
      if(!base){skipped.push({domain:'roles',id:role.id,reason:'角色安装目录未验证，不能写回'});continue;}
      const roleRoot=await assertNoSymlinkOrEscape(hostHome,base);
      if(!await pathExists(roleRoot)||!(await lstat(roleRoot)).isDirectory()){skipped.push({domain:'roles',id:role.id,reason:'角色文件目录不存在，请通过宿主重新安装'});continue;}
      for(const [rel,value] of [...Object.entries(role.files||{}),...Object.entries(role.images||{})]){
        if(!roleFileAllowed(rel)||typeof value!=='string')throw Error('角色文件路径或格式不合法');
        const binary=/\.(png|jpg|jpeg|webp)$/i.test(rel);
        const buf=Buffer.from(value,binary?'base64':'utf8');
        if(buf.length>(binary?MAX_AVATAR_BYTES:MAX_TEXT_BYTES)||(!binary&&hasAgentLocalCredential(value))||(binary&&buf.toString('base64')!==value))throw Error('角色文件含受保护内容或格式不合法');
        const relPath=base+'/'+rel;
        const full=await assertNoSymlinkOrEscape(hostHome,relPath);
        const old=await pathExists(full)?await readFile(full):null;
        if(rel==='manifest.json'){
          let parsed,localManifest;
          try{parsed=JSON.parse(value);localManifest=old&&JSON.parse(old.toString('utf8'));}catch{}
          if(!parsed||!localManifest||parsed.id!==role.id||parsed.version!==identity.version||localManifest.id!==parsed.id||localManifest.version!==parsed.version){skipped.push({domain:'roles',id:role.id,reason:'角色 manifest 身份或结构未验证，保留目标文件'});continue;}
          // Never modify permission/entry declarations or package metadata.
          const {name,description,...incomingProtected}=parsed,{name:localName,description:localDescription,...localProtected}=localManifest;
          if(JSON.stringify(incomingProtected)!==JSON.stringify(localProtected)){skipped.push({domain:'roles',id:role.id,reason:'角色 manifest 的安装元数据不同，保留目标文件'});continue;}
        }
        if(old&&!binary&&hasAgentLocalCredential(old.toString('utf8')))throw Error('目标角色文件含本机凭据，禁止覆盖');
        if(old?.equals(buf))continue;
        if(operations.some(x=>x.relPath===relPath))throw Error('重复角色文件');
        operations.push(textOperation(relPath,value,binary,{observedHash:old?sha256(old):null,effectMode:'RESTART_REQUIRED'}));
      }
    }
    if(operations.some(op=>rolePathParts(op.relPath))){appliedDomains.push('roles');restartRequired=true;}
  }
  if (req.action !== 'rollback' && domains.includes('extensions')) {
    const local=await collectExtensionInventory(hostHome);
    const restoredIds=restoredExtensionIds;
    if(['restore-remote','restore-merge'].includes(req.reason)){
      // A matching existing registration can be disabled without importing
      // grants or installing executable content. New installs/updates and
      // enabling disabled packages must still go through the host UI.
      const remote=new Map((snapshot.extensions||[]).map(x=>[x.id,x]));
      const scopes=['device','studio-shared','studio-local'];
      for(let n=0;n<EXT_REGISTRY_RELS.length;n++){
        // Only the top-level registry is supported by this flag-only writer.
        const relPath=EXT_REGISTRY_RELS[n],full=await assertNoSymlinkOrEscape(hostHome,relPath);
        if(!await pathExists(full))continue;
        const old=await readFile(full);if(old.length>4*MAX_TEXT_BYTES)continue;
        let registry;try{registry=JSON.parse(old.toString('utf8'));}catch{continue;}
        if(!registry.records||typeof registry.records!=='object')continue;
        let changed=false;
        for(const rec of Object.values(registry.records)){
          const want=remote.get(rec?.id),current=local.items.find(x=>x.id===rec?.id&&x.installScope===scopes[n]);
          if(!want||!current||want.id==='hanako-sync'||want.hostEnabled!==false||want.kind!==current.kind||want.version!==current.version||want.installScope!==current.installScope||want.ref!==current.ref||JSON.stringify(want.source??null)!==JSON.stringify(current.source??null))continue;
          const flags=['hostEnabled','enabled'].filter(k=>typeof rec[k]==='boolean');
          if(!flags.length||!flags.some(k=>rec[k]===true))continue;
          for(const k of flags)rec[k]=false;
          changed=true;restoredIds.add(rec.id);
        }
        if(changed){
          const buf=Buffer.from(JSON.stringify(registry,null,2)+'\n');
          assertExtensionFlagOnly(old.toString('utf8'),buf.toString('utf8'));
          operations.push({relPath,buf,binary:false,observedHash:sha256(old),effectMode:'RESTART_REQUIRED'});
        }
      }
      // Restore only portable fields in a verified installed app's documented
      // global/agent KV files. No arbitrary file path is accepted from backup.
      for(const want of snapshot.extensions||[]){
        if(want.kind!=='app')continue;
        if(!want.userConfig){skipped.push({domain:'extensions',id:want.id,reason:'旧备份不含扩展用户配置，需要从原电脑重新备份'});continue;}
        if(['partial','unsupported'].includes(want.userConfig.status))skipped.push({domain:'extensions',id:want.id,reason:'备份仅含可识别的普通配置，未知或本机私有配置不会覆盖'});
        if(!want.userConfig.stores?.length)continue;
        const current=local.items.find(x=>x.id===want.id);
        if(!sameInstallation(want,current)){skipped.push({domain:'extensions',id:want.id,reason:'配置等待同版本同来源扩展安装'});continue;}
        let allowed;
        try{allowed=await appConfigManifest(hostHome,current);}catch{}
        if(!allowed){skipped.push({domain:'extensions',id:want.id,reason:'目标扩展 manifest 未验证，未恢复配置'});continue;}
        if(want.userConfig.version!==1||!Array.isArray(want.userConfig.stores)||want.userConfig.stores.length>301)throw Error('扩展配置备份格式非法');
        const seen=new Set();
        for(const store of want.userConfig.stores){
          const rel=configStorePath(want.id,store.scope,store.agentId);
          if(seen.has(rel))throw Error('重复扩展配置作用域');seen.add(rel);
          if(store.scope==='agent'&&!await isPortableAgentScope(hostHome,store.agentId)){skipped.push({domain:'extensions',id:want.id,reason:'目标机未安装对应普通助手，暂不恢复助手级配置'});continue;}
          try{
            const full=await assertNoSymlinkOrEscape(hostHome,rel);
            const old=await pathExists(full)?await readFile(full):null;
            if(old&&old.length>MAX_EXTENSION_CONFIG)throw Error('目标扩展配置过大');
            const oldData=old?parseConfigStore(old.toString('utf8')):{};
            const next=restorePortableConfig(oldData,store.values,allowed);
            if(next.skipped)skipped.push({domain:'extensions',id:want.id,reason:'部分配置字段不可移植，保留目标本机值'});
            if(!next.applied)continue;
            const buf=Buffer.from(JSON.stringify(next.data,null,2)+'\n');
            if(buf.length>MAX_EXTENSION_CONFIG)throw Error('扩展配置过大');
            operations.push({relPath:rel,buf,binary:false,observedHash:old?sha256(old):null,effectMode:'RESTART_REQUIRED'});
            restoredIds.add(want.id);
          }catch{skipped.push({domain:'extensions',id:want.id,reason:'扩展配置不可读、封存或结构未验证，未写入'});}
        }
      }
      if(restoredIds.size){appliedDomains.push('extensions');restartRequired=true;}
    }
    for(const item of extensionInstallPlan(local.items,snapshot.extensions||[])){
      if(item.action==='local-only'||(item.action==='enabled'&&restoredIds.has(item.id)))continue;
      skipped.push({domain:'extensions',id:item.id,action:item.action,source:item.source,reason:'扩展 '+item.id+' 需要通过宿主安装、更新或确认启用状态；本机批准记录未写入'});
    }
    if(!['restore-remote','restore-merge'].includes(req.reason))skipped.push({domain:'extensions',reason:'UNSUPPORTED：自动扩展安装未启用'});
  }

  if(req.action!=='rollback'&&domains.includes('schedules')&&Array.isArray(snapshot.schedules)){
    if(!['restore-remote','restore-merge'].includes(req.reason)){
      skipped.push({domain:'schedules',reason:'定时任务只通过单向恢复入口写入'});
    }else if(!Array.isArray(req.scheduleAgents)){
      skipped.push({domain:'schedules',reason:'无法确认本机普通助手列表'});
    }else{
      const allowedAgents=new Set(req.scheduleAgents.filter(roleIdAllowed));
      for(const op of operations){const m=/^agents\/([^/]+)\/config\.yaml$/.exec(op.relPath);if(m&&roleIdAllowed(m[1])&&!op.remove)allowedAgents.add(m[1]);}
      // Use only already registered studios. Read the ID projection, never copy
      // identity/owner records or create a fabricated Studio registration.
      let studios=[],defaultStudio=null;
      const registry=await assertNoSymlinkOrEscape(hostHome,'studios.json');
      if(await pathExists(registry)){
        try{
          const st=await lstat(registry);if(!st.isFile()||st.size>MAX_TEXT_BYTES)throw Error('invalid-studio-registry');
          const doc=JSON.parse(await readFile(registry,'utf8'));
          if(doc.schemaVersion!==1||!Array.isArray(doc.studios)||!doc.studios.length)throw Error('invalid-studio-registry');
          studios=doc.studios.map(x=>x?.studioId);
          if(!studios.every(roleIdAllowed)||new Set(studios).size!==studios.length||!studios.includes(doc.defaultStudioId))throw Error('invalid-studio-registry');
          defaultStudio=doc.defaultStudioId;
        }catch{throw Error('本机 Studio 登记无法读取，未恢复任务');}
      }else{
        const dir=await assertNoSymlinkOrEscape(hostHome,'studios');
        try{studios=(await readdir(dir,{withFileTypes:true})).filter(x=>x.isDirectory()&&!x.isSymbolicLink()&&roleIdAllowed(x.name)).map(x=>x.name);}catch(e){if(e.code!=='ENOENT')throw e;}
        if(studios.length===1)defaultStudio=studios[0];
      }
      const grouped=new Map();
      for(const row of snapshot.schedules){
        if(!row?.scope||!roleIdAllowed(row.scope.id)||!roleIdAllowed(row.actorAgentId)||!allowedAgents.has(row.actorAgentId)||hasAgentLocalCredential(JSON.stringify(row))){
          skipped.push({domain:'schedules',id:row?.id,reason:'目标助手未找到或任务定义不可移植'});continue;
        }
        let scope;
        if(row.scope.kind==='studio'){
          const id=studios.includes(row.scope.id)?row.scope.id:defaultStudio;
          if(id)scope={kind:'studio',id};
        }else if(row.scope.kind==='agent'){
          // Current host stores cron jobs under Studio; fall back to legacy
          // agent storage only if no Studio is registered.
          if(defaultStudio)scope={kind:'studio',id:defaultStudio};
          else if(!studios.length&&row.scope.id===row.actorAgentId)scope={kind:'agent',id:row.scope.id};
        }
        if(!scope){skipped.push({domain:'schedules',id:row.id,reason:'目标 Studio 无法确定'});continue;}
        const rel=(scope.kind==='studio'?'studios/':'agents/')+scope.id+'/desk/cron-jobs.json';
        if(!grouped.has(rel))grouped.set(rel,{scope,rows:[]});
        grouped.get(rel).rows.push(row);
      }
      for(const [rel,{scope,rows}] of grouped){
        const path=await assertNoSymlinkOrEscape(hostHome,rel);
        const tmp=await assertNoSymlinkOrEscape(hostHome,rel+'.tmp');
        if(await pathExists(tmp))throw Error('任务存储正在更新，请重试');
        let old=null;
        if(await pathExists(path)){
          const st=await lstat(path);if(!st.isFile()||st.size>4*1024*1024)throw Error('目标任务存储不可读取');
          old=await readFile(path);
        }
        const doc=old?JSON.parse(old.toString('utf8')):{jobs:[],nextNum:1,storeRevision:0};
        const result=restoreScheduleStore(doc,rows,scope,{idFor:row=>{
          if(row.scope.kind===scope.kind&&row.scope.id===scope.id)return row.jobId;
          if(row.scope.kind==='agent'){
            const prior=doc.jobs.find(x=>x.legacyRef?.agentId===row.scope.id&&x.legacyRef?.jobId===row.jobId);if(prior)return prior.id;
          }
          return 'studio_job_hs_'+createHash('sha256').update(row.id).digest('hex').slice(0,32);
        }});
        if(!result.restored.length)continue;
        const buf=Buffer.from(JSON.stringify(result.document,null,2)+'\n','utf8');
        if(buf.length>4*1024*1024)throw Error('任务存储超过读取边界');
        operations.push({relPath:rel,buf,binary:false,observedHash:old?sha256(old):null,effectMode:'RESTART_REQUIRED'});
        for(const id of result.restored)restoredScheduleIds.add(id);
      }
      if(restoredScheduleIds.size){appliedDomains.push('schedules');restartRequired=true;}
    }
  }

  if(req.action!=='rollback'&&domains.includes('sessions')&&Array.isArray(snapshot.sessions)){
    const allowed=new Set((req.scheduleAgents||[]).filter(roleIdAllowed));
    for(const op of operations){const m=/^agents\/([^/]+)\/config\.yaml$/.exec(op.relPath);if(m&&!op.remove)allowed.add(m[1]);}
    for(const row of snapshot.sessions){
      try{
        if(!['restore-remote','restore-merge'].includes(req.reason)||!allowed.has(row.meta?.agentId))throw Error('目标普通助手未找到或非单向恢复');
        const file=nativeSessionFile(row,row.meta.agentId,join(hostHome,'agents',row.meta.agentId));
        const rel='agents/'+row.meta.agentId+'/sessions/'+(row.meta.lifecycle==='archived'?'archived/':'')+file.name;
        if(!sessionRestorePath(rel))throw Error('会话恢复路径无效');
        const target=await assertNoSymlinkOrEscape(hostHome,rel);
        const old=await pathExists(target)?await hashFile(target):null,buf=Buffer.from(file.text);
        if(old===sha256(buf))continue;
        // Existing native copies could be active in Hanako. Never overwrite
        // changed copies without a verified session-write/branch contract.
        if(old!==null)throw Error('本机已恢复的会话发生变化，未覆盖');
        operations.push({relPath:rel,buf,binary:false,observedHash:null,effectMode:'RESTART_REQUIRED'});
        restoredSessionIds.add(row.id);restartRequired=true;
      }catch(e){skipped.push({domain:'sessions',id:row?.id,reason:e.message});}
    }
    if(restoredSessionIds.size)appliedDomains.push('sessions');
  }

  if (req.action !== 'rollback' && domains.includes('skills') && Array.isArray(snapshot.skills)) {
    for (const sk of snapshot.skills) {
      if (!sk?.id || !isSafeRelSegment(sk.id) || !sk.files || typeof sk.files !== 'object') {
        continue;
      }
      for (const [subRel, content] of Object.entries(sk.files)) {
        const cleanSub = String(subRel || '').replaceAll('\\', '/');
        const baseName = cleanSub.split('/').pop() || '';
        if (!cleanSub || cleanSub.includes('..') || cleanSub.split('/').some(x=>!isSafeRelSegment(x)||['.git','node_modules','.DS_Store','__proto__','constructor','prototype'].includes(x)||FORBIDDEN_SECRET_FILE_RE.test(x)||/^(?:auth|oauth|credentials?|secrets?|tokens?)\.(?:json|yaml|yml)$/i.test(x)) || typeof content !== 'string' || Buffer.byteLength(content,'utf8')>MAX_TEXT_BYTES) {
          continue;
        }
        const relPath = 'skills/' + sk.id + '/' + cleanSub;
        await assertNoSymlinkOrEscape(hostHome, relPath);
        operations.push(textOperation(relPath,content,false,{effectMode:'LIVE'}));
      }
    }
    if (operations.some((op) => op.relPath.startsWith('skills/'))) {
      appliedDomains.push('skills');
    }
  }

  if(req.action!=='rollback'&&['restore-remote','restore-merge'].includes(req.reason)){
    for(const rel of Array.isArray(req.restoreFileDeletes)?req.restoreFileDeletes:[]){
      const parts=typeof rel==='string'?rel.split('/'):[];
      const [domain,id,...rest]=parts;
      if(!domains.includes(domain)||!isSafeRelSegment(id)||!Object.hasOwn(expectedHashes,rel)||isForbiddenHostRel(rel)||FORBIDDEN_SECRET_FILE_RE.test(basename(rel)))throw new Error('非法或未观察到的恢复删除路径');
      const binary=domain==='agents'&&rest.length===2&&rest[0]==='avatars'&&/\.(png|jpg|jpeg|webp|svg)$/i.test(rest[1]);
      const agentFile=domain==='agents'&&rest.length===1&&AGENT_TEXT_FILES.includes(rest[0])&&rest[0]!=='config.yaml';
      const skillFile=domain==='skills'&&rest.length>0&&rest.length<=5&&rest.join('/')!=='SKILL.md'&&rest.every(x=>isSafeRelSegment(x)&&!['.git','node_modules','.DS_Store'].includes(x)&&!FORBIDDEN_SECRET_FILE_RE.test(x)&&! /^(?:auth|oauth|credentials?|secrets?|tokens?)\.(?:json|yaml|yml)$/i.test(x));
      if(!binary&&!agentFile&&!skillFile)throw new Error('拒绝删除受保护文件：'+rel);
      const entity=(snapshot[domain]||[]).find(x=>x.id===id);
      if(!entity)throw new Error('恢复删除不属于所选项目：'+rel);
      if(domain==='agents'){
        const cfg=await assertNoSymlinkOrEscape(hostHome,'agents/'+id+'/config.yaml');
        const retired=await assertNoSymlinkOrEscape(hostHome,'agents/'+id+'/.deleted-agent.json');
        if(await pathExists(retired)||((await pathExists(cfg))&&/visibility:\s*["']?plugin_private/i.test(await readFile(cfg,'utf8'))))throw new Error('拒绝删除私有或已退役助手文件');
      }
      if(operations.some(op=>op.relPath===rel))throw new Error('恢复计划重复写入与删除：'+rel);
      const full=await assertNoSymlinkOrEscape(hostHome,rel);
      if(!(await pathExists(full))||await hashFile(full)!==expectedHashes[rel])throw new Error('恢复删除文件已发生变化：'+rel);
      operations.push({relPath:rel,buf:null,binary,remove:true,observedHash:expectedHashes[rel],effectMode:domain==='agents'?'RESTART_REQUIRED':'LIVE'});
      if(!appliedDomains.includes(domain))appliedDomains.push(domain);
      if(domain==='agents')restartRequired=true;
    }
  }

  for (const op of operations) {
    if (isForbiddenHostRel(op.relPath)) {
      if(!isExtRegistry(op.relPath)||op.remove)throw new Error('拒绝写入受保护宿主路径：' + op.relPath);
      const current=await assertNoSymlinkOrEscape(hostHome,op.relPath);
      assertExtensionFlagOnly(await readFile(current,'utf8'),op.buf.toString('utf8'),{rollback:req.action==='rollback'});
    }
    // Also enforce this during the read-only mixed rollback preflight, before
    // native SDK changes can be undone. Recheck again at transaction preparation.
    if (isAgentConfigPath(op.relPath)) {
      if (!op.remove) assertAgentConfigPortable(op.buf.toString('utf8'));
      const current = await assertNoSymlinkOrEscape(hostHome, op.relPath);
      if (await pathExists(current)) assertAgentConfigPortable(await readFile(current,'utf8'));
    }
  }

  if(req.validateOnly){
    if(req.action!=='rollback'||!originalMixedBackup)throw Error('仅允许混合备份的只读回滚预检');
    return {ok:true,checked:operations.length,appliedDomains:[],writtenFiles:[],filesDeleted:[],restartRequired:false,state:'VALIDATED'};
  }
  if(nativeAgents){
    const ids=new Set(nativeAgents.map(x=>String(x.id).toLowerCase()));
    if(operations.some(op=>{const parts=op.relPath.toLowerCase().split('/');return parts[0]==='agents'&&ids.has(parts[1])&&parts[2]==='config.yaml';}))throw Error('同一助手禁止 SDK 与 config.yaml 重复写入');
    // Expected manual-install and portable-field skips are reported without
    // blocking unrelated verified native/file operations. Unexpected write
    // errors still abort the shared transaction and trigger rollback.
    if(skipped.some(x=>!['settings','roles','extensions','schedules','sessions'].includes(x.domain)))throw Error('混合事务存在无法执行的助手或模型文件项目，未写入');
  }
  if (operations.length === 0 && !nativeAgents) {
    if (req.action === 'rollback' && req.recovery && !originalMixedBackup) {
      const current = await journal.read();
      if (current?.backupId === req.backupId) await journal.write({...current, state: TX_STATES.ROLLED_BACK, error: null});
    }
    return {ok: true, appliedDomains: [], writtenFiles: [], filesDeleted: [], skipped, restartRequired: false, state: 'NOOP', dataHome: {path: hostHome}};
  }

  // 事务阶段 1：复用现有加密备份库（零明文落盘）与统一 sync-journal.json
  const absentBefore=[],origRawMap=new Map(),origHashMap=new Map(),byPath=new Map();

  for (const op of operations) {
    if(byPath.has(op.relPath))throw Error('事务文件路径重复：'+op.relPath);byPath.set(op.relPath,op);
    const full=await assertNoSymlinkOrEscape(hostHome,op.relPath);
    if(isAgentConfigPath(op.relPath)&&!op.remove)assertAgentConfigPortable(op.buf.toString('utf8'));
    if(await pathExists(full)){
      let oldHash;
      if(originalMixedBackup||isAgentConfigPath(op.relPath)){
        const oldBuf=await readFile(full);
        if(isAgentConfigPath(op.relPath))assertAgentConfigPortable(oldBuf.toString('utf8'));
        oldHash=sha256(oldBuf);if(originalMixedBackup)origRawMap.set(op.relPath,oldBuf);else oldBuf.fill(0);
      }else oldHash=await hashFile(full);
      origHashMap.set(op.relPath,oldHash);
      if((Object.hasOwn(op,'observedHash')&&op.observedHash!==oldHash)||(Object.hasOwn(expectedHashes,op.relPath)&&expectedHashes[op.relPath]!==oldHash)||expectedAbsentSet.has(op.relPath))throw Error('回滚前文件已变化：'+op.relPath);
    } else {
      if ((Object.hasOwn(op, 'observedHash') && op.observedHash !== null)||Object.hasOwn(expectedHashes,op.relPath)) throw new Error('回滚前文件已被删除：' + op.relPath);
      absentBefore.push(op.relPath);
    }
  }

  const expectedAfter = Object.fromEntries(operations.map(op => [op.relPath, op.remove ? null : sha256(op.buf)]));
  const backupMeta = originalMixedBackup || await backupStore.create({
    hostHome,
    reason: req.action === 'rollback' ? 'rollback:' + req.backupId : (req.reason || 'runtime-apply'),
    filePaths:[...origHashMap.keys()],
    fileSource:async function*(){
      for(const [rel,expected] of origHashMap){
        const full=await assertNoSymlinkOrEscape(hostHome,rel),old=await readFile(full);
        try{
          if(sha256(old)!==expected)throw Error('备份期间原文件已变化：'+rel);
          if(isAgentConfigPath(rel))assertAgentConfigPortable(old.toString('utf8'));
          const binary=byPath.get(rel).binary,text=binary?null:old.toString('utf8');
          if(!binary&&!Buffer.from(text,'utf8').equals(old))throw Error('原文本无法无损回滚，拒绝覆盖：'+rel);
          yield [rel,binary?{encoding:'base64',data:old.toString('base64')}:text];
        }finally{old.fill(0);}
      }
    },
    absentPaths: absentBefore,
    runtime: true,
    expectedAfter,
    nativeAgents,
  });

  await journal.write({
    txId,
    type: 'runtime-apply',
    state: TX_STATES.PREPARED,
    startedAt: new Date().toISOString(),
    backupId: backupMeta.id,
    hostHome,
    appliedDomains,
  });

  // 事务阶段 2：逐文件原子写入 + 回读校验；失败时安全回滚（不覆盖第三方随后修改的文件）
  const written = [];
  const writtenHashes = {};
  try {
    for (let idx = 0; idx < operations.length; idx++) {
      const op = operations[idx];
      if (typeof req.failAtIndex === 'number' && req.failAtIndex === idx) {
        if (typeof req.simulateExternalEditRel === 'string' && req.simulateExternalEditRel) {
          const extTarget = await assertNoSymlinkOrEscape(hostHome, req.simulateExternalEditRel);
          await atomicWriteBuffer(extTarget, Buffer.from('{"thirdPartyEdit":true}\n', 'utf8'));
        }
        throw new Error('模拟第 ' + idx + ' 个文件写入失败');
      }
      const full = await assertNoSymlinkOrEscape(hostHome, op.relPath);
      const expectHash=expectedAfter[op.relPath];
      const liveExists = await pathExists(full);
      if (origHashMap.has(op.relPath) ? (!liveExists || await hashFile(full) !== origHashMap.get(op.relPath)) : liveExists) {
        throw new Error('并发冲突：写前文件已变化，已停止写入 ' + op.relPath);
      }
      if (op.remove) await rm(full, {force: true});
      else await atomicWriteBuffer(full, op.buf);
      written.push(op.relPath);
      writtenHashes[op.relPath] = expectHash;
      const actualHash = await pathExists(full) ? await hashFile(full) : null;
      if (actualHash !== expectHash) {
        throw new Error('原子写入回读哈希不一致：' + op.relPath);
      }
    }
  } catch (writeErr) {
    let rollbackVerified=true,rollbackFiles=null;
    if(!originalMixedBackup&&written.some(rel=>origHashMap.has(rel))){try{rollbackFiles=(await backupStore.load(backupMeta.id)).files;}catch{rollbackVerified=false;}}
    for (const rel of [...written].reverse()) {
      try {
        const target = await assertNoSymlinkOrEscape(hostHome, rel);
        // 安全回滚检查：仅当目标文件当前内容仍等于本次写入的哈希时才回滚，防止覆盖第三方随后修改的文件
        if ((await pathExists(target) ? await hashFile(target) : null) !== writtenHashes[rel]) {
          rollbackVerified = false;
          continue;
        }
        if (origHashMap.has(rel)) {
          const stored=rollbackFiles?.[rel];
          const oldBuf=originalMixedBackup?origRawMap.get(rel):typeof stored==='string'?Buffer.from(stored,'utf8'):stored?.encoding==='base64'?Buffer.from(stored.data,'base64'):null;
          if(!oldBuf||sha256(oldBuf)!==origHashMap.get(rel))throw Error('事务前备份数据缺失或损坏');
          await atomicWriteBuffer(target,oldBuf);
          if(!originalMixedBackup)oldBuf.fill(0);
          if (await hashFile(target) !== origHashMap.get(rel)) {
            rollbackVerified = false;
          }
        } else {
          await rm(target, {force: true});
          if (await pathExists(target)) {
            rollbackVerified = false;
          }
        }
      } catch {
        rollbackVerified = false;
      }
    }
    const failState = rollbackVerified && !originalMixedBackup ? TX_STATES.ROLLED_BACK : TX_STATES.RECOVERY_REQUIRED;
    await journal.write({
      txId,
      type: 'runtime-apply',
      state: failState,
      startedAt: new Date().toISOString(),
      backupId: backupMeta.id,
      hostHome,
      error: '受管脚本事务写入失败（' + (writeErr?.message || 'unknown') + '）；状态：' + failState,
    });
    const err = new Error('事务写入失败（' + (writeErr?.message || 'unknown') + '），状态：' + failState);
    err.txState = failState;
    throw err;
  }

  const finalState = req.finalizeJournal === false || originalMixedBackup ? TX_STATES.LOCAL_APPLIED : TX_STATES.COMPLETED;
  await journal.write({
    txId,
    type: 'runtime-apply',
    state: finalState,
    startedAt: new Date().toISOString(),
    backupId: backupMeta.id,
    hostHome,
    appliedDomains,
    writtenFiles: written,
    restartRequired,
  });

  return {
    ok: true,
    txId,
    backupId: backupMeta.id,
    appliedDomains,
    writtenFiles: written.filter(rel => writtenHashes[rel] !== null),
    filesDeleted: written.filter(rel => writtenHashes[rel] === null),
    writtenHashes,
    restoredExtensionIds:[...restoredExtensionIds],
    restoredScheduleIds:[...restoredScheduleIds],
    restoredSessionIds:[...restoredSessionIds],
    skipped,
    restartRequired,
    state: restartRequired ? 'PENDING_RESTART' : 'COMPLETED',
    dataHome: {path: hostHome},
  };
}

// P0 隔离目录最小化探测：真实宿主目录缺失/非法时如实标记 host-home-readonly-inspect 为 ok:false
async function handleProbe(req, appDataDir) {
  if (typeof req.simulateDelayMs === 'number' && req.simulateDelayMs > 0) {
    await new Promise((resolveTimer) => setTimeout(resolveTimer, Math.min(req.simulateDelayMs, 30000)));
  }
  if (typeof req.simulateExitCode === 'number' && req.simulateExitCode !== 0) {
    process.exit(req.simulateExitCode);
  }
  const probeError = (code, message) => Object.assign(new Error(message), {code});
  if (typeof req.probeDir !== 'string' || !isAbsolute(req.probeDir)) {
    throw probeError('PROBE_DIRECTORY_INVALID', '缺少有效的绝对探测目录');
  }
  const probeRoot = resolve(req.probeDir);
  const rawHostHome = typeof req.hostHome === 'string' && req.hostHome.trim() ? resolve(req.hostHome.trim()) : '';
  const normalize = (p) => process.platform === 'win32' ? p.toLowerCase() : p;
  const same = (a, b) => normalize(a) === normalize(b);
  const contains = (root, child) => {
    const rel = relative(normalize(root), normalize(child));
    return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + (process.platform === 'win32' ? '\\' : '/')));
  };
  // appDataDir derives from the runner-owned IPC key path, not a UI-provided probe path.
  // Permit only our exact private runtime-probe root, never a sibling app or host config.
  const privateDefault = same(probeRoot, join(appDataDir, 'runtime-probe'));
  const ownNestedDataDir = rawHostHome && same(appDataDir, join(rawHostHome, 'app-data', 'hanako-sync'));
  if (rawHostHome && (contains(rawHostHome, probeRoot) || contains(probeRoot, rawHostHome))
      && !(privateDefault && ownNestedDataDir)) {
    throw probeError('PROBE_DIRECTORY_PROTECTED', 'P0 探测目录不得位于真实宿主数据目录内或覆盖其父目录');
  }
  if ((!rawHostHome || isRedirectedOrPrivateDir(probeRoot)) && !privateDefault) {
    throw probeError('PROBE_DIRECTORY_PROTECTED', 'P0 探测目录不得位于其他扩展或未确认的宿主目录内');
  }
  // Fail closed on existing symbolic links/Junctions, including parent directories.
  for (let current = probeRoot; ; current = dirname(current)) {
    try {
      const st = await lstat(current);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw probeError('PROBE_DIRECTORY_INVALID', 'P0 探测目录及其父目录必须是普通目录，不允许符号链接或 Junction');
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    if (dirname(current) === current) break;
  }
  if (!privateDefault && (await pathExists(probeRoot)) && (await readdir(probeRoot)).length > 0) {
    throw probeError('PROBE_DIRECTORY_NOT_EMPTY', 'P0 外部探测目录必须为空目录');
  }

  const runDir = join(probeRoot, 'run-' + Date.now() + '-' + randomBytes(4).toString('hex'));
  const checks = [];
  await mkdir(runDir, {recursive: true});

  try {
    const jsonPath = join(runDir, 'catalog-test.json');
    const jsonPayload = JSON.stringify({catalogVersion: 2, providers: {demo: {api: 'openai-completions', models: ['gpt-4o']}}}, null, 2) + '\n';
    await atomicWriteBuffer(jsonPath, Buffer.from(jsonPayload, 'utf8'));
    const jsonBack = await readFile(jsonPath, 'utf8');
    const jsonOk = jsonBack === jsonPayload && sha256(Buffer.from(jsonBack, 'utf8')) === sha256(Buffer.from(jsonPayload, 'utf8'));
    checks.push({id: 'json-atomic-roundtrip', ok: jsonOk, detail: jsonOk ? 'JSON 原子写入与哈希回读一致' : 'JSON 往返不一致'});

    const yamlPath = join(runDir, 'config-test.yaml');
    const yamlPayload = '# 测试配置\nagent:\n  name: "测试助手"\n  yuan: "hanako"\n';
    await atomicWriteBuffer(yamlPath, Buffer.from(yamlPayload, 'utf8'));
    const yamlBack = await readFile(yamlPath, 'utf8');
    checks.push({id: 'yaml-roundtrip', ok: yamlBack === yamlPayload, detail: yamlBack === yamlPayload ? 'YAML UTF-8 读写一致' : 'YAML 读写不一致'});

    const zhPath = join(runDir, '中文目录', '人格提示词.md');
    const mdPayload = '# 测试角色\n\n这是一个用于验证中文路径与 Markdown 完整性的测试文件。\n';
    await atomicWriteBuffer(zhPath, Buffer.from(mdPayload, 'utf8'));
    const mdBack = await readFile(zhPath, 'utf8');
    checks.push({id: 'markdown-cjk-path', ok: mdBack === mdPayload, detail: mdBack === mdPayload ? '中文路径与 Markdown 读写一致' : '中文路径读写不一致'});

    const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
    const pngPath = join(runDir, 'avatars', '测试头像.png');
    await atomicWriteBuffer(pngPath, pngBytes);
    const pngBack = await readFile(pngPath);
    const pngOk = pngBack.equals(pngBytes) && sha256(pngBack) === sha256(pngBytes);
    checks.push({id: 'binary-png-roundtrip', ok: pngOk, detail: pngOk ? 'PNG 二进制读写与哈希一致' : 'PNG 二进制不一致'});

    const updatedJson = JSON.stringify({catalogVersion: 2, updated: true}, null, 2) + '\n';
    await atomicWriteBuffer(jsonPath, Buffer.from(updatedJson, 'utf8'));
    const updatedBack = await readFile(jsonPath, 'utf8');
    checks.push({id: 'atomic-overwrite', ok: updatedBack === updatedJson, detail: updatedBack === updatedJson ? '同目录临时文件原子替换成功' : '原子替换失败'});

    // 真实宿主目录只读元信息检查：目录不存在、非法或读取失败时必须如实标记 ok:false
    let hostCheckOk = false;
    let hostDetail = '';
    let hostMeta = null;
    try {
      const validHome = await validateHostHomeArg(req.hostHome);
      hostMeta = await inspectHostMetadataReadonly(validHome);
      if (hostMeta.error) {
        hostCheckOk = false;
        hostDetail = '宿主目录读取异常：' + hostMeta.error;
      } else {
        hostCheckOk = true;
        hostDetail = '定位成功（' + (req.hostHomeSource || 'explicit') + '），catalogVersion=' + String(hostMeta.catalogVersion) + '，sealed=' + String(hostMeta.sealed) + '，供应商=' + hostMeta.configuredProviderCount + '（已启用 ' + hostMeta.enabledProviderCount + '），模型=' + hostMeta.modelCount + '，助手=' + hostMeta.agentCount;
      }
    } catch (error) {
      hostCheckOk = false;
      hostDetail = error?.message || '宿主目录无效或不存在';
    }
    checks.push({id: 'host-home-readonly-inspect', ok: hostCheckOk, detail: hostDetail});

    const passed = checks.filter((c) => c.ok).length;
    return {
      ok: passed === checks.length,
      passed,
      total: checks.length,
      checks,
      runtime: {nodeVersion: process.version, platform: process.platform, arch: process.arch, pid: process.pid},
      dataHome: {path: rawHostHome || null, source: req.hostHomeSource || 'unknown', exists: hostCheckOk, metadata: hostMeta},
    };
  } finally {
    await rm(runDir, {recursive: true, force: true}).catch(() => {});
  }
}

async function main() {
  const [reqEncPath, resEncPath, keyPath, jobId] = process.argv.slice(2);
  if (!reqEncPath || !resEncPath || !keyPath || !jobId) {
    process.stderr.write('Missing encrypted IPC arguments\n');
    process.exit(2);
  }
  let masterKey;
  try {
    masterKey = await readFile(keyPath);
    if (masterKey.length !== 32) {
      throw new Error('Invalid IPC key length');
    }
  } catch {
    process.stderr.write('Failed to load IPC key\n');
    process.exit(2);
  }

  try {
    let req;
    try {
      req = await readFramedJson(reqEncPath,masterKey,jobId+':request');
    } catch (error) {
      await writeFramedJson(resEncPath,{ok:false,error:'加密请求解密失败：'+(error?.message||'unknown')},masterKey,jobId+':response');
      process.exit(1);
    }
    try {
      let result;
      if (req.action === 'probe') {
        result = await handleProbe(req, dirname(resolve(keyPath)));
      } else if (req.action === 'collect') {
        const reader=createIndexedFileReader(dirname(resolve(keyPath)),masterKey);
        try{result=await handleCollect(req,reader);result.fileCache={...reader.metrics};}finally{reader.close();}
      } else if (req.action === 'collect-packages') {
        const home=await validateHostHomeArg(req.hostHome);
        const inv=await collectExtensionInventory(home);
        result={items:await collectLocalPackages(home,inv.items,Array.isArray(req.items)?req.items:[],{dataDir:dirname(dirname(resolve(reqEncPath))),password:req.password,salt:req.salt,placements:inv.placements})};
      } else if (req.action === 'apply' || req.action === 'rollback') {
        result = await handleApply(req);
      } else {
        throw new Error('不支持的运行时动作：' + String(req.action || 'empty'));
      }
      await writeFramedJson(resEncPath,{ok:true,data:result},masterKey,jobId+':response');
      process.exit(0);
    } catch (error) {
      await writeFramedJson(resEncPath,{ok:false,error:error?.message||String(error),errorCode:error?.code||null,txState:error?.txState||null},masterKey,jobId+':response');
      process.exit(1);
    }
  } finally {
    masterKey.fill(0);
  }
}

main();
