import {randomUUID} from 'node:crypto';
import {mkdir,readdir,readFile,rename,rm,stat,lstat,writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {dirname,extname,join,normalize,resolve,sep} from 'node:path';

export const SYNC_DOMAINS = ['providers', 'agents', 'roles', 'settings', 'skills', 'extensions', 'sessions'];

const MAX_FILE_BYTES = 512 * 1024;
const MAX_DOMAIN_FILES = 400;
const HOST_MARKERS = ['models.json', 'providers.json', 'added-models.yaml', 'providers.yaml', 'config.json', 'settings.json', 'agents', 'sessions', 'skills', 'plugins'];
const TEXT_EXTS = new Set(['.json', '.jsonl', '.yaml', '.yml', '.md', '.txt', '.toml', '.ini', '.conf', '.js', '.mjs', '.cjs', '.ts', '.py', '.sh', '.ps1', '.css', '.html', '.svg']);
const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'cache', 'caches', 'tmp', 'temp', 'logs', 'sidecars', 'runtime', '.pi', 'restore-backups']);
const FORBIDDEN_FILE_PATTERNS = [/(^|\/)(auth|oauth|credentials?|secrets?|tokens?|session-token)\.(json|yaml|yml)$/i, /\.(key|pem|p12|pfx|crt|cer|sqlite|db|bin|exe|dll|so|dylib|zip|tar|gz|png|jpg|jpeg|webp|gif|mp4|mp3|wav|pdf)$/i, /(^|\/)connection\.(vault\.json|key)$/i, /(^|\/)sync-base\.(vault\.json|key)$/i];
const FORBIDDEN_SECRET_KEYS = new Set(['oauth', 'accessToken', 'refreshToken', 'idToken', 'sessionToken', 'cookie', 'cookies', 'accountId', 'privateKey', 'clientSecret']);
const PROVIDER_FILES = ['models.json', 'providers.json', 'provider-catalog.json', 'added-models.yaml', 'providers.yaml'];
const SETTINGS_FILES = ['config.json', 'settings.json', 'preferences.json', 'config.yaml', 'settings.yaml'];

// 校验相对路径安全，防止路径穿越和非法字符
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

function isForbiddenFile(relPath) {
  return FORBIDDEN_FILE_PATTERNS.some((re) => re.test(relPath));
}

function resolveInside(rootDir, relPath) {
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

async function pathExists(targetPath) {
  try {
    await lstat(targetPath);
    return true;
  } catch {
    return false;
  }
}

// 递归剥离 OAuth/会话敏感字段，保留普通配置与允许的 API Key
export function stripOAuthSecrets(value, {keepApiKey = false} = {}) {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripOAuthSecrets(item, {keepApiKey}));
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (FORBIDDEN_SECRET_KEYS.has(k)) {
      continue;
    }
    if (!keepApiKey && (k === 'apiKey' || k === 'api_key')) {
      continue;
    }
    out[k] = stripOAuthSecrets(v, {keepApiKey});
  }
  return out;
}

// 解析 OpenHanako 宿主数据目录（HANA_HOME）
export async function resolveHostHome({hostHome, dataDir, env = process.env} = {}) {
  if (typeof hostHome === 'string' && hostHome.trim()) {
    const resolved = resolve(hostHome.trim());
    return {path: resolved, source: 'explicit', exists: await pathExists(resolved)};
  }
  if (typeof env?.HANA_HOME === 'string' && env.HANA_HOME.trim()) {
    const resolved = resolve(env.HANA_HOME.trim());
    return {path: resolved, source: 'env:HANA_HOME', exists: await pathExists(resolved)};
  }
  if (typeof dataDir === 'string' && dataDir.trim()) {
    let cur = resolve(dataDir.trim());
    for (let depth = 0; depth < 6; depth++) {
      const parent = dirname(cur);
      if (parent === cur) {
        break;
      }
      cur = parent;
      for (const marker of HOST_MARKERS) {
        if (await pathExists(join(cur, marker))) {
          return {path: cur, source: 'derived:dataDir', exists: true};
        }
      }
    }
  }
  const fallback = join(homedir(), '.hanako');
  return {path: fallback, source: 'default:~/.hanako', exists: await pathExists(fallback)};
}

