import {sessionDays} from './portable-sessions.js';
// Bridge between the sanitized Hanako host snapshot and V4 immutable projects.
// Remote catalog reads never access project bodies; full host restore uses only
// explicitly selected projects. Legacy snapshot format is not a wire protocol here.
import {validateSnapshot,summary,localInventory} from './core.js';
import {SYNC_DOMAINS} from './host-store.js';
import {hasSelection,normalizeSelection,projectSelection} from './merge.js';
import {packageMeta,installedPackageHint} from './install-packages.js';
import {sanitizePortableExtensionRecord} from './host/adapter.js';
import {openIndexedRepository} from './indexed-repository.js';
import {makeDomainIndex,indexedRowIdentity} from './indexed-backup.js';
import {canReuseIndexedObservation} from './index-cache.js';

export const PROVIDER_FILES='@hanako-sync:provider-files';
const own=(x,k)=>Object.hasOwn(x,k);
const set=(o,k,v)=>Object.defineProperty(o,k,{value:v,enumerable:true,writable:true,configurable:true});
const validStatus=x=>['complete','partial','excluded','denied','failed','sealed'].includes(x)?x:'excluded';
const domainList=domains=>[...new Set(domains??SYNC_DOMAINS)].filter(d=>SYNC_DOMAINS.includes(d));
export function emptyIndexedSnapshot(){
  return {version:2,createdAt:new Date().toISOString(),scope:[],domainStatus:Object.fromEntries(SYNC_DOMAINS.map(d=>[d,'excluded'])),providers:[],providerFiles:{},agents:[],roles:[],settings:{},skills:[],extensions:[],schedules:[],workspaces:[],sessions:[]};
}
function entries(s,d){
  if(d==='settings')return Object.entries(s.settings||{});
  const list=(s[d]||[]).map(v=>[v.id,v]);
  if(d==='providers'){
    if(list.some(([id])=>id===PROVIDER_FILES))throw Error('供应商标识与保留索引冲突');
    if(Object.keys(s.providerFiles||{}).length)list.push([PROVIDER_FILES,s.providerFiles]);
  }
  return list;
}
function providerWithoutKey(v){const x={...v};delete x.apiKey;return x;}
function catalogFor(d,id,value,repo,fp){
  if(d==='providers'&&id===PROVIDER_FILES)return {kind:'provider-files'};
  const name=value?.profile?.name||value?.profile?.identity?.name||value?.name||value?.title||value?.meta?.title||id;
  const base={name:typeof name==='string'?name.slice(0,240):id,comparisonHash:d==='providers'?repo.fingerprint(providerWithoutKey(value)).hash:fp.hash};
  if(d==='providers'){
    const p=summary({providers:[value]}).providers[0];
    return {...base,provider:{id,models:p.models,baseUrl:p.baseUrl,api:p.api,hasKey:p.hasKey,isOAuth:p.isOAuth,paramCount:p.paramCount,mediaModels:p.mediaModels,mediaModelCount:p.mediaModelCount}};
  }
  if(d==='sessions')return {...base,archiveDays:sessionDays(value.messages)};
  if(d==='extensions'){
    const ext={id};
    for(const k of ['kind','name','version','installScope','hostEnabled','enabled','ref','source','inventoryFormat']){
      if(['string','boolean','number'].includes(typeof value[k]))ext[k]=value[k];
    }
    const portable=sanitizePortableExtensionRecord(value);if(portable?.source)ext.source=portable.source;
    const hint=installedPackageHint({source:{...value.packageHint,repository:value.packageHint?.repo,archive:{sha256:value.packageHint?.sha256,url:value.packageHint?.url}}});if(hint)ext.packageHint=hint;
    const pkg=packageMeta(value);if(pkg)ext.packageBackup=pkg;
    return {...base,extension:ext};
  }
  if(d==='roles'){
    if(value.resourceStatus==='partial')base.resourceStatus='partial';
    const installation=sanitizePortableExtensionRecord(value.installation);
    if(installation?.id===id&&installation.kind==='role'){
      const hint=installedPackageHint({source:{...value.installation.packageHint,archive:{sha256:value.installation.packageHint?.sha256,url:value.installation.packageHint?.url}}});
      base.role={installation:{...installation,installScope:value.installation.installScope,...(hint?{packageHint:hint}:{})}};
      const pkg=packageMeta(value);if(pkg)base.role.packageBackup=pkg;
    }
  }
  return base;
}
export function indexedSnapshotObservation(repo,snapshot,domains){
  validateSnapshot(snapshot);
  const observations={},readers={};
  for(const d of domainList(domains??snapshot.scope)){
    const rows=[],items=new Map();
    const status=validStatus(snapshot.domainStatus?.[d]??(snapshot.version===1&&d==='providers'?'complete':'excluded'));
    if(['complete','partial'].includes(status))for(const [id,value] of entries(snapshot,d)){
      const fp=repo.fingerprint(value),catalog=catalogFor(d,id,value,repo,fp);
      rows.push({id,name:catalog.name||id,status:'complete',...fp,catalog});
      items.set(id,()=>value);
    }
    observations[d]=makeDomainIndex(d,status,rows,{requireData:false});
    readers[d]=items;
  }
  return {observations,readers};
}
function selected(d,id,selection){
  const sel=normalizeSelection(selection);
  if(d==='providers'&&id===PROVIDER_FILES)return !(sel.items.providers?.length||sel.models.length||sel.mediaModels.length||sel.keys.length);
  return !sel.items[d]?.includes(id);
}
function insert(s,d,id,v){
  if(d==='settings')set(s.settings,id,v);
  else if(d==='providers'&&id===PROVIDER_FILES)s.providerFiles=v;
  else{if(v?.id!==id)throw Error('备份项目 ID 与正文不一致');s[d].push(v);}
}
export async function readIndexedSnapshot(repo,{domains=SYNC_DOMAINS,selection=null,local=null,providerId=null,projectResources=false}={}){
  const out=emptyIndexedSnapshot();
  if(!repo.sha)return null;
  if(repo.publishedAt)out.createdAt=repo.publishedAt;
  for(const d of domainList(domains)){
    const idx=await repo.domain(d);
    out.domainStatus[d]=idx.status==='sealed'?'partial':idx.status;
    if(['complete','partial'].includes(idx.status))out.scope.push(d);
    const localEntries=new Map(local?entries(local,d):[]);
    for(const row of idx.items){
      if(!selected(d,row.id,selection)||(providerId!==null&&(d!=='providers'||row.id!==providerId)))continue;
      if(row.status!=='complete')throw Error('所选项目不完整');
      const cached=localEntries.get(row.id);
      // Equality must include credentials and every portable field. Never
      // substitute a preview projection for a verified body.
      const fp=cached===undefined?null:repo.fingerprint(cached);
      let value;
      const sel=normalizeSelection(selection);
      const models=new Set(sel.models.filter(x=>x[0]===row.id).map(x=>x[1]));
      const omitKey=sel.keys.includes(row.id),media=new Set(sel.mediaModels.filter(x=>x[0]===row.id).map(x=>JSON.stringify(x.slice(1))));
      if(projectResources&&d==='providers'&&row.id!==PROVIDER_FILES&&(models.size||media.size||omitKey)){
        value=await repo.readProjectedProject(d,row.id,path=>{
          if(path[0]==='apiKey'&&omitKey)return false;
          if(path[0]==='modelSpecs'&&models.has(path[1]))return false;
          if(path[0]==='models'&&Array.isArray(path[1])&&path[1][0]==='id'&&models.has(path[1][1]))return false;
          if(path[0]==='extra'&&path[1]==='media'&&path[3]==='models'&&Array.isArray(path[4])&&path[4][0]==='id'&&media.has(JSON.stringify([path[2],path[4][1]])))return false;
          return true;
        },cached);
        if(value.modelSpecs&&!Object.keys(value.modelSpecs).length)delete value.modelSpecs;
        if(value.extra?.media){for(const [kind,conf] of Object.entries(value.extra.media))if(!conf.models?.length)delete value.extra.media[kind];if(!Object.keys(value.extra.media).length)delete value.extra.media;if(!Object.keys(value.extra).length)delete value.extra;}
      }else value=fp&&fp.hash===row.hash&&fp.size===row.size?structuredClone(cached):await repo.readProject(d,row.id,cached);
      insert(out,d,row.id,value);
    }
  }
  return validateSnapshot(out);
}
export async function indexedCatalog(repo,domains=SYNC_DOMAINS){
  const snapshot=emptyIndexedSnapshot(),rows={},providerStates=Object.create(null),providerCatalog=[];
  if(!repo.sha)return {snapshot,rows,summary:summary(snapshot),inventory:localInventory(snapshot)};
  if(repo.publishedAt)snapshot.createdAt=repo.publishedAt;
  for(const d of domainList(domains)){
    const idx=await repo.domain(d);rows[d]=idx.items;
    snapshot.domainStatus[d]=idx.status==='sealed'?'partial':idx.status;
    if(['complete','partial'].includes(idx.status))snapshot.scope.push(d);
    for(const row of idx.items){
      if(row.status!=='complete'||(d==='providers'&&row.id===PROVIDER_FILES))continue;
      const c=row.catalog;
      if(!c||typeof c!=='object')throw Error('备份目录摘要缺失');
      if(d==='providers'){
        const p=c.provider;
        if(!p||p.id!==row.id||!Array.isArray(p.models))throw Error('供应商目录摘要无效');
        snapshot.providers.push({id:p.id,models:p.models,baseUrl:p.baseUrl,api:p.api});
        providerStates[p.id]={hasKey:p.hasKey===true,isOAuth:p.isOAuth===true};providerCatalog.push(p);
      }else if(d==='settings')set(snapshot.settings,row.id,{});
      else if(d==='extensions')snapshot.extensions.push({...c.extension,id:row.id});
      else snapshot[d].push({id:row.id,name:c.name,...(d==='roles'?c.role||{}:{}),...(d==='sessions'?{archiveDays:c.archiveDays||[]}:{ }),...(c.resourceStatus?{resourceStatus:c.resourceStatus}:{})});
    }
  }
  Object.defineProperty(snapshot,'_runtimeMeta',{value:{providerKeyStates:providerStates},enumerable:false});
  const result=summary(snapshot),inventory=localInventory(snapshot);
  result.providers=providerCatalog;result.domains.mediaModels=providerCatalog.reduce((n,p)=>n+(p.mediaModelCount||0),0);
  inventory.providers=inventory.providers.map(p=>{const row=providerCatalog.find(x=>x.id===p.id);return {...p,mediaModels:row?.mediaModels||[],mediaModelCount:row?.mediaModelCount||0};});
  return {snapshot,rows,summary:result,inventory};
}
export async function compareIndexedSnapshot(repo,local,domains,selection){
  const catalog=await indexedCatalog(repo,[...new Set([...domainList(domains),'providers'])]);
  const left=projectSelection(local,selection),sel=normalizeSelection(selection),domainDiff={},diff=[];
  for(const d of domainList(domains)){
    const localMap=new Map(entries(left,d).filter(([id])=>id!==PROVIDER_FILES));
    const remoteMap=new Map((catalog.rows[d]||[]).filter(r=>r.id!==PROVIDER_FILES&&selected(d,r.id,selection)).map(r=>[r.id,r]));
    const counts={localCount:localMap.size,remoteCount:remoteMap.size,localOnly:0,remoteOnly:0,changed:0,same:0};
    for(const id of new Set([...localMap.keys(),...remoteMap.keys()])){
      const l=localMap.get(id),r=remoteMap.get(id),p=r?.catalog?.provider;
      let state;
      if(!r){counts.localOnly++;state='仅本地';}
      else if(!localMap.has(id)){counts.remoteOnly++;state='仅远端';}
      else{
        const partial=d==='providers'&&(sel.models.some(x=>x[0]===id)||sel.mediaModels.some(x=>x[0]===id));
        const same=!partial&&r.catalog?.comparisonHash===repo.fingerprint(d==='providers'?providerWithoutKey(l):l).hash;
        counts[same?'same':'changed']++;
        state=same?'配置一致（凭据未比较）':partial?'已筛选模型或媒体模型，执行预览时核对':d==='providers'&&JSON.stringify([...l.models].sort())!==JSON.stringify([...(p?.models||[])].sort())?'模型列表有差异':'配置有差异';
      }
      if(d==='providers')diff.push({id,state,localModels:l?.models||[],remoteModels:(p?.models||[]).filter(m=>!sel.models.some(x=>x[0]===id&&x[1]===m)),remoteHasKey:!!p?.hasKey});
    }
    if(d!=='providers')domainDiff[d]=counts;
  }
  return {catalog,diff,domainDiff};
}
export async function publishIndexedSnapshot(repo,snapshot,{domains=snapshot.scope,selection=null,expectedSha=repo.sha}={}){
  const {observations,readers}=indexedSnapshotObservation(repo,snapshot,domains),plan={};
  for(const [d,observation] of Object.entries(observations)){
    if(!['complete','partial'].includes(observation.status))continue;
    const old=await repo.domain(d),observed=new Set(observation.items.map(x=>x.id));
    const upserts=observation.items.filter(x=>selected(d,x.id,selection)).map(x=>({id:x.id,read:readers[d].get(x.id)}));
    const removals=d!=='workspaces'&&observation.status==='complete'?old.items.filter(x=>selected(d,x.id,selection)&&!observed.has(x.id)).map(x=>x.id):[];
    const authoritative=observation.status==='complete'&&old.items.every(x=>selected(d,x.id,selection))&&observation.items.every(x=>selected(d,x.id,selection));
    plan[d]={observation,upserts,removals,authoritative,recordEmpty:authoritative};
  }
  return repo.publish(plan,expectedSha);
}
export function pinIndexedTransport(transport,current){
  return {...transport,readIndexRoot:async()=>current};
}
export async function withIndexedRepository(transport,password,fn){
  const repo=await openIndexedRepository(transport,password);
  try{return await fn(repo);}finally{repo.close();}
}
// Trusted host adapters may supply a revision before body collection. Unknown
// revisions must read and hash. No plaintext is written to the metadata cache.
export async function observeIndexedSources(repo,cache,domain,sources,status='complete'){
  const previous=await cache.load().catch(()=>null),old=new Map((previous?.domains?.[domain]?.items||[]).map(x=>[x.id,x])),rows=[],readers=new Map(),metrics={bodyReads:0,cacheHits:0};
  for(const source of sources){
    let row=old.get(source.id);
    if(canReuseIndexedObservation(row,source)){metrics.cacheHits++;}
    else{
      const value=await source.read();metrics.bodyReads++;
      row={id:source.id,status:'complete',...repo.fingerprint(value)};
      if(source.trustedRevision===true&&source.size===row.size&&typeof source.sourceRevision==='string'&&typeof source.sourceIdentity==='string'){
        row.sourceRevision=source.sourceRevision;row.sourceIdentity=source.sourceIdentity;
      }
    }
    rows.push(row);readers.set(source.id,source.read);
  }
  const index=makeDomainIndex(domain,status,rows,{requireData:false});
  await cache.save({version:4,remoteRevision:repo.sha,domains:{...(previous?.domains||{}),[domain]:index}});
  return {index,readers,metrics};
}
