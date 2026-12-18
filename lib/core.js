import {sessionDays} from './portable-sessions.js';
import {randomBytes,scrypt,createCipheriv,createDecipheriv} from 'node:crypto';
import {promisify} from 'node:util';
import {gunzipSync,gzipSync} from 'node:zlib';
import {
  DOMAIN_STATUSES,
  SYNC_DOMAINS,
  collectHostDomains,
  readHostProviderFiles,
  resolveHostHome,
  sanitizeModelSpec,
} from './host-store.js';
import {runRuntimeCollect} from './runtime-runner.js';
import {isShardBundle,sealShards,openShards} from './session-shards.js';
import {extensionInventoryLabel} from './extension-inventory.js';
import {MCP_CONFIG,MCP_KEYS} from './portable-mcp.js';
import {streamMeta,PACKAGE_PART} from './package-stream.js';

const derive = promisify(scrypt);
const MAX_V1 = 750000;
const MAX_V2_RAW = 8 * 1024 * 1024;
const MAX_V2_CIPHER = 3 * 1024 * 1024;
const AAD_V1 = Buffer.from('hanako-sync:v1:scrypt:aes-256-gcm');
const AAD_V2 = Buffer.from('hanako-sync:v2:scrypt:aes-256-gcm');

export class SyncError extends Error {}

function fail(m) {
  throw new SyncError(m);
}

const opts = {N: 65536, r: 8, p: 1, maxmem: 96 * 1024 * 1024};

function passwordOK(p) {
  if (typeof p !== 'string' || p.length < 16 || p.length > 1024) {
    fail('同步密码至少16字符，建议使用随机密码或长口令');
  }
}

function b64(s, n, maxLen = MAX_V2_CIPHER * 2) {
  if (typeof s !== 'string' || s.length > maxLen || !/^[A-Za-z0-9+/]*={0,2}$/.test(s)) {
    fail('备份格式不正确');
  }
  const b = Buffer.from(s, 'base64');
  if (b.toString('base64') !== s || (n !== undefined && b.length !== n)) {
    fail('备份格式不正确');
  }
  return b;
}

function string(v, max = 4096) {
  return typeof v === 'string' && v.length <= max ? v : '';
}

function validateNamedList(list, label) {
  if (!Array.isArray(list)) {
    fail(label + '数据不合法');
  }
  const ids = new Set();
  for (const item of list) {
    if (!item || typeof item !== 'object' || !string(item.id, 256) || ids.has(item.id)) {
      fail(label + '数据不合法');
    }
    ids.add(item.id);
  }
}

// 校验 v1/v2 快照结构，含 v2 的 scope 与 domainStatus 数据域隔离字段
export function validateSnapshot(s) {
  if (!s || (s.version !== 1 && s.version !== 2) || !Array.isArray(s.providers) || typeof s.createdAt !== 'string' || !Number.isFinite(Date.parse(s.createdAt))) {
    fail('不支持的快照格式');
  }
  const ids = new Set();
  for (const p of s.providers) {
    if (!p || !string(p.id, 256) || ids.has(p.id) || !Array.isArray(p.models) || !p.models.every((m) => typeof m === 'string' && m.length > 0 && m.length <= 512) || typeof p.baseUrl !== 'string' || typeof p.api !== 'string' || (p.apiKey !== undefined && (typeof p.apiKey !== 'string' || p.apiKey.length > 16384))) {
      fail('供应商数据不合法');
    }
    if (p.modelSpecs !== undefined && (!p.modelSpecs || typeof p.modelSpecs !== 'object' || Array.isArray(p.modelSpecs))) {
      fail('模型参数数据不合法');
    }
    ids.add(p.id);
  }
  if (s.version === 2) {
    if (s.scope !== undefined && (!Array.isArray(s.scope) || s.scope.some((d) => !SYNC_DOMAINS.includes(d)))) {
      fail('快照同步范围不合法');
    }
    if (s.domainStatus !== undefined) {
      if (!s.domainStatus || typeof s.domainStatus !== 'object' || Array.isArray(s.domainStatus)) {
        fail('数据域状态不合法');
      }
      for (const [k, v] of Object.entries(s.domainStatus)) {
        if (!SYNC_DOMAINS.includes(k) || !DOMAIN_STATUSES.includes(v)) {
          fail('数据域状态值不合法');
        }
      }
    }
    if (s.agents !== undefined) {
      validateNamedList(s.agents, '助手');
    }
    if (s.roles !== undefined) {
      validateNamedList(s.roles, '角色');
    }
    if (s.skills !== undefined) {
      validateNamedList(s.skills, 'Skills');
    }
    if (s.extensions !== undefined) {
      validateNamedList(s.extensions, '扩展');
    }
    {
      for(const item of [...(s.extensions||[]),...(s.roles||[])]){const p=item.packageBackup;if(p?.stream){const meta=streamMeta(p.stream);if(!meta||!['archive','directory'].includes(p.mode)||!Number.isSafeInteger(p.size)||p.size<1||meta.chunks!==Math.ceil(p.size/PACKAGE_PART)||!(/^[a-f0-9]{64}$/.test(p.sha256||''))||Object.hasOwn(p,'data'))fail('流式安装包索引无效');}}
    }
    if (s.workspaces !== undefined) validateNamedList(s.workspaces, '工作区规则');
    if (s.schedules !== undefined) validateNamedList(s.schedules, '定时任务');
    if (s.sessions !== undefined) {
      validateNamedList(s.sessions, '聊天记录');
    }
    if (s.settings !== undefined && (!s.settings || typeof s.settings !== 'object' || Array.isArray(s.settings))) {
      fail('全局设置数据不合法');
    }
  }
  return s;
}

