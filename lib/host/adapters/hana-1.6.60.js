import {collectWorkspaceRules} from '../../portable-workspaces.js';
import {access,constants,lstat,readdir,readFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {dirname,extname,join,resolve} from 'node:path';
import {
  SYNC_DOMAINS,
  TX_STATES,
  assertNotSealedContent,
  hasAgentLocalCredential,
  createEncryptedBackupStore,
  createSyncJournal,
  executeTransactionalWrite,
  isForbiddenFile,
  isSealedCredentialContent,
  normalizeRelPath,
  parseAndSanitizeSimpleYaml,
  pathExists,
  sanitizeModelSpec,
  sanitizePortableExtensionRecord,
  sanitizePortablePreferences,
  sanitizeProviderExtra,
  sanitizeSafeValue,
} from '../adapter.js';
import {detectRuntimeCapability,resolveRealHostHome,runRuntimeApply,runRuntimeRollback} from '../../runtime-runner.js';
import {applyNativeAgentConfig,rollbackNativeAgentConfig,nativeAgentSdkAvailable,nativeAgentProfileAvailable,prepareNativeAgentChanges,executePreparedNativeChanges,prepareNativeAgentUndo,nativeAppliedLabels} from '../../native-agents.js';
import {collectExtensionInventory} from '../../extension-inventory.js';

const MAX_FILE_BYTES = 512 * 1024;
const HOST_MARKERS = ['models.json', 'provider-catalog.json', 'providers.json', 'auth.json', 'session-manifest.db', 'studio-mounts.json', 'agents', 'sessions', 'skills', 'extensions', 'apps', 'plugins'];
const LAYOUT_VERIFIED_MARKERS = ['provider-catalog.json', 'session-manifest.db', 'studio-mounts.json'];
const TEXT_EXTS = new Set(['.json', '.jsonl', '.yaml', '.yml', '.md', '.txt', '.toml', '.ini', '.conf', '.js', '.mjs', '.cjs', '.ts', '.py', '.sh', '.ps1', '.css', '.html', '.svg']);
const STRICT_CONFIG_EXTS = new Set(['.json', '.yaml', '.yml']);
const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'cache', 'caches', 'tmp', 'temp', 'logs', 'sidecars', 'runtime', '.pi', 'restore-backups']);
const PROVIDER_FILES = ['models.json', 'providers.json', 'provider-catalog.json', 'added-models.yaml', 'providers.yaml'];
const SETTINGS_FILES = ['config.json', 'settings.json', 'preferences.json', 'config.yaml', 'settings.yaml'];

export const ADAPTER_ID = 'hana-1.6.60';
export const VERIFIED_HOST_VERSIONS = new Set(['1.6.60-beta']);

// 采集与删除共享的受管文件判定规则，确保未采集的文件绝不会被误删
function isManagedExtension(fileName, {strictConfig = false} = {}) {
  const ext = extname(fileName).toLowerCase();
  if (strictConfig) {
    return STRICT_CONFIG_EXTS.has(ext);
  }
  return !ext || TEXT_EXTS.has(ext);
}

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

// 严格区分：已验证兼容版本（verified）、已识别但未验证版本（unverified）、未知版本（unknown）并校验读写权限
export async function detectHostCompatibility(ctx, {hostHome, dataDir} = {}) {
  const resolved = await resolveHostHome({hostHome, dataDir: dataDir ?? ctx?.dataDir});
  let detectedVersion = typeof ctx?.hostVersion === 'string' && ctx.hostVersion.trim() ? ctx.hostVersion.trim() : null;
  if (!detectedVersion && resolved.exists) {
    for (const vf of ['version.json', 'host-version.json', '.hana-version']) {
      const full = join(resolved.path, vf);
      if (!(await pathExists(full))) {
        continue;
      }
      try {
        const raw = (await readFile(full, 'utf8')).trim();
        if (vf.endsWith('.json')) {
          const parsed = JSON.parse(raw);
          if (typeof parsed?.version === 'string' && parsed.version.trim()) {
            detectedVersion = parsed.version.trim();
            break;
          }
        } else if (raw) {
          detectedVersion = raw;
          break;
        }
      } catch {
        // 忽略损坏版本文件，按未知版本处理
      }
    }
  }

  let writable = false;
  let accessError = null;
  if (resolved.exists) {
    try {
      await access(resolved.path, constants.R_OK | constants.W_OK);
      writable = true;
    } catch (e) {
      writable = false;
      accessError = e?.code || 'EACCES';
    }
  } else {
    try {
      await lstat(resolved.path);
    } catch (e) {
      accessError = e?.code || 'ENOENT';
    }
  }

  let layoutVerified = false;
  if (!detectedVersion && resolved.exists && writable) {
    for (const marker of LAYOUT_VERIFIED_MARKERS) {
      if (await pathExists(join(resolved.path, marker))) {
        layoutVerified = true;
        break;
      }
    }
  }

  let compatibilityTier = 'unknown';
  let compatible = false;
  let reason = '未能识别宿主版本，为避免破坏宿主数据已禁止自动写回（仍可备份与手动恢复）';

  if (!resolved.exists) {
    compatibilityTier = 'unknown';
    compatible = false;
    reason = accessError && accessError !== 'ENOENT'
      ? 'Node.js FS 访问宿主目录被沙箱隔离（' + accessError + '），这是宿主正常安全隔离；已授权的官方 SDK 能力仍可正常使用'
      : '未检测到宿主数据目录（ENOENT）';
  } else if (!writable) {
    compatibilityTier = detectedVersion && VERIFIED_HOST_VERSIONS.has(detectedVersion) ? 'verified' : 'unknown';
    compatible = false;
    reason = '宿主目录缺少读写权限（' + (accessError || 'EACCES') + '），已禁止自动写回';
  } else if (!detectedVersion && layoutVerified) {
    compatibilityTier = 'verified';
    compatible = true;
    detectedVersion = '1.6.60-beta (layout-verified)';
    reason = '已通过 OpenHanako 真实目录结构校验并具备读写权限';
  } else if (!detectedVersion) {
    compatibilityTier = 'unknown';
    compatible = false;
    reason = '未检测到明确的宿主版本号，无法确认兼容，已禁止自动写回';
  } else if (!VERIFIED_HOST_VERSIONS.has(detectedVersion)) {
    compatibilityTier = 'unverified';
    compatible = false;
    reason = '宿主版本 ' + detectedVersion + ' 尚未通过兼容验证（仅已验证 1.6.60-beta），已禁止自动写回';
  } else {
    compatibilityTier = 'verified';
    compatible = true;
    reason = '已验证兼容 OpenHanako ' + detectedVersion;
  }

  const sdkLayers = {
    models: typeof ctx?.models?.listAvailable === 'function' || typeof ctx?.models?.list === 'function',
    agentsRead: typeof ctx?.agents?.list === 'function',
    agentsWrite: typeof ctx?.agents?.updateConfig === 'function',
    agentsNativeConfig: nativeAgentSdkAvailable(ctx),
    agentsNativeProfile: nativeAgentProfileAvailable(ctx),
    rolesRead: false, // role:list is scoped to the calling App, not the user library
    sessionsRead: typeof ctx?.sessions?.list === 'function',
    tools: typeof ctx?.tools?.register === 'function',
  };
  const resourceIoAvailable = Boolean(ctx?.resources && typeof ctx.resources === 'object');
  const runtimeCap = await detectRuntimeCapability(ctx);
  const rtResolved = await resolveRealHostHome(ctx, hostHome);
  const rtReady = Boolean(runtimeCap.available && rtResolved.hostHome && !rtResolved.ambiguous);
  const effectiveHostHome = resolved.exists ? resolved.path : (rtResolved.hostHome || resolved.path);
  const effectiveSource = resolved.exists ? resolved.source : (rtResolved.hostHome ? rtResolved.source : resolved.source);

  return {
    adapterId: ADAPTER_ID,
    hostHome: effectiveHostHome,
    source: effectiveSource,
    exists: resolved.exists,
    writable,
    accessError,
    detectedVersion: detectedVersion || 'unknown',
    compatibilityTier,
    compatible,
    runtimeAvailable: rtReady,
    sdkSyncAvailable: sdkLayers.models || sdkLayers.agentsRead || sdkLayers.sessionsRead,
    layers: {
      sdk: sdkLayers,
      resourceIo: {
        available: resourceIoAvailable,
        methods: resourceIoAvailable ? Object.keys(ctx.resources).filter((k) => typeof ctx.resources[k] === 'function').sort() : [],
      },
      runtime: {
        ...runtimeCap,
        resolvedHostHome: rtResolved,
      },
      nodeFs: {
        hostHomeExists: resolved.exists,
        hostHomeWritable: writable,
        accessError,
        kind: resolved.exists ? 'accessible' : (accessError === 'ENOENT' ? 'not_found' : 'access_denied'),
      },
    },
    domainCapabilities: {
      providers: {read: sdkLayers.models || rtReady, write: compatible || rtReady, delete: false, effectMode: 'RESTART_REQUIRED', verify: 'model-load-only'},
      agents: {read: sdkLayers.agentsRead || compatible || rtReady, write: sdkLayers.agentsWrite || sdkLayers.agentsNativeProfile || compatible || rtReady, delete: false, effectMode: rtReady ? 'RESTART_REQUIRED' : (sdkLayers.agentsWrite ? 'LIVE' : 'RESTART_REQUIRED'), verify: sdkLayers.agentsRead ? 'sdk-readback' : 'file-verify', nativeConfigLive: sdkLayers.agentsNativeConfig, nativeProfileLive:sdkLayers.agentsNativeProfile},
      roles: {read: compatible || rtReady, write: false, restoreWrite: rtReady, delete: false, effectMode: rtReady?'RESTART_REQUIRED':'UNSUPPORTED', verify: 'installed-role-files'},
      settings: {read: compatible || rtReady, write: compatible, restoreWrite: rtReady, delete: false, effectMode: rtReady ? 'RESTART_REQUIRED' : 'OFFLINE_REQUIRED', verify: 'file-verify'},
      skills: {read: compatible || rtReady, write: compatible || rtReady, delete: compatible, effectMode: 'LIVE', verify: 'file-verify'},
      extensions: {read: compatible || rtReady, write: false, restoreWrite: rtReady, delete: false, effectMode: rtReady?'RESTART_REQUIRED':'UNSUPPORTED', verify: 'installed-app-config-and-install-checklist'},
      schedules: {read: rtReady, write:false, restoreWrite:rtReady, delete:false, effectMode:rtReady?'RESTART_REQUIRED':'UNSUPPORTED', verify:'cron-store-file'},
      workspaces: {read:resourceIoAvailable,write:false,delete:false,effectMode:'UNSUPPORTED',verify:'mapped-resource-io'},
      sessions: {read: sdkLayers.sessionsRead || compatible, write: false, restoreWrite:rtReady, delete: false, effectMode: rtReady?'RESTART_REQUIRED':'UNSUPPORTED', verify: 'native-jsonl-restart'},
    },
    reason,
    reloadPolicy: {
      providers: 'RESTART_REQUIRED',
      settings: rtReady ? 'RESTART_REQUIRED' : 'OFFLINE_REQUIRED',
      agents: rtReady ? 'RESTART_REQUIRED' : (sdkLayers.agentsWrite ? 'LIVE' : 'RESTART_REQUIRED'),
      roles: rtReady?'RESTART_REQUIRED':'UNSUPPORTED',
      skills: 'LIVE',
      extensions: rtReady?'RESTART_REQUIRED':'UNSUPPORTED',
      schedules: rtReady?'RESTART_REQUIRED':'UNSUPPORTED',
      sessions: rtReady?'RESTART_REQUIRED':'UNSUPPORTED',
    },
  };
}

