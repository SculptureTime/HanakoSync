import {createHash,randomBytes} from 'node:crypto';
import {lstat,mkdir,readdir,readFile,rename,rm,stat,writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {sanitizePortableExtensionRecord,sanitizePortablePreferences} from '../lib/host/adapter.js';

const SEALED_PREFIX = 'HANA-SECRET-';
const SUPPORTED_CATALOG_VERSIONS = new Set([1, 2]);
const MAX_AVATAR_BYTES = 2 * 1024 * 1024;
const MAX_TEXT_BYTES = 1024 * 1024;
const AGENT_TEXT_FILES = ['config.yaml', 'identity.md', 'AGENTS.md', 'AGENTS.public.md', 'description.md', 'pinned.md', 'pinned-memory.json'];
const FORBIDDEN_SECRET_FILE_RE = /(^\.api_key$|^\.env(\..+)?$|\.key$|\.pem$|^credentials(\..+)?$|^auth\.json$)/i;
const FORBIDDEN_HOST_PREFIXES = ['security/', 'auth.json', 'data-epoch.json', 'node-key.json', 'server-node.json', 'server-info.json', 'extensions/installs.json'];

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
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

// 按官方 shared/data-home-pointer.cjs 规则解析真实 HANA_HOME（环境变量 > locators 指针 > 默认 ~/.hanako）
async function resolveOfficialDataHome(explicitHostHome) {
  if (typeof explicitHostHome === 'string' && explicitHostHome.trim()) {
    return {hostHome: resolve(explicitHostHome.trim()), source: 'explicit', pointerPath: null};
  }
  const envHome = process.env.HANA_HOME || process.env.HANAKO_HOME || '';
  if (envHome.trim()) {
    return {hostHome: resolve(envHome.trim()), source: 'env', pointerPath: null};
  }
  const baseHome = homedir();
  const locatorDirs = [];
  if (process.platform === 'win32') {
    const localAppData = (process.env.LOCALAPPDATA || '').trim() || join(baseHome, 'AppData', 'Local');
    locatorDirs.push(join(localAppData, 'HanaAgent', 'locators'));
  } else if (process.platform === 'darwin') {
    locatorDirs.push(join(baseHome, 'Library', 'Application Support', 'HanaAgent', 'locators'));
  } else {
    const stateRoot = (process.env.XDG_STATE_HOME || '').trim() || (process.env.XDG_CONFIG_HOME || '').trim() || join(baseHome, '.local', 'state');
    locatorDirs.push(join(stateRoot, 'HanaAgent', 'locators'));
  }
  for (const dir of locatorDirs) {
    let entries;
    try {
      entries = await readdir(dir, {withFileTypes: true});
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) {
        continue;
      }
      const pointerPath = join(dir, entry.name);
      try {
        const raw = await readFile(pointerPath, 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && parsed.version === 1 && typeof parsed.homeDir === 'string' && parsed.homeDir.trim()) {
          const resolvedHome = resolve(parsed.homeDir.trim());
          const st = await lstat(resolvedHome);
          if (st.isDirectory()) {
            return {hostHome: resolvedHome, source: 'locator-pointer', pointerPath};
          }
        }
      } catch {
        continue;
      }
    }
  }
  return {hostHome: resolve(join(baseHome, '.hanako')), source: 'default', pointerPath: null};
}

// 仅检查 provider-catalog.json 的格式元信息与封存状态，绝不读取或输出任何凭据正文
async function inspectProviderCatalogHeader(hostHome) {
  const catalogPath = join(hostHome, 'provider-catalog.json');
  let raw;
  try {
    raw = await readFile(catalogPath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return {exists: false, sealed: false, catalogVersion: null, providerCount: 0, error: null};
    }
    return {exists: false, sealed: false, catalogVersion: null, providerCount: 0, error: error?.code || 'READ_FAILED'};
  }
  const trimmed = raw.trimStart();
  if (trimmed.startsWith(SEALED_PREFIX)) {
    return {exists: true, sealed: true, catalogVersion: null, providerCount: 0, bytes: Buffer.byteLength(raw, 'utf8'), error: null};
  }
  try {
    const parsed = JSON.parse(raw);
    const providers = parsed && typeof parsed.providers === 'object' && !Array.isArray(parsed.providers) ? parsed.providers : {};
    const catalogVersion = typeof parsed?.catalogVersion === 'number' ? parsed.catalogVersion : null;
    return {
      exists: true,
      sealed: false,
      catalogVersion,
      providerCount: Object.keys(providers).length,
      bytes: Buffer.byteLength(raw, 'utf8'),
      error: null,
    };
  } catch {
    return {exists: true, sealed: false, catalogVersion: null, providerCount: 0, bytes: Buffer.byteLength(raw, 'utf8'), error: 'INVALID_JSON'};
  }
}

