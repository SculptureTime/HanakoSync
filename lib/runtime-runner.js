import {createCipheriv,createDecipheriv,createHmac,randomBytes,randomUUID} from 'node:crypto';
import {lstat,mkdir,readdir,readFile,rm,stat,writeFile} from 'node:fs/promises';
import {basename,dirname,join,resolve} from 'node:path';
import {TX_STATES,createSyncJournal} from './host/adapter.js';

export const RUNTIME_REQUIRED_CAPABILITIES = Object.freeze([
  'app/runtime.execute',
  'app/runtime.local-machine',
  'app/runtime.network',
]);

const WORKER_ENTRY = 'scripts/runtime-worker.js';
const DEFAULT_TIMEOUT_MS = 20000;
const POLL_INTERVAL_MS = 80;
const TERMINAL_STATES = new Set(['exited', 'failed', 'stopped']);
const STALE_JOB_MS = 5 * 60 * 1000;

function isPermissionDeniedError(error) {
  const code = String(error?.code || '');
  const msg = String(error?.message || '');
  return /DENIED|FORBIDDEN|UNAUTHORIZED|CAPABILITY/i.test(code) || /requires.*app\/runtime|permission|denied/i.test(msg);
}

function isRedirectedOrPrivateDir(dirPath) {
  const norm = String(dirPath || '').replaceAll('\\', '/').toLowerCase();
  return /(^|\/)(app-data|plugin-data|\.runtime-tmp)(\/|$)/.test(norm);
}

// 从扩展进程侧确定真实宿主数据目录（优先显式参数 -> HANA_HOME -> ctx.dataDir 反推 -> 官方 locators 指针），绝不依赖受管运行时的 homedir()
export async function resolveRealHostHome(ctx, explicitHostHome = null) {
  if (typeof explicitHostHome === 'string' && explicitHostHome.trim()) {
    const abs = resolve(explicitHostHome.trim());
    if (isRedirectedOrPrivateDir(abs)) {
      return {hostHome: null, source: 'rejected-private', ambiguous: false, candidates: [], error: '拒绝使用 app-data / .runtime-tmp 作为宿主目录：' + abs};
    }
    return {hostHome: abs, source: 'explicit', ambiguous: false, candidates: [{path: abs, source: 'explicit'}], error: null};
  }

  const candidateMap = new Map();
  const addCandidate = (p, source) => {
    if (typeof p !== 'string' || !p.trim()) {
      return;
    }
    const abs = resolve(p.trim());
    if (isRedirectedOrPrivateDir(abs)) {
      return;
    }
    const norm = process.platform === 'win32' ? abs.toLowerCase() : abs;
    if (!candidateMap.has(norm)) {
      candidateMap.set(norm, {path: abs, source});
    }
  };

  // 1. 环境变量 HANA_HOME / HANAKO_HOME
  if (process.env.HANA_HOME) {
    addCandidate(process.env.HANA_HOME, 'env:HANA_HOME');
  }
  if (process.env.HANAKO_HOME) {
    addCandidate(process.env.HANAKO_HOME, 'env:HANAKO_HOME');
  }

  // 2. 从 ctx.dataDir（如 C:\Users\xxx\.hanako\app-data\hanako-sync）直接反推真实宿主目录
  if (typeof ctx?.dataDir === 'string' && ctx.dataDir.trim()) {
    const absData = resolve(ctx.dataDir.trim());
    const parent = dirname(absData);
    const parentName = basename(parent).toLowerCase();
    if (parentName === 'app-data' || parentName === 'plugin-data') {
      addCandidate(dirname(parent), 'dataDir-ancestor');
    }
  }

  // 3. 官方搬迁定位指针（%LOCALAPPDATA%\HanaAgent\locators\*.json，仅在未重定向时尝试）
  const localAppData = (process.env.LOCALAPPDATA || '').trim();
  if (process.platform === 'win32' && localAppData && !isRedirectedOrPrivateDir(localAppData)) {
    const locatorDir = join(localAppData, 'HanaAgent', 'locators');
    try {
      const entries = await readdir(locatorDir, {withFileTypes: true});
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) {
          continue;
        }
        try {
          const parsed = JSON.parse(await readFile(join(locatorDir, entry.name), 'utf8'));
          if (parsed && parsed.version === 1 && typeof parsed.homeDir === 'string') {
            addCandidate(parsed.homeDir, 'locator-pointer');
          }
        } catch {
          continue;
        }
      }
    } catch {
      // 沙箱禁止访问 AppData 时安全跳过，仍可由 dataDir-ancestor 精确命中
    }
  }

  const candidates = [...candidateMap.values()];
  if (candidates.length === 0) {
    return {hostHome: null, source: 'unresolved', ambiguous: false, candidates: [], error: '无法从 HANA_HOME、ctx.dataDir 或官方定位指针确定真实宿主数据目录'};
  }
  if (candidates.length > 1) {
    return {
      hostHome: null,
      source: 'ambiguous',
      ambiguous: true,
      candidates,
      error: '检测到多个候选宿主数据目录（' + candidates.map((c) => c.path).join(' ; ') + '），需用户显式确认目标目录',
    };
  }
  return {hostHome: candidates[0].path, source: candidates[0].source, ambiguous: false, candidates, error: null};
}

