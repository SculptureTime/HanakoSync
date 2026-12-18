import {loadWorkspaceMappings,saveWorkspaceMappings,planWorkspaceRestore,applyWorkspaceRestore} from './lib/portable-workspaces.js';
import {randomUUID} from 'node:crypto';
import {defineApp} from './vendor/hana-sdk/dist/app-contract/server-client.js';
import {collect,validateSnapshot,summary,localInventory,diff,diffDomains,SyncError,listModels,hostFailure,errorMetadata,normalizeDomains} from './lib/core.js';
import {client,normalizeRepository} from './lib/github.js';
import {createConnectionStore} from './lib/connection-store.js';
import {
  DEFAULT_SELECTED_DOMAINS,
  SYNC_DOMAINS,
  TX_STATES,
  applySnapshotToHost,
  createEncryptedBackupStore,
  createSyncJournal,
  collectHostDomains,
  getHostAdapter,
  inspectHostStatus,
  restoreFromEncryptedBackup,
} from './lib/host-store.js';

const MANIFEST_CAPABILITIES = [
  'app/models.read',
  'app/provider.credentials.read',
  'app/agents.read',
  'app/agents.manage',
  'app/sessions.read',
  'app/sessions.manage',
  'app/resources.read',
  'app/resources.write',
  'app/tools.expose-to-model',
  'app/runtime.execute',
  'app/runtime.local-machine',
  'app/runtime.network',
];
const ASSISTANT_SENSITIVE_DOMAINS = new Set(['sessions', 'skills', 'schedules','workspaces']);
import {createSyncStateStore,filterCompleteDomainsForFirstPush,mergeSnapshots,replaceSelectedDomains,snapshotFingerprint,normalizeSelection,hasSelection,projectSelection,selectedWriteTarget,nativeRestorePlan,planFileRestore,planNativeAgentSync} from './lib/merge.js';
import {runResourceIoProbe} from './lib/resource-probe.js';
import {detectRuntimeCapability,runRuntimeApply,runRuntimeCollect,runRuntimeProbe} from './lib/runtime-runner.js';
import {extensionInstallPlan} from './lib/extension-inventory.js';
import {prepareInstallPackages,packagePlan,packageBytes,packageIdentity,packageMeta,packageRecords,packageRecordKey,attachPackageRecords} from './lib/install-packages.js';
import {packageSalt,packageKey,packageObjectStore,packageVolume,uploadPackageObjects,exportPackageFile,exportOfflinePackageBundle,decryptPackageObject,packagePlaintext,streamMeta} from './lib/package-stream.js';
import {runRuntimeCollectPackages} from './lib/runtime-runner.js';
import {createIndexedAppService,selectedCatalogSummary} from './lib/indexed-app.js';
import {persistHostObservation,clearHostObservation} from './lib/index-cache.js';
import {planDisabledScheduleRestore} from './lib/portable-schedules.js';

const DOMAIN_EFFECT_MODES = Object.freeze({
  providers: 'RESTART_REQUIRED',
  agents: 'RESTART_REQUIRED',
  settings: 'RESTART_REQUIRED',
  skills: 'LIVE',
  extensions: 'RESTART_REQUIRED',
  roles: 'RESTART_REQUIRED',
  schedules: 'RESTART_REQUIRED',
  sessions: 'UNSUPPORTED',
});