// 解析单条 provider-catalog.json 供应商记录，兼容 catalogVersion 1/2 的 snake_case 与 camelCase 字段
function normalizeCatalogProvider(id, rawEntry, includeKeySet) {
  const entry = rawEntry && typeof rawEntry === 'object' && !Array.isArray(rawEntry) ? rawEntry : {};
  const isOAuth = /oauth|codex/i.test(id) || entry.authType === 'oauth';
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
        const spec = {...m};
        delete spec.id;
        if (Object.keys(spec).length > 0) {
          modelSpecs[mid] = spec;
        }
      }
    }
  }
  const extra = {};
  for (const [k, v] of Object.entries(entry)) {
    if (['base_url', 'baseUrl', 'api_key', 'apiKey', 'api', 'models'].includes(k)) {
      continue;
    }
    extra[k] = v;
  }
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

// 递归读取非敏感文本文件目录（用于 Skills）
async function collectSkillFiles(dir, relPrefix = '', depth = 0, out = {}) {
  if (depth > 4) {
    return out;
  }
  const entries = await readdir(dir, {withFileTypes: true});
  for (const entry of entries) {
    if (entry.isSymbolicLink() || entry.name === '.git' || entry.name === 'node_modules' || entry.name === '.DS_Store') {
      continue;
    }
    if (FORBIDDEN_SECRET_FILE_RE.test(entry.name)) {
      continue;
    }
    const full = join(dir, entry.name);
    const rel = relPrefix ? relPrefix + '/' + entry.name : entry.name;
    if (entry.isDirectory()) {
      await collectSkillFiles(full, rel, depth + 1, out);
    } else if (entry.isFile()) {
      const st = await stat(full);
      if (st.size <= MAX_TEXT_BYTES) {
        const buf = await readFile(full);
        if (!buf.includes(0)) {
          out[rel] = buf.toString('utf8');
        }
      }
    }
  }
  return out;
}

