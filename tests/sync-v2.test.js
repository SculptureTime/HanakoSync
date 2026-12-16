import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {collect,openSnapshot,seal,summary} from '../lib/core.js';
import {
  TX_STATES,
  applySnapshotToHost,
  createEncryptedBackupStore,
  createSyncJournal,
} from '../lib/host-store.js';
import {createSyncStateStore,mergeSnapshots} from '../lib/merge.js';
import {apply} from '../index.js';

const PW = 'test-only-password-123456';
const CONN = {repo: 'owner/sync-repo', token: 'fake-token-123456789', password: PW};

async function setupFakeHost(prefix, {hostVersion = '1.6.60-beta'} = {}) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const hostHome = join(root, 'hanako-home');
  const dataDir = join(hostHome, 'app-data', 'hanako-sync');
  await mkdir(join(hostHome, 'agents', 'hana'), {recursive: true});
  await mkdir(join(hostHome, 'roles'), {recursive: true});
  await mkdir(join(hostHome, 'skills', 'code-review'), {recursive: true});
  await mkdir(join(hostHome, 'plugins', 'demo-ext'), {recursive: true});
  await mkdir(join(hostHome, 'plugin-data', 'demo-ext'), {recursive: true});
  await mkdir(join(hostHome, 'sessions', 'sess-1'), {recursive: true});
  await mkdir(dataDir, {recursive: true});

  await writeFile(join(hostHome, 'version.json'), JSON.stringify({version: hostVersion}));
  await writeFile(join(hostHome, 'models.json'), JSON.stringify({
    providers: {
      openai: {
        baseUrl: 'https://api.openai.example/v1',
        api: 'openai-completions',
        apiKey: 'sk-test-openai-key',
        models: [{id: 'gpt-5', name: 'GPT-5', contextWindow: 128000, maxTokens: 16384, reasoning: true, secretLeak: 'drop-me'}],
      },
    },
  }, null, 2));
  await writeFile(join(hostHome, 'config.json'), JSON.stringify({theme: 'dark', language: 'zh-CN', accessToken: 'must-strip-oauth', cookie: 'strip-cookie'}, null, 2));
  await writeFile(join(hostHome, 'agents', 'hana', 'AGENTS.md'), '# Hana Agent\nFriendly assistant.');
  await writeFile(join(hostHome, 'agents', 'hana', 'config.yaml'), 'model: openai/gpt-5\n');
  await writeFile(join(hostHome, 'roles', 'reviewer.json'), JSON.stringify({id: 'reviewer', prompt: 'Review code carefully'}));
  await writeFile(join(hostHome, 'skills', 'code-review', 'SKILL.md'), '---\nname: code-review\n---\nCheck diffs.');
  await writeFile(join(hostHome, 'plugins', 'demo-ext', 'manifest.json'), JSON.stringify({id: 'demo-ext', name: 'Demo', version: '1.0.0'}));
  await writeFile(join(hostHome, 'plugin-data', 'demo-ext', 'config.json'), JSON.stringify({enabled: true, refreshToken: 'strip-me'}));
  await writeFile(join(hostHome, 'sessions', 'sess-1', 'session.json'), JSON.stringify({
    id: 'sess-1',
    messages: [{id: 'm1', role: 'user', content: 'hello', createdAt: '2026-12-12T01:00:00Z'}],
  }));

  return {root, hostHome, dataDir};
}

function createMockGithub() {
  const state = {sha: null, content: '', puts: 0, failNextPutWithCommit: false};
  const fetch = async (url, opt) => {
    if (!url.includes('/contents/')) {
      return Response.json({private: true, default_branch: 'main'});
    }
    if (opt.method === 'PUT') {
      state.puts++;
      const body = JSON.parse(opt.body);
      if ((body.sha ?? null) !== state.sha) {
        return new Response(null, {status: 409});
      }
      state.sha = 'sha-' + state.puts;
      state.content = body.content;
      if (state.failNextPutWithCommit) {
        state.failNextPutWithCommit = false;
        throw new Error('network timeout after commit');
      }
      return Response.json({content: {sha: state.sha}});
    }
    return state.sha
      ? Response.json({sha: state.sha, type: 'file', encoding: 'base64', content: state.content, size: state.content.length})
      : new Response(null, {status: 404});
  };
  return {state, fetch};
}

async function mountApp(dev, {githubFetch, modelsList, busRequest} = {}) {
  const routes = {};
  await apply({
    dataDir: dev.dataDir,
    network: githubFetch ? {fetch: githubFetch} : undefined,
    models: {
      list: modelsList || (async () => ({models: [{provider: 'openai', id: 'gpt-5', contextWindow: 128000, maxTokens: 16384, reasoning: true}]})),
    },
    bus: {request: busRequest || (async () => ({capabilities: []}))},
    routes: {register: async (fn) => fn({get: (p, h) => { routes[p] = h; }, post: (p, h) => { routes[p] = h; }})},
  });
  return async (method, params = {}) => routes['/rpc']({req: {json: async () => ({method, params})}, json: (x) => x});
}

