import {packageRecords} from './install-packages.js';
// Self-contained V4 portable backup, with bounded NDJSON records. Large
// backups and packages are staged on disk, not combined in an RPC response.
import {createHash,randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,lstat,open,readFile,readdir,rename,rm} from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import {join} from 'node:path';
import {packageObjectStore,packageKey,packageObjects,packagePlaintext,streamMeta,decryptPackageObject} from './package-stream.js';
import {parseIndexRoot,indexKey} from './indexed-backup.js';
import {openIndexedRepository} from './indexed-repository.js';
import {indexedCatalog,publishIndexedSnapshot,withIndexedRepository} from './indexed-snapshot.js';

export const OFFLINE_INDEX_MAGIC='HANAKOSYNC-INDEXED-4';
export const OFFLINE_RECORD_MAX=800000;
const INLINE_THRESHOLD=1024*1024;
const hex=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const SCOPE=/^(?:providers|agents|roles|settings|mcp|extensions|skills|schedules|workspaces|sessions|packages)(?:\/indexes|\/[a-f0-9]{64}\/(?:indexes|chunks|(?:resources|models|media-models)\/[a-f0-9]{64}\/chunks))$/;
function assertObject(id,text,scope){
  if(!hex(id)||typeof text!=='string'||!text.length||Buffer.byteLength(text)>740000||
    (scope!==undefined&&(typeof scope!=='string'||!SCOPE.test(scope))))throw Error('离线加密对象格式无效');
}
async function privateRoot(dataDir){
  if(typeof dataDir!=='string'||!dataDir)throw Error('离线备份目录不可用');
  const root=join(dataDir,'indexed-offline-v4');
  await mkdir(root,{recursive:true,mode:0o700});
  const st=await lstat(root);if(!st.isDirectory()||st.isSymbolicLink())throw Error('离线备份目录无效');return root;
}
async function stageStore(dataDir,onObject){
  const root=await privateRoot(dataDir),dir=await mkdtemp(join(root,'stage-'));
  const store=packageObjectStore(dir);
  const storageId=(kind,id,scope)=>createHash('sha256').update(JSON.stringify([kind,scope??null,id])).digest('hex');
  let current=null,closed=false;
  const check=()=>{if(closed)throw Error('离线索引已关闭');};
  const api={
    readIndexRoot:async()=>{check();return current;},
    readIndexObject:async(id,scope)=>{check();assertObject(id,'x',scope);return store.get(storageId('index',id,scope));},
    putIndexObject:async(id,text,scope)=>{
      check();assertObject(id,text,scope);
      const created=await store.put(storageId('index',id,scope),text);
      if(created&&onObject)await onObject({kind:'index',id,...(scope===undefined?{}:{scope}),text});
      return created;
    },
    publishIndexRoot:async(root,sha)=>{check();if((current?.sha||null)!==sha)throw Error('离线根索引已变化');
      root=parseIndexRoot(root);await api.readIndexObject(root.root);
      current={sha:'offline:'+root.root,root};return {sha:current.sha};},
  };
  return {api,dir,root,putPackage:async(id,text)=>{check();assertObject(id,text);return store.put(storageId('package',id),text);},
    getPackage:async id=>{check();if(!hex(id))throw Error('离线安装包 ID 无效');return store.get(storageId('package',id));},
    close:async()=>{if(!closed){closed=true;await rm(dir,{recursive:true,force:true});}}};
}
export async function exportIndexedOffline(dataDir,snapshot,password,packageStore){
  const root=await privateRoot(dataDir),final=join(root,'HanakoSync-'+randomUUID()+'.hspkg'),tmp=final+'.partial',spool=final+'.objects';
  let file,body,stage,repo;
  const keys=new Map();
  try{
    body=await open(spool,'wx',0o600);
    stage=await stageStore(dataDir,record=>body.writeFile(JSON.stringify(record)+'\n','utf8'));
    repo=await openIndexedRepository(stage.api,password);
    const written=await publishIndexedSnapshot(repo,snapshot);
    repo.close();repo=null;
    if(!written.root)throw Error('没有完整可备份的数据域');
    await body.sync();await body.close();body=null;
    file=await open(tmp,'wx',0o600);
    await file.writeFile(OFFLINE_INDEX_MAGIC+'\n'+JSON.stringify(written.root)+'\n','utf8');
    for await(const chunk of createReadStream(spool))await file.writeFile(chunk);
    const seen=new Set();let packages=0;
    for(const record of packageRecords(snapshot)){
      const meta=streamMeta(record.packageBackup?.stream);if(!meta)continue;
      if(!packageStore)throw Error('离线安装包分片缺失');
      packages++;
      if(!keys.has(meta.salt))keys.set(meta.salt,await packageKey(password,meta.salt));
      for await(const obj of packageObjects(record,keys.get(meta.salt),id=>packageStore.get(id))){
        if(seen.has(obj.id))continue;seen.add(obj.id);
        await file.writeFile(JSON.stringify({kind:'package',id:obj.id,text:obj.text})+'\n','utf8');
      }
    }
    await file.sync();await file.close();file=null;await rename(tmp,final);
    const size=(await lstat(final)).size;
    if(!packages&&size<=INLINE_THRESHOLD){
      const envelope=await readFile(final,'utf8');return {envelope,offlineFile:final,size,metrics:written.metrics};
    }
    return {envelope:null,offlineFile:final,size,metrics:written.metrics};
  }catch(e){await rm(final,{force:true}).catch(()=>{});throw e;}
  finally{
    if(repo)repo.close();
    for(const key of keys.values())key.fill(0);
    await file?.close().catch(()=>{});await body?.close().catch(()=>{});
    await rm(tmp,{force:true}).catch(()=>{});await rm(spool,{force:true}).catch(()=>{});
    await stage?.close().catch(()=>{});
  }
}
export async function startIndexedOfflineImport(dataDir,root,password,packageStore){
  root=parseIndexRoot(root);
  const key=await indexKey(password,root.salt);let stage;
  try{stage=await stageStore(dataDir);}catch(e){key.fill(0);throw e;}
  let complete=false,closed=false;
  async function close(){if(!closed){closed=true;key.fill(0);await stage.close();}}
  async function put(record){
    if(complete||closed||!record||typeof record!=='object')throw Error('离线导入会话无效');
    if(record.kind==='index'){
      assertObject(record.id,record.text,record.scope);
      const raw=decryptPackageObject(key,record.id,record.text).raw;raw.fill(0);
      await stage.api.putIndexObject(record.id,record.text,record.scope);
    }else if(record.kind==='package'){
      if(record.scope!==undefined)throw Error('离线安装包分片格式无效');
      await stage.putPackage(record.id,record.text);
    }else throw Error('离线记录类型无效');
  }
  async function finish(){
    if(closed||complete)throw Error('离线导入会话无效');
    await stage.api.publishIndexRoot(root,null);
    const catalog=await withIndexedRepository(stage.api,password,async r=>{const c=await indexedCatalog(r);for(const [d,rows] of Object.entries(c.rows))for(const row of rows)await r.readProject(d,row.id);return c;});
    // Install packages have a separate authenticated content key. Validate
    // the referenced graph and whole archive before promoting ciphertext.
    const keys=new Map();
    try{
      for(const record of packageRecords(catalog.snapshot)){
        const meta=streamMeta(record.packageBackup?.stream);if(!meta)continue;
        if(!packageStore)throw Error('离线安装包缓存不可用');
        if(!keys.has(meta.salt))keys.set(meta.salt,await packageKey(password,meta.salt));
        const k=keys.get(meta.salt),get=id=>stage.getPackage(id);
        for await(const _ of packagePlaintext(record,k,get)){}
        for await(const obj of packageObjects(record,k,get))await packageStore.put(obj.id,obj.text);
      }
    }finally{for(const k of keys.values())k.fill(0);}
    complete=true;key.fill(0);
    return {transport:stage.api,root,close,catalog};
  }
  return {put,finish,close};
}
export async function importIndexedEnvelope(dataDir,envelope,password,packageStore){
  if(typeof envelope!=='string'||!envelope.startsWith(OFFLINE_INDEX_MAGIC+'\n'))throw Error('不支持的备份协议，请重新备份');
  const first=envelope.indexOf('\n'),second=envelope.indexOf('\n',first+1);
  if(second<0||second-first>4096)throw Error('离线备份根索引无效');
  const session=await startIndexedOfflineImport(dataDir,JSON.parse(envelope.slice(first+1,second)),password,packageStore);
  try{
    let start=second+1;
    while(start<envelope.length){
      let end=envelope.indexOf('\n',start);if(end<0)end=envelope.length;
      if(end-start>OFFLINE_RECORD_MAX)throw Error('离线分片过大');
      if(end>start)await session.put(JSON.parse(envelope.slice(start,end)));
      start=end+1;
    }
    return await session.finish();
  }catch(e){await session.close();throw e;}
}