// 端到端加密快照（v1 保持原格式兼容，v2 自动 gzip 压缩后 AES-256-GCM 加密）
export async function seal(s, password, {previousEnvelope = null, shardSessions = false} = {}) {
  passwordOK(password);
  validateSnapshot(s);
  if (s.version === 2 && (s.extensions?.some(x=>typeof x.packageBackup?.data==='string') || ((shardSessions || isShardBundle(previousEnvelope)) && (s.sessions?.length || isShardBundle(previousEnvelope))))) {
    return sealShards(s,password,previousEnvelope);
  }
  const isV2 = s.version === 2;
  const jsonBuf = Buffer.from(JSON.stringify(s));
  if (!isV2 && jsonBuf.length > MAX_V1) {
    jsonBuf.fill(0);
    fail('快照过大');
  }
  if (isV2 && jsonBuf.length > MAX_V2_RAW) {
    jsonBuf.fill(0);
    fail('快照过大，请精简聊天记录或取消勾选部分数据域');
  }
  const payload = isV2 ? gzipSync(jsonBuf, {level: 6}) : jsonBuf;
  if (isV2) {
    jsonBuf.fill(0);
    if (payload.length > MAX_V2_CIPHER) {
      payload.fill(0);
      fail('压缩后的快照仍超出仓库单文件限制');
    }
  }
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = await derive(password, salt, 32, opts);
  try {
    const c = createCipheriv('aes-256-gcm', key, iv);
    c.setAAD(isV2 ? AAD_V2 : AAD_V1);
    const data = Buffer.concat([c.update(payload), c.final()]);
    const env = {
      version: isV2 ? 2 : 1,
      kdf: 'scrypt-65536-8-1',
      cipher: 'aes-256-gcm',
      salt: salt.toString('base64'),
      iv: iv.toString('base64'),
      tag: c.getAuthTag().toString('base64'),
      data: data.toString('base64'),
    };
    if (isV2) {
      env.encoding = 'gzip';
    }
    return JSON.stringify(env);
  } finally {
    key.fill(0);
    payload.fill(0);
  }
}

// 解密并校验 v1 或 v2 加密快照
export async function openSnapshot(envelope, password) {
  passwordOK(password);
  if (typeof envelope === 'string' && envelope.length <= 100*1024*1024 && isShardBundle(envelope)) {
    try { return validateSnapshot(await openShards(envelope,password)); }
    catch { fail('分片备份解密失败：密码错误、分片缺失或数据被修改'); }
  }
  if (typeof envelope !== 'string' || envelope.length > MAX_V2_CIPHER * 2) {
    fail('备份过大或格式错误');
  }
  let e;
  try {
    e = JSON.parse(envelope);
  } catch {
    fail('备份格式错误');
  }
  if ((e?.version !== 1 && e?.version !== 2) || e.kdf !== 'scrypt-65536-8-1' || e.cipher !== 'aes-256-gcm') {
    fail('不支持的加密格式');
  }
  const isV2 = e.version === 2;
  const maxCipher = isV2 ? MAX_V2_CIPHER : MAX_V1;
  const salt = b64(e.salt, 16, maxCipher * 2);
  const iv = b64(e.iv, 12, maxCipher * 2);
  const tag = b64(e.tag, 16, maxCipher * 2);
  const data = b64(e.data, undefined, maxCipher * 2);
  if (data.length > maxCipher) {
    fail('备份过大');
  }
  const key = await derive(password, salt, 32, opts);
  let decrypted;
  let plain;
  try {
    const d = createDecipheriv('aes-256-gcm', key, iv);
    d.setAAD(isV2 ? AAD_V2 : AAD_V1);
    d.setAuthTag(tag);
    decrypted = Buffer.concat([d.update(data), d.final()]);
    plain = e.encoding === 'gzip' ? gunzipSync(decrypted, {maxOutputLength: MAX_V2_RAW}) : decrypted;
    if (plain.length > MAX_V2_RAW) {
      fail('解压后的快照过大');
    }
    return validateSnapshot(JSON.parse(plain.toString('utf8')));
  } catch (err) {
    if (err instanceof SyncError) {
      throw err;
    }
    fail('解密失败：密码错误、数据被修改或格式不兼容');
  } finally {
    key.fill(0);
    decrypted?.fill(0);
    if (plain && plain !== decrypted) {
      plain.fill(0);
    }
  }
}