test('1 & 2. domain isolation: syncing only providers preserves remote other domains; empty domains rejected', async () => {
  const devA = await setupFakeHost('hanako-iso-a-');
  const devB = await setupFakeHost('hanako-iso-b-');
  const gh = createMockGithub();
  try {
    const rpcA = await mountApp(devA, {githubFetch: gh.fetch});
    const rpcB = await mountApp(devB, {githubFetch: gh.fetch});

    // Empty domains must be rejected
    const bad = await rpcA('sync.preview', {...CONN, domains: [], hostHome: devA.hostHome});
    assert.equal(bad.ok, false);

    // Device A uploads full snapshot (with agents, skills, settings)
    const r1 = await rpcA('sync', {...CONN, includeKeys: ['openai'], hostHome: devA.hostHome});
    assert.equal(r1.ok, true);

    // Device B has no skills/agents, syncs ONLY providers
    await rm(join(devB.hostHome, 'skills'), {recursive: true, force: true});
    await rm(join(devB.hostHome, 'agents'), {recursive: true, force: true});
    const r2 = await rpcB('sync', {...CONN, domains: ['providers'], includeKeys: ['openai'], hostHome: devB.hostHome});
    assert.equal(r2.ok, true);

    // Remote snapshot must STILL have Device A's skills & agents intact!
    const remoteSnap = await openSnapshot(Buffer.from(gh.state.content, 'base64').toString('utf8'), PW);
    assert.equal(remoteSnap.skills.length, 1);
    assert.equal(remoteSnap.agents.length, 1);
  } finally {
    await rm(devA.root, {recursive: true, force: true});
    await rm(devB.root, {recursive: true, force: true});
  }
});

test('3 & 4 & 12. SDK permission denial blocks protected read; corrupted config marks partial/failed without deletion; OAuth stripped', async () => {
  const dev = await setupFakeHost('hanako-sec-');
  try {
    // 3. SDK permission denied must NOT read protected provider files or keys
    const deniedCtx = {
      dataDir: dev.dataDir,
      models: {list: async () => { throw Object.assign(new Error('permission denied'), {code: 'APP_CAPABILITY_DENIED', kind: 'permission'}); }},
      bus: {request: async () => ({})},
    };
    const deniedSnap = await collect(deniedCtx, [], {allowEmpty: true, full: true, domains: ['providers', 'settings'], hostHome: dev.hostHome});
    assert.equal(deniedSnap.domainStatus.providers, 'denied');
    assert.equal(deniedSnap.providers.length, 0);

    // 4. Corrupted config.json -> never sync raw content, marks settings failed, and merge never deletes remote settings
    await writeFile(join(dev.hostHome, 'config.json'), '{broken json!!!');
    const okCtx = {
      dataDir: dev.dataDir,
      models: {list: async () => ({models: [{provider: 'openai', id: 'gpt-5', contextWindow: 128000}]})},
      bus: {request: async () => ({})},
    };
    await writeFile(join(dev.hostHome, 'agents', 'hana', 'config.yaml'), 'model: openai/gpt-5\nrefreshToken: strip-me\n');
    const partialSnap = await collect(okCtx, ['openai'], {full: true, hostHome: dev.hostHome});
    assert.equal(partialSnap.domainStatus.settings, 'failed');
    assert.equal(partialSnap.settings['config.json'], undefined);

    // 12. OAuth / cookie / non-whitelist fields stripped
    assert.equal(partialSnap.providers[0].modelSpecs['gpt-5'].secretLeak, undefined);
    assert.equal(partialSnap.agents[0].files['config.yaml'], undefined);
    assert.equal(partialSnap.domainStatus.agents, 'partial');
    assert(!JSON.stringify(partialSnap.agents).includes('strip-me'));
    assert(!JSON.stringify(partialSnap.extensions).includes('strip-me'));

    const remoteWithSettings = {
      ...structuredClone(partialSnap),
      domainStatus: {...partialSnap.domainStatus, settings: 'complete'},
      settings: {'config.json': {format: 'json', data: {theme: 'light'}}},
    };
    const merged = mergeSnapshots(remoteWithSettings, partialSnap, remoteWithSettings, {strategy: 'local'});
    assert(merged.blockedDomains.some((b) => b.domain === 'settings'));
    assert.equal(merged.merged.settings['config.json'].data.theme, 'light');
  } finally {
    await rm(dev.root, {recursive: true, force: true});
  }
});

