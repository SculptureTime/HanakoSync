import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp,mkdir,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {collect} from '../lib/core.js';
import {detectRuntimeCapability,runRuntimeProbe,runRuntimeCollect} from '../lib/runtime-runner.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// 用真实 Node.js 子进程模拟官方 ctx.runtime（严格按 1.6.60-beta 宿主契约校验参数与生命周期）
function createMockManagedRuntime(opts = {}) {
  const jobs = new Map();
  let seq = 0;
  let stopCalls = 0;
  return {
    get stopCalls() {
      return stopCalls;
    },
    runtime: {
      async start(spec) {
        if (opts.denyError) {
          throw opts.denyError;
        }
        assert.equal(spec.runtime, 'node');
        assert.equal(spec.profile, 'local-machine');
        assert.equal(spec.network, 'external');
        assert.equal(spec.readRoots, undefined);
        assert.equal(spec.writeRoots, undefined);
        const runtimeId = 'rt-' + (++seq);
        const entryPath = resolve(ROOT, spec.entry);
        const child = spawn(process.execPath, [entryPath, ...(spec.args || [])], {cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe']});
        const rec = {
          runtimeId,
          state: 'ready',
          runtime: 'node',
          profile: spec.profile,
          enforcement: 'none',
          backend: 'win32-job',
          network: spec.network,
          exitCode: undefined,
          child,
        };
        child.on('exit', (code, signal) => {
          if (rec.state === 'stopping') {
            rec.state = 'stopped';
          } else {
            rec.state = code === 0 ? 'exited' : 'failed';
          }
          rec.exitCode = code ?? undefined;
          rec.signal = signal ?? undefined;
        });
        jobs.set(runtimeId, rec);
        return {runtimeId, state: rec.state, profile: rec.profile, enforcement: rec.enforcement, backend: rec.backend};
      },
      async get(runtimeId) {
        const rec = jobs.get(runtimeId);
        if (!rec) {
          return null;
        }
        return {
          runtimeId: rec.runtimeId,
          state: rec.state,
          exitCode: rec.exitCode,
          signal: rec.signal,
          profile: rec.profile,
          enforcement: rec.enforcement,
          backend: rec.backend,
        };
      },
      async stop(runtimeId) {
        stopCalls++;
        const rec = jobs.get(runtimeId);
        if (!rec) {
          return null;
        }
        rec.state = 'stopping';
        try {
          rec.child.kill();
        } catch {
          // 忽略已退出进程
        }
        rec.state = 'stopped';
        return {runtimeId, state: 'stopped'};
      },
      async list() {
        return [...jobs.values()].map((r) => ({runtimeId: r.runtimeId, state: r.state}));
      },
    },
  };
}

test('P0-1: runtime probe validates JSON/YAML/Markdown/CJK path/PNG atomic write and readonly host catalog header', async () => {
  const work = await mkdtemp(join(tmpdir(), 'hanako-p0-'));
  const dataDir = join(work, 'app-data');
  const fakeHostHome = join(work, 'fake-hanako');
  const probeDir = join(work, 'isolated-probe');
  await mkdir(dataDir, {recursive: true});
  await mkdir(fakeHostHome, {recursive: true});
  await writeFile(join(fakeHostHome, 'provider-catalog.json'), JSON.stringify({
    catalogVersion: 2,
    providers: {
      deepseek: {base_url: 'https://api.deepseek.com', api_key: 'sk-must-not-leak', api: 'openai-completions', models: ['deepseek-chat']},
    },
  }, null, 2), 'utf8');

  try {
    const mock = createMockManagedRuntime();
    const ctx = {dataDir, runtime: mock.runtime};
    const cap = await detectRuntimeCapability(ctx, {
      'app/runtime.execute': true,
      'app/runtime.local-machine': true,
      'app/runtime.network': true,
    });
    assert.equal(cap.available, true);
    assert.equal(cap.state, 'ready');

    const res = await runRuntimeProbe(ctx, {probeDir, hostHome: fakeHostHome});
    assert.equal(res.ok, true);
    assert.equal(res.passed, 6);
    assert.equal(res.total, 6);
    assert.equal(res.dataHome.metadata.catalogVersion, 2);
    assert.equal(res.dataHome.metadata.sealed, false);
    assert.equal(res.dataHome.metadata.configuredProviderCount, 1);
    assert(!JSON.stringify(res).includes('sk-must-not-leak'));
  } finally {
    await rm(work, {recursive: true, force: true});
  }
});

test('P0-2: runtime probe blocks probeDir inside real hostHome and handles non-zero exit, timeout, cancel, and permission denial', async () => {
  const work = await mkdtemp(join(tmpdir(), 'hanako-p0-edge-'));
  const dataDir = join(work, 'app-data');
  const fakeHostHome = join(work, 'fake-hanako');
  await mkdir(dataDir, {recursive: true});
  await mkdir(fakeHostHome, {recursive: true});

  try {
    // 1. 禁止探测目录落在真实宿主数据目录内
    const mock1 = createMockManagedRuntime();
    await assert.rejects(
      () => runRuntimeProbe({dataDir, runtime: mock1.runtime}, {probeDir: join(fakeHostHome, 'sub'), hostHome: fakeHostHome}),
      /不得位于真实宿主数据目录内/
    );

    // 2. 非零退出码
    await assert.rejects(
      () => runRuntimeProbe({dataDir, runtime: mock1.runtime}, {probeDir: join(work, 'p2'), hostHome: fakeHostHome, simulateExitCode: 7}),
      (err) => err.code === 'RUNTIME_NONZERO_EXIT' && err.exitCode === 7
    );

    // 3. 超时自动调用 stop
    const mockTimeout = createMockManagedRuntime();
    await assert.rejects(
      () => runRuntimeProbe({dataDir, runtime: mockTimeout.runtime}, {probeDir: join(work, 'p3'), hostHome: fakeHostHome, simulateDelayMs: 5000, timeoutMs: 500}),
      (err) => err.code === 'RUNTIME_TIMEOUT'
    );
    assert(mockTimeout.stopCalls >= 1);

    // 4. AbortSignal 取消
    const mockCancel = createMockManagedRuntime();
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 120);
    await assert.rejects(
      () => runRuntimeProbe({dataDir, runtime: mockCancel.runtime}, {probeDir: join(work, 'p4'), hostHome: fakeHostHome, simulateDelayMs: 5000, signal: ac.signal}),
      (err) => err.code === 'RUNTIME_CANCELLED'
    );

    // 5. 权限拒绝明确分类
    const mockDeny = createMockManagedRuntime({denyError: Object.assign(new Error('Local-machine execution requires the app/runtime.local-machine capability.'), {code: 'LOCAL_MACHINE_DENIED'})});
    await assert.rejects(
      () => runRuntimeProbe({dataDir, runtime: mockDeny.runtime}, {probeDir: join(work, 'p5'), hostHome: fakeHostHome}),
      (err) => err.code === 'RUNTIME_PERMISSION_DENIED' && err.denied === true
    );
  } finally {
    await rm(work, {recursive: true, force: true});
  }
});

test('V4 managed file collection reuses encrypted resource bytes across worker processes',async()=>{
  const work=await mkdtemp(join(tmpdir(),'hanako-index-runtime-'));
  const dataDir=join(work,'app-data'),hostHome=join(work,'host'),skill=join(hostHome,'skills','demo');
  try{
    await mkdir(dataDir,{recursive:true});await mkdir(skill,{recursive:true});
    await writeFile(join(skill,'SKILL.md'),'portable-skill');
    const ctx={dataDir,runtime:createMockManagedRuntime().runtime};
    const one=await runRuntimeCollect(ctx,{hostHome,domains:['skills']});
    assert.equal(one.fileCache.bodyReads,1);
    const two=await runRuntimeCollect(ctx,{hostHome,domains:['skills']});
    assert.equal(two.fileCache.bodyReads,0);assert.equal(two.fileCache.cacheHits,1);assert.equal(two.fileCache.hashComputations,0);assert.equal(two.fileCache.hashReuses,1);
    assert.deepEqual(two.skills,one.skills);assert.deepEqual(two.fileHashes,one.fileHashes);
    await writeFile(join(skill,'SKILL.md'),'modified-skill');
    const three=await runRuntimeCollect(ctx,{hostHome,domains:['skills']});
    assert.equal(three.fileCache.bodyReads,1);assert.notDeepEqual(three.fileHashes,one.fileHashes);
  }finally{await rm(work,{recursive:true,force:true});}
});

test('managed collector reuses provider and settings projections but rereads selected credential material',async()=>{
  const work=await mkdtemp(join(tmpdir(),'hs-domain-projection-')),hostHome=join(work,'home'),dataDir=join(work,'app-data');
  try{
    await mkdir(join(hostHome,'user'),{recursive:true});await mkdir(dataDir,{recursive:true});
    const catalog=key=>JSON.stringify({catalogVersion:2,providers:{p:{base_url:'https://example.test',api:'openai',api_key:key,models:['m']}}});
    await writeFile(join(hostHome,'provider-catalog.json'),catalog('test-only-key-one'));
    await writeFile(join(hostHome,'user','preferences.json'),JSON.stringify({theme:'dark',accessToken:'protected'}));
    await writeFile(join(hostHome,'user','user.md'),'portable notes');
    const ctx={dataDir,runtime:createMockManagedRuntime().runtime};
    const a=await runRuntimeCollect(ctx,{hostHome,domains:['providers','settings']});
    const b=await runRuntimeCollect(ctx,{hostHome,domains:['providers','settings']});
    assert.equal(a.providers[0].hasApiKey,true);assert.equal(a.providers[0].apiKey,undefined);
    assert.deepEqual(b.providers,a.providers);assert.deepEqual(b.settings,a.settings);assert.deepEqual(b.fileHashes,a.fileHashes);
    assert.equal(b.fileCache.bodyReads,0);assert.equal(b.fileCache.projectionHits,2);
    const c=await runRuntimeCollect(ctx,{hostHome,domains:['providers'],includeKeys:['p']});
    assert.equal(c.providers[0].apiKey,'test-only-key-one');assert.equal(c.fileCache.bodyReads,1);
    await writeFile(join(hostHome,'provider-catalog.json'),catalog('test-only-key-two'));
    const d=await runRuntimeCollect(ctx,{hostHome,domains:['providers']});assert.equal(d.fileCache.bodyReads,1);assert.notEqual(d.fileHashes['provider-catalog.json'],a.fileHashes['provider-catalog.json']);
  }finally{await rm(work,{recursive:true,force:true});}
});

test('managed schedule inventory uses verified ordinary agents, suppresses migrated duplicates and excludes runtime state',async()=>{
  const work=await mkdtemp(join(tmpdir(),'hs-schedule-runtime-')),hostHome=join(work,'home'),dataDir=join(work,'app-data');
  try{
    await mkdir(dataDir,{recursive:true});
    const put=async(rel,doc)=>{const file=join(hostHome,rel);await mkdir(dirname(file),{recursive:true});await writeFile(file,JSON.stringify(doc));};
    const job={id:'j',type:'every',schedule:60000,prompt:'write report',label:'Report',enabled:true,lastRunAt:'old',authorization:{token:'not-portable'}};
    await put('studios/s/desk/cron-jobs.json',{jobs:[{...job,id:'migrated',studioId:'s',actorAgentId:'a',legacyRef:{agentId:'a',jobId:'j'}},{...job,id:'private',actorAgentId:'private'}]});
    await put('agents/a/desk/cron-jobs.json',{jobs:[job,{...job,id:'second'}]});
    await put('agents/private/desk/cron-jobs.json',{jobs:[{...job,id:'private-legacy'}]});
    const ctx={dataDir,runtime:createMockManagedRuntime().runtime,agents:{list:async()=>({agents:[{id:'a'},{id:'private',visibility:'plugin_private'}]})}};
    const s=await runRuntimeCollect(ctx,{hostHome,domains:['schedules']});
    assert.equal(s.domainStatus.schedules,'partial');
    assert.deepEqual(s.schedules.map(x=>x.jobId).sort(),['migrated','second']);
    assert.equal(s.schedules.every(x=>x.sourceEnabled),true);
    assert(!JSON.stringify(s.schedules).includes('not-portable'));
    assert(!JSON.stringify(s.schedules).includes('lastRunAt'));
    const snapshot=await collect(ctx,[],{full:true,domains:['schedules'],hostHome,allowEmpty:true});
    assert.deepEqual(snapshot.schedules,s.schedules);assert.equal(snapshot.domainStatus.schedules,'partial');
    await put('agents/a/desk/cron-jobs.json',{jobs:[job],studioCronMigration:{version:1,status:'imported',studioId:'s'}});
    const migrated=await runRuntimeCollect(ctx,{hostHome,domains:['schedules']});
    assert.deepEqual(migrated.schedules.map(x=>x.jobId),['migrated']);
    const unknown=await runRuntimeCollect({...ctx,agents:undefined},{hostHome,domains:['schedules']});
    assert.equal(unknown.domainStatus.schedules,'partial');assert.deepEqual(unknown.schedules,[]);
  }finally{await rm(work,{recursive:true,force:true});}
});
