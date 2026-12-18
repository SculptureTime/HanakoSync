import {packageRecords} from './install-packages.js';
// App-facing V4 workflow. Remote source handles pin an immutable root;
// the password is rechecked on every read. Offline imports are local-only.
import {randomUUID,createHash} from 'node:crypto';
import {packageKey,packagePlaintext,streamMeta} from './package-stream.js';
import {SyncError,summary,localInventory,validateSnapshot} from './core.js';
import {normalizeSelection,projectSelection} from './merge.js';
import {SYNC_DOMAINS} from './host-store.js';
import {withIndexedRepository,pinIndexedTransport,indexedCatalog,readIndexedSnapshot,publishIndexedSnapshot,compareIndexedSnapshot,indexedSnapshotObservation,PROVIDER_FILES} from './indexed-snapshot.js';
import {normalizeRepository} from './github.js';
import {pendingIndexSalt,clearPendingIndexSalt} from './indexed-remote-cache.js';
import {indexedRowIdentity} from './indexed-backup.js';
import {startIndexedOfflineImport,importIndexedEnvelope,exportIndexedOffline,OFFLINE_INDEX_MAGIC,listIndexedOfflineHistory,importIndexedHistory} from './indexed-offline.js';

const prefix='hanako-index-source:';
const ttl=30*60*1000;
const excluded=(d,id,sel)=>d==='providers'&&id===PROVIDER_FILES?Boolean(sel.items.providers?.length||sel.models.length||sel.mediaModels.length||sel.keys.length):Boolean(sel.items[d]?.includes(id));
export function createIndexedAppService({dataDir,github,packageStore}){
  const sources=new Map(),imports=new Map();
  async function prune(){
    for(const [id,s] of sources)if(s.expires<Date.now()){sources.delete(id);await s.close?.();}
    for(const [id,s] of imports)if(s.expires<Date.now()){imports.delete(id);await s.session.close();}
  }
  async function remember(source){
    await prune();
    while(sources.size>=8){const id=sources.keys().next().value,s=sources.get(id);sources.delete(id);await s.close?.();}
    const id=prefix+randomUUID();sources.set(id,{...source,expires:Date.now()+ttl});return id;
  }
  function remoteTransport(b){const scope=normalizeRepository(b.repo).toLowerCase();return {...github(b),indexCacheDir:dataDir,indexCacheScope:scope,initialIndexSalt:()=>pendingIndexSalt(dataDir,scope)};}
  async function cloud(b){
    const transport=remoteTransport(b),current=await transport.readIndexRoot();
    if(!current)return null;
    await clearPendingIndexSalt(dataDir,transport.indexCacheScope).catch(()=>{});
    return {...current,transport:pinIndexedTransport(transport,current),kind:'cloud'};
  }
  async function cloudAt(b){
    const transport=remoteTransport(b),historical=await transport.readIndexHistorySource(b.historyCommit),current=historical.current;
    // Bypass persistent object cache so a missing historical object cannot be
    // masked by a cache populated from another Git commit.
    const pinned={...transport,...historical.transport,indexCacheDir:null};
    return {...current,transport:pinIndexedTransport(pinned,current),kind:'cloud'};
  }
  async function read(source,password,opts){
    if(!source)return null;
    return withIndexedRepository(source.transport,password,repo=>readIndexedSnapshot(repo,opts));
  }
  async function catalog(source,password,domains=SYNC_DOMAINS){
    return withIndexedRepository(source.transport,password,r=>indexedCatalog(r,domains));
  }
  async function compare(source,password,local,domains,selection){
    return withIndexedRepository(source.transport,password,async r=>({...await compareIndexedSnapshot(r,local,domains,selection),metrics:{...r.readMetrics,transport:source.transport.indexMetrics?.()||null}}));
  }
  async function write(b,snapshot,domains,selection,expectedSha){
    validateSnapshot(snapshot);
    const transport=remoteTransport(b);
    return withIndexedRepository(transport,b.password,async repo=>{
      const result=await publishIndexedSnapshot(repo,snapshot,{domains,selection,expectedSha});
      const root=result.root||repo.root;
      if(!root)throw new SyncError('没有可提交的完整备份数据');
      await clearPendingIndexSalt(dataDir,transport.indexCacheScope).catch(()=>{});
      const current={sha:result.sha,root};
      return {...result,root,source:{...current,transport:pinIndexedTransport(transport,current),kind:'cloud'}};
    });
  }
  async function matches(source,password,snapshot,domains,selection){
    if(!source)return false;
    return withIndexedRepository(source.transport,password,async repo=>{
      const {observations}=indexedSnapshotObservation(repo,snapshot,domains),sel=normalizeSelection(selection);
      for(const [d,obs] of Object.entries(observations)){
        if(!['complete','partial'].includes(obs.status))continue;
        const old=(await repo.domain(d)).items.filter(r=>!excluded(d,r.id,sel)),wanted=obs.items.filter(r=>!excluded(d,r.id,sel));
        const map=new Map(old.map(r=>[r.id,r]));
        if(obs.status==='complete'&&old.length!==wanted.length)return false;
        if(wanted.some(r=>!map.has(r.id)||indexedRowIdentity(r)!==indexedRowIdentity(map.get(r.id))))return false;
      }
      return true;
    });
  }
  async function sourceFor(envelope,password,{rememberInline=false}={}){
    await prune();
    if(typeof envelope==='string'&&envelope.startsWith(prefix)){
      const s=sources.get(envelope);if(!s)throw new SyncError('备份来源已过期，请重新读取备份');
      return {source:s,envelope,temporary:false};
    }
    if(typeof envelope!=='string'||!envelope.startsWith(OFFLINE_INDEX_MAGIC+'\n'))throw new SyncError('不支持的备份协议，请重新备份');
    const imported=await importIndexedEnvelope(dataDir,envelope,password,packageStore);
    const source={kind:'offline',transport:imported.transport,root:imported.root,close:imported.close};
    if(rememberInline)return {source,envelope:await remember(source),temporary:false};
    return {source,envelope,temporary:true};
  }
  async function readEnvelope(envelope,password,opts){
    const {source,temporary}=await sourceFor(envelope,password);
    try{return await read(source,password,opts);}finally{if(temporary)await source.close();}
  }
  async function workspaceDefinition(envelope,password,id){
    const {source,temporary}=await sourceFor(envelope,password);
    try{return await withIndexedRepository(source.transport,password,async repo=>repo.readProject('workspaces',id));}
    finally{if(temporary)await source.close();}
  }
  async function scheduleDefinition(envelope,password,id){
    if(typeof id!=='string'||!id||id.length>256)throw new SyncError('任务标识无效');
    const {source,temporary}=await sourceFor(envelope,password);
    try{return await withIndexedRepository(source.transport,password,async repo=>{
      const row=(await repo.domain('schedules')).items.find(x=>x.id===id);
      if(!row||row.status!=='complete')throw new SyncError('任务备份不存在或不完整');
      const v=await repo.readProject('schedules',id);
      if(v?.id!==id)throw new SyncError('任务备份身份不匹配');
      return v;
    });}finally{if(temporary)await source.close();}
  }
  async function inventory(envelope,password){
    const s=await sourceFor(envelope,password,{rememberInline:true});
    return {envelope:s.envelope,catalog:await catalog(s.source,password),kind:s.source.kind};
  }
  async function historyInventory(id,password){
    const imported=await importIndexedHistory(dataDir,id,password,packageStore);
    const source={kind:'offline',transport:imported.transport,root:imported.root,close:imported.close};
    try{return {envelope:await remember(source),catalog:imported.catalog,kind:'offline'};}catch(e){await source.close();throw e;}
  }
  async function start(root,password){
    await prune();
    for(const x of imports.values())await x.session.close();
    imports.clear();
    const importId=randomUUID(),session=await startIndexedOfflineImport(dataDir,root,password,packageStore);
    imports.set(importId,{session,expires:Date.now()+ttl});return {importId};
  }
  async function put(importId,record){
    await prune();const x=imports.get(importId);
    if(!x)throw new SyncError('离线文件导入已过期');
    await x.session.put(record);x.expires=Date.now()+ttl;return {stored:true};
  }
  async function finish(importId){
    await prune();const x=imports.get(importId);
    if(!x)throw new SyncError('离线文件导入已过期');
    imports.delete(importId);
    try{
      const imported=await x.session.finish();
      const envelope=await remember({kind:'offline',transport:imported.transport,root:imported.root,close:imported.close});
      return {verified:true,envelope};
    }catch(e){await x.session.close();throw e;}
  }
  async function abort(importId){
    const x=imports.get(importId);imports.delete(importId);await x?.session.close();return {closed:true};
  }
  async function audit(b){
    const source=await cloud(b);if(!source)throw new SyncError('GitHub 仓库暂无备份');
    return withIndexedRepository({...source.transport,indexCacheDir:null},b.password,async r=>{
      const result=await r.audit(),keys=new Map(),seen=new Set();let packages=0;
      try{
        const catalog=await indexedCatalog(r,['extensions','roles']);
        for(const record of packageRecords(catalog.snapshot)){
          const meta=streamMeta(record.packageBackup?.stream);if(!meta)continue;
          const identity=meta.salt+':'+meta.root;if(seen.has(identity))continue;seen.add(identity);
          try{
            if(!keys.has(meta.salt))keys.set(meta.salt,await packageKey(b.password,meta.salt));
            for await(const _ of packagePlaintext(record,keys.get(meta.salt),id=>source.transport.readPackageObject(id))){}
            packages++;
          }catch{result.issues.push({domain:'packages',id:record.id,reason:'安装包分片缺失或完整性校验失败'});}
        }
      }catch{result.issues.push({domain:'packages',reason:'无法读取角色或扩展安装包引用'});}
      finally{for(const key of keys.values())key.fill(0);}
      return {...result,packages,ok:result.issues.length===0,transport:source.transport.indexMetrics?.()||null};
    });
  }
  async function maintenance(b){
    const api=github(b),inventory=await api.maintenanceInventory(),reachable=new Set(),roots=new Set();
    let versions=0;
    async function visit(source){
      const current=source.current,identity=current.root.salt+':'+current.root.root;
      if(roots.has(identity))return;
      const transport={...source.transport,indexCacheDir:null,
        readIndexObject:async(id,scope)=>{reachable.add(api.indexObjectPath(id,scope));return source.transport.readIndexObject(id,scope);},
        readPackageObject:async id=>{reachable.add(api.packagePath(id));return source.transport.readPackageObject(id);}};
      await withIndexedRepository(pinIndexedTransport(transport,current),b.password,async r=>{
        const audit=await r.audit();if(!audit.ok)throw new SyncError('历史或当前备份损坏，停止清理');
        const catalog=await indexedCatalog(r,['extensions','roles']);
        for(const record of packageRecords(catalog.snapshot)){
          const meta=streamMeta(record.packageBackup?.stream);if(!meta)continue;
          const key=await packageKey(b.password,meta.salt);
          try{for await(const _ of packagePlaintext(record,key,id=>transport.readPackageObject(id))){}}
          finally{key.fill(0);}
        }
      });
      roots.add(identity);versions++;
    }
    await visit(inventory.root);
    const commits=new Set();
    for(let page=1;;page++){
      const result=await api.listIndexHistory(page,inventory.head);
      for(const row of result.items){if(commits.has(row.id))throw new SyncError('历史分页重复，停止清理');commits.add(row.id);await visit(await api.readIndexHistorySource(row.id));}
      if(!result.hasMore)break;
    }
    const candidates=inventory.files.filter(x=>!reachable.has(x.path)).sort((a,b)=>a.path.localeCompare(b.path));
    const fingerprint=createHash('sha256').update(JSON.stringify([inventory.head,candidates.map(x=>[x.path,x.sha])])).digest('hex');
    const report={versions,referenced:reachable.size,candidates:candidates.length,bytes:candidates.reduce((n,x)=>n+(x.size||0),0),fingerprint};
    if(b.fingerprint!==undefined){
      if(b.fingerprint!==fingerprint)throw new SyncError('清理范围已变化，请重新预览');
      return {...report,...await api.maintenanceDelete(inventory,candidates.map(x=>x.path))};
    }
    return report;
  }
  async function clear(){
    for(const s of sources.values())await s.close?.();
    for(const x of imports.values())await x.session.close();
    sources.clear();imports.clear();
  }
  return {cloud,cloudAt,read,catalog,compare,write,matches,audit,maintenance,remember,readEnvelope,scheduleDefinition,workspaceDefinition,inventory,historyInventory,localHistory:()=>listIndexedOfflineHistory(dataDir),cloudHistory:b=>github(b).listIndexHistory(b.page),start,put,finish,abort,clear,exportOffline:(snapshot,password)=>exportIndexedOffline(dataDir,snapshot,password,packageStore)};
}
// Catalog is a presentation-only projection. It must never be passed into
// the transactional host writer or field-level merge engine.
export function selectedCatalogSummary(catalog,selection,domains){
  const sel=normalizeSelection(selection),snapshot=projectSelection(catalog.snapshot,selection);
  const result=summary(snapshot),scope=new Set(domains||SYNC_DOMAINS);
  result.providers=catalog.summary.providers.filter(p=>scope.has('providers')&&!sel.items.providers?.includes(p.id)).map(p=>({
    ...p,models:p.models.filter(m=>!sel.models.some(x=>x[0]===p.id&&x[1]===m)),mediaModels:(p.mediaModels||[]).filter(m=>!sel.mediaModels.some(x=>x[0]===p.id&&x[1]===m.kind&&x[2]===m.id)),mediaModelCount:Array.isArray(p.mediaModels)?p.mediaModels.filter(m=>!sel.mediaModels.some(x=>x[0]===p.id&&x[1]===m.kind&&x[2]===m.id)).length:p.mediaModelCount||0,hasKey:p.hasKey&&!sel.keys.includes(p.id)
  }));
  result.domains.providers=result.providers.length;
  result.domains.models=result.providers.reduce((n,p)=>n+p.models.length,0);
  result.domains.mediaModels=result.providers.reduce((n,p)=>n+(p.mediaModelCount||0),0);
  for(const d of SYNC_DOMAINS)if(!scope.has(d)){result.domains[d]=0;result.domainStatus[d]='excluded';}
  result.scope=result.scope.filter(d=>scope.has(d));
  return result;
}