test('5 & 6 & 7 & 14. new device sync, conflict detection, explicit deletion, and idempotent second sync', async () => {
  const devA = await setupFakeHost('hanako-devA-');
  const devB = await mkdtemp(join(tmpdir(), 'hanako-devB-'));
  const devBHome = join(devB, 'hanako-home');
  const devBData = join(devBHome, 'app-data', 'hanako-sync');
  await mkdir(devBData, {recursive: true});
  await writeFile(join(devBHome, 'version.json'), JSON.stringify({version: '1.6.60-beta'}));
  const gh = createMockGithub();

  try {
    const rpcA = await mountApp(devA, {githubFetch: gh.fetch});
    const rpcB = await mountApp({hostHome: devBHome, dataDir: devBData}, {githubFetch: gh.fetch, modelsList: async () => ({models: []})});

    // Device A initial push via sync
    const a1 = await rpcA('sync', {...CONN, includeKeys: ['openai'], hostHome: devA.hostHome});
    assert.equal(a1.ok, true);

    // 14. Second consecutive sync on A does nothing (no redundant writes/uploads)
    const putsBefore = gh.state.puts;
    const a2 = await rpcA('sync', {...CONN, includeKeys: ['openai'], hostHome: devA.hostHome});
    assert.equal(a2.ok, true);
    assert.equal(a2.merge.localWriteNeeded, false);
    assert.equal(a2.merge.remoteWriteNeeded, false);
    assert.equal(gh.state.puts, putsBefore);

    // 5. New device B first sync restores remote config automatically
    const b1 = await rpcB('sync', {...CONN, hostHome: devBHome});
    assert.equal(b1.ok, true);
    assert.equal(b1.merge.localWriteNeeded, true);
    assert.equal(JSON.parse(await readFile(join(devBHome, 'models.json'), 'utf8')).providers.openai.apiKey, 'sk-test-openai-key');

    // 6. Both A and B edit theme concurrently -> conflict detected in sync.preview, resolved by user decision in sync.commit
    await writeFile(join(devA.hostHome, 'config.json'), JSON.stringify({theme: 'solarized', language: 'zh-CN'}));
    await rpcA('sync', {...CONN, includeKeys: ['openai'], hostHome: devA.hostHome});

    await writeFile(join(devBHome, 'config.json'), JSON.stringify({theme: 'nord', language: 'zh-CN'}));
    const previewB = await rpcB('sync.preview', {...CONN, strategy: 'manual', hostHome: devBHome});
    assert.equal(previewB.ok, true);
    assert(previewB.counts.conflicts >= 1);
    const themeConflict = previewB.conflicts.find((c) => c.id === 'settings.config.json.data.theme');
    assert(themeConflict);

    // User picks 'remote' ('solarized') in confirmation modal
    const commitB = await rpcB('sync.commit', {planId: previewB.planId, decisions: {'settings.config.json.data.theme': 'remote'}});
    assert.equal(commitB.ok, true);
    assert.equal(JSON.parse(await readFile(join(devBHome, 'config.json'), 'utf8')).theme, 'solarized');

    // 7. Local deletes a model after base sync -> propagated cleanly
    const modelsJson = JSON.parse(await readFile(join(devA.hostHome, 'models.json'), 'utf8'));
    modelsJson.providers.openai.models.push({id: 'gpt-4o', maxTokens: 4096});
    await writeFile(join(devA.hostHome, 'models.json'), JSON.stringify(modelsJson, null, 2));
    await rpcA('sync', {...CONN, includeKeys: ['openai'], hostHome: devA.hostHome});

    modelsJson.providers.openai.models = modelsJson.providers.openai.models.filter((m) => m.id !== 'gpt-4o');
    await writeFile(join(devA.hostHome, 'models.json'), JSON.stringify(modelsJson, null, 2));
    const delRes = await rpcA('sync', {...CONN, includeKeys: ['openai'], hostHome: devA.hostHome});
    assert.equal(delRes.ok, true);
    assert(!delRes.snapshot.providers[0].models.includes('gpt-4o'));
  } finally {
    await rm(devA.root, {recursive: true, force: true});
    await rm(devB, {recursive: true, force: true});
  }
});

test('8 & 9 & 15. transactional rollback on mid-restore failure, crash recovery journal, encrypted backups, and incompatible host block', async () => {
  const dev = await setupFakeHost('hanako-tx-');
  try {
    const origModels = await readFile(join(dev.hostHome, 'models.json'), 'utf8');
    const origConfig = await readFile(join(dev.hostHome, 'config.json'), 'utf8');
    const cloudSnap = {
      version: 2,
      createdAt: '2026-12-14T00:00:00Z',
      scope: ['providers', 'settings'],
      domainStatus: {providers: 'complete', settings: 'complete', agents: 'excluded', roles: 'excluded', skills: 'excluded', extensions: 'excluded', sessions: 'excluded'},
      providers: [{id: 'anthropic', models: ['claude'], modelSpecs: {claude: {id: 'claude', maxTokens: 8192}}, baseUrl: 'https://api.anthropic.example', api: 'anthropic', apiKey: 'sk-cloud'}],
      settings: {'config.json': {format: 'json', data: {theme: 'light'}}},
    };

    // 8. Simulate failure on 2nd file write -> 1st file (models.json) must automatically roll back!
    let step = 0;
    await assert.rejects(
      applySnapshotToHost({dataDir: dev.dataDir}, cloudSnap, {
        hostHome: dev.hostHome,
        dataDir: dev.dataDir,
        domains: ['providers', 'settings'],
        replace: true,
        writeHook: async () => {
          step++;
          if (step === 2) {
            throw new Error('simulated disk full');
          }
        },
      }),
      /自动回滚/,
    );
    assert.equal(await readFile(join(dev.hostHome, 'models.json'), 'utf8'), origModels);
    assert.equal(await readFile(join(dev.hostHome, 'config.json'), 'utf8'), origConfig);

    // Encrypted backup must exist and not contain plaintext API key
    const backupStore = createEncryptedBackupStore(dev.dataDir);
    const backups = await backupStore.list();
    assert.equal(backups.length, 1);
    const rawEnc = await readFile(join(dev.dataDir, 'restore-backups', backups[0].id + '.enc.json'), 'utf8');
    assert(!rawEnc.includes('sk-test-openai-key'));

    // 9. Simulate process crash leaving PREPARED journal -> next startup detects RECOVERY_REQUIRED
    const journal = createSyncJournal(dev.dataDir);
    await journal.write({txId: 'crashed-tx', type: 'restore', state: TX_STATES.PREPARED, startedAt: new Date().toISOString(), backupId: backups[0].id, hostHome: dev.hostHome});
    const rpc = await mountApp(dev);
    const status = await rpc('journal.status');
    assert.equal(status.ok, true);
    assert.equal(status.needsRecovery, true);
    assert.equal(status.journal.state, TX_STATES.RECOVERY_REQUIRED);

    // 15. Incompatible host version blocks automatic restore (after resolving crashed journal)
    await rpc('journal.resolve', {action: 'dismiss'});
    await writeFile(join(dev.hostHome, 'version.json'), JSON.stringify({version: '2.5.0'}));
    const env = await seal(cloudSnap, PW);
    const blocked = await rpc('restore', {envelope: env, password: PW, mode: 'remote', confirm: true, hostHome: dev.hostHome});
    assert.equal(blocked.ok, false);
    assert.match(blocked.error, /尚未通过兼容验证|不兼容/);
  } finally {
    await rm(dev.root, {recursive: true, force: true});
  }
});