// 加密 IPC 密钥管理（0600 存储在 App 私有 dataDir，按每任务 HMAC 派生一次性密钥）
async function ensureIpcMasterKey(dataDir) {
  const keyPath = join(dataDir, 'runtime-ipc.key');
  try {
    const existing = await readFile(keyPath);
    if (existing.length === 32) {
      return {keyPath, key: existing};
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      throw error;
    }
  }
  const fresh = randomBytes(32);
  await mkdir(dataDir, {recursive: true});
  try {
    await writeFile(keyPath, fresh, {flag: 'wx', mode: 0o600});
    return {keyPath, key: fresh};
  } catch (error) {
    fresh.fill(0);
    if (error?.code === 'EEXIST') {
      const existing = await readFile(keyPath);
      return {keyPath, key: existing};
    }
    throw error;
  }
}

function deriveJobKey(masterKey, jobId) {
  return createHmac('sha256', masterKey).update('hanako-sync:runtime-ipc:v1:' + jobId).digest();
}

function encryptIpcEnvelope(obj, masterKey, jobId) {
  const key = deriveJobKey(masterKey, jobId);
  try {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from('hanako-sync:runtime-ipc:v1:' + jobId));
    const ct = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(obj), 'utf8')), cipher.final()]);
    const tag = cipher.getAuthTag();
    return JSON.stringify({v: 1, alg: 'aes-256-gcm', jobId, iv: iv.toString('base64'), tag: tag.toString('base64'), ct: ct.toString('base64')});
  } finally {
    key.fill(0);
  }
}

function decryptIpcEnvelope(rawText, masterKey, jobId) {
  const env = JSON.parse(rawText);
  if (!env || env.v !== 1 || env.alg !== 'aes-256-gcm' || env.jobId !== jobId) {
    throw new Error('受管运行时响应信封格式无效');
  }
  const key = deriveJobKey(masterKey, jobId);
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(env.iv, 'base64'));
    decipher.setAAD(Buffer.from('hanako-sync:runtime-ipc:v1:' + jobId));
    decipher.setAuthTag(Buffer.from(env.tag, 'base64'));
    const plain = Buffer.concat([decipher.update(Buffer.from(env.ct, 'base64')), decipher.final()]);
    return JSON.parse(plain.toString('utf8'));
  } finally {
    key.fill(0);
  }
}

async function shredAndRemove(filePath) {
  try {
    const st = await lstat(filePath);
    if (st.isFile() && st.size > 0 && st.size <= 16 * 1024 * 1024) {
      await writeFile(filePath, Buffer.alloc(st.size, 0));
    }
  } catch {
    // 忽略不存在或无法覆写
  }
  await rm(filePath, {force: true}).catch(() => {});
}

// 清理异常退出后残留的过期加密临时交换文件
async function cleanupStaleJobs(jobsDir) {
  let entries;
  try {
    entries = await readdir(jobsDir, {withFileTypes: true});
  } catch {
    return;
  }
  const now = Date.now();
  for (const entry of entries) {
    if (!entry.isFile() || !/\.(req|res)\.(enc|json)$/.test(entry.name)) {
      continue;
    }
    const full = join(jobsDir, entry.name);
    try {
      const st = await stat(full);
      if (now - st.mtimeMs > STALE_JOB_MS) {
        await shredAndRemove(full);
      }
    } catch {
      // 忽略单文件清理异常
    }
  }
}