async function readSafeTextFile(fullPath) {
  const info = await lstat(fullPath);
  if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_FILE_BYTES) {
    return null;
  }
  const buf = await readFile(fullPath);
  if (buf.includes(0)) {
    return null;
  }
  return {content: buf.toString('utf8'), updatedAt: info.mtime.toISOString(), size: info.size};
}

async function atomicWriteText(fullPath, content) {
  await mkdir(dirname(fullPath), {recursive: true});
  const tmp = fullPath + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(tmp, content, {encoding: 'utf8', flag: 'wx'});
    await rename(tmp, fullPath);
  } finally {
    await rm(tmp, {force: true}).catch(() => {});
  }
}

// 递归读取子目录下的受控文本文件
async function readDirectoryFiles(rootDir, {excludeSubdirs = new Set(), maxDepth = 4} = {}) {
  const files = {};
  let count = 0;
  async function walk(dir, prefix, depth) {
    if (depth > maxDepth || count >= MAX_DOMAIN_FILES) {
      return;
    }
    let entries;
    try {
      entries = await readdir(dir, {withFileTypes: true});
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (count >= MAX_DOMAIN_FILES) {
        break;
      }
      if (entry.isSymbolicLink()) {
        continue;
      }
      const rel = prefix ? prefix + '/' + entry.name : entry.name;
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name) || excludeSubdirs.has(entry.name)) {
          continue;
        }
        await walk(join(dir, entry.name), rel, depth + 1);
      } else if (entry.isFile()) {
        if (isForbiddenFile(rel)) {
          continue;
        }
        const ext = extname(entry.name).toLowerCase();
        if (ext && !TEXT_EXTS.has(ext)) {
          continue;
        }
        const safe = normalizeRelPath(rel);
        if (!safe) {
          continue;
        }
        const read = await readSafeTextFile(join(dir, entry.name));
        if (read !== null) {
          files[safe] = read.content;
          count++;
        }
      }
    }
  }
  await walk(rootDir, '', 0);
  return files;
}

// 写入前自动在扩展私有目录留存回滚备份，最多保留最近 5 份
async function backupFileBeforeWrite(hostHome, relPath, backupRoot) {
  if (!backupRoot) {
    return;
  }
  const {full} = resolveInside(hostHome, relPath);
  if (!(await pathExists(full))) {
    return;
  }
  const info = await lstat(full);
  if (!info.isFile() || info.isSymbolicLink()) {
    return;
  }
  const dest = resolveInside(backupRoot, relPath).full;
  await mkdir(dirname(dest), {recursive: true});
  await writeFile(dest, await readFile(full));
}

async function pruneOldBackups(dataDir) {
  if (!dataDir) {
    return;
  }
  const base = join(dataDir, 'restore-backups');
  let dirs;
  try {
    dirs = await readdir(base);
  } catch {
    return;
  }
  dirs.sort();
  while (dirs.length > 5) {
    const oldest = dirs.shift();
    await rm(join(base, oldest), {recursive: true, force: true}).catch(() => {});
  }
}

// 规范化单个模型完整参数对象，保留所有非敏感字段
export function sanitizeModelSpec(model) {
  if (!model || typeof model !== 'object' || Array.isArray(model)) {
    return null;
  }
  const id = typeof model.id === 'string' && model.id.trim() ? model.id.trim() : '';
  if (!id || id.length > 512) {
    return null;
  }
  const cleaned = stripOAuthSecrets(model, {keepApiKey: false});
  const out = {id};
  for (const [k, v] of Object.entries(cleaned)) {
    if (k === 'id' || v === undefined) {
      continue;
    }
    if (k === 'headers' && v && typeof v === 'object') {
      const safeHeaders = {};
      for (const [hk, hv] of Object.entries(v)) {
        if (!/authorization|cookie|token|api[-_]?key|secret/i.test(hk) && typeof hv === 'string') {
          safeHeaders[hk] = hv;
        }
      }
      if (Object.keys(safeHeaders).length > 0) {
        out.headers = safeHeaders;
      }
      continue;
    }
    out[k] = v;
  }
  return out;
}