async function readSafeTextFile(fullPath) {
  const info = await lstat(fullPath);
  if (!info.isFile() || info.isSymbolicLink()) {
    return {skipped: true, reason: 'non-file'};
  }
  if (info.size > MAX_FILE_BYTES) {
    return {truncated: true, reason: 'size-limit'};
  }
  const buf = await readFile(fullPath);
  if (buf.includes(0)) {
    return {skipped: true, reason: 'binary'};
  }
  return {content: buf.toString('utf8'), updatedAt: info.mtime.toISOString(), size: info.size};
}

// 递归读取受管文本文件，任何超文件数/超大文件/超深度/读失败都标记 truncated 或 failedFiles
async function readDirectoryFilesStrict(rootDir, {maxDepth = 4, strictConfig = false, maxFiles = Infinity, protectAgentConfig = false} = {}) {
  const files = {};
  const failedFiles = [];
  let truncated = false;
  let count = 0;

  async function walk(dir, prefix, depth) {
    if (depth > maxDepth) {
      truncated = true;
      return;
    }
    let entries;
    try {
      entries = await readdir(dir, {withFileTypes: true});
    } catch {
      failedFiles.push(prefix || '.');
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue;
      }
      const rel = prefix ? prefix + '/' + entry.name : entry.name;
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) {
          continue;
        }
        if (depth >= maxDepth) {
          truncated = true;
          continue;
        }
        await walk(join(dir, entry.name), rel, depth + 1);
      } else if (entry.isFile()) {
        if (isForbiddenFile(rel) || !isManagedExtension(entry.name, {strictConfig})) {
          continue;
        }
        const safe = normalizeRelPath(rel);
        if (!safe) {
          continue;
        }
        if (count >= maxFiles) {
          truncated = true;
          break;
        }
        let read;
        try {
          read = await readSafeTextFile(join(dir, entry.name));
        } catch {
          failedFiles.push(safe);
          continue;
        }
        if (read.truncated) {
          truncated = true;
          continue;
        }
        if (read.skipped || read.content === undefined) {
          continue;
        }
        if (protectAgentConfig && /^config\.ya?ml$/i.test(safe) && hasAgentLocalCredential(read.content)) {
          failedFiles.push(safe);
          continue;
        }
        const ext = extname(entry.name).toLowerCase();
        if (ext === '.json') {
          try {
            const parsed = JSON.parse(read.content);
            files[safe] = JSON.stringify(sanitizeSafeValue(parsed, {keepApiKey: false}), null, 2);
            count++;
          } catch {
            failedFiles.push(safe);
          }
        } else if (ext === '.yaml' || ext === '.yml') {
          const sanitized = parseAndSanitizeSimpleYaml(read.content);
          if (sanitized === null) {
            failedFiles.push(safe);
          } else {
            files[safe] = sanitized;
            count++;
          }
        } else if (!strictConfig) {
          files[safe] = read.content;
          count++;
        }
      }
    }
  }

  await walk(rootDir, '', 0);
  return {files, failedFiles, truncated};
}

// 与采集使用完全一致的受管文件判定规则，列出允许参与覆盖删除的文件清单
async function listManagedRelFiles(baseDir, prefix, {maxDepth = 4, strictConfig = false} = {}) {
  if (!(await pathExists(baseDir))) {
    return [];
  }
  const results = [];
  async function walk(dir, rel, depth) {
    if (depth > maxDepth) {
      return;
    }
    let entries;
    try {
      entries = await readdir(dir, {withFileTypes: true});
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue;
      }
      const next = rel ? rel + '/' + entry.name : entry.name;
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name) || depth >= maxDepth) {
          continue;
        }
        await walk(join(dir, entry.name), next, depth + 1);
      } else if (entry.isFile()) {
        if (isForbiddenFile(next) || !isManagedExtension(entry.name, {strictConfig})) {
          continue;
        }
        const read = await readSafeTextFile(join(dir, entry.name)).catch(() => ({skipped: true}));
        if (read.skipped || read.truncated || read.content === undefined) {
          continue;
        }
        results.push(prefix + '/' + next);
      }
    }
  }
  await walk(baseDir, '', 0);
  return results;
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
    const isOAuth = Boolean(raw.oauth || raw.accessToken || raw.refreshToken || raw.accountId || raw.access_token || raw.refresh_token || raw.account_id || /oauth/i.test(String(raw.authType || raw.auth_type || '')) || /oauth|codex/i.test(id) || isSealedCredentialContent(raw.apiKey) || isSealedCredentialContent(raw.api_key));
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
    result.push({
      id,
      baseUrl: typeof raw.baseUrl === 'string' ? raw.baseUrl : (typeof raw.baseURL === 'string' ? raw.baseURL : ''),
      api: typeof raw.api === 'string' ? raw.api : (typeof raw.apiType === 'string' ? raw.apiType : ''),
      apiKey: typeof raw.apiKey === 'string' ? raw.apiKey : undefined,
      isOAuth,
      modelSpecs,
      extra: sanitizeProviderExtra(raw, {includeHeaders: !isOAuth}),
    });
  }
  return result;
}

