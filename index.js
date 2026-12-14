import {defineApp} from './vendor/hana-sdk/dist/app-contract/server-client.js';
import {collect,seal,openSnapshot,summary,diff,diffDomains,SyncError,listModels,hostFailure,errorMetadata} from './lib/core.js';
import {client} from './lib/github.js';
import {createConnectionStore} from './lib/connection-store.js';
import {SYNC_DOMAINS,applySnapshotToHost,inspectHostStatus} from './lib/host-store.js';
import {createSyncStateStore,mergeSnapshots} from './lib/merge.js';

export const name = 'hanako-sync';

export async function apply(ctx) {
  const github = (b) => client(b.repo, b.token, ctx.network?.fetch?.bind(ctx.network));
  const connection = createConnectionStore(ctx.dataDir);
  const syncState = createSyncStateStore(ctx.dataDir);
  let busy = false;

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
        diagnostics.host = await inspectHostStatus({dataDir: ctx.dataDir});
      } catch {
        diagnostics.host = {exists: false};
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

    route('list', async (b) => {
      const s = await collect(ctx, [], {allowEmpty: true, full: true, domains: b.domains || SYNC_DOMAINS, hostHome: b.hostHome});
      const host = await inspectHostStatus({hostHome: b.hostHome, dataDir: ctx.dataDir});
      return {snapshot: summary(s), host};
    });

    route('export', async (b) => {
      const s = await collect(ctx, b.includeKeys || [], {full: true, domains: b.domains || SYNC_DOMAINS, hostHome: b.hostHome});
      return {envelope: await seal(s, b.password), snapshot: summary(s)};
    });

    route('inspect', async (b) => {
      const s = await openSnapshot(b.envelope, b.password);
      const local = await collect(ctx, [], {allowEmpty: true, full: true, domains: b.domains || SYNC_DOMAINS, hostHome: b.hostHome});
      return {snapshot: summary(s), diff: diff(local, s), domainDiff: diffDomains(local, s)};
    });

    route('pull', async (b) => {
      const r = await github(b).read();
      if (!r) {
        return {exists: false, sha: null};
      }
      const s = await openSnapshot(r.envelope, b.password);
      const local = await collect(ctx, [], {allowEmpty: true, full: true, domains: b.domains || SYNC_DOMAINS, hostHome: b.hostHome});
      return {exists: true, sha: r.sha, envelope: r.envelope, snapshot: summary(s), diff: diff(local, s), domainDiff: diffDomains(local, s)};
    });

    route('push', async (b) => {
      if (!Object.hasOwn(b, 'expectedSha') || !(b.expectedSha === null || typeof b.expectedSha === 'string')) {
        throw new SyncError('必须先拉取远端');
      }
      const s = await collect(ctx, b.includeKeys || [], {full: true, domains: b.domains || SYNC_DOMAINS, hostHome: b.hostHome});
      const gh = github(b);
      const current = await gh.read();
      if ((current?.sha || null) !== b.expectedSha) {
        throw new SyncError('远端已变化，请重新拉取');
      }
      if (current) {
        const old = await openSnapshot(current.envelope, b.password);
        const next = new Map(s.providers.map((p) => [p.id, p]));
        for (const p of old.providers) {
          if (p.apiKey && !next.get(p.id)?.apiKey) {
            throw new SyncError('本次会丢失远端已有凭据；请先恢复该供应商并勾选备份，或使用新的备份仓库');
          }
        }
      }
      const written = await gh.write(await seal(s, b.password), b.expectedSha);
      await syncState.save(b.repo, written.sha, s);
      return written;
    });

    // 自动写回宿主：支持 1.以云端为准(remote) 2.以本地为准(local) 3.合并云端与本地(merge，可指定以本地为主或以云端为主)
    route('restore', async (b) => {
      if (b.confirm !== true) {
        throw new SyncError('需明确确认后才能执行恢复操作');
      }
      const mode = ['remote', 'local', 'merge'].includes(b.mode) ? b.mode : 'remote';
      const mergePriority = ['local', 'remote'].includes(b.mergePriority) ? b.mergePriority : 'local';
      const domains = Array.isArray(b.domains) && b.domains.length > 0 ? b.domains : SYNC_DOMAINS;
      const cloudSnapshot = await openSnapshot(b.envelope, b.password);

      if (mode === 'local') {
        const localSnapshot = await collect(ctx, [], {allowEmpty: true, full: true, domains, hostHome: b.hostHome});
        return {
          mode,
          report: {
            hostHome: null,
            backupDir: null,
            applied: {providers: 0, models: 0, agents: 0, roles: 0, settings: 0, skills: 0, extensions: 0, sessions: 0},
            filesWritten: [],
            sdkApplied: [],
            warnings: [],
            restartRecommended: false,
            preservedLocal: true,
          },
          snapshot: summary(localSnapshot),
        };
      }

      if (mode === 'merge') {
        const localSnapshot = await collect(ctx, [], {allowEmpty: true, full: true, domains, hostHome: b.hostHome});
        const baseState = b.repo ? await syncState.load(b.repo) : null;
        const mergeResult = mergeSnapshots(baseState?.snapshot || null, localSnapshot, cloudSnapshot, {strategy: mergePriority});
        const report = await applySnapshotToHost(ctx, mergeResult.merged, {
          hostHome: b.hostHome,
          dataDir: ctx.dataDir,
          domains,
          includeKeys: b.includeKeys !== false,
          replace: false,
        });
        return {
          mode,
          mergePriority,
          merge: {
            strategy: mergePriority,
            stats: mergeResult.stats,
            conflicts: mergeResult.conflicts,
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
      });
      return {mode, report, snapshot: summary(cloudSnapshot)};
    });

    // 自动双向三方合并同步：拉取远端 -> 采集本地 -> 三方合并 -> 自动写回宿主 -> 上传合并结果 -> 更新基准状态
    route('sync', async (b) => {
      const strategy = ['newest', 'local', 'remote'].includes(b.strategy) ? b.strategy : 'newest';
      const domains = Array.isArray(b.domains) && b.domains.length > 0 ? b.domains : SYNC_DOMAINS;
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

      let restoreReport = null;
      if (mergeResult.localWriteNeeded) {
        restoreReport = await applySnapshotToHost(ctx, mergeResult.merged, {
          hostHome: b.hostHome,
          dataDir: ctx.dataDir,
          domains,
          includeKeys: b.restoreKeys !== false,
        });
      }

      let nextSha = remoteRead?.sha || null;
      let nextEnvelope = remoteRead?.envelope || '';
      if (mergeResult.remoteWriteNeeded) {
        nextEnvelope = await seal(mergeResult.merged, b.password);
        const written = await gh.write(nextEnvelope, remoteRead?.sha || null);
        nextSha = written.sha;
      }

      await syncState.save(b.repo, nextSha, mergeResult.merged);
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
          localWriteNeeded: mergeResult.localWriteNeeded,
          remoteWriteNeeded: mergeResult.remoteWriteNeeded,
        },
        restoreReport,
      };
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