// 从宿主 models.json / providers.json 读取供应商额外参数与完整模型定义
export async function readHostProviderFiles(hostHome, {includeKeys = []} = {}) {
  const providersMap = new Map();
  const rawFiles = {};
  const includeSet = new Set(includeKeys);
  if (!hostHome || !(await pathExists(hostHome))) {
    return {providersMap, rawFiles};
  }
  for (const fileName of PROVIDER_FILES) {
    const full = join(hostHome, fileName);
    if (!(await pathExists(full))) {
      continue;
    }
    const read = await readSafeTextFile(full);
    if (!read) {
      continue;
    }
    if (fileName.endsWith('.json')) {
      let parsed;
      try {
        parsed = JSON.parse(read.content);
      } catch {
        continue;
      }
      const list = extractProvidersFromJson(parsed);
      for (const item of list) {
        const existing = providersMap.get(item.id) || {id: item.id, models: [], modelSpecs: {}, baseUrl: '', api: '', extra: {}};
        if (item.baseUrl && !existing.baseUrl) {
          existing.baseUrl = item.baseUrl;
        }
        if (item.api && !existing.api) {
          existing.api = item.api;
        }
        if (includeSet.has(item.id) && item.apiKey && !item.isOAuth) {
          existing.apiKey = item.apiKey;
        }
        if (item.extra && Object.keys(item.extra).length > 0) {
          existing.extra = {...existing.extra, ...item.extra};
        }
        for (const [mid, spec] of Object.entries(item.modelSpecs || {})) {
          existing.modelSpecs[mid] = {...(existing.modelSpecs[mid] || {}), ...spec};
          if (!existing.models.includes(mid)) {
            existing.models.push(mid);
          }
        }
        providersMap.set(item.id, existing);
      }
    } else {
      rawFiles[fileName] = read.content;
    }
  }
  return {providersMap, rawFiles};
}

function extractProvidersFromJson(parsed) {
  const result = [];
  if (!parsed || typeof parsed !== 'object') {
    return result;
  }
  const source = parsed.providers && typeof parsed.providers === 'object' ? parsed.providers : parsed;
  const entries = Array.isArray(source)
    ? source.filter((x) => x && typeof x.id === 'string').map((x) => [x.id, x])
    : Object.entries(source).filter(([k, v]) => typeof k === 'string' && v && typeof v === 'object' && !Array.isArray(v));
  for (const [id, raw] of entries) {
    if (!id || id.length > 256) {
      continue;
    }
    const isOAuth = Boolean(raw.oauth || raw.accessToken || raw.refreshToken || raw.accountId || /oauth|codex/i.test(id));
    const modelSpecs = {};
    if (Array.isArray(raw.models)) {
      for (const m of raw.models) {
        if (typeof m === 'string' && m.trim()) {
          modelSpecs[m.trim()] = {id: m.trim(), provider: id};
        } else {
          const spec = sanitizeModelSpec(m);
          if (spec) {
            modelSpecs[spec.id] = {...spec, provider: spec.provider || id};
          }
        }
      }
    }
    const extra = {};
    for (const [k, v] of Object.entries(stripOAuthSecrets(raw, {keepApiKey: false}))) {
      if (['id', 'models', 'baseUrl', 'baseURL', 'api', 'apiType', 'apiKey'].includes(k)) {
        continue;
      }
      extra[k] = v;
    }
    result.push({
      id,
      baseUrl: typeof raw.baseUrl === 'string' ? raw.baseUrl : (typeof raw.baseURL === 'string' ? raw.baseURL : ''),
      api: typeof raw.api === 'string' ? raw.api : (typeof raw.apiType === 'string' ? raw.apiType : ''),
      apiKey: typeof raw.apiKey === 'string' ? raw.apiKey : undefined,
      isOAuth,
      modelSpecs,
      extra,
    });
  }
  return result;
}