export async function readHostProviderFiles(hostHome, {includeKeys = [], allowLocalKeyRead = false} = {}) {
  const providersMap = new Map();
  const rawFiles = {};
  const failedFiles = [];
  let truncated = false;
  const includeSet = new Set(includeKeys);
  if (!hostHome || !(await pathExists(hostHome))) {
    return {providersMap, rawFiles, failedFiles, status: 'complete'};
  }
  let attempted = 0;
  for (const fileName of PROVIDER_FILES) {
    const full = join(hostHome, fileName);
    if (!(await pathExists(full))) {
      continue;
    }
    attempted++;
    let read;
    try {
      read = await readSafeTextFile(full);
    } catch {
      failedFiles.push(fileName);
      continue;
    }
    if (read.truncated) {
      truncated = true;
      continue;
    }
    if (read.skipped || read.content === undefined) {
      continue;
    }
    if (fileName.endsWith('.json')) {
      let parsed;
      try {
        parsed = JSON.parse(read.content);
      } catch {
        failedFiles.push(fileName);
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
        if (allowLocalKeyRead && includeSet.has(item.id) && item.apiKey && !item.isOAuth) {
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
      const sanitizedYaml = parseAndSanitizeSimpleYaml(read.content);
      if (sanitizedYaml === null) {
        failedFiles.push(fileName);
      } else {
        rawFiles[fileName] = sanitizedYaml;
      }
    }
  }
  let status = 'complete';
  if (failedFiles.length > 0 || truncated) {
    status = failedFiles.length >= attempted && providersMap.size === 0 ? 'failed' : 'partial';
  }
  return {providersMap, rawFiles, failedFiles, status};
}

export async function collectHostDomains(ctx, hostHome, domains = SYNC_DOMAINS, {sessionListOnly = false, sessionCache = null, runtimeAgentFiles = false, workspaceMounts=[],workspaceMountsIncomplete=false} = {}) {
  const domainSet = new Set(domains);
  const collected = {
    agents: [],
    roles: [],
    settings: {},
    skills: [],
    extensions: [],
    schedules: [],
    workspaces: [],
    sessions: [],
    domainStatus: {},
    domainDiagnostics: {},
    warnings: [],
  };
  for (const d of SYNC_DOMAINS) {
    if (d !== 'providers') {
      collected.domainStatus[d] = domainSet.has(d) ? 'complete' : 'excluded';
    }
  }

  if(domainSet.has('schedules')) collected.domainStatus.schedules='unsupported';
  const homeExists = Boolean(hostHome) && (await pathExists(hostHome));
  if (!homeExists) {
    for (const d of ['settings', 'skills', 'extensions']) {
      if (domainSet.has(d)) {
        collected.domainStatus[d] = 'unsupported';
        collected.domainDiagnostics[d] = {status: 'unsupported', empty: true, count: 0, errorCode: 'HOST_FS_UNAVAILABLE'};
      }
    }
  }

  if (domainSet.has('agents')) {
    const res = await collectAgentsDomain(ctx, hostHome, homeExists,runtimeAgentFiles);
    collected.agents = res.items;
    collected.domainStatus.agents = res.status;
    collected.domainDiagnostics.agents = res.diagnostic;
    collected.warnings.push(...res.warnings);
  }
  if (domainSet.has('roles')) {
    const res = await collectRolesDomain(ctx, hostHome, homeExists);
    collected.roles = res.items;
    collected.domainStatus.roles = res.status;
    collected.domainDiagnostics.roles = res.diagnostic;
    collected.warnings.push(...res.warnings);
  }
  if (domainSet.has('settings') && homeExists) {
    const res = await collectSettingsDomain(hostHome);
    collected.settings = res.settings;
    collected.domainStatus.settings = res.status;
    collected.domainDiagnostics.settings = {status: res.status, empty: Object.keys(res.settings).length === 0, count: Object.keys(res.settings).length};
    collected.warnings.push(...res.warnings);
  }
  if (domainSet.has('skills') && homeExists) {
    const res = await collectSkillsDomain(hostHome);
    collected.skills = res.items;
    collected.domainStatus.skills = res.status;
    collected.domainDiagnostics.skills = {status: res.status, empty: res.items.length === 0, count: res.items.length};
    collected.warnings.push(...res.warnings);
  }
  if (domainSet.has('extensions') && homeExists) {
    const res = await collectExtensionsDomain(hostHome);
    collected.extensions = res.items;
    collected.domainStatus.extensions = res.status;
    collected.domainDiagnostics.extensions = {status: res.status, empty: res.items.length === 0, count: res.items.length, sources:res.sources, warnings:res.warnings};
    collected.warnings.push(...res.warnings);
  }
  if(domainSet.has('workspaces')){const res=await collectWorkspaceRules(ctx,workspaceMounts,workspaceMountsIncomplete);collected.workspaces=res.items;collected.domainStatus.workspaces=res.status;collected.warnings.push(...res.warnings);}
  if (domainSet.has('sessions')) {
    const res = await collectSessionsDomain(ctx, hostHome, homeExists, {listOnly: sessionListOnly, cache: sessionCache});
    collected.sessions = res.items;
    collected.domainStatus.sessions = res.status;
    collected.domainDiagnostics.sessions = res.diagnostic;
    collected.warnings.push(...res.warnings);
  }
  return collected;
}

function classifySdkError(err) {
  const code = typeof err?.code === 'string' && /^[A-Za-z0-9_.:/-]{1,80}$/.test(err.code) ? err.code : '';
  const msg = typeof err?.message === 'string' ? err.message : '';
  if (err?.kind === 'permission' || code === 'APP_CAPABILITY_DENIED' || /denied|permission|forbidden|unauthoriz|拒绝|未授权/i.test(msg + ' ' + code)) {
    return {status: 'denied', errorCode: code || 'APP_CAPABILITY_DENIED'};
  }
  if (/not a function|not supported|unknown (request|method)|not available/i.test(msg + ' ' + code)) {
    return {status: 'unsupported', errorCode: code || 'UNSUPPORTED'};
  }
  return {status: 'failed', errorCode: code || 'SDK_ERROR'};
}

// SDK First：优先使用官方 agents.list/profile/config（带 scope:"all"），正确解析 {config} 与 {error}
async function collectAgentsDomain(ctx, hostHome, homeExists,runtimeAgentFiles=false) {
  const sdkUserAgentIds = new Set();
  let sdkListComplete = false;
  const map = new Map();
  const warnings = [];
  let hadPartial = false;
  let sdkStatus = null;
  let sdkErrorCode = null;
  let sdkFields = [];

  if (typeof ctx?.agents?.list === 'function') {
    try {
      const res = await ctx.agents.list({scope: 'all'});
      if (res?.error) {
        sdkStatus = 'failed';
        sdkErrorCode = String(res.error).slice(0, 80);
        warnings.push('agent:list 返回错误：' + sdkErrorCode);
      } else if (!Array.isArray(res?.agents) && !Array.isArray(res)) {
        sdkStatus = 'failed';
        sdkErrorCode = 'UNKNOWN_RESPONSE_SHAPE';
        warnings.push('agent:list 返回结构未知，禁止标记为 complete');
      } else {
        const list = Array.isArray(res?.agents) ? res.agents : res;
        sdkListComplete = true;
        sdkFields = [...new Set(list.flatMap((x) => (x && typeof x === 'object' ? Object.keys(x) : [])))].sort();
        for (const item of list) {
          const id = typeof item?.id === 'string' ? item.id : (typeof item?.agentId === 'string' ? item.agentId : '');
          if (!id) {
            sdkListComplete = false;
            hadPartial = true;
            continue;
          }
          if (item.deletedAt || item.ownerPluginId || item.visibility === 'plugin_private' || /^(retired|deleted)$/i.test(item.state || '')) continue;
          sdkUserAgentIds.add(id);
          const entry = map.get(id) || {id, profile: null, config: null, files: {}};
          entry.profile = sanitizeSafeValue(item, {keepApiKey: false});
          if (typeof ctx.agents.profile === 'function') {
            try {
              const prof = await ctx.agents.profile({agentId: id, scope: 'all'});
              if (prof?.error) {
                hadPartial = true;
                warnings.push('agent:profile(' + id + ') 返回错误：' + String(prof.error).slice(0, 80));
              } else if (prof && typeof prof === 'object') {
                entry.profile = sanitizeSafeValue(prof.profile ?? prof, {keepApiKey: false});
              }
            } catch (e) {
              hadPartial = true;
              sdkErrorCode = sdkErrorCode || classifySdkError(e).errorCode;
            }
          }
          if (typeof ctx.agents.config === 'function') {
            try {
              const cfgRes = await ctx.agents.config({agentId: id, scope: 'all'});
              if (cfgRes?.error) {
                hadPartial = true;
                warnings.push('agent:config(' + id + ') 返回错误：' + String(cfgRes.error).slice(0, 80));
              } else if (cfgRes && typeof cfgRes.config === 'object' && cfgRes.config !== null) {
                entry.config = sanitizeSafeValue(cfgRes.config, {keepApiKey: false});
              } else if (cfgRes && typeof cfgRes === 'object' && !Object.hasOwn(cfgRes, 'config')) {
                entry.config = sanitizeSafeValue(cfgRes, {keepApiKey: false});
              }
            } catch (e) {
              hadPartial = true;
              sdkErrorCode = sdkErrorCode || classifySdkError(e).errorCode;
            }
          }
          map.set(id, entry);
        }
        sdkStatus = hadPartial ? 'partial' : 'complete';
      }
    } catch (e) {
      const classified = classifySdkError(e);
      sdkStatus = classified.status;
      sdkErrorCode = classified.errorCode;
      warnings.push('agent:list 调用失败：' + sdkErrorCode);
    }
  } else {
    sdkStatus = 'unsupported';
  }

  // 仅当 SDK 未报错/未拒绝且本地测试目录存在时补充目录文件，禁止 SDK 失败时回退到文件系统
  let fsHadIssue = false;
  if (homeExists && sdkStatus !== 'denied' && sdkStatus !== 'failed' && !(runtimeAgentFiles&&sdkListComplete)) {
    const dir = join(hostHome, 'agents');
    if (await pathExists(dir)) {
      try {
        const entries = await readdir(dir, {withFileTypes: true});
        for (const entry of entries) {
          if (!entry.isDirectory() || entry.isSymbolicLink() || IGNORED_DIRS.has(entry.name) ||
              (sdkListComplete && !sdkUserAgentIds.has(entry.name))) {
            continue;
          }
          const {files, failedFiles, truncated} = await readDirectoryFilesStrict(join(dir, entry.name), {maxDepth: 3, protectAgentConfig: true});
          if (failedFiles.length > 0 || truncated) {
            fsHadIssue = true;
            warnings.push('助手 ' + entry.name + ' 读取不完整');
          }
          for (const rel of Object.keys(files)) if (/^config\.ya?ml$/i.test(rel) && hasAgentLocalCredential(files[rel])) {
            delete files[rel];
            fsHadIssue = true;
            warnings.push('助手 ' + entry.name + ' 的配置文件包含本机凭据，已排除');
          }
          const cur = map.get(entry.name) || {id: entry.name, profile: null, config: null, files: {}};
          cur.files = {...cur.files, ...files};
          map.set(entry.name, cur);
        }
      } catch {
        fsHadIssue = true;
        warnings.push('无法读取宿主 agents 目录');
      }
    }
  }

  const items = [...map.values()].sort((a, b) => a.id.localeCompare(b.id));
  let status;
  if (sdkStatus === 'denied') {
    status = 'denied';
  } else if (sdkStatus === 'complete' && !fsHadIssue) {
    status = 'complete';
  } else if (sdkStatus === 'unsupported' && homeExists) {
    status = fsHadIssue ? (items.length > 0 ? 'partial' : 'failed') : 'complete';
  } else if (sdkStatus === 'unsupported' && !homeExists) {
    status = 'unsupported';
  } else if (hadPartial || fsHadIssue) {
    status = items.length > 0 ? 'partial' : 'failed';
  } else {
    status = sdkStatus || 'failed';
  }

  return {
    items,
    status,
    warnings,
    diagnostic: {status, empty: items.length === 0, count: items.length, fields: sdkFields, errorCode: sdkErrorCode, sdkListComplete, sdkUserAgentIds: [...sdkUserAgentIds]},
  };
}

// 用户角色属于 Studio 的 roles/，role:list 仅枚举当前 App 自己的模板。
export async function collectRolesDomain(ctx, hostHome, homeExists) {
  const items = [];
  const warnings = [];
  const result = (status, errorCode = null) => ({
    items, status, warnings,
    diagnostic: {status, count: items.length, empty: status === 'complete' && items.length === 0,
      source: 'studio-role-files', errorCode},
  });
  if (!homeExists) return result('unsupported', 'USER_ROLE_LIBRARY_UNAVAILABLE');
  try {
    // 不将 ENOENT 与 EACCES 混为一谈，也不猜测多 Studio 的活动根。
    const root = await readdir(hostHome, {withFileTypes: true});
    if (root.some(e => e.name === 'studios' && e.isDirectory())) return result('unsupported', 'ACTIVE_STUDIO_ROLE_LIBRARY_UNVERIFIED');
    const roles = root.find(e => e.name === 'roles');
    if (!roles) {
      // 已读到根目录，但无法证明它是活动 Studio 的角色库。
      return result('unsupported', 'USER_ROLE_LIBRARY_NOT_VERIFIED');
    }
    if (!roles.isDirectory() || roles.isSymbolicLink()) return result('unsupported', 'USER_ROLE_LIBRARY_UNVERIFIED');
    const dir = join(hostHome, 'roles');
    const entries = await readdir(dir, {withFileTypes: true});
    if (entries.length === 0) return result('complete');
    for (const entry of entries.sort((x, y) => x.name.localeCompare(y.name))) {
      if (entry.isSymbolicLink() || !normalizeRelPath(entry.name) || IGNORED_DIRS.has(entry.name)) continue;
      if (entry.isDirectory()) {
        const read = await readDirectoryFilesStrict(join(dir, entry.name), {maxDepth: 3});
        items.push({id: entry.name, definition: null, files: read.files});
      } else if (entry.isFile() && /\.json$/i.test(entry.name) && !isForbiddenFile(entry.name)) {
        const read = await readSafeTextFile(join(dir, entry.name));
        if (read.content !== undefined) {
          try {
            const definition = sanitizeSafeValue(JSON.parse(read.content), {keepApiKey: false});
            items.push({id: entry.name.replace(/\.json$/i, ''), definition, files: {[entry.name]: JSON.stringify(definition, null, 2)}});
          } catch { /* 不完整的角色不标记 complete */ }
        }
      }
      if (items.length >= 300) break;
    }
    // 文本投影不包含角色卡二进制资源、安装索引和所有 Studio，不能作为删除/覆盖依据。
    warnings.push('角色仅采集可访问的文本文件，安装记录及二进制资源未验证');
    return result(items.length ? 'partial' : 'unsupported', 'ROLE_PACKAGE_PARTIAL');
  } catch (e) {
    const code = e?.code;
    return result(items.length ? 'partial' : ['EACCES','EPERM','ERR_ACCESS_DENIED'].includes(code) ? 'denied' : 'failed', 'USER_ROLE_LIBRARY_READ_FAILED');
  }
}

async function collectSettingsDomain(hostHome) {
  const settings = {};
  const warnings = [];
  let attempted = 0;
  let failed = 0;
  let truncated = false;
  for (const fileName of SETTINGS_FILES) {
    const full = join(hostHome, fileName);
    if (!(await pathExists(full))) {
      continue;
    }
    attempted++;
    let read;
    try {
      read = await readSafeTextFile(full);
    } catch {
      failed++;
      warnings.push('全局设置读取失败：' + fileName);
      continue;
    }
    if (read.truncated) {
      truncated = true;
      continue;
    }
    if (read.skipped || read.content === undefined) {
      continue;
    }
    if (fileName.endsWith('.json')) {
      try {
        const parsed = JSON.parse(read.content);
        const cleaned = fileName === 'preferences.json'
          ? sanitizePortablePreferences(parsed)
          : sanitizeSafeValue(parsed, {keepApiKey: false});
        settings[fileName] = {format: 'json', data: cleaned};
      } catch {
        failed++;
        warnings.push('全局设置 JSON 解析失败，已跳过：' + fileName);
      }
    } else {
      const cleanYaml = parseAndSanitizeSimpleYaml(read.content);
      if (cleanYaml === null) {
        failed++;
        warnings.push('全局设置 YAML 解析失败，已跳过：' + fileName);
      } else {
        settings[fileName] = {format: 'text', content: cleanYaml};
      }
    }
  }
  let status = 'complete';
  if (failed > 0 || truncated) {
    status = failed >= attempted && Object.keys(settings).length === 0 ? 'failed' : 'partial';
  }
  return {settings, status, warnings};
}

async function collectSkillsDomain(hostHome) {
  const dir = join(hostHome, 'skills');
  if (!(await pathExists(dir))) {
    return {items: [], status: 'complete', warnings: []};
  }
  let entries;
  try {
    entries = await readdir(dir, {withFileTypes: true});
  } catch {
    return {items: [], status: 'failed', warnings: ['无法读取宿主 skills 目录']};
  }
  const items = [];
  const warnings = [];
  let hadIssue = false;
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || IGNORED_DIRS.has(entry.name)) {
      continue;
    }
    const {files, failedFiles, truncated} = await readDirectoryFilesStrict(join(dir, entry.name), {maxDepth: 4});
    if (failedFiles.length > 0 || truncated) {
      hadIssue = true;
      warnings.push('Skill ' + entry.name + ' 读取不完整');
    }
    if (Object.keys(files).length > 0) {
      items.push({id: entry.name, files});
    }
  }
  const status = hadIssue ? (items.length > 0 ? 'partial' : 'failed') : 'complete';
  return {items: items.sort((a, b) => a.id.localeCompare(b.id)), status, warnings};
}