// Discover only explicitly exposed host metadata. This does not invoke a
// settings/role operation, register a handler, or read any settings contents.
export async function inspectNativeRestoreSurface(ctx, grants = []) {
  const relevant = /(?:setting|preference|appearance|locale|role|character|config|hook|agent:update|agents)/i;
  const methodName = /^[A-Za-z][A-Za-z0-9_]{0,79}$/;
  const capabilityName = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,119}$/;
  const methods = value => {
    if (!value || typeof value !== 'object') return [];
    return Object.entries(Object.getOwnPropertyDescriptors(value))
      .filter(([k,d]) => methodName.test(k) && typeof d.value === 'function')
      .map(([k]) => k).sort().slice(0,100);
  };
  const surfaces = {};
  for (const [key,descriptor] of Object.entries(Object.getOwnPropertyDescriptors(ctx || {}))) {
    if (!methodName.test(key) || !relevant.test(key)) continue;
    const list = methods(descriptor.value);
    if (list.length) surfaces[key] = list;
  }
  // The public SDK may expose a bus catalog; if absent, do not guess verbs.
  const busMethods = methods(ctx?.bus);
  const result = {
    mode: 'read-only-discovery',
    surfaces,
    busMethods,
    catalogState: 'unavailable',
    systemCapabilities: [],
    grants: (Array.isArray(grants)?grants:[]).filter(x=>typeof x?.capability==='string'&&capabilityName.test(x.capability)&&relevant.test(x.capability))
      .map(x=>({capability:x.capability,status:['always','session','denied','ask','not_granted','unsupported'].includes(x.status)?x.status:'unknown'})).slice(0,100),
    settingsWriteVerified: false,
    rolesWriteVerified: false,
  };
  if (!busMethods.includes('listCapabilities')) return result;
  try {
    const response = await ctx.bus.listCapabilities();
    const rows = Array.isArray(response) ? response : response?.capabilities;
    if (!Array.isArray(rows)) {result.catalogState='unknown-shape';return result;}
    result.catalogState='available';
    for (const x of rows) {
      if (x?.owner!=='system'||typeof x.type!=='string'||!capabilityName.test(x.type)||!relevant.test(x.type))continue;
      const properties = x.inputSchema?.properties;
      result.systemCapabilities.push({
        type:x.type,
        available:typeof x.available==='boolean'?x.available:null,
        permission:typeof x.permission==='string'&&capabilityName.test(x.permission)?x.permission:null,
        inputFields:properties&&typeof properties==='object'&&!Array.isArray(properties)?Object.keys(properties).filter(k=>methodName.test(k)).sort().slice(0,100):[],
        requiredFields:Array.isArray(x.inputSchema?.required)?x.inputSchema.required.filter(k=>typeof k==='string'&&methodName.test(k)).slice(0,100):[],
      });
      if(result.systemCapabilities.length>=100)break;
    }
    result.systemCapabilities.sort((a,b)=>a.type.localeCompare(b.type));
  } catch { result.catalogState='denied-or-failed'; }
  // Discovery is not proof of a supported writer: even a registered handler
  // needs a documented request contract, grant and read-back verification.
  return result;
}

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
  const sessionCache = new Map();
  const github = (b) => client(b.repo, b.token, ctx.network?.fetch?.bind(ctx.network));
  const connection = createConnectionStore(ctx.dataDir);
  const syncState = createSyncStateStore(ctx.dataDir);
  const backupStore = createEncryptedBackupStore(ctx.dataDir);
  const journal = createSyncJournal(ctx.dataDir);
  const pendingPlans = new Map();
  const assistantPreviewPlans = new Map();
  let busy = false;
  const packageSources=new Map();
  // The UI uses an opaque reference instead of passing large encrypted
  // snapshots across the host RPC boundary. No plaintext key is cached.
  let onlineSource=null;
  function rememberOnline(envelope,snapshot){
    onlineSource={id:randomUUID(),envelope,expires:Date.now()+30*60*1000};
    return {snapshotId:onlineSource.id,credentialProviders:summary(snapshot).providers.filter(p=>p.hasKey&&!p.isOAuth).map(p=>({id:p.id}))};
  }
  async function pullStage(label,fn){try{return await fn();}catch(e){throw new SyncError('拉取并比较 · '+label+'：'+(e instanceof SyncError?e.message:hostFailure(e)));}}

  const packageStore=packageObjectStore(ctx.dataDir);
  const indexed=createIndexedAppService({dataDir:ctx.dataDir,github,packageStore});
  async function indexedBase(repo,source){const state=await syncState.load(repo);return source&&state?.indexSalt===source.root.salt?state:null;}
  async function observeHost(s,b){try{return await persistHostObservation(ctx.dataDir,b.hostHome||s._runtimeMeta?.dataHome?.path||'default',s);}catch{return {persisted:false};}}
  async function preparePackages(target,local,previous,b,online=true){
    if(!packageRecords(target).length)return target;
    const salt=packageSalt(online?normalizeRepository(b.repo):null);
    return prepareInstallPackages(target,projectSelection(local,b.selection),previous,{online,fetcher:ctx.network?.fetch?.bind(ctx.network),localReader:items=>runRuntimeCollectPackages(ctx,{hostHome:b.hostHome,items,password:b.password,salt})});
  }
  async function stageSelectedPackages(local,previous,b){
    const selected=structuredClone(projectSelection(local,b.selection));
    for(const d of ['extensions','roles'])if(!['complete','partial'].includes(local.domainStatus?.[d]))selected[d]=[];
    await preparePackages(selected,local,previous,b);
    return packageRecords(selected);
  }
  function attachPreparedPackages(target,prepared){attachPackageRecords(target,prepared||[]);}
  function allowedPackages(prepared,local,remote,domains){
    const old=new Set(packageRecords(remote).map(packageRecordKey));
    return (prepared||[]).filter(x=>domains.includes(x.packageDomain)&&['complete','partial'].includes(local.domainStatus?.[x.packageDomain])&&
      !(local.domainStatus?.[x.packageDomain]==='partial'&&old.has(packageRecordKey(x))));
  }
  function attachSyncPackages(result,local,remote,prepared){
    const eligible=['extensions','roles'].filter(d=>['complete','partial'].includes(result.remoteTarget.domainStatus?.[d]));
    const before=new Map(packageRecords(result.remoteTarget).map(x=>[packageRecordKey(x),JSON.stringify(x.packageBackup??null)]));
    attachPreparedPackages(result.remoteTarget,allowedPackages(prepared,local,remote,eligible));
    for(const x of packageRecords(result.remoteTarget)){
      if(before.get(packageRecordKey(x))===JSON.stringify(x.packageBackup??null))continue;
      result.remoteWriteNeeded=true;const d=x.packageDomain;
      if(!result.remoteWritableDomains.includes(d))result.remoteWritableDomains.push(d);
      if(!result.planItems.some(y=>y.id===d+'.'+x.id+'.package'))result.planItems.push({id:d+'.'+x.id+'.package',domain:d,entityId:x.id,kind:'modify',title:x.id,detail:'更新安装包链接或加密分片索引',defaultChoice:'local'});
    }
  }
  async function publishPackages(target,previous,b,gh){
    if(!packageRecords(target).some(x=>streamMeta(x.packageBackup?.stream)))return {uploaded:0,reused:0,bytes:0};
    await gh.check();
    const current=await gh.readIndexRoot(),batch=await gh.beginIndexBatch?.(current?.sha||null);
    try{
      const result=await uploadPackageObjects(packageRecords(target),b.password,packageStore,(id,text)=>(batch||gh).putPackageObject(id,text),{previous:packageRecords(previous)});
      if(batch)result.batch=await batch.finish();
      return result;
    }finally{await batch?.abort();}
  }

  // 存在未完成的异常事务时，阻断一切新的修改操作，防止覆盖上次事务日志
  async function assertNoPendingRecovery() {
    const status = await journal.checkRecovery();
    if (status.needsRecovery) {
      throw new SyncError('存在未完成的同步或恢复事务（RECOVERY_REQUIRED），已暂停修改操作；请先在历史备份中回滚或确认处理');
    }
  }

  function storePlan(plan) {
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

  function domainsWritableOnHost(compatibility, domains, explicitRestore=false) {
    const caps = compatibility?.domainCapabilities || {};
    const unsupported = domains.filter((d) => !caps[d]?.write && !(explicitRestore && caps[d]?.restoreWrite));
    return {
      ok: unsupported.length === 0,
      unsupported,
      reason: unsupported.length > 0 ? '数据域 ' + unsupported.join(', ') + ' 当前不支持自动写回（' + compatibility.reason + '）' : compatibility.reason,
    };
  }

  function runnableModelPairs(snapshot){
    const result=[];
    for(const p of snapshot?.providers||[]){
      if(p.enabled===false||p.extra?.enabled===false||p.isOAuth||/oauth|codex/i.test(p.id)||p.extra?.authType==='oauth')continue;
      for(const id of p.models||[])if(p.modelSpecs?.[id]?.enabled!==false)result.push({provider:p.id,id});
    }
    return result;
  }
  function newlyExpectedModels(local,target){
    const before=new Set(runnableModelPairs(local).map(x=>JSON.stringify([x.provider,x.id])));
    return runnableModelPairs(target).filter(x=>!before.has(JSON.stringify([x.provider,x.id])));
  }
  async function executeSyncCore(b, {expectedShaOverride = undefined, expectedLocalFp = null, decisions = {}, preparedPackages = null} = {}) {
    await assertNoPendingRecovery();
    const strategy = ['manual', 'local', 'remote'].includes(b.strategy) ? b.strategy : 'manual';
    const domains = b.domains !== undefined ? normalizeDomains(b.domains) : SYNC_DOMAINS;
    const gh = github(b);
    const remoteRead = await indexed.cloud(b);
    const currentSha = remoteRead?.sha || null;
    if (expectedShaOverride !== undefined && currentSha !== expectedShaOverride) {
      throw new SyncError('远端快照 SHA 已发生变化，已停止旧同步计划，请重新预览');
    }
    const localSnapshot = await collect(ctx, b.includeKeys || [], {
      allowEmpty: Boolean(remoteRead),
      full: true,
      domains,
      hostHome: b.hostHome,
      sessionCache: expectedLocalFp ? null : sessionCache,
    });
    await observeHost(localSnapshot,b);
    const remoteSnapshot=await indexed.read(remoteRead,b.password,{domains,selection:b.selection,local:localSnapshot});
    if (expectedLocalFp && snapshotFingerprint(localSnapshot) !== expectedLocalFp) {
      throw new SyncError('本地配置在确认期间已发生变化，请重新预览');
    }

    const baseState = await indexedBase(b.repo,remoteRead);
    const mergeResult = mergeSnapshots(baseState?.snapshot || null, localSnapshot, remoteSnapshot, {strategy, decisions, selection:b.selection});

    if((domains.includes('extensions')||domains.includes('roles')))attachSyncPackages(mergeResult,localSnapshot,remoteSnapshot,preparedPackages??await stageSelectedPackages(localSnapshot,remoteSnapshot,b));
    if(mergeResult.remoteWriteNeeded)validateSnapshot(mergeResult.remoteTarget);
    // Upload/verify immutable package objects before any host write or root CAS.
    if(mergeResult.remoteWriteNeeded)await publishPackages(mergeResult.remoteTarget,remoteSnapshot,b,gh);
    let restoreReport = null,expectedModels=[];
    if (mergeResult.localWriteNeeded) {
      const {compatibility} = await getHostAdapter(ctx, {hostHome: b.hostHome, dataDir: ctx.dataDir});
      const writableCheck = domainsWritableOnHost(compatibility, mergeResult.localWritableDomains);
      if (!writableCheck.ok) {
        throw new SyncError(writableCheck.reason);
      }
      const target=selectedWriteTarget(mergeResult.localTarget,localSnapshot,b.selection);
      if(mergeResult.localWritableDomains.includes('providers'))expectedModels=newlyExpectedModels(localSnapshot,target);
      const nativePlan=planNativeAgentSync(projectSelection(localSnapshot,b.selection),projectSelection(mergeResult.localTarget,b.selection),compatibility.domainCapabilities?.agents,mergeResult.localWritableDomains);
      if(nativePlan?.blocked||(nativePlan?.mixed&&!(nativePlan.mixedEligible&&mixedAgentRestoreAvailable(compatibility,mergeResult.localWritableDomains))))throw new SyncError(nativePlan.reason+'，未执行任何写入');
      if(nativePlan)target.agents=nativePlan.mixed?nativePlan.fileTarget:[];
      restoreReport = await applySnapshotToHost(ctx, target, {
        nativeAgentChanges:nativePlan?.changes||null,
        hostHome: b.hostHome,
        dataDir: ctx.dataDir,
        domains: mergeResult.localWritableDomains,
        includeKeys: b.restoreKeys !== false,
        replace: !hasSelection(b.selection),
        reason: 'sync',
        expectedHashes: localSnapshot._runtimeMeta?.fileHashes || {},
        expectedAbsent: localSnapshot._runtimeMeta?.absentPaths || [],
        writeHook: b.writeHook || null,
        rollbackHook: b.rollbackHook || null,
        finalizeJournal: false,
      });
    }

    const txId = restoreReport?.txId || randomUUID();
    let nextSha = currentSha;
    let nextSource=remoteRead;
    let nextEnvelope = '';
    let remoteVerified = !mergeResult.remoteWriteNeeded;

    if (mergeResult.remoteWriteNeeded) {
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
        const written = await indexed.write(b,mergeResult.remoteTarget,mergeResult.remoteWritableDomains,b.selection,currentSha);
        nextSha = written.sha;
        nextSource=written.source;
        remoteVerified = true;
      } catch (uploadErr) {
        let recovered = false;
        try {
          const checkRead = await indexed.cloud(b);
          if (checkRead && checkRead.sha !== currentSha) {
            if (await indexed.matches(checkRead,b.password,mergeResult.remoteTarget,mergeResult.remoteWritableDomains,b.selection)) {
              nextSha = checkRead.sha;
              nextSource=checkRead;
              remoteVerified = true;
              recovered = true;
            }
          }
        } catch {
          // 二次验证失败时保持 RECOVERY_REQUIRED，不更新基准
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

    // 仅当本地与远端均验证通过后才更新分域基准；区分四态 modelLoadStatus
    if (remoteVerified && (!restoreReport || restoreReport.sdkVerified !== false)) {
      // Other domains may need a restart, but cannot make model loading pending.
      // Preserve an outstanding model check if this transaction only uploads.
      const didWriteProviders=restoreReport?.restartRecommended&&mergeResult.localWritableDomains.includes('providers')&&
        (Array.isArray(restoreReport.runtimeApplied)?restoreReport.runtimeApplied.includes('providers'):Number(restoreReport.applied?.providers)>0);
      let pendingModels=didWriteProviders?expectedModels:[];
      if(baseState?.modelLoadStatus==='unverified'&&Array.isArray(baseState.expectedModels)){
        const eligible=new Set(runnableModelPairs(mergeResult.localTarget).map(x=>JSON.stringify([x.provider,x.id])));
        pendingModels=[...new Map([...pendingModels,...baseState.expectedModels.filter(x=>eligible.has(JSON.stringify([x.provider,x.id])))].map(x=>[JSON.stringify([x.provider,x.id]),x])).values()];
      }
      const nextModelLoadStatus=pendingModels.length?'unverified':'not_required';
      await syncState.save(b.repo, nextSha, mergeResult.baseTarget, {
        pendingRestartVerification: nextModelLoadStatus === 'unverified',
        modelLoadStatus: nextModelLoadStatus,expectedModels:pendingModels,
        indexSalt:nextSource?.root.salt||null,
      });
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

    let credentials=[];
    if(nextSource){nextEnvelope=await indexed.remember(nextSource);credentials=(await indexed.catalog(nextSource,b.password,['providers'])).summary.providers.filter(p=>p.hasKey&&!p.isOAuth).map(p=>({id:p.id}));}
    return {
      sha: nextSha,
      ...(b.compact===true?{...rememberOnline(nextEnvelope,mergeResult.remoteTarget),credentialProviders:credentials}:{envelope:nextEnvelope,credentialProviders:credentials}),
      snapshot: summary(mergeResult.remoteTarget),
      diff: remoteSnapshot ? diff(localSnapshot, remoteSnapshot) : [],
      domainDiff: remoteSnapshot ? diffDomains(localSnapshot, remoteSnapshot) : null,
      merge: {
        strategy,
        stats: mergeResult.stats,
        conflicts: mergeResult.conflicts,
        skippedIds: mergeResult.skippedIds,
        blockedDomains: mergeResult.blockedDomains,
        extensionPlan: domains.includes('extensions')?extensionInstallPlan(projectSelection(localSnapshot,b.selection).extensions,projectSelection(mergeResult.remoteTarget,b.selection).extensions):[],
        localWriteNeeded: mergeResult.localWriteNeeded,
        remoteWriteNeeded: mergeResult.remoteWriteNeeded,
      },
      restoreReport,
    };
  }

  function restoreScope(compatibility, domains, cloudSnapshot) {
    const writable = [], blocked = [];
    for (const domain of domains) {
      const status = cloudSnapshot.domainStatus?.[domain] ?? (cloudSnapshot.version === 1 && domain !== 'providers' ? 'excluded' : 'complete');
      if (!['complete','partial'].includes(status)) blocked.push({domain, reason: '云端快照状态：' + status});
      else if (!compatibility?.domainCapabilities?.[domain]?.write && !compatibility?.domainCapabilities?.[domain]?.restoreWrite) blocked.push({domain, reason: '当前宿主不支持自动写回'});
      else writable.push(domain);
    }
    return {writable, blocked};
  }

  function restoreFingerprint(s) {
    return snapshotFingerprint(s)+':'+JSON.stringify(Object.entries(s._runtimeMeta?.fileHashes||{}).sort())+':'+JSON.stringify([...(s._runtimeMeta?.absentPaths||[])].sort());
  }
  async function collectForRestore(b, cloudSnapshot, domains) {
    const opts={allowEmpty:true,full:true,domains,hostHome:b.hostHome};
    let local=await collect(ctx,[],opts);
    if (b.includeKeys!==false && local._runtimeMeta?.providerStats?.sourceMode==='runtime-complete' && domains.includes('providers')) {
      const selected=projectSelection(cloudSnapshot,b.selection);
      const keyIds=(selected.providers||[]).filter(p=>p.apiKey!==undefined && local._runtimeMeta?.providerKeyStates?.[p.id]?.hasKey).map(p=>p.id);
      if(keyIds.length)local=await collect(ctx,keyIds,opts);
    }
    return local;
  }
  function fileRestorePlan(b,local,backup,compatibility,domains,decisions={}) {
    return planFileRestore(local,backup,{mode:b.mode||'remote',strategy:b.mergePriority||'local',decisions,selection:b.selection,domains,allowDeletes:compatibility.runtimeAvailable===true,nativeConfig:compatibility.domainCapabilities?.agents?.nativeConfigLive===true,nativeProfile:compatibility.domainCapabilities?.agents?.nativeProfileLive===true});
  }
  function mixedAgentRestoreAvailable(compatibility,domains){return compatibility.runtimeAvailable===true&&domains.every(d=>['providers','agents','skills','settings','roles','extensions','schedules','sessions'].includes(d));}
  async function executeRestoreCore(b, {expectedLocalFp = null, decisions = {}} = {}) {
    await assertNoPendingRecovery();
    const mode = ['remote', 'local', 'merge'].includes(b.mode) ? b.mode : 'remote';
    const mergePriority = ['manual', 'local', 'remote'].includes(b.mergePriority) ? b.mergePriority : null;
    if (mode === 'merge' && !mergePriority) throw new SyncError('合并恢复必须明确选择本地优先、备份优先或手动选择');
    const domains = b.domains !== undefined ? normalizeDomains(b.domains) : SYNC_DOMAINS;
    const cloudSnapshot = await indexed.readEnvelope(b.envelope,b.password,{domains,selection:b.selection,projectResources:true});
    const localSnapshot = await collectForRestore(b,cloudSnapshot,domains);

    if (expectedLocalFp && restoreFingerprint(localSnapshot) !== expectedLocalFp) {
      throw new SyncError('本地配置在确认期间已发生变化，请重新预览恢复计划');
    }

    if (mode === 'local') {
      return {
        mode,
        report: {
          hostHome: null,
          backupId: null,
          applied: {providers: 0, models: 0, agents: 0, roles: 0, settings: 0, skills: 0, extensions: 0, schedules:0, sessions: 0},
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

    if (mode === 'merge') {
      const baseState = !b.source && b.repo ? await syncState.load(b.repo) : null;
      const mergeResult = mergeSnapshots(baseState?.snapshot || null, localSnapshot, cloudSnapshot, {strategy: mergePriority, decisions:mergePriority==='manual'?decisions:{}, selection:b.selection,restoreMerge:true});
      const allowedScope = restoreScope(compatibility,domains,cloudSnapshot);
      const filePlan=b.source?fileRestorePlan({...b,mode,mergePriority},localSnapshot,cloudSnapshot,compatibility,allowedScope.writable,decisions):null;
      if(filePlan)mergeResult.localWritableDomains=[...new Set([...mergeResult.localWritableDomains.filter(d=>!['agents','skills'].includes(d)),...filePlan.changedDomains])];
      mergeResult.localWritableDomains = mergeResult.localWritableDomains.filter(d=>allowedScope.writable.includes(d));
      mergeResult.blockedDomains.push(...allowedScope.blocked,...(filePlan?.nativeBlocked||[]));
      mergeResult.localWriteNeeded=mergeResult.localWritableDomains.length>0;
      if (!mergeResult.localWriteNeeded) {
        return {
          mode,
          mergePriority,
          merge: {
            strategy: mergePriority,
            stats: mergeResult.stats,
            conflicts: mergeResult.conflicts,
            skippedIds: mergeResult.skippedIds,
            blockedDomains: mergeResult.blockedDomains,
            localWriteNeeded: false,
          },
          report: {
            hostHome: compatibility.hostHome,
            backupId: null,
            applied: {providers: 0, models: 0, agents: 0, roles: 0, settings: 0, skills: 0, extensions: 0, schedules:0, sessions: 0},
            filesWritten: [],
            filesDeleted: [],
            sdkApplied: [],
            warnings: [],
            restartRecommended: false,
            noChanges: true,
          },
          snapshot: summary(mergeResult.localTarget),
        };
      }
      const writableCheck = domainsWritableOnHost(compatibility, mergeResult.localWritableDomains, true);
      if (!writableCheck.ok) {
        throw new SyncError(writableCheck.reason);
      }
      const target = selectedWriteTarget(mergeResult.localTarget,localSnapshot,b.selection);
      const sourceIds=new Set(projectSelection(cloudSnapshot,b.selection).providers.map(p=>p.id));
      target.providers=target.providers.filter(p=>sourceIds.has(p.id));
      target.providerFiles={};
      if(filePlan)for(const d of ['agents','skills'])target[d]=filePlan.target[d];
      if(filePlan?.nativeAgentChanges.length && (mergeResult.localWritableDomains.some(d=>d!=='agents')||filePlan.target.agents.length||filePlan.deletes.length)&&!mixedAgentRestoreAvailable(compatibility,mergeResult.localWritableDomains))throw new SyncError('原生助手配置与文件恢复需分开确认，请仅选择助手配置恢复');
      const report = await applySnapshotToHost(ctx, target, {
        hostHome: b.hostHome,
        dataDir: ctx.dataDir,
        domains: mergeResult.localWritableDomains,
        includeKeys: b.includeKeys !== false,
        replace: false,
        expectedHashes: localSnapshot._runtimeMeta?.fileHashes || {},
        expectedAbsent: localSnapshot._runtimeMeta?.absentPaths || [],
        restoreDefaults: true,
        restoreFileDeletes:filePlan?.deletes||[],
        fileRestoreOnly:Boolean(filePlan),
        nativeAgentChanges:filePlan?.nativeAgentChanges||null,
        reason: 'restore-merge',
        writeHook: b.writeHook || null,
        rollbackHook: b.rollbackHook || null,
      });
      return {
        mode,
        mergePriority,
        merge: {
          strategy: mergePriority,
          stats: mergeResult.stats,
          conflicts: mergeResult.conflicts,
          skippedIds: mergeResult.skippedIds,
          blockedDomains: mergeResult.blockedDomains,
          localWriteNeeded: mergeResult.localWriteNeeded,
        },
        report,
        snapshot: summary(mergeResult.localTarget),
      };
    }

    // 不可写或未备份的数据域不得阻断其他可恢复数据域，也不得被误写。
    const {writable, blocked} = restoreScope(compatibility, domains, cloudSnapshot);
    if (!writable.length) throw new SyncError('没有可恢复的数据域：' + compatibility.reason);
    // The managed restore merges only selected backup models into the
    // receiving catalog. Do not feed excluded local model projections back
    // into authoritative field replacement.
    const target = b.source&&compatibility.runtimeAvailable
      ? structuredClone(projectSelection(cloudSnapshot,b.selection))
      : selectedWriteTarget(cloudSnapshot,localSnapshot,b.selection);
    const filePlan=b.source?fileRestorePlan({...b,mode},localSnapshot,cloudSnapshot,compatibility,writable):null;
    if(filePlan)for(const d of ['agents','skills'])target[d]=filePlan.target[d];
    blocked.push(...(filePlan?.nativeBlocked||[]));
    if(filePlan){
      for(const d of ['agents','skills']){
        if(!filePlan.changedDomains.includes(d)&&writable.includes(d))writable.splice(writable.indexOf(d),1);
      }
      if(writable.includes('providers')&&!target.providers.length)writable.splice(writable.indexOf('providers'),1);
      if(!writable.length)return {mode,report:{hostHome:compatibility.hostHome,backupId:null,applied:{providers:0,models:0,agents:0,roles:0,settings:0,skills:0,extensions:0,sessions:0},filesWritten:[],filesDeleted:[],sdkApplied:[],warnings:[],restartRecommended:false,noChanges:true,blockedDomains:blocked},snapshot:summary(localSnapshot)};
    }
    if(filePlan?.nativeAgentChanges.length && (writable.some(d=>d!=='agents')||filePlan.target.agents.length||filePlan.deletes.length)&&!mixedAgentRestoreAvailable(compatibility,writable))throw new SyncError('原生助手配置与文件恢复需分开确认，请仅选择助手配置恢复');
    const report = await applySnapshotToHost(ctx, target, {
      hostHome: b.hostHome,
      dataDir: ctx.dataDir,
      domains: writable,
      includeKeys: b.includeKeys !== false,
      // Explicit source recovery only overwrites chosen settings. Never infer deletion of local-only models from a backup.
      replace: !b.source && !hasSelection(b.selection),
      expectedHashes: localSnapshot._runtimeMeta?.fileHashes || {},
      expectedAbsent: localSnapshot._runtimeMeta?.absentPaths || [],
      restoreDefaults: true,
      restoreFileDeletes:filePlan?.deletes||[],
      fileRestoreOnly:Boolean(filePlan),
      nativeAgentChanges:filePlan?.nativeAgentChanges||null,
      reason: 'restore-remote',
      writeHook: b.writeHook || null,
      rollbackHook: b.rollbackHook || null,
    });
    return {mode, report: {...report, blockedDomains: blocked}, snapshot: summary(target)};
  }

  const routeReceipt = await ctx.routes.register((app) => {
    const handlers = new Map();
    const route = (path, handler) => handlers.set(path, handler);

    app.get('/health', (c) => c.json({ok: true, app: 'hanako-sync', version: '0.2.23'}));

    route('diagnostics', async () => {
      const diagnostics = {
        node: process.version,
        networkAvailable: typeof ctx.network?.fetch === 'function',
        modelsAvailable: typeof ctx.models?.listAvailable === 'function' || typeof ctx.models?.list === 'function',
        modelQuery: typeof ctx.models?.listAvailable === 'function' ? 'models.listAvailable / model:list' : 'models.list',
        busAvailable: typeof ctx.bus?.request === 'function',
        resourcesAvailable: Boolean(ctx.resources && typeof ctx.resources === 'object'),
        resourcesMethods: ctx.resources && typeof ctx.resources === 'object' ? Object.keys(ctx.resources).filter((k) => typeof ctx.resources[k] === 'function').sort() : [],
        toolsAvailable: typeof ctx.tools?.register === 'function',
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
      diagnostics.nativeRestore = await inspectNativeRestoreSurface(ctx, diagnostics.capabilities);
      const grantOf = (cap) => diagnostics.capabilities?.find((x) => x.capability === cap)?.status;
      // 区分 manifest 当前声明、历史账本残留授权和当前有效权限
      const declaredSet = new Set(MANIFEST_CAPABILITIES);
      const effective = [];
      const historicalNotInManifest = [];
      for (const item of diagnostics.capabilities || []) {
        const granted = item.status === 'always' || item.status === 'session';
        if (!granted) {
          continue;
        }
        if (declaredSet.has(item.capability)) {
          effective.push(item.capability);
        } else {
          historicalNotInManifest.push(item.capability);
        }
      }
      diagnostics.capabilityAnalysis = {
        declared: [...MANIFEST_CAPABILITIES],
        effective: effective.sort(),
        historicalNotInManifest: historicalNotInManifest.sort(),
      };
      if (grantOf('app/models.read') === 'always') {
        diagnostics.modelReadGrant = 'always';
        if (diagnostics.checks.models.metadata?.code === 'APP_CAPABILITY_DENIED') {
          diagnostics.permissionMismatch = true;
        }
      }
      // 仅在用户已授权对应能力时执行 SDK 自检，展示脱敏错误码、字段结构和数据数量
      if (['always', 'session'].includes(grantOf('app/agents.read')) && typeof ctx.agents?.list === 'function') {
        try {
          const r = await ctx.agents.list({scope: 'all'});
          const list = Array.isArray(r?.agents) ? r.agents : (Array.isArray(r) ? r : []);
          diagnostics.checks.agents = {
            ok: !r?.error,
            count: list.length,
            empty: list.length === 0,
            fields: [...new Set(list.flatMap((x) => (x && typeof x === 'object' ? Object.keys(x) : [])))].sort(),
            errorCode: r?.error ? String(r.error).slice(0, 80) : null,
          };
        } catch (e) {
          diagnostics.checks.agents = {ok: false, error: hostFailure(e, 'app/agents.read'), metadata: errorMetadata(e)};
        }
      }
      // role:list 仅返回本 App 模板，不能用于判断用户角色数量。
      diagnostics.checks.roles = {ok: true, skipped: true, count: null, empty: false,
        source: 'user-role-library', status: 'unsupported', errorCode: 'USER_ROLE_LIBRARY_NOT_VERIFIED'};
      if (['always', 'session'].includes(grantOf('app/sessions.read')) && typeof ctx.sessions?.list === 'function') {
        try {
          const r = await ctx.sessions.list({scope: 'all'});
          const list = Array.isArray(r?.sessions) ? r.sessions : (Array.isArray(r) ? r : []);
          diagnostics.checks.sessions = {
            ok: !r?.error,
            count: list.length,
            empty: list.length === 0,
            fields: [...new Set(list.flatMap((x) => (x && typeof x === 'object' ? Object.keys(x) : [])))].sort(),
            errorCode: r?.error ? String(r.error).slice(0, 80) : null,
          };
        } catch (e) {
          diagnostics.checks.sessions = {ok: false, error: hostFailure(e, 'app/sessions.read'), metadata: errorMetadata(e)};
        }
      }
      const runtimeGrantMap = {};
      for (const item of diagnostics.capabilities || []) {
        runtimeGrantMap[item.capability] = item.status === 'always' || item.status === 'session';
      }
      diagnostics.runtime = await detectRuntimeCapability(ctx, Object.keys(runtimeGrantMap).length > 0 ? runtimeGrantMap : null);
      diagnostics.domainEffectModes = DOMAIN_EFFECT_MODES;
      try {
        diagnostics.host = await inspectHostStatus(ctx, {dataDir: ctx.dataDir});
        if (diagnostics.host.exists) {
          const roles = await collectHostDomains(ctx, diagnostics.host.hostHome, ['roles']);
          const detail = roles.domainDiagnostics.roles;
          diagnostics.checks.roles = {...detail, ok: !['failed','denied'].includes(detail.status),
            skipped: detail.status === 'unsupported', count: detail.status === 'unsupported' ? null : detail.count};
        }
      } catch {
        diagnostics.host = {exists: false, compatible: false};
      }
      return {diagnostics};
    });

    route('probe.resources', async (b) => ({probe: await runResourceIoProbe(ctx, {testDir: b.testDir || ''})}));
    route('runtime.probe', async (b) => ({
      probe: await runRuntimeProbe(ctx, {
        probeDir: b.probeDir || null,
        hostHome: b.hostHome || null,
        timeoutMs: typeof b.timeoutMs === 'number' ? b.timeoutMs : 20000,
      }),
    }));
    route('runtime.collect', async (b) => ({
      collected: await runRuntimeCollect(ctx, {
        hostHome: b.hostHome || null,
        domains: Array.isArray(b.domains) ? b.domains : ['providers', 'agents', 'settings', 'extensions'],
        includeKeys: Array.isArray(b.includeKeys) ? b.includeKeys.filter(x=>x!=='@mcp-api-keys') : [],
      }),
    }));
    route('runtime.preview', async (b) => {
      await assertNoPendingRecovery();
      const domains = normalizeDomains(Array.isArray(b.domains) ? b.domains : ['providers', 'agents']);
      const collected = await runRuntimeCollect(ctx, {hostHome: b.hostHome || null, domains, includeKeys: []});
      const planId = storePlan({
        type: 'runtime-apply',
        hostHome: collected.dataHome?.path || b.hostHome || null,
        domains,
        snapshot: b.snapshot || {},
        expectedHashes: collected.fileHashes || {},
        expectedAbsent: collected.absentPaths || [],
        includeKeys: b.includeKeys !== false,
        replace: b.replace === true,
      });
      return {
        planId,
        dataHome: collected.dataHome,
        domains,
        fileHashesCount: Object.keys(collected.fileHashes || {}).length,
        absentPathsCount: (collected.absentPaths || []).length,
      };
    });
    route('runtime.apply', async (b) => {
      await assertNoPendingRecovery();
      if (typeof b.planId !== 'string' || !b.planId) {
        throw new SyncError('真实写入必须绑定已确认的预览计划 planId，不允许仅凭 confirm 直接执行任意写入');
      }
      const plan = consumePlan(b.planId, 'runtime-apply');
      const applied = await runRuntimeApply(ctx, {
        hostHome: plan.hostHome,
        domains: plan.domains,
        snapshot: plan.snapshot,
        expectedHashes: plan.expectedHashes,
        expectedAbsent: plan.expectedAbsent,
        includeKeys: plan.includeKeys,
        replace: plan.replace,
        reason: 'runtime-apply',
      });
      return {applied};
    });

    route('connection.load', async () => ({connection: await connection.load()}));
    route('connection.save', async (b) => {
      await connection.save(b);
      return {saved: true};
    });
    route('connection.clear', async () => {
      await connection.clear();
      await syncState.clear();await indexed.clear();await clearHostObservation(ctx.dataDir);
      return {cleared: true};
    });

    route('workspace.mappings',async()=>({mappings:await loadWorkspaceMappings(ctx.dataDir)}));
    route('workspace.saveMappings',async b=>({mappings:await saveWorkspaceMappings(ctx.dataDir,b.mappings)}));
    route('workspace.restorePreview',async b=>{
      await assertNoPendingRecovery();
      const row=await indexed.workspaceDefinition(b.envelope,b.password,b.id);if(!row)throw new SyncError('工作区备份不存在');
      const discovered=await runRuntimeCollect(ctx,{domains:['workspaces']}).catch(()=>null);
      const plan=await planWorkspaceRestore(ctx,[row],discovered?.workspaceMounts);
      const planId=storePlan({type:'workspace-restore',row,fingerprint:plan.fingerprint});
      return {planId,files:plan.ops.map(x=>x.file),skipped:plan.skipped};
    });
    route('workspace.restoreCommit',async b=>{
      await assertNoPendingRecovery();const plan=consumePlan(b.planId,'workspace-restore');
      const discovered=await runRuntimeCollect(ctx,{domains:['workspaces']}).catch(()=>null);
      return applyWorkspaceRestore(ctx,[plan.row],plan.fingerprint,discovered?.workspaceMounts);
    });
    route('index.maintenance',async b=>{await assertNoPendingRecovery();return indexed.maintenance(b);});
    route('index.clearCache',async ()=>{await assertNoPendingRecovery();await clearHostObservation(ctx.dataDir);return {cleared:true};});
    route('index.audit',async b=>{const {ok:integrityOk,...report}=await indexed.audit(b);return {integrityOk,...report};});
    route('journal.status', async () => await journal.checkRecovery());
    route('journal.resolve', async (b) => {
      const cur = await journal.read();
      if (!cur) {
        return {resolved: true};
      }
      if (b.action === 'rollback' && cur.backupId) {
        const rolled = await restoreFromEncryptedBackup({ctx, dataDir: ctx.dataDir, backupId: cur.backupId, hostHome: b.hostHome || cur.hostHome, recovery: true});
        return {resolved: true, rolledBack: rolled};
      }
      await journal.write({...cur, state: TX_STATES.FAILED, error: '用户已确认忽略未完成事务'});
      return {resolved: true};
    });

    route('backups.list', async () => ({backups: await backupStore.list(),offlineBackups:await indexed.localHistory()}));
    route('backups.cloud.list',b=>indexed.cloudHistory(b));
    route('backups.restore', async (b) => {
      if (b.confirm !== true) {
        throw new SyncError('需明确确认后才能从历史备份恢复');
      }
      const pending = await journal.checkRecovery();
      if (pending.needsRecovery && pending.journal?.backupId !== b.backupId) throw new SyncError('存在未完成事务，请先回滚该事务对应的备份');
      const result = await restoreFromEncryptedBackup({ctx, dataDir: ctx.dataDir, backupId: b.backupId, hostHome: b.hostHome, recovery: pending.needsRecovery});
      return {result};
    });

    route('list', async (b) => {
      const domains = Array.isArray(b.domains) ? b.domains : SYNC_DOMAINS;
      const s = await collect(ctx, [], {allowEmpty: true, full: true, domains, hostHome: b.hostHome, sessionListOnly: true});
      const host = await inspectHostStatus(ctx, {hostHome: b.hostHome, dataDir: ctx.dataDir});
      const index=await observeHost(s,b);
      return {snapshot: summary(s), inventory: localInventory(s), host,index};
    });

    route('export', async (b) => {
      const domains = Array.isArray(b.domains) ? b.domains : SYNC_DOMAINS;
      const s = await collect(ctx, b.includeKeys || [], {full: true, domains, hostHome: b.hostHome});
      const selected = projectSelection(s,b.selection);
      await preparePackages(selected,s,null,b,false);
      const backup=await indexed.exportOffline(selected,b.password);
      return {...backup,snapshot:summary(selected),packages:packagePlan(s,selected),packageVolume:packageVolume(packageRecords(selected))};
    });

    route('inspect', async (b) => {
      const domains = Array.isArray(b.domains) ? b.domains : SYNC_DOMAINS;
      const s = await indexed.readEnvelope(b.envelope,b.password,{domains,selection:b.selection,projectResources:true});
      const local = await collect(ctx, [], {allowEmpty: true, full: true, domains, hostHome: b.hostHome});
      const l=projectSelection(local,b.selection), r=projectSelection(s,b.selection);
      return {snapshot: summary(r), diff: diff(l, r), domainDiff: diffDomains(l, r)};
    });

    async function describeRestoreSource(s,b,cloud=false,catalog=null,remoteTransport=null) {
      const {compatibility}=await getHostAdapter(ctx,{hostHome:b.hostHome,dataDir:ctx.dataDir});
      let packageSourceId=null,packages=[];
      if(packageRecords(s).length){
        const local=await collect(ctx,[],{allowEmpty:true,full:true,domains:['extensions','roles'],hostHome:b.hostHome});
        packages=packagePlan(local,s);
        packageSources.clear();packageSourceId=randomUUID();packageSources.set(packageSourceId,{snapshot:{extensions:s.extensions,roles:s.roles},password:b.password,remote:cloud?(remoteTransport||github(b)):null,expires:Date.now()+30*60*1000});
      }
      return {snapshot:catalog?.summary||summary(s),inventory:catalog?.inventory||localInventory(s),host:{domainCapabilities:compatibility.domainCapabilities},packages,packageSourceId};
    }
    // Inspect one authenticated definition without making host changes.
    route('restore.scheduleDefinition',async b=>{
      const row=await indexed.scheduleDefinition(b.envelope,b.password,b.id);
      const scope=row.scope;
      if(!scope||!['studio','agent'].includes(scope.kind)||row.id!==JSON.stringify([scope.kind,scope.id,row.jobId]))throw new SyncError('任务定义格式无效');
      let plan=null,reason=null;
      try{plan=planDisabledScheduleRestore(row,{targetScope:scope,actorAgentId:row.actorAgentId});}
      catch{reason='任务定义仍可恢复为禁用状态；原时间或执行上下文需在宿主调整';}
      return {name:row.name,sourceScope:scope,actorAgentId:row.actorAgentId,type:row.type,schedule:row.schedule,model:row.model,mode:row.mode,prompt:row.prompt,sourceEnabled:row.sourceEnabled,enabled:false,manualOnly:false,contextRequired:row.contextRequired===true,requiresTriggerReview:row.requiresTriggerReview===true,reason,canPlan:!!plan};
    });
    route('restore.inventory',async b=>{
      const source=await indexed.inventory(b.envelope,b.password);
      return {envelope:source.envelope,...await describeRestoreSource(source.catalog.snapshot,b,false,source.catalog)};
    });
    route('restore.history',async b=>{
      const source=await indexed.historyInventory(b.backupId,b.password);
      return {envelope:source.envelope,...await describeRestoreSource(source.catalog.snapshot,b,false,source.catalog)};
    });
    route('restore.cloud',async b=>{
      const remote=b.historyCommit?await indexed.cloudAt(b):await indexed.cloud(b);
      if(!remote)throw new SyncError('GitHub 仓库暂无备份');
      const catalog=await indexed.catalog(remote,b.password);
      return {envelope:await indexed.remember(remote),sha:remote.sha,...await describeRestoreSource(catalog.snapshot,b,true,catalog,remote.transport)};
    });
    route('packages.export',async b=>{
      const source=packageSources.get(b.packageSourceId);
      if(!source||source.expires<Date.now())throw new SyncError('请重新读取备份');
      const record=packageRecords(source.snapshot).find(x=>x.id===b.id&&x.packageDomain===(b.domain||'extensions')),meta=streamMeta(record?.packageBackup?.stream);
      if(!meta)throw new SyncError('此安装包不是流式备份格式');
      const key=await packageKey(source.password,meta.salt);
      try{
        if(source.remote)await source.remote.check();
        const get=source.remote?async id=>{
          try{return await packageStore.get(id);}catch(e){if(e.code!=='ENOENT')throw e;}
          const text=await source.remote.readPackageObject(id);
          const {raw}=decryptPackageObject(key,id,text);raw.fill(0);
          await packageStore.put(id,text);return text;
        }:id=>packageStore.get(id);
        return await exportPackageFile(ctx.dataDir,record,key,get);
      }finally{key.fill(0);}
    });
    route('packages.offline.start',b=>indexed.start(b.root,b.password));
    route('packages.offline.put',b=>indexed.put(b.importId,b.record));
    route('packages.offline.abort',b=>indexed.abort(b.importId));
    route('packages.offline.finish',b=>indexed.finish(b.importId));
    route('packages.chunk',async b=>{
      const source=packageSources.get(b.packageSourceId);
      if(!source||source.expires<Date.now())throw new SyncError('安装包读取已过期，请重新读取备份');
      const record=packageRecords(source.snapshot).find(x=>x.id===b.id&&x.packageDomain===(b.domain||'extensions'));
      const bytes=packageBytes(record);
      const offset=b.offset;
      if(!Number.isSafeInteger(offset)||offset<0||offset>=bytes.length||offset%(256*1024)!==0)throw new SyncError('安装包分片位置无效');
      return {data:bytes.subarray(offset,offset+256*1024).toString('base64'),size:bytes.length};
    });
    route('packages.recheck',async b=>{
      const source=packageSources.get(b.packageSourceId);
      if(!source||source.expires<Date.now())throw new SyncError('请重新读取备份');
      const local=await collect(ctx,[],{allowEmpty:true,full:true,domains:['extensions','roles'],hostHome:b.hostHome});
      return {packages:packagePlan(local,source.snapshot)};
    });
    route('extensions.plan',async b=>{
      const remote=await indexed.cloud(b);if(!remote)throw new SyncError('GitHub 仓库暂无备份');
      const backup=(await indexed.catalog(remote,b.password,['extensions'])).snapshot;
      const local=await collect(ctx,[],{allowEmpty:true,full:true,domains:['extensions'],hostHome:b.hostHome});
      const localStatus=local.domainStatus?.extensions,remoteStatus=backup.domainStatus?.extensions??'excluded';
      const complete=localStatus==='complete'&&remoteStatus==='complete';
      return {items:complete?extensionInstallPlan(projectSelection(local,b.selection).extensions,projectSelection(backup,b.selection).extensions):[],localStatus,remoteStatus,complete};
    });
    route('pull', async (b) => {
      onlineSource=null;
      const r=await pullStage('读取 GitHub 索引',()=>indexed.cloud(b));
      if(!r)return {exists:false,sha:null,credentialProviders:[]};
      const domains=Array.isArray(b.domains)?b.domains:SYNC_DOMAINS;
      const local=await pullStage('读取本地数据',()=>collect(ctx,[],{allowEmpty:true,full:true,domains,hostHome:b.hostHome}));
      await observeHost(local,b);
      const comparison=await pullStage('解密快照目录',()=>indexed.compare(r,b.password,local,domains,b.selection));
      const catalog=comparison.catalog,envelope=await indexed.remember(r);
      const credentialProviders=catalog.summary.providers.filter(p=>p.hasKey&&!p.isOAuth).map(p=>({id:p.id}));
      const view=b.compact===true?{...rememberOnline(envelope,catalog.snapshot),credentialProviders}:{envelope,credentialProviders};
      return {exists:true,sha:r.sha,...view,snapshot:selectedCatalogSummary(catalog,b.selection,domains),diff:comparison.diff,domainDiff:comparison.domainDiff,indexMetrics:comparison.metrics,
        extensionPlan:domains.includes('extensions')?extensionInstallPlan(projectSelection(local,b.selection).extensions,projectSelection(catalog.snapshot,b.selection).extensions):[]};
    });

    // 强制覆盖上传：仅允许 complete 状态的数据域覆盖远端，partial/failed/excluded/unsupported 保留远端
    async function executePushCore(b, {expectedShaOverride = undefined, expectedLocalFp = null, preparedPackages = null} = {}) {
      await assertNoPendingRecovery();
      const expectedSha = expectedShaOverride !== undefined ? expectedShaOverride : b.expectedSha;
      if (!(expectedSha === null || typeof expectedSha === 'string')) {
        throw new SyncError('必须先拉取远端');
      }
      if (Array.isArray(b.domains) && b.domains.length === 0) {
        throw new SyncError('至少选择一个同步数据域');
      }
      const domains = Array.isArray(b.domains) ? b.domains : SYNC_DOMAINS;
      const s = await collect(ctx, b.includeKeys || [], {full: true, domains, hostHome: b.hostHome, sessionCache: expectedLocalFp ? null : sessionCache});
      if (expectedLocalFp && snapshotFingerprint(s) !== expectedLocalFp) {
        throw new SyncError('本地配置在确认期间已发生变化，请重新预览上传计划');
      }
      const gh = github(b);
      const current = await indexed.cloud(b);
      if ((current?.sha || null) !== expectedSha) {
        throw new SyncError('远端已变化，请重新拉取');
      }
      let toWrite = projectSelection(s,b.selection);
      let blockedDomains = [];
      let appliedDomains = domains;
      const previous=await indexed.read(current,b.password,{domains,selection:b.selection,local:s});
      if (current) {
        const old = previous;
        const replaced = replaceSelectedDomains(s, old, domains,b.selection);
        toWrite = replaced.snapshot;
        blockedDomains = replaced.blockedDomains;
        appliedDomains = replaced.appliedDomains;
        if (appliedDomains.length === 0) {
          throw new SyncError('所选数据域均未完整读取（partial/failed），已阻止覆盖远端快照');
        }
        if (appliedDomains.includes('providers')) {
          const next = new Map(replaced.snapshot.providers.map((p) => [p.id, p]));
          for (const p of old.providers) {
            if (p.apiKey && !next.get(p.id)?.apiKey) {
              throw new SyncError('本次会丢失远端已有凭据；请先恢复该供应商并勾选备份，或使用新的备份仓库');
            }
          }
        }
      } else {
        // 首次上传同样必须过滤非 complete 数据域，防止将读取失败/不完整的域写入空仓库
        const filtered = filterCompleteDomainsForFirstPush(projectSelection(s,b.selection), domains);
        toWrite = filtered.snapshot;
        blockedDomains = filtered.blockedDomains;
        appliedDomains = filtered.appliedDomains;
        if (appliedDomains.length === 0) {
          throw new SyncError('所选数据域均未完整读取，已阻止首次上传');
        }
      }
      if(appliedDomains.some(d=>d==='extensions'||d==='roles')){
        const prepared=preparedPackages??await stageSelectedPackages(s,previous,b);
        attachPreparedPackages(toWrite,allowedPackages(prepared,s,previous,appliedDomains));
      }
      const packageUpload=await publishPackages(toWrite,previous,b,gh);
      const written = await indexed.write(b,toWrite,appliedDomains,b.selection,expectedSha);
      const prevBase = await indexedBase(b.repo,current);
      const nextBase = prevBase?.snapshot ? replaceSelectedDomains(s, prevBase.snapshot, appliedDomains,b.selection).snapshot : toWrite;
      await syncState.save(b.repo, written.sha, nextBase,{indexSalt:written.root.salt});
      return {sha:written.sha,metrics:written.metrics, blockedDomains, appliedDomains,packages:appliedDomains.some(d=>d==='extensions'||d==='roles')?packagePlan(s,toWrite):[],packageUpload};
    }

    route('push.preview', async (b) => {
      await assertNoPendingRecovery();
      if (!Object.hasOwn(b, 'expectedSha') || !(b.expectedSha === null || typeof b.expectedSha === 'string')) {
        throw new SyncError('必须先拉取远端');
      }
      if (Array.isArray(b.domains) && b.domains.length === 0) {
        throw new SyncError('至少选择一个同步数据域');
      }
      const domains = Array.isArray(b.domains) ? b.domains : SYNC_DOMAINS;
      const s = await collect(ctx, b.includeKeys || [], {full: true, domains, hostHome: b.hostHome, sessionCache});
      const gh = github(b);
      const current = await indexed.cloud(b);
      if ((current?.sha || null) !== b.expectedSha) {
        throw new SyncError('远端已变化，请重新拉取');
      }
      const old = await indexed.read(current,b.password,{domains,selection:b.selection,local:s});
      let items = [];
      let blockedDomains = [];
      let appliedDomains = domains;
      if (old) {
        const replaced = replaceSelectedDomains(s, old, domains,b.selection);
        blockedDomains = replaced.blockedDomains;
        appliedDomains = replaced.appliedDomains;
        if (appliedDomains.length === 0) {
          throw new SyncError('所选数据域均未完整读取（partial/failed），无法执行强制覆盖上传');
        }
        if (appliedDomains.includes('providers')) {
          const next = new Map(replaced.snapshot.providers.map((p) => [p.id, p]));
          for (const p of old.providers) {
            if (p.apiKey && !next.get(p.id)?.apiKey) {
              throw new SyncError('本次会丢失远端已有凭据；请先恢复该供应商并勾选备份，或使用新的备份仓库');
            }
          }
        }
        const previewDiff = mergeSnapshots(old, replaced.snapshot, old, {strategy: 'local',selection:b.selection});
        items = previewDiff.planItems.map((x) => ({...x, defaultChoice: 'local'}));
      } else {
        const filtered = filterCompleteDomainsForFirstPush(projectSelection(s,b.selection), domains);
        blockedDomains = filtered.blockedDomains;
        appliedDomains = filtered.appliedDomains;
        if (appliedDomains.length === 0) {
          throw new SyncError('所选数据域均未完整读取，已阻止首次上传');
        }
        const previewDiff = mergeSnapshots(null, filtered.snapshot, null, {strategy: 'local'});
        items = previewDiff.planItems;
      }
      const preparedPackages=appliedDomains.some(d=>d==='extensions'||d==='roles')?await stageSelectedPackages(s,old,b):[];
      const volume=packageVolume(preparedPackages,packageRecords(old));
      const localFingerprint = snapshotFingerprint(s);
      const planId = storePlan({
        preparedPackages,
        type: 'push',
        expectedSha: b.expectedSha,
        localFingerprint,
        params: {...b, domains},
      });
      return {
        planId,
        expectedSha: b.expectedSha,
        readOnlyChoices: true,
        counts: countPlanItems(items),
        items,
        blockedDomains,
        appliedDomains,
        packageVolume:volume,
        snapshot: summary(s),
      };
    });

    route('push.commit', async (b) => {
      const plan = consumePlan(b.planId, 'push');
      return await executePushCore(plan.params, {
        expectedShaOverride: plan.expectedSha,
        expectedLocalFp: plan.localFingerprint,
        preparedPackages:plan.preparedPackages,
      });
    });

    route('push', async (b) => await executePushCore(b));

    // 模型加载验证：四态持久化（not_required / unverified / user_acknowledged / verified），人工确认后不会在下次查询误报真实验证成功
    async function verifyModelLoadCore(b) {
      const state = await syncState.load(b.repo);
      const baseMeta = {verificationScope: 'model-load-only', note: '仅验证宿主模型列表是否已加载，不代表全部配置已生效'};
      if (!state) {
        return {...baseMeta, pending: false, verified: false, modelLoadVerified: false, modelLoadStatus: 'not_required', missingModels: []};
      }
      const storedStatus = state.modelLoadStatus || (state.pendingRestartVerification ? 'unverified' : 'not_required');
      if (b.acknowledge === true) {
        await syncState.save(b.repo, state.sha, state.snapshot, {pendingRestartVerification: false, modelLoadStatus: 'user_acknowledged',indexSalt:state.indexSalt,expectedModels:state.expectedModels});
        return {
          ...baseMeta,
          pending: false,
          verified: false,
          modelLoadVerified: false,
          modelLoadStatus: 'user_acknowledged',
          acknowledged: true,
          missingModels: [],
        };
      }
      if (storedStatus === 'not_required') {
        return {...baseMeta, pending: false, verified: true, modelLoadVerified: false, modelLoadStatus: 'not_required', missingModels: []};
      }
      if (storedStatus === 'user_acknowledged') {
        return {...baseMeta, pending: false, verified: false, modelLoadVerified: false, modelLoadStatus: 'user_acknowledged', acknowledged: true, missingModels: []};
      }
      if (storedStatus === 'verified') {
        return {...baseMeta, pending: false, verified: true, modelLoadVerified: true, modelLoadStatus: 'verified', missingModels: []};
      }
      const live=await listModels(ctx);
      if(!Array.isArray(live?.models))throw new SyncError('宿主模型目录返回格式不兼容，无法确认加载状态');
      const liveSet=new Set(live.models.filter(m=>typeof m?.provider==='string'&&typeof m?.id==='string').map(m=>JSON.stringify([m.provider,m.id])));
      const legacyScope=!Array.isArray(state.expectedModels);
      const expected=legacyScope?runnableModelPairs(state.snapshot):state.expectedModels;
      const missingModels=expected.filter(x=>!liveSet.has(JSON.stringify([x.provider,x.id]))).map(x=>x.provider+'/'+x.id);
      const scopeMeta={legacyScope,expectedCount:expected.length};
      if(!expected.length)return {...baseMeta,...scopeMeta,pending:false,verified:false,modelLoadVerified:false,modelLoadStatus:'not_required',missingModels:[],message:'没有需验证的启用模型；其他配置是否生效需在宿主确认'};
      if (missingModels.length === 0) {
        await syncState.save(b.repo, state.sha, state.snapshot, {pendingRestartVerification: false, modelLoadStatus: 'verified',indexSalt:state.indexSalt,expectedModels:state.expectedModels});
        return {...baseMeta,...scopeMeta, pending: false, verified: true, modelLoadVerified: true, modelLoadStatus: 'verified', missingModels: []};
      }
      return {
        ...baseMeta,...scopeMeta,
        pending: true,
        verified: false,
        modelLoadVerified: false,
        modelLoadStatus: 'unverified',
        missingModels,
        message: (legacyScope?'旧同步基准中有':'本次写入后仍有')+missingModels.length+' 项启用模型未出现在宿主可用列表；不代表配置文件丢失。请检查供应商凭据、启用状态及宿主重启情况。',
      };
    }

    route('sync.verifyRestart', verifyModelLoadCore);
    route('sync.verifyModelLoad', verifyModelLoadCore);

    route('sync.preview', async (b) => {
      await assertNoPendingRecovery();
      const strategy = ['manual', 'local', 'remote'].includes(b.strategy) ? b.strategy : 'manual';
      const domains = b.domains !== undefined ? normalizeDomains(b.domains) : SYNC_DOMAINS;
      const gh = github(b);
      const remoteRead = await indexed.cloud(b);
      const localSnapshot = await collect(ctx, b.includeKeys || [], {
        allowEmpty: Boolean(remoteRead),
        full: true,
        domains,
        hostHome: b.hostHome,
        sessionCache,
      });
      await observeHost(localSnapshot,b);
      const remoteSnapshot=await indexed.read(remoteRead,b.password,{domains,selection:b.selection,local:localSnapshot});
      const baseState = await indexedBase(b.repo,remoteRead);
      const mergeResult = mergeSnapshots(baseState?.snapshot || null, localSnapshot, remoteSnapshot, {strategy, selection:b.selection});
      const {compatibility} = await getHostAdapter(ctx, {hostHome: b.hostHome, dataDir: ctx.dataDir});
      const nativePlan=planNativeAgentSync(projectSelection(localSnapshot,b.selection),projectSelection(mergeResult.localTarget,b.selection),compatibility.domainCapabilities?.agents,mergeResult.localWritableDomains);
      const writableCheck = nativePlan?.blocked||(nativePlan?.mixed&&!(nativePlan.mixedEligible&&mixedAgentRestoreAvailable(compatibility,mergeResult.localWritableDomains)))
        ? {ok:false,unsupported:['agents'],reason:nativePlan.reason}
        : mergeResult.localWriteNeeded
        ? domainsWritableOnHost(compatibility, mergeResult.localWritableDomains)
        : {ok: true, unsupported: [], reason: compatibility.reason};
      const preparedPackages=domains.some(d=>d==='extensions'||d==='roles')?await stageSelectedPackages(localSnapshot,remoteSnapshot,b):[];
      attachSyncPackages(mergeResult,localSnapshot,remoteSnapshot,preparedPackages);
      const volume=packageVolume(preparedPackages,packageRecords(remoteSnapshot));
      const extensionPlan=domains.includes('extensions')?extensionInstallPlan(projectSelection(localSnapshot,b.selection).extensions,projectSelection(mergeResult.remoteTarget,b.selection).extensions):[];
      const localFingerprint = snapshotFingerprint(localSnapshot);
      const expectedSha = remoteRead?.sha || null;
      const planId = storePlan({
        type: 'sync',
        preparedPackages,
        expectedSha,
        localFingerprint,
        params: {...b, strategy, domains},
      });
      return {
        planId,
        expectedSha,
        localFingerprint,
        readOnlyChoices: false,
        counts: countPlanItems(mergeResult.planItems),
        items: mergeResult.planItems,
        conflicts: mergeResult.conflicts,
        blockedDomains: mergeResult.blockedDomains,
        extensionPlan,
        packageVolume:volume,
        localWriteNeeded: mergeResult.localWriteNeeded,
        remoteWriteNeeded: mergeResult.remoteWriteNeeded,
        hostCompatible: writableCheck.ok,
        hostReason: writableCheck.reason,
        snapshot: summary(mergeResult.remoteTarget),
      };
    });

    route('sync.commit', async (b) => {
      const plan = consumePlan(b.planId, 'sync');
      return await executeSyncCore(plan.params, {
        expectedShaOverride: plan.expectedSha,
        expectedLocalFp: plan.localFingerprint,
        decisions: b.decisions || {},
        preparedPackages:plan.preparedPackages,
      });
    });

    route('sync', async (b) => await executeSyncCore(b, {decisions: b.decisions || {}}));

    route('restore.preview', async (b) => {
      await assertNoPendingRecovery();
      const mode = ['remote', 'local', 'merge'].includes(b.mode) ? b.mode : 'remote';
      const mergePriority = ['manual', 'local', 'remote'].includes(b.mergePriority) ? b.mergePriority : null;
    if (mode === 'merge' && !mergePriority) throw new SyncError('合并恢复必须明确选择本地优先、备份优先或手动选择');
      const domains = b.domains !== undefined ? normalizeDomains(b.domains) : SYNC_DOMAINS;
      const cloudSnapshot = await indexed.readEnvelope(b.envelope,b.password,{domains,selection:b.selection,projectResources:true});
      const localSnapshot = await collectForRestore(b,cloudSnapshot,domains);
      const {compatibility} = await getHostAdapter(ctx, {hostHome: b.hostHome, dataDir: ctx.dataDir});
      const baseState = !b.source && b.repo ? await syncState.load(b.repo) : null;

      let items = [];
      let blockedDomains = [];
      let previewSummary = summary(cloudSnapshot);
      let targetWriteDomains = domains;
      const readOnlyChoices = mode !== 'merge' || mergePriority !== 'manual';

      if (mode === 'local') {
        previewSummary = summary(projectSelection(localSnapshot,b.selection));
        targetWriteDomains = [];
      } else if (mode === 'merge') {
        const merged = mergeSnapshots(baseState?.snapshot || null, localSnapshot, cloudSnapshot, {strategy: mergePriority,selection:b.selection,restoreMerge:true});
        const scope=restoreScope(compatibility,domains,cloudSnapshot);
        items = merged.planItems.filter(x=>scope.writable.includes(x.domain));
        blockedDomains = [...merged.blockedDomains,...scope.blocked];
        previewSummary = summary(merged.localTarget);
        targetWriteDomains = [...new Set([...merged.localWritableDomains,...(mergePriority==='manual'?items.map(x=>x.domain):[])])].filter(d=>scope.writable.includes(d));
      } else {
        const merged = mergeSnapshots(localSnapshot, localSnapshot, cloudSnapshot, {strategy: 'remote',selection:b.selection});
        const target = selectedWriteTarget(cloudSnapshot,localSnapshot,b.selection);
        previewSummary = summary(target);
        items = nativeRestorePlan(localSnapshot,target,merged.planItems.map((x) => ({...x, defaultChoice: 'remote'})));
        const scope = restoreScope(compatibility, domains, cloudSnapshot);
        targetWriteDomains = scope.writable;
        blockedDomains = [...merged.blockedDomains.filter(x=>x.domain!=='schedules'||!scope.writable.includes('schedules')), ...scope.blocked];
        items = items.filter(x => targetWriteDomains.includes(x.domain));
      }

      let nativeMixed=false;
      if(b.source && mode!=='local'){
        const scope=restoreScope(compatibility,domains,cloudSnapshot);
        const filePlan=fileRestorePlan({...b,mode,mergePriority},localSnapshot,cloudSnapshot,compatibility,scope.writable);
        items=[...items.filter(x=>!['agents','skills'].includes(x.domain)),...filePlan.items];
        blockedDomains.push(...filePlan.nativeBlocked);
        nativeMixed=Boolean(filePlan.nativeAgentChanges.length&&(targetWriteDomains.some(d=>d!=='agents')||filePlan.target.agents.length||filePlan.deletes.length));
        if(nativeMixed&&!mixedAgentRestoreAvailable(compatibility,targetWriteDomains))blockedDomains.push({domain:'agents',reason:'当前宿主缺少支持混合事务的受管运行时'});
        if(mode==='merge')targetWriteDomains=[...new Set([...targetWriteDomains.filter(d=>!['agents','skills'].includes(d)),...filePlan.changedDomains,...(mergePriority==='manual'?filePlan.items.map(x=>x.domain):[])])];
      }
      const writableCheck = nativeMixed && readOnlyChoices && !mixedAgentRestoreAvailable(compatibility,targetWriteDomains)
        ? {ok:false,unsupported:['agents'],reason:'原生助手配置与文件恢复需分开确认；请单独选择助手并排除其他写入项目'}
        : mode === 'remote' && targetWriteDomains.length === 0
        ? {ok: false, unsupported: domains, reason: '没有可恢复的数据域：' + compatibility.reason}
        : mode === 'local' || targetWriteDomains.length === 0
        ? {ok: true, unsupported: [], reason: compatibility.reason}
        : domainsWritableOnHost(compatibility, targetWriteDomains, true);

      const localFingerprint = restoreFingerprint(localSnapshot);
      const planId = storePlan({
        type: 'restore',
        localFingerprint,
        params: {...b, mode, mergePriority, domains},
      });
      return {
        planId,
        mode,
        mergePriority,
        readOnlyChoices,
        counts: countPlanItems(items),
        items,
        blockedDomains,
        writableDomains: targetWriteDomains,
        hostCompatible: writableCheck.ok,
        hostReason: writableCheck.reason,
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

    route('reveal', async (b) => {
      if (b.confirm !== true) {
        throw new SyncError('需明确确认显示凭据');
      }
      let envelope=b.envelope;
      if(b.snapshotId!==undefined){
        if(!onlineSource||onlineSource.id!==b.snapshotId||onlineSource.expires<Date.now())throw new SyncError('凭据查看会话已过期，请重新拉取');
        envelope=onlineSource.envelope;
      }
      const s = await indexed.readEnvelope(envelope,b.password,{domains:['providers'],providerId:b.id});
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
        let params = body.params ?? {};
        if (typeof params !== 'object' || Array.isArray(params)) {
          return respond({ok: false, error: 'RPC 参数必须是对象'}, 400);
        }
        try {
          if (typeof params.repo === 'string' && params.repo.trim()) params = {...params, repo: normalizeRepository(params.repo)};
          if (params.selection !== undefined) params = {...params,selection:normalizeSelection(params.selection)};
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

  // 助手联动：仅注册三个只读/预览工具；默认不读取 sessions/skills/schedules；助手预览编号与可执行计划池严格隔离
  if (typeof ctx.tools?.register === 'function') {
    const asText = (obj) => ({content: [{type: 'text', text: JSON.stringify(obj, null, 2)}]});
    const resolveAssistantDomains = (args = {}) => {
      const allowSensitive = args?.includeSensitiveDomains === true;
      const requested = args?.domains !== undefined ? normalizeDomains(args.domains) : DEFAULT_SELECTED_DOMAINS.filter(d => !ASSISTANT_SENSITIVE_DOMAINS.has(d));
      const allowed = [];
      const excludedSensitive = [];
      for (const d of requested) {
        if (ASSISTANT_SENSITIVE_DOMAINS.has(d) && !allowSensitive) {
          excludedSensitive.push(d);
          continue;
        }
        allowed.push(d);
      }
      return {domains: allowed.length > 0 ? allowed : ['providers'], excludedSensitive};
    };

    await ctx.tools.register({
      name: 'hanako_sync_status',
      description: '只读：获取 HanakoSync 当前脱敏同步状态、各数据域数量与未完成事务状态；默认不读取聊天记录、Skills 与定时任务，不返回凭据或原始配置。',
      parameters: {type: 'object', properties: {domains: {type: 'array', items: {type: 'string'}}}},
      sessionPermission: {readOnly: true},
      execute: async (args = {}) => {
        try {
          const {domains, excludedSensitive} = resolveAssistantDomains(args);
          const local = await collect(ctx, [], {allowEmpty: true, full: true, domains});
          const recovery = await journal.checkRecovery();
          const saved = await connection.load().catch(() => null);
          const state = saved?.repo ? await syncState.load(saved.repo).catch(() => null) : null;
          return asText({
            ok: true,
            version: '0.2.23',
            connectionConfigured: Boolean(saved?.repo),
            queriedDomains: domains,
            excludedSensitiveDomains: excludedSensitive,
            domains: summary(local).domains,
            domainStatus: local.domainStatus || null,
            needsRecovery: recovery.needsRecovery,
            pendingModelLoadVerification: Boolean(state?.pendingRestartVerification),
          });
        } catch (e) {
          return asText({ok: false, error: e instanceof SyncError ? e.message : hostFailure(e)});
        }
      },
    });

    await ctx.tools.register({
      name: 'hanako_sync_compare',
      description: '只读：比较本机与已配置私有仓库的脱敏配置差异统计；默认不读取聊天记录、Skills 与定时任务，不返回凭据或配置正文。',
      parameters: {type: 'object', properties: {domains: {type: 'array', items: {type: 'string'}}}},
      sessionPermission: {readOnly: true},
      execute: async (args = {}) => {
        try {
          const saved = await connection.load();
          if (!saved) {
            return asText({ok: false, error: '尚未保存同步仓库连接配置'});
          }
          const {domains, excludedSensitive} = resolveAssistantDomains(args);
          const remoteRead = await indexed.cloud(saved);
          if (!remoteRead) {
            return asText({ok: true, remoteExists: false, queriedDomains: domains, excludedSensitiveDomains: excludedSensitive, message: '远端仓库尚未上传快照'});
          }
          const localSnap = await collect(ctx, [], {allowEmpty: true, full: true, domains});
          const comparison=await indexed.compare(remoteRead,saved.password,localSnap,domains,null);
          const remoteSnap=comparison.catalog.snapshot;
          const providerDiff = comparison.diff.map(({id, state, localModels, remoteModels, remoteHasKey}) => ({
            id,
            state,
            localModelCount: localModels.length,
            remoteModelCount: remoteModels.length,
            remoteHasKey,
          }));
          return asText({
            ok: true,
            remoteExists: true,
            queriedDomains: domains,
            excludedSensitiveDomains: excludedSensitive,
            remoteCreatedAt: remoteSnap.createdAt,
            localDomains: summary(localSnap).domains,
            remoteDomains: summary(remoteSnap).domains,
            providerDiff,
            domainDiff: comparison.domainDiff,
          });
        } catch (e) {
          return asText({ok: false, error: e instanceof SyncError ? e.message : hostFailure(e)});
        }
      },
    });

    await ctx.tools.register({
      name: 'hanako_sync_preview',
      description: '只读预览：生成隔离的只读预览编号与脱敏差异统计（不可直接用于提交执行），默认不读取聊天记录、Skills 与定时任务，不落盘不上传。',
      parameters: {type: 'object', properties: {domains: {type: 'array', items: {type: 'string'}}, strategy: {type: 'string', enum: ['manual', 'local', 'remote']}}},
      sessionPermission: {readOnly: true},
      execute: async (args = {}) => {
        try {
          const saved = await connection.load();
          if (!saved) {
            return asText({ok: false, error: '尚未保存同步仓库连接配置'});
          }
          const {domains, excludedSensitive} = resolveAssistantDomains(args);
          const strategy = ['manual', 'local', 'remote'].includes(args?.strategy) ? args.strategy : 'manual';
          const remoteRead = await indexed.cloud(saved);
          const localSnap = await collect(ctx, [], {allowEmpty: Boolean(remoteRead), full: true, domains});
          const remoteSnap=await indexed.read(remoteRead,saved.password,{domains,local:localSnap});
          const baseState = await indexedBase(saved.repo,remoteRead);
          const mergeResult = mergeSnapshots(baseState?.snapshot || null, localSnap, remoteSnap, {strategy});
          while (assistantPreviewPlans.size >= 5) {
            assistantPreviewPlans.delete(assistantPreviewPlans.keys().next().value);
          }
          const previewId = 'assistant-preview-' + randomUUID();
          assistantPreviewPlans.set(previewId, {createdAt: Date.now(), domains, counts: countPlanItems(mergeResult.planItems)});
          return asText({
            ok: true,
            previewId,
            executable: false,
            queriedDomains: domains,
            excludedSensitiveDomains: excludedSensitive,
            counts: countPlanItems(mergeResult.planItems),
            blockedDomains: mergeResult.blockedDomains,
            localWriteNeeded: mergeResult.localWriteNeeded,
            remoteWriteNeeded: mergeResult.remoteWriteNeeded,
            items: mergeResult.planItems.map(({id, domain, kind, title, detail}) => ({id, domain, kind, title, detail})),
            note: '此预览编号仅供展示，不能直接用于执行提交；请在 HanakoSync 界面由用户亲自确认执行。',
          });
        } catch (e) {
          return asText({ok: false, error: e instanceof SyncError ? e.message : hostFailure(e)});
        }
      },
    });
  }

  return routeReceipt;
}

export default defineApp(async (sdk) => {
  await apply(sdk);
});
