// Local encrypted read-through cache for allowlisted portable files only.
// The caller must validate the source path and must never cache credentials.
// A fresh readable file handle and a strong filesystem revision are required.
import {createHash,createCipheriv,createDecipheriv,createHmac,randomBytes,randomUUID} from 'node:crypto';
import {lstat,mkdir,open,readFile,writeFile,rename,rm} from 'node:fs/promises';
import {join,resolve} from 'node:path';
const fingerprint=st=>st.isFile()&&st.ino>0n&&st.mtimeNs>0n&&st.ctimeNs>0n
  ?[st.dev,st.ino,st.size,st.mtimeNs,st.ctimeNs,st.mode,st.uid,st.gid].map(String).join(':'):null;
export function createIndexedFileReader(dataDir,masterKey){
  const root=join(dataDir,'indexed-cache-v4'),dir=join(root,'file-content'),key=createHmac('sha256',masterKey).update('hanako-sync:local-file-cache:v1').digest();
  const metrics={bodyReads:0,cacheHits:0,bodyBytes:0,hashComputations:0,hashReuses:0,projectionHits:0,projectionMisses:0},digests=new WeakMap();
  function hash(buf){let digest=digests.get(buf);if(digest){metrics.hashReuses++;return digest;}digest=createHash('sha256').update(buf).digest('hex');metrics.hashComputations++;digests.set(buf,digest);return digest;}
  async function safeDir(){
    for(const d of [root,dir]){
      await mkdir(d,{recursive:true,mode:0o700});
      const st=await lstat(d);if(!st.isDirectory()||st.isSymbolicLink())throw Error('本地索引缓存目录无效');
    }
  }
  async function read(path,maxBytes,{cache=true,portable=()=>true}={}){
    const before=await lstat(path,{bigint:true});
    if(!before.isFile()||before.isSymbolicLink()||before.size>BigInt(maxBytes))throw Error('源文件不安全或过大');
    const file=await open(path,'r');
    try{
      const st=await file.stat({bigint:true}),revision=fingerprint(st);
      if(!st.isFile()||st.size>BigInt(maxBytes)||st.dev!==before.dev||st.ino!==before.ino)throw Error('源文件已变化');
      const identity=createHmac('sha256',key).update(resolve(path)).digest('hex'),target=join(dir,identity+'.enc');
      const aad=Buffer.from('file-cache-v2\0'+identity+'\0'+revision);
      async function stable(){
        const after=await file.stat({bigint:true}),named=await lstat(path,{bigint:true});
        if(!named.isFile()||named.isSymbolicLink()||named.dev!==after.dev||named.ino!==after.ino||after.size!==st.size||after.mtimeNs!==st.mtimeNs||after.ctimeNs!==st.ctimeNs||(revision&&fingerprint(after)!==revision))throw Error('读取期间源文件已变化');
      }
      if(cache&&revision){
        let hit=null;
        try{
          await safeDir();
          const cs=await lstat(target);if(!cs.isFile()||cs.isSymbolicLink()||cs.size>maxBytes+60||cs.size!==Number(st.size)+60)throw Error('cache miss');
          const raw=await readFile(target),dec=createDecipheriv('aes-256-gcm',key,raw.subarray(0,12));
          dec.setAAD(aad);dec.setAuthTag(raw.subarray(12,28));const plain=Buffer.concat([dec.update(raw.subarray(28)),dec.final()]);
          hit=plain.subarray(32);digests.set(hit,plain.subarray(0,32).toString('hex'));
          if(hit.length!==Number(st.size)||!portable(hit))hit=null;
        }catch{hit=null;}
        if(hit){await stable();metrics.cacheHits++;return hit;}
      }
      const buf=await file.readFile();metrics.bodyReads++;metrics.bodyBytes+=buf.length;
      if(buf.length!==Number(st.size)||buf.length>maxBytes)throw Error('读取期间源文件大小变化');
      await stable();
      if(cache&&revision&&portable(buf)){
        const temp=target+'.'+randomUUID()+'.tmp';
        try{
          await safeDir();
          const iv=randomBytes(12),enc=createCipheriv('aes-256-gcm',key,iv);enc.setAAD(aad);
          const body=Buffer.concat([enc.update(Buffer.from(hash(buf),'hex')),enc.update(buf),enc.final()]);
          await writeFile(temp,Buffer.concat([iv,enc.getAuthTag(),body]),{flag:'wx',mode:0o600});await rename(temp,target);
        }catch{}finally{await rm(temp,{force:true}).catch(()=>{});}
      }
      return buf;
    }finally{await file.close();}
  }
  async function project(path,maxBytes,{policy,transform,cache=true,portable=()=>false}={}){
    if(typeof policy!=='string'||!policy||typeof transform!=='function'||typeof portable!=='function')throw Error('本地投影缓存策略无效');
    const before=await lstat(path,{bigint:true});
    if(!before.isFile()||before.isSymbolicLink()||before.size>BigInt(maxBytes))throw Error('源文件不安全或过大');
    const file=await open(path,'r');
    try{
      const st=await file.stat({bigint:true}),revision=fingerprint(st);
      if(!st.isFile()||st.dev!==before.dev||st.ino!==before.ino||st.size>BigInt(maxBytes))throw Error('源文件已变化');
      const identity=createHmac('sha256',key).update(JSON.stringify(['projection-v1',resolve(path),policy])).digest('hex'),target=join(dir,identity+'.projection.enc');
      const aad=Buffer.from('projection-v1\0'+identity+'\0'+revision);
      async function stable(){
        const after=await file.stat({bigint:true}),named=await lstat(path,{bigint:true});
        if(!named.isFile()||named.isSymbolicLink()||named.dev!==after.dev||named.ino!==after.ino||after.size!==st.size||after.mtimeNs!==st.mtimeNs||after.ctimeNs!==st.ctimeNs||(revision&&fingerprint(after)!==revision))throw Error('读取期间源文件已变化');
      }
      if(cache&&revision){
        let hit;
        try{
          await safeDir();const cs=await lstat(target);
          if(!cs.isFile()||cs.isSymbolicLink()||cs.size<29||cs.size>Math.max(1024*1024,maxBytes*4+1024))throw Error('cache miss');
          const raw=await readFile(target),dec=createDecipheriv('aes-256-gcm',key,raw.subarray(0,12));
          dec.setAAD(aad);dec.setAuthTag(raw.subarray(12,28));
          const body=Buffer.concat([dec.update(raw.subarray(28)),dec.final()]);
          try{const value=JSON.parse(body.toString('utf8'));if(/^[a-f0-9]{64}$/.test(value.hash||'')&&portable(value.value))hit=value;}finally{body.fill(0);}
        }catch{}
        if(hit){await stable();metrics.cacheHits++;metrics.projectionHits++;metrics.hashReuses++;return hit;}
      }
      const raw=await file.readFile();metrics.bodyReads++;metrics.bodyBytes+=raw.length;metrics.projectionMisses++;
      try{
        if(raw.length!==Number(st.size)||raw.length>maxBytes)throw Error('读取期间源文件大小变化');
        const result={hash:hash(raw),value:await transform(raw)};
        await stable();
        if(cache&&revision&&portable(result.value)){
          const tmp=target+'.'+randomUUID()+'.tmp';
          try{
            await safeDir();const plain=Buffer.from(JSON.stringify(result)),iv=randomBytes(12),enc=createCipheriv('aes-256-gcm',key,iv);enc.setAAD(aad);
            try{const body=Buffer.concat([enc.update(plain),enc.final()]);await writeFile(tmp,Buffer.concat([iv,enc.getAuthTag(),body]),{flag:'wx',mode:0o600});await rename(tmp,target);}
            finally{plain.fill(0);}
          }catch{}finally{await rm(tmp,{force:true}).catch(()=>{});}
        }
        return result;
      }finally{raw.fill(0);}
    }finally{await file.close();}
  }
  return {read,project,hash,metrics,close:()=>key.fill(0)};
}