async function collectExtensionsDomain(hostHome) {
  return collectExtensionInventory(hostHome);
}

// SDK First：sessions.list 仅列目录，session:entries 获取原始条目及叶节点。
async function collectSessionsDomain(ctx, hostHome, homeExists, {listOnly = false, cache = null} = {}) {
  const map = new Map();
  const warnings = [];
  let hadPartial = false;
  let sdkStatus = null;
  let sdkErrorCode = null;
  let sdkFields = [];
  let reused=0,fetched=0;
  // SDK 1.6.60-beta does not establish an authoritative entries revision.
  // List timestamps alone cannot prove a complete message graph unchanged.
  cache?.clear();

  if (typeof ctx?.sessions?.list === 'function') {
    try {
      const allItems = [];
      let cursor = undefined;
      let hasMore = false;
      const cursors=new Set();
      while (true) {
        const reqParams = cursor ? {scope: 'all', cursor} : {scope: 'all'};
        const res = await ctx.sessions.list(reqParams);
        if (res?.error) {
          sdkStatus = 'failed';
          sdkErrorCode = String(res.error).slice(0, 80);
          warnings.push('session:list 返回错误：' + sdkErrorCode);
          break;
        }
        if (!Array.isArray(res?.sessions) && !Array.isArray(res)) {
          sdkStatus = 'failed';
          sdkErrorCode = 'UNKNOWN_RESPONSE_SHAPE';
          warnings.push('session:list 返回结构未知，禁止标记为 complete');
          break;
        }
        const batch = Array.isArray(res?.sessions) ? res.sessions : res;
        allItems.push(...batch);
        if (res?.hasMore === true || (typeof res?.nextCursor === 'string' && res.nextCursor)) {
          const next=res.nextCursor;hasMore=true;
          if(typeof next!=='string'||!next||cursors.has(next))break;
          cursors.add(next);cursor=next;
        } else {
          hasMore = false;
          break;
        }
      }

      if (sdkStatus !== 'failed') {
        if (hasMore) {
          hadPartial = true;
          warnings.push('会话分页未读完或游标重复，已标记为 partial，不执行删除');
        }
        sdkFields = [...new Set(allItems.flatMap((x) => (x && typeof x === 'object' ? Object.keys(x) : [])))].sort();
        for (const item of allItems) {
          const id = typeof item?.id === 'string' ? item.id : (typeof item?.sessionId === 'string' ? item.sessionId : '');
          if (!id) {
            hadPartial = true;
            continue;
          }
          if (listOnly) {
            map.set(id, {id, label: typeof item.title === 'string' && item.title.trim() ? item.title.slice(0,240) : id});
            continue;
          }
          const entry = map.get(id) || {id, meta: null, messages: [], files: {}};
          entry.meta = sanitizeSafeValue(item, {keepApiKey: false});
          const fetchEntries = typeof ctx.sessions.entries === 'function'
            ? (params) => ctx.sessions.entries(params)
            : null;
          if (!fetchEntries) {
            hadPartial = true;
            sdkErrorCode ||= 'SESSION_ENTRIES_UNAVAILABLE';
          } else {
            try {
              fetched++;
              const raw = await fetchEntries({sessionId: id, scope: 'all'});
              if (raw?.error || !Array.isArray(raw?.entries) ||
                  !(raw.leafId === null || typeof raw.leafId === 'string') ||
                  raw.entries.some(x => !x || typeof x !== 'object' || Array.isArray(x))) {
                hadPartial = true;
                sdkErrorCode ||= 'SESSION_ENTRIES_INVALID';
              } else {
                entry.messages = raw.entries.map(x => sanitizeSafeValue(x, {keepApiKey: false}));
                entry.meta = {...entry.meta, leafId: raw.leafId, syncEntryFormat: 'session:entries'};
                // 凭据脱敏优先于逐字节无损；缺少条目或发生脱敏时不得宣称完整。
                if (JSON.stringify(entry.messages) !== JSON.stringify(raw.entries)) {
                  hadPartial = true;
                  sdkErrorCode ||= 'SESSION_ENTRIES_REDACTED';
                  entry.meta.entryRedacted=true;
                }
              }
            } catch (e) {
              hadPartial = true;
              sdkErrorCode ||= classifySdkError(e).errorCode;
            }
          }
          map.set(id, entry);
        }
        sdkStatus = hadPartial ? 'partial' : 'complete';
      }
    } catch (e) {
      const classified = classifySdkError(e);
      sdkStatus = classified.status;
      sdkErrorCode = classified.errorCode;
      warnings.push('session:list 调用失败：' + sdkErrorCode);
    }
  } else {
    sdkStatus = 'unsupported';
  }

  // UI refresh never reads messages or session files. Keep count separate
  // from snapshot contents and never advertise a list as a complete backup.
  if (listOnly) {
    const listStatus = sdkStatus || 'unsupported';
    const status = ['complete', 'partial'].includes(listStatus) ? 'partial' : listStatus;
    return {items: [], status, warnings, diagnostic: {
      status, empty: map.size === 0, count: map.size, listOnly: true, listStatus, errorCode: sdkErrorCode, entries: [...map.values()],
    }};
  }

  if(cache)cache.clear();
  let fsHadIssue = false;
  if (homeExists && sdkStatus === 'unsupported') {
    const dir = join(hostHome, 'sessions');
    if (await pathExists(dir)) {
      try {
        const entries = await readdir(dir, {withFileTypes: true});
        for (const entry of entries) {
          if (entry.isSymbolicLink()) {
            continue;
          }
          if (entry.isDirectory() && !IGNORED_DIRS.has(entry.name)) {
            const {files, failedFiles, truncated} = await readDirectoryFilesStrict(join(dir, entry.name), {maxDepth: 2});
            if (failedFiles.length > 0 || truncated) {
              fsHadIssue = true;
              warnings.push('会话 ' + entry.name + ' 读取不完整');
            }
            if (Object.keys(files).length > 0) {
              const cur = map.get(entry.name) || {id: entry.name, meta: null, messages: [], files: {}};
              cur.files = {...cur.files, ...files};
              map.set(entry.name, cur);
            }
          } else if (entry.isFile() && !isForbiddenFile(entry.name) && /\.(json|jsonl)$/i.test(entry.name)) {
            const read = await readSafeTextFile(join(dir, entry.name));
            if (read.truncated) {
              fsHadIssue = true;
              continue;
            }
            if (read.content !== undefined) {
              const id = entry.name.replace(/\.[^.]+$/, '');
              const cur = map.get(id) || {id, meta: null, messages: [], files: {}};
              if (entry.name.endsWith('.json')) {
                try {
                  cur.files[entry.name] = JSON.stringify(sanitizeSafeValue(JSON.parse(read.content), {keepApiKey: false}), null, 2);
                } catch {
                  fsHadIssue = true;
                }
              } else {
                cur.files[entry.name] = read.content;
              }
              map.set(id, cur);
            }
          }
        }
      } catch {
        fsHadIssue = true;
      }
    }
  }

  const items = [...map.values()].sort((a, b) => a.id.localeCompare(b.id));
  let status;
  if (sdkStatus === 'denied') {
    status = 'denied';
  } else if (sdkStatus === 'complete' && !fsHadIssue) {
    status = 'complete';
  } else if (sdkStatus === 'unsupported' && homeExists) {
    status = items.length > 0 ? 'partial' : (fsHadIssue ? 'failed' : 'unsupported');
  } else if (sdkStatus === 'unsupported' && !homeExists) {
    status = 'unsupported';
  } else if (hadPartial || fsHadIssue) {
    status = items.length > 0 ? 'partial' : 'failed';
  } else {
    status = sdkStatus || 'failed';
  }

  return {
    items,
    status,
    warnings,
    diagnostic: {status, empty: items.length === 0, count: items.length, fields: sdkFields, errorCode: sdkErrorCode, reused, fetched},
  };
}

