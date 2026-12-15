import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {collect,openSnapshot,seal} from '../lib/core.js';
import {applySnapshotToHost} from '../lib/host-store.js';
import {snapshotFingerprint} from '../lib/merge.js';
import {runResourceIoProbe} from '../lib/resource-probe.js';
import {apply} from '../index.js';

const PW = 'test-only-password-123456';
const CONN = {repo: 'owner/sync-repo', token: 'ghp_secretTokenMustNotLeak12345', password: PW};

test('phase3-1: SDK agents/sessions pass scope:"all", user roles use Studio files, and updateConfig uses partial', async () => {
  const calls = [];
  const root = await mkdtemp(join(tmpdir(), 'hanako-p3-sdk-'));
  const hostHome = join(root, 'home');
  const dataDir = join(root, 'app-data');
  await mkdir(hostHome, {recursive: true});
  await mkdir(dataDir, {recursive: true});
  await mkdir(join(hostHome, 'roles'), {recursive: true});
  await writeFile(join(hostHome, 'version.json'), JSON.stringify({version: '1.6.60-beta'}));

  try {
    const ctx = {
      dataDir,
      models: {list: async () => ({models: [{provider: 'openai', id: 'gpt-5'}]})},
      agents: {
        list: async (p) => { calls.push(['agents.list', p]); return {agents: [{id: 'yangyang', name: '阳阳'}, {id: 'broken', name: 'Broken'}]}; },
        profile: async (p) => { calls.push(['agents.profile', p]); return {profile: {id: p.agentId, name: p.agentId}}; },
        config: async (p) => {
          calls.push(['agents.config', p]);
          if (p.agentId === 'broken') {
            return {error: 'agent_config_unreadable'};
          }
          return {config: {memory: {token_budget: 8000}}};
        },
        updateConfig: async (p) => { calls.push(['agents.updateConfig', p]); return {ok: true}; },
      },
      roles: {
        list: async (p) => { calls.push(['roles.list', p]); return {roles: [{id: 'reviewer', name: 'Reviewer'}]}; },
        get: async (p) => { calls.push(['roles.get', p]); return {role: {id: p.roleId, prompt: 'review'}}; },
      },
      sessions: {
        list: async (p) => { calls.push(['sessions.list', p]); return {sessions: [{id: 's1', title: 'Chat 1'}]}; },
        entries: async (p) => { calls.push(['sessions.entries', p]); return {entries: [{id: 'm1', type: 'message', parentId: null, timestamp: '2026-12-15T00:00:00Z', message: {role: 'user', content: 'hi'}}], leafId: 'm1'}; },
      },
      bus: {request: async () => ({capabilities: []})},
    };

    const snap = await collect(ctx, [], {full: true, domains: ['agents', 'roles', 'sessions'], hostHome});
    assert.equal(snap.domainStatus.agents, 'partial');
    assert.equal(snap.agents.find((a) => a.id === 'yangyang').config.memory.token_budget, 8000);
    assert.equal(snap.agents.find((a) => a.id === 'broken').config, null);
    assert.equal(snap.domainStatus.roles, 'complete');
    assert.equal(snap.roles.length, 0);
    assert.equal(snap.domainStatus.sessions, 'complete');
    assert.equal(snap.sessions[0].messages.length, 1);

    assert.deepEqual(calls.find((c) => c[0] === 'agents.list')[1], {scope: 'all'});
    assert.equal(calls.some(c => c[0].startsWith('roles.')), false);
    assert.deepEqual(calls.find(c => c[0] === 'sessions.entries')[1], {sessionId: 's1', scope: 'all'});
    assert.equal(snap.sessions[0].meta.leafId, 'm1');
    assert.equal(snap.sessions[0].messages[0].parentId, null);
    assert.deepEqual(calls.find((c) => c[0] === 'sessions.list')[1], {scope: 'all'});

    // Verify agents.updateConfig receives { agentId, scope: 'all', partial } — NOT config
    await applySnapshotToHost(ctx, snap, {hostHome, dataDir, domains: ['agents'], replace: false});
    const updateCall = calls.find((c) => c[0] === 'agents.updateConfig');
    assert(updateCall);
    assert.equal(updateCall[1].scope, 'all');
    assert.deepEqual(updateCall[1].partial, {memory: {token_budget: 8000}});
    assert.equal(updateCall[1].config, undefined);
  } finally {
    await rm(root, {recursive: true, force: true});
  }
});

