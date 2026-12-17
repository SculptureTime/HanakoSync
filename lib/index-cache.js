// Encrypted persistent metadata cache for indexed protocol v4.
// A cache miss or invalid cache is never proof that a source item was deleted.
import {createHmac,randomUUID} from 'node:crypto';
import {mkdir,lstat,readFile,writeFile,rename,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {packageObjectStore} from './package-stream.js';
import {INDEX_VERSION,INDEX_DOMAINS,validateDomainIndex,stageIndexedJson,readIndexedJson} from './indexed-backup.js';

const validRevision=x=>typeof x==='string'&&x.length>0&&x.length<=4096;
const fields=['id','name','type','version','hash','size','status','data','project','dependencies','catalog','updatedAt','backupAt','mtime','sourceRevision','sourceIdentity','path'];
function cleanRow(row){
  const result={};
  for(const k of fields)if(Object.hasOwn(row,k))result[k]=row[k];
  // Data descriptors contain references only, never body contents.
  if(row.data){const {root,hash,size,chunks}=row.data;result.data={root,hash,size,chunks};}
  if(row.catalog)result.catalog=structuredClone(row.catalog);
  if(row.project){const {root,hash,size,chunks,scope}=row.project;result.project={root,hash,size,chunks,scope};}
  if(result.dependencies)result.dependencies=result.dependencies.map(({domain,id})=>({domain,id}));
  for(const k of ['name','type','version','updatedAt','backupAt','mtime','sourceRevision','sourceIdentity','path']){
    if(Object.hasOwn(result,k)&&!['string','number'].includes(typeof result[k]))throw Error('索引缓存元数据无效');
  }
  return result;
}
function cleanState(value){
  if(value?.version!==INDEX_VERSION||!value.domains||typeof value.domains!=='object'||Array.isArray(value.domains))throw Error('索引缓存版本无效');
  const domains={};
  for(const [d,index] of Object.entries(value.domains)){
    if(!INDEX_DOMAINS.includes(d))throw Error('索引缓存数据域无效');
    validateDomainIndex(index,d,{requireData:false});
    domains[d]={version:INDEX_VERSION,domain:d,status:index.status,items:index.items.map(cleanRow)};
  }
  if(value.remoteRevision!==null&&value.remoteRevision!==undefined&&!validRevision(value.remoteRevision))throw Error('远端版本无效');
  return {version:INDEX_VERSION,remoteRevision:value.remoteRevision??null,domains};
}
// Only a revision explicitly verified by a source adapter may skip reading
// content. A timestamp alone or an untrusted SDK revision never qualifies.
export function canReuseIndexedObservation(previous,current){
  return Boolean(previous?.status==='complete'&&current?.trustedRevision===true&&
    previous.id===current.id&&validRevision(previous.sourceIdentity)&&
    previous.sourceIdentity===current.sourceIdentity&&validRevision(previous.sourceRevision)&&
    previous.sourceRevision===current.sourceRevision&&Number.isSafeInteger(current.size)&&
    current.size>=0&&current.size===previous.size);
}
export function createLocalIndexCache(dataDir,scope,key){
  if(typeof dataDir!=='string'||!dataDir||!validRevision(scope)||!Buffer.isBuffer(key)||key.length!==64)throw Error('索引缓存配置无效');
  const root=join(dataDir,'indexed-cache-v4');
  const cacheId=createHmac('sha256',key.subarray(32)).update('hanako-sync:index-cache:v4\0').update(scope).digest('hex');
  const pointer=join(root,cacheId+'.json');
  const objects=packageObjectStore(root);
  let queue=Promise.resolve();
  function serial(fn){const p=queue.then(fn);queue=p.catch(()=>{});return p;}
  async function ensureRoot(){
    await mkdir(root,{recursive:true,mode:0o700});
    const st=await lstat(root);
    if(!st.isDirectory()||st.isSymbolicLink())throw Error('索引缓存目录不安全');
  }
  async function load(){
    await ensureRoot();
    let raw;
    try{
      const st=await lstat(pointer);
      if(!st.isFile()||st.isSymbolicLink()||st.size>4096)throw Error('索引缓存引用无效');
      raw=await readFile(pointer,'utf8');
    }catch(e){if(e.code==='ENOENT')return null;throw e;}
    const p=JSON.parse(raw);
    if(p.version!==INDEX_VERSION||p.cacheId!==cacheId)throw Error('索引缓存引用无效');
    const payload=await readIndexedJson(p.data,key,id=>objects.get(id));
    if(payload?.cacheId!==cacheId)throw Error('索引缓存作用域不匹配');
    return cleanState(payload.state);
  }
  async function save(state){
    const value=cleanState(state);
    await ensureRoot();
    const data=await stageIndexedJson({cacheId,state:value},key,(id,text)=>objects.put(id,text));
    const temp=pointer+'.'+randomUUID()+'.tmp';
    try{await writeFile(temp,JSON.stringify({version:INDEX_VERSION,cacheId,data}),{flag:'wx',mode:0o600});await rename(temp,pointer);}
    finally{await rm(temp,{force:true}).catch(()=>{});}
  }
  return {load:()=>serial(load),save:state=>serial(()=>save(state)),clear:()=>serial(async()=>{await ensureRoot();await rm(pointer,{force:true});})};
}