// 事务式将快照写回宿主：SDK 与文件系统彻底解耦；SDK 域独立按能力校验与补偿，不因 Node FS 受限而阻断
export async function applySnapshotToHost(ctx, snapshot, {
  hostHome,
  dataDir,
  domains = SYNC_DOMAINS,
  includeKeys = true,
  replace = false,
  restoreDefaults = false,
  restoreFileDeletes = [],
  reason = 'restore',
  expectedHashes = {},
  expectedAbsent = [],
  writeHook = null,
  rollbackHook = null,
  finalizeJournal = true,
  nativeAgentChanges = null,
  fileRestoreOnly = false,
} = {}) {
  const compat = await detectHostCompatibility(ctx, {hostHome, dataDir: dataDir ?? ctx?.dataDir});
  const targetHome = compat.hostHome;
  const effectiveDataDir = dataDir ?? ctx?.dataDir;
  const domainSet = new Set(domains);
  const statusMap = snapshot.domainStatus || {};
  const operations = [];
  const applied = {providers: 0, models: 0, agents: 0, roles: 0, settings: 0, skills: 0, extensions: 0, schedules:0, sessions: 0};
  const sdkApplied = [];
  const warnings = [];
  let restartRecommended = false;

  const canApplyDomain = (domain) => {
    if (!domainSet.has(domain)) {
      return false;
    }
    const st = statusMap[domain];
    return st !== 'excluded' && st !== 'failed' && st !== 'unsupported' && st !== 'denied';
  };

  const explicitSettingsRestore = compat.runtimeAvailable && ['restore-remote','restore-merge'].includes(reason);
  const managedDomains = ['providers','agents','skills',...(explicitSettingsRestore?['settings','roles','extensions','schedules','sessions']:[])];
  if (Array.isArray(nativeAgentChanges) && nativeAgentChanges.length) {
    const mixed=domains.some(d=>d!=='agents')||restoreFileDeletes.length||(snapshot.agents||[]).some(a=>Object.keys(a.files||{}).length||Object.keys(a.avatars||{}).length);
    if(!mixed)return applyNativeAgentConfig(ctx,nativeAgentChanges,{hostHome:targetHome,dataDir:effectiveDataDir,reason,finalizeJournal});
    if(!compat.runtimeAvailable||domains.some(d=>!managedDomains.includes(d)))throw Error('助手原生配置与文件恢复需分开确认：当前缺少支持混合事务的受管运行时或数据域');
    if(!effectiveDataDir)throw Error('缺少扩展私有数据目录');
    const prepared=await prepareNativeAgentChanges(ctx,nativeAgentChanges);
    const ids=new Set(prepared.map(x=>x.id.toLowerCase()));
    if((snapshot.agents||[]).some(x=>ids.has(String(x.id).toLowerCase())&&Object.hasOwn(x.files||{},'config.yaml')))throw Error('同一助手禁止 SDK 与 config.yaml 重复写入');
    // All file and SDK pre-state is encrypted together by the worker before
    // its first write. Never invoke the legacy SDK write loop for this plan.
    const rt=await runRuntimeApply({...ctx,dataDir:effectiveDataDir},{hostHome:targetHome,domains,snapshot,expectedHashes,expectedAbsent,includeKeys,replace:false,restoreDefaults,restoreFileDeletes,reason,finalizeJournal:false,nativeAgents:prepared});
    const journal=createSyncJournal(effectiveDataDir),tx={txId:rt.txId,type:'mixed-agents',backupId:rt.backupId,hostHome:targetHome,startedAt:new Date().toISOString(),modifiedFiles:rt.writtenFiles||[],deletedFiles:rt.filesDeleted||[]};
    try{
      if(!rt.backupId)throw Error('混合事务缺少加密备份');
      await executePreparedNativeChanges(ctx,prepared);
      await journal.write({...tx,state:finalizeJournal?TX_STATES.COMPLETED:TX_STATES.LOCAL_APPLIED});
    }catch(e){
      let recovered=false;
      try{
        if(rt.backupId&&e.rolledBack===true){
          // Native executor already verified its own compensation; only undo
          // files. Do not overwrite unrelated SDK edits that caused preflight drift.
          await runRuntimeRollback({...ctx,dataDir:effectiveDataDir},{hostHome:targetHome,backupId:rt.backupId,recovery:true,preserveMixedBackup:true});
          recovered=true;
        }
      }catch{/* keep original recovery ID */}
      await journal.write({...tx,state:recovered?TX_STATES.ROLLED_BACK:TX_STATES.RECOVERY_REQUIRED,error:recovered?'混合恢复失败，已验证回滚':'混合恢复未完全验证，需恢复'});
      const err=Error(e?.message||'混合恢复失败');err.rolledBack=recovered;err.recoveryRequired=!recovered;err.backupId=rt.backupId;throw err;
    }
    applied.agents=new Set([...prepared.map(x=>x.id),...(snapshot.agents||[]).map(x=>x.id)]).size;
    if(domains.includes('providers')){applied.providers=(snapshot.providers||[]).length;applied.models=(snapshot.providers||[]).reduce((sum,p)=>sum+(p.models||[]).length,0);}
    if(domains.includes('skills'))applied.skills=(snapshot.skills||[]).length;
    applied.settings=(rt.writtenFiles||[]).filter(p=>p.startsWith('user/')||p==='plugin-data/mcp/config.json').length;
    applied.roles=new Set((rt.writtenFiles||[]).map(p=>/^(?:studios\/[^/]+\/)?roles\/([^/]+)\//.exec(p)?.[1]).filter(Boolean)).size;
    applied.extensions=rt.restoredExtensionIds?.length||0;
    applied.schedules=rt.restoredScheduleIds?.length||0;
    applied.sessions=rt.restoredSessionIds?.length||0;
    return {txId:rt.txId,backupId:rt.backupId,hostHome:targetHome,applied,sdkApplied:nativeAppliedLabels(prepared),sdkVerified:true,runtimeApplied:rt.appliedDomains||[],filesWritten:rt.writtenFiles||[],filesDeleted:rt.filesDeleted||[],skipped:rt.skipped||[],restartRecommended:Boolean(rt.restartRequired),effectMode:rt.restartRequired?'RESTART_REQUIRED':'LIVE',warnings:(rt.skipped||[]).map(x=>x.reason).filter(Boolean)};
  }

  // 当 Node FS 受沙箱限制而官方受管 Node.js runtime 已就绪时，经受管脚本事务写入允许的数据域（providers / agents / skills）
  if (compat.runtimeAvailable && (!compat.compatible || fileRestoreOnly || (explicitSettingsRestore && [...domainSet].some(d=>['settings','roles','extensions','schedules','sessions'].includes(d))))) {
    const rtDomains = [...domainSet].filter((d) => canApplyDomain(d) && managedDomains.includes(d));
    const skippedNotice = [...domainSet].filter((d) => canApplyDomain(d) && !managedDomains.includes(d));
    for (const d of skippedNotice) {
      warnings.push(d === 'settings' ? '全局设置（OFFLINE_REQUIRED）首版不支持在线写入，已跳过' : ('数据域 ' + d + ' 不支持受管脚本写回，已跳过'));
    }
    if (rtDomains.length === 0) {
      throw new Error('所选数据域在受管脚本模式下均不支持在线写回：' + [...domainSet].join(', '));
    }
    const rtRes = await runRuntimeApply({...ctx, dataDir: effectiveDataDir}, {
      hostHome: targetHome,
      domains: rtDomains,
      snapshot,
      expectedHashes,
      expectedAbsent,
      includeKeys,
      replace,
      restoreDefaults,
      restoreFileDeletes,
      reason,
      finalizeJournal,
    });
    if (rtDomains.includes('providers')) {
      applied.providers = Array.isArray(snapshot.providers) ? snapshot.providers.length : 0;
      applied.models = (snapshot.providers || []).reduce((sum, p) => sum + (Array.isArray(p.models) ? p.models.length : 0), 0);
    }
    if (rtDomains.includes('agents')) {
      applied.agents = Array.isArray(snapshot.agents) ? snapshot.agents.length : 0;
    }
    if (rtDomains.includes('skills')) {
      applied.skills = Array.isArray(snapshot.skills) ? snapshot.skills.length : 0;
    }
    applied.settings=(rtRes.writtenFiles||[]).filter(p=>p.startsWith('user/')||p==='plugin-data/mcp/config.json').length;
    applied.roles=new Set((rtRes.writtenFiles||[]).map(p=>/^(?:studios\/[^/]+\/)?roles\/([^/]+)\//.exec(p)?.[1]).filter(Boolean)).size;
    applied.extensions=rtRes.restoredExtensionIds?.length||0;
    applied.schedules=rtRes.restoredScheduleIds?.length||0;
    applied.sessions=rtRes.restoredSessionIds?.length||0;
    return {
      txId: rtRes.txId,
      backupId: rtRes.backupId || null,
      hostHome: targetHome,
      applied,
      sdkApplied: [],
      runtimeApplied: rtRes.appliedDomains || [],
      filesWritten: rtRes.writtenFiles || [],
      filesDeleted: rtRes.filesDeleted || [],
      writtenFiles: rtRes.writtenFiles || [],
      skipped: rtRes.skipped || [],
      state: rtRes.state,
      restartRecommended: Boolean(rtRes.restartRequired),
      warnings: [...warnings, ...(rtRes.skipped || []).map((s) => s.reason).filter(Boolean)],
    };
  }

  if(canApplyDomain('schedules')&&snapshot.schedules?.length)throw Error('定时任务恢复需要受管运行时与单向恢复入口');
  if(restoreFileDeletes.length)throw new Error('当前宿主不支持安全的受管文件删除');
  const canPruneDomain = (domain) => replace && statusMap[domain] === 'complete';
  const hasSdkAgentWrite = !fileRestoreOnly && typeof ctx?.agents?.updateConfig === 'function';
  const needsFsDomains = [...domainSet].filter((d) => canApplyDomain(d) && !(d === 'agents' && hasSdkAgentWrite && !compat.compatible) && !(fileRestoreOnly&&d==='agents'&&!(snapshot.agents||[]).length) && !(fileRestoreOnly&&d==='skills'&&!(snapshot.skills||[]).length));

  if (needsFsDomains.length > 0 && !compat.compatible) {
    throw new Error('数据域 ' + needsFsDomains.join(', ') + ' 需要受支持的文件写回能力，当前不可用：' + compat.reason);
  }

  const addWrite = (relPath, content) => {
    const safe = normalizeRelPath(relPath);
    if (!safe || isForbiddenFile(safe)) {
      warnings.push('已跳过受保护文件：' + String(relPath));
      return;
    }
    operations.push({action: 'write', relPath: safe, content});
  };

  // 1. 模型与供应商
  if (canApplyDomain('providers') && Array.isArray(snapshot.providers)) {
    const modelFilePath = join(targetHome, 'models.json');
    let existing = {};
    if (await pathExists(modelFilePath)) {
      const read = await readSafeTextFile(modelFilePath);
      if (read.content !== undefined) {
        assertNotSealedContent(read.content, 'models.json');
        try {
          existing = JSON.parse(read.content);
        } catch {
          existing = {};
        }
      }
    }
    const originalProviders = existing && typeof existing.providers === 'object' && !Array.isArray(existing.providers)
      ? existing.providers
      : {};
    const existingProviders = !canPruneDomain('providers') ? {...originalProviders} : {};
    for (const p of snapshot.providers) {
      // 无论是否覆盖模式，都保留该供应商本地已有但云端未备份的 API Key 与本地专属认证字段
      const prev = originalProviders[p.id] && typeof originalProviders[p.id] === 'object' ? originalProviders[p.id] : {};
      const next = {...prev, ...(p.extra || {})};
      if (p.baseUrl) {
        next.baseUrl = p.baseUrl;
      }
      if (p.api) {
        next.api = p.api;
      }
      if (includeKeys && p.apiKey && !/oauth|codex/i.test(p.id)) {
        next.apiKey = p.apiKey;
      } else if (typeof prev.apiKey === 'string' && prev.apiKey) {
        next.apiKey = prev.apiKey;
      }
      const specs = p.modelSpecs && typeof p.modelSpecs === 'object' ? p.modelSpecs : {};
      const modelIds = [...new Set([...(p.models || []), ...Object.keys(specs)])].sort();
      next.models = modelIds.map((mid) => {
        const spec = specs[mid];
        return spec && typeof spec === 'object' ? {...spec, id: mid} : {id: mid};
      });
      existingProviders[p.id] = next;
      applied.providers++;
      applied.models += modelIds.length;
    }
    addWrite('models.json', JSON.stringify({...existing, providers: existingProviders}, null, 2) + '\n');
    if (snapshot.providerFiles && typeof snapshot.providerFiles === 'object') {
      for (const [fileName, content] of Object.entries(snapshot.providerFiles)) {
        if (PROVIDER_FILES.includes(fileName) && typeof content === 'string') {
          addWrite(fileName, content);
        }
      }
    }
    restartRecommended = true;
  }

  // 2. 助手（Agents）
  if (canApplyDomain('agents') && Array.isArray(snapshot.agents)) {
    const keepFiles = new Set();
    for (const agent of snapshot.agents) {
      if (!agent?.id || !normalizeRelPath(agent.id)) {
        continue;
      }
      if (agent.files && typeof agent.files === 'object') {
        for (const [rel, content] of Object.entries(agent.files)) {
          if (typeof content === 'string') {
            const target = 'agents/' + agent.id + '/' + rel;
            keepFiles.add(normalizeRelPath(target));
            addWrite(target, content);
          }
        }
      }
      applied.agents++;
    }
    if (canPruneDomain('agents')) {
      const existingFiles = await listManagedRelFiles(join(targetHome, 'agents'), 'agents', {maxDepth: 4});
      for (const rel of existingFiles) {
        if (!keepFiles.has(rel)) {
          operations.push({action: 'delete', relPath: rel});
        }
      }
    }
  }

  // 3. 角色（Roles）
  if (canApplyDomain('roles') && statusMap.roles === 'partial') {
    warnings.push('角色文本投影不能作为原生角色安装或恢复依据，已跳过');
  } else if (canApplyDomain('roles') && Array.isArray(snapshot.roles)) {
    const keepFiles = new Set();
    for (const role of snapshot.roles) {
      if (!role?.id || !normalizeRelPath(role.id)) {
        continue;
      }
      const files = role.files && typeof role.files === 'object' ? role.files : {};
      const entries = Object.entries(files);
      if (entries.length > 0) {
        for (const [rel, content] of entries) {
          if (typeof content === 'string') {
            const target = entries.length === 1 && !rel.includes('/') && rel.startsWith(role.id + '.')
              ? 'roles/' + rel
              : 'roles/' + role.id + '/' + rel;
            keepFiles.add(normalizeRelPath(target));
            addWrite(target, content);
          }
        }
      } else if (role.definition && typeof role.definition === 'object') {
        const target = 'roles/' + role.id + '.json';
        keepFiles.add(target);
        addWrite(target, JSON.stringify(role.definition, null, 2) + '\n');
      }
      applied.roles++;
    }
    if (canPruneDomain('roles')) {
      const existingFiles = await listManagedRelFiles(join(targetHome, 'roles'), 'roles', {maxDepth: 4});
      for (const rel of existingFiles) {
        if (!keepFiles.has(rel)) {
          operations.push({action: 'delete', relPath: rel});
        }
      }
    }
  }

  // 4. 全局设置（Settings）
  if (canApplyDomain('settings') && snapshot.settings && typeof snapshot.settings === 'object') {
    for (const [fileName, entry] of Object.entries(snapshot.settings)) {
      if (!SETTINGS_FILES.includes(fileName) || !entry || typeof entry !== 'object') {
        continue;
      }
      if (entry.format === 'json' && entry.data && typeof entry.data === 'object') {
        addWrite(fileName, JSON.stringify(entry.data, null, 2) + '\n');
        applied.settings++;
      } else if (entry.format === 'text' && typeof entry.content === 'string') {
        addWrite(fileName, entry.content);
        applied.settings++;
      }
    }
    if (applied.settings > 0) {
      restartRecommended = true;
    }
  }

  // 5. Skills
  if (canApplyDomain('skills') && Array.isArray(snapshot.skills)) {
    const keepFiles = new Set();
    for (const skill of snapshot.skills) {
      if (!skill?.id || !normalizeRelPath(skill.id) || !skill.files || typeof skill.files !== 'object') {
        continue;
      }
      for (const [rel, content] of Object.entries(skill.files)) {
        if (typeof content === 'string') {
          const target = 'skills/' + skill.id + '/' + rel;
          keepFiles.add(normalizeRelPath(target));
          addWrite(target, content);
        }
      }
      applied.skills++;
    }
    if (canPruneDomain('skills')) {
      const existingFiles = await listManagedRelFiles(join(targetHome, 'skills'), 'skills', {maxDepth: 5});
      for (const rel of existingFiles) {
        if (!keepFiles.has(rel)) {
          operations.push({action: 'delete', relPath: rel});
        }
      }
    }
  }

  // 6. 扩展安装清单仅用于比较和引导安装，不写其他 App 私有目录。
  if (canApplyDomain('extensions')) warnings.push('扩展安装清单仅支持备份及手动安装引导，未执行扩展写入');

  // 7. 聊天记录（Sessions）
  if (canApplyDomain('sessions') && Array.isArray(snapshot.sessions) && snapshot.sessions.some(s => s?.meta?.syncEntryFormat === 'session:entries')) {
    warnings.push('原生会话条目仅支持备份，未执行不完整的 session.json 恢复');
  } else if (canApplyDomain('sessions') && Array.isArray(snapshot.sessions)) {
    const keepFiles = new Set();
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
            keepFiles.add(normalizeRelPath(target));
            addWrite(target, content);
          }
        }
      } else if ((Array.isArray(session.messages) && session.messages.length > 0) || session.meta) {
        const target = 'sessions/' + session.id + '/session.json';
        keepFiles.add(target);
        addWrite(target, JSON.stringify({id: session.id, meta: session.meta || {}, messages: session.messages || []}, null, 2) + '\n');
      }
      applied.sessions++;
    }
    if (canPruneDomain('sessions')) {
      const existingFiles = await listManagedRelFiles(join(targetHome, 'sessions'), 'sessions', {maxDepth: 3});
      for (const rel of existingFiles) {
        if (!keepFiles.has(rel)) {
          operations.push({action: 'delete', relPath: rel});
        }
      }
    }
  }

  let txResult = {txId: 'sdk-only-' + Date.now().toString(36), backupId: null, modifiedFiles: [], createdFiles: [], deletedFiles: []};
  if (operations.length > 0 && compat.compatible) {
    txResult = await executeTransactionalWrite({
      hostHome: targetHome,
      dataDir: effectiveDataDir,
      operations,
      reason,
      writeHook,
      rollbackHook,
    });
  }

  // SDK 事务式写回助手配置：先两阶段预检取全量写前快照，写入前持久化恢复快照，禁止用 plugin_private 伪装普通用户助手，失败全量补偿并回读确认
  let sdkVerified = true;
  if (canApplyDomain('agents') && Array.isArray(snapshot.agents) && hasSdkAgentWrite) {
    const touchedAgents = [];
    const journal = effectiveDataDir ? createSyncJournal(effectiveDataDir) : null;
    let existingAgentMap = new Map();
    let listedExisting = false;
    if (typeof ctx.agents.list === 'function') {
      try {
        const listRes = await ctx.agents.list({scope: 'all'});
        const list = Array.isArray(listRes?.agents) ? listRes.agents : (Array.isArray(listRes) ? listRes : []);
        listedExisting = true;
        for (const item of list) {
          const aid = typeof item?.id === 'string' ? item.id : (typeof item?.agentId === 'string' ? item.agentId : '');
          if (aid) {
            existingAgentMap.set(aid, item);
          }
        }
      } catch {
        existingAgentMap = new Map();
        listedExisting = false;
      }
    }

    // 阶段 1：写入前统一预检并获取全部已有助手的写前快照，避免第 N 个助手取快照失败时漏补偿前 N-1 个
    const preparedAgents = [];
    for (const agent of snapshot.agents) {
      if (!agent?.id || !agent.config || typeof agent.config !== 'object') {
        continue;
      }
      const existsLocally = listedExisting ? existingAgentMap.has(agent.id) : true;
      if (!existsLocally) {
        if (agent.visibility !== 'plugin_private') {
          warnings.push('目标设备缺少普通用户助手 ' + agent.id + '；已禁止通过 plugin_private 伪装创建，请使用受管脚本恢复并重启生效');
          continue;
        }
        if (typeof ctx.agents.create !== 'function') {
          warnings.push('目标设备不存在助手 ' + agent.id + '，且宿主未提供 agent:create，已跳过');
          continue;
        }
        preparedAgents.push({agent, existsLocally: false, prevConfig: null});
      } else {
        if (typeof ctx.agents.config !== 'function') {
          throw new Error('宿主未提供 agent:config，无法获取写前恢复快照，已禁止写入助手 ' + agent.id);
        }
        const preRes = await ctx.agents.config({agentId: agent.id, scope: 'all'});
        if (!preRes || preRes.error) {
          throw new Error('无法获取助手 ' + agent.id + ' 的写前恢复快照（' + String(preRes?.error || 'empty') + '），已禁止写入');
        }
        const prevConfig = preRes.config && typeof preRes.config === 'object' ? preRes.config : preRes;
        preparedAgents.push({agent, existsLocally: true, prevConfig});
      }
    }

    // 阶段 2：全量纳入单一事务 try/catch，写入前持久化恢复快照，失败时逆序全量补偿并逐项回读验证
    try {
      for (const item of preparedAgents) {
        let targetAgentId = item.agent.id;
        let newlyCreated = false;
        if (!item.existsLocally) {
          const createdRes = await ctx.agents.create({
            id: item.agent.id,
            name: item.agent.profile?.name || item.agent.id,
            yuan: item.agent.profile?.yuan || undefined,
          });
          if (createdRes?.error || !createdRes?.agent?.id) {
            throw new Error('agent:create(' + item.agent.id + ') 失败：' + String(createdRes?.error || '未返回 agent.id'));
          }
          targetAgentId = createdRes.agent.id;
          newlyCreated = true;
        }

        touchedAgents.push({agentId: targetAgentId, prevConfig: item.prevConfig, newlyCreated});
        // 写入前将恢复快照持久化至事务日志，防止进程中断后丢失回滚依据
        if (journal) {
          await journal.write({
            txId: txResult.txId,
            type: reason + ':sdk-agents',
            state: TX_STATES.APPLYING,
            startedAt: new Date().toISOString(),
            backupId: txResult.backupId,
            hostHome: targetHome,
            sdkTouched: touchedAgents.map((t) => ({agentId: t.agentId, newlyCreated: t.newlyCreated, prevConfig: t.prevConfig})),
          });
        }

        const res = await ctx.agents.updateConfig({agentId: targetAgentId, scope: 'all', partial: item.agent.config});
        if (res?.error || res?.ok === false) {
          throw new Error('agent:update-config 返回失败：' + String(res?.error || 'ok=false'));
        }
        if (typeof ctx.agents.config === 'function') {
          const verifyRes = await ctx.agents.config({agentId: targetAgentId, scope: 'all'});
          if (!verifyRes || verifyRes.error) {
            throw new Error('agent:config 回读失败：' + String(verifyRes?.error || 'empty'));
          }
          const liveCfg = verifyRes.config && typeof verifyRes.config === 'object' ? verifyRes.config : verifyRes;
          for (const [k, v] of Object.entries(item.agent.config)) {
            if (JSON.stringify(liveCfg?.[k]) !== JSON.stringify(v)) {
              throw new Error('agent:config 回读校验不一致：' + targetAgentId + '.' + k);
            }
          }
        }
        sdkApplied.push((newlyCreated ? 'agent:create+update-config:' : 'agent:update-config:') + targetAgentId);
      }
    } catch (e) {
      sdkVerified = false;
      let allCompensatedAndVerified = true;
      for (const item of [...touchedAgents].reverse()) {
        if (item.newlyCreated) {
          if (typeof ctx.agents.purge === 'function') {
            try {
              const pr = await ctx.agents.purge({agentId: item.agentId, scope: 'all'});
              if (pr?.error || pr?.ok === false) {
                allCompensatedAndVerified = false;
                continue;
              }
              // purge 后必须回读确认目标助手已彻底删除，未确认绝不标记 ROLLED_BACK
              if (typeof ctx.agents.list === 'function') {
                const afterList = await ctx.agents.list({scope: 'all', lifecycle: 'all'});
                const arr = Array.isArray(afterList?.agents) ? afterList.agents : (Array.isArray(afterList) ? afterList : []);
                if (arr.some((a) => (a?.id || a?.agentId) === item.agentId)) {
                  allCompensatedAndVerified = false;
                }
              }
            } catch {
              allCompensatedAndVerified = false;
            }
          } else {
            allCompensatedAndVerified = false;
          }
          continue;
        }
        if (!item.prevConfig) {
          allCompensatedAndVerified = false;
          continue;
        }
        try {
          const comp = await ctx.agents.updateConfig({agentId: item.agentId, scope: 'all', partial: item.prevConfig});
          if (comp?.error || comp?.ok === false) {
            allCompensatedAndVerified = false;
            continue;
          }
          if (typeof ctx.agents.config === 'function') {
            const afterComp = await ctx.agents.config({agentId: item.agentId, scope: 'all'});
            if (!afterComp || afterComp.error) {
              allCompensatedAndVerified = false;
              continue;
            }
            const liveAfter = afterComp.config && typeof afterComp.config === 'object' ? afterComp.config : afterComp;
            for (const [k, v] of Object.entries(item.prevConfig)) {
              if (JSON.stringify(liveAfter?.[k]) !== JSON.stringify(v)) {
                allCompensatedAndVerified = false;
              }
            }
          }
        } catch {
          allCompensatedAndVerified = false;
        }
      }
      if (journal) {
        await journal.write({
          txId: txResult.txId,
          type: reason + ':sdk-agents',
          state: allCompensatedAndVerified ? TX_STATES.ROLLED_BACK : TX_STATES.RECOVERY_REQUIRED,
          startedAt: new Date().toISOString(),
          backupId: txResult.backupId,
          hostHome: targetHome,
          sdkTouched: touchedAgents.map((t) => ({agentId: t.agentId, newlyCreated: t.newlyCreated, prevConfig: t.prevConfig})),
          error: 'SDK 助手写回失败（' + (e?.message || '未知错误') + '）；' + (allCompensatedAndVerified ? '补偿回读已验证' : '补偿未能完全验证，需人工处理'),
        });
      }
      const err = new Error('SDK 助手写回校验失败：' + (e?.message || '未知错误'));
      err.sdkVerified = false;
      err.rolledBack = allCompensatedAndVerified;
      err.recoveryRequired = !allCompensatedAndVerified;
      throw err;
    }
  }

  if (finalizeJournal && effectiveDataDir) {
    const journal = createSyncJournal(effectiveDataDir);
    const current = await journal.read();
    if (current && current.txId === txResult.txId) {
      await journal.write({...current, state: TX_STATES.COMPLETED});
    }
  }

  return {
    txId: txResult.txId,
    hostHome: targetHome,
    adapterId: ADAPTER_ID,
    backupId: txResult.backupId,
    applied,
    filesWritten: [...txResult.modifiedFiles, ...txResult.createdFiles],
    filesDeleted: txResult.deletedFiles,
    sdkApplied,
    sdkVerified,
    sdkRollbackNote: '磁盘文件回滚不等同于 SDK 运行时状态回滚',
    warnings,
    restartRecommended,
    reloadPolicy: compat.reloadPolicy,
  };
}