// 从宿主目录与 SDK 采集全量非模型域数据
export async function collectHostDomains(ctx, hostHome, domains = SYNC_DOMAINS) {
  const domainSet = new Set(domains);
  const collected = {
    agents: [],
    roles: [],
    settings: {},
    skills: [],
    extensions: [],
    sessions: [],
  };
  const homeExists = Boolean(hostHome) && (await pathExists(hostHome));

  if (domainSet.has('agents')) {
    collected.agents = await collectAgentsDomain(ctx, hostHome, homeExists);
  }
  if (domainSet.has('roles')) {
    collected.roles = await collectRolesDomain(ctx, hostHome, homeExists);
  }
  if (domainSet.has('settings') && homeExists) {
    collected.settings = await collectSettingsDomain(hostHome);
  }
  if (domainSet.has('skills') && homeExists) {
    collected.skills = await collectSkillsDomain(hostHome);
  }
  if (domainSet.has('extensions') && homeExists) {
    collected.extensions = await collectExtensionsDomain(hostHome);
  }
  if (domainSet.has('sessions')) {
    collected.sessions = await collectSessionsDomain(ctx, hostHome, homeExists);
  }
  return collected;
}

async function collectAgentsDomain(ctx, hostHome, homeExists) {
  const map = new Map();
  if (homeExists) {
    const dir = join(hostHome, 'agents');
    let entries = [];
    try {
      entries = await readdir(dir, {withFileTypes: true});
    } catch {
      entries = [];
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || IGNORED_DIRS.has(entry.name)) {
        continue;
      }
      const files = await readDirectoryFiles(join(dir, entry.name), {maxDepth: 3});
      map.set(entry.name, {id: entry.name, profile: null, config: null, files});
    }
  }
  if (typeof ctx?.agents?.list === 'function') {
    try {
      const res = await ctx.agents.list({});
      const list = Array.isArray(res?.agents) ? res.agents : (Array.isArray(res) ? res : []);
      for (const item of list) {
        const id = typeof item?.id === 'string' ? item.id : '';
        if (!id) {
          continue;
        }
        const entry = map.get(id) || {id, profile: null, config: null, files: {}};
        entry.profile = stripOAuthSecrets(item, {keepApiKey: false});
        if (typeof ctx.agents.config === 'function') {
          try {
            const cfg = await ctx.agents.config({agentId: id});
            if (cfg && typeof cfg === 'object') {
              entry.config = stripOAuthSecrets(cfg, {keepApiKey: false});
            }
          } catch {
            // 忽略单个助手配置读取失败，保留已有文件快照
          }
        }
        map.set(id, entry);
      }
    } catch {
      // SDK 权限未授予时回退到宿主目录文件
    }
  }
  return [...map.values()].sort((a, b) => a.id.localeCompare(b.id));
}

