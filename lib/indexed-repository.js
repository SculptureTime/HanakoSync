// Indexed repository operation layer. Explicit confirmation remains the
// caller's responsibility; this layer never infers deletions from absence.
import {INDEX_DOMAINS,indexKey,newIndexSalt,loadTotalIndex,loadDomainIndex,makeDomainIndex,validateDomainIndex,compareDomainIndexes,indexedJsonFingerprint,stageIndexedJson,stageDomainIndex,stageTotalIndex,selectedIndexRows,readIndexedJson,indexedProjectScope,indexedScopedPut,indexedScopedGet,indexedRowIdentity} from './indexed-backup.js';

import {indexedRemoteReader} from './indexed-remote-cache.js';
import {createLocalIndexCache} from './index-cache.js';
import {stageProjectResources,readProjectResources} from './indexed-resources.js';

const empty=d=>makeDomainIndex(d,'complete',[]);
const domainOK=d=>INDEX_DOMAINS.includes(d);
function uniqueIds(list){
  const set=new Set(list);
  if(set.size!==list.length||list.some(x=>typeof x!=='string'||!x))throw Error('重复或无效的索引项目');
  return set;
}
function portableRow(row){
  const out={id:row.id,hash:row.hash,size:row.size,status:'complete'};
  for(const k of ['name','type','version','updatedAt','backupAt','path','dependencies','catalog']){
    if(Object.hasOwn(row,k))out[k]=row[k];
  }
  return out;
}
export async function openIndexedRepository(transport,password){
  const current=await transport.readIndexRoot();
  const salt=current?.root.salt||(transport.initialIndexSalt?await transport.initialIndexSalt():newIndexSalt()),key=await indexKey(password,salt);
  const readMetrics={resourcesLocal:0,resourcesDownloaded:0,indexCacheHits:0,remoteObjectReads:0,downloadedObjectBytes:0};
  const get=indexedRemoteReader(transport,key,readMetrics);
  let total;
  try{total=current?await loadTotalIndex(current.root,key,get):{version:4,domains:{}};}
  catch(e){key.fill(0);throw e;}
  let closed=false,committed=false,busy=false;

  const domainCache=new Map();
  const check=()=>{if(closed)throw Error('索引会话已关闭');};
  async function domain(d){
    check();if(!domainOK(d))throw Error('无效数据域');
    if(!domainCache.has(d)){
      const index=await loadDomainIndex(total,d,key,get)||(current?makeDomainIndex(d,'excluded',[]):empty(d));
      for(const row of index.items)if(row.project?.scope!==indexedProjectScope(d,row.id,key)+'/indexes')throw Error('项目索引路径无效，请重新备份');
      domainCache.set(d,index);
    }
    return domainCache.get(d);
  }
  async function preview(local,base={}){
    check();const results={};
    for(const [d,observed] of Object.entries(local)){
      validateDomainIndex(observed,d,{requireData:false});
      results[d]=compareDomainIndexes(observed,await domain(d),base[d]||null);
    }
    return results;
  }
  // The plan contains only explicitly approved item IDs and deferred readers.
  // All data hashes are rechecked before staging; unchanged remote items
  // reuse their published descriptors without reading their encrypted bodies.
  async function publish(plan,expectedSha){
    check();if(committed||busy)throw Error('索引会话已提交或正在提交，请重新打开');
    if(expectedSha!==(current?.sha||null))throw Error('索引预览版本不一致，请重新比较');
    busy=true;let batchPromise=null;
    try{
      const latest=await transport.readIndexRoot();
      if((latest?.sha||null)!==expectedSha)throw Error('远端索引已变化，请重新比较');
      const confirmed=new Map(),knownChunks=new Set();
      const next={...total.domains},metrics={bodyReads:0,bodyBytes:0,objectsUploaded:0,objectsReused:0,uploadedBytes:0,resourcesStaged:0,resourcesReused:0,chunksReusedBeforeEncryption:0};
      async function put(id,text,scope){
        const identity=JSON.stringify([scope??null,id]);
        if(confirmed.has(identity)){await confirmed.get(identity);metrics.objectsReused++;return;}
        const task=(async()=>{if(!batchPromise)batchPromise=Promise.resolve(transport.beginIndexBatch?.(expectedSha)||null);const batch=await batchPromise;const created=await (batch||transport).putIndexObject(id,text,scope);
          if(created){metrics.objectsUploaded++;metrics.uploadedBytes+=Buffer.byteLength(text);}else metrics.objectsReused++;})();
        confirmed.set(identity,task);
        try{await task;}catch(e){confirmed.delete(identity);throw e;}
      }
      let changed=false;
      for(const [d,action] of Object.entries(plan)){
        if(!domainOK(d)||!action)throw Error('无效数据域');
        const observation=validateDomainIndex(action.observation,d,{requireData:false});
        const old=await domain(d),rows=new Map(old.items.map(r=>[r.id,r])),observed=new Map(observation.items.map(r=>[r.id,r]));
        const upserts=action.upserts||[],removals=action.removals||[];
        const ids=uniqueIds(upserts.map(x=>x.id)),deleted=uniqueIds(removals);
        for(const id of deleted){
          if(ids.has(id)||observation.status!=='complete'||observed.has(id))throw Error('不可根据不完整或仍存在的观察删除远端项目');
        }
        if(!['complete','partial'].includes(observation.status)&&(ids.size||deleted.size))throw Error('数据域不可写');
        let domainChanged=false;
        for(const item of upserts){
          const row=observed.get(item.id),prior=rows.get(item.id);
          if(!row||row.status!=='complete')throw Error('所选本地项目不完整');
          if(prior&&prior.status==='complete'&&indexedRowIdentity(prior)===indexedRowIdentity(row))continue;
          if(prior&&observation.status!=='complete')throw Error('部分采集不得覆盖远端已有项目');
          const scope=indexedProjectScope(d,item.id,key),indexScope=scope+'/indexes';
          const previous=prior?.status==='complete'?await projectData(d,prior):null;
          let resources;
          if(previous&&prior.hash===row.hash&&prior.size===row.size){
            resources=previous.resources;
          }else{
            if(typeof item.read!=='function')throw Error('所选项目缺少正文读取器');
            const value=await item.read();metrics.bodyReads++;
            const actual=indexedJsonFingerprint(value,key);metrics.bodyBytes+=actual.size;
            if(actual.hash!==row.hash||actual.size!==row.size)throw Error('预览后本地项目已变化，请重新比较');
            resources=await stageProjectResources(value,key,scope,put,previous?.resources||null,metrics,{flatMap:d==='providers'&&item.id==='@hanako-sync:provider-files',concurrency:transport.indexConcurrency||1,knownChunks,get});
          }
          const entry=portableRow(row);
          const project={...await stageIndexedJson({version:4,domain:d,row:entry,resources},key,indexedScopedPut(put,indexScope)),scope:indexScope};
          rows.set(item.id,{...entry,project});domainChanged=true;
        }
        for(const id of deleted)if(rows.delete(id))domainChanged=true;
        if(action.recordEmpty===true&&!Object.hasOwn(total.domains,d)&&observation.status==='complete'&&!observation.items.length)domainChanged=true;
        const authoritative=action.authoritative===true&&observation.status==='complete'&&rows.size===observed.size&&[...rows].every(([id,row])=>observed.has(id)&&indexedRowIdentity(row)===indexedRowIdentity(observed.get(id)));
        if(authoritative&&old.status!=='complete')domainChanged=true;
        if(domainChanged){
          const status=authoritative||((!Object.hasOwn(total.domains,d)||old.status==='complete')&&observation.status==='complete')?'complete':'partial';
          next[d]=await stageDomainIndex(makeDomainIndex(d,status,[...rows.values()]),key,put);changed=true;
        }
      }
      if(!changed)return {sha:expectedSha,unchanged:true,metrics};
      const root=await stageTotalIndex(next,key,salt,put);
      const batch=await batchPromise;
      if(batch)metrics.batch=await batch.finish();
      const result=await transport.publishIndexRoot(root,expectedSha,metrics.batch?.branch);
      committed=true;
      return {...result,root,metrics};
    }finally{if(batchPromise)try{await (await batchPromise)?.abort();}catch{}busy=false;}
  }
  async function projectData(d,row){
    const scope=indexedProjectScope(d,row.id,key),indexScope=scope+'/indexes';
    if(row.project?.scope!==indexScope)throw Error('项目索引路径无效');
    const project=await readIndexedJson(row.project,key,indexedScopedGet(get,indexScope));
    if(project?.version!==4||project.domain!==d||project.row?.id!==row.id||
       indexedRowIdentity(project.row)!==indexedRowIdentity(row)||project.row.status!==row.status||
       project.resources?.version!==2)throw Error('项目索引与目录不一致');
    return project;
  }
  async function readProject(d,id,local){
    check();const row=(await domain(d)).items.find(r=>r.id===id);
    if(!row||row.status!=='complete')throw Error('所选备份项目不存在或不完整');
    const project=await projectData(d,row);
    const value=await readProjectResources(project.resources,key,indexedProjectScope(d,id,key),get,{local,metrics:readMetrics,concurrency:transport.indexConcurrency||1,flatMap:d==='providers'&&id==='@hanako-sync:provider-files'});
    const fp=indexedJsonFingerprint(value,key);
    if(fp.hash!==row.hash||fp.size!==row.size)throw Error('项目正文完整性校验失败');
    return value;
  }
  async function readProjectedProject(d,id,include,local){
    check();const row=(await domain(d)).items.find(r=>r.id===id);
    if(!row||row.status!=='complete'||typeof include!=='function')throw Error('所选备份项目不存在或不完整');
    const project=await projectData(d,row);
    return readProjectResources(project.resources,key,indexedProjectScope(d,id,key),get,{include,local,metrics:readMetrics,concurrency:transport.indexConcurrency||1});
  }
  // Full graph verification deliberately bypasses cached remote objects.
  async function audit(){
    check();const fresh={...transport,indexCacheDir:null};
    const checked=await openIndexedRepository({...fresh,readIndexRoot:async()=>current},password);
    const result={projects:0,domains:0,issues:[],remoteObjectReads:0,downloadedObjectBytes:0};
    try{
      for(const d of Object.keys(total.domains)){
        let index;try{index=await checked.domain(d);result.domains++;}
        catch{result.issues.push({domain:d,reason:'目录索引缺失或损坏'});continue;}
        for(const row of index.items){
          try{await checked.readProject(d,row.id);for(const dep of row.dependencies||[]){const target=(await checked.domain(dep.domain)).items.find(x=>x.id===dep.id);if(target?.status!=='complete')throw Error('依赖缺失');}result.projects++;}
          catch{result.issues.push({domain:d,id:row.id,reason:'项目、资源分片或依赖缺失/损坏'});}
        }
      }
      return {...result,...checked.readMetrics,ok:result.issues.length===0};
    }finally{checked.close();}
  }
  async function* restore(selection){
    check();const queue=[...selection],seen=new Set(),resolved=[];
    for(let i=0;i<queue.length;i++){
      const {domain:d,id}=queue[i],identity=JSON.stringify([d,id]);
      if(seen.has(identity))continue;seen.add(identity);
      const row=(await domain(d)).items.find(r=>r.id===id);
      if(!row||row.status!=='complete')throw Error('所选备份项目或依赖不完整');
      resolved.push({d,id});queue.push(...(row.dependencies||[]));
    }
    for(const {d,id} of resolved)yield {domain:d,id,value:await readProject(d,id)};
  }
  return {sha:current?.sha||null,root:current?.root||null,publishedAt:total.publishedAt||null,salt,cache:(dataDir,scope)=>{check();return createLocalIndexCache(dataDir,scope,key);},readProject,readProjectedProject,readMetrics,audit,fingerprint:value=>{check();return indexedJsonFingerprint(value,key);},domain,preview,publish,restore,close(){if(busy)throw Error('索引正在提交');closed=true;key.fill(0);}};
}