const historyName=/^HanakoSync-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.hspkg$/;
async function* readBackupLines(file){
  let pending='';const decoder=new TextDecoder('utf-8',{fatal:true});
  for await(const chunk of file.createReadStream({autoClose:false,highWaterMark:64*1024})){
    pending+=decoder.decode(chunk,{stream:true});
    let start=0,end;
    while((end=pending.indexOf('\n',start))!==-1){
      const line=pending.slice(start,end);if(Buffer.byteLength(line)>OFFLINE_RECORD_MAX)throw Error('离线分片过大');
      yield line;start=end+1;
    }
    pending=pending.slice(start);
    if(Buffer.byteLength(pending)>OFFLINE_RECORD_MAX)throw Error('离线分片过大');
  }
  pending+=decoder.decode();if(pending.length)yield pending;
}
async function openHistoryFile(dataDir,id){
  if(typeof id!=='string'||!historyName.test(id))throw Error('本地备份 ID 无效');
  const path=join(await privateRoot(dataDir),id),before=await lstat(path,{bigint:true});
  if(!before.isFile()||before.isSymbolicLink())throw Error('本地备份不是常规文件');
  const file=await open(path,'r');
  const st=await file.stat({bigint:true});
  if(!st.isFile()||st.dev!==before.dev||st.ino!==before.ino){await file.close();throw Error('本地备份已变化');}
  return {file,st};
}
export async function listIndexedOfflineHistory(dataDir){
  const root=await privateRoot(dataDir),entries=await readdir(root,{withFileTypes:true}),backups=[];
  for(const entry of entries){
    if(!entry.isFile()||!historyName.test(entry.name))continue;
    let file;
    try{
      const opened=await openHistoryFile(dataDir,entry.name);file=opened.file;
      const bytes=Buffer.alloc(4096),{bytesRead}=await file.read(bytes,0,bytes.length,0);
      const head=bytes.subarray(0,bytesRead).toString('utf8').split('\n');
      if(head[0]!==OFFLINE_INDEX_MAGIC||head.length<3)continue;
      parseIndexRoot(head[1]);
      backups.push({id:entry.name,createdAt:new Date(Number(opened.st.mtimeMs)).toISOString(),size:Number(opened.st.size)});
    }catch{}finally{await file?.close().catch(()=>{});}
  }
  return backups.sort((a,b)=>b.createdAt.localeCompare(a.createdAt)||a.id.localeCompare(b.id));
}
export async function importIndexedHistory(dataDir,id,password,packageStore){
  const {file,st}=await openHistoryFile(dataDir,id);let session;
  try{
    let line=0;
    for await(const value of readBackupLines(file)){
      line++;
      if(line===1){if(value!==OFFLINE_INDEX_MAGIC)throw Error('不支持的备份协议');continue;}
      if(line===2){if(value.length>4096)throw Error('离线根索引无效');session=await startIndexedOfflineImport(dataDir,JSON.parse(value),password,packageStore);continue;}
      if(value)await session.put(JSON.parse(value));
    }
    const after=await file.stat({bigint:true});
    if(after.size!==st.size||after.mtimeNs!==st.mtimeNs||after.ctimeNs!==st.ctimeNs)throw Error('读取期间本地备份已变化');
    if(!session)throw Error('本地备份不完整');
    return await session.finish();
  }catch(e){await session?.close();throw e;}finally{await file.close();}
}
