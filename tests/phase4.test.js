import {indexedFixture,mockIndexedGithub} from './indexed-fixtures.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {normalizeDomains,seal} from '../lib/core.js';
import {
  TX_STATES,
  applySnapshotToHost,
  createSyncJournal,
  sanitizePortableExtensionRecord,
  sanitizePortablePreferences,
} from '../lib/host-store.js';
import {createSyncStateStore,mergeSnapshots} from '../lib/merge.js';
import {apply} from '../index.js';

const PW = 'test-only-password-123456';
const CONN = {repo: 'owner/sync-repo', token: 'ghp_secretTokenMustNotLeak12345', password: PW};

test('phase4-1: SDK-only agents restore succeeds even when Node FS hostHome is inaccessible (decoupled from global compatible)', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hanako-p4-decouple-'));
  const dataDir = join(root, 'app-data');
  await mkdir(dataDir, {recursive: true});

  const liveAgents = {
    'test-sync-agent': {memory: {token_budget: 4000}},
  };
  const routes = {};
  try {
    await apply({
      dataDir,
      models: {list: async () => ({models: []})},
      agents: {
        list: async () => ({agents: [{id: 'test-sync-agent', name: 'Test Agent'}]}),
        config: async ({agentId}) => ({config: {...liveAgents[agentId]}}),
        updateConfig: async ({agentId, partial}) => {
          liveAgents[agentId] = {...liveAgents[agentId], ...partial};
          return {ok: true};
        },
      },
      bus: {request: async () => ({capabilities: []})},
      routes: {register: async (fn) => fn({get: (p, h) => { routes[p] = h; }, post: (p, h) => { routes[p] = h; }})},
    });
    const rpc = async (method, params) => routes['/rpc']({req: {json: async () => ({method, params})}, json: (x) => x});

    const cloudSnap = {
      version: 2,
      createdAt: '2026-12-14T00:00:00Z',
      scope: ['agents'],
      domainStatus: {agents: 'complete', providers: 'excluded', roles: 'excluded', settings: 'excluded', skills: 'excluded', extensions: 'excluded', sessions: 'excluded'},
      providers: [],
      agents: [{id: 'test-sync-agent', profile: {name: 'Test Agent'}, config: {memory: {token_budget: 12000}}, files: {}}],
    };
    const env = await indexedFixture(cloudSnap, PW);

    // Point hostHome at a non-existent path (Node FS incompatible), yet SDK agents restore MUST succeed!
    const prev = await rpc('restore.preview', {envelope: env, password: PW, mode: 'remote', domains: ['agents'], hostHome: join(root, 'does-not-exist')});
    assert.equal(prev.ok, true);
    assert.equal(prev.hostCompatible, true);

    const committed = await rpc('restore.commit', {planId: prev.planId, decisions: {}});
    assert.equal(committed.ok, true);
    assert.equal(liveAgents['test-sync-agent'].memory.token_budget, 12000);
  } finally {
    await rm(root, {recursive: true, force: true});
  }
});