export function hostFailure(e, cap = '') {
  const msg = typeof e?.message === 'string' ? e.message : '';
  const code = typeof e?.code === 'string' && /^[A-Z][A-Z0-9_]{2,79}$/.test(e.code) ? e.code : '';
  if (code === 'RUNTIME_NONZERO_EXIT' && e?.probeStage) {
    const reasons = {
      PROBE_DIRECTORY_PROTECTED: '探测目录与受保护宿主目录重叠',
      PROBE_DIRECTORY_INVALID: '探测路径无效或包含符号链接/Junction',
      PROBE_DIRECTORY_NOT_EMPTY: '外部探测目录不是空目录',
      EACCES: '文件访问被拒绝',
      EPERM: '文件操作未获许可',
      ENOENT: '文件或目录不存在',
    };
    const reason = Object.hasOwn(reasons, e.probeErrorCode) ? reasons[e.probeErrorCode] : '脚本启动或执行异常';
    const stage = e.probeStage === 'worker' ? '脚本执行' : '启动/加密通信';
    const exitCode = Number.isInteger(e.exitCode) ? String(e.exitCode) : 'unknown';
    return '受管探测失败：' + reason + '（阶段：' + stage + '，退出码：' + exitCode + '，' + code + '）';
  }
  if (e?.kind === 'permission' || /denied|permission|capabilit|forbidden|unauthoriz|权限|未授权|拒绝/i.test(msg + ' ' + code)) {
    return '宿主拒绝调用' + (cap ? '；请确认 ' + cap + ' 已授权' : '') + (code ? '（' + code + '）' : '');
  }
  if (/not a function|undefined|not supported|unknown (request|method)|not available/i.test(msg + ' ' + code)) {
    return '宿主接口不可用' + (code ? '（' + code + '）' : '');
  }
  return '宿主调用失败' + (code ? '（' + code + '）' : '');
}

// Prefer the official SDK model:list query, not the separate runtime models.list method.
export function errorMetadata(e) {
  const result = {};
  for (const k of ['code', 'kind', 'capability', 'operation', 'appId']) {
    const v = e?.[k];
    if (typeof v === 'string' && /^[A-Za-z0-9_.:/-]{1,128}$/.test(v)) {
      result[k] = v;
    }
  }
  return result;
}

export async function queryModelDirectory(ctx) {
  if (typeof ctx.models?.listAvailable === 'function') {
    return await ctx.models.listAvailable({});
  }
  if (typeof ctx.models?.list === 'function') {
    return await ctx.models.list();
  }
  throw new SyncError('宿主模型目录接口不可用');
}

export async function listModels(ctx) {
  try {
    return await queryModelDirectory(ctx);
  } catch (e) {
    const meta = errorMetadata(e);
    const required = meta.capability || 'app/models.read';
    throw new SyncError('模型目录：' + hostFailure(e, required), {cause: e});
  }
}

const DOMAIN_ALIASES = {models: 'providers'};

export function normalizeDomains(domains) {
  if (domains === null || domains === undefined) {
    return [...SYNC_DOMAINS];
  }
  if (!Array.isArray(domains) || domains.length === 0) {
    fail('至少选择一个同步数据域');
  }
  const normalized = [];
  const unknown = [];
  for (const raw of domains) {
    const mapped = typeof raw === 'string' ? (DOMAIN_ALIASES[raw] || raw) : String(raw);
    if (SYNC_DOMAINS.includes(mapped)) {
      normalized.push(mapped);
    } else {
      unknown.push(String(raw));
    }
  }
  if (unknown.length > 0) {
    fail('不支持的数据域：' + unknown.join(', '));
  }
  return [...new Set(normalized)];
}

function isPermissionDeniedError(err) {
  const cause = err?.cause ?? err;
  const meta = errorMetadata(cause);
  const msg = String(err?.message || '') + ' ' + String(cause?.message || '');
  return meta.kind === 'permission' || meta.code === 'APP_CAPABILITY_DENIED' || /denied|permission|拒绝/i.test(msg);
}

