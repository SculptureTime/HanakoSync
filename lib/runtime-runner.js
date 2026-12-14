import {randomUUID} from 'node:crypto';
import {mkdir,readFile,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';

export const RUNTIME_REQUIRED_CAPABILITIES = Object.freeze([
  'app/runtime.execute',
  'app/runtime.local-machine',
  'app/runtime.network',
]);

const WORKER_ENTRY = 'scripts/runtime-worker.js';
const DEFAULT_TIMEOUT_MS = 20000;
const POLL_INTERVAL_MS = 80;
const TERMINAL_STATES = new Set(['exited', 'failed', 'stopped']);

function isPermissionDeniedError(error) {
  const code = String(error?.code || '');
  const msg = String(error?.message || '');
  return /DENIED|FORBIDDEN|UNAUTHORIZED|CAPABILITY/i.test(code) || /requires.*app\/runtime|permission|denied/i.test(msg);
}

// 检测宿主是否提供受管 Node.js runtime 接口及所需能力授权状态（只读，不启动进程）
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

// 通过官方 ctx.runtime.start 执行内置 Node.js 脚本，并通过 dataDir 临时文件交换结构化结果
export async function runManagedNodeTask(ctx, payload, {timeoutMs = DEFAULT_TIMEOUT_MS, signal = null} = {}) {
  if (typeof ctx?.runtime?.start !== 'function' || typeof ctx?.runtime?.get !== 'function') {
    throw new Error('当前宿主未提供官方 ctx.runtime 受管运行时接口');
  }
  if (!ctx?.dataDir || typeof ctx.dataDir !== 'string') {
    throw new Error('缺少 App 私有数据目录 dataDir，无法执行受管运行时任务');
  }
  const jobId = randomUUID();
  const jobsDir = join(ctx.dataDir, 'runtime-jobs');
  const reqPath = join(jobsDir, jobId + '.req.json');
  const resPath = join(jobsDir, jobId + '.res.json');
  await mkdir(jobsDir, {recursive: true});
  await writeFile(reqPath, JSON.stringify(payload), 'utf8');

  let runtimeId = null;
  let started = null;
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
  if (signal) {
    if (signal.aborted) {
      await rm(reqPath, {force: true}).catch(() => {});
      throw new Error('受管运行时任务在启动前已取消');
    }
    signal.addEventListener('abort', onAbort, {once: true});
  }

  try {
    try {
      started = await ctx.runtime.start({
        runtime: 'node',
        entry: WORKER_ENTRY,
        profile: 'local-machine',
        network: 'external',
        args: [reqPath, resPath],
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
      const err = new Error('受管运行时任务已取消');
      err.code = 'RUNTIME_CANCELLED';
      err.runtime = current;
      throw err;
    }
    if (timedOut) {
      const err = new Error('受管运行时任务执行超时（' + timeoutMs + 'ms），已由宿主终止进程树');
      err.code = 'RUNTIME_TIMEOUT';
      err.runtime = current;
      throw err;
    }

    let parsed = null;
    try {
      parsed = JSON.parse(await readFile(resPath, 'utf8'));
    } catch {
      parsed = null;
    }

    if (current?.state === 'stopped') {
      const err = new Error('受管运行时任务被宿主中止（可能因权限被撤销或宿主退出）');
      err.code = 'RUNTIME_STOPPED';
      err.runtime = current;
      throw err;
    }
    if (current?.state !== 'exited' || (current?.exitCode !== undefined && current.exitCode !== 0)) {
      const err = new Error(parsed?.error || ('受管运行时脚本异常退出（state=' + String(current?.state) + ', exitCode=' + String(current?.exitCode) + '）'));
      err.code = 'RUNTIME_NONZERO_EXIT';
      err.exitCode = current?.exitCode;
      err.runtime = current;
      throw err;
    }
    if (!parsed || parsed.ok !== true) {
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
    if (signal) {
      signal.removeEventListener('abort', onAbort);
    }
    await rm(reqPath, {force: true}).catch(() => {});
    await rm(resPath, {force: true}).catch(() => {});
  }
}

// 执行 P0 隔离目录最小化运行时探测
export async function runRuntimeProbe(ctx, {probeDir = null, hostHome = null, timeoutMs = DEFAULT_TIMEOUT_MS, signal = null, simulateDelayMs = 0, simulateExitCode = 0} = {}) {
  const effectiveProbeDir = probeDir || join(ctx.dataDir, 'runtime-probe');
  const res = await runManagedNodeTask(ctx, {
    action: 'probe',
    probeDir: effectiveProbeDir,
    hostHome: hostHome || null,
    simulateDelayMs,
    simulateExitCode,
  }, {timeoutMs, signal});
  return {
    ...res.data,
    managedRuntime: res.runtime,
    probeDir: effectiveProbeDir,
  };
}

// 执行 P1 受管运行时完整配置采集（只读）
export async function runRuntimeCollect(ctx, {hostHome = null, domains = ['providers', 'agents', 'settings', 'extensions'], includeKeys = [], timeoutMs = 30000, signal = null} = {}) {
  const res = await runManagedNodeTask(ctx, {
    action: 'collect',
    hostHome: hostHome || null,
    domains,
    includeKeys,
  }, {timeoutMs, signal});
  return {
    ...res.data,
    managedRuntime: res.runtime,
  };
}

// 执行 P2 受管运行时事务化配置恢复（含写前哈希预检、备份、原子写入与失败全量回滚）
export async function runRuntimeApply(ctx, {
  hostHome = null,
  domains = [],
  snapshot = {},
  expectedHashes = {},
  includeKeys = true,
  replace = false,
  backupDir = null,
  journalPath = null,
  failAtIndex = null,
  timeoutMs = 30000,
  signal = null,
} = {}) {
  const txId = randomUUID();
  const effectiveBackupDir = backupDir || join(ctx.dataDir, 'runtime-backups', txId);
  const effectiveJournalPath = journalPath || join(ctx.dataDir, 'runtime-journal.json');
  const res = await runManagedNodeTask(ctx, {
    action: 'apply',
    hostHome: hostHome || null,
    domains,
    snapshot,
    expectedHashes,
    includeKeys,
    replace,
    backupDir: effectiveBackupDir,
    journalPath: effectiveJournalPath,
    failAtIndex,
  }, {timeoutMs, signal});
  return {
    ...res.data,
    txId,
    backupDir: effectiveBackupDir,
    journalPath: effectiveJournalPath,
    managedRuntime: res.runtime,
  };
}