test('phase3-2: ResourceIO probe validates UTF-8 JSON/YAML, version mismatch rejection, sealed guard, and blocks real host paths', async () => {
  const store = new Map();
  let externalAllowed = false;
  const mockResources = {
    mkdir: async () => ({ok: true}),
    write: async (ref, content) => {
      if (ref.path.replaceAll('\\', '/').includes('tmp-probe') && !externalAllowed) {
        throw Object.assign(new Error('resource_access_denied'), {code: 'RESOURCE_ACCESS_DENIED'});
      }
      store.set(ref.path, {content: String(content), version: {sha256: 'real-sha-' + store.size, mtimeMs: Date.now()}});
      return {written: true, path: ref.path};
    },
    read: async (ref) => {
      const entry = store.get(ref.path);
      if (!entry) {
        throw new Error('ENOENT');
      }
      return {content: entry.content, version: entry.version};
    },
    stat: async (ref) => {
      const entry = store.get(ref.path);
      return entry ? {size: entry.content.length, version: entry.version} : null;
    },
    list: async (ref) => ({entries: [...store.keys()].filter((k) => k.startsWith(ref.path))}),
    writeExpectedVersion: async (ref, content, expected) => {
      const entry = store.get(ref.path);
      if (!entry || entry.version.sha256 !== expected?.sha256) {
        throw Object.assign(new Error('version mismatch'), {code: 'VERSION_MISMATCH'});
      }
      store.set(ref.path, {content: String(content), version: {sha256: 'real-sha-' + (store.size + 1), mtimeMs: Date.now()}});
      return {written: true};
    },
    delete: async (ref) => {
      store.delete(ref.path);
      return {deleted: true};
    },
  };

  const res1 = await runResourceIoProbe({resources: mockResources}, {testDir: 'D:/tmp-probe'});
  assert.equal(res1.simulatedOnly, true);
  assert.equal(res1.dataDirProbe.ok, true);
  assert.equal(res1.dataDirProbe.checks.jsonUtf8Roundtrip.ok, true);
  assert.equal(res1.dataDirProbe.checks.yamlUtf8Roundtrip.ok, true);
  assert.equal(res1.dataDirProbe.checks.versionMismatchRejected.ok, true);
  assert.equal(res1.dataDirProbe.checks.sealedFileGuard.ok, true);
  assert.equal(res1.externalDirProbe.ok, false);
  assert.equal(res1.externalDirProbe.errorCode, 'RESOURCE_ACCESS_DENIED');

  // Protected real host paths must always be refused
  const resBlocked = await runResourceIoProbe({resources: mockResources}, {testDir: 'C:/Users/96500/.hanako'});
  assert.equal(resBlocked.externalDirProbe.blocked, true);
  assert.equal(resBlocked.externalDirProbe.errorCode, 'PROTECTED_HOST_PATH_BLOCKED');
});

test('phase3-3: 3 read-only assistant tools register cleanly, leak zero secrets, and never register write tools', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hanako-p3-tools-'));
  const dataDir = join(root, 'app-data');
  await mkdir(dataDir, {recursive: true});
  const registeredTools = [];
  const routes = {};

  let remoteContent = '';
  const ghFetch = async (url, opt) => {
    if (!url.includes('/contents/')) {
      return Response.json({private: true, default_branch: 'main'});
    }
    if (opt.method === 'PUT') {
      remoteContent = JSON.parse(opt.body).content;
      return Response.json({content: {sha: 'sha-1'}});
    }
    return remoteContent ? Response.json({sha: 'sha-1', type: 'file', encoding: 'base64', content: remoteContent, size: remoteContent.length}) : new Response(null, {status: 404});
  };

  try {
    await apply({
      dataDir,
      network: {fetch: ghFetch},
      models: {list: async () => ({models: [{provider: 'openai', id: 'gpt-5'}]})},
      bus: {request: async () => ({capabilities: []})},
      tools: {register: async (def) => { registeredTools.push(def); return {ready: Promise.resolve()}; }},
      routes: {register: async (fn) => fn({get: (p, h) => { routes[p] = h; }, post: (p, h) => { routes[p] = h; }})},
    });

    assert.deepEqual(registeredTools.map((t) => t.name), ['hanako_sync_status', 'hanako_sync_compare', 'hanako_sync_preview']);
    for (const tool of registeredTools) {
      assert.equal(tool.sessionPermission?.readOnly, true);
    }

    // Save connection with real-looking secrets and seed a remote snapshot containing an API key
    await routes['/rpc']({req: {json: async () => ({method: 'connection.save', params: CONN})}, json: (x) => x});
    const remoteSnap = {
      version: 2,
      createdAt: '2026-12-14T00:00:00Z',
      scope: ['providers'],
      domainStatus: {providers: 'complete', agents: 'excluded', roles: 'excluded', settings: 'excluded', skills: 'excluded', extensions: 'excluded', sessions: 'excluded'},
      providers: [{id: 'openai', models: ['gpt-5', 'o3'], baseUrl: 'https://api.openai.example', api: 'openai', apiKey: 'sk-super-secret-remote-key'}],
    };
    remoteContent = Buffer.from(await seal(remoteSnap, PW)).toString('base64');

    for (const tool of registeredTools) {
      const out = await tool.execute({});
      const text = out.content[0].text;
      assert(!text.includes(CONN.token), tool.name + ' leaked GitHub token');
      assert(!text.includes(PW), tool.name + ' leaked sync password');
      assert(!text.includes('sk-super-secret-remote-key'), tool.name + ' leaked API key');
    }

    const previewOut = JSON.parse((await registeredTools[2].execute({domains: ['providers']})).content[0].text);
    assert.equal(previewOut.ok, true);
    assert.equal(previewOut.executable, false);
    assert(typeof previewOut.previewId === 'string' && previewOut.previewId.startsWith('assistant-preview-'));
  } finally {
    await rm(root, {recursive: true, force: true});
  }
});