// 采集本地快照（支持 v1 兼容模式及 v2 全量数据域隔离模式）
export async function collect(ctx, includeKeys = [], {allowEmpty = false, full = false, domains = null, hostHome = null, sessionListOnly = false, sessionCache = null} = {}) {
  if (!Array.isArray(includeKeys) || includeKeys.some((x) => typeof x !== 'string')) {
    fail('供应商选择错误');
  }
  const useV2 = full || Array.isArray(domains);
  const activeDomains = useV2 ? normalizeDomains(domains) : ['providers'];
  const resolvedHome = useV2 ? await resolveHostHome({hostHome, dataDir: ctx?.dataDir}) : null;
  const map = new Map();
  let providerFiles = {};
  const domainStatus = {};
  for (const d of SYNC_DOMAINS) {
    domainStatus[d] = activeDomains.includes(d) ? 'complete' : 'excluded';
  }

  // 当宿主提供受管 Node.js runtime 时优先经官方授权脚本采集完整可移植配置，不可用时回退 SDK 部分投影并明确标记 partial
  let runtimeCollected = null;
  let runtimeCollectError = null;
  if (useV2 && typeof ctx?.runtime?.start === 'function' && ctx?.dataDir) {
    try {
      const rtDomains = activeDomains.filter((d) => ['providers', 'agents', 'roles', 'settings', 'extensions', 'skills', 'schedules','workspaces'].includes(d));
      if (rtDomains.length > 0) {
        runtimeCollected = await runRuntimeCollect(ctx, {hostHome, domains: rtDomains, includeKeys});
      }
    } catch (err) {
      runtimeCollectError = err?.message || '受管运行时采集不可用';
    }
  }

  const sdkAvailableProviderIds = new Set();
  const sdkAvailableModelIds = new Set();
  let sdkOnlyModelCount = 0;
  const sdkOnlyProviderIds = new Set();
  let providersSourceMode = 'sdk-partial';
  let providersSealed = false;

  if (activeDomains.includes('providers')) {
    let sdkModels = [];
    let sdkFailed = null;
    let sdkPermissionDenied = false;
    try {
      const r = await listModels(ctx);
      if (!Array.isArray(r?.models)) {
        fail('宿主返回的模型格式不兼容');
      }
      sdkModels = r.models;
    } catch (e) {
      sdkFailed = e;
      sdkPermissionDenied = isPermissionDeniedError(e);
    }

    if (sdkPermissionDenied) {
      domainStatus.providers = 'denied';
      if (!useV2) {
        throw sdkFailed;
      }
    } else {
      let hostStatus = 'complete';
      if (runtimeCollected && runtimeCollected.domainStatus?.providers === 'complete') {
        providersSourceMode = 'runtime-complete';
        for (const p of runtimeCollected.providers || []) {
          map.set(p.id, {
            id: p.id,
            models: [...(p.models || [])],
            modelSpecs: p.modelSpecs ? {...p.modelSpecs} : {},
            baseUrl: p.baseUrl || '',
            api: p.api || '',
            extra: p.extra ? {...p.extra} : undefined,
            apiKey: p.apiKey,
            hasApiKey: p.hasApiKey === true,
            isOAuth: p.isOAuth === true,
            configured: true,
            enabled: p.enabled !== false,
            available: false,
          });
        }
      } else if (runtimeCollected && runtimeCollected.domainStatus?.providers === 'sealed') {
        providersSourceMode = 'sealed-sdk-partial';
        providersSealed = true;
        hostStatus = 'partial';
      } else if (useV2 && resolvedHome?.exists) {
        providersSourceMode = 'fs-complete';
        const hostRes = await readHostProviderFiles(resolvedHome.path, {includeKeys, allowLocalKeyRead: false});
        providerFiles = hostRes.rawFiles;
        hostStatus = hostRes.status;
        for (const [pid, item] of hostRes.providersMap.entries()) {
          map.set(pid, {...item, configured: true, enabled: item.extra?.enabled !== false, available: false});
        }
      } else if (useV2 && runtimeCollectError) {
        providersSourceMode = 'sdk-partial';
        hostStatus = 'partial';
      }

      if (sdkFailed && !map.size && !useV2) {
        throw sdkFailed;
      }

      for (const m of sdkModels) {
        const id = string(m?.provider, 256);
        const model = string(m?.id, 512);
        if (!id || !model) {
          continue;
        }
        sdkAvailableProviderIds.add(id);
        const sdkKey = JSON.stringify([id, model]);
        if (sdkAvailableModelIds.has(sdkKey)) continue;
        sdkAvailableModelIds.add(sdkKey);
        if (providersSourceMode === 'runtime-complete') {
          // Catalog is authoritative for portable definitions; live models are observation only.
          if (!map.has(id)) sdkOnlyProviderIds.add(id);
          if (!map.get(id)?.models.includes(model)) sdkOnlyModelCount++;
          if (map.has(id)) map.get(id).available = true;
          continue;
        }
        if (!map.has(id)) {
          map.set(id, {id, models: [], modelSpecs: {}, baseUrl: '', api: '', configured: false, enabled: true, available: true});
        }
        const p = map.get(id);
        p.available = true;
        if (!p.models.includes(model)) {
          p.models.push(model);
        }
        const spec = sanitizeModelSpec(m);
        if (spec) {
          p.modelSpecs = p.modelSpecs || {};
          p.modelSpecs[model] = {...(p.modelSpecs[model] || {}), ...spec};
        }
      }

      if (hostStatus === 'failed' && sdkModels.length === 0) {
        domainStatus.providers = 'failed';
      } else if (hostStatus === 'partial' || (sdkFailed && map.size > 0 && providersSourceMode !== 'runtime-complete')) {
        domainStatus.providers = 'partial';
      } else if (sdkFailed && map.size === 0) {
        domainStatus.providers = 'failed';
      }

      for (const id of includeKeys) {
        if (!map.has(id)) {
          fail('选择的供应商不存在，请刷新');
        }
      }

      for (const p of map.values()) {
        p.models.sort();
        if (!includeKeys.includes(p.id) || p.isOAuth || /oauth|codex/i.test(p.id)) {
          continue;
        }
        // Catalog read already handles opt-in ordinary keys. Do not fetch OAuth or
        // mutate authoritative base URL/API from an unrelated live credential projection.
        if (providersSourceMode === 'runtime-complete') continue;
        let c = null;
        if (typeof ctx?.bus?.request === 'function') {
          try {
            c = await ctx.bus.request('provider:credentials', {providerId: p.id});
          } catch (e) {
            fail('provider:credentials：' + hostFailure(e, 'app/provider.credentials.read'));
          }
        }
        if (c?.error) {
          const errors = {
            service_not_configured: '供应商未配置',
            account_state_changed: '账号状态已变化，请刷新后重新选择',
            account_identity_unavailable: '无法确认账号身份',
            platform_provider_storage_invalid: '宿主凭据存储异常',
            credential_refresh_failed: '宿主凭据刷新失败',
          };
          fail(errors[c.error] || '宿主未返回可用凭据');
        }
        if (c?.oauth || c?.accessToken || c?.refreshToken || c?.accountId || c?.authType === 'oauth' || c?.type === 'oauth' || /oauth|codex/i.test(p.id)) {
          continue;
        }
        if ((!c || !string(c.apiKey, 16384)) && useV2 && resolvedHome?.exists) {
          const fallbackHost = await readHostProviderFiles(resolvedHome.path, {includeKeys: [p.id], allowLocalKeyRead: true});
          const hostProvider = fallbackHost.providersMap.get(p.id);
          if (hostProvider?.apiKey) {
            c = {apiKey: hostProvider.apiKey, baseUrl: hostProvider.baseUrl || p.baseUrl, api: hostProvider.api || p.api};
          }
        }
        if (!c || !string(c.apiKey, 16384) || !string(c.baseUrl)) {
          continue;
        }
        p.baseUrl = string(c.baseUrl);
        p.api = string(c.api);
        p.apiKey = c.apiKey;
      }
    }
  }

  const providers = [...map.values()].sort((a, b) => a.id.localeCompare(b.id)).map((p) => {
    const out = {id: p.id, models: p.models, baseUrl: p.baseUrl || '', api: p.api || ''};
    if (useV2 && p.modelSpecs && Object.keys(p.modelSpecs).length > 0) {
      out.modelSpecs = p.modelSpecs;
    }
    if (useV2 && p.extra && Object.keys(p.extra).length > 0) {
      out.extra = p.extra;
    }
    if (p.apiKey !== undefined) {
      out.apiKey = p.apiKey;
    }
    return out;
  });

  if (!useV2) {
    if (!providers.length && !allowEmpty) {
      fail('没有读取到模型，停止备份以免覆盖正常数据');
    }
    return validateSnapshot({version: 1, createdAt: new Date().toISOString(), providers});
  }

  // When managed collection supplied a usable projection, do not scan the
  // same filesystem again through the fallback adapter. SDK agents still run.
  const rtStatus=runtimeCollected?.domainStatus||{};
  const rtCovered=new Set(['roles','settings','extensions','skills','schedules'].filter(d=>rtStatus[d]==='complete'||(['roles','extensions','settings','schedules'].includes(d)&&rtStatus[d]==='partial')));
  const hostDomains = await collectHostDomains(ctx, resolvedHome?.path, activeDomains.filter(d=>!rtCovered.has(d)), {sessionListOnly, sessionCache,runtimeAgentFiles:['complete','partial'].includes(rtStatus.agents),workspaceMounts:runtimeCollected?.workspaceMounts,workspaceMountsIncomplete:runtimeCollected?.workspaceMountsIncomplete});
  for (const [d, st] of Object.entries(hostDomains.domainStatus || {})) {
    domainStatus[d] = st;
  }

  // 当受管脚本采集成功时，融合完整的普通助手文件、全局可移植设置、过滤后的扩展清单与 Skills
  if (runtimeCollected) {
    if (activeDomains.includes('agents') && ['complete','partial'].includes(runtimeCollected.domainStatus?.agents)) {
      const sdkAgentMap = new Map((hostDomains.agents || []).map((a) => [a.id, a]));
      const diagnostic = hostDomains.domainDiagnostics?.agents;
      const approvedIds = new Set(diagnostic?.sdkUserAgentIds || []);
      const mergedAgents = [];
      for (const rtAgent of runtimeCollected.agents || []) {
        if (!approvedIds.has(rtAgent.id)) continue;
        const sdkA = sdkAgentMap.get(rtAgent.id);
        mergedAgents.push({
          id: rtAgent.id,
          visibility: 'user',
          profile: sdkA?.profile || null,
          config: sdkA?.config || null,
          files: rtAgent.files || {},
          avatars: rtAgent.avatars || {},
          ...(rtAgent.portableFileScope==='runtime-v1'?{portableFileScope:'runtime-v1'}:{}),
        });
      }
      if (diagnostic?.sdkListComplete) {
        // Keep SDK-only projections when the worker excluded a credential-bearing file.
        if (runtimeCollected.domainStatus.agents === 'partial') {
          const present = new Set(mergedAgents.map(a => a.id));
          for (const id of approvedIds) if (!present.has(id)) {
            const sdkA = sdkAgentMap.get(id);
            if (sdkA) mergedAgents.push({id, visibility:'user', profile:sdkA.profile || null, config:sdkA.config || null, files:{}, avatars:{}});
          }
        }
        hostDomains.agents = mergedAgents;
        domainStatus.agents = runtimeCollected.domainStatus.agents === 'complete' && domainStatus.agents === 'complete' && mergedAgents.length === approvedIds.size ? 'complete' : 'partial';
      } else if (!['denied', 'failed'].includes(domainStatus.agents)) {
        domainStatus.agents = 'partial';
      }
    }
    if (activeDomains.includes('roles') && ['complete','partial'].includes(runtimeCollected.domainStatus?.roles)) {
      hostDomains.roles=runtimeCollected.roles||[];
      domainStatus.roles=runtimeCollected.domainStatus.roles;
    }
    if (activeDomains.includes('settings') && ['complete','partial'].includes(runtimeCollected.domainStatus?.settings)) {
      hostDomains.settings = runtimeCollected.settings || {};
      domainStatus.settings = runtimeCollected.domainStatus.settings;
    }
    if (activeDomains.includes('extensions') && ['complete','partial'].includes(runtimeCollected.domainStatus?.extensions)) {
      hostDomains.extensions = runtimeCollected.extensions || [];
      domainStatus.extensions = runtimeCollected.domainStatus.extensions;
    }
    if (activeDomains.includes('schedules') && ['complete','partial'].includes(runtimeCollected.domainStatus?.schedules)) {
      hostDomains.schedules=runtimeCollected.schedules||[];
      domainStatus.schedules=runtimeCollected.domainStatus.schedules;
    }
    if (activeDomains.includes('skills') && runtimeCollected.domainStatus?.skills === 'complete') {
      hostDomains.skills = runtimeCollected.skills || [];
      domainStatus.skills = 'complete';
    }
  }

  const totalItems = providers.length
    + hostDomains.agents.length
    + hostDomains.roles.length
    + Object.keys(hostDomains.settings).length
    + hostDomains.skills.length
    + hostDomains.extensions.length
    + hostDomains.workspaces.length + hostDomains.schedules.length + hostDomains.sessions.length;
  if (totalItems === 0 && !allowEmpty) {
    fail('没有读取到可同步的本地数据，停止备份以免覆盖正常数据');
  }

  const rawProvidersArr = [...map.values()];
  const providerStats = {
    configuredProviders: rawProvidersArr.filter((p) => p.configured !== false).length,
    enabledProviders: rawProvidersArr.filter((p) => p.configured !== false && p.enabled !== false).length,
    availableProviders: sdkAvailableProviderIds.size,
    configuredModels: providersSourceMode === 'runtime-complete' ? runtimeCollected.domainMeta.providers.modelCount : rawProvidersArr.filter(p => p.configured !== false).reduce((acc, p) => acc + p.models.length, 0),
    availableModels: sdkAvailableModelIds.size,
    sdkOnlyProviders: sdkOnlyProviderIds.size,
    sdkOnlyModels: sdkOnlyModelCount,
    sourceMode: providersSourceMode,
    sealed: providersSealed,
  };

  const snap = validateSnapshot({
    version: 2,
    createdAt: new Date().toISOString(),
    scope: activeDomains,
    domainStatus,
    providers,
    providerFiles,
    agents: hostDomains.agents,
    roles: hostDomains.roles,
    settings: hostDomains.settings,
    skills: hostDomains.skills,
    extensions: hostDomains.extensions,
    schedules: hostDomains.schedules,
    workspaces:hostDomains.workspaces,
    sessions: hostDomains.sessions,
  });
  Object.defineProperty(snap, '_runtimeMeta', {
    value: {
      providerStats,
      sessionStats: sessionListOnly && activeDomains.includes('sessions') ? hostDomains.domainDiagnostics?.sessions || null : null,
      providerKeyStates: Object.fromEntries(rawProvidersArr.map(p => [p.id, {hasKey: p.hasApiKey === true || Boolean(p.apiKey), isOAuth: p.isOAuth === true}])),
      agentStats: runtimeCollected ? {directoryCandidates: runtimeCollected.agents?.length || 0, selected: hostDomains.agents.length, unconfirmed: Math.max(0, (runtimeCollected.agents?.length || 0) - hostDomains.agents.length)} : null,
      fileCache: runtimeCollected?.fileCache || null,
      fileHashes: runtimeCollected?.fileHashes || {},
      absentPaths: runtimeCollected?.absentPaths || [],
      domainMeta: runtimeCollected?.domainMeta || {},
      dataHome: runtimeCollected?.dataHome || (resolvedHome ? {path: resolvedHome.path, source: resolvedHome.source} : null),
      runtimeCollectError,
    },
    enumerable: false,
  });
  return snap;
}

