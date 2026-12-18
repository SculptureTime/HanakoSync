import {indexedFixture,mockIndexedGithub} from './indexed-fixtures.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp,mkdir,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {runRuntimeApply,runRuntimeCollect,runRuntimeRollback} from '../lib/runtime-runner.js';
import {applySnapshotToHost,createSyncJournal,createEncryptedBackupStore,restoreFromEncryptedBackup,TX_STATES} from '../lib/host-store.js';
import {nativeRestorePlan,mergeSnapshots,selectedWriteTarget,planFileRestore} from '../lib/merge.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function createRealWorkerCtx(dataDir) {
  const jobs = new Map();
  let seq = 0;
  return {
    dataDir,
    runtime: {
      async start(spec) {
        const runtimeId = 'rt-' + (++seq);
        const child = spawn(process.execPath, [resolve(ROOT, spec.entry), ...(spec.args || [])], {cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe']});
        const rec = {runtimeId, state: 'ready', profile: spec.profile, enforcement: 'none', backend: 'win32-job', exitCode: undefined, child};
        child.on('exit', (code) => {
          rec.state = code === 0 ? 'exited' : 'failed';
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
          rec.child.kill();
          rec.state = 'stopped';
        }
        return {runtimeId, state: 'stopped'};
      },
    },
  };
}

test('P1: complete collection reads catalogVersion 2 providers with opt-in keys, filters agents/settings/extensions/skills, and blocks HANA-SECRET', async () => {
  const work = await mkdtemp(join(tmpdir(), 'hanako-p1-'));
  const dataDir = join(work, 'app-data');
  const hostHome = join(work, 'fake-hanako');
  await mkdir(dataDir, {recursive: true});
  await mkdir(join(hostHome, 'agents', 'hanako', 'avatars'), {recursive: true});
  await mkdir(join(hostHome, 'agents', 'private-bot'), {recursive: true});
  await mkdir(join(hostHome, 'agents', 'retired-bot'), {recursive: true});
  await mkdir(join(hostHome, 'user'), {recursive: true});
  await mkdir(join(hostHome, 'extensions'), {recursive: true});
  await mkdir(join(hostHome, 'skills', 'demo-skill'), {recursive: true});
  await mkdir(join(hostHome, 'app-data', 'other-app'), {recursive: true});

  const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  await writeFile(join(hostHome, 'provider-catalog.json'), JSON.stringify({
    catalogVersion: 2,
    providers: {
      deepseek: {base_url: 'https://api.deepseek.com', api_key: 'sk-ds-secret', api: 'openai-completions', enabled: true, headers: {'X-Test': '1'}, models: ['deepseek-chat']},
      disabled_p: {base_url: 'https://example.invalid', api_key: 'sk-disabled', api: 'openai-completions', enabled: false, models: ['m1']},
      'openai-codex-oauth': {models: ['gpt-5'], models_hidden: true, headers: {Authorization: 'oauth-local-only'}},
    },
    capabilities: {},
    meta: {},
  }, null, 2), 'utf8');
  await writeFile(join(hostHome, 'agents', 'hanako', 'config.yaml'), 'agent:\n  name: "Hanako"\n  yuan: "hanako"\n', 'utf8');
  await writeFile(join(hostHome, 'agents', 'hanako', 'AGENTS.md'), '# Hanako Persona\n', 'utf8');
  await writeFile(join(hostHome, 'agents', 'hanako', 'avatars', 'avatar.png'), pngBytes);
  await writeFile(join(hostHome, 'agents', 'private-bot', 'config.yaml'), 'plugin:\n  visibility: "plugin_private"\n', 'utf8');
  await writeFile(join(hostHome, 'agents', 'retired-bot', '.deleted-agent.json'), '{"version":1}', 'utf8');
  await writeFile(join(hostHome, 'user', 'preferences.json'), JSON.stringify({
    locale: 'zh-CN',
    primaryAgent: 'hanako',
    workspace_ui_state: {mountId: 'local-mount', path: 'C:\\secret'},
  }), 'utf8');
  await writeFile(join(hostHome, 'extensions', 'installs.json'), JSON.stringify({
    schemaVersion: 1,
    records: {
      'app:demo': {id: 'demo', kind: 'app', version: '1.0.0', hostEnabled: true, location: 'C:\\local\\path', approval: {granted: true}},
      'app:hanako-sync': {id: 'hanako-sync', kind: 'app', version: '0.2.0', hostEnabled: true},
    },
  }), 'utf8');
  await writeFile(join(hostHome, 'app-data', 'other-app', 'credentials.key'), 'must-never-be-read', 'utf8');
  await writeFile(join(hostHome, 'skills', 'demo-skill', 'SKILL.md'), '# Demo Skill\n', 'utf8');
  await writeFile(join(hostHome, 'skills', 'demo-skill', '.api_key'), 'sk-skill-secret', 'utf8');

  try {
    const ctx = createRealWorkerCtx(dataDir);
    const col = await runRuntimeCollect(ctx, {
      hostHome,
      domains: ['providers', 'agents', 'settings', 'extensions', 'skills'],
      includeKeys: ['deepseek'],
    });
    assert.equal(col.domainMeta.providers.catalogVersion, 2);
    assert.equal(col.domainMeta.providers.configuredCount, 3);
    assert.equal(col.domainMeta.providers.enabledCount, 2);
    const ds = col.providers.find((p) => p.id === 'deepseek');
    const dis = col.providers.find((p) => p.id === 'disabled_p');
    const oa = col.providers.find((p) => p.id === 'openai-codex-oauth');
    assert.equal(ds.apiKey, 'sk-ds-secret');
    assert.deepEqual(ds.extra.headers, {'X-Test': '1'});
    assert.equal(dis.enabled, false);
    assert.equal(dis.apiKey, undefined);
    assert.equal(oa.isOAuth, true);
    assert.equal(oa.extra.headers, undefined);
    assert.equal(col.agents.length, 1);
    assert.equal(col.agents[0].id, 'hanako');
    assert.equal(col.agents[0].files['AGENTS.md'], '# Hanako Persona\n');
    assert.equal(col.agents[0].avatars['avatar.png'], pngBytes.toString('base64'));
    assert.equal(col.settings['preferences.json'].data.locale, 'zh-CN');
    assert.equal(col.settings['preferences.json'].data.workspace_ui_state, undefined);
    assert.equal(col.domainMeta.settings.effectMode, 'RESTART_REQUIRED');
    assert.equal(col.extensions.length, 1);
    assert.equal(col.extensions[0].id, 'demo');
    assert.equal(col.extensions[0].location, undefined);
    assert.equal(col.extensions[0].approval, undefined);
    assert(!JSON.stringify(col).includes('must-never-be-read'));
    assert(!JSON.stringify(col).includes('sk-skill-secret'));
    assert.equal(col.skills[0].files['SKILL.md'], '# Demo Skill\n');

    // 封存文件必须拒绝解码并标记 sealed
    await writeFile(join(hostHome, 'provider-catalog.json'), 'HANA-SECRET-1.ciphertext', 'utf8');
    const sealedCol = await runRuntimeCollect(ctx, {hostHome, domains: ['providers']});
    assert.equal(sealedCol.domainStatus.providers, 'sealed');
    assert.equal(sealedCol.domainMeta.providers.sealed, true);
    assert.equal(sealedCol.providers.length, 0);
  } finally {
    await rm(work, {recursive: true, force: true});
  }
});

test('P2: transactional apply updates provider-catalog + agents, skips settings/extensions, enforces hash/seal guards, and rolls back completely on failure', async () => {
  const work = await mkdtemp(join(tmpdir(), 'hanako-p2-'));
  const dataDir = join(work, 'app-data');
  const hostHome = join(work, 'target-hanako');
  await mkdir(dataDir, {recursive: true});
  await mkdir(join(hostHome, 'agents', 'hanako'), {recursive: true});

  const origCatalog = JSON.stringify({
    catalogVersion: 2,
    providers: {
      local_only: {base_url: 'https://local.example', api_key: 'sk-local', api: 'openai-completions', models: ['local-m1']},
      'openai-codex': {authType: 'oauth', accessToken: 'local-oauth-only', models: ['local-oauth-model']},
      custom_login: {auth_type: 'oauth', models: ['local-custom'], refreshToken: 'local-refresh-only'},
      deepseek: {api_key: 'keep-unselected', models: [{id: 'deepseek-chat', customLocal: true}], customField: 'keep-local'},
    },
  }, null, 2) + '\n';
  const origModelsJson = '{"providers":{"derived":true}}\n';
  await writeFile(join(hostHome, 'provider-catalog.json'), origCatalog, 'utf8');
  await writeFile(join(hostHome, 'models.json'), origModelsJson, 'utf8');
  await writeFile(join(hostHome, 'agents', 'hanako', 'AGENTS.md'), '# Original\n', 'utf8');

  try {
    const ctx = createRealWorkerCtx(dataDir);
    const snap = {
      providers: [
        {id: 'deepseek', baseUrl: 'https://api.deepseek.com', api: 'openai-completions', apiKey: 'sk-cloud', models: ['deepseek-chat']},
      ],
      agents: [
        {id: 'hanako', files: {'AGENTS.md': '# Updated Hanako\n'}},
        {id: 'yaoyao', files: {'config.yaml': 'agent:\n  name: "Yaoyao"\n', 'AGENTS.md': '# Yaoyao\n'}},
      ],
      skills: [{id: 'my-skill', files: {'SKILL.md': '# Live Skill\n', '.api_key': 'must-skip'}}],
    };

    // 1. 中途失败（第 2 个文件）触发全量回滚，provider-catalog.json 与 AGENTS.md 恢复原样且新建文件被清除
    await assert.rejects(
      () => runRuntimeApply(ctx, {hostHome, domains: ['providers', 'agents', 'settings', 'extensions', 'skills'], snapshot: snap, failAtIndex: 2}),
      /ROLLED_BACK/
    );
    assert.equal(await readFile(join(hostHome, 'provider-catalog.json'), 'utf8'), origCatalog);
    assert.equal(await readFile(join(hostHome, 'agents', 'hanako', 'AGENTS.md'), 'utf8'), '# Original\n');

    // 2. 正常写入成功：保留 local_only、不改派生 models.json、跳过 settings/extensions、标记 PENDING_RESTART
    const res = await runRuntimeApply(ctx, {hostHome, domains: ['providers', 'agents', 'settings', 'extensions', 'skills'], snapshot: snap});
    assert.equal(res.ok, true);
    assert.equal(res.state, 'PENDING_RESTART');
    assert.equal(res.restartRequired, true);
    assert.equal(await readFile(join(hostHome, 'models.json'), 'utf8'), origModelsJson);
    const updatedCatalog = JSON.parse(await readFile(join(hostHome, 'provider-catalog.json'), 'utf8'));
    assert.equal(updatedCatalog.catalogVersion, 2);
    assert.equal(updatedCatalog.providers.local_only.api_key, 'sk-local');
    assert.equal(updatedCatalog.providers.deepseek.api_key, 'sk-cloud');
    // Overwrite mode must not erase unrelated providers or mutate protected accounts.
    await runRuntimeApply(ctx, {hostHome, domains: ['providers'], replace: true, includeKeys: false,
      snapshot: {providers: [
        {id: 'deepseek', baseUrl: 'https://api.deepseek.com', api: 'openai-completions', apiKey: 'do-not-restore', models: ['deepseek-chat'], extra: {headers: {Authorization: 'Bearer user-configured-test-secret', 'X-Client': 'custom-client'}}},
        {id: 'custom_login', api: 'openai-completions', models: ['foreign']},
        {id: 'sdk-only', api: '', baseUrl: '', models: ['projection']},
      ]}});
    const overwritten = JSON.parse(await readFile(join(hostHome, 'provider-catalog.json'), 'utf8'));
    assert.equal(overwritten.providers.local_only.api_key, 'sk-local');
    assert.equal(overwritten.providers['openai-codex'].accessToken, 'local-oauth-only');
    assert.deepEqual(overwritten.providers.custom_login.models, ['local-custom']);
    assert.equal(overwritten.providers.deepseek.api_key, 'sk-cloud');
    assert.equal(overwritten.providers.deepseek.customField, 'keep-local');
    assert.equal(overwritten.providers.deepseek.models[0].customLocal, true);
    assert.deepEqual(overwritten.providers.deepseek.headers, {Authorization: 'Bearer user-configured-test-secret', 'X-Client': 'custom-client'});
    assert.equal(overwritten.providers['sdk-only'], undefined);
    assert.equal(await readFile(join(hostHome, 'agents', 'yaoyao', 'AGENTS.md'), 'utf8'), '# Yaoyao\n');
    assert(res.skipped.some((s) => s.domain === 'settings' && s.reason.includes('OFFLINE_REQUIRED')));
    assert(res.skipped.some((s) => s.domain === 'extensions' && s.reason.includes('UNSUPPORTED')));

    // 3. 写前哈希冲突保护
    await assert.rejects(
      () => runRuntimeApply(ctx, {hostHome, domains: ['providers'], snapshot: snap, expectedHashes: {'provider-catalog.json': '0000stale'}}),
      /哈希不一致/
    );
  } finally {
    await rm(work, {recursive: true, force: true});
  }
});

test('Legacy fix: SDK multi-agent preflight rejects before mutating agent 1 and persists sdkTouched before write', async () => {
  const work = await mkdtemp(join(tmpdir(), 'hanako-legacy-sdk-'));
  const dataDir = join(work, 'app-data');
  await mkdir(dataDir, {recursive: true});
  const mutated = [];
  const ctx = {
    dataDir,
    agents: {
      list: async () => ({agents: [{id: 'a1'}, {id: 'a2'}]}),
      config: async ({agentId}) => (agentId === 'a2' ? {error: 'a2_unreadable'} : {config: {temp: 0.1}}),
      updateConfig: async ({agentId}) => {
        mutated.push(agentId);
        return {ok: true};
      },
    },
  };
  try {
    const snap = {
      version: 2,
      createdAt: '2026-12-14T00:00:00Z',
      scope: ['agents'],
      domainStatus: {agents: 'complete', providers: 'excluded', roles: 'excluded', settings: 'excluded', skills: 'excluded', extensions: 'excluded', sessions: 'excluded'},
      providers: [],
      agents: [{id: 'a1', config: {temp: 0.9}, files: {}}, {id: 'a2', config: {temp: 0.8}, files: {}}],
    };
    await assert.rejects(applySnapshotToHost(ctx, snap, {hostHome: join(work, 'missing'), dataDir, domains: ['agents']}), /无法获取助手 a2/);
    // 两阶段预检确保在 a2 取快照失败时，a1 根本没有被写入
    assert.deepEqual(mutated, []);
  } finally {
    await rm(work, {recursive: true, force: true});
  }
});


test('v0.2.6: managed historical rollback restores binary bytes and removes new files; standalone restart does not block recovery', async () => {
  const work = await mkdtemp(join(tmpdir(), 'hanako-rollback-'));
  const dataDir = join(work, 'app-data');
  const hostHome = join(work, 'host');
  const avatar = join(hostHome, 'agents', 'hanako', 'avatars', 'avatar.png');
  const newFile = join(hostHome, 'agents', 'hanako', 'AGENTS.md');
  const oldBytes = Buffer.from([0,255,1,128,22]);
  const newBytes = Buffer.from([255,0,99,2]);
  try {
    await mkdir(dataDir, {recursive:true});
    await mkdir(dirname(avatar), {recursive:true});
    await writeFile(avatar, oldBytes);
    const ctx = createRealWorkerCtx(dataDir);
    const applied = await runRuntimeApply(ctx, {hostHome, domains:['agents'], snapshot:{agents:[
      {id:'hanako', files:{'AGENTS.md':'new'}, avatars:{'avatar.png':newBytes.toString('base64')}}
    ]}});
    assert.equal(applied.restartRequired, true);
    assert.equal((await createSyncJournal(dataDir).checkRecovery()).needsRecovery, false);
    const backup = await createEncryptedBackupStore(dataDir).load(applied.backupId);
    assert.deepEqual(backup.files['agents/hanako/avatars/avatar.png'], {encoding:'base64', data:oldBytes.toString('base64')});
    assert.deepEqual(await readFile(avatar), newBytes);
    const rolled = await runRuntimeRollback(ctx, {hostHome, backupId:applied.backupId});
    assert(rolled.filesDeleted.includes('agents/hanako/AGENTS.md'));
    assert.deepEqual(await readFile(avatar), oldBytes);
    await assert.rejects(readFile(newFile), /ENOENT/);
    const reversed = await runRuntimeRollback(ctx, {hostHome, backupId:rolled.backupId});
    assert(reversed.writtenFiles.includes('agents/hanako/AGENTS.md'));
    assert.deepEqual(await readFile(avatar), newBytes);
    assert.equal(await readFile(newFile,'utf8'),'new');
    await writeFile(avatar, Buffer.from([7,8,9]));
    await assert.rejects(runRuntimeRollback(ctx, {hostHome, backupId:applied.backupId, recovery:true}), /恢复冲突/);
    assert.deepEqual(await readFile(avatar), Buffer.from([7,8,9]));
  } finally { await rm(work,{recursive:true,force:true}); }
});


test('v0.2.7: local provider plugin native definitions and catalog credentials collect, restore and rollback together', async () => {
  const work = await mkdtemp(join(tmpdir(), 'hanako-local-provider-'));
  const hostHome = join(work,'host'), dataDir = join(work,'app-data');
  const manifestRel='provider-plugins/sync-test/manifest.json';
  const definitionRel='provider-plugins/sync-test/providers/sync-test.json';
  const model = {id:'123',context:1048576,image:true,video:true,audio:true,reasoning:true,maxOutput:65536,thinkingLevels:['off','medium','high'],thinkingLevelMap:{medium:'medium'}};
  const manifest = {id:'sync-test',type:'provider-plugin',schemaVersion:1,provider:'sync-test'};
  const native = {id:'sync-test',displayName:'sync-test',authType:'api-key',defaultBaseUrl:'https://example.com/v1',defaultApi:'openai-completions',models:[model]};
  const catalog = {catalogVersion:2,providers:{'sync-test':{api_key:'test-only-key',headers:{'X-Test':'old'},base_url:'https://example.com/v1',api:'openai-completions'},other:{models:['other-model']}},meta:{}};
  try {
    await mkdir(dataDir,{recursive:true});
    await mkdir(dirname(join(hostHome,definitionRel)),{recursive:true});
    await writeFile(join(hostHome,manifestRel),JSON.stringify(manifest));
    await writeFile(join(hostHome,definitionRel),JSON.stringify(native));
    await writeFile(join(hostHome,'provider-catalog.json'),JSON.stringify(catalog));
    const projection = JSON.stringify({providers:{'sync-test':{models:[{id:'not-source'}]}}});
    await writeFile(join(hostHome,'models.json'),projection);
    const ctx=createRealWorkerCtx(dataDir);
    const col=await runRuntimeCollect(ctx,{hostHome,domains:['providers'],includeKeys:['sync-test']});
    const p=col.providers.find(p=>p.id==='sync-test');
    assert.deepEqual(p.models,['123']);
    assert.equal(p.extra.localProviderPlugin,true);
    assert.equal(p.apiKey,'test-only-key');
    assert.deepEqual(p.extra.headers,{'X-Test':'old'});
    const {id,...params}=model;
    assert.deepEqual(p.modelSpecs['123'],params);
    assert(col.fileHashes[manifestRel]);
    assert(col.fileHashes[definitionRel]);
    const before=await readFile(join(hostHome,definitionRel),'utf8');
    const beforeCatalog=await readFile(join(hostHome,'provider-catalog.json'),'utf8');
    const snapshot={providers:[{...p,baseUrl:'https://example.org/v1',modelSpecs:{'123':{...params,context:32768,image:false}},extra:{...p.extra,headers:{'X-Test':'new'}}}]};
    await assert.rejects(runRuntimeApply(ctx,{hostHome,domains:['providers'],snapshot,failAtIndex:1}),/ROLLED_BACK/);
    assert.equal(await readFile(join(hostHome,definitionRel),'utf8'),before);
    assert.equal(await readFile(join(hostHome,'provider-catalog.json'),'utf8'),beforeCatalog);
    const applied=await runRuntimeApply(ctx,{hostHome,domains:['providers'],snapshot,expectedHashes:col.fileHashes});
    const changed=JSON.parse(await readFile(join(hostHome,definitionRel),'utf8'));
    const changedCatalog=JSON.parse(await readFile(join(hostHome,'provider-catalog.json'),'utf8'));
    assert.equal(changed.models[0].context,32768);
    assert.equal(changed.models[0].image,false);
    assert.equal(changed.models[0].video,true);
    assert.equal(changed.defaultBaseUrl,'https://example.org/v1');
    assert.equal(changedCatalog.providers['sync-test'].api_key,'test-only-key');
    assert.deepEqual(changedCatalog.providers['sync-test'].headers,{'X-Test':'new'});
    assert.equal(changedCatalog.providers['sync-test'].models,undefined);
    assert.deepEqual(changedCatalog.providers.other,catalog.providers.other);
    assert.equal(await readFile(join(hostHome,'models.json'),'utf8'),projection);
    await runRuntimeRollback(ctx,{hostHome,backupId:applied.backupId});
    assert.equal(await readFile(join(hostHome,definitionRel),'utf8'),before);
    assert.equal(await readFile(join(hostHome,'provider-catalog.json'),'utf8'),beforeCatalog);
    // Restore a custom provider onto a fresh receiving device.
    const target=join(work,'target');
    await mkdir(target,{recursive:true});
    await writeFile(join(target,'provider-catalog.json'),JSON.stringify({catalogVersion:2,providers:{}}));
    const fresh=await runRuntimeApply(ctx,{hostHome:target,domains:['providers'],snapshot:{providers:[p]}});
    assert.deepEqual(JSON.parse(await readFile(join(target,manifestRel),'utf8')),manifest);
    assert.equal(JSON.parse(await readFile(join(target,definitionRel),'utf8')).models[0].context,1048576);
    assert.deepEqual((await runRuntimeCollect(ctx,{hostHome:target,domains:['providers']})).providers[0].models,['123']);
    await runRuntimeRollback(ctx,{hostHome:target,backupId:fresh.backupId});
    await assert.rejects(readFile(join(target,manifestRel)),/ENOENT/);
    await assert.rejects(readFile(join(target,definitionRel)),/ENOENT/);
    assert.equal((await runRuntimeCollect(ctx,{hostHome:target,domains:['providers']})).providers.length,0);
  } finally { await rm(work,{recursive:true,force:true}); }
});


test('v0.2.8: restoring native model defaults matches preview and preserves unrelated fields', async () => {
  const work=await mkdtemp(join(tmpdir(),'hanako-defaults-'));
  const hostHome=join(work,'host'), dataDir=join(work,'app-data');
  const manifestRel='provider-plugins/sync-test/manifest.json', definitionRel='provider-plugins/sync-test/providers/sync-test.json';
  try {
    await mkdir(dataDir,{recursive:true});
    await mkdir(dirname(join(hostHome,definitionRel)),{recursive:true});
    await writeFile(join(hostHome,manifestRel),JSON.stringify({id:'sync-test',type:'provider-plugin',schemaVersion:1,provider:'sync-test'}));
    await writeFile(join(hostHome,definitionRel),JSON.stringify({id:'sync-test',displayName:'sync-test',authType:'api-key',defaultBaseUrl:'https://example.com/v1',defaultApi:'openai-completions',models:[{id:'123',context:1048576,image:true,reasoning:true,maxOutput:262144,hostPrivateMarker:'preserve'}]}));
    await writeFile(join(hostHome,'provider-catalog.json'),JSON.stringify({catalogVersion:2,providers:{'sync-test':{api_key:'test-only',base_url:'https://example.com/v1',api:'openai-completions'}}}));
    const ctx=createRealWorkerCtx(dataDir);
    const col=await runRuntimeCollect(ctx,{hostHome,domains:['providers']});
    const local={providers:col.providers,domainStatus:{providers:'complete'}};
    const target=structuredClone(local);
    delete target.providers[0].modelSpecs['123'].maxOutput;
    const items=nativeRestorePlan(local,target);
    assert.equal(items.length,1);
    assert.equal(items[0].kind,'modify');
    assert.equal(items[0].detail,'恢复默认值');
    assert.match(items[0].title,/123.*最大输出/);
    assert.equal(items[0].localSummary,'262144');
    assert.match(items[0].remoteSummary,/默认值/);
    const result=await runRuntimeApply(ctx,{hostHome,domains:['providers'],snapshot:target,restoreDefaults:true,expectedHashes:col.fileHashes});
    const after=JSON.parse(await readFile(join(hostHome,definitionRel),'utf8'));
    assert.equal(after.models[0].maxOutput,undefined);
    assert.equal(after.models[0].context,1048576);
    assert.equal(after.models[0].hostPrivateMarker,'preserve');
    await runRuntimeRollback(ctx,{hostHome,backupId:result.backupId});
    assert.equal(JSON.parse(await readFile(join(hostHome,definitionRel),'utf8')).models[0].maxOutput,262144);
    target.domainStatus.providers='partial';
    await runRuntimeApply(ctx,{hostHome,domains:['providers'],snapshot:target,restoreDefaults:true});
    assert.equal(JSON.parse(await readFile(join(hostHome,definitionRel),'utf8')).models[0].maxOutput,262144);
  } finally {await rm(work,{recursive:true,force:true});}
});


test('v0.2.10 native and catalog merge writes selected missing fields, respects selection and rolls back',async()=>{
  const work=await mkdtemp(join(tmpdir(),'hanako-field-conflict-'));
  const hostHome=join(work,'host'),dataDir=join(work,'app-data');
  const mr='provider-plugins/sync-test/manifest.json',dr='provider-plugins/sync-test/providers/sync-test.json';
  try{
    await mkdir(dataDir,{recursive:true});
    await mkdir(dirname(join(hostHome,dr)),{recursive:true});
    await writeFile(join(hostHome,mr),JSON.stringify({id:'sync-test',type:'provider-plugin',schemaVersion:1,provider:'sync-test'}));
    const native={id:'sync-test',displayName:'sync-test',authType:'api-key',defaultBaseUrl:'https://example.com/v1',defaultApi:'openai-completions',
      models:[{id:'123',context:32768,maxOutput:262144,image:false,hostPrivateMarker:'preserve'},{id:'local-only',context:2048},{id:'unchecked',context:4096}]};
    const catalog={catalogVersion:2,providers:{'sync-test':{api_key:'local-key',headers:{A:'local'}},builtin:{base_url:'https://example.net/v1',api:'openai-completions',models:[{id:'123',maxOutput:262144},{id:'other',context:2048}]}}};
    await writeFile(join(hostHome,dr),JSON.stringify(native));
    await writeFile(join(hostHome,'provider-catalog.json'),JSON.stringify(catalog));
    const ctx=createRealWorkerCtx(dataDir);
    const collected=await runRuntimeCollect(ctx,{hostHome,domains:['providers'],includeKeys:['sync-test']});
    const local={version:2,scope:['providers'],createdAt:'2026-12-15T00:00:00Z',domainStatus:{providers:'complete'},
      providers:collected.providers.map(({id,models,baseUrl,api,extra,modelSpecs,apiKey})=>({id,models,baseUrl,api,extra,modelSpecs,...(apiKey===undefined?{}:{apiKey})}))};
    const backup=structuredClone(local);
    const n=backup.providers.find(p=>p.id==='sync-test'),b=backup.providers.find(p=>p.id==='builtin');
    n.models=['123','backup-only','unchecked'];n.modelSpecs={'123':{context:1048576,image:true,reasoning:true},'backup-only':{context:512},unchecked:{context:999}};
    n.extra.headers={B:'backup'};
    delete n.apiKey;
    b.models=['123'];b.modelSpecs={'123':{reasoning:true}};
    const selection={models:[['sync-test','unchecked']]};
    const before=await readFile(join(hostHome,dr),'utf8');
    const beforeCatalog=await readFile(join(hostHome,'provider-catalog.json'),'utf8');
    for(const strategy of ['local','remote','manual']){
      let opts={strategy,restoreMerge:true,selection};
      let result=mergeSnapshots(null,local,backup,opts);
      if(strategy==='manual'){
        const decisions=Object.fromEntries(result.conflicts.map(x=>[x.id,x.title.endsWith('maxOutput')?'remote':'local']));
        result=mergeSnapshots(null,local,backup,{...opts,decisions});
      }
      const target=selectedWriteTarget(result.localTarget,local,selection);
      const applied=await runRuntimeApply(ctx,{hostHome,domains:['providers'],snapshot:target,restoreDefaults:true,reason:'restore-merge',expectedHashes:collected.fileHashes});
      const after=JSON.parse(await readFile(join(hostHome,dr),'utf8'));
      const model=after.models.find(m=>m.id==='123');
      const cat=JSON.parse(await readFile(join(hostHome,'provider-catalog.json'),'utf8'));
      const builtin=cat.providers.builtin.models.find(m=>m.id==='123');
      assert.equal(model.context,strategy==='remote'?1048576:32768);
      assert.equal(model.maxOutput,strategy==='local'?262144:undefined);
      assert.equal(model.reasoning,strategy==='remote'?true:undefined);
      assert.equal(model.hostPrivateMarker,'preserve');
      assert.equal(after.models.find(m=>m.id==='unchecked').context,4096);
      assert.equal(after.models.find(m=>m.id==='local-only').context,2048);
      assert.equal(after.models.find(m=>m.id==='backup-only').context,512);
      assert.equal(builtin.maxOutput,strategy==='local'?262144:undefined);
      assert.equal(builtin.reasoning,strategy==='remote'?true:undefined);
      assert.equal(cat.providers.builtin.models.find(m=>m.id==='other').context,2048);
      assert.deepEqual(cat.providers['sync-test'].headers,strategy==='remote'?{B:'backup'}:{A:'local'});
      assert.equal(cat.providers['sync-test'].api_key,'local-key');
      await runRuntimeRollback(ctx,{hostHome,backupId:applied.backupId});
      assert.equal(await readFile(join(hostHome,dr),'utf8'),before);
      assert.equal(await readFile(join(hostHome,'provider-catalog.json'),'utf8'),beforeCatalog);
    }
  }finally{await rm(work,{recursive:true,force:true});}
});


test('v0.2.11: assistant and skill restore chooses atomic file values, observes deletions, preserves protected files and rolls back',async()=>{
  const work=await mkdtemp(join(tmpdir(),'hanako-file-recovery-'));
  const hostHome=join(work,'host'),dataDir=join(work,'app-data');
  try{
    await mkdir(dataDir,{recursive:true});
    const original={
      'agents/a/config.yaml':'name: A\n',
      'agents/a/AGENTS.md':'old instructions',
      'agents/a/description.md':'local only',
      'agents/b/config.yaml':'name: B\n',
      'skills/s/SKILL.md':'old skill',
      'skills/s/scripts/old.js':'old script',
      'skills/s/.env':'secret stays local',
      'skills/local/SKILL.md':'local skill'
    };
    const avatar=Buffer.from([137,80,78,71,0,1,2,3]);
    for(const [rel,content] of Object.entries(original)){
      await mkdir(dirname(join(hostHome,rel)),{recursive:true});await writeFile(join(hostHome,rel),content);
    }
    await mkdir(join(hostHome,'agents/a/avatars'),{recursive:true});
    await writeFile(join(hostHome,'agents/a/avatars/old.png'),avatar);
    const ctx=createRealWorkerCtx(dataDir);
    const col=await runRuntimeCollect(ctx,{hostHome,domains:['agents','skills']});
    const local={version:2,providers:[],agents:col.agents,skills:col.skills,domainStatus:{agents:'complete',skills:'complete'}};
    const a=local.agents.find(x=>x.id==='a'),s=local.skills.find(x=>x.id==='s');
    assert.equal(a.portableFileScope,'runtime-v1');
    assert.equal(s.portableFileScope,'runtime-v1');
    assert(col.fileHashes['skills/s/scripts/old.js']);
    const backup={...local,agents:[{...a,files:{'config.yaml':'name: A\n','AGENTS.md':'new instructions'},avatars:{}}],skills:[{...s,files:{'SKILL.md':'new skill','scripts/new.js':'new script'}}]};
    const options={domains:['agents','skills'],allowDeletes:true};
    const preferLocal=planFileRestore(local,backup,{...options,mode:'merge',strategy:'local'});
    assert.deepEqual(preferLocal.changedDomains,[]);
    assert(preferLocal.items.some(x=>x.title.endsWith('scripts/new.js')));
    const manual=planFileRestore(local,backup,{...options,mode:'merge',strategy:'manual'});
    const choice=Object.fromEntries(manual.items.filter(x=>x.title.endsWith('description.md')).map(x=>[x.id,'remote']));
    const manualResult=planFileRestore(local,backup,{...options,mode:'merge',strategy:'manual',decisions:choice});
    assert.deepEqual(manualResult.deletes,['agents/a/description.md']);
    const selected=planFileRestore(local,backup,{...options,selection:{items:{agents:['a']}}});
    assert(!selected.deletes.some(x=>x.startsWith('agents/')));
    const old=structuredClone(backup);delete old.agents[0].portableFileScope;delete old.skills[0].portableFileScope;
    assert.deepEqual(planFileRestore(local,old,options).deletes,[]);
    const plan=planFileRestore(local,backup,{...options,mode:'merge',strategy:'remote'});
    assert.deepEqual(plan.deletes.sort(),['agents/a/avatars/old.png','agents/a/description.md','skills/s/scripts/old.js']);
    const result=await runRuntimeApply(ctx,{hostHome,domains:plan.changedDomains,snapshot:{...local,...plan.target},restoreFileDeletes:plan.deletes,reason:'restore-merge',expectedHashes:col.fileHashes});
    assert.deepEqual(result.filesDeleted.sort(),plan.deletes.sort());
    assert.equal(await readFile(join(hostHome,'agents/a/AGENTS.md'),'utf8'),'new instructions');
    assert.equal(await readFile(join(hostHome,'skills/s/scripts/new.js'),'utf8'),'new script');
    assert.equal(await readFile(join(hostHome,'skills/s/.env'),'utf8'),'secret stays local');
    assert.equal(await readFile(join(hostHome,'agents/b/config.yaml'),'utf8'),original['agents/b/config.yaml']);
    assert.equal(await readFile(join(hostHome,'skills/local/SKILL.md'),'utf8'),'local skill');
    await runRuntimeRollback(ctx,{hostHome,backupId:result.backupId});
    for(const [rel,content] of Object.entries(original))assert.equal(await readFile(join(hostHome,rel),'utf8'),content);
    assert.deepEqual(await readFile(join(hostHome,'agents/a/avatars/old.png')),avatar);
    await assert.rejects(readFile(join(hostHome,'skills/s/scripts/new.js')),/ENOENT/);
    await writeFile(join(hostHome,'skills/s/scripts/old.js'),'changed after preview');
    await assert.rejects(runRuntimeApply(ctx,{hostHome,domains:plan.changedDomains,snapshot:{...local,...plan.target},restoreFileDeletes:plan.deletes,reason:'restore-merge',expectedHashes:col.fileHashes}),/变化|修改|冲突/);
  }finally{await rm(work,{recursive:true,force:true});}
});

test('mixed SDK and managed file restore share one encrypted backup and rollback',async()=>{
  const work=await mkdtemp(join(tmpdir(),'hanako-mixed-agent-')),dataDir=join(work,'app-data'),hostHome=join(work,'fake-hanako');
  try{
    await mkdir(dataDir,{recursive:true});await mkdir(join(hostHome,'agents','a'),{recursive:true});
    await writeFile(join(hostHome,'agents','a','config.yaml'),'agent:\n  name: Before\n');
    const prompt=join(hostHome,'agents','a','AGENTS.md');await writeFile(prompt,'old prompt');
    const ctx=createRealWorkerCtx(dataDir);let name='Before',fail=false;
    ctx.agents={list:async()=>({agents:[{id:'a',visibility:'user'}]}),profile:async()=>({profile:{name}}),update:async p=>{name=fail&&p.name==='After'?'Wrong':p.name;return {ok:true};}};
    const snapshot={version:2,domainStatus:{agents:'complete'},agents:[{id:'a',files:{'AGENTS.md':'new prompt'}}]};
    const changes=[{id:'a',before:{},after:{},profileBefore:{name:'Before'},profileAfter:{name:'After'}}];
    const opts={hostHome,dataDir,domains:['agents'],nativeAgentChanges:changes,fileRestoreOnly:true};
    const result=await applySnapshotToHost(ctx,snapshot,opts);
    assert.equal(name,'After');assert.equal(await readFile(prompt,'utf8'),'new prompt');assert.equal(result.restartRecommended,true);
    const stored=await createEncryptedBackupStore(dataDir).load(result.backupId);
    assert.deepEqual(stored.nativeAgents,changes);assert.equal(stored.files['agents/a/AGENTS.md'],'old prompt');assert.equal(stored.meta.runtime,true);
    await writeFile(prompt,'third-party prompt');
    await assert.rejects(restoreFromEncryptedBackup({ctx,dataDir,hostHome,backupId:result.backupId}),/恢复冲突/);
    assert.equal(name,'After');assert.equal(await readFile(prompt,'utf8'),'third-party prompt');
    await writeFile(prompt,'new prompt');
    await restoreFromEncryptedBackup({ctx,dataDir,hostHome,backupId:result.backupId});
    assert.equal(name,'Before');assert.equal(await readFile(prompt,'utf8'),'old prompt');assert.equal((await createSyncJournal(dataDir).read()).state,TX_STATES.ROLLED_BACK);
    fail=true;
    await assert.rejects(applySnapshotToHost(ctx,snapshot,opts),/回读校验不一致/);
    assert.equal(name,'Before');assert.equal(await readFile(prompt,'utf8'),'old prompt');assert.equal((await createSyncJournal(dataDir).read()).state,TX_STATES.ROLLED_BACK);
    snapshot.agents[0].files['config.yaml']='agent: invalid';
    await assert.rejects(applySnapshotToHost(ctx,snapshot,opts),/重复写入/);
    assert.equal(await readFile(prompt,'utf8'),'old prompt');
  }finally{await rm(work,{recursive:true,force:true});}
});

test('actual backup export to independent receiving device via offline and GitHub restore RPC',async()=>{
  const root=await mkdtemp(join(tmpdir(),'hanako-backup-roundtrip-'));
  try{
    const sourceHome=join(root,'source'),sourceData=join(root,'source-app');
    await mkdir(join(sourceHome,'agents','a','avatars'),{recursive:true});await mkdir(join(sourceHome,'skills','demo'),{recursive:true});await mkdir(sourceData,{recursive:true});
    const catalog={catalogVersion:2,providers:{deepseek:{base_url:'https://api.deepseek.com',api:'openai-completions',api_key:'sk-fixture-ordinary',headers:{'X-Client':'source'},models:[{id:'chat',maxTokens:8192}]}}};
    await writeFile(join(sourceHome,'provider-catalog.json'),JSON.stringify(catalog));
    const yaml='agent:\n  name: Backup Agent\nmodels:\n  chat:\n    id: chat\n    provider: deepseek\n';
    await writeFile(join(sourceHome,'agents','a','config.yaml'),yaml);
    await writeFile(join(sourceHome,'agents','a','AGENTS.md'),'backup instructions');
    const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==','base64');
    await writeFile(join(sourceHome,'agents','a','avatars','avatar.png'),png);
    await writeFile(join(sourceHome,'skills','demo','SKILL.md'),'# backup skill');
    await mkdir(join(sourceHome,'studios','studio-source','desk'),{recursive:true});
    await writeFile(join(sourceHome,'studios','studio-source','desk','cron-jobs.json'),JSON.stringify({jobs:[{id:'studio_job_1',studioId:'studio-source',actorAgentId:'a',type:'every',schedule:60000,prompt:'write report',label:'Daily',enabled:true,lastRunAt:'source history',executionContext:{cwd:'C:/source-only'}}],nextNum:2,storeRevision:3}));
    const {apply}=await import('../index.js');
    const mount=async(ctx)=>{const routes={};ctx.routes={register:async fn=>fn({get:(p,h)=>{routes[p]=h;},post:(p,h)=>{routes[p]=h;}})};ctx.models={listAvailable:async()=>({models:[]})};await apply(ctx);return (method,params)=>routes['/rpc']({req:{json:async()=>({method,params})},json:x=>x});};
    const sourceCtx=createRealWorkerCtx(sourceData);
    sourceCtx.agents={list:async()=>({agents:[{id:'a'}]}),profile:async()=>({profile:{name:'Backup Agent'}}),config:async()=>({config:{models:{chat:{id:'chat',provider:'deepseek'}}}})};
    const src=await mount(sourceCtx),password='roundtrip-test-password-123456',domains=['providers','agents','skills','schedules'];
    const exp=await src('export',{password,domains,includeKeys:['deepseek'],hostHome:sourceHome});
    assert.equal(exp.ok,true,JSON.stringify(exp));assert.equal(exp.snapshot.domains.agents,1);assert.equal(exp.snapshot.domains.skills,1);assert.equal(exp.snapshot.domains.providers,1);assert.equal(exp.snapshot.domains.schedules,1);
    for(const source of ['offline','cloud']){
      const hostHome=join(root,'target-'+source),dataDir=join(root,'app-'+source);
      await mkdir(hostHome,{recursive:true});await mkdir(dataDir,{recursive:true});
      const old={catalogVersion:2,providers:{deepseek:{api:'openai-completions',base_url:'https://old.example',api_key:'old-local-key',models:[{id:'chat',maxTokens:1000,temperature:0.9,hostOnly:true},{id:'local-only',maxTokens:100}]},local:{models:['keep'],base_url:'https://local.example',api:'openai-completions'}}};
      await writeFile(join(hostHome,'provider-catalog.json'),JSON.stringify(old));
      await writeFile(join(hostHome,'studios.json'),JSON.stringify({schemaVersion:1,defaultStudioId:'studio-target',studios:[{studioId:'studio-target'}]}));
      let fetches=0;const ctx=createRealWorkerCtx(dataDir);
      ctx.agents={list:async()=>({agents:[]}),profile:async()=>({profile:{}}),config:async()=>({config:{}})};
      const gh=mockIndexedGithub();gh.seedEnvelope(exp.envelope,'sha-backup');
      ctx.network={fetch:async(url,opt)=>{fetches++;assert.notEqual(opt.method,'PUT');return gh.fetch(url,opt);}};
      const rpc=await mount(ctx);
      const loaded=source==='offline'?await rpc('restore.inventory',{password,envelope:exp.envelope,hostHome}):await rpc('restore.cloud',{password,repo:'owner/sync-repo',token:'test-token-123456789',hostHome});
      assert.equal(loaded.ok,true,JSON.stringify(loaded));
      const preview=await rpc('restore.preview',{source,password,envelope:source==='offline'?exp.envelope:loaded.envelope,mode:'remote',domains,hostHome});
      assert.equal(preview.ok,true,JSON.stringify(preview));assert.equal(preview.hostCompatible,true,JSON.stringify(preview));
      const result=await rpc('restore.commit',{planId:preview.planId,decisions:{}});
      assert.equal(result.ok,true,JSON.stringify(result));assert.equal(result.report.restartRecommended,true);
      const restored=JSON.parse(await readFile(join(hostHome,'provider-catalog.json'),'utf8'));
      assert.equal(restored.providers.deepseek.api_key,'sk-fixture-ordinary');assert.deepEqual(restored.providers.deepseek.headers,{'X-Client':'source'});
      const chat=restored.providers.deepseek.models.find(m=>m.id==='chat');assert.equal(chat.maxTokens,8192);assert.equal(chat.temperature,undefined);assert.equal(chat.hostOnly,true);
      assert(restored.providers.deepseek.models.some(m=>m.id==='local-only'));assert(restored.providers.local);
      assert.equal(await readFile(join(hostHome,'agents','a','config.yaml'),'utf8'),yaml);assert.equal(await readFile(join(hostHome,'agents','a','AGENTS.md'),'utf8'),'backup instructions');
      assert.deepEqual(await readFile(join(hostHome,'agents','a','avatars','avatar.png')),png);assert.equal(await readFile(join(hostHome,'skills','demo','SKILL.md'),'utf8'),'# backup skill');
      if(source==='offline')assert.equal(fetches,0);
      const scheduleRel='studios/studio-target/desk/cron-jobs.json';
      const jobs=JSON.parse(await readFile(join(hostHome,scheduleRel),'utf8'));
      assert.equal(result.report.applied.schedules,1);assert.equal(jobs.jobs.length,1);assert.equal(jobs.jobs[0].prompt,'write report');assert.equal(jobs.jobs[0].studioId,'studio-target');assert.equal(jobs.jobs[0].actorAgentId,'a');assert.equal(jobs.jobs[0].enabled,false);assert.equal(jobs.jobs[0].executionContext,null);assert.equal(jobs.jobs[0].lastRunAt,null);
      const before=await createEncryptedBackupStore(dataDir).load(result.report.backupId);assert(before.absentPaths.includes('agents/a/config.yaml'));assert(before.absentPaths.includes(scheduleRel));
      await restoreFromEncryptedBackup({ctx,dataDir,hostHome,backupId:result.report.backupId});
      assert.deepEqual(JSON.parse(await readFile(join(hostHome,'provider-catalog.json'),'utf8')),old);
      await assert.rejects(readFile(join(hostHome,'agents','a','config.yaml')),/ENOENT/);
      await assert.rejects(readFile(join(hostHome,scheduleRel)),/ENOENT/);
    }
  }finally{await rm(root,{recursive:true,force:true});}
});
test('backup with missing agent config reports the unrestorable item rather than successful empty restore',()=>{
  const local={version:2,domainStatus:{agents:'complete'},agents:[]},backup={...local,agents:[{id:'missing',profile:{name:'Missing'},files:{'AGENTS.md':'prompt'}}]};
  const plan=planFileRestore(local,backup,{domains:['agents']});
  assert.equal(plan.target.agents.length,0);assert.equal(plan.nativeBlocked[0].entityId,'missing');assert.match(plan.nativeBlocked[0].reason,/config.yaml/);
});


test('protected agent config is excluded from collection and cannot be overwritten or imported', async()=>{
  const root=await mkdtemp(join(tmpdir(),'hanako-agent-local-credential-'));
  try {
    const hostHome=join(root,'host'),dataDir=join(root,'app-data');
    await mkdir(join(hostHome,'agents','a'),{recursive:true});await mkdir(dataDir,{recursive:true});
    await writeFile(join(hostHome,'provider-catalog.json'),JSON.stringify({catalogVersion:2,providers:{}}));
    const config=join(hostHome,'agents','a','config.yaml');
    const protectedYaml='agent:\n  name: Local\n  auth: HANA-SECRET-1.fixture-only\n';
    const portable='agent:\n  name: Portable\n';
    await writeFile(config,protectedYaml);
    await writeFile(join(hostHome,'agents','a','AGENTS.md'),'safe prompt');
    const ctx=createRealWorkerCtx(dataDir);
    const col=await runRuntimeCollect(ctx,{hostHome,domains:['agents']});
    assert.equal(col.domainStatus.agents,'partial');
    assert.equal(col.agents[0].files['config.yaml'],undefined);
    assert.equal(col.agents[0].files['AGENTS.md'],'safe prompt');
    assert.equal(col.agents[0].portableFileScope,undefined);
    assert(!JSON.stringify(col).includes('fixture-only'));
    const applyConfig=text=>runRuntimeApply(ctx,{hostHome,domains:['agents'],snapshot:{agents:[{id:'a',files:{'config.yaml':text}}]},reason:'restore-remote'});
    await assert.rejects(applyConfig(portable),/本机凭据/);
    assert.equal(await readFile(config,'utf8'),protectedYaml);
    await writeFile(config,portable);
    await assert.rejects(applyConfig(protectedYaml),/本机凭据/);
    assert.equal(await readFile(config,'utf8'),portable);
  } finally {await rm(root,{recursive:true,force:true});}
});


test('explicit settings restore writes verified user files, preserves target-only preferences and supports rollback',async()=>{
  const root=await mkdtemp(join(tmpdir(),'hanako-settings-restore-'));
  try {
    const hostHome=join(root,'host'),dataDir=join(root,'app-data');
    await mkdir(join(hostHome,'user'),{recursive:true});await mkdir(dataDir,{recursive:true});
    await writeFile(join(hostHome,'provider-catalog.json'),JSON.stringify({catalogVersion:2,providers:{}}));
    const prefs=join(hostHome,'user','preferences.json'),md=join(hostHome,'user','user.md');
    const old={locale:'en',appearance:{color:'blue',localOnly:true},workspace_ui_state:{mountId:'local'},hostSecret:'local-fixture'};
    await writeFile(prefs,JSON.stringify(old));await writeFile(md,'old profile');
    const ctx=createRealWorkerCtx(dataDir);
    const col=await runRuntimeCollect(ctx,{hostHome,domains:['settings']});
    const snapshot={settings:{'preferences.json':{format:'json',data:{locale:'zh-CN',appearance:{color:'red'},workspace_ui_state:{mountId:'remote'}}},'user.md':{format:'text',content:'restored profile'}}};
    const res=await runRuntimeApply(ctx,{hostHome,domains:['settings'],snapshot,reason:'restore-remote',expectedHashes:col.fileHashes});
    assert.equal(res.state,'PENDING_RESTART');assert.equal(res.restartRequired,true);
    assert.deepEqual(JSON.parse(await readFile(prefs,'utf8')),{...old,locale:'zh-CN',appearance:{color:'red',localOnly:true}});
    assert.equal(await readFile(md,'utf8'),'restored profile');
    await runRuntimeRollback(ctx,{hostHome,backupId:res.backupId});
    assert.deepEqual(JSON.parse(await readFile(prefs,'utf8')),old);
    assert.equal(await readFile(md,'utf8'),'old profile');
  } finally {await rm(root,{recursive:true,force:true});}
});


test('media models round-trip through catalog collection and restore without copying credential lanes',async()=>{
  const root=await mkdtemp(join(tmpdir(),'hanako-media-models-'));
  try{
    const source=join(root,'source'),target=join(root,'target'),dataDir=join(root,'app-data');
    for(const path of [source,target,dataDir])await mkdir(path,{recursive:true});
    const catalog=(providers)=>({catalogVersion:2,providers});
    const sourceProvider={base_url:'https://example.test/v1',api:'openai-completions',models:['chat'],media:{
      image_generation:{models:[{id:'image',displayName:'Image',protocolId:'openai-images',apiKey:'sk-fixture-not-portable',unknown:'omit'}],credentialLanes:[{secret:'omit'}]},
      video_generation:{models:['video']},
      speechGeneration:{models:[{id:'tts',protocolId:'speech'}]},
      speech_recognition:{models:['asr']}
    }};
    await writeFile(join(source,'provider-catalog.json'),JSON.stringify(catalog({demo:sourceProvider})));
    const old=catalog({demo:{base_url:'https://example.test/v1',api:'openai-completions',models:['chat'],media:{image_generation:{models:[{id:'image',displayName:'Old',localOnly:'keep'},{id:'local-model'}],localOption:'keep'}}}});
    await writeFile(join(target,'provider-catalog.json'),JSON.stringify(old));
    const ctx=createRealWorkerCtx(dataDir);
    const col=await runRuntimeCollect(ctx,{hostHome:source,domains:['providers']});
    const p=col.providers[0];
    assert.equal(p.extra.media.image_generation.models[0].displayName,'Image');
    assert.equal(p.extra.media.image_generation.models[0].apiKey,undefined);
    assert.equal(p.extra.media.image_generation.credentialLanes,undefined);
    assert(!JSON.stringify(p.extra.media).includes('omit'));
    const res=await runRuntimeApply(ctx,{hostHome:target,domains:['providers'],snapshot:{version:2,domainStatus:{providers:'complete'},providers:[p]},reason:'restore-remote',restoreDefaults:true});
    const next=JSON.parse(await readFile(join(target,'provider-catalog.json'),'utf8'));
    assert.equal(res.restartRequired,true);
    assert.deepEqual(next.providers.demo.media.image_generation.models,[{id:'image',displayName:'Image',localOnly:'keep',protocolId:'openai-images'},{id:'local-model'}]);
    assert.equal(next.providers.demo.media.image_generation.localOption,'keep');
    assert.deepEqual(next.providers.demo.media.video_generation.models,['video']);
    assert.equal(next.providers.demo.media.speech_generation.models[0].id,'tts');
    assert.deepEqual(next.providers.demo.media.speech_recognition.models,['asr']);
    await runRuntimeRollback(ctx,{hostHome:target,backupId:res.backupId});
    assert.deepEqual(JSON.parse(await readFile(join(target,'provider-catalog.json'),'utf8')),old);
  }finally{await rm(root,{recursive:true,force:true});}
});


test('MCP explicit restore preserves target auth and approval, disables new connectors, skips changed endpoints',async()=>{
  const root=await mkdtemp(join(tmpdir(),'hanako-mcp-'));
  try{
    const hostHome=join(root,'host'),dataDir=join(root,'app-data');
    await mkdir(join(hostHome,'plugin-data','mcp'),{recursive:true});await mkdir(dataDir,{recursive:true});
    await writeFile(join(hostHome,'provider-catalog.json'),JSON.stringify({catalogVersion:2,providers:{}}));
    const path=join(hostHome,'plugin-data','mcp','config.json');
    const old={mcp:{enabled:true,connectors:[{id:'same',transport:'remote',url:'https://example.test/mcp',name:'Old',authorizationToken:'target-secret',enabled:true},{id:'other',transport:'remote',url:'https://local.test/mcp',authorizationToken:'local-only'}]}};
    await writeFile(path,JSON.stringify(old));
    const ctx=createRealWorkerCtx(dataDir);
    const col=await runRuntimeCollect(ctx,{hostHome,domains:['settings']});
    assert(!JSON.stringify(col.settings).includes('target-secret'));
    const snapshot={settings:{'mcp-connectors.json':{format:'json',data:{connectors:[{id:'same',transport:'remote',url:'https://example.test/mcp',name:'New'},{id:'other',transport:'remote',url:'https://foreign.test/mcp'},{id:'new',transport:'remote',url:'https://new.test/mcp',enabled:true,authorizationToken:'source-token'}]}}}};
    const res=await runRuntimeApply(ctx,{hostHome,domains:['settings'],snapshot,reason:'restore-remote',expectedHashes:col.fileHashes});
    const next=JSON.parse(await readFile(path,'utf8'));
    assert.equal(res.restartRequired,true);
    assert.equal(next.mcp.connectors[0].name,'New');
    assert.equal(next.mcp.connectors[0].authorizationToken,'target-secret');
    assert.equal(next.mcp.connectors[1].url,'https://local.test/mcp');
    assert.equal(next.mcp.connectors[2].enabled,false);
    assert.equal(next.mcp.connectors[2].authorizationToken,undefined);
    await runRuntimeRollback(ctx,{hostHome,backupId:res.backupId});
    assert.deepEqual(JSON.parse(await readFile(path,'utf8')),old);
  }finally{await rm(root,{recursive:true,force:true});}
});

test('registered role files and images restore with rollback; unregistered role and missing extension report installation required',async()=>{
  const root=await mkdtemp(join(tmpdir(),'hanako-roles-'));
  try{
    const hostHome=join(root,'host'),dataDir=join(root,'app-data');
    await mkdir(join(hostHome,'roles','role-a'),{recursive:true});await mkdir(join(hostHome,'extensions'),{recursive:true});await mkdir(dataDir,{recursive:true});
    await writeFile(join(hostHome,'provider-catalog.json'),JSON.stringify({catalogVersion:2,providers:{}}));
    await writeFile(join(hostHome,'extensions','studio-local-installs.json'),JSON.stringify({schemaVersion:1,records:[{id:'role-a',kind:'role',version:'1',ref:'role:role-a'}]}));
    const path=join(hostHome,'roles','role-a','prompt.md');await writeFile(path,'old');
    const ctx=createRealWorkerCtx(dataDir);
    const col=await runRuntimeCollect(ctx,{hostHome,domains:['roles']});
    assert.equal(col.roles[0].files['prompt.md'],'old');
    const snapshot={roles:[{id:'role-a',installation:col.roles[0].installation,files:{'prompt.md':'restored'},images:{'avatar.png':'iVBORw0KGgo='}},{id:'not-installed',files:{'prompt.md':'not written'}}],extensions:[{id:'missing-app',kind:'app',version:'1'}]};
    const res=await runRuntimeApply(ctx,{hostHome,domains:['roles','extensions'],snapshot,reason:'restore-remote',expectedHashes:col.fileHashes});
    assert.equal(res.restartRequired,true);
    assert.equal(await readFile(path,'utf8'),'restored');
    assert.equal((await readFile(join(hostHome,'roles','role-a','avatar.png'))).toString('base64'),'iVBORw0KGgo=');
    assert(res.skipped.some(x=>x.id==='not-installed'));assert(res.skipped.some(x=>x.id==='missing-app'));
    await runRuntimeRollback(ctx,{hostHome,backupId:res.backupId});
    assert.equal(await readFile(path,'utf8'),'old');
  }finally{await rm(root,{recursive:true,force:true});}
});


test('extension recovery only disables matching local installation, preserves approval, and rolls back',async()=>{
  const root=await mkdtemp(join(tmpdir(),'hanako-extension-disable-'));
  try{
    const hostHome=join(root,'host'),dataDir=join(root,'app-data');
    await mkdir(join(hostHome,'extensions'),{recursive:true});await mkdir(dataDir,{recursive:true});
    await writeFile(join(hostHome,'provider-catalog.json'),JSON.stringify({catalogVersion:2,providers:{}}));
    const path=join(hostHome,'extensions','installs.json');
    const old={schemaVersion:1,records:[{id:'app-a',kind:'app',version:'1',ref:'app:app-a',hostEnabled:true,approval:{local:true},location:'target-only'},{id:'app-b',kind:'app',version:'1',ref:'app:app-b',hostEnabled:false,approval:{local:false}}]};
    await writeFile(path,JSON.stringify(old));
    const ctx=createRealWorkerCtx(dataDir);
    const snapshot={extensions:[{id:'app-a',kind:'app',version:'1',ref:'app:app-a',hostEnabled:false,installScope:'device',approval:{foreign:true},location:'foreign'},{id:'app-b',kind:'app',version:'1',ref:'app:app-b',hostEnabled:true,installScope:'device'}]};
    const res=await runRuntimeApply(ctx,{hostHome,domains:['extensions'],snapshot,reason:'restore-remote'});
    const next=JSON.parse(await readFile(path,'utf8'));
    assert.deepEqual(next,{...old,records:[{...old.records[0],hostEnabled:false},old.records[1]]});
    assert(res.skipped.some(x=>x.id==='app-b'));assert.equal(res.restartRequired,true);
    await runRuntimeRollback(ctx,{hostHome,backupId:res.backupId});
    assert.deepEqual(JSON.parse(await readFile(path,'utf8')),old);
  }finally{await rm(root,{recursive:true,force:true});}
});


test('installed v2 extension portable settings restore global and agent KV, preserve target secrets and unknown state, rollback',async()=>{
  const root=await mkdtemp(join(tmpdir(),'hana-ext-config-'));
  try{
    const hostHome=join(root,'host'),dataDir=join(root,'sync'),app=join(hostHome,'apps','demo'),storage=join(hostHome,'app-data','demo','storage');
    await mkdir(join(hostHome,'extensions'),{recursive:true});await mkdir(app,{recursive:true});await mkdir(storage,{recursive:true});await mkdir(dataDir);
    await mkdir(join(hostHome,'agents','a'),{recursive:true});
    await writeFile(join(hostHome,'agents','a','config.yaml'),'visibility: public\n');
    await writeFile(join(hostHome,'provider-catalog.json'),JSON.stringify({catalogVersion:2,providers:{}}));
    await writeFile(join(hostHome,'extensions','installs.json'),JSON.stringify({records:[{id:'demo',kind:'app',version:'1',ref:'app:demo',approval:{local:true}}]}));
    await writeFile(join(app,'manifest.json'),JSON.stringify({manifestVersion:2,id:'demo',version:'1',contributes:{settings:[{fields:[{key:'refreshInterval',type:'number'},{key:'apiKey',type:'string',sensitive:true}]}]}}));
    const global=join(storage,'global.json'),agent=join(storage,'agent-a.json');
    const before={settings:{theme:'old',token:'device-secret',localPath:'/local/path'},refreshInterval:60,runtimeState:{active:true}};
    await writeFile(global,JSON.stringify(before));await writeFile(agent,JSON.stringify({preferences:{locale:'en'}}));
    const ctx=createRealWorkerCtx(dataDir),col=await runRuntimeCollect(ctx,{hostHome,domains:['extensions']});
    const record=col.extensions[0];assert.equal(record.userConfig.status,'partial');
    assert(!JSON.stringify(record).includes('device-secret'));assert(!JSON.stringify(record).includes('/local/path'));assert(!JSON.stringify(record).includes('runtimeState'));
    assert.equal(record.userConfig.stores.length,2);
    const backup={...record,userConfig:{version:1,status:'complete',stores:[{scope:'global',values:{settings:{theme:'new',token:'foreign'},refreshInterval:30}},{scope:'agent',agentId:'a',values:{preferences:{locale:'zh'}}}]}};
    // Malicious input containing a secret is skipped, without overriding target secret.
    const tamper=await runRuntimeApply(ctx,{hostHome,domains:['extensions'],snapshot:{extensions:[backup]},reason:'restore-remote',expectedHashes:col.fileHashes});
    assert.equal(JSON.parse(await readFile(global,'utf8')).settings.token,'device-secret');
    assert.equal(JSON.parse(await readFile(global,'utf8')).refreshInterval,30);
    assert.equal(JSON.parse(await readFile(agent,'utf8')).preferences.locale,'zh');
    assert.equal(tamper.restoredExtensionIds.length,1);
    await runRuntimeRollback(ctx,{hostHome,backupId:tamper.backupId});
    assert.deepEqual(JSON.parse(await readFile(global,'utf8')),before);
    const safe={...backup,userConfig:{version:1,status:'complete',stores:[{scope:'global',values:{settings:{theme:'new'},refreshInterval:25}}]}};
    const applied=await runRuntimeApply(ctx,{hostHome,domains:['extensions'],snapshot:{extensions:[safe]},reason:'restore-remote'});
    assert.deepEqual(JSON.parse(await readFile(global,'utf8')),{...before,settings:{...before.settings,theme:'new'},refreshInterval:25});
    await runRuntimeRollback(ctx,{hostHome,backupId:applied.backupId});
    const mismatch=await runRuntimeApply(ctx,{hostHome,domains:['extensions'],snapshot:{extensions:[{...safe,version:'2'}]},reason:'restore-remote'});
    assert.equal(mismatch.writtenFiles.length,0);assert(mismatch.skipped.some(x=>x.id==='demo'));
  }finally{await rm(root,{recursive:true,force:true});}
});


test('MCP portable keys are separately selected, same destination only, launch settings restored disabled and rollback verified',async()=>{
  const root=await mkdtemp(join(tmpdir(),'hana-mcp-keys-'));
  try{
    const hostHome=join(root,'host'),dataDir=join(root,'sync');
    await mkdir(join(hostHome,'plugin-data','mcp'),{recursive:true});await mkdir(dataDir);
    await writeFile(join(hostHome,'provider-catalog.json'),JSON.stringify({catalogVersion:2,providers:{}}));
    const path=join(hostHome,'plugin-data','mcp','config.json'),ctx=createRealWorkerCtx(dataDir);
    const source={mcp:{connectors:[{id:'remote',transport:'remote',url:'https://example.test/mcp',headers:{'X-API-Key':'sk-source-ordinary-key-123456','X-Client':'source'},enabled:true},{id:'stdio',transport:'stdio',command:'npx',args:['-y','server'],env:{SERVICE_API_KEY:'source-ordinary',LOG_LEVEL:'debug',CUSTOM_SETTING:'yes',PATH:'/local/path'},enabled:true},{id:'oauth',transport:'remote',url:'https://oauth.test/mcp',apiKey:'device-key',authType:'oauth',accessToken:'device-oauth'}]}};
    await writeFile(path,JSON.stringify(source));
    const noKeys=await runRuntimeCollect(ctx,{hostHome,domains:['settings']});
    assert.equal(noKeys.settings['mcp-credentials.json'],undefined);
    assert(!JSON.stringify(noKeys.settings).includes('source-ordinary'));
    assert.equal(noKeys.domainMeta.settings.mcpKeyCount,2);
    const backup=await runRuntimeCollect(ctx,{hostHome,domains:['settings'],includeKeys:['@mcp-api-keys']});
    assert.equal(backup.settings['mcp-credentials.json'].data.connectors.length,2);
    assert(!JSON.stringify(backup.settings).includes('device-oauth'));
    const target={mcp:{connectors:[{id:'remote',transport:'remote',url:'https://example.test/mcp',headers:{'x-api-key':'target-ordinary','X-Client':'old'},enabled:true},{id:'stdio',transport:'stdio',command:'npx',args:['-y','old-server'],env:{SERVICE_API_KEY:'target-ordinary',LOG_LEVEL:'warn',PATH:'/target'},enabled:true},{id:'oauth',transport:'remote',url:'https://oauth.test/mcp',authType:'oauth',accessToken:'target-oauth'}]}};
    await writeFile(path,JSON.stringify(target));
    const result=await runRuntimeApply(ctx,{hostHome,domains:['settings'],snapshot:{settings:backup.settings},reason:'restore-remote',includeKeys:true});
    const next=JSON.parse(await readFile(path,'utf8')).mcp.connectors;
    assert.equal(next[0].headers['x-api-key'],'sk-source-ordinary-key-123456');assert.equal(next[0].headers['X-Client'],'source');assert.equal(next[0].enabled,false);
    assert.deepEqual(next[1].args,['-y','server']);assert.equal(next[1].env.CUSTOM_SETTING,'yes');assert.equal(next[1].env.PATH,'/target');assert.equal(next[1].env.SERVICE_API_KEY,'source-ordinary');assert.equal(next[1].enabled,false);
    assert.equal(next[2].accessToken,'target-oauth');assert.equal(next[2].apiKey,undefined);
    await runRuntimeRollback(ctx,{hostHome,backupId:result.backupId});
    assert.deepEqual(JSON.parse(await readFile(path,'utf8')),target);
    const without=await runRuntimeApply(ctx,{hostHome,domains:['settings'],snapshot:{settings:backup.settings},reason:'restore-remote',includeKeys:false});
    assert.equal(JSON.parse(await readFile(path,'utf8')).mcp.connectors[0].headers['x-api-key'],'target-ordinary');
    await runRuntimeRollback(ctx,{hostHome,backupId:without.backupId});
    const changedTarget=structuredClone(target);changedTarget.mcp.connectors[0].url='https://different.test/mcp';
    await writeFile(path,JSON.stringify(changedTarget));
    const mismatch=await runRuntimeApply(ctx,{hostHome,domains:['settings'],snapshot:{settings:backup.settings},reason:'restore-remote',includeKeys:true});
    assert.equal(JSON.parse(await readFile(path,'utf8')).mcp.connectors[0].headers['x-api-key'],'target-ordinary');assert(mismatch.skipped.some(x=>x.id==='remote'));
  }finally{await rm(root,{recursive:true,force:true});}
});


test('role inventory ignores installer metadata; partial resources retain prior same-version backup and mismatched versions are not overwritten',async()=>{
  const root=await mkdtemp(join(tmpdir(),'hana-role-version-'));
  try{
    const hostHome=join(root,'host'),dataDir=join(root,'sync'),dir=join(hostHome,'roles','role-a');
    await mkdir(dir,{recursive:true});await mkdir(join(hostHome,'extensions'),{recursive:true});await mkdir(dataDir);
    await writeFile(join(hostHome,'provider-catalog.json'),JSON.stringify({catalogVersion:2,providers:{}}));
    await writeFile(join(hostHome,'extensions','studio-local-installs.json'),JSON.stringify({records:[{id:'role-a',kind:'role',version:'1',ref:'role:role-a'}]}));
    const path=join(dir,'prompt.md');await writeFile(path,'original');await writeFile(join(dir,'.entry.json'),JSON.stringify({approval:true}));
    const ctx=createRealWorkerCtx(dataDir);
    const col=await runRuntimeCollect(ctx,{hostHome,domains:['roles']});
    assert.equal(col.domainStatus.roles,'complete');assert.equal(col.roles[0].resourceStatus,'complete');assert.equal(col.roles[0].files['.entry.json'],undefined);
    await writeFile(join(dir,'unknown.bin'),Buffer.from([0,1,2]));
    const incomplete=await runRuntimeCollect(ctx,{hostHome,domains:['roles']});
    assert.equal(incomplete.domainStatus.roles,'complete');assert.equal(incomplete.roles[0].resourceStatus,'partial');
    const {replaceSelectedDomains}=await import('../lib/merge.js');
    const local={version:2,scope:['roles'],domainStatus:{roles:'complete'},providers:[],roles:incomplete.roles};
    const remote={...local,roles:[{...col.roles[0],files:{...col.roles[0].files,'prior.md':'keep'}}]};
    const replaced=replaceSelectedDomains(local,remote,['roles']);
    assert.equal(replaced.snapshot.roles[0].files['prior.md'],'keep');
    const wrong={roles:[{...col.roles[0],installation:{...col.roles[0].installation,version:'2'},files:{'prompt.md':'different'}}]};
    const skipped=await runRuntimeApply(ctx,{hostHome,domains:['roles'],snapshot:wrong,reason:'restore-remote'});
    assert.equal(await readFile(path,'utf8'),'original');assert.equal(skipped.writtenFiles.length,0);
    assert(skipped.skipped.some(x=>x.id==='role-a'));
  }finally{await rm(root,{recursive:true,force:true});}
});


test('registered Studio role resources restore and roll back without serializing Studio IDs',async()=>{
  const root=await mkdtemp(join(tmpdir(),'hana-studio-role-'));
  try{
    const hostHome=join(root,'host'),dataDir=join(root,'sync'),studio=join(hostHome,'studios','studio-local'),dir=join(studio,'roles','role-a');
    await mkdir(dir,{recursive:true});await mkdir(join(studio,'extensions'),{recursive:true});await mkdir(dataDir);
    await writeFile(join(hostHome,'provider-catalog.json'),JSON.stringify({catalogVersion:2,providers:{}}));
    await writeFile(join(studio,'extensions','studio-local-installs.json'),JSON.stringify({records:[{id:'role-a',kind:'role',version:'1',ref:'role:role-a'}]}));
    const path=join(dir,'prompt.md');await writeFile(path,'old');
    const ctx=createRealWorkerCtx(dataDir),col=await runRuntimeCollect(ctx,{hostHome,domains:['roles']});
    assert.equal(col.domainStatus.roles,'complete');assert.equal(col.roles.length,1);assert.equal(col.roles[0].files['prompt.md'],'old');assert(!JSON.stringify(col.roles).includes('studios/studio-local'));
    const snap={roles:[{...col.roles[0],files:{'prompt.md':'new'}}]};
    const result=await runRuntimeApply(ctx,{hostHome,domains:['roles'],snapshot:snap,reason:'restore-remote',expectedHashes:col.fileHashes});
    assert.equal(await readFile(path,'utf8'),'new');
    await runRuntimeRollback(ctx,{hostHome,backupId:result.backupId});
    assert.equal(await readFile(path,'utf8'),'old');
  }finally{await rm(root,{recursive:true,force:true});}
});

test('MCP normalized host placeholders permit ordinary key backup and fresh machine restoration stays disabled',async()=>{
  const root=await mkdtemp(join(tmpdir(),'hana-mcp-fresh-'));
  try{
    const hostHome=join(root,'host'),dataDir=join(root,'sync'),path=join(hostHome,'plugin-data','mcp','config.json');
    await mkdir(join(hostHome,'plugin-data','mcp'),{recursive:true});await mkdir(dataDir);
    await writeFile(join(hostHome,'provider-catalog.json'),JSON.stringify({catalogVersion:2,providers:{}}));
    const ctx=createRealWorkerCtx(dataDir);
    const normalized={mcp:{enabled:true,deferEnabled:false,deferThreshold:24,connectors:[
      {id:'remote',transport:'remote',url:'https://example.test/mcp',authType:'none',authorizationToken:'',oauthClientId:'',oauthClientSecret:'',oauth:{accessToken:'',refreshToken:'',tokenType:'',expiresAt:0},headers:{'X-API-Key':'test-normalized-ordinary-key','X-Client':'portable'},enabled:true},
      {id:'stdio',transport:'stdio',command:'npx',args:['-y','example-server'],env:{SERVICE_API_KEY:'test-stdio-ordinary',LOG_LEVEL:'debug'},authType:'none',oauth:{},authorizationToken:'',enabled:true},
      {id:'oauth',transport:'remote',url:'https://oauth.test/mcp',authType:'oauth',oauth:{accessToken:'test-local-oauth-only'},enabled:false}
    ]}};
    await writeFile(path,JSON.stringify(normalized));
    const backup=await runRuntimeCollect(ctx,{hostHome,domains:['settings'],includeKeys:['@mcp-api-keys']});
    assert.equal(backup.settings['mcp-credentials.json'].data.connectors.length,2);
    assert.equal(backup.settings['mcp-connectors.json'].coverage,'partial');
    assert.deepEqual(backup.settings['mcp-connectors.json'].data.options,{enabled:true,deferEnabled:false,deferThreshold:24});
    assert(!JSON.stringify(backup.settings).includes('test-local-oauth-only'));
    await rm(path);
    const res=await runRuntimeApply(ctx,{hostHome,domains:['settings'],snapshot:{settings:backup.settings},reason:'restore-remote',includeKeys:true,expectedAbsent:[ 'plugin-data/mcp/config.json' ]});
    const next=JSON.parse(await readFile(path,'utf8')).mcp;
    assert.equal(next.enabled,false);assert.equal(next.deferEnabled,false);assert.equal(next.deferThreshold,24);
    assert.ok(next.connectors.every(x=>x.enabled===false));assert.equal(next.connectors[0].headers['X-API-Key'],'test-normalized-ordinary-key');assert.equal(next.connectors[1].env.SERVICE_API_KEY,'test-stdio-ordinary');
    assert.equal(next.connectors[2].oauth,undefined);assert(res.restartRequired);
    await runRuntimeRollback(ctx,{hostHome,backupId:res.backupId});await assert.rejects(readFile(path),{code:'ENOENT'});
  }finally{await rm(root,{recursive:true,force:true});}
});

test('session restore writes verified native JSONL tree, skips non-tail branch and rolls back new file',async()=>{
  const work=await mkdtemp(join(tmpdir(),'hs-session-native-')),hostHome=join(work,'host'),dataDir=join(work,'app-data');
  try{
    await mkdir(join(hostHome,'agents','a'),{recursive:true});await mkdir(dataDir,{recursive:true});
    const ctx={...createRealWorkerCtx(dataDir),agents:{list:async()=>({agents:[{id:'a',visibility:'user'}]})}};
    const row={id:'session-1',meta:{agentId:'a',syncEntryFormat:'session:entries',leafId:'b'},messages:[
      {id:'a',type:'message',parentId:null,timestamp:'2026-12-15T00:00:00Z',message:{role:'user',content:'hi'}},
      {id:'b',type:'message',parentId:'a',timestamp:'2026-12-16T00:00:00Z',message:{role:'assistant',content:'reply'}}],files:{}};
    const snapshot={sessions:[row,{...row,id:'session-2',meta:{...row.meta,leafId:'a'}}]};
    const r=await runRuntimeApply(ctx,{hostHome,domains:['sessions'],snapshot,reason:'restore-remote'});
    assert.deepEqual(r.restoredSessionIds,['session-1']);assert.equal(r.skipped.length,1);
    const file=r.writtenFiles[0],entries=(await readFile(join(hostHome,file),'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(entries[0].type,'session');assert.deepEqual(entries.slice(1),row.messages);
    const again=await runRuntimeApply(ctx,{hostHome,domains:['sessions'],snapshot,reason:'restore-remote'});assert.equal(again.writtenFiles.length,0);
    await runRuntimeRollback(ctx,{hostHome,backupId:r.backupId});await assert.rejects(readFile(join(hostHome,file)),{code:'ENOENT'});
  }finally{await rm(work,{recursive:true,force:true});}
});
