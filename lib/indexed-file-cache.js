// Local encrypted read-through cache for allowlisted portable files only.
// The caller must validate the source path and must never cache credentials.
// A fresh readable file handle and a strong filesystem revision are required.
import {createCipheriv,createDecipheriv,createHmac,randomBytes,randomUUID} from 'node:crypto';
import {lstat,mkdir,open,readFile,writeFile,rename,rm} from 'node:fs/promises';
import {join,resolve} from 'node:path';
const fingerprint=st=>st.isFile()&&st.ino>0n&&st.mtimeNs>0n&&st.ctimeNs>0n
  ?[st.dev,st.ino,st.size,st.mtimeNs,st.ctimeNs,st.mode,st.uid,st.gid].map(String).join(':'):null;
export function createIndexedFileReader(dataDir,masterKey){
  const root=join(dataDir,'indexed-cache-v4'),dir=join(root,'file-content'),key=createHmac('sha256',masterKey).update('hanako-sync:local-file-cache:v1').digest();
  const metrics={bodyReads:0,cacheHits:0,bodyBytes:0};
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
      const aad=Buffer.from(identity+'\0'+revision);
      async function stable(){
        const after=await file.stat({bigint:true}),named=await lstat(path,{bigint:true});
        if(!named.isFile()||named.isSymbolicLink()||named.dev!==after.dev||named.ino!==after.ino||after.size!==st.size||after.mtimeNs!==st.mtimeNs||after.ctimeNs!==st.ctimeNs||(revision&&fingerprint(after)!==revision))throw Error('读取期间源文件已变化');
      }
      if(cache&&revision){
        let hit=null;
        try{
          await safeDir();
          const cs=await lstat(target);if(!cs.isFile()||cs.isSymbolicLink()||cs.size>maxBytes+28||cs.size!==Number(st.size)+28)throw Error('cache miss');
          const raw=await readFile(target),dec=createDecipheriv('aes-256-gcm',key,raw.subarray(0,12));
          dec.setAAD(aad);dec.setAuthTag(raw.subarray(12,28));hit=Buffer.concat([dec.update(raw.subarray(28)),dec.final()]);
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
          const body=Buffer.concat([enc.update(buf),enc.final()]);
          await writeFile(temp,Buffer.concat([iv,enc.getAuthTag(),body]),{flag:'wx',mode:0o600});await rename(temp,target);
        }catch{}finally{await rm(temp,{force:true}).catch(()=>{});}
      }
      return buf;
    }finally{await file.close();}
  }
  return {read,metrics,close:()=>key.fill(0)};
}