// 生成不含敏感明文的快照摘要
export function summary(s) {
  const providers = (s.providers || []).map((p) => ({
    id: p.id,
    models: p.models,
    baseUrl: p.baseUrl,
    api: p.api,
    hasKey: s._runtimeMeta?.providerKeyStates?.[p.id]?.hasKey ?? !!p.apiKey,
    isOAuth: s._runtimeMeta?.providerKeyStates?.[p.id]?.isOAuth === true || p.extra?.authType === 'oauth' || /oauth|codex/i.test(p.id),
    paramCount: p.modelSpecs ? Object.keys(p.modelSpecs).length : 0,
    mediaModels:Object.entries(p.extra?.media||{}).flatMap(([kind,conf])=>(Array.isArray(conf?.models)?conf.models:[]).map(m=>({kind,id:typeof m==='string'?m:m?.id})).filter(m=>typeof m.id==='string')),
    mediaModelCount: Object.values(p.extra?.media || {}).reduce((n,x)=>n+(Array.isArray(x?.models)?x.models.length:0),0),
  }));
  const modelCount = providers.reduce((acc, p) => acc + p.models.length, 0);
  const rtMeta = s._runtimeMeta || null;
  return {
    version: s.version || 1,
    createdAt: s.createdAt,
    scope: Array.isArray(s.scope) ? s.scope : (s.version === 1 ? ['providers'] : SYNC_DOMAINS),
    domainStatus: s.domainStatus || null,
    domainDiagnostics: Object.fromEntries(Object.entries(rtMeta?.domainMeta||{}).map(([d,x])=>[d,{sourceMode:x.sourceMode,mcpStatus:x.mcpStatus,resourcePartial:x.resourcePartial,configPartial:x.configPartial,warnings:Array.isArray(x.warnings)?x.warnings.slice(0,30):[]}])) ,
    providerStats: rtMeta?.providerStats || {
      configuredProviders: providers.length,
      enabledProviders: providers.length,
      availableProviders: providers.length,
      configuredModels: modelCount,
      availableModels: modelCount,
      sourceMode: 'snapshot',
      sealed: false,
    },
    dataHome: rtMeta?.dataHome || null,
    agentStats: rtMeta?.agentStats || null,
    sessionStats: rtMeta?.sessionStats ? Object.fromEntries(Object.entries(rtMeta.sessionStats).filter(([k]) => k !== 'entries')) : null,
    providers,
    domains: {
      providers: providers.length,
      models: modelCount,
      mediaModels: providers.reduce((n,p)=>n+p.mediaModelCount,0),
      agents: Array.isArray(s.agents) ? s.agents.length : 0,
      roles: Array.isArray(s.roles) ? s.roles.length : 0,
      settings: s.settings && typeof s.settings === 'object' ? Object.keys(s.settings).length : 0,
      skills: Array.isArray(s.skills) ? s.skills.length : 0,
      extensions: Array.isArray(s.extensions) ? s.extensions.length : 0,
      schedules: (s.schedules||[]).length,
      workspaces:(s.workspaces||[]).length,
      sessions: rtMeta?.sessionStats?.listOnly ? rtMeta.sessionStats.count : (Array.isArray(s.sessions) ? s.sessions.length : 0),
    },
  };
}