// P1 完整只读配置采集：严格遵守封存安全闸、OAuth 排除、plugin_private 排除及扩展清单过滤
async function handleCollect(req) {
  const resolved = await resolveOfficialDataHome(req.hostHome);
  const hostHome = resolved.hostHome;
  const domainSet = new Set(Array.isArray(req.domains) ? req.domains : ['providers', 'agents', 'settings', 'extensions']);
  const includeKeySet = new Set(Array.isArray(req.includeKeys) ? req.includeKeys : []);
  const fileHashes = {};
  const warnings = [];
  const domainStatus = {};
  const domainMeta = {};
  const result = {
    dataHome: resolved,
    providers: [],
    agents: [],
    settings: {},
    extensions: [],
    skills: [],
    fileHashes,
    warnings,
    domainStatus,
    domainMeta,
  };

  if (!(await pathExists(hostHome))) {
    throw new Error('宿主数据目录不存在：' + hostHome);
  }

  // 1. 供应商与模型（权威事实源：provider-catalog.json）
  if (domainSet.has('providers')) {
    const catalogPath = join(hostHome, 'provider-catalog.json');
    if (!(await pathExists(catalogPath))) {
      domainStatus.providers = 'complete';
      domainMeta.providers = {sourceMode: 'runtime-complete', effectMode: 'RESTART_REQUIRED', sealed: false, catalogVersion: null, configuredCount: 0};
    } else {
      const rawBuf = await readFile(catalogPath);
      const rawText = rawBuf.toString('utf8');
      fileHashes['provider-catalog.json'] = sha256(rawBuf);
      if (rawText.trimStart().startsWith(SEALED_PREFIX)) {
        domainStatus.providers = 'sealed';
        domainMeta.providers = {sourceMode: 'sealed-blocked', effectMode: 'RESTART_REQUIRED', sealed: true, catalogVersion: null, configuredCount: 0};
        warnings.push('provider-catalog.json 已启用 HANA-SECRET 封存，已拒绝离线解码，将回退使用官方 SDK 只读采集');
      } else {
        const parsed = JSON.parse(rawText);
        const cv = parsed?.catalogVersion;
        if (!SUPPORTED_CATALOG_VERSIONS.has(cv)) {
          throw new Error('不支持的 provider-catalog.json catalogVersion：' + String(cv));
        }
        const rawProviders = parsed.providers && typeof parsed.providers === 'object' && !Array.isArray(parsed.providers) ? parsed.providers : {};
        const list = [];
        for (const [id, entry] of Object.entries(rawProviders)) {
          list.push(normalizeCatalogProvider(id, entry, includeKeySet));
        }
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
          withKeyCount: list.filter((p) => p.hasApiKey).length,
        };
      }
    }
  }

  // 2. 普通用户助手完整配置（跳过 retired tombstone 与 plugin_private）
  if (domainSet.has('agents')) {
    const agentsDir = join(hostHome, 'agents');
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
        for (const fileName of AGENT_TEXT_FILES) {
          const full = join(aDir, fileName);
          if (!(await pathExists(full))) {
            continue;
          }
          const buf = await readFile(full);
          if (buf.length > MAX_TEXT_BYTES) {
            continue;
          }
          const text = buf.toString('utf8');
          if (fileName === 'config.yaml' && /visibility:\s*["']?plugin_private["']?/i.test(text)) {
            isPrivate = true;
            break;
          }
          files[fileName] = text;
          fileHashes['agents/' + entry.name + '/' + fileName] = sha256(buf);
        }
        if (isPrivate) {
          continue;
        }
        const avatars = {};
        const avatarsDir = join(aDir, 'avatars');
        if (await pathExists(avatarsDir)) {
          const avEntries = await readdir(avatarsDir, {withFileTypes: true});
          for (const av of avEntries) {
            if (!av.isFile() || av.isSymbolicLink() || !/\.(png|jpg|jpeg|webp|svg)$/i.test(av.name)) {
              continue;
            }
            const avPath = join(avatarsDir, av.name);
            const buf = await readFile(avPath);
            if (buf.length <= MAX_AVATAR_BYTES) {
              avatars[av.name] = buf.toString('base64');
              fileHashes['agents/' + entry.name + '/avatars/' + av.name] = sha256(buf);
            }
          }
        }
        if (Object.keys(files).length > 0 || Object.keys(avatars).length > 0) {
          agents.push({id: entry.name, visibility: 'user', files, avatars});
        }
      }
      agents.sort((a, b) => a.id.localeCompare(b.id));
      result.agents = agents;
    }
    domainStatus.agents = 'complete';
    domainMeta.agents = {sourceMode: 'runtime-complete', effectMode: 'RESTART_REQUIRED', count: result.agents.length};
  }

  // 3. 全局可移植设置（仅读取与白名单过滤，写回标记为 OFFLINE_REQUIRED）
  if (domainSet.has('settings')) {
    const prefPath = join(hostHome, 'user', 'preferences.json');
    if (await pathExists(prefPath)) {
      const buf = await readFile(prefPath);
      fileHashes['user/preferences.json'] = sha256(buf);
      const parsed = JSON.parse(buf.toString('utf8'));
      result.settings['preferences.json'] = {format: 'json', data: sanitizePortablePreferences(parsed)};
    }
    const userMdPath = join(hostHome, 'user', 'user.md');
    if (await pathExists(userMdPath)) {
      const buf = await readFile(userMdPath);
      if (buf.length <= MAX_TEXT_BYTES) {
        fileHashes['user/user.md'] = sha256(buf);
        result.settings['user.md'] = {format: 'text', content: buf.toString('utf8')};
      }
    }
    domainStatus.settings = 'complete';
    domainMeta.settings = {sourceMode: 'runtime-complete', effectMode: 'OFFLINE_REQUIRED'};
  }

  // 4. 扩展安装清单（仅读 extensions/installs.json 并经 sanitizePortableExtensionRecord 过滤，绝不扫描其他扩展私有数据目录）
  if (domainSet.has('extensions')) {
    const installsPath = join(hostHome, 'extensions', 'installs.json');
    if (await pathExists(installsPath)) {
      const buf = await readFile(installsPath);
      fileHashes['extensions/installs.json'] = sha256(buf);
      const parsed = JSON.parse(buf.toString('utf8'));
      const rawRecords = parsed?.records && typeof parsed.records === 'object' ? Object.values(parsed.records) : [];
      const items = [];
      for (const rec of rawRecords) {
        const clean = sanitizePortableExtensionRecord(rec);
        if (clean && clean.id !== 'hanako-sync') {
          items.push(clean);
        }
      }
      items.sort((a, b) => a.id.localeCompare(b.id));
      result.extensions = items;
    }
    domainStatus.extensions = 'complete';
    domainMeta.extensions = {sourceMode: 'runtime-complete', effectMode: 'UNSUPPORTED', count: result.extensions.length};
  }

  // 5. Skills（仅在显式勾选时采集，强制过滤 .api_key/.env/*.key）
  if (domainSet.has('skills')) {
    const skillsDir = join(hostHome, 'skills');
    if (await pathExists(skillsDir)) {
      const entries = await readdir(skillsDir, {withFileTypes: true});
      const items = [];
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.isSymbolicLink() || !isSafeRelSegment(entry.name)) {
          continue;
        }
        const files = await collectSkillFiles(join(skillsDir, entry.name));
        if (Object.keys(files).length > 0) {
          items.push({id: entry.name, files});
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

// 将快照供应商合并写回 provider-catalog.json（保持 catalogVersion 1/2 兼容，保留目标设备独有项与未授权本地 Key）
function mergeProviderCatalogPayload(existingObj, snapshotProviders, {includeKeys = true, replace = false} = {}) {
  const existingCatalogVersion = existingObj && typeof existingObj.catalogVersion === 'number' ? existingObj.catalogVersion : 2;
  if (!SUPPORTED_CATALOG_VERSIONS.has(existingCatalogVersion)) {
    throw new Error('目标 provider-catalog.json catalogVersion 不受支持：' + String(existingCatalogVersion));
  }
  const origProviders = existingObj?.providers && typeof existingObj.providers === 'object' && !Array.isArray(existingObj.providers) ? existingObj.providers : {};
  const nextProviders = replace ? {} : {...origProviders};

  for (const p of snapshotProviders || []) {
    if (!p?.id || /oauth|codex/i.test(p.id) || p.isOAuth) {
      continue;
    }
    const prev = origProviders[p.id] && typeof origProviders[p.id] === 'object' ? origProviders[p.id] : {};
    const merged = {...prev, ...(p.extra || {})};
    if (p.baseUrl) {
      merged.base_url = p.baseUrl;
    }
    if (p.api) {
      merged.api = p.api;
    }
    if (typeof p.enabled === 'boolean') {
      merged.enabled = p.enabled;
    }
    const prevKey = typeof prev.api_key === 'string' ? prev.api_key : (typeof prev.apiKey === 'string' ? prev.apiKey : '');
    if (includeKeys && typeof p.apiKey === 'string' && p.apiKey && !p.apiKey.startsWith(SEALED_PREFIX)) {
      merged.api_key = p.apiKey;
    } else if (prevKey) {
      merged.api_key = prevKey;
    }
    const specs = p.modelSpecs && typeof p.modelSpecs === 'object' ? p.modelSpecs : {};
    const ids = [...new Set([...(Array.isArray(p.models) ? p.models : []), ...Object.keys(specs)])].sort();
    if (ids.length > 0) {
      merged.models = ids.map((mid) => {
        const spec = specs[mid];
        return spec && typeof spec === 'object' && Object.keys(spec).length > 0 ? {id: mid, ...spec} : mid;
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

// P2 事务化写入：写前预检（封存/版本/哈希）→ 落盘备份与事务日志 → 原子写入 → 回读校验 → 失败全量回滚
async function handleApply(req) {
  const resolved = await resolveOfficialDataHome(req.hostHome);
  const hostHome = resolved.hostHome;
  const domains = Array.isArray(req.domains) ? req.domains : [];
  const snapshot = req.snapshot || {};
  const expectedHashes = req.expectedHashes && typeof req.expectedHashes === 'object' ? req.expectedHashes : {};
  const backupDir = resolve(String(req.backupDir || ''));
  const journalPath = resolve(String(req.journalPath || ''));
  if (!backupDir || !journalPath) {
    throw new Error('缺少事务 backupDir 或 journalPath');
  }

  const operations = [];
  const skipped = [];
  const appliedDomains = [];
  let restartRequired = false;

  // 1. 供应商（仅更新事实源 provider-catalog.json，不盲目写派生 models.json）
  if (domains.includes('providers') && Array.isArray(snapshot.providers)) {
    const catalogPath = join(hostHome, 'provider-catalog.json');
    let existingObj = null;
    if (await pathExists(catalogPath)) {
      const rawBuf = await readFile(catalogPath);
      const liveHash = sha256(rawBuf);
      if (expectedHashes['provider-catalog.json'] && expectedHashes['provider-catalog.json'] !== liveHash) {
        throw new Error('provider-catalog.json 在确认期间已被修改（哈希不一致），已中止写入');
      }
      const rawText = rawBuf.toString('utf8');
      if (rawText.trimStart().startsWith(SEALED_PREFIX)) {
        throw new Error('目标 provider-catalog.json 已启用 HANA-SECRET 封存，禁止在线覆盖或破拆');
      }
      existingObj = JSON.parse(rawText);
    }
    const nextObj = mergeProviderCatalogPayload(existingObj, snapshot.providers, {
      includeKeys: req.includeKeys !== false,
      replace: req.replace === true,
    });
    operations.push({
      relPath: 'provider-catalog.json',
      buf: Buffer.from(JSON.stringify(nextObj, null, 2) + '\n', 'utf8'),
      effectMode: 'RESTART_REQUIRED',
    });
    appliedDomains.push('providers');
    restartRequired = true;
  }

  // 2. 普通用户助手完整配置（config.yaml + 人格 Markdown + 头像，跳过 plugin_private）
  if (domains.includes('agents') && Array.isArray(snapshot.agents)) {
    for (const agent of snapshot.agents) {
      if (!agent?.id || !isSafeRelSegment(agent.id)) {
        continue;
      }
      const cfgText = agent.files?.['config.yaml'] || '';
      if (/visibility:\s*["']?plugin_private["']?/i.test(cfgText)) {
        skipped.push({domain: 'agents', id: agent.id, reason: '跳过 plugin_private 扩展私有助手'});
        continue;
      }
      if (agent.files && typeof agent.files === 'object') {
        for (const [fileName, content] of Object.entries(agent.files)) {
          if (!AGENT_TEXT_FILES.includes(fileName) || typeof content !== 'string') {
            continue;
          }
          const relPath = 'agents/' + agent.id + '/' + fileName;
          const full = join(hostHome, relPath);
          if (expectedHashes[relPath] && (await pathExists(full))) {
            const liveHash = sha256(await readFile(full));
            if (liveHash !== expectedHashes[relPath]) {
              throw new Error(relPath + ' 在确认期间已被修改，已中止写入');
            }
          }
          operations.push({relPath, buf: Buffer.from(content, 'utf8'), effectMode: 'RESTART_REQUIRED'});
        }
      }
      if (agent.avatars && typeof agent.avatars === 'object') {
        for (const [avName, b64] of Object.entries(agent.avatars)) {
          if (!isSafeRelSegment(avName) || !/\.(png|jpg|jpeg|webp|svg)$/i.test(avName) || typeof b64 !== 'string') {
            continue;
          }
          const buf = Buffer.from(b64, 'base64');
          if (buf.length > MAX_AVATAR_BYTES) {
            continue;
          }
          operations.push({relPath: 'agents/' + agent.id + '/avatars/' + avName, buf, effectMode: 'LIVE'});
        }
      }
    }
    if (operations.some((op) => op.relPath.startsWith('agents/'))) {
      appliedDomains.push('agents');
      restartRequired = true;
    }
  }

  // 3. 全局设置（OFFLINE_REQUIRED：首版仅支持读取/备份/对比，禁止在线写入以防被 PreferencesManager._cache 覆盖）
  if (domains.includes('settings')) {
    skipped.push({domain: 'settings', reason: 'OFFLINE_REQUIRED：user/preferences.json 存在宿主运行期整文件内存缓存覆盖风险，首版仅支持读取、备份和对比'});
  }

  // 4. 扩展清单（UNSUPPORTED：禁止直接覆盖 extensions/installs.json）
  if (domains.includes('extensions')) {
    skipped.push({domain: 'extensions', reason: 'UNSUPPORTED：extensions/installs.json 含本机安装批准记录，仅支持清单备份与对比'});
  }

  // 5. Skills（LIVE：宿主自带 fs.watch 热重载，过滤密钥文件）
  if (domains.includes('skills') && Array.isArray(snapshot.skills)) {
    for (const sk of snapshot.skills) {
      if (!sk?.id || !isSafeRelSegment(sk.id) || !sk.files || typeof sk.files !== 'object') {
        continue;
      }
      for (const [subRel, content] of Object.entries(sk.files)) {
        const cleanSub = String(subRel || '').replaceAll('\\', '/');
        const baseName = cleanSub.split('/').pop() || '';
        if (!cleanSub || cleanSub.includes('..') || FORBIDDEN_SECRET_FILE_RE.test(baseName) || typeof content !== 'string') {
          continue;
        }
        operations.push({relPath: 'skills/' + sk.id + '/' + cleanSub, buf: Buffer.from(content, 'utf8'), effectMode: 'LIVE'});
      }
    }
    if (operations.some((op) => op.relPath.startsWith('skills/'))) {
      appliedDomains.push('skills');
    }
  }

  for (const op of operations) {
    if (isForbiddenHostRel(op.relPath)) {
      throw new Error('拒绝写入受保护宿主路径：' + op.relPath);
    }
  }

  if (operations.length === 0) {
    return {
      ok: true,
      appliedDomains: [],
      writtenFiles: [],
      skipped,
      restartRequired: false,
      state: 'NOOP',
      dataHome: resolved,
    };
  }

  // 事务阶段 1：写入完整写前备份与持久化事务日志
  await mkdir(backupDir, {recursive: true});
  const backupManifest = {hostHome, createdAt: new Date().toISOString(), existing: [], absent: []};
  for (const op of operations) {
    const full = join(hostHome, op.relPath);
    if (await pathExists(full)) {
      const oldBuf = await readFile(full);
      const bakFile = join(backupDir, 'files', op.relPath);
      await atomicWriteBuffer(bakFile, oldBuf);
      backupManifest.existing.push({relPath: op.relPath, sha256: sha256(oldBuf)});
    } else {
      backupManifest.absent.push(op.relPath);
    }
  }
  await atomicWriteBuffer(join(backupDir, 'manifest.json'), Buffer.from(JSON.stringify(backupManifest, null, 2), 'utf8'));
  await atomicWriteBuffer(journalPath, Buffer.from(JSON.stringify({
    state: 'APPLYING',
    hostHome,
    backupDir,
    appliedDomains,
    startedAt: new Date().toISOString(),
  }, null, 2), 'utf8'));

  // 事务阶段 2：逐文件原子写入 + 回读哈希校验；任一失败立即全量回滚
  const written = [];
  const writtenHashes = {};
  try {
    for (let idx = 0; idx < operations.length; idx++) {
      const op = operations[idx];
      if (typeof req.failAtIndex === 'number' && req.failAtIndex === idx) {
        throw new Error('模拟第 ' + idx + ' 个文件写入失败');
      }
      const full = join(hostHome, op.relPath);
      const expectHash = sha256(op.buf);
      await atomicWriteBuffer(full, op.buf);
      const actualHash = sha256(await readFile(full));
      if (actualHash !== expectHash) {
        throw new Error('原子写入回读哈希不一致：' + op.relPath);
      }
      written.push(op.relPath);
      writtenHashes[op.relPath] = actualHash;
    }
  } catch (writeErr) {
    let rollbackVerified = true;
    for (const item of [...backupManifest.existing].reverse()) {
      try {
        const bakBuf = await readFile(join(backupDir, 'files', item.relPath));
        const target = join(hostHome, item.relPath);
        await atomicWriteBuffer(target, bakBuf);
        if (sha256(await readFile(target)) !== item.sha256) {
          rollbackVerified = false;
        }
      } catch {
        rollbackVerified = false;
      }
    }
    for (const rel of [...backupManifest.absent].reverse()) {
      try {
        await rm(join(hostHome, rel), {force: true});
        if (await pathExists(join(hostHome, rel))) {
          rollbackVerified = false;
        }
      } catch {
        rollbackVerified = false;
      }
    }
    const failState = rollbackVerified ? 'ROLLED_BACK' : 'RECOVERY_REQUIRED';
    await atomicWriteBuffer(journalPath, Buffer.from(JSON.stringify({
      state: failState,
      hostHome,
      backupDir,
      error: writeErr?.message || String(writeErr),
      updatedAt: new Date().toISOString(),
    }, null, 2), 'utf8'));
    throw new Error('事务写入失败（' + (writeErr?.message || 'unknown') + '），状态：' + failState);
  }

  const finalState = restartRequired ? 'PENDING_RESTART' : 'COMPLETED';
  await atomicWriteBuffer(journalPath, Buffer.from(JSON.stringify({
    state: finalState,
    hostHome,
    backupDir,
    appliedDomains,
    writtenFiles: written,
    updatedAt: new Date().toISOString(),
  }, null, 2), 'utf8'));

  return {
    ok: true,
    appliedDomains,
    writtenFiles: written,
    writtenHashes,
    skipped,
    restartRequired,
    state: finalState,
    dataHome: resolved,
  };
}

// P0 隔离目录最小化运行时探测
async function handleProbe(req) {
  if (typeof req.simulateDelayMs === 'number' && req.simulateDelayMs > 0) {
    await new Promise((resolveTimer) => setTimeout(resolveTimer, Math.min(req.simulateDelayMs, 30000)));
  }
  if (typeof req.simulateExitCode === 'number' && req.simulateExitCode !== 0) {
    process.exit(req.simulateExitCode);
  }
  const probeRoot = resolve(String(req.probeDir || ''));
  if (!probeRoot) {
    throw new Error('缺少隔离探测目录 probeDir');
  }
  const resolved = await resolveOfficialDataHome(req.hostHome);
  const normalizedHome = resolved.hostHome.toLowerCase();
  const normalizedProbe = probeRoot.toLowerCase();
  if (normalizedProbe === normalizedHome || normalizedProbe.startsWith(normalizedHome + '\\') || normalizedProbe.startsWith(normalizedHome + '/')) {
    throw new Error('P0 探测目录不得位于真实宿主数据目录内');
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

    let homeExists = false;
    try {
      homeExists = (await stat(resolved.hostHome)).isDirectory();
    } catch {
      homeExists = false;
    }
    const catalogMeta = homeExists ? await inspectProviderCatalogHeader(resolved.hostHome) : {exists: false, sealed: false, catalogVersion: null, providerCount: 0, error: null};
    checks.push({
      id: 'host-home-readonly-inspect',
      ok: true,
      detail: homeExists ? ('定位成功（' + resolved.source + '），catalogVersion=' + String(catalogMeta.catalogVersion) + '，sealed=' + String(catalogMeta.sealed) + '，providers=' + catalogMeta.providerCount) : '未找到宿主数据目录（不影响独立目录测试）',
    });

    const passed = checks.filter((c) => c.ok).length;
    return {
      ok: passed === checks.length,
      passed,
      total: checks.length,
      checks,
      runtime: {nodeVersion: process.version, platform: process.platform, arch: process.arch, pid: process.pid},
      dataHome: {path: resolved.hostHome, source: resolved.source, exists: homeExists, providerCatalog: catalogMeta},
    };
  } finally {
    await rm(runDir, {recursive: true, force: true}).catch(() => {});
  }
}

async function main() {
  const [reqPath, resPath] = process.argv.slice(2);
  if (!reqPath || !resPath) {
    process.stderr.write('Missing reqPath or resPath\n');
    process.exit(2);
  }
  let req;
  try {
    req = JSON.parse(await readFile(reqPath, 'utf8'));
  } catch (error) {
    await atomicWriteBuffer(resPath, Buffer.from(JSON.stringify({ok: false, error: '请求文件读取失败：' + (error?.message || 'unknown')}), 'utf8'));
    process.exit(1);
  }
  try {
    let result;
    if (req.action === 'probe') {
      result = await handleProbe(req);
    } else if (req.action === 'collect') {
      result = await handleCollect(req);
    } else if (req.action === 'apply') {
      result = await handleApply(req);
    } else {
      throw new Error('不支持的运行时动作：' + String(req.action || 'empty'));
    }
    await atomicWriteBuffer(resPath, Buffer.from(JSON.stringify({ok: true, data: result}), 'utf8'));
    process.exit(0);
  } catch (error) {
    await atomicWriteBuffer(resPath, Buffer.from(JSON.stringify({ok: false, error: error?.message || String(error)}), 'utf8'));
    process.exit(1);
  }
}

main();