async function collectRolesDomain(ctx, hostHome, homeExists) {
  const map = new Map();
  if (homeExists) {
    const dir = join(hostHome, 'roles');
    let entries = [];
    try {
      entries = await readdir(dir, {withFileTypes: true});
    } catch {
      entries = [];
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue;
      }
      if (entry.isDirectory() && !IGNORED_DIRS.has(entry.name)) {
        const files = await readDirectoryFiles(join(dir, entry.name), {maxDepth: 3});
        map.set(entry.name, {id: entry.name, definition: null, files});
      } else if (entry.isFile() && !isForbiddenFile(entry.name)) {
        const read = await readSafeTextFile(join(dir, entry.name));
        if (read) {
          const id = entry.name.replace(/\.[^.]+$/, '');
          map.set(id, {id, definition: null, files: {[entry.name]: read.content}});
        }
      }
    }
  }
  if (typeof ctx?.roles?.list === 'function') {
    try {
      const res = await ctx.roles.list({});
      const list = Array.isArray(res?.roles) ? res.roles : (Array.isArray(res) ? res : []);
      for (const item of list) {
        const id = typeof item?.id === 'string' ? item.id : '';
        if (!id) {
          continue;
        }
        const entry = map.get(id) || {id, definition: null, files: {}};
        let detail = item;
        if (typeof ctx.roles.get === 'function') {
          try {
            const fetched = await ctx.roles.get({roleId: id});
            if (fetched && typeof fetched === 'object') {
              detail = fetched;
            }
          } catch {
            // 回退到列表摘要
          }
        }
        entry.definition = stripOAuthSecrets(detail, {keepApiKey: false});
        map.set(id, entry);
      }
    } catch {
      // SDK 权限未授予时保留文件快照
    }
  }
  return [...map.values()].sort((a, b) => a.id.localeCompare(b.id));
}

async function collectSettingsDomain(hostHome) {
  const settings = {};
  for (const fileName of SETTINGS_FILES) {
    const full = join(hostHome, fileName);
    if (!(await pathExists(full))) {
      continue;
    }
    const read = await readSafeTextFile(full);
    if (!read) {
      continue;
    }
    if (fileName.endsWith('.json')) {
      try {
        settings[fileName] = {format: 'json', data: stripOAuthSecrets(JSON.parse(read.content), {keepApiKey: false})};
      } catch {
        settings[fileName] = {format: 'text', content: read.content};
      }
    } else {
      settings[fileName] = {format: 'text', content: read.content};
    }
  }
  return settings;
}

async function collectSkillsDomain(hostHome) {
  const dir = join(hostHome, 'skills');
  let entries = [];
  try {
    entries = await readdir(dir, {withFileTypes: true});
  } catch {
    return [];
  }
  const skills = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || IGNORED_DIRS.has(entry.name)) {
      continue;
    }
    const files = await readDirectoryFiles(join(dir, entry.name), {maxDepth: 4});
    if (Object.keys(files).length > 0) {
      skills.push({id: entry.name, files});
    }
  }
  return skills.sort((a, b) => a.id.localeCompare(b.id));
}

async function collectExtensionsDomain(hostHome) {
  const map = new Map();
  for (const rootName of ['plugins', 'apps']) {
    const dir = join(hostHome, rootName);
    let entries = [];
    try {
      entries = await readdir(dir, {withFileTypes: true});
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink() || entry.name === 'hanako-sync') {
        continue;
      }
      if (entry.isDirectory() && !IGNORED_DIRS.has(entry.name)) {
        const manifestRead = await readSafeTextFile(join(dir, entry.name, 'manifest.json')).catch(() => null);
        let manifest = null;
        if (manifestRead) {
          try {
            const parsed = JSON.parse(manifestRead.content);
            manifest = {id: parsed.id || entry.name, name: parsed.name || entry.name, version: parsed.version || ''};
          } catch {
            manifest = {id: entry.name};
          }
        }
        const id = manifest?.id || entry.name;
        const cur = map.get(id) || {id, source: rootName, manifest, config: null, files: {}};
        cur.manifest = manifest || cur.manifest;
        map.set(id, cur);
      }
    }
  }
  for (const dataRoot of ['plugin-data', 'app-data']) {
    const dir = join(hostHome, dataRoot);
    let entries = [];
    try {
      entries = await readdir(dir, {withFileTypes: true});
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name === 'hanako-sync' || IGNORED_DIRS.has(entry.name)) {
        continue;
      }
      const files = await readDirectoryFiles(join(dir, entry.name), {maxDepth: 2});
      const safeFiles = {};
      for (const [k, v] of Object.entries(files)) {
        if (k.endsWith('.json')) {
          try {
            safeFiles[k] = JSON.stringify(stripOAuthSecrets(JSON.parse(v), {keepApiKey: false}), null, 2);
          } catch {
            safeFiles[k] = v;
          }
        } else {
          safeFiles[k] = v;
        }
      }
      if (Object.keys(safeFiles).length > 0) {
        const cur = map.get(entry.name) || {id: entry.name, source: dataRoot, manifest: null, config: null, files: {}};
        cur.dataRoot = dataRoot;
        cur.files = {...cur.files, ...safeFiles};
        map.set(entry.name, cur);
      }
    }
  }
  return [...map.values()].sort((a, b) => a.id.localeCompare(b.id));
}