// Mixed rollback is idempotent and always retains the original combined backup.
// It deliberately does not create a new redo entry; drift is rejected on both
// surfaces. If interrupted, recovery resumes against the same encrypted state.
async function restoreMixedAgentBackup(ctx,loaded,{hostHome,dataDir}){
  const runtime=await detectRuntimeCapability(ctx);
  if(!runtime.available)throw Error('混合备份必须通过受管运行时恢复');
  const journal=createSyncJournal(dataDir),tx={type:'mixed-agents-rollback',txId:'rollback-'+loaded.meta.id,backupId:loaded.meta.id,hostHome,startedAt:new Date().toISOString()};
  const undo=await prepareNativeAgentUndo(ctx,loaded);
  // Detect disk drift before the first SDK mutation. The worker checks again
  // during actual rollback; a race still fails closed with the original ID.
  await runRuntimeRollback({...ctx,dataDir},{hostHome,backupId:loaded.meta.id,recovery:true,preserveMixedBackup:true,validateOnly:true});
  await journal.write({...tx,state:TX_STATES.PREPARED});
  try{
    await executePreparedNativeChanges(ctx,undo);
    const result=await runRuntimeRollback({...ctx,dataDir},{hostHome,backupId:loaded.meta.id,recovery:true,preserveMixedBackup:true});
    await journal.write({...tx,state:TX_STATES.ROLLED_BACK});
    return {restoredBackupId:loaded.meta.id,newBackupId:null,filesRestored:result.writtenFiles||[],filesRemoved:result.filesDeleted||[],sdkApplied:nativeAppliedLabels(undo),restartRecommended:Boolean(result.restartRequired)};
  }catch(e){
    await journal.write({...tx,state:TX_STATES.RECOVERY_REQUIRED,error:'混合备份回滚未完全验证'});
    throw e;
  }
}
// 从指定加密历史备份完整恢复（同时恢复旧文件内容并移除原本不存在的新建文件）
export async function restoreFromEncryptedBackup({ctx, dataDir, backupId, hostHome, recovery = false} = {}) {
  const backupStore = createEncryptedBackupStore(dataDir);
  const loaded = await backupStore.load(backupId);
  const targetHome = hostHome || loaded.meta?.hostHome;
  if (!targetHome) {
    throw new Error('备份缺少目标宿主目录信息');
  }
  if (loaded.meta?.hostHome && resolve(loaded.meta.hostHome) !== resolve(targetHome)) throw new Error('历史备份不属于当前宿主目录');
  if (Array.isArray(loaded.nativeAgents)&&loaded.meta?.runtime) return restoreMixedAgentBackup(ctx,loaded,{hostHome:targetHome,dataDir});
  if (Array.isArray(loaded.nativeAgents)) return rollbackNativeAgentConfig(ctx,loaded,{hostHome:targetHome,dataDir,recovery});
  const runtime = await detectRuntimeCapability(ctx);
  const compat = ctx ? await detectHostCompatibility(ctx, {hostHome: targetHome, dataDir}) : null;
  if (loaded.meta?.runtime || (runtime.available && !compat?.compatible)) {
    if (!runtime.available) throw new Error('此备份必须通过受管运行时回滚，请先授权运行时');
    const result = await runRuntimeRollback({...ctx, dataDir}, {hostHome: targetHome, backupId, recovery});
    return {restoredBackupId: backupId, newBackupId: result.backupId || null,
      filesRestored: result.writtenFiles || [], filesRemoved: result.filesDeleted || [], restartRecommended: result.restartRequired};
  }
  if (Object.values(loaded.files || {}).some(v => typeof v !== 'string')) throw new Error('二进制备份必须通过受管运行时回滚');
  const operations = Object.entries(loaded.files || {}).map(([relPath, content]) => ({action: 'write', relPath, content}));
  for (const absent of loaded.absentPaths || []) {
    operations.push({action: 'delete', relPath: absent});
  }
  const txResult = await executeTransactionalWrite({
    hostHome: targetHome,
    dataDir,
    operations,
    reason: 'rollback:' + backupId,
  });
  const journal = createSyncJournal(dataDir);
  const cur = await journal.read();
  if (cur && cur.txId === txResult.txId) {
    await journal.write({...cur, state: TX_STATES.COMPLETED});
  }
  return {
    restoredBackupId: backupId,
    newBackupId: txResult.backupId,
    filesRestored: [...txResult.modifiedFiles, ...txResult.createdFiles],
    filesRemoved: txResult.deletedFiles,
  };
}