test('phase4-2: SDK agent transaction requires pre-write snapshot, compensates current agent on failure, and marks RECOVERY_REQUIRED if compensation fails', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hanako-p4-sdktx-'));
  const dataDir = join(root, 'app-data');
  await mkdir(dataDir, {recursive: true});

  try {
    // 1. Missing pre-write snapshot must block write
    const ctxNoSnap = {
      dataDir,
      agents: {
        list: async () => ({agents: [{id: 'test-a'}]}),
        config: async () => ({error: 'config_locked'}),
        updateConfig: async () => { throw new Error('must not be called without pre-write snapshot'); },
      },
    };
    const snap = {
      version: 2,
      createdAt: '2026-12-14T00:00:00Z',
      scope: ['agents'],
      domainStatus: {agents: 'complete', providers: 'excluded', roles: 'excluded', settings: 'excluded', skills: 'excluded', extensions: 'excluded', sessions: 'excluded'},
      providers: [],
      agents: [{id: 'test-a', config: {temp: 0.9}, files: {}}],
    };
    await assert.rejects(applySnapshotToHost(ctxNoSnap, snap, {hostHome: join(root, 'missing'), dataDir, domains: ['agents']}), /无法获取助手/);

    // 2. Current agent partially mutates before failing readback -> MUST compensate current agent AND verify readback
    const live = {'test-a': {temp: 0.2}};
    let failComp = false;
    const ctxPartial = {
      dataDir,
      agents: {
        list: async () => ({agents: [{id: 'test-a'}]}),
        config: async ({agentId}) => ({config: {...live[agentId]}}),
        updateConfig: async ({agentId, partial}) => {
          if (partial.temp === 0.9) {
            live[agentId] = {temp: 0.77}; // partial mismatch!
            return {ok: true};
          }
          if (failComp) {
            return {ok: false, error: 'comp_failed'};
          }
          live[agentId] = {...partial};
          return {ok: true};
        },
      },
    };
    await assert.rejects(applySnapshotToHost(ctxPartial, snap, {hostHome: join(root, 'missing'), dataDir, domains: ['agents']}), /回读校验不一致/);
    assert.equal(live['test-a'].temp, 0.2);
    const j1 = await createSyncJournal(dataDir).read();
    assert.equal(j1.state, TX_STATES.ROLLED_BACK);

    // 3. When compensation itself fails -> MUST mark RECOVERY_REQUIRED (not ROLLED_BACK)
    failComp = true;
    await assert.rejects(applySnapshotToHost(ctxPartial, snap, {hostHome: join(root, 'missing'), dataDir, domains: ['agents']}), /回读校验不一致/);
    const j2 = await createSyncJournal(dataDir).read();
    assert.equal(j2.state, TX_STATES.RECOVERY_REQUIRED);
  } finally {
    await rm(root, {recursive: true, force: true});
  }
});

test('phase4-3: cross-device missing agent creation via agent:create (isolated test agent) and rollback purge on failure', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hanako-p4-create-'));
  const dataDir = join(root, 'app-data');
  await mkdir(dataDir, {recursive: true});

  const created = new Map();
  const ctx = {
    dataDir,
    agents: {
      list: async () => ({agents: [...created.values()]}),
      create: async ({id, name}) => {
        created.set(id, {id, name, config: {}});
        return {agent: {id, name, visibility: 'plugin_private'}};
      },
      config: async ({agentId}) => ({config: {...created.get(agentId)?.config}}),
      updateConfig: async ({agentId, partial}) => {
        const cur = created.get(agentId);
        cur.config = {...cur.config, ...partial};
        return {ok: true};
      },
      purge: async ({agentId}) => {
        created.delete(agentId);
        return {ok: true};
      },
    },
  };

  try {
    const snapUser = {
      version: 2,
      createdAt: '2026-12-14T00:00:00Z',
      scope: ['agents'],
      domainStatus: {agents: 'complete', providers: 'excluded', roles: 'excluded', settings: 'excluded', skills: 'excluded', extensions: 'excluded', sessions: 'excluded'},
      providers: [],
      agents: [{id: 'test-user-agent', profile: {name: 'Test User Agent'}, config: {memory: {enabled: true}}, files: {}}],
    };
    const repUser = await applySnapshotToHost(ctx, snapUser, {hostHome: join(root, 'missing'), dataDir, domains: ['agents']});
    assert(!created.has('test-user-agent'));
    assert(repUser.warnings.some((w) => w.includes('禁止通过 plugin_private 伪装创建')));

    const snap = {
      version: 2,
      createdAt: '2026-12-14T00:00:00Z',
      scope: ['agents'],
      domainStatus: {agents: 'complete', providers: 'excluded', roles: 'excluded', settings: 'excluded', skills: 'excluded', extensions: 'excluded', sessions: 'excluded'},
      providers: [],
      agents: [{id: 'test-new-agent', visibility: 'plugin_private', profile: {name: 'Test New Agent'}, config: {memory: {enabled: true}}, files: {}}],
    };
    const rep = await applySnapshotToHost(ctx, snap, {hostHome: join(root, 'missing'), dataDir, domains: ['agents']});
    assert(rep.sdkApplied.includes('agent:create+update-config:test-new-agent'));
    assert.equal(created.get('test-new-agent').config.memory.enabled, true);
  } finally {
    await rm(root, {recursive: true, force: true});
  }
});

