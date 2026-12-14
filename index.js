import {randomUUID} from 'node:crypto';
import {defineApp} from './vendor/hana-sdk/dist/app-contract/server-client.js';
import {collect,seal,openSnapshot,summary,diff,diffDomains,SyncError,listModels,hostFailure,errorMetadata} from './lib/core.js';
import {client} from './lib/github.js';
import {createConnectionStore} from './lib/connection-store.js';
import {
  SYNC_DOMAINS,
  TX_STATES,
  applySnapshotToHost,
  createEncryptedBackupStore,
  createSyncJournal,
  getHostAdapter,
  inspectHostStatus,
  restoreFromEncryptedBackup,
} from './lib/host-store.js';
import {createSyncStateStore,mergeSnapshots,snapshotFingerprint} from './lib/merge.js';

export const name = 'hanako-sync';

function countPlanItems(items) {
  const counts = {added: 0, modified: 0, deleted: 0, conflicts: 0};
  for (const item of items || []) {
    if (item.kind === 'conflict') {
      counts.conflicts++;
    } else if (item.kind === 'add') {
      counts.added++;
    } else if (item.kind === 'delete') {
      counts.deleted++;
    } else {
      counts.modified++;
    }
  }
  return counts;
}

export async function apply(ctx) {
  const github = (b) => client(b.repo, b.token, ctx.network?.fetch?.bind(ctx.network));
  const connection = createConnectionStore(ctx.dataDir);
  const syncState = createSyncStateStore(ctx.dataDir);
  const backupStore = createEncryptedBackupStore(ctx.dataDir);
  const journal = createSyncJournal(ctx.dataDir);
  const pendingPlans = new Map();
  let busy = false;

  function storePlan(plan) {
    // 仅保留最近 5 个待确认计划，防止内存膨胀
    while (pendingPlans.size >= 5) {
      pendingPlans.delete(pendingPlans.keys().next().value);
    }
    const planId = randomUUID();
    pendingPlans.set(planId, {...plan, planId, createdAt: Date.now()});
    return planId;
  }

  function consumePlan(planId, expectedType) {
    if (typeof planId !== 'string' || !pendingPlans.has(planId)) {
      throw new SyncError('同步或恢复计划已过期，请重新预览确认');
    }
    const plan = pendingPlans.get(planId);
    pendingPlans.delete(planId);
    if (plan.type !== expectedType) {
      throw new SyncError('计划类型不匹配，请重新预览');
    }
    if (Date.now() - plan.createdAt > 10 * 60 * 1000) {
      throw new SyncError('确认计划已超时，请重新预览');
    }
    return plan;
  }

  async function executeSyncCore(b, {expectedShaOverride = undefined, expectedLocalFp = null, decisions = {}} = {}) {
    const strategy = ['manual', 'local', 'remote'].includes(b.strategy) ? b.strategy : 'manual';
    if (Array.isArray(b.domains) && b.domains.length === 0) {
      throw new SyncError('至少选择一个同步数据域');
    }
    const domains = Array.isArray(b.domains) ? b.domains : SYNC_DOMAINS;
    const gh = github(b);
    const remoteRead = await gh.read();
    const currentSha = remoteRead?.sha || null;
    if (expectedShaOverride !== undefined && currentSha !== expectedShaOverride) {
      throw new SyncError('远端快照 SHA 已发生变化，已停止旧同步计划，请重新预览');
    }
    const remoteSnapshot = remoteRead ? await openSnapshot(remoteRead.envelope, b.password) : null;
    const localSnapshot = await collect(ctx, b.includeKeys || [], {
      allowEmpty: Boolean(remoteSnapshot),
      full: true,
      domains,
      hostHome: b.hostHome,
    });
    if (expectedLocalFp && snapshotFingerprint(localSnapshot) !== expectedLocalFp) {
      throw new SyncError('本地配置在确认期间已发生变化，请重新预览');
    }

    const baseState = await syncState.load(b.repo);
    const mergeResult = mergeSnapshots(baseState?.snapshot || null, localSnapshot, remoteSnapshot, {strategy, decisions});

    let restoreReport = null;
    if (mergeResult.localWriteNeeded) {
      const {compatibility} = await getHostAdapter(ctx, {hostHome: b.hostHome, dataDir: ctx.dataDir});
      if (!compatibility.compatible) {
        throw new SyncError(compatibility.reason);
      }
      restoreReport = await applySnapshotToHost(ctx, mergeResult.merged, {
        hostHome: b.hostHome,
        dataDir: ctx.dataDir,
        domains: mergeResult.localWritableDomains,
        includeKeys: b.restoreKeys !== false,
        replace: false,
        reason: 'sync',
        writeHook: b.writeHook || null,
        finalizeJournal: false,
      });
    }

    const txId = restoreReport?.txId || randomUUID();
    const expectedMergedFp = snapshotFingerprint(mergeResult.merged);
    let nextSha = currentSha;
    let nextEnvelope = remoteRead?.envelope || '';
    let remoteVerified = !mergeResult.remoteWriteNeeded;

    if (mergeResult.remoteWriteNeeded) {
      nextEnvelope = await seal(mergeResult.merged, b.password);
      await journal.write({
        txId,
        type: 'sync',
        state: restoreReport ? TX_STATES.LOCAL_APPLIED : TX_STATES.PREPARED,
        startedAt: new Date().toISOString(),
        backupId: restoreReport?.backupId || null,
        hostHome: restoreReport?.hostHome || null,
        repo: b.repo,
        expectedSha: currentSha,
        modifiedFiles: restoreReport?.filesWritten || [],
      });
      try {
        const written = await gh.write(nextEnvelope, currentSha);
        nextSha = written.sha;
        remoteVerified = true;
      } catch (uploadErr) {
        // 上传超时或异常时，重新读取远端 SHA 与快照指纹以确认是否实际已提交
        let recovered = false;
        try {
          const checkRead = await gh.read();
          if (checkRead && checkRead.sha !== currentSha) {
            const checkSnap = await openSnapshot(checkRead.envelope, b.password);
            if (snapshotFingerprint(checkSnap) === expectedMergedFp) {
              nextSha = checkRead.sha;
              nextEnvelope = checkRead.envelope;
              remoteVerified = true;
              recovered = true;
            }
          }
        } catch {
          // 远端二次验证也失败时标记需人工恢复，不更新基准快照
        }
        if (!recovered) {
          await journal.write({
            txId,
            type: 'sync',
            state: TX_STATES.RECOVERY_REQUIRED,
            startedAt: new Date().toISOString(),
            backupId: restoreReport?.backupId || null,
            hostHome: restoreReport?.hostHome || null,
            repo: b.repo,
            expectedSha: currentSha,
            error: uploadErr?.message || '远端上传未确认，请重新检查同步状态',
          });
          throw uploadErr instanceof SyncError ? uploadErr : new SyncError('远端上传异常且未确认提交，基准状态未更新，请重试同步');
        }
      }
    }

    // 仅当本地和远端均确认达到预期状态后，才更新三方合并基准快照与事务状态
    if (remoteVerified) {
      await syncState.save(b.repo, nextSha, mergeResult.merged);
      await journal.write({
        txId,
        type: 'sync',
        state: TX_STATES.COMPLETED,
        startedAt: new Date().toISOString(),
        backupId: restoreReport?.backupId || null,
        hostHome: restoreReport?.hostHome || null,
        repo: b.repo,
        expectedSha: currentSha,
        remoteSha: nextSha,
        modifiedFiles: restoreReport?.filesWritten || [],
      });
    }

    return {
      sha: nextSha,
      envelope: nextEnvelope,
      snapshot: summary(mergeResult.merged),
      diff: remoteSnapshot ? diff(localSnapshot, remoteSnapshot) : [],
      domainDiff: remoteSnapshot ? diffDomains(localSnapshot, remoteSnapshot) : null,
      merge: {
        strategy,
        stats: mergeResult.stats,
        conflicts: mergeResult.conflicts,
        blockedDomains: mergeResult.blockedDomains,
        localWriteNeeded: mergeResult.localWriteNeeded,
        remoteWriteNeeded: mergeResult.remoteWriteNeeded,
      },
      restoreReport,
    };
  }

  async function executeRestoreCore(b, {expectedLocalFp = null, decisions = {}} = {}) {
    const mode = ['remote', 'local', 'merge'].includes(b.mode) ? b.mode : 'remote';
    const mergePriority = ['manual', 'local', 'remote'].includes(b.mergePriority) ? b.mergePriority : 'local';
    if (Array.isArray(b.domains) && b.domains.length === 0) {
      throw new SyncError('至少选择一个恢复数据域');
    }
    const domains = Array.isArray(b.domains) ? b.domains : SYNC_DOMAINS;
    const cloudSnapshot = await openSnapshot(b.envelope, b.password);

    if (mode === 'local') {
      const localSnapshot = await collect(ctx, [], {allowEmpty: true, full: true, domains, hostHome: b.hostHome});
      return {
        mode,
        report: {
          hostHome: null,
          backupId: null,
          applied: {providers: 0, models: 0, agents: 0, roles: 0, settings: 0, skills: 0, extensions: 0, sessions: 0},
          filesWritten: [],
          filesDeleted: [],
          sdkApplied: [],
          warnings: [],
          restartRecommended: false,
          preservedLocal: true,
        },
        snapshot: summary(localSnapshot),
      };
    }

    const {compatibility} = await getHostAdapter(ctx, {hostHome: b.hostHome, dataDir: ctx.dataDir});
    if (!compatibility.compatible) {
      throw new SyncError(compatibility.reason);
    }

    if (mode === 'merge') {
      const localSnapshot = await collect(ctx, [], {allowEmpty: true, full: true, domains, hostHome: b.hostHome});
      if (expectedLocalFp && snapshotFingerprint(localSnapshot) !== expectedLocalFp) {
        throw new SyncError('本地配置在确认期间已发生变化，请重新预览恢复计划');
      }
      const baseState = b.repo ? await syncState.load(b.repo) : null;
      const mergeResult = mergeSnapshots(baseState?.snapshot || null, localSnapshot, cloudSnapshot, {strategy: mergePriority, decisions});
      const report = await applySnapshotToHost(ctx, mergeResult.merged, {
        hostHome: b.hostHome,
        dataDir: ctx.dataDir,
        domains: mergeResult.localWritableDomains.length > 0 ? mergeResult.localWritableDomains : domains,
        includeKeys: b.includeKeys !== false,
        replace: false,
        reason: 'restore-merge',
        writeHook: b.writeHook || null,
      });
      return {
        mode,
        mergePriority,
        merge: {
          strategy: mergePriority,
          stats: mergeResult.stats,
          conflicts: mergeResult.conflicts,
          blockedDomains: mergeResult.blockedDomains,
          localWriteNeeded: mergeResult.localWriteNeeded,
        },
        report,
        snapshot: summary(mergeResult.merged),
      };
    }

    const report = await applySnapshotToHost(ctx, cloudSnapshot, {
      hostHome: b.hostHome,
      dataDir: ctx.dataDir,
      domains,
      includeKeys: b.includeKeys !== false,
      replace: true,
      reason: 'restore-remote',
      writeHook: b.writeHook || null,
    });
    return {mode, report, snapshot: summary(cloudSnapshot)};
  }

  return await ctx.routes.register((app) => {
    const handlers = new Map();
    const route = (path, handler) => handlers.set(path, handler);

    app.get('/health', (c) => c.json({ok: true, app: 'hanako-sync', version: '0.1.8'}));

    route('diagnostics', async () => {
      const diagnostics = {
        node: process.version,
        networkAvailable: typeof ctx.network?.fetch === 'function',
        modelsAvailable: typeof ctx.models?.listAvailable === 'function' || typeof ctx.models?.list === 'function',
        modelQuery: typeof ctx.models?.listAvailable === 'function' ? 'models.listAvailable / model:list' : 'models.list',
        busAvailable: typeof ctx.bus?.request === 'function',
        checks: {},
      };
      try {
        const r = await listModels(ctx);
        if (!Array.isArray(r?.models)) {
          throw new SyncError('模型返回格式不是 models 数组');
        }
        diagnostics.modelCount = r.models.length;
        diagnostics.modelFields = [...new Set(r.models.flatMap((m) => Object.keys(m || {})))].sort();
        diagnostics.checks.models = {ok: true};
      } catch (e) {
        diagnostics.checks.models = {
          ok: false,
          error: e instanceof SyncError ? e.message : hostFailure(e, 'app/models.read'),
          metadata: errorMetadata(e.cause ?? e),
        };
      }
      try {
        const r = await ctx.bus.request('app:capabilities', {});
        diagnostics.capabilities = Array.isArray(r?.capabilities)
          ? r.capabilities.filter((x) => x && typeof x.capability === 'string').map(({capability, status, enforcement}) => ({capability, status, enforcement}))
          : [];
        diagnostics.checks.capabilities = {ok: true, recognized: Array.isArray(r?.capabilities)};
      } catch (e) {
        diagnostics.checks.capabilities = {ok: false, error: hostFailure(e)};
      }
      const grant = diagnostics.capabilities?.find((x) => x.capability === 'app/models.read');
      if (grant?.status === 'always') {
        diagnostics.modelReadGrant = grant.status;
        if (diagnostics.checks.models.metadata?.code === 'APP_CAPABILITY_DENIED') {
          diagnostics.permissionMismatch = true;
        }
      }
      try {
        diagnostics.host = await inspectHostStatus(ctx, {dataDir: ctx.dataDir});
      } catch {
        diagnostics.host = {exists: false, compatible: false};
      }
      return {diagnostics};
    });

    route('connection.load', async () => ({connection: await connection.load()}));
    route('connection.save', async (b) => {
      await connection.save(b);
      return {saved: true};
    });
    route('connection.clear', async () => {
      await connection.clear();
      await syncState.clear();
      return {cleared: true};
    });

    route('journal.status', async () => await journal.checkRecovery());
    route('journal.resolve', async (b) => {
      const cur = await journal.read();
      if (!cur) {
        return {resolved: true};
      }
      if (b.action === 'rollback' && cur.backupId) {
        const rolled = await restoreFromEncryptedBackup({dataDir: ctx.dataDir, backupId: cur.backupId, hostHome: b.hostHome || cur.hostHome});
        await journal.write({...cur, state: TX_STATES.ROLLED_BACK, error: null});
        return {resolved: true, rolledBack: rolled};
      }
      await journal.write({...cur, state: TX_STATES.FAILED, error: '用户已确认忽略未完成事务'});
      return {resolved: true};
    });

    route('backups.list', async () => ({backups: await backupStore.list()}));
    route('backups.restore', async (b) => {
      if (b.confirm !== true) {
        throw new SyncError('需明确确认后才能从历史备份恢复');
      }
      const result = await restoreFromEncryptedBackup({dataDir: ctx.dataDir, backupId: b.backupId, hostHome: b.hostHome});
      return {result};
    });

    route('list', async (b) => {
      const domains = Array.isArray(b.domains) ? b.domains : SYNC_DOMAINS;
      const s = await collect(ctx, [], {allowEmpty: true, full: true, domains, hostHome: b.hostHome});
      const host = await inspectHostStatus(ctx, {hostHome: b.hostHome, dataDir: ctx.dataDir});
      return {snapshot: summary(s), host};
    });

    route('export', async (b) => {
      const domains = Array.isArray(b.domains) ? b.domains : SYNC_DOMAINS;
      const s = await collect(ctx, b.includeKeys || [], {full: true, domains, hostHome: b.hostHome});
      return {envelope: await seal(s, b.password), snapshot: summary(s)};
    });

    route('inspect', async (b) => {
      const s = await openSnapshot(b.envelope, b.password);
      const domains = Array.isArray(b.domains) ? b.domains : SYNC_DOMAINS;
      const local = await collect(ctx, [], {allowEmpty: true, full: true, domains, hostHome: b.hostHome});
      return {snapshot: summary(s), diff: diff(local, s), domainDiff: diffDomains(local, s)};
    });

    route('pull', async (b) => {
      const r = await github(b).read();
      if (!r) {
        return {exists: false, sha: null};
      }
      const s = await openSnapshot(r.envelope, b.password);
      const domains = Array.isArray(b.domains) ? b.domains : SYNC_DOMAINS;
      const local = await collect(ctx, [], {allowEmpty: true, full: true, domains, hostHome: b.hostHome});
      return {exists: true, sha: r.sha, envelope: r.envelope, snapshot: summary(s), diff: diff(local, s), domainDiff: diffDomains(local, s)};
    });

    route('push', async (b) => {
      if (!Object.hasOwn(b, 'expectedSha') || !(b.expectedSha === null || typeof b.expectedSha === 'string')) {
        throw new SyncError('必须先拉取远端');
      }
      const domains = Array.isArray(b.domains) ? b.domains : SYNC_DOMAINS;
      const s = await collect(ctx, b.includeKeys || [], {full: true, domains, hostHome: b.hostHome});
      const gh = github(b);
      const current = await gh.read();
      if ((current?.sha || null) !== b.expectedSha) {
        throw new SyncError('远端已变化，请重新拉取');
      }
      let toWrite = s;
      if (current) {
        const old = await openSnapshot(current.envelope, b.password);
        const next = new Map(s.providers.map((p) => [p.id, p]));
        for (const p of old.providers) {
          if (p.apiKey && !next.get(p.id)?.apiKey) {
            throw new SyncError('本次会丢失远端已有凭据；请先恢复该供应商并勾选备份，或使用新的备份仓库');
          }
        }
        // 保留未勾选数据域的远端数据，防止只同步模型时清空远端其他数据域
        const merged = mergeSnapshots(null, s, old, {strategy: 'local'});
        toWrite = merged.merged;
      }
      const written = await gh.write(await seal(toWrite, b.password), b.expectedSha);
      await syncState.save(b.repo, written.sha, toWrite);
      return written;
    });

    // 两阶段双向同步：预览生成计划 -> 用户确认冲突项 -> 提交并二次校验 SHA/本地指纹
    route('sync.preview', async (b) => {
      const strategy = ['manual', 'local', 'remote'].includes(b.strategy) ? b.strategy : 'manual';
      if (Array.isArray(b.domains) && b.domains.length === 0) {
        throw new SyncError('至少选择一个同步数据域');
      }
      const domains = Array.isArray(b.domains) ? b.domains : SYNC_DOMAINS;
      const gh = github(b);
      const remoteRead = await gh.read();
      const remoteSnapshot = remoteRead ? await openSnapshot(remoteRead.envelope, b.password) : null;
      const localSnapshot = await collect(ctx, b.includeKeys || [], {
        allowEmpty: Boolean(remoteSnapshot),
        full: true,
        domains,
        hostHome: b.hostHome,
      });
      const baseState = await syncState.load(b.repo);
      const mergeResult = mergeSnapshots(baseState?.snapshot || null, localSnapshot, remoteSnapshot, {strategy});
      const {compatibility} = await getHostAdapter(ctx, {hostHome: b.hostHome, dataDir: ctx.dataDir});
      const localFingerprint = snapshotFingerprint(localSnapshot);
      const expectedSha = remoteRead?.sha || null;
      const planId = storePlan({
        type: 'sync',
        expectedSha,
        localFingerprint,
        params: {...b, strategy, domains},
      });
      return {
        planId,
        expectedSha,
        localFingerprint,
        counts: countPlanItems(mergeResult.planItems),
        items: mergeResult.planItems,
        conflicts: mergeResult.conflicts,
        blockedDomains: mergeResult.blockedDomains,
        localWriteNeeded: mergeResult.localWriteNeeded,
        remoteWriteNeeded: mergeResult.remoteWriteNeeded,
        hostCompatible: compatibility.compatible,
        hostReason: compatibility.reason,
        snapshot: summary(mergeResult.merged),
      };
    });

    route('sync.commit', async (b) => {
      const plan = consumePlan(b.planId, 'sync');
      return await executeSyncCore(plan.params, {
        expectedShaOverride: plan.expectedSha,
        expectedLocalFp: plan.localFingerprint,
        decisions: b.decisions || {},
      });
    });

    route('sync', async (b) => await executeSyncCore(b, {decisions: b.decisions || {}}));

    // 两阶段自动恢复：预览生成差异计划 -> 用户确认 -> 事务式写回并自动回滚
    route('restore.preview', async (b) => {
      const mode = ['remote', 'local', 'merge'].includes(b.mode) ? b.mode : 'remote';
      const mergePriority = ['manual', 'local', 'remote'].includes(b.mergePriority) ? b.mergePriority : 'local';
      if (Array.isArray(b.domains) && b.domains.length === 0) {
        throw new SyncError('至少选择一个恢复数据域');
      }
      const domains = Array.isArray(b.domains) ? b.domains : SYNC_DOMAINS;
      const cloudSnapshot = await openSnapshot(b.envelope, b.password);
      const localSnapshot = await collect(ctx, [], {allowEmpty: true, full: true, domains, hostHome: b.hostHome});
      const {compatibility} = await getHostAdapter(ctx, {hostHome: b.hostHome, dataDir: ctx.dataDir});
      const baseState = b.repo ? await syncState.load(b.repo) : null;

      let items = [];
      let blockedDomains = [];
      let previewSummary = summary(cloudSnapshot);
      if (mode === 'local') {
        previewSummary = summary(localSnapshot);
      } else if (mode === 'merge') {
        const merged = mergeSnapshots(baseState?.snapshot || null, localSnapshot, cloudSnapshot, {strategy: mergePriority});
        items = merged.planItems;
        blockedDomains = merged.blockedDomains;
        previewSummary = summary(merged.merged);
      } else {
        const merged = mergeSnapshots(null, localSnapshot, cloudSnapshot, {strategy: 'remote'});
        items = merged.planItems.map((x) => ({...x, defaultChoice: 'remote'}));
        blockedDomains = merged.blockedDomains;
      }

      const localFingerprint = snapshotFingerprint(localSnapshot);
      const planId = storePlan({
        type: 'restore',
        localFingerprint,
        params: {...b, mode, mergePriority, domains},
      });
      return {
        planId,
        mode,
        mergePriority,
        counts: countPlanItems(items),
        items,
        blockedDomains,
        hostCompatible: mode === 'local' ? true : compatibility.compatible,
        hostReason: compatibility.reason,
        snapshot: previewSummary,
      };
    });

    route('restore.commit', async (b) => {
      const plan = consumePlan(b.planId, 'restore');
      return await executeRestoreCore(plan.params, {
        expectedLocalFp: plan.localFingerprint,
        decisions: b.decisions || {},
      });
    });

    route('restore', async (b) => {
      if (b.confirm !== true) {
        throw new SyncError('需明确确认后才能执行恢复操作');
      }
      return await executeRestoreCore(b, {decisions: b.decisions || {}});
    });

    // 保留单供应商明文查看作为手动核对兜底
    route('reveal', async (b) => {
      if (b.confirm !== true) {
        throw new SyncError('需明确确认显示凭据');
      }
      const s = await openSnapshot(b.envelope, b.password);
      const p = s.providers.find((x) => x.id === b.id);
      if (!p?.apiKey) {
        throw new SyncError('该供应商未备份 API Key');
      }
      return {credential: {id: p.id, baseUrl: p.baseUrl, api: p.api, apiKey: p.apiKey}};
    });

    app.post('/rpc', async (c) => {
      c.header?.('Cache-Control', 'no-store');
      const respond = (payload, status = 200) => c.json({app: 'hanako-sync', ...payload}, status);
      if (busy) {
        return respond({ok: false, error: '已有操作正在进行'}, 409);
      }
      busy = true;
      try {
        const body = await c.req.json();
        if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.method !== 'string' || !handlers.has(body.method)) {
          return respond({ok: false, error: '不支持的 RPC 方法'}, 400);
        }
        const params = body.params ?? {};
        if (typeof params !== 'object' || Array.isArray(params)) {
          return respond({ok: false, error: 'RPC 参数必须是对象'}, 400);
        }
        try {
          return respond({ok: true, ...(await handlers.get(body.method)(params))});
        } catch (e) {
          return respond({ok: false, error: e instanceof SyncError ? e.message : '操作 ' + body.method + '：' + hostFailure(e)}, 400);
        }
      } catch {
        return respond({ok: false, error: '无效 JSON 请求'}, 400);
      } finally {
        busy = false;
      }
    });
  });
}

export default defineApp(async (sdk) => {
  await apply(sdk);
});
