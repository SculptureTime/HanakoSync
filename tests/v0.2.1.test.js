import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp,mkdir,readdir,readFile,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {apply} from '../index.js';
import {collect,summary,hostFailure,seal,openSnapshot} from '../lib/core.js';
import {applySnapshotToHost,createEncryptedBackupStore,createSyncJournal,TX_STATES} from '../lib/host-store.js';
import {resolveRealHostHome,runRuntimeApply,runRuntimeProbe} from '../lib/runtime-runner.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function createRealWorkerRuntime(opts = {}) {
  const jobs = new Map();
  let seq = 0;
  return {
    async start(spec) {
      if (opts.denyError) {
        throw opts.denyError;
      }
      // 校验命令行参数与加密请求文件绝不含明文凭据
      if (opts.onStart) {
        await opts.onStart(spec);
      }
      const runtimeId = 'rt-' + (++seq);
      const child = spawn(process.execPath, [resolve(ROOT, spec.entry), ...(spec.args || [])], {
        cwd: ROOT,
        env: {...process.env, USERPROFILE: opts.fakeRedirectedHome || process.env.USERPROFILE, HOME: opts.fakeRedirectedHome || process.env.HOME},
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const rec = {runtimeId, state: 'ready', profile: spec.profile, enforcement: 'none', backend: 'win32-job', exitCode: undefined, child};
      child.on('exit', (code) => {
        if (rec.state === 'stopping') {
          rec.state = 'stopped';
        } else {
          rec.state = code === 0 ? 'exited' : 'failed';
        }
        rec.exitCode = code ?? undefined;
      });
      jobs.set(runtimeId, rec);
      return {runtimeId, state: rec.state, profile: rec.profile, enforcement: rec.enforcement, backend: rec.backend};
    },
    async get(runtimeId) {
      const rec = jobs.get(runtimeId);
      return rec ? {runtimeId: rec.runtimeId, state: rec.state, exitCode: rec.exitCode, profile: rec.profile, enforcement: rec.enforcement, backend: rec.backend} : null;
    },
    async stop(runtimeId) {
      const rec = jobs.get(runtimeId);
      if (rec) {
        rec.state = 'stopping';
        try {
          rec.child.kill();
        } catch {
          // 忽略已退出进程
        }
        rec.state = 'stopped';
      }
      return {runtimeId, state: 'stopped'};
    },
  };
}

test('v0.2.1-1: dataHome resolution ignores redirected .runtime-tmp homedir, derives from ctx.dataDir, flags multi-candidate ambiguity, and reports ok:false when missing', async () => {
  const work = await mkdtemp(join(tmpdir(), 'hanako-v021-home-'));
  const realHome = join(work, '.hanako');
  const dataDir = join(realHome, 'app-data', 'hanako-sync');
  const redirectedHome = join(dataDir, '.runtime-tmp');
  await mkdir(redirectedHome, {recursive: true});
  await mkdir(join(realHome, 'agents', 'hanako'), {recursive: true});
  await writeFile(join(realHome, 'provider-catalog.json'), JSON.stringify({
    catalogVersion: 2,
    providers: {deepseek: {base_url: 'https://api.deepseek.com', api_key: 'sk-redacted', api: 'openai-completions', enabled: true, models: ['deepseek-chat']}},
  }), 'utf8');

  const prevEnv = process.env.HANA_HOME;
  try {
    delete process.env.HANA_HOME;
    // 1. 仅凭 ctx.dataDir 自动反推真实宿主目录，拒绝 .runtime-tmp
    const r1 = await resolveRealHostHome({dataDir});
    assert.equal(r1.hostHome, realHome);
    assert.equal(r1.source, 'dataDir-ancestor');

    const rBad = await resolveRealHostHome({dataDir}, join(redirectedHome, '.hanako'));
    assert.equal(rBad.hostHome, null);
    assert.equal(rBad.source, 'rejected-private');

    // 2. 多个候选目录（HANA_HOME 与 dataDir-ancestor 不一致）必须报告 ambiguous 要求用户确认
    process.env.HANA_HOME = join(work, 'other-hanako');
    const rAmb = await resolveRealHostHome({dataDir});
    assert.equal(rAmb.ambiguous, true);
    assert(rAmb.candidates.length >= 2);
    delete process.env.HANA_HOME;

    // 3. 即使受管运行时 USERPROFILE 被重定向到 .runtime-tmp，仍准确探测真实目录
    const ctx = {dataDir, runtime: createRealWorkerRuntime({fakeRedirectedHome: redirectedHome})};
    const probeOk = await runRuntimeProbe(ctx, {probeDir: join(work, 'probe-out')});
    assert.equal(probeOk.ok, true);
    assert.equal(probeOk.dataHome.path, realHome);
    assert.equal(probeOk.dataHome.metadata.configuredProviderCount, 1);
    assert.equal(probeOk.dataHome.metadata.agentCount, 1);

    // 真机安装目录嵌套结构：用户留空，默认探测目录位于自己的 app-data。
    const defaultProbe = await runRuntimeProbe(ctx);
    assert.equal(defaultProbe.ok, true);
    assert.equal(defaultProbe.probeDir, join(dataDir, 'runtime-probe'));
    assert.equal(defaultProbe.dataHome.path, realHome);
    assert.equal(defaultProbe.passed, 6);
    assert.deepEqual(await readdir(defaultProbe.probeDir), []);
    for (const forbidden of [realHome, join(realHome, 'agents'), join(realHome, 'app-data', 'other-app', 'runtime-probe'), join(dataDir, 'another-dir'), work]) {
      await assert.rejects(
        () => runRuntimeProbe(ctx, {probeDir: forbidden}),
        (err) => err.code === 'RUNTIME_NONZERO_EXIT' && err.probeErrorCode === 'PROBE_DIRECTORY_PROTECTED' &&
          /受保护宿主目录重叠/.test(hostFailure(err)) && /退出码：1/.test(hostFailure(err))
      );
    }
    const nonempty = join(work, 'nonempty-probe');
    await mkdir(nonempty);
    await writeFile(join(nonempty, 'keep.txt'), 'keep');
    await assert.rejects(() => runRuntimeProbe(ctx, {probeDir: nonempty}), (err) => err.probeErrorCode === 'PROBE_DIRECTORY_NOT_EMPTY');
    assert.equal(await readFile(join(nonempty, 'keep.txt'), 'utf8'), 'keep');

    // 4. 真实目录不存在时必须如实报告 host-home-readonly-inspect 为 ok:false（绝不虚报 ok:true）
    const probeMissing = await runRuntimeProbe(ctx, {probeDir: join(work, 'probe-out-2'), hostHome: join(work, 'does-not-exist')});
    assert.equal(probeMissing.ok, false);
    const hostCheck = probeMissing.checks.find((c) => c.id === 'host-home-readonly-inspect');
    assert.equal(hostCheck.ok, false);
  } finally {
    if (prevEnv === undefined) {
      delete process.env.HANA_HOME;
    } else {
      process.env.HANA_HOME = prevEnv;
    }
    await rm(work, {recursive: true, force: true});
  }
});

test('v0.2.1-2: runtime IPC and pre-write backups contain ZERO plaintext secrets on disk or CLI args', async () => {
  const work = await mkdtemp(join(tmpdir(), 'hanako-v021-enc-'));
  const realHome = join(work, '.hanako');
  const dataDir = join(realHome, 'app-data', 'hanako-sync');
  await mkdir(dataDir, {recursive: true});
  const secretKey = 'sk-super-secret-plaintext-check-999';
  await writeFile(join(realHome, 'provider-catalog.json'), JSON.stringify({
    catalogVersion: 2,
    providers: {deepseek: {base_url: 'https://api.deepseek.com', api_key: secretKey, api: 'openai-completions', models: ['deepseek-chat']}},
  }), 'utf8');

  let checkedReqOnDisk = false;
  try {
    const ctx = {
      dataDir,
      runtime: createRealWorkerRuntime({
        onStart: async (spec) => {
          // 命令行参数绝不含明文密钥
          assert(!spec.args.join(' ').includes(secretKey));
          // 请求文件已加密，绝不含明文密钥
          const reqRaw = await readFile(spec.args[0], 'utf8');
          assert(!reqRaw.includes(secretKey));
          assert(reqRaw.startsWith('HANAKO-FRAMED-JSON-2\n'));
          checkedReqOnDisk = true;
        },
      }),
    };
    const res = await runRuntimeApply(ctx, {
      hostHome: realHome,
      domains: ['providers'],
      snapshot: {providers: [{id: 'deepseek', baseUrl: 'https://api.deepseek.com', api: 'openai-completions', apiKey: secretKey, models: ['deepseek-chat']}]},
    });
    assert.equal(checkedReqOnDisk, true);
    assert.equal(res.ok, true);
    assert(res.backupId);

    // 校验加密备份文件不含明文密钥，且可被 createEncryptedBackupStore 解密还原
    const backupDir = join(dataDir, 'restore-backups');
    const encFiles = (await readdir(backupDir)).filter((f) => f.endsWith('.enc.json'));
    assert(encFiles.length >= 1);
    const encRaw = await readFile(join(backupDir, encFiles[0]), 'utf8');
    assert(!encRaw.includes(secretKey));
    const opened = await createEncryptedBackupStore(dataDir).load(res.backupId);
    assert(opened.files['provider-catalog.json'].includes(secretKey));

    // 任务结束后临时交换文件已销毁清理
    const remainingJobs = await readdir(join(dataDir, 'runtime-jobs'));
    assert.equal(remainingJobs.length, 0);
  } finally {
    await rm(work, {recursive: true, force: true});
  }
});

test('v0.2.1-3: unified collect merges runtime complete config with SDK stats, and falls back to partial when runtime denied', async () => {
  const work = await mkdtemp(join(tmpdir(), 'hanako-v021-collect-'));
  const realHome = join(work, '.hanako');
  const dataDir = join(realHome, 'app-data', 'hanako-sync');
  await mkdir(join(realHome, 'agents', 'hanako'), {recursive: true});
  await mkdir(join(realHome, 'user'), {recursive: true});
  await mkdir(join(realHome, 'extensions'), {recursive: true});
  await mkdir(dataDir, {recursive: true});

  await writeFile(join(realHome, 'provider-catalog.json'), JSON.stringify({
    catalogVersion: 2,
    providers: {
      deepseek: {base_url: 'https://api.deepseek.com', api_key: 'sk-ds', api: 'openai-completions', enabled: true, models: ['deepseek-chat']},
      disabled_p: {base_url: 'https://x.invalid', api: 'openai-completions', enabled: false, models: ['m-off']},
    },
  }), 'utf8');
  await writeFile(join(realHome, 'agents', 'hanako', 'AGENTS.md'), '# Persona\n', 'utf8');
  await mkdir(join(realHome, 'agents', 'orphan'), {recursive: true});
  await writeFile(join(realHome, 'agents', 'orphan', 'AGENTS.md'), '# Must not sync\n', 'utf8');
  await writeFile(join(realHome, 'agents', 'hanako', 'pinned.md'), '# Private memory\n', 'utf8');
  await writeFile(join(realHome, 'user', 'preferences.json'), JSON.stringify({locale: 'zh-CN', workspace_ui_state: {mountId: 'm1'}}), 'utf8');
  await writeFile(join(realHome, 'extensions', 'installs.json'), JSON.stringify({schemaVersion: 1, records: {'app:demo': {id: 'demo', kind: 'app', version: '1.0.0', location: 'C:\\x'}}}), 'utf8');

  try {
    const ctxOk = {
      dataDir,
      models: {listAvailable: async () => ({models: [
        {provider: 'deepseek', id: 'deepseek-chat', contextWindow: 64000},
        {provider: 'deepseek', id: 'sdk-only-model'},
        {provider: 'sdk-only-provider', id: 'sdk-only-model'},
        {provider: 'sdk-only-provider', id: 'sdk-only-model'},
      ]})},
      agents: {list: async () => ({agents: [{id: 'hanako', name: 'Hanako'}]}), profile: async () => ({}), config: async () => ({config: {}})},
      runtime: createRealWorkerRuntime(),
    };
    const snap = await collect(ctxOk, ['deepseek'], {full: true, domains: ['providers', 'agents', 'settings', 'extensions'], hostHome: realHome});
    const sum = summary(snap);
    assert.equal(sum.providerStats.configuredProviders, 2);
    assert.equal(sum.providerStats.enabledProviders, 1);
    assert.equal(sum.providerStats.availableProviders, 2);
    assert.equal(sum.providerStats.configuredModels, 2);
    assert.equal(sum.providerStats.availableModels, 3);
    assert.equal(sum.providerStats.sdkOnlyProviders, 1);
    assert.equal(sum.providerStats.sdkOnlyModels, 2);
    assert.deepEqual(snap.providers.map(p => p.id), ['deepseek', 'disabled_p']);
    assert.deepEqual(snap.providers[0].models, ['deepseek-chat']);
    assert.deepEqual(snap.agents.map(a => a.id), ['hanako']);
    assert.equal(sum.agentStats.unconfirmed, 1);
    assert(!Object.hasOwn(snap.agents[0].files, 'pinned.md'));
    const envelope = await seal(snap, 'test-password-123456');
    assert(!envelope.includes('sk-ds'));
    const decoded = await openSnapshot(envelope, 'test-password-123456');
    assert.deepEqual(decoded, JSON.parse(JSON.stringify(snap)));
    assert.equal(sum.domains.settings, 1);
    assert.equal(sum.domains.extensions, 1);
    assert.equal(snap.domainStatus.providers, 'complete');

    // 当受管运行时权限被拒绝且 Node FS 不可达时，providers 必须降级标记 partial，防止覆盖云端完整快照
    const ctxDenied = {
      dataDir: join(work, 'isolated-data'),
      models: {listAvailable: async () => ({models: [{provider: 'deepseek', id: 'deepseek-chat'}]})},
      runtime: createRealWorkerRuntime({denyError: Object.assign(new Error('denied'), {code: 'LOCAL_MACHINE_DENIED'})}),
    };
    const partialSnap = await collect(ctxDenied, [], {full: true, domains: ['providers'], hostHome: join(work, 'unreachable-home')});
    assert.equal(partialSnap.domainStatus.providers, 'partial');
    assert.equal(summary(partialSnap).providerStats.sourceMode, 'sdk-partial');
  } finally {
    await rm(work, {recursive: true, force: true});
  }
});

test('v0.2.1-4: concurrency guard blocks newly created file, safe rollback preserves third-party edits as RECOVERY_REQUIRED, and runtime.apply enforces planId binding', async () => {
  const work = await mkdtemp(join(tmpdir(), 'hanako-v021-tx-'));
  const realHome = join(work, '.hanako');
  const dataDir = join(realHome, 'app-data', 'hanako-sync');
  await mkdir(join(realHome, 'agents', 'hanako'), {recursive: true});
  await mkdir(dataDir, {recursive: true});
  await writeFile(join(realHome, 'provider-catalog.json'), JSON.stringify({catalogVersion: 2, providers: {}}), 'utf8');
  await writeFile(join(realHome, 'agents', 'hanako', 'AGENTS.md'), '# Orig\n', 'utf8');

  try {
    const ctx = {dataDir, runtime: createRealWorkerRuntime()};

    // 1. expectedAbsent 保护：文件在预览后被新建时拒绝覆盖
    await assert.rejects(
      () => runRuntimeApply(ctx, {
        hostHome: realHome,
        domains: ['providers'],
        snapshot: {providers: [{id: 'p1', baseUrl: 'https://p1', api: 'openai-completions', models: ['m1']}]},
        expectedAbsent: ['provider-catalog.json'],
      }),
      /预览确认后被新建/
    );

    // 2. 失败回滚时若第三方修改了已写文件，拒绝覆盖第三方修改并落盘 RECOVERY_REQUIRED
    await assert.rejects(
      () => runRuntimeApply(ctx, {
        hostHome: realHome,
        domains: ['providers', 'agents'],
        snapshot: {
          providers: [{id: 'p1', baseUrl: 'https://p1', api: 'openai-completions', models: ['m1']}],
          agents: [{id: 'hanako', files: {'AGENTS.md': '# New\n'}}],
        },
        failAtIndex: 1,
        simulateExternalEditRel: 'provider-catalog.json',
      }),
      /RECOVERY_REQUIRED/
    );
    assert(String(await readFile(join(realHome, 'provider-catalog.json'), 'utf8')).includes('thirdPartyEdit'));
    const j = await createSyncJournal(dataDir).checkRecovery();
    assert.equal(j.needsRecovery, true);

    // 3. runtime.apply 必须绑定预览计划 planId，禁止仅凭 confirm:true 任意写入
    await createSyncJournal(dataDir).write({txId: 'cleared', state: TX_STATES.COMPLETED});
    const routes = {};
    await apply({
      dataDir,
      runtime: ctx.runtime,
      models: {list: async () => ({models: []})},
      bus: {request: async () => ({capabilities: []})},
      routes: {register: async (fn) => fn({get: (p, h) => { routes[p] = h; }, post: (p, h) => { routes[p] = h; }})},
    });
    const directRes = await routes['/rpc']({req: {json: async () => ({method: 'runtime.apply', params: {confirm: true, domains: ['providers']}})}, json: (x) => x});
    assert.equal(directRes.ok, false);
    assert(directRes.error.includes('planId'));
  } finally {
    await rm(work, {recursive: true, force: true});
  }
});
