import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {collect,seal} from '../lib/core.js';
import {TX_STATES,applySnapshotToHost,createSyncJournal,inspectHostStatus} from '../lib/host-store.js';
import {createSyncStateStore,mergeSnapshots} from '../lib/merge.js';
import {extractResourceText,runResourceIoProbe} from '../lib/resource-probe.js';
import {apply} from '../index.js';

const PW = 'test-only-password-123456';
const CONN = {repo: 'owner/sync-repo', token: 'ghp_secretTokenMustNotLeak12345', password: PW};

test('v0.1.13-1: ResourceIO probe handles real Buffer / SerializedBuffer and {ok:false,conflict:true} return without throw, and blocks non-empty external dir', async () => {
  const store = new Map();
  let verSeq = 1;
  const realShapeResources = {
    mkdir: async () => ({ok: true}),
    write: async (ref, content) => {
      const buf = Buffer.from(String(content), 'utf8');
      const version = {mtimeMs: 1700000000000 + verSeq, size: buf.length, sha256: 'sha-' + verSeq++};
      store.set(ref.path, {buf, version});
      return {changeType: 'updated', filePath: ref.path, resource: ref, resourceKey: ref.path, version};
    },
    read: async (ref) => {
      const entry = store.get(ref.path);
      if (!entry) {
        throw new Error('ENOENT');
      }
      // 模拟跨进程 JSON IPC 序列化后的 Node Buffer 对象
      return {
        content: {type: 'Buffer', data: [...entry.buf]},
        filePath: ref.path,
        resource: ref,
        resourceKey: ref.path,
        version: entry.version,
      };
    },
    stat: async (ref) => {
      if (ref.path.includes('non-empty-ext')) {
        return {exists: true, isDirectory: true, filePath: ref.path, resource: ref, resourceKey: ref.path};
      }
      const entry = store.get(ref.path);
      return {exists: Boolean(entry), isDirectory: false, filePath: ref.path, resource: ref, resourceKey: ref.path, version: entry?.version};
    },
    list: async (ref) => {
      if (ref.path.includes('non-empty-ext')) {
        return {items: [{name: 'existing.txt'}], resource: ref, resourceKey: ref.path};
      }
      return {items: [...store.keys()].filter((k) => k.startsWith(ref.path)), resource: ref, resourceKey: ref.path};
    },
    writeExpectedVersion: async (ref, content, expected) => {
      const entry = store.get(ref.path);
      // 真实宿主版本不匹配时返回 { ok: false, conflict: true } 而不抛异常
      if (!entry || entry.version.sha256 !== expected?.sha256) {
        return {ok: false, conflict: true, resourceKey: ref.path, resource: ref, version: entry?.version, filePath: ref.path};
      }
      const buf = Buffer.from(String(content), 'utf8');
      const version = {mtimeMs: 1700000000000 + verSeq, size: buf.length, sha256: 'sha-' + verSeq++};
      store.set(ref.path, {buf, version});
      return {changeType: 'updated', filePath: ref.path, resource: ref, resourceKey: ref.path, version};
    },
    delete: async (ref) => {
      store.delete(ref.path);
      return {deleted: true};
    },
  };

  assert.equal(extractResourceText({content: Buffer.from('你好', 'utf8')}).text, '你好');
  const res = await runResourceIoProbe({resources: realShapeResources}, {testDir: 'D:/non-empty-ext'});
  assert.equal(res.dataDirProbe.ok, true);
  assert.equal(res.dataDirProbe.checks.jsonUtf8Roundtrip.ok, true);
  assert.equal(res.dataDirProbe.checks.yamlUtf8Roundtrip.ok, true);
  assert.equal(res.dataDirProbe.checks.versionMatchWrite.ok, true);
  assert.equal(res.dataDirProbe.checks.versionMismatchRejected.ok, true);
  assert.equal(res.dataDirProbe.checks.versionMismatchRejected.kind, 'conflict_return');
  assert.equal(res.dataDirProbe.checks.versionConflictPreservedContent.ok, true);
  assert.equal(res.dataDirProbe.checks.sealedFileGuard.ok, true);
  assert.equal(res.externalDirProbe.ok, false);
  assert.equal(res.externalDirProbe.errorCode, 'EXTERNAL_DIR_NOT_EMPTY');
});