export async function detectRuntimeCapability(ctx, capabilityGrants = null) {
  const hasRuntimeApi = typeof ctx?.runtime?.start === 'function' && typeof ctx?.runtime?.get === 'function' && typeof ctx?.runtime?.stop === 'function';
  if (!hasRuntimeApi) {
    return {
      available: false,
      state: 'unsupported',
      profile: 'local-machine',
      requiredCapabilities: [...RUNTIME_REQUIRED_CAPABILITIES],
      missingCapabilities: [...RUNTIME_REQUIRED_CAPABILITIES],
      reason: '当前宿主未提供 ctx.runtime 受管运行时接口',
    };
  }
  const missing = [];
  if (capabilityGrants && typeof capabilityGrants === 'object') {
    for (const cap of RUNTIME_REQUIRED_CAPABILITIES) {
      if (capabilityGrants[cap] !== true) {
        missing.push(cap);
      }
    }
  }
  if (missing.length > 0) {
    return {
      available: false,
      state: 'denied',
      profile: 'local-machine',
      requiredCapabilities: [...RUNTIME_REQUIRED_CAPABILITIES],
      missingCapabilities: missing,
      reason: '缺少受管脚本运行时权限：' + missing.join(', '),
    };
  }
  return {
    available: true,
    state: 'ready',
    profile: 'local-machine',
    requiredCapabilities: [...RUNTIME_REQUIRED_CAPABILITIES],
    missingCapabilities: [],
    reason: '官方受管 Node.js 运行时已就绪（脚本本身不发起任何网络请求，network:external 仅满足宿主 local-machine 契约要求）',
  };
}