test('10 & 11 & 13 & 16. GitHub upload timeout verification, stale SHA rejection, v1 snapshot restore, and restart persistence', async () => {
  const dev = await setupFakeHost('hanako-net-');
  const gh = createMockGithub();
  try {
    const rpc = await mountApp(dev, {githubFetch: gh.fetch});

    // 10. Simulate GitHub timeout AFTER remote actually committed -> secondary read verifies commit & updates base
    gh.state.failNextPutWithCommit = true;
    const syncRes = await rpc('sync', {...CONN, includeKeys: ['openai'], hostHome: dev.hostHome});
    assert.equal(syncRes.ok, true);
    assert.equal(syncRes.sha, 'sha-1');

    // 11. Remote SHA changes between sync.preview and sync.commit -> old plan rejected!
    const preview = await rpc('sync.preview', {...CONN, includeKeys: ['openai'], hostHome: dev.hostHome});
    assert.equal(preview.ok, true);
    gh.state.sha = 'sha-external-change';
    const staleCommit = await rpc('sync.commit', {planId: preview.planId, decisions: {}});
    assert.equal(staleCommit.ok, false);
    assert.match(staleCommit.error, /SHA 已发生变化/);

    // 13. Legacy v1 snapshot opens and restores cleanly
    const v1Snap = {
      version: 1,
      createdAt: '2026-12-01T00:00:00Z',
      providers: [{id: 'deepseek', models: ['deepseek-r1'], baseUrl: 'https://api.deepseek.example', api: 'openai', apiKey: 'sk-v1-key'}],
    };
    const v1Env = await seal(v1Snap, PW);
    const v1Restore = await rpc('restore', {envelope: v1Env, password: PW, mode: 'merge', mergePriority: 'remote', confirm: true, hostHome: dev.hostHome});
    assert.equal(v1Restore.ok, true);
    const modelsAfterV1 = JSON.parse(await readFile(join(dev.hostHome, 'models.json'), 'utf8'));
    assert.equal(modelsAfterV1.providers.deepseek.apiKey, 'sk-v1-key');
    assert(modelsAfterV1.providers.openai);

    // 16. Extension restart preserves encrypted connection & sync base state
    await rpc('connection.save', CONN);
    const rpcRestarted = await mountApp(dev, {githubFetch: gh.fetch});
    const loadedConn = await rpcRestarted('connection.load');
    assert.equal(loadedConn.ok, true);
    assert.equal(loadedConn.connection.repo, CONN.repo);
    const baseStore = createSyncStateStore(dev.dataDir);
    const loadedBase = await baseStore.load(CONN.repo);
    assert.equal(loadedBase.sha, 'sha-1');
  } finally {
    await rm(dev.root, {recursive: true, force: true});
  }
});