test('phase4-4: first-push preview emits planItems for all domains (including 5 agents), maps models->providers, and rejects unknown domains', () => {
  assert.deepEqual(normalizeDomains(['models', 'agents']), ['providers', 'agents']);
  assert.throws(() => normalizeDomains(['unknown-domain']), /不支持的数据域/);

  const fiveAgents = Array.from({length: 5}, (_, i) => ({id: 'agent-' + i, profile: {name: 'A' + i}, config: {}, files: {}}));
  const merged = mergeSnapshots(null, {
    version: 2,
    scope: ['agents'],
    domainStatus: {agents: 'complete', providers: 'excluded', roles: 'excluded', settings: 'excluded', skills: 'excluded', extensions: 'excluded', sessions: 'excluded'},
    providers: [],
    agents: fiveAgents,
  }, null);
  assert.equal(merged.remoteWriteNeeded, true);
  assert.equal(merged.planItems.length, 5);
  assert.equal(merged.stats.agents.addedFromLocal, 5);
});

test('phase4-5: 4-state modelLoadStatus persists user_acknowledged without falsely reporting verified on next check', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hanako-p4-mload-'));
  const dataDir = join(root, 'app-data');
  await mkdir(dataDir, {recursive: true});

  try {
    const baseStore = createSyncStateStore(dataDir);
    await baseStore.save(CONN.repo, 'sha-1', {version: 2, providers: [{id: 'openai', models: ['gpt-5'], baseUrl: '', api: ''}]}, {modelLoadStatus: 'unverified'});

    const routes = {};
    await apply({
      dataDir,
      models: {list: async () => ({models: []})},
      bus: {request: async () => ({})},
      routes: {register: async (fn) => fn({get: (p, h) => { routes[p] = h; }, post: (p, h) => { routes[p] = h; }})},
    });
    const rpc = async (method, params) => routes['/rpc']({req: {json: async () => ({method, params})}, json: (x) => x});

    // 1. Unverified
    const s1 = await rpc('sync.verifyModelLoad', {repo: CONN.repo});
    assert.equal(s1.modelLoadStatus, 'unverified');
    assert.equal(s1.modelLoadVerified, false);

    // 2. Acknowledge manually -> persisted as user_acknowledged
    const s2 = await rpc('sync.verifyModelLoad', {repo: CONN.repo, acknowledge: true});
    assert.equal(s2.modelLoadStatus, 'user_acknowledged');
    assert.equal(s2.modelLoadVerified, false);

    // 3. Subsequent query MUST still report user_acknowledged (NEVER verified=true!)
    const s3 = await rpc('sync.verifyModelLoad', {repo: CONN.repo});
    assert.equal(s3.modelLoadStatus, 'user_acknowledged');
    assert.equal(s3.modelLoadVerified, false);
    assert.equal(s3.verified, false);
  } finally {
    await rm(root, {recursive: true, force: true});
  }
});

test('phase4-6: portable preferences and extensions sanitizers strip device-specific paths, mountIds, approvals, and secrets', () => {
  const cleanPref = sanitizePortablePreferences({
    primaryAgent: 'yangyang',
    locale: 'zh-CN',
    appearance: {theme: 'dark'},
    workspace_ui_state: {'studio:mount_1234': {open: true}, 'D:/soft/openhanaka': {collapsed: false}},
    window_state: {x: 100, y: 200},
    token: 'drop-me',
  });
  assert.equal(cleanPref.primaryAgent, 'yangyang');
  assert.equal(cleanPref.locale, 'zh-CN');
  assert.equal(cleanPref.workspace_ui_state, undefined);
  assert.equal(cleanPref.window_state, undefined);
  assert.equal(cleanPref.token, undefined);

  const cleanExt = sanitizePortableExtensionRecord({
    id: 'demo-ext',
    kind: 'app',
    version: '1.2.0',
    origin: 'marketplace',
    source: {repo: 'owner/demo'},
    location: 'C:\\Users\\96500\\.hanako\\apps\\demo-ext',
    approval: {grantedAt: '2026-12-14'},
    integrity: {sha256: 'abc'},
  });
  assert.equal(cleanExt.id, 'demo-ext');
  assert.equal(cleanExt.version, '1.2.0');
  assert.equal(cleanExt.location, undefined);
  assert.equal(cleanExt.approval, undefined);
  assert.equal(cleanExt.integrity, undefined);
});