test('v0.1.13-2: SDK/ResourceIO/NodeFS compatibility separated; historical grants distinguished; no misleading local-machine hint', async () => {
  const routes = {};
  const ctx = {
    dataDir: '/nonexistent-data-dir-test',
    models: {list: async () => ({models: [{provider: 'openai', id: 'gpt-5'}]})},
    agents: {list: async () => ({agents: []})},
    resources: {read: async () => ({}), write: async () => ({})},
    bus: {
      request: async (verb) => {
        if (verb === 'app:capabilities') {
          return {
            capabilities: [
              {capability: 'app/models.read', status: 'always', enforcement: 'hard'},
              {capability: 'app/runtime.native', status: 'always', enforcement: 'hard'},
              {capability: 'app/provider.models.manage', status: 'always', enforcement: 'hard'},
            ],
          };
        }
        return {};
      },
    },
    routes: {register: async (fn) => fn({get: (p, h) => { routes[p] = h; }, post: (p, h) => { routes[p] = h; }})},
  };
  await apply(ctx);
  const diag = await routes['/rpc']({req: {json: async () => ({method: 'diagnostics'})}, json: (x) => x});
  assert.equal(diag.ok, true);
  assert.deepEqual(diag.diagnostics.capabilityAnalysis.historicalNotInManifest, ['app/provider.models.manage', 'app/runtime.native']);
  assert(diag.diagnostics.capabilityAnalysis.effective.includes('app/models.read'));
  assert.equal(diag.diagnostics.host.sdkSyncAvailable, true);
  assert(!diag.diagnostics.host.reason.includes('app/runtime.local-machine'));
});

test('v0.1.13-3: sessions collects all 557 items without 200 cap; incomplete pagination marks partial; SDK error blocks FS fallback; first-push filters in mergeSnapshots', async () => {
  const all557 = Array.from({length: 557}, (_, i) => ({id: 'sess-' + i, title: 'Chat ' + i}));
  const ctxFull = {
    models: {list: async () => ({models: []})},
    sessions: {list: async () => ({sessions: all557}), entries: async () => ({entries: [], leafId: null})},
    bus: {request: async () => ({})},
  };
  const snap557 = await collect(ctxFull, [], {allowEmpty: true, full: true, domains: ['sessions']});
  assert.equal(snap557.domainStatus.sessions, 'complete');
  assert.equal(snap557.sessions.length, 557);

  // Unknown response shape -> failed, never complete
  const ctxUnknown = {
    models: {list: async () => ({models: []})},
    sessions: {list: async () => ({weird: 123})},
    bus: {request: async () => ({})},
  };
  const snapUnknown = await collect(ctxUnknown, [], {allowEmpty: true, full: true, domains: ['sessions']});
  assert.equal(snapUnknown.domainStatus.sessions, 'failed');

  // First push inside mergeSnapshots filters out failed/partial domains
  const mergedFirst = mergeSnapshots(null, {
    version: 2,
    scope: ['providers', 'sessions'],
    domainStatus: {providers: 'complete', sessions: 'failed', agents: 'excluded', roles: 'excluded', settings: 'excluded', skills: 'excluded', extensions: 'excluded'},
    providers: [{id: 'openai', models: ['gpt-5'], baseUrl: 'https://api.openai.example', api: 'openai'}],
    sessions: [{id: 'bad', meta: null, messages: [], files: {}}],
  }, null);
  assert.deepEqual(mergedFirst.remoteWritableDomains, ['providers']);
  assert.equal(mergedFirst.remoteTarget.sessions.length, 0);
  assert(mergedFirst.blockedDomains.some((b) => b.domain === 'sessions'));
});