test('regressions 01-09: overwrite preview parity, partial truncation, absentPaths rollback, rollback failure, unknown version, skip semantics, strict push, recovery block, and credential auth', async () => {
  const dev = await setupFakeHost('hanako-reg-');
  const gh = createMockGithub();
  try {
    const rpc = await mountApp(dev, {githubFetch: gh.fetch});

    // Reg 01: restore.preview for mode='remote' sets readOnlyChoices=true and restore.commit rejects stale local fingerprint
    const cloudSnap = {
      version: 2,
      createdAt: '2026-12-14T00:00:00Z',
      scope: ['providers', 'settings'],
      domainStatus: {providers: 'complete', settings: 'complete', agents: 'excluded', roles: 'excluded', skills: 'excluded', extensions: 'excluded', sessions: 'excluded'},
      providers: [{id: 'anthropic', models: ['claude'], modelSpecs: {claude: {id: 'claude', maxTokens: 8192}}, baseUrl: 'https://api.anthropic.example', api: 'anthropic', apiKey: 'sk-cloud'}],
      settings: {'config.json': {format: 'json', data: {theme: 'light'}}},
    };
    const env = await seal(cloudSnap, PW);
    const rp = await rpc('restore.preview', {envelope: env, password: PW, mode: 'remote', domains: ['providers', 'settings'], hostHome: dev.hostHome});
    assert.equal(rp.ok, true);
    assert.equal(rp.readOnlyChoices, true);
    await writeFile(join(dev.hostHome, 'config.json'), JSON.stringify({theme: 'changed-during-confirm'}));
    const rc = await rpc('restore.commit', {planId: rp.planId, decisions: {}});
    assert.equal(rc.ok, false);
    assert.match(rc.error, /已发生变化/);

    // Reg 02: >512KB file marks domain partial; binary/unsupported file is never deleted during replace
    await writeFile(join(dev.hostHome, 'skills', 'code-review', 'huge.txt'), 'x'.repeat(600 * 1024));
    await writeFile(join(dev.hostHome, 'skills', 'code-review', 'keep.bin'), Buffer.from([0, 1, 2, 3]));
    const partialCol = await collect({dataDir: dev.dataDir, models: {list: async () => ({models: []})}, bus: {request: async () => ({})}}, [], {allowEmpty: true, full: true, domains: ['skills'], hostHome: dev.hostHome});
    assert.equal(partialCol.domainStatus.skills, 'partial');
    const skillOnlySnap = {
      version: 2,
      createdAt: '2026-12-14T00:00:00Z',
      scope: ['skills'],
      domainStatus: {skills: 'complete', providers: 'excluded', agents: 'excluded', roles: 'excluded', settings: 'excluded', extensions: 'excluded', sessions: 'excluded'},
      providers: [],
      skills: [],
    };
    await applySnapshotToHost({dataDir: dev.dataDir}, skillOnlySnap, {hostHome: dev.hostHome, dataDir: dev.dataDir, domains: ['skills'], replace: true});
    // Binary file keep.bin must NOT be deleted because it is outside managed file rules
    assert.equal((await readFile(join(dev.hostHome, 'skills', 'code-review', 'keep.bin'))).length, 4);
    await rm(join(dev.hostHome, 'skills', 'code-review', 'huge.txt'), {force: true});

    // Reg 03: historical encrypted backup records absentPaths and deletes newly created B.json on rollback; rollback error marks RECOVERY_REQUIRED
    const newRoleSnap = {
      version: 2,
      createdAt: '2026-12-14T00:00:00Z',
      scope: ['roles'],
      domainStatus: {roles: 'complete', providers: 'excluded', agents: 'excluded', settings: 'excluded', skills: 'excluded', extensions: 'excluded', sessions: 'excluded'},
      providers: [],
      roles: [{id: 'new-role', definition: null, files: {'new-role.json': '{"id":"new-role"}'}}],
    };
    const appliedRole = await applySnapshotToHost({dataDir: dev.dataDir}, newRoleSnap, {hostHome: dev.hostHome, dataDir: dev.dataDir, domains: ['roles'], replace: false});
    assert.equal(JSON.parse(await readFile(join(dev.hostHome, 'roles', 'new-role.json'), 'utf8')).id, 'new-role');
    const rbRes = await rpc('backups.restore', {backupId: appliedRole.backupId, confirm: true, hostHome: dev.hostHome});
    assert.equal(rbRes.ok, true);
    assert(rbRes.result.filesRemoved.includes('roles/new-role.json'));

    let writeStep = 0;
    await assert.rejects(
      applySnapshotToHost({dataDir: dev.dataDir}, cloudSnap, {
        hostHome: dev.hostHome,
        dataDir: dev.dataDir,
        domains: ['providers', 'settings'],
        replace: true,
        writeHook: async () => {
          writeStep++;
          if (writeStep === 2) {
            throw new Error('disk write failed');
          }
        },
        rollbackHook: async () => {
          throw new Error('rollback io failed');
        },
      }),
      /需人工恢复/,
    );
    const jStatus = await rpc('journal.status');
    assert.equal(jStatus.needsRecovery, true);
    assert.equal(jStatus.journal.state, TX_STATES.RECOVERY_REQUIRED);

    // Reg 07: RECOVERY_REQUIRED blocks subsequent sync / push / restore until resolved (rollback restores original models.json)
    const blockedSync = await rpc('sync', {...CONN, hostHome: dev.hostHome});
    assert.equal(blockedSync.ok, false);
    assert.match(blockedSync.error, /RECOVERY_REQUIRED/);
    await rpc('journal.resolve', {action: 'rollback', hostHome: dev.hostHome});

    // Reg 04: unknown version and unverified 1.6.99-beta are both rejected for auto write-back
    await rm(join(dev.hostHome, 'version.json'), {force: true});
    const unk = await rpc('restore', {envelope: env, password: PW, mode: 'remote', confirm: true, hostHome: dev.hostHome});
    assert.equal(unk.ok, false);
    assert.match(unk.error, /未检测到明确的宿主版本号/);
    await writeFile(join(dev.hostHome, 'version.json'), JSON.stringify({version: '1.6.99-beta'}));
    const unv = await rpc('restore', {envelope: env, password: PW, mode: 'remote', confirm: true, hostHome: dev.hostHome});
    assert.equal(unv.ok, false);
    assert.match(unv.error, /尚未通过兼容验证/);
    await writeFile(join(dev.hostHome, 'version.json'), JSON.stringify({version: '1.6.60-beta'}));

    // Reg 05 & 09: 'skip' leaves both local and remote unchanged and does NOT advance base; excluded domains keep original base
    const baseS = {
      version: 2,
      createdAt: '2026-12-14T00:00:00Z',
      scope: ['settings', 'skills'],
      domainStatus: {settings: 'complete', skills: 'complete', providers: 'excluded', agents: 'excluded', roles: 'excluded', extensions: 'excluded', sessions: 'excluded'},
      providers: [],
      settings: {'config.json': {format: 'json', data: {theme: 'base-theme'}}},
      skills: [{id: 'base-skill', files: {'SKILL.md': 'base'}}],
    };
    const localS = {
      ...structuredClone(baseS),
      scope: ['settings'],
      domainStatus: {...baseS.domainStatus, skills: 'excluded'},
      settings: {'config.json': {format: 'json', data: {theme: 'local-theme'}}},
      skills: [],
    };
    const remoteS = {
      ...structuredClone(baseS),
      settings: {'config.json': {format: 'json', data: {theme: 'remote-theme'}}},
      skills: [{id: 'remote-skill', files: {'SKILL.md': 'remote'}}],
    };
    const skipMerge = mergeSnapshots(baseS, localS, remoteS, {strategy: 'manual', decisions: {'settings.config.json.data.theme': 'skip'}});
    assert.equal(skipMerge.localTarget.settings['config.json'].data.theme, 'local-theme');
    assert.equal(skipMerge.remoteTarget.settings['config.json'].data.theme, 'remote-theme');
    assert.equal(skipMerge.baseTarget.settings['config.json'].data.theme, 'base-theme');
    assert.deepEqual(skipMerge.baseTarget.skills, baseS.skills);
    assert(skipMerge.skippedIds.includes('settings.config.json.data.theme'));

    // Reg 06: push strictly overwrites selected domain (removes remote-only provider) while preserving unselected remote domains
    const fullRemote = {
      version: 2,
      createdAt: '2026-12-14T00:00:00Z',
      scope: ['providers', 'skills'],
      domainStatus: {providers: 'complete', skills: 'complete', agents: 'excluded', roles: 'excluded', settings: 'excluded', extensions: 'excluded', sessions: 'excluded'},
      providers: [
        {id: 'openai', models: ['gpt-5'], baseUrl: 'https://api.openai.example/v1', api: 'openai-completions'},
        {id: 'remote-only-prov', models: ['m-old'], baseUrl: 'https://old.example', api: 'openai'},
      ],
      skills: [{id: 'keep-remote-skill', files: {'SKILL.md': 'must keep'}}],
    };
    gh.state.sha = 'sha-initial';
    gh.state.content = Buffer.from(await seal(fullRemote, PW)).toString('base64');
    const pushRes = await rpc('push', {...CONN, expectedSha: 'sha-initial', domains: ['providers'], hostHome: dev.hostHome});
    assert.equal(pushRes.ok, true);
    const pushedSnap = await openSnapshot(Buffer.from(gh.state.content, 'base64').toString('utf8'), PW);
    assert.deepEqual(pushedSnap.providers.map((p) => p.id), ['openai']);
    assert.equal(pushedSnap.skills[0].id, 'keep-remote-skill');

    // Reg 08: standalone token key & embedded ghp_ token stripped; provider:credentials denial does NOT fall back to models.json apiKey
    await writeFile(join(dev.hostHome, 'config.json'), JSON.stringify({theme: 'dark', token: 'drop-token', note: 'ghp_1234567890abcdefghij1234567890'}));
    const filtered = await collect({dataDir: dev.dataDir, models: {list: async () => ({models: []})}, bus: {request: async () => ({})}}, [], {allowEmpty: true, full: true, domains: ['settings'], hostHome: dev.hostHome});
    assert.equal(filtered.settings['config.json'].data.token, undefined);
    assert.equal(filtered.settings['config.json'].data.note, undefined);

    const credDeniedCtx = {
      dataDir: dev.dataDir,
      models: {list: async () => ({models: [{provider: 'openai', id: 'gpt-5'}]})},
      bus: {request: async (verb) => {
        if (verb === 'provider:credentials') {
          throw Object.assign(new Error('permission denied'), {code: 'APP_CAPABILITY_DENIED', kind: 'permission'});
        }
        return {};
      }},
    };
    await assert.rejects(collect(credDeniedCtx, ['openai'], {full: true, domains: ['providers'], hostHome: dev.hostHome}), /宿主拒绝调用/);
  } finally {
    await rm(dev.root, {recursive: true, force: true});
  }
});