// UI-only names and IDs; never include message bodies, file contents or credentials.
export function localInventory(s) {
  const text = (v, fallback) => typeof v === 'string' && v.trim() ? v.trim().slice(0,240) : fallback;
  const named = d => (s[d] || []).map(x => ({id:x.id,label:text(x.profile?.name || x.profile?.identity?.name || x.name || x.title || x.meta?.title,x.id)}));
  return {
    providers: summary(s).providers.map(p => ({id:p.id,label:p.id+(p.mediaModelCount?'（媒体模型 '+p.mediaModelCount+'）':''),models:p.models,mediaModels:p.mediaModels,mediaModelCount:p.mediaModelCount,hasKey:p.hasKey,isOAuth:p.isOAuth})),
    agents: named('agents'), roles:named('roles').map(x=>{const role=(s.roles||[]).find(y=>y.id===x.id);return {...x,label:x.label+(role?.resourceStatus==='partial'?'（部分资源）':'')};}),
    settings:[...new Set([...Object.keys(s.settings||{}),...(s._runtimeMeta?.domainMeta?.settings?.mcpKeyCount?[MCP_KEYS]:[])])].map(id=>({id,label:id===MCP_CONFIG?'MCP 连接器（'+(s.settings[id]?.data?.connectors?.length||0)+'）':id===MCP_KEYS?'MCP 普通 API Key（加密，'+(s.settings[id]?.data?.connectors?.length||s._runtimeMeta?.domainMeta?.settings?.mcpKeyCount||0)+' 个连接器）':id})),
    skills:named('skills'), extensions:(s.extensions||[]).map(x=>({id:x.id,label:extensionInventoryLabel(x)})),
    schedules:named('schedules'),
    workspaces:named('workspaces'),
    sessions:s._runtimeMeta?.sessionStats?.entries || named('sessions').map(x=>({...x,archiveDays:(s.sessions.find(y=>y.id===x.id)?.archiveDays||sessionDays(s.sessions.find(y=>y.id===x.id)?.messages))})),
  };
}