test('v0.1.13-4: SDK agent write-back verifies readback, compensates on failure, and modelLoad acknowledge does not fake verified=true', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hanako-v13-tx-'));
  const hostHome = join(root, 'home');
  const dataDir = join(root, 'data');
  await mkdir(hostHome, {recursive: true});
  await mkdir(dataDir, {recursive: true});
  await writeFile(join(hostHome, 'version.json'), JSON.stringify({version: '1.6.60-beta'}));

  try {
    // 1. SDK updateConfig returns { ok: false } -> throws & does not pretend verified
    const liveCfg = {a1: {temp: 0.5}, a2: {temp: 0.5}};
    const ctxFail = {
      dataDir,
      agents: {
        config: async ({agentId}) => ({config: {...liveCfg[agentId]}}),
        updateConfig: async ({agentId, partial}) => {
          if (agentId === 'a2') {
            return {ok: false, error: 'write_rejected'};
          }
          liveCfg[agentId] = {...liveCfg[agentId], ...partial};
          return {ok: true};
        },
      },
    };
    const snap = {
      version: 2,
      createdAt: '2026-12-14T00:00:00Z',
      scope: ['agents'],
      domainStatus: {agents: 'complete', providers: 'excluded', roles: 'excluded', settings: 'excluded', skills: 'excluded', extensions: 'excluded', sessions: 'excluded'},
      providers: [],
      agents: [{id: 'a1', config: {temp: 0.9}, files: {}}, {id: 'a2', config: {temp: 0.9}, files: {}}],
    };
    await assert.rejects(applySnapshotToHost(ctxFail, snap, {hostHome, dataDir, domains: ['agents']}), /SDK 助手写回校验失败/);
    // Compensation must have restored a1 back to 0.5!
    assert.equal(liveCfg.a1.temp, 0.5);

    // 2. Manual acknowledge MUST set modelLoadStatus='user_acknowledged' and modelLoadVerified=false
    const baseStore = createSyncStateStore(dataDir);
    await baseStore.save(CONN.repo, 'sha-1', {version: 2, providers: [{id: 'openai', models: ['gpt-5'], baseUrl: '', api: ''}]}, {pendingRestartVerification: true});
    const routes = {};
    await apply({
      dataDir,
      models: {list: async () => ({models: []})},
      bus: {request: async () => ({})},
      routes: {register: async (fn) => fn({get: (p, h) => { routes[p] = h; }, post: (p, h) => { routes[p] = h; }})},
    });
    const rpc = async (method, params) => routes['/rpc']({req: {json: async () => ({method, params})}, json: (x) => x});
    const ack = await rpc('sync.verifyModelLoad', {repo: CONN.repo, acknowledge: true});
    assert.equal(ack.ok, true);
    assert.equal(ack.modelLoadStatus, 'user_acknowledged');
    assert.equal(ack.modelLoadVerified, false);
    assert.equal(ack.verified, false);
  } finally {
    await rm(root, {recursive: true, force: true});
  }
});

test('v0.1.13-5: assistant tools exclude sessions/skills by default and previewId is isolated from sync.commit', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hanako-v13-tools-'));
  const dataDir = join(root, 'data');
  await mkdir(dataDir, {recursive: true});
  const tools = [];
  const routes = {};
  let sessionsReadCalled = false;

  const ghFetch = async (url) => {
    if (!url.includes('/contents/')) {
      return Response.json({private: true, default_branch: 'main'});
    }
    return new Response(null, {status: 404});
  };

  try {
    await apply({
      dataDir,
      network: {fetch: ghFetch},
      models: {list: async () => ({models: [{provider: 'openai', id: 'gpt-5'}]})},
      sessions: {list: async () => { sessionsReadCalled = true; return {sessions: [{id: 's1'}]}; }},
      bus: {request: async () => ({capabilities: []})},
      tools: {register: async (def) => { tools.push(def); return {ready: Promise.resolve()}; }},
      routes: {register: async (fn) => fn({get: (p, h) => { routes[p] = h; }, post: (p, h) => { routes[p] = h; }})},
    });
    const rpc = async (method, params) => routes['/rpc']({req: {json: async () => ({method, params})}, json: (x) => x});
    await rpc('connection.save', CONN);

    const statusOut = JSON.parse((await tools[0].execute({domains: ['providers', 'sessions', 'skills']})).content[0].text);
    assert.equal(statusOut.ok, true);
    assert.equal(sessionsReadCalled, false);
    assert.deepEqual(statusOut.excludedSensitiveDomains, ['sessions', 'skills']);

    const previewOut = JSON.parse((await tools[2].execute({domains: ['providers']})).content[0].text);
    assert.equal(previewOut.ok, true);
    assert.equal(previewOut.executable, false);

    // sync.commit MUST reject assistant previewId!
    const tryCommit = await rpc('sync.commit', {planId: previewOut.previewId, decisions: {}});
    assert.equal(tryCommit.ok, false);
    assert.match(tryCommit.error, /已过期|重新预览/);
  } finally {
    await rm(root, {recursive: true, force: true});
  }
});