async function collectSessionsDomain(ctx, hostHome, homeExists) {
  const map = new Map();
  if (homeExists) {
    const dir = join(hostHome, 'sessions');
    let entries = [];
    try {
      entries = await readdir(dir, {withFileTypes: true});
    } catch {
      entries = [];
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue;
      }
      if (entry.isDirectory() && !IGNORED_DIRS.has(entry.name)) {
        const files = await readDirectoryFiles(join(dir, entry.name), {maxDepth: 2});
        if (Object.keys(files).length > 0) {
          map.set(entry.name, {id: entry.name, meta: null, messages: [], files});
        }
      } else if (entry.isFile() && !isForbiddenFile(entry.name) && /\.(json|jsonl)$/i.test(entry.name)) {
        const read = await readSafeTextFile(join(dir, entry.name));
        if (read) {
          const id = entry.name.replace(/\.[^.]+$/, '');
          map.set(id, {id, meta: null, messages: [], files: {[entry.name]: read.content}});
        }
      }
    }
  }
  if (typeof ctx?.sessions?.list === 'function') {
    try {
      const res = await ctx.sessions.list({});
      const list = Array.isArray(res?.sessions) ? res.sessions : (Array.isArray(res) ? res : []);
      for (const item of list.slice(0, 200)) {
        const id = typeof item?.id === 'string' ? item.id : '';
        if (!id) {
          continue;
        }
        const entry = map.get(id) || {id, meta: null, messages: [], files: {}};
        entry.meta = stripOAuthSecrets(item, {keepApiKey: false});
        if (typeof ctx.sessions.history === 'function') {
          try {
            const hist = await ctx.sessions.history({sessionId: id});
            const msgs = Array.isArray(hist?.messages) ? hist.messages : (Array.isArray(hist?.entries) ? hist.entries : (Array.isArray(hist) ? hist : []));
            entry.messages = msgs.map((m) => stripOAuthSecrets(m, {keepApiKey: false}));
          } catch {
            // 保留文件级记录
          }
        }
        map.set(id, entry);
      }
    } catch {
      // SDK 权限未授予时回退到宿主文件
    }
  }
  return [...map.values()].sort((a, b) => a.id.localeCompare(b.id));
}

