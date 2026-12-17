// Authenticated ciphertext-only cache for immutable index objects. A fresh
// remote root is always fetched; missing/damaged cache never implies deletion.
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {mkdir,lstat,readFile,writeFile,link,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {packageObjectStore,decryptPackageObject} from './package-stream.js';
const idFor=(...v)=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
async function rootDir(dataDir){
  const dir=join(dataDir,'indexed-cache-v4');
  await mkdir(dir,{recursive:true,mode:0o700});
  const st=await lstat(dir);if(!st.isDirectory()||st.isSymbolicLink())throw Error('索引缓存路径不安全');
  return dir;
}
export function indexedRemoteReader(transport,key,metrics){
  const dataDir=transport.indexCacheDir,scope=transport.indexCacheScope;
  return async(id,objectScope)=>{
    // Global shared chunks are not cached. The global root is a page.
    const eligible=!!dataDir&&!!scope&&(!objectScope||objectScope.endsWith('/indexes')||objectScope.endsWith('/chunks'));
    const cacheId=idFor('remote-index-v2',scope,objectScope??null,id);
    let store;
    if(eligible)try{
      store=packageObjectStore(await rootDir(dataDir));
      const cached=await store.get(cacheId);
      const {type,raw}=decryptPackageObject(key,id,cached);
      raw.fill(0);
      if(objectScope||type==='page'){metrics.indexCacheHits++;return cached;}
    }catch{}
    const text=await transport.readIndexObject(id,objectScope);
    metrics.remoteObjectReads++;metrics.downloadedObjectBytes+=Buffer.byteLength(text);
    if(store)try{
      const {type,raw}=decryptPackageObject(key,id,text);raw.fill(0);
      if(objectScope||type==='page')await store.put(cacheId,text);
    }catch{}
    return text;
  };
}
// Stable salt for retry of the very first upload, until a root has actually
// been published. Never derive a repository encryption salt from its name.
export async function pendingIndexSalt(dataDir,scope){
  if(!dataDir)return randomBytes(16).toString('hex');
  const dir=await rootDir(dataDir),path=join(dir,'pending-'+idFor(scope)+'.salt');
  async function read(){const st=await lstat(path);if(!st.isFile()||st.isSymbolicLink()||st.size!==32)throw Error('待提交索引盐值无效');const s=await readFile(path,'utf8');if(!/^[a-f0-9]{32}$/.test(s))throw Error('待提交索引盐值无效');return s;}
  try{return await read();}catch(e){if(e.code!=='ENOENT')throw e;}
  const tmp=path+'.'+randomUUID()+'.tmp';
  try{await writeFile(tmp,randomBytes(16).toString('hex'),{flag:'wx',mode:0o600});try{await link(tmp,path);}catch(e){if(e.code!=='EEXIST')throw e;}return await read();}
  finally{await rm(tmp,{force:true}).catch(()=>{});}
}
export async function clearPendingIndexSalt(dataDir,scope){
  if(dataDir)await rm(join(await rootDir(dataDir),'pending-'+idFor(scope)+'.salt'),{force:true});
}