test('v0.1.10-1: push blocks partial/failed domain from overwriting remote while allowing complete domains', async () => {
  const dev = await setupFakeHost('hanako-v110-push-');
  const gh = createMockGithub();
  try {
    const rpc = await mountApp(dev, {githubFetch: gh.fetch});
    const remoteFull = {
      version: 2,
      createdAt: '2026-12-14T00:00:00Z',
      scope: ['providers', 'settings'],
      domainStatus: {providers: 'complete', settings: 'complete', agents: 'excluded', roles: 'excluded', skills: 'excluded', extensions: 'excluded', sessions: 'excluded'},
      providers: [{id: 'openai', models: ['gpt-4o'], baseUrl: 'https://api.openai.example/v1', api: 'openai-completions'}],
      settings: {'config.json': {format: 'json', data: {theme: 'remote-precious'}}},
    };
    gh.state.sha = 'sha-rem';
    gh.state.content = Buffer.from(await seal(remoteFull, PW)).toString('base64');

    // Corrupt local config.json so settings domain becomes 'failed', while providers is 'complete'
    await writeFile(join(dev.hostHome, 'config.json'), '{broken!');
    const res = await rpc('push', {...CONN, expectedSha: 'sha-rem', domains: ['providers', 'settings'], hostHome: dev.hostHome});
    assert.equal(res.ok, true);
    assert(res.blockedDomains.some((b) => b.domain === 'settings'));
    assert.deepEqual(res.appliedDomains, ['providers']);

    const after = await openSnapshot(Buffer.from(gh.state.content, 'base64').toString('utf8'), PW);
    assert.deepEqual(after.providers[0].models, ['gpt-5']);
    // Remote settings must remain untouched despite being selected!
    assert.equal(after.settings['config.json'].data.theme, 'remote-precious');
  } finally {
    await rm(dev.root, {recursive: true, force: true});
  }
});

