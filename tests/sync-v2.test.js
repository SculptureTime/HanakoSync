import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,readdir,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {collect,openSnapshot,seal,summary} from '../lib/core.js';
import {applySnapshotToHost} from '../lib/host-store.js';
import {createSyncStateStore,mergeSnapshots} from '../lib/merge.js';
import {apply} from '../index.js';

const PW = 'test-only-password-123456';

async function setupFakeHost(prefix) {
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

  await writeFile(join(hostHome, 'models.json'), JSON.stringify({
    providers: {
      openai: {
        baseUrl: 'https://api.openai.example/v1',
        api: 'openai-completions',
        apiKey: 'sk-test-openai-key',
        models: [{id: 'gpt-5', name: 'GPT-5', contextWindow: 128000, maxTokens: 16384, reasoning: true}],
      },
    },
  }, null, 2));
  await writeFile(join(hostHome, 'config.json'), JSON.stringify({theme: 'dark', language: 'zh-CN', accessToken: 'must-strip-oauth'}, null, 2));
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

test('v2 full-domain collect, gzip seal/open roundtrip, and automatic host write-back with rollback backup', async () => {
  const src = await setupFakeHost('hanako-sync-src-');
  const dst = await mkdtemp(join(tmpdir(), 'hanako-sync-dst-'));
  const dstHome = join(dst, 'hanako-home');
  const dstData = join(dstHome, 'app-data', 'hanako-sync');
  await mkdir(dstData, {recursive: true});
  await writeFile(join(dstHome, 'models.json'), JSON.stringify({providers: {localOnly: {baseUrl: 'https://local.example', models: [{id: 'm-local'}]}}}));

  try {
    const ctx = {
      dataDir: src.dataDir,
      models: {
        list: async () => ({
          models: [{provider: 'openai', id: 'gpt-5', contextWindow: 128000, reasoning: true, maxTokens: 16384}],
        }),
      },
      bus: {request: async () => ({})},
    };
    const snap = await collect(ctx, ['openai'], {full: true, hostHome: src.hostHome});
    assert.equal(snap.version, 2);
    assert.equal(snap.providers[0].modelSpecs['gpt-5'].contextWindow, 128000);
    assert.equal(snap.providers[0].apiKey, 'sk-test-openai-key');
    assert.equal(snap.agents.length, 1);
    assert.equal(snap.roles.length, 1);
    assert.equal(snap.settings['config.json'].data.theme, 'dark');
    assert.equal(snap.settings['config.json'].data.accessToken, undefined);
    assert.equal(snap.skills.length, 1);
    assert.equal(snap.extensions.length, 1);
    assert(!snap.extensions[0].files['config.json'].includes('strip-me'));
    assert.equal(snap.sessions.length, 1);

    const envelope = await seal(snap, PW);
    assert(!envelope.includes('sk-test-openai-key'));
    const parsedEnv = JSON.parse(envelope);
    assert.equal(parsedEnv.version, 2);
    assert.equal(parsedEnv.encoding, 'gzip');
    const reopened = await openSnapshot(envelope, PW);
    assert.deepEqual(reopened, snap);
    assert(!JSON.stringify(summary(reopened)).includes('sk-test-openai-key'));

    const report = await applySnapshotToHost(ctx, reopened, {hostHome: dstHome, dataDir: dstData, includeKeys: true});
    assert.equal(report.applied.providers, 1);
    assert.equal(report.applied.agents, 1);
    assert.equal(report.applied.roles, 1);
    assert.equal(report.applied.settings, 1);
    assert.equal(report.applied.skills, 1);
    assert.equal(report.applied.extensions, 1);
    assert.equal(report.applied.sessions, 1);
    assert.equal(report.restartRecommended, true);

    const writtenModels = JSON.parse(await readFile(join(dstHome, 'models.json'), 'utf8'));
    assert.equal(writtenModels.providers.openai.apiKey, 'sk-test-openai-key');
    assert.equal(writtenModels.providers.openai.models[0].contextWindow, 128000);
    assert.equal(writtenModels.providers.localOnly.baseUrl, 'https://local.example');
    assert.equal(await readFile(join(dstHome, 'agents', 'hana', 'AGENTS.md'), 'utf8'), '# Hana Agent\nFriendly assistant.');
    assert.equal(await readFile(join(dstHome, 'skills', 'code-review', 'SKILL.md'), 'utf8'), '---\nname: code-review\n---\nCheck diffs.');

    const backupDirs = await readdir(join(dstData, 'restore-backups'));
    assert.equal(backupDirs.length, 1);
    const backedUpModels = JSON.parse(await readFile(join(dstData, 'restore-backups', backupDirs[0], 'models.json'), 'utf8'));
    assert.equal(backedUpModels.providers.localOnly.baseUrl, 'https://local.example');
  } finally {
    await rm(src.root, {recursive: true, force: true});
    await rm(dst, {recursive: true, force: true});
  }
});

test('3-way bidirectional merge combines non-conflicting changes, preserves remote key, merges chat messages, and tracks conflicts', () => {
  const base = {
    version: 2,
    createdAt: '2026-12-12T00:00:00Z',
    providers: [{id: 'openai', models: ['gpt-4o'], modelSpecs: {'gpt-4o': {id: 'gpt-4o', maxTokens: 4096}}, baseUrl: 'https://api.openai.example/v1', api: 'openai', apiKey: 'sk-old'}],
    providerFiles: {},
    agents: [{id: 'hana', profile: null, config: {temp: 0.7}, files: {'AGENTS.md': 'v1'}}],
    roles: [{id: 'r1', definition: null, files: {'r1.json': '{"a":1}'}}],
    settings: {'config.json': {format: 'json', data: {theme: 'light', lang: 'zh-CN'}}},
    skills: [{id: 's1', files: {'SKILL.md': 'base'}}],
    extensions: [],
    sessions: [{id: 'chat-1', meta: {title: 'Chat'}, messages: [{id: 'm1', role: 'user', content: 'hi', createdAt: '2026-12-12T00:01:00Z'}], files: {}}],
  };

  const local = {
    ...structuredClone(base),
    createdAt: '2026-12-12T02:00:00Z',
    providers: [{id: 'openai', models: ['gpt-4o', 'gpt-5'], modelSpecs: {'gpt-4o': {id: 'gpt-4o', maxTokens: 4096}, 'gpt-5': {id: 'gpt-5', maxTokens: 16384}}, baseUrl: 'https://api.openai.example/v1', api: 'openai'}],
    settings: {'config.json': {format: 'json', data: {theme: 'dark', lang: 'zh-CN'}}},
    skills: [{id: 's1', files: {'SKILL.md': 'base'}}, {id: 's-local', files: {'SKILL.md': 'local-skill'}}],
    sessions: [{
      id: 'chat-1',
      meta: {title: 'Chat'},
      messages: [
        {id: 'm1', role: 'user', content: 'hi', createdAt: '2026-12-12T00:01:00Z'},
        {id: 'm2', role: 'assistant', content: 'local reply', createdAt: '2026-12-12T00:02:00Z'},
      ],
      files: {},
    }],
  };

  const remote = {
    ...structuredClone(base),
    createdAt: '2026-12-12T01:00:00Z',
    providers: [{id: 'openai', models: ['gpt-4o', 'o3'], modelSpecs: {'gpt-4o': {id: 'gpt-4o', maxTokens: 8192}, o3: {id: 'o3', reasoning: true}}, baseUrl: 'https://api.openai.example/v1', api: 'openai', apiKey: 'sk-remote-key'}],
    settings: {'config.json': {format: 'json', data: {theme: 'sepia', lang: 'en-US'}}},
    skills: [{id: 's1', files: {'SKILL.md': 'base'}}, {id: 's-remote', files: {'SKILL.md': 'remote-skill'}}],
    sessions: [{
      id: 'chat-1',
      meta: {title: 'Chat'},
      messages: [
        {id: 'm1', role: 'user', content: 'hi', createdAt: '2026-12-12T00:01:00Z'},
        {id: 'm3', role: 'user', content: 'remote follow-up', createdAt: '2026-12-12T00:03:00Z'},
      ],
      files: {},
    }],
  };

  const res = mergeSnapshots(base, local, remote, {strategy: 'newest'});
  assert.equal(res.localWriteNeeded, true);
  assert.equal(res.remoteWriteNeeded, true);
  assert.deepEqual(res.merged.providers[0].models, ['gpt-4o', 'gpt-5', 'o3']);
  assert.equal(res.merged.providers[0].modelSpecs['gpt-4o'].maxTokens, 8192);
  assert.equal(res.merged.providers[0].apiKey, 'sk-remote-key');
  assert.equal(res.merged.settings['config.json'].data.theme, 'dark');
  assert.equal(res.merged.settings['config.json'].data.lang, 'en-US');
  assert.deepEqual(res.merged.skills.map((s) => s.id), ['s-local', 's-remote', 's1']);
  assert.deepEqual(res.merged.sessions[0].messages.map((m) => m.id), ['m1', 'm2', 'm3']);
  assert(res.conflicts.some((c) => c.path === 'settings.config.json.data.theme' && c.resolution === 'local'));
});

test('end-to-end sync RPC performs bidirectional merge across two devices and persists encrypted base state', async () => {
  const devA = await setupFakeHost('hanako-sync-devA-');
  const devB = await setupFakeHost('hanako-sync-devB-');
  await writeFile(join(devB.hostHome, 'skills', 'code-review', 'SKILL.md'), '---\nname: code-review\n---\nUpdated on B.');
  await mkdir(join(devB.hostHome, 'skills', 'only-on-b'), {recursive: true});
  await writeFile(join(devB.hostHome, 'skills', 'only-on-b', 'SKILL.md'), 'Skill B');

  let sha = null;
  let content = '';
  const mockGithub = async (url, opt) => {
    if (!url.includes('/contents/')) {
      return Response.json({private: true, default_branch: 'main'});
    }
    if (opt.method === 'PUT') {
      const body = JSON.parse(opt.body);
      assert.equal(body.sha ?? null, sha);
      sha = 'sha-' + (Date.now() + Math.random()).toString(36);
      content = body.content;
      return Response.json({content: {sha}});
    }
    return sha ? Response.json({sha, type: 'file', encoding: 'base64', content, size: content.length}) : new Response(null, {status: 404});
  };

  async function mountDevice(dev) {
    const routes = {};
    await apply({
      dataDir: dev.dataDir,
      network: {fetch: mockGithub},
      models: {list: async () => ({models: [{provider: 'openai', id: 'gpt-5', contextWindow: 128000}]})},
      bus: {request: async () => ({capabilities: []})},
      routes: {register: async (fn) => fn({get: (p, h) => { routes[p] = h; }, post: (p, h) => { routes[p] = h; }})},
    });
    return async (method, params) => routes['/rpc']({req: {json: async () => ({method, params})}, json: (x) => x});
  }

  try {
    const rpcA = await mountDevice(devA);
    const rpcB = await mountDevice(devB);
    const conn = {repo: 'owner/sync-repo', token: 'fake-token-123456789', password: PW};

    // Device A initial sync uploads to empty repo
    const resA1 = await rpcA('sync', {...conn, includeKeys: ['openai'], hostHome: devA.hostHome});
    assert.equal(resA1.ok, true);
    assert.equal(resA1.merge.remoteWriteNeeded, true);
    assert.equal(resA1.merge.localWriteNeeded, false);

    // Device B sync merges A + B and pushes merged snapshot
    const resB1 = await rpcB('sync', {...conn, includeKeys: ['openai'], hostHome: devB.hostHome});
    assert.equal(resB1.ok, true);
    assert.equal(resB1.merge.remoteWriteNeeded, true);

    // Device A sync pulls B's new skill and writes it back to A's hostHome automatically
    const resA2 = await rpcA('sync', {...conn, includeKeys: ['openai'], hostHome: devA.hostHome});
    assert.equal(resA2.ok, true);
    assert.equal(resA2.merge.localWriteNeeded, true);
    assert.equal(await readFile(join(devA.hostHome, 'skills', 'only-on-b', 'SKILL.md'), 'utf8'), 'Skill B');

    // Verify encrypted base state exists and does not store plaintext key
    const baseStore = createSyncStateStore(devA.dataDir);
    const loadedBase = await baseStore.load('owner/sync-repo');
    assert.equal(loadedBase.sha, resA2.sha);
    const rawVault = await readFile(join(devA.dataDir, 'sync-base.vault.json'), 'utf8');
    assert(!rawVault.includes('sk-test-openai-key'));
  } finally {
    await rm(devA.root, {recursive: true, force: true});
    await rm(devB.root, {recursive: true, force: true});
  }
});

test('restore RPC supports remote-only, local-only, and merge (local-first / remote-first) modes', async () => {
  const localDev = await setupFakeHost('hanako-restore-local-');
  const cloudSnap = {
    version: 2,
    createdAt: '2026-12-12T05:00:00Z',
    providers: [{
      id: 'anthropic',
      models: ['claude-sonnet'],
      modelSpecs: {'claude-sonnet': {id: 'claude-sonnet', maxTokens: 8192}},
      baseUrl: 'https://api.anthropic.example',
      api: 'anthropic',
      apiKey: 'sk-cloud-anthropic',
    }],
    providerFiles: {},
    agents: [],
    roles: [],
    settings: {'config.json': {format: 'json', data: {theme: 'light', cloudOnlyFlag: true}}},
    skills: [{id: 'cloud-skill', files: {'SKILL.md': 'from cloud'}}],
    extensions: [],
    sessions: [],
  };
  const envelope = await seal(cloudSnap, PW);

  const routes = {};
  await apply({
    dataDir: localDev.dataDir,
    models: {list: async () => ({models: [{provider: 'openai', id: 'gpt-5', contextWindow: 128000}]})},
    bus: {request: async () => ({capabilities: []})},
    routes: {register: async (fn) => fn({get: (p, h) => { routes[p] = h; }, post: (p, h) => { routes[p] = h; }})},
  });
  const rpc = async (method, params) => routes['/rpc']({req: {json: async () => ({method, params})}, json: (x) => x});

  try {
    // 1. 以本地为准：不修改宿主文件
    const resLocal = await rpc('restore', {envelope, password: PW, mode: 'local', confirm: true, hostHome: localDev.hostHome});
    assert.equal(resLocal.ok, true);
    assert.equal(resLocal.mode, 'local');
    assert.equal(resLocal.report.filesWritten.length, 0);
    assert.equal(resLocal.report.preservedLocal, true);
    assert.equal(JSON.parse(await readFile(join(localDev.hostHome, 'config.json'), 'utf8')).theme, 'dark');

    // 2. 合并云端与本地（以本地为主）：合并双方供应商和技能，冲突设置保留本地 dark
    const resMergeLocal = await rpc('restore', {envelope, password: PW, mode: 'merge', mergePriority: 'local', confirm: true, hostHome: localDev.hostHome});
    assert.equal(resMergeLocal.ok, true);
    assert.equal(resMergeLocal.mode, 'merge');
    assert.equal(resMergeLocal.mergePriority, 'local');
    const mergedCfg1 = JSON.parse(await readFile(join(localDev.hostHome, 'config.json'), 'utf8'));
    assert.equal(mergedCfg1.theme, 'dark');
    assert.equal(mergedCfg1.cloudOnlyFlag, true);
    const mergedModels1 = JSON.parse(await readFile(join(localDev.hostHome, 'models.json'), 'utf8'));
    assert(mergedModels1.providers.openai);
    assert.equal(mergedModels1.providers.anthropic.apiKey, 'sk-cloud-anthropic');
    assert.equal(await readFile(join(localDev.hostHome, 'skills', 'cloud-skill', 'SKILL.md'), 'utf8'), 'from cloud');

    // 3. 合并云端与本地（以云端为主）：保留本地 openai，冲突设置采用云端 light
    const resMergeRemote = await rpc('restore', {envelope, password: PW, mode: 'merge', mergePriority: 'remote', confirm: true, hostHome: localDev.hostHome});
    assert.equal(resMergeRemote.ok, true);
    assert.equal(resMergeRemote.mergePriority, 'remote');
    const mergedCfg2 = JSON.parse(await readFile(join(localDev.hostHome, 'config.json'), 'utf8'));
    assert.equal(mergedCfg2.theme, 'light');
    assert.equal(mergedCfg2.language, 'zh-CN');
    const mergedModels2 = JSON.parse(await readFile(join(localDev.hostHome, 'models.json'), 'utf8'));
    assert(mergedModels2.providers.openai);
    assert(mergedModels2.providers.anthropic);

    // 4. 以云端为准：models.json 供应商按云端覆盖（移除仅本地的 openai）
    const resRemote = await rpc('restore', {envelope, password: PW, mode: 'remote', confirm: true, hostHome: localDev.hostHome});
    assert.equal(resRemote.ok, true);
    assert.equal(resRemote.mode, 'remote');
    const replacedModels = JSON.parse(await readFile(join(localDev.hostHome, 'models.json'), 'utf8'));
    assert.equal(replacedModels.providers.openai, undefined);
    assert.equal(replacedModels.providers.anthropic.apiKey, 'sk-cloud-anthropic');
  } finally {
    await rm(localDev.root, {recursive: true, force: true});
  }
});