test('phase3-4: legacy fixes (first push filters non-complete, snapshotFingerprint includes scope/domainStatus, model-load verification, manifest cleanup)', async () => {
  // 1. manifest cleanup
  const manifest = JSON.parse(await readFile(new URL('../manifest.json', import.meta.url), 'utf8'));
  assert(!manifest.capabilities.includes('app/provider.models.manage'));
  assert(manifest.capabilities.includes('app/runtime.execute'));
  assert(manifest.capabilities.includes('app/runtime.local-machine'));
  assert(manifest.capabilities.includes('app/runtime.network'));
  assert(manifest.capabilities.includes('app/resources.read'));
  assert(manifest.capabilities.includes('app/tools.expose-to-model'));

  // 2. snapshotFingerprint changes when scope or domainStatus changes
  const s1 = {version: 2, scope: ['providers'], domainStatus: {providers: 'complete'}, providers: []};
  const s2 = {version: 2, scope: ['providers', 'agents'], domainStatus: {providers: 'complete', agents: 'partial'}, providers: []};
  assert.notEqual(snapshotFingerprint(s1), snapshotFingerprint(s2));

  // 3. First push filters out failed/partial domains
  const root = await mkdtemp(join(tmpdir(), 'hanako-p3-firstpush-'));
  const hostHome = join(root, 'home');
  const dataDir = join(root, 'app-data');
  await mkdir(hostHome, {recursive: true});
  await mkdir(dataDir, {recursive: true});
  await writeFile(join(hostHome, 'config.json'), '{broken json');
  let uploadedBase64 = '';
  const ghFetch = async (url, opt) => {
    if (!url.includes('/contents/')) {
      return Response.json({private: true, default_branch: 'main'});
    }
    if (opt.method === 'PUT') {
      uploadedBase64 = JSON.parse(opt.body).content;
      return Response.json({content: {sha: 'sha-first'}});
    }
    return new Response(null, {status: 404});
  };
  try {
    const routes = {};
    await apply({
      dataDir,
      network: {fetch: ghFetch},
      models: {list: async () => ({models: [{provider: 'openai', id: 'gpt-5'}]})},
      bus: {request: async () => ({capabilities: []})},
      routes: {register: async (fn) => fn({get: (p, h) => { routes[p] = h; }, post: (p, h) => { routes[p] = h; }})},
    });
    const rpc = async (method, params) => routes['/rpc']({req: {json: async () => ({method, params})}, json: (x) => x});
    const pushRes = await rpc('push', {...CONN, expectedSha: null, domains: ['providers', 'settings'], hostHome});
    assert.equal(pushRes.ok, true);
    assert.deepEqual(pushRes.appliedDomains, ['providers']);
    assert(pushRes.blockedDomains.some((b) => b.domain === 'settings'));
    const pushedSnap = await openSnapshot(Buffer.from(uploadedBase64, 'base64').toString('utf8'), PW);
    assert.equal(pushedSnap.domainStatus.settings, 'excluded');

    // 4. verifyModelLoad explicitly marks scope as model-load-only
    const vr = await rpc('sync.verifyModelLoad', {repo: CONN.repo});
    assert.equal(vr.ok, true);
    assert.equal(vr.verificationScope, 'model-load-only');
  } finally {
    await rm(root, {recursive: true, force: true});
  }
});