test('v0.1.10-2: cloud restore preserves existing local API Key when remote provider has no backed-up key', async () => {
  const dev = await setupFakeHost('hanako-v110-key-');
  try {
    const rpc = await mountApp(dev);
    const cloudNoKey = {
      version: 2,
      createdAt: '2026-12-14T00:00:00Z',
      scope: ['providers'],
      domainStatus: {providers: 'complete', agents: 'excluded', roles: 'excluded', settings: 'excluded', skills: 'excluded', extensions: 'excluded', sessions: 'excluded'},
      providers: [{id: 'openai', models: ['gpt-5', 'o3'], baseUrl: 'https://api.openai.example/v1', api: 'openai-completions'}],
    };
    const env = await seal(cloudNoKey, PW);
    const res = await rpc('restore', {envelope: env, password: PW, mode: 'remote', domains: ['providers'], confirm: true, hostHome: dev.hostHome});
    assert.equal(res.ok, true);

    const written = JSON.parse(await readFile(join(dev.hostHome, 'models.json'), 'utf8'));
    assert.deepEqual(written.providers.openai.models.map((m) => m.id), ['gpt-5', 'o3']);
    // Local API Key MUST be preserved because cloud snapshot did not back up a key!
    assert.equal(written.providers.openai.apiKey, 'sk-test-openai-key');
  } finally {
    await rm(dev.root, {recursive: true, force: true});
  }
});

test('v0.1.10-3: merge restore with zero differences skips disk write and creates no redundant backup', async () => {
  const dev = await setupFakeHost('hanako-v110-noop-');
  try {
    const rpc = await mountApp(dev);
    const exported = await rpc('export', {password: PW, domains: ['settings'], hostHome: dev.hostHome});
    assert.equal(exported.ok, true);

    const backupStore = createEncryptedBackupStore(dev.dataDir);
    const beforeCount = (await backupStore.list()).length;
    const res = await rpc('restore', {envelope: exported.envelope, password: PW, mode: 'merge', mergePriority: 'local', domains: ['settings'], confirm: true, hostHome: dev.hostHome});
    assert.equal(res.ok, true);
    assert.equal(res.report.noChanges, true);
    assert.equal(res.report.filesWritten.length, 0);
    assert.equal(res.report.restartRecommended, false);
    assert.equal((await backupStore.list()).length, beforeCount);
  } finally {
    await rm(dev.root, {recursive: true, force: true});
  }
});

test('v0.1.10-4: sync.verifyRestart detects unloaded models and clears pendingRestartVerification once live host matches', async () => {
  const dev = await setupFakeHost('hanako-v110-verify-');
  try {
    const baseStore = createSyncStateStore(dev.dataDir);
    await baseStore.save(CONN.repo, 'sha-1', {
      version: 2,
      createdAt: '2026-12-14T00:00:00Z',
      providers: [{id: 'openai', models: ['gpt-5', 'o3'], baseUrl: 'https://api.openai.example/v1', api: 'openai'}],
    }, {pendingRestartVerification: true});

    let liveModels = [{provider: 'openai', id: 'gpt-5'}];
    const rpc = await mountApp(dev, {modelsList: async () => ({models: liveModels})});

    const v1 = await rpc('sync.verifyRestart', {repo: CONN.repo});
    assert.equal(v1.ok, true);
    assert.equal(v1.verified, false);
    assert.deepEqual(v1.missingModels, ['openai/o3']);

    // Simulate host restart loading the new model
    liveModels = [{provider: 'openai', id: 'gpt-5'}, {provider: 'openai', id: 'o3'}];
    const v2 = await rpc('sync.verifyRestart', {repo: CONN.repo});
    assert.equal(v2.ok, true);
    assert.equal(v2.verified, true);
    assert.equal((await baseStore.load(CONN.repo)).pendingRestartVerification, false);
  } finally {
    await rm(dev.root, {recursive: true, force: true});
  }
});

