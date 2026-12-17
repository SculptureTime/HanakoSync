// Project resource manifest: independently addressed configuration, files, models,
// credentials, extension stores and package references. No host filesystem access.
import {createHmac} from 'node:crypto';
import {canonicalIndexedJson,indexedJsonFingerprint,stageIndexedJson,readIndexedJson,indexedScopedPut,indexedScopedGet} from './indexed-backup.js';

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
  const value=JSON.parse(canonicalIndexedJson(input)),parts=new Map();
  function part(path,value){const id=canonicalIndexedJson(path);if(parts.has(id))throw fail();parts.set(id,{path,value});return ['part',id];}
  function walk(v,path,mode){
    if(mode==='map'&&record(v))return ['object',Object.keys(v).sort().map(k=>[k,part([...path,k],v[k])])];
    if(mode==='array'&&Array.isArray(v)){
      const seen=new Set();
      return ['array',v.map((x,i)=>{
        let id=typeof x==='string'?x:record(x)?(x.id??x.modelId??(x.scope?JSON.stringify([x.scope,x.agentId??null]):null)):null;
        if(typeof id!=='string'||seen.has(id))id=null;
        if(id!==null)seen.add(id);
        const p=[...path,id===null?['position',i]:['id',id]];
        return record(x)&&own(x,'values')?walk(x,p,'group'):part(p,x);
      })];
    }
    if(mode==='group'&&record(v)){
      const ordinary=Object.create(null),children=[];
      for(const k of Object.keys(v).sort()){
        const x=v[k],p=[...path,k];
        if(MAPS.has(k)&&record(x))children.push([k,walk(x,p,'map')]);
        else if(['models','stores'].includes(k)&&Array.isArray(x))children.push([k,walk(x,p,'array')]);
        else if((['extra','userConfig','media'].includes(k)||path.at(-1)==='media')&&record(x))children.push([k,walk(x,p,'group')]);
        else if(SPECIAL.has(k)||MAPS.has(k))children.push([k,part(p,x)]);
        else set(ordinary,k,x);
      }
      return ['group',part([...path,['fields']],ordinary),children];
    }
    return part(path,v);
  }
  return {shape:walk(value,[],flatMap?'map':'group'),parts};
}
function validateManifest(manifest,scope,key){
  if(manifest?.version!==1||!Array.isArray(manifest.resources)||!Array.isArray(manifest.shape))throw fail();
  const byId=new Map();
  for(const r of manifest.resources){
    if(!r||!Array.isArray(r.path)||typeof r.id!=='string'||r.id!==canonicalIndexedJson(r.path)||byId.has(r.id)||!hex(r.data?.hash)||r.data.scope!==scopeFor(scope,r.path,key))throw fail();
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
      data={...await stageIndexedJson(p.value,key,indexedScopedPut(put,s)),scope:s};
      if(metrics)metrics.resourcesStaged++;
    }
    resources.push({id,path:p.path,data});
  }
  return {version:1,shape,resources};
}
export async function readProjectResources(manifest,key,scope,get,{include=null}={}){
  const rows=validateManifest(manifest,scope,key),seen=new Set(),skip=Symbol('excluded-resource');
  async function read(node){
    if(!Array.isArray(node))throw fail();
    if(node[0]==='part'){
      const r=rows.get(node[1]);if(node.length!==2||!r||seen.has(r.id))throw fail();seen.add(r.id);
      if(include&&!include(r.path))return skip;
      return readIndexedJson(r.data,key,indexedScopedGet(get,r.data.scope));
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