// 将快照自动写回宿主（模型配置/凭据、助手、角色、全局设置、Skills、扩展、聊天记录）
export async function applySnapshotToHost(ctx, snapshot, {hostHome, dataDir, domains = SYNC_DOMAINS, includeKeys = true, replace = false} = {}) {
  const resolved = await resolveHostHome({hostHome, dataDir});
  const targetHome = resolved.path;
  await mkdir(targetHome, {recursive: true});

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupRoot = dataDir ? join(dataDir, 'restore-backups', stamp) : null;
  const domainSet = new Set(domains);
  const report = {
    hostHome: targetHome,
    backupDir: backupRoot,
    applied: {providers: 0, models: 0, agents: 0, roles: 0, settings: 0, skills: 0, extensions: 0, sessions: 0},
    filesWritten: [],
    sdkApplied: [],
    warnings: [],
    restartRecommended: false,
  };

  async function writeHostFile(relPath, content) {
    const {safe, full} = resolveInside(targetHome, relPath);
    if (isForbiddenFile(safe)) {
      report.warnings.push('已跳过受保护文件：' + safe);
      return false;
    }
    await backupFileBeforeWrite(targetHome, safe, backupRoot);
    await atomicWriteText(full, content);
    report.filesWritten.push(safe);
    return true;
  }

  // 1. 模型与供应商配置自动写回宿主
  if (domainSet.has('providers') && Array.isArray(snapshot.providers)) {
    const modelFilePath = join(targetHome, 'models.json');
    let existing = {};
    if (await pathExists(modelFilePath)) {
      const read = await readSafeTextFile(modelFilePath);
      if (read) {
        try {
          existing = JSON.parse(read.content);
        } catch {
          existing = {};
        }
      }
    }
    const existingProviders = !replace && existing && typeof existing.providers === 'object' && !Array.isArray(existing.providers)
      ? {...existing.providers}
      : {};
    for (const p of snapshot.providers) {
      const prev = existingProviders[p.id] && typeof existingProviders[p.id] === 'object' ? existingProviders[p.id] : {};
      const next = {...prev, ...(p.extra || {})};
      if (p.baseUrl) {
        next.baseUrl = p.baseUrl;
      }
      if (p.api) {
        next.api = p.api;
      }
      if (includeKeys && p.apiKey && !/oauth|codex/i.test(p.id)) {
        next.apiKey = p.apiKey;
      }
      const specs = p.modelSpecs && typeof p.modelSpecs === 'object' ? p.modelSpecs : {};
      const modelIds = [...new Set([...(p.models || []), ...Object.keys(specs)])].sort();
      next.models = modelIds.map((mid) => {
        const spec = specs[mid];
        return spec && typeof spec === 'object' ? {...spec, id: mid} : {id: mid};
      });
      existingProviders[p.id] = next;
      report.applied.providers++;
      report.applied.models += modelIds.length;
    }
    const nextDoc = {...existing, providers: existingProviders};
    await writeHostFile('models.json', JSON.stringify(nextDoc, null, 2) + '\n');
    if (snapshot.providerFiles && typeof snapshot.providerFiles === 'object') {
      for (const [fileName, content] of Object.entries(snapshot.providerFiles)) {
        if (PROVIDER_FILES.includes(fileName) && typeof content === 'string') {
          await writeHostFile(fileName, content);
        }
      }
    }
    report.restartRecommended = true;
  }

  // 2. 助手（Agents）自动写回
  if (domainSet.has('agents') && Array.isArray(snapshot.agents)) {
    for (const agent of snapshot.agents) {
      if (!agent?.id || !normalizeRelPath(agent.id)) {
        continue;
      }
      if (agent.files && typeof agent.files === 'object') {
        for (const [rel, content] of Object.entries(agent.files)) {
          if (typeof content === 'string') {
            await writeHostFile('agents/' + agent.id + '/' + rel, content);
          }
        }
      }
      if (agent.config && typeof ctx?.agents?.updateConfig === 'function') {
        try {
          await ctx.agents.updateConfig({agentId: agent.id, config: agent.config});
          report.sdkApplied.push('agent:update-config:' + agent.id);
        } catch {
          // 宿主文件已写回，忽略实时 SDK 失败
        }
      }
      report.applied.agents++;
    }
  }

  // 3. 角色（Roles）自动写回
  if (domainSet.has('roles') && Array.isArray(snapshot.roles)) {
    for (const role of snapshot.roles) {
      if (!role?.id || !normalizeRelPath(role.id)) {
        continue;
      }
      const files = role.files && typeof role.files === 'object' ? role.files : {};
      const entries = Object.entries(files);
      if (entries.length > 0) {
        for (const [rel, content] of Object.entries(files)) {
          if (typeof content === 'string') {
            const target = entries.length === 1 && !rel.includes('/') && rel.startsWith(role.id + '.')
              ? 'roles/' + rel
              : 'roles/' + role.id + '/' + rel;
            await writeHostFile(target, content);
          }
        }
      } else if (role.definition && typeof role.definition === 'object') {
        await writeHostFile('roles/' + role.id + '.json', JSON.stringify(role.definition, null, 2) + '\n');
      }
      report.applied.roles++;
    }
  }

  // 4. 全局设置（Settings）自动写回
  if (domainSet.has('settings') && snapshot.settings && typeof snapshot.settings === 'object') {
    for (const [fileName, entry] of Object.entries(snapshot.settings)) {
      if (!SETTINGS_FILES.includes(fileName) || !entry || typeof entry !== 'object') {
        continue;
      }
      if (entry.format === 'json' && entry.data && typeof entry.data === 'object') {
        await writeHostFile(fileName, JSON.stringify(entry.data, null, 2) + '\n');
        report.applied.settings++;
      } else if (entry.format === 'text' && typeof entry.content === 'string') {
        await writeHostFile(fileName, entry.content);
        report.applied.settings++;
      }
    }
    if (report.applied.settings > 0) {
      report.restartRecommended = true;
    }
  }

  // 5. Skills 自动写回
  if (domainSet.has('skills') && Array.isArray(snapshot.skills)) {
    for (const skill of snapshot.skills) {
      if (!skill?.id || !normalizeRelPath(skill.id) || !skill.files || typeof skill.files !== 'object') {
        continue;
      }
      for (const [rel, content] of Object.entries(skill.files)) {
        if (typeof content === 'string') {
          await writeHostFile('skills/' + skill.id + '/' + rel, content);
        }
      }
      report.applied.skills++;
    }
  }

  // 6. 扩展配置（Extensions）自动写回（仅写配置数据，不覆盖 hanako-sync 自身密库）
  if (domainSet.has('extensions') && Array.isArray(snapshot.extensions)) {
    for (const ext of snapshot.extensions) {
      if (!ext?.id || ext.id === 'hanako-sync' || !normalizeRelPath(ext.id)) {
        continue;
      }
      const dataRoot = ext.dataRoot === 'app-data' ? 'app-data' : 'plugin-data';
      if (ext.files && typeof ext.files === 'object') {
        for (const [rel, content] of Object.entries(ext.files)) {
          if (typeof content === 'string') {
            await writeHostFile(dataRoot + '/' + ext.id + '/' + rel, content);
          }
        }
      }
      report.applied.extensions++;
    }
  }

  // 7. 聊天记录（Sessions）自动写回
  if (domainSet.has('sessions') && Array.isArray(snapshot.sessions)) {
    for (const session of snapshot.sessions) {
      if (!session?.id || !normalizeRelPath(session.id)) {
        continue;
      }
      const files = session.files && typeof session.files === 'object' ? session.files : {};
      const entries = Object.entries(files);
      if (entries.length > 0) {
        for (const [rel, content] of entries) {
          if (typeof content === 'string') {
            const target = entries.length === 1 && !rel.includes('/') && rel.startsWith(session.id + '.')
              ? 'sessions/' + rel
              : 'sessions/' + session.id + '/' + rel;
            await writeHostFile(target, content);
          }
        }
      } else if ((Array.isArray(session.messages) && session.messages.length > 0) || session.meta) {
        const doc = {id: session.id, meta: session.meta || {}, messages: session.messages || []};
        await writeHostFile('sessions/' + session.id + '/session.json', JSON.stringify(doc, null, 2) + '\n');
      }
      report.applied.sessions++;
    }
  }

  await pruneOldBackups(dataDir);
  return report;
}

// 只读探测宿主目录与各数据域状态（用于自检，不读取凭据）
export async function inspectHostStatus({hostHome, dataDir} = {}) {
  const resolved = await resolveHostHome({hostHome, dataDir});
  const domains = {};
  for (const name of ['models.json', 'providers.json', 'config.json', 'settings.json', 'agents', 'roles', 'skills', 'plugins', 'apps', 'sessions']) {
    domains[name] = resolved.exists ? await pathExists(join(resolved.path, name)) : false;
  }
  return {hostHome: resolved.path, source: resolved.source, exists: resolved.exists, domains};
}