// 通过官方 ctx.runtime.start 执行内置 Node.js 脚本，所有敏感交换数据全程 AES-256-GCM 加密且阅后即焚
export async function runManagedNodeTask(ctx, payload, {timeoutMs = DEFAULT_TIMEOUT_MS, signal = null, markRecoveryOnInterrupt = false, hostHome = null} = {}) {
  if (typeof ctx?.runtime?.start !== 'function' || typeof ctx?.runtime?.get !== 'function') {
    throw new Error('当前宿主未提供官方 ctx.runtime 受管运行时接口');
  }
  if (!ctx?.dataDir || typeof ctx.dataDir !== 'string') {
    throw new Error('缺少 App 私有数据目录 dataDir，无法执行受管运行时任务');
  }
  const jobId = randomUUID();
  const jobsDir = join(ctx.dataDir, 'runtime-jobs');
  const reqEncPath = join(jobsDir, jobId + '.req.enc');
  const resEncPath = join(jobsDir, jobId + '.res.enc');
  await mkdir(jobsDir, {recursive: true});
  await cleanupStaleJobs(jobsDir);

  const {keyPath, key: masterKey} = await ensureIpcMasterKey(ctx.dataDir);
  let runtimeId = null;
  let timedOut = false;
  let cancelled = false;

  const stopManaged = async () => {
    if (runtimeId && typeof ctx.runtime.stop === 'function') {
      try {
        await ctx.runtime.stop(runtimeId);
      } catch {
        // 忽略已退出运行时的停止错误
      }
    }
  };

  const onAbort = () => {
    cancelled = true;
    void stopManaged();
  };

  const markInterruptedRecovery = async (reasonMsg) => {
    if (!markRecoveryOnInterrupt) {
      return;
    }
    try {
      const journal = createSyncJournal(ctx.dataDir);
      const existing = await journal.read();
      await journal.write({
        txId: payload.txId || existing?.txId || jobId,
        type: 'runtime-apply',
        state: TX_STATES.RECOVERY_REQUIRED,
        startedAt: existing?.startedAt || new Date().toISOString(),
        backupId: existing?.txId === payload.txId ? existing.backupId || null : (payload.action === 'rollback' ? payload.backupId || null : null),
        hostHome: hostHome || existing?.hostHome || null,
        error: reasonMsg,
      });
    } catch {
      // 忽略日志写入异常
    }
  };

  try {
    if (signal) {
      if (signal.aborted) {
        throw new Error('受管运行时任务在启动前已取消');
      }
      signal.addEventListener('abort', onAbort, {once: true});
    }
    await writeFile(reqEncPath, encryptIpcEnvelope(payload, masterKey, jobId), {encoding: 'utf8', mode: 0o600});

    let started;
    try {
      started = await ctx.runtime.start({
        runtime: 'node',
        entry: WORKER_ENTRY,
        profile: 'local-machine',
        network: 'external',
        args: [reqEncPath, resEncPath, keyPath, jobId],
      });
    } catch (error) {
      const denied = isPermissionDeniedError(error);
      const err = new Error((denied ? '受管运行时权限未授予或已撤销：' : '受管运行时启动失败：') + (error?.message || '未知错误'));
      err.code = denied ? 'RUNTIME_PERMISSION_DENIED' : (error?.code || 'RUNTIME_START_FAILED');
      err.denied = denied;
      throw err;
    }

    runtimeId = started?.runtimeId || null;
    if (!runtimeId) {
      throw new Error('宿主 ctx.runtime.start 未返回 runtimeId');
    }

    const deadline = Date.now() + Math.max(500, timeoutMs);
    let current = started;
    while (!TERMINAL_STATES.has(current?.state)) {
      if (cancelled) {
        await stopManaged();
        current = await ctx.runtime.get(runtimeId).catch(() => ({...current, state: 'stopped'}));
        break;
      }
      if (Date.now() >= deadline) {
        timedOut = true;
        await stopManaged();
        current = await ctx.runtime.get(runtimeId).catch(() => ({...current, state: 'stopped'}));
        break;
      }
      await new Promise((resolveTimer) => setTimeout(resolveTimer, POLL_INTERVAL_MS));
      const polled = await ctx.runtime.get(runtimeId);
      if (!polled) {
        current = {...current, state: 'stopped'};
        break;
      }
      current = polled;
    }

    if (cancelled) {
      await markInterruptedRecovery('受管脚本写入任务被取消，需人工核查或回滚');
      const err = new Error('受管运行时任务已取消');
      err.code = 'RUNTIME_CANCELLED';
      err.runtime = current;
      throw err;
    }
    if (timedOut) {
      await markInterruptedRecovery('受管脚本写入任务执行超时被终止，需人工核查或回滚');
      const err = new Error('受管运行时任务执行超时（' + timeoutMs + 'ms），已由宿主终止进程树');
      err.code = 'RUNTIME_TIMEOUT';
      err.runtime = current;
      throw err;
    }

    let parsed = null;
    try {
      parsed = decryptIpcEnvelope(await readFile(resEncPath, 'utf8'), masterKey, jobId);
    } catch {
      parsed = null;
    }

    if (current?.state === 'stopped') {
      await markInterruptedRecovery('受管脚本写入期间被宿主中止（权限撤销或宿主退出），已阻断后续写入');
      const err = new Error('受管运行时任务被宿主中止（可能因权限被撤销或宿主退出）');
      err.code = 'RUNTIME_STOPPED';
      err.runtime = current;
      throw err;
    }
    if (current?.state !== 'exited' || (current?.exitCode !== undefined && current.exitCode !== 0)) {
      if (parsed?.txState !== TX_STATES.ROLLED_BACK) {
        await markInterruptedRecovery(parsed?.error || '受管脚本异常退出，状态未确认回滚');
      }
      const err = new Error(parsed?.error || ('受管运行时脚本异常退出（state=' + String(current?.state) + ', exitCode=' + String(current?.exitCode) + '）'));
      err.code = 'RUNTIME_NONZERO_EXIT';
      if (payload.action === 'probe') {
        err.probeErrorCode = parsed?.errorCode || null;
        err.probeStage = parsed ? 'worker' : 'startup-or-ipc';
      }
      err.exitCode = current?.exitCode;
      err.runtime = current;
      throw err;
    }
    if (!parsed || parsed.ok !== true) {
      await markInterruptedRecovery('受管脚本结果缺失，写入状态未确认');
      const err = new Error(parsed?.error || '受管运行时未返回有效结构化结果');
      err.code = 'RUNTIME_INVALID_RESULT';
      err.runtime = current;
      throw err;
    }
    return {
      data: parsed.data,
      runtime: {
        runtimeId,
        state: current.state,
        exitCode: current.exitCode ?? 0,
        profile: current.profile || 'local-machine',
        enforcement: current.enforcement || 'none',
        backend: current.backend || null,
      },
    };
  } finally {
    masterKey.fill(0);
    if (signal) {
      signal.removeEventListener('abort', onAbort);
    }
    await shredAndRemove(reqEncPath);
    await shredAndRemove(resEncPath);
  }
}