export async function inspectHostStatus(ctx, {hostHome, dataDir} = {}) {
  const compat = await detectHostCompatibility(ctx, {hostHome, dataDir: dataDir ?? ctx?.dataDir});
  const domains = {};
  for (const name of ['models.json', 'provider-catalog.json', 'auth.json', 'config.json', 'settings.json', 'agents', 'roles', 'skills', 'extensions', 'apps', 'plugins', 'sessions', 'session-manifest.db', 'studios']) {
    domains[name] = compat.exists ? await pathExists(join(compat.hostHome, name)) : false;
  }
  const journal = createSyncJournal(dataDir ?? ctx?.dataDir);
  const recovery = await journal.checkRecovery();
  return {
    adapterId: compat.adapterId,
    hostHome: compat.hostHome,
    source: compat.source,
    exists: compat.exists,
    writable: compat.writable,
    accessError: compat.accessError,
    detectedVersion: compat.detectedVersion,
    compatibilityTier: compat.compatibilityTier,
    compatible: compat.compatible,
    sdkSyncAvailable: compat.sdkSyncAvailable,
    layers: compat.layers,
    domainCapabilities: compat.domainCapabilities,
    reason: compat.reason,
    reloadPolicy: compat.reloadPolicy,
    domains,
    needsRecovery: recovery.needsRecovery,
    lastJournal: recovery.journal,
  };
}