// 供应商级差异对比（保持与原有调用方兼容）
export function diff(local, remote) {
  const a = new Map((local.providers || []).map((p) => [p.id, p]));
  const b = new Map((remote.providers || []).map((p) => [p.id, p]));
  return [...new Set([...a.keys(), ...b.keys()])].sort().map((id) => {
    const l = a.get(id);
    const r = b.get(id);
    let state;
    if (!l) {
      state = '仅远端';
    } else if (!r) {
      state = '仅本地';
    } else if (JSON.stringify(l.models.slice().sort()) !== JSON.stringify(r.models.slice().sort())) {
      state = '模型列表有差异';
    } else if (JSON.stringify(l.modelSpecs || {}) !== JSON.stringify(r.modelSpecs || {})) {
      state = '模型参数有差异';
    } else if (JSON.stringify(l.extra?.headers || {}) !== JSON.stringify(r.extra?.headers || {})) {
      state = '请求头有差异';
    } else {
      state = '模型列表一致';
    }
    return {
      id,
      state,
      localModels: l?.models || [],
      remoteModels: r?.models || [],
      remoteHasKey: !!r?.apiKey,
    };
  });
}

// 全量数据域差异对比（不含任何明文凭据）
export function diffDomains(local, remote) {
  const compareNamed = (localList = [], remoteList = []) => {
    const lMap = new Map(localList.map((x) => [x.id, x]));
    const rMap = new Map(remoteList.map((x) => [x.id, x]));
    let localOnly = 0;
    let remoteOnly = 0;
    let changed = 0;
    let same = 0;
    for (const id of new Set([...lMap.keys(), ...rMap.keys()])) {
      const l = lMap.get(id);
      const r = rMap.get(id);
      if (l && !r) {
        localOnly++;
      } else if (!l && r) {
        remoteOnly++;
      } else if (JSON.stringify(l) === JSON.stringify(r)) {
        same++;
      } else {
        changed++;
      }
    }
    return {localCount: localList.length, remoteCount: remoteList.length, localOnly, remoteOnly, changed, same};
  };

  const lSettings = local.settings && typeof local.settings === 'object' ? local.settings : {};
  const rSettings = remote.settings && typeof remote.settings === 'object' ? remote.settings : {};
  const settingKeys = new Set([...Object.keys(lSettings), ...Object.keys(rSettings)]);
  let sLocalOnly = 0;
  let sRemoteOnly = 0;
  let sChanged = 0;
  let sSame = 0;
  for (const k of settingKeys) {
    if (Object.hasOwn(lSettings, k) && !Object.hasOwn(rSettings, k)) {
      sLocalOnly++;
    } else if (!Object.hasOwn(lSettings, k) && Object.hasOwn(rSettings, k)) {
      sRemoteOnly++;
    } else if (JSON.stringify(lSettings[k]) === JSON.stringify(rSettings[k])) {
      sSame++;
    } else {
      sChanged++;
    }
  }

  return {
    agents: compareNamed(local.agents, remote.agents),
    roles: compareNamed(local.roles, remote.roles),
    settings: {localCount: Object.keys(lSettings).length, remoteCount: Object.keys(rSettings).length, localOnly: sLocalOnly, remoteOnly: sRemoteOnly, changed: sChanged, same: sSame},
    skills: compareNamed(local.skills, remote.skills),
    extensions: compareNamed(local.extensions, remote.extensions),
    schedules: compareNamed(local.schedules, remote.schedules),
    workspaces:compareNamed(local.workspaces,remote.workspaces),
    sessions: compareNamed(local.sessions, remote.sessions),
  };
}