export async function runRuntimeProbe(ctx, {probeDir = null, hostHome = null, timeoutMs = DEFAULT_TIMEOUT_MS, signal = null, simulateDelayMs = 0, simulateExitCode = 0} = {}) {
  const effectiveProbeDir = probeDir || join(ctx.dataDir, 'runtime-probe');
  const resolved = await resolveRealHostHome(ctx, hostHome);
  if (resolved.ambiguous) {
    throw new Error(resolved.error);
  }
  const res = await runManagedNodeTask(ctx, {
    action: 'probe',
    probeDir: effectiveProbeDir,
    hostHome: resolved.hostHome,
    hostHomeSource: resolved.source,
    simulateDelayMs,
    simulateExitCode,
  }, {timeoutMs, signal});
  return {
    ...res.data,
    managedRuntime: res.runtime,
    probeDir: effectiveProbeDir,
    resolvedHostHome: resolved,
  };
}

export async function runRuntimeCollect(ctx, {hostHome = null, domains = ['providers', 'agents', 'settings', 'extensions'], includeKeys = [], timeoutMs = 30000, signal = null} = {}) {
  const resolved = await resolveRealHostHome(ctx, hostHome);
  if (resolved.ambiguous || !resolved.hostHome) {
    throw new Error(resolved.error || '无法确定真实宿主数据目录');
  }
  const res = await runManagedNodeTask(ctx, {
    action: 'collect',
    hostHome: resolved.hostHome,
    hostHomeSource: resolved.source,
    domains,
    includeKeys,
  }, {timeoutMs, signal});
  return {
    ...res.data,
    managedRuntime: res.runtime,
    resolvedHostHome: resolved,
  };
}

export async function runRuntimeApply(ctx, {
  hostHome = null,
  domains = [],
  snapshot = {},
  expectedHashes = {},
  expectedAbsent = [],
  includeKeys = true,
  replace = false,
  restoreDefaults = false,
  restoreFileDeletes = [],
  reason = 'runtime-apply',
  finalizeJournal = true,
  nativeAgents = null,
  failAtIndex = null,
  simulateExternalEditRel = null,
  timeoutMs = 30000,
  signal = null,
} = {}) {
  const resolved = await resolveRealHostHome(ctx, hostHome);
  if (resolved.ambiguous || !resolved.hostHome) {
    throw new Error(resolved.error || '无法确定真实宿主数据目录');
  }
  const txId = randomUUID();
  const res = await runManagedNodeTask(ctx, {
    action: 'apply',
    txId,
    dataDir: ctx.dataDir,
    hostHome: resolved.hostHome,
    hostHomeSource: resolved.source,
    domains,
    snapshot,
    expectedHashes,
    expectedAbsent,
    includeKeys,
    replace,
    restoreDefaults,
    restoreFileDeletes,
    reason,
    finalizeJournal,
    nativeAgents,
    failAtIndex,
    simulateExternalEditRel,
  }, {timeoutMs, signal, markRecoveryOnInterrupt: true, hostHome: resolved.hostHome});
  return {
    ...res.data,
    txId,
    managedRuntime: res.runtime,
    resolvedHostHome: resolved,
  };
}

export async function runRuntimeRollback(ctx, {hostHome, backupId, recovery = false, preserveMixedBackup = false, validateOnly = false, timeoutMs = 30000} = {}) {
  const resolved = await resolveRealHostHome(ctx, hostHome);
  if (resolved.ambiguous || !resolved.hostHome) throw new Error(resolved.error || '无法确定真实宿主数据目录');
  const txId = randomUUID();
  const res = await runManagedNodeTask(ctx, {
    action: 'rollback', txId, dataDir: ctx.dataDir, hostHome: resolved.hostHome, backupId, recovery, preserveMixedBackup, validateOnly,
  }, {timeoutMs, markRecoveryOnInterrupt: !validateOnly, hostHome: resolved.hostHome});
  return {...res.data, txId};
}

export async function runRuntimeCollectPackages(ctx,{hostHome=null,items=[],password,salt}={}){
  const resolved=await resolveRealHostHome(ctx,hostHome);
  if(resolved.ambiguous||!resolved.hostHome)throw Error('无法确定宿主安装包目录');
  const res=await runManagedNodeTask(ctx,{action:'collect-packages',hostHome:resolved.hostHome,items,password,salt},{timeoutMs:Infinity});
  return res.data.items||[];
}