test('v0.1.10-5: push.preview and push.commit enforce two-phase confirmation and reject stale local fingerprint', async () => {
  const dev = await setupFakeHost('hanako-v110-pushpreview-');
  const gh = createMockGithub();
  try {
    const rpc = await mountApp(dev, {githubFetch: gh.fetch});
    const prev = await rpc('push.preview', {...CONN, expectedSha: null, domains: ['providers', 'settings'], hostHome: dev.hostHome});
    assert.equal(prev.ok, true);
    assert.equal(prev.readOnlyChoices, true);
    assert(prev.planId);

    // Mutate local config between preview and commit -> rejected
    await writeFile(join(dev.hostHome, 'config.json'), JSON.stringify({theme: 'mutated'}));
    const stale = await rpc('push.commit', {planId: prev.planId});
    assert.equal(stale.ok, false);
    assert.match(stale.error, /已发生变化/);

    // Fresh preview & commit succeeds
    const prev2 = await rpc('push.preview', {...CONN, expectedSha: null, domains: ['providers', 'settings'], hostHome: dev.hostHome});
    const committed = await rpc('push.commit', {planId: prev2.planId});
    assert.equal(committed.ok, true);
    assert.equal(committed.sha, 'sha-1');
  } finally {
    await rm(dev.root, {recursive: true, force: true});
  }
});


test('v0.2.10: one-way merge requires explicit strategy and missing fields follow priority', async () => {
  const dev=await setupFakeHost('hanako-restore-priority-');
  try{
    const rpc=await mountApp(dev);
    const local={version:2,createdAt:'2026-12-14T00:00:00Z',scope:['providers'],domainStatus:{providers:'complete'},
      providers:[{id:'p',baseUrl:'https://example.com/v1',api:'openai-completions',models:['m','local-only'],modelSpecs:{m:{context:32768,image:true,maxOutput:262144}}}]};
    const backup={...local,providers:[{id:'p',baseUrl:'https://example.org/v1',api:'openai-completions',models:['m','backup-only'],modelSpecs:{m:{context:1048576,image:false,reasoning:true}}}]};
    const env=await seal(backup,PW);
    const params={source:'offline',envelope:env,password:PW,mode:'merge',domains:['providers'],hostHome:dev.hostHome};
    const missing=await rpc('restore.preview',params);
    assert.equal(missing.ok,false);
    assert.match(missing.error,/明确选择/);
    const direct=await rpc('restore',{...params,confirm:true});
    assert.equal(direct.ok,false);
    assert.match(direct.error,/明确选择/);
    for(const [strategy,context,image,url] of [['local',32768,true,'https://example.com/v1'],['remote',1048576,false,'https://example.org/v1']]){
      const res=mergeSnapshots(null,local,backup,{strategy,restoreMerge:true});
      const p=res.localTarget.providers[0];
      assert.equal(p.baseUrl,url);
      assert.equal(p.modelSpecs.m.context,context);
      assert.equal(p.modelSpecs.m.image,image);
      assert.equal(p.modelSpecs.m.maxOutput,strategy==='local'?262144:undefined);
      assert.equal(p.modelSpecs.m.reasoning,strategy==='remote'?true:undefined);
      assert.deepEqual(p.models.sort(),['backup-only','local-only','m']);
      assert.equal(res.conflicts.filter(x=>x.title.includes('maxOutput')||x.title.includes('reasoning')).length,2);
    }
  }finally{await rm(dev.root,{recursive:true,force:true});}
});


test('compact pull returns all backed-up credential IDs, not the full envelope or filtered keys; reveal uses opaque snapshot reference',async()=>{
  const dev=await setupFakeHost('hana-compact-pull-'),gh=createMockGithub();
  try{
    const rpc=await mountApp(dev,{githubFetch:gh.fetch});
    const snapshot={version:2,createdAt:'2026-12-16T00:00:00Z',scope:['providers'],domainStatus:{providers:'complete'},providers:[
      {id:'one',models:['m'],baseUrl:'https://one.example',api:'openai',apiKey:'sk-test-one-123'},
      {id:'two',models:['m'],baseUrl:'https://two.example',api:'openai',apiKey:'sk-test-two-123'},
      {id:'no-key',models:['m'],baseUrl:'https://none.example',api:'openai'}
    ]};
    gh.state.sha='sha-compact';gh.state.content=Buffer.from(await seal(snapshot,PW)).toString('base64');
    const req={...CONN,hostHome:dev.hostHome,domains:['providers'],compact:true,selection:{items:{providers:['two']},keys:['one']}};
    const pulled=await rpc('pull',req);
    assert.equal(pulled.ok,true,pulled.error);assert.equal(pulled.envelope,undefined);assert.equal(typeof pulled.snapshotId,'string');
    assert.deepEqual(pulled.credentialProviders.map(x=>x.id),['one','two']);
    assert(!JSON.stringify(pulled).includes('sk-test-two-123'));
    const revealed=await rpc('reveal',{snapshotId:pulled.snapshotId,password:PW,id:'two',confirm:true});
    assert.equal(revealed.ok,true,revealed.error);assert.equal(revealed.credential.apiKey,'sk-test-two-123');
    const second=await rpc('pull',req);assert.equal(second.ok,true);
    const expired=await rpc('reveal',{snapshotId:pulled.snapshotId,password:PW,id:'two',confirm:true});assert.equal(expired.ok,false);
    const wrong=await rpc('pull',{...req,password:'incorrect-password-1234'});assert.equal(wrong.ok,false);assert.match(wrong.error,/解密快照/);
  }finally{await rm(dev.root,{recursive:true,force:true});}
});
