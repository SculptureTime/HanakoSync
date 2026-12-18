import {sessionEntryDay} from './portable-sessions.js';
// Project resource manifest: independently addressed configuration, files, models,
// credentials, extension stores and package references. No host filesystem access.
import {createHmac} from 'node:crypto';
import {canonicalIndexedJson,indexedJsonFingerprint,stageIndexedJson,readIndexedJson,indexedScopedPut,indexedScopedGet,indexedChunkIds} from './indexed-backup.js';

const record=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const own=(x,k)=>Object.hasOwn(x,k);
const set=(o,k,v)=>Object.defineProperty(o,k,{value:v,enumerable:true,writable:true,configurable:true});
const hex=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const fail=()=>new Error('项目资源索引无效');
const MAPS=new Set(['files','images','avatars','modelSpecs','resources','attachments','values','providerFiles']);
const SPECIAL=new Set(['models','extra','userConfig','packageBackup','apiKey','credentials','media','stores','headers']);
function opaque(key,path){return createHmac('sha256',key.subarray(32)).update('hanako-sync:index:resource:v1\0').update(canonicalIndexedJson(path)).digest('hex');}
function scopeFor(scope,path,key){
  const kind=path.includes('media')?'media-models':path.includes('modelSpecs')||path.includes('models')?'models':'resources';
  return scope+'/'+kind+'/'+opaque(key,path)+'/chunks';
}
// Separate stable file/model/store keys, while grouping small ordinary fields.
// The shape contains only resource references, never raw configuration values.
export function partitionIndexedProject(input,{flatMap=false}={}){
  const value=input,parts=new Map();
  function part(path,value){const id=canonicalIndexedJson(path);if(parts.has(id))throw fail();parts.set(id,{path,value});return ['part',id];}
  function walk(v,path,mode){
    if(mode==='session-days'&&Array.isArray(v)){
      const days=new Map(),order=[];
      for(const e of v){const day=sessionEntryDay(e);if(!days.has(day))days.set(day,[]);order.push(day);days.get(day).push(e);}
      return ['session-days',[...days].sort(([a],[b])=>a.localeCompare(b)).map(([day,entries])=>[day,part([...path,day],entries)]),order];
    }
    if(mode==='map'&&record(v))return ['object',Object.keys(v).sort().filter(k=>v[k]!==undefined&&typeof v[k]!=='function'&&typeof v[k]!=='symbol').map(k=>[k,part([...path,k],v[k])])];
    if(mode==='array'&&Array.isArray(v)){
      const seen=new Set();
      return ['array',Array.from(v,(raw,i)=>{const x=raw===undefined||typeof raw==='function'||typeof raw==='symbol'?null:raw;
        let id=typeof x==='string'?x:record(x)?(x.id??x.modelId??x.target?.id??(x.scope?JSON.stringify([x.scope,x.agentId??null]):null)):null;
        if(typeof id!=='string'||seen.has(id))id=null;
        if(id!==null)seen.add(id);
        const p=[...path,id===null?['position',i]:['id',id]];
        return record(x)&&own(x,'values')?walk(x,p,'group'):part(p,x);
      })];
    }
    if(mode==='group'&&record(v)){
      const ordinary=Object.create(null),children=[];
      for(const k of Object.keys(v).sort()){
        const x=v[k],p=[...path,k];if(x===undefined||typeof x==='function'||typeof x==='symbol')continue;
        if(k==='messages'&&v.meta?.syncEntryFormat==='session:entries'&&Array.isArray(x))children.push([k,walk(x,p,'session-days')]);
        else if(MAPS.has(k)&&record(x))children.push([k,walk(x,p,'map')]);
        else if((['models','stores'].includes(k)||k==='connectors'&&path[0]==='data')&&Array.isArray(x))children.push([k,walk(x,p,'array')]);
        else if((['extra','userConfig','media'].includes(k)||path.at(-1)==='media'||k==='data'&&Array.isArray(x?.connectors))&&record(x))children.push([k,walk(x,p,'group')]);
        else if(SPECIAL.has(k)||MAPS.has(k))children.push([k,part(p,x)]);
        else set(ordinary,k,x);
      }
      return ['group',part([...path,['fields']],ordinary),children];
    }
    return part(path,v);
  }
  return {shape:walk(value,[],flatMap?'map':'group'),parts};
}
// Keep resource pages in their project directory, share only authenticated
// content chunks by keyed content ID across this encrypted repository.
const sharedPut=(put,scope)=>(id,text,type)=>put(id,text,type==='chunk'?undefined:scope);
const sharedGet=(get,scope)=>(id,type)=>get(id,type==='chunk'?undefined:scope);
function validateManifest(manifest,scope,key){
  if(manifest?.version!==2||!Array.isArray(manifest.resources)||!Array.isArray(manifest.shape))throw fail();
  const byId=new Map();
  for(const r of manifest.resources){
    if(!r||!Array.isArray(r.path)||typeof r.id!=='string'||r.id!==canonicalIndexedJson(r.path)||byId.has(r.id)||!hex(r.data?.hash)||r.data.scope!==scopeFor(scope,r.path,key)||r.data.pool!=='shared')throw fail();
    byId.set(r.id,r);
  }
  return byId;
}
export async function stageProjectResources(value,key,scope,put,previous=null,metrics=null,options={}){
  const {shape,parts}=partitionIndexedProject(value,options),old=previous?validateManifest(previous,scope,key):new Map(),resources=[];
  for(const [id,p] of parts){
    const fp=indexedJsonFingerprint(p.value,key),prior=old.get(id);
    let data;
    if(prior&&prior.data.hash===fp.hash&&prior.data.size===fp.size){data=prior.data;if(metrics)metrics.resourcesReused++;}
    else{
      const s=scopeFor(scope,p.path,key);
      const knownChunks=options.knownChunks||new Set();
      if(prior&&options.get){for await(const id of indexedChunkIds(prior.data,key,sharedGet(options.get,prior.data.scope)))knownChunks.add(id);}
      data={...await stageIndexedJson(p.value,key,sharedPut(put,s),{concurrency:options.concurrency||1,knownChunks,onChunkReuse:()=>{if(metrics)metrics.chunksReusedBeforeEncryption=(metrics.chunksReusedBeforeEncryption||0)+1;}}),scope:s,pool:'shared'};
      if(metrics)metrics.resourcesStaged++;
    }
    resources.push({id,path:p.path,data});
  }
  return {version:2,shape,resources};
}
export async function readProjectResources(manifest,key,scope,get,{include=null,local=undefined,metrics=null,concurrency=1,flatMap=false}={}){
  const rows=validateManifest(manifest,scope,key),seen=new Set(),skip=Symbol('excluded-resource');
  const candidates=local===undefined?new Map():partitionIndexedProject(local,{flatMap}).parts;
  async function read(node){
    if(!Array.isArray(node))throw fail();
    if(node[0]==='part'){
      const r=rows.get(node[1]);if(node.length!==2||!r||seen.has(r.id))throw fail();seen.add(r.id);
      if(include&&!include(r.path))return skip;
      const candidate=candidates.get(r.id);
      if(candidate){const fp=indexedJsonFingerprint(candidate.value,key);if(fp.hash===r.data.hash&&fp.size===r.data.size){if(metrics)metrics.resourcesLocal++;return structuredClone(candidate.value);}}
      if(metrics)metrics.resourcesDownloaded++;
      return readIndexedJson(r.data,key,sharedGet(get,r.data.scope),{concurrency});
    }
    if(node[0]==='session-days'){
      if(node.length!==3||!Array.isArray(node[1])||!Array.isArray(node[2]))throw fail();
      const days=new Map();
      for(const pair of node[1]){
        if(!Array.isArray(pair)||pair.length!==2||typeof pair[0]!=='string'||days.has(pair[0]))throw fail();
        const entries=await read(pair[1]);if(entries===skip){days.set(pair[0],null);continue;}
        if(!Array.isArray(entries)||entries.some(e=>sessionEntryDay(e)!==pair[0]))throw fail();days.set(pair[0],{entries,index:0});
      }
      const out=[];
      for(const day of node[2]){if(!days.has(day))throw fail();const row=days.get(day);if(!row)continue;if(row.index>=row.entries.length)throw fail();out.push(row.entries[row.index++]);}
      for(const row of days.values())if(row&&row.index!==row.entries.length)throw fail();
      return out;
    }
    if(node[0]==='array'){
      if(node.length!==2||!Array.isArray(node[1]))throw fail();
      const out=[];for(const x of node[1]){const v=await read(x);if(v!==skip)out.push(v);}return out;
    }
    const group=node[0]==='group';
    if(!group&&node[0]!=='object')throw fail();
    const children=node[group?2:1];
    if(node.length!==(group?3:2)||!Array.isArray(children))throw fail();
    const out=group?await read(node[1]):{};
    if(!record(out))throw fail();
    for(const pair of children){
      if(!Array.isArray(pair)||pair.length!==2||typeof pair[0]!=='string'||own(out,pair[0]))throw fail();
      const value=await read(pair[1]);if(value!==skip)set(out,pair[0],value);
    }
    return out;
  }
  const value=await read(manifest.shape);
  if(seen.size!==rows.size)throw fail();
  return value;
}
