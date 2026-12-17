// Encrypted content-addressed package objects. One object <= 512 KiB raw;
// package size and count are not bounded by the legacy configuration envelope.
import {createHash,createHmac,createCipheriv,createDecipheriv,randomUUID,randomBytes,scrypt} from 'node:crypto';
import {promisify} from 'node:util';
import {mkdir,lstat,readFile,writeFile,open,rename,rm,link} from 'node:fs/promises';
import {join} from 'node:path';


export const PACKAGE_PART=512*1024;
const PAGE_PARTS=512, MAX_OBJECT=740000, HEX=/^[0-9a-f]{64}$/;
const sha=x=>createHash('sha256').update(x).digest('hex');
const hmac=(key,x)=>createHmac('sha256',key).update(x).digest();
const validId=x=>typeof x==='string'&&HEX.test(x);
const validSalt=x=>typeof x==='string'&&/^[0-9a-f]{32}$/.test(x);
export const packageSalt=repo=>repo?sha('hanako-sync:package-store:v1:'+repo.toLowerCase()).slice(0,32):randomBytes(16).toString('hex');
export function streamMeta(x){
  if(x?.v!==1||!validSalt(x.salt)||!validId(x.root)||!Number.isSafeInteger(x.chunks)||x.chunks<1||!Number.isSafeInteger(x.cipherBytes)||x.cipherBytes<1)return null;
  return {v:1,salt:x.salt,root:x.root,chunks:x.chunks,cipherBytes:x.cipherBytes};
}
export async function packageKey(password,salt){
  if(typeof password!=='string'||password.length<16||!validSalt(salt))throw Error('安装包密码或盐值无效');
  return promisify(scrypt)(password,Buffer.from(salt,'hex'),64,{N:65536,r:8,p:1,maxmem:96*1024*1024});
}
export function packageObjectId(key,type,raw){return createHmac('sha256',key.subarray(32)).update('hanako-sync:package-object:v1:'+type+'\0').update(raw).digest('hex');}
function objectKey(key,id){return hmac(key.subarray(0,32),'hanako-sync:package-object-key:v1:'+id);}
function objectAAD(id,type){return Buffer.from('hanako-sync:package-object:v1:'+id+':'+type);}
function validType(type){return type==='chunk'||type==='page';}
// Each content ID gets a distinct encryption key. Fixed zero nonce is safe
// under that per-object key: the same key is used only for identical plaintext.
export function encryptPackageObject(key,type,raw){
  if(!validType(type)||raw.length>PACKAGE_PART||!raw.length)throw Error('安装包分片格式无效');
  const id=packageObjectId(key,type,raw),subkey=objectKey(key,id);
  try{
    const c=createCipheriv('aes-256-gcm',subkey,Buffer.alloc(12));c.setAAD(objectAAD(id,type));
    const data=Buffer.concat([c.update(raw),c.final()]);
    return {id,text:JSON.stringify({v:1,t:type,d:data.toString('base64'),a:c.getAuthTag().toString('base64')})};
  }finally{subkey.fill(0);}
}
export function decryptPackageObject(key,id,text,expectedType=null){
  if(!validId(id)||typeof text!=='string'||text.length>MAX_OBJECT)throw Error('安装包分片无效');
  const x=JSON.parse(text);
  if(x?.v!==1||!validType(x.t)||(expectedType&&x.t!==expectedType)||typeof x.d!=='string'||typeof x.a!=='string')throw Error('安装包分片类型无效');
  const data=Buffer.from(x.d,'base64'),tag=Buffer.from(x.a,'base64');
  if(data.length>PACKAGE_PART||!data.length||data.toString('base64')!==x.d||tag.length!==16||tag.toString('base64')!==x.a)throw Error('安装包分片编码无效');
  const subkey=objectKey(key,id);
  try{
    const d=createDecipheriv('aes-256-gcm',subkey,Buffer.alloc(12));d.setAAD(objectAAD(id,x.t));d.setAuthTag(tag);
    const raw=Buffer.concat([d.update(data),d.final()]);
    if(packageObjectId(key,x.t,raw)!==id){raw.fill(0);throw Error('安装包内容地址校验失败');}
    return {type:x.t,raw};
  }finally{subkey.fill(0);}
}
async function privateDir(dataDir,name){
  const root=join(dataDir,name);await mkdir(root,{recursive:true,mode:0o700});
  const st=await lstat(root);if(!st.isDirectory()||st.isSymbolicLink())throw Error('安装包缓存路径不安全');
  return root;
}
export function packageObjectStore(dataDir){
  async function locate(id){if(!validId(id))throw Error('安装包对象 ID 无效');return join(await privateDir(dataDir,'package-objects-v1'),id+'.enc');}
  return {
    async get(id){
      const path=await locate(id),st=await lstat(path);
      if(!st.isFile()||st.isSymbolicLink()||st.size>MAX_OBJECT)throw Error('安装包缓存对象无效');
      return readFile(path,'utf8');
    },
    async put(id,text){
      if(typeof text!=='string'||text.length>MAX_OBJECT)throw Error('安装包缓存对象无效');
      const path=await locate(id);
      try{const old=await lstat(path);if(!old.isFile()||old.isSymbolicLink()||old.size>MAX_OBJECT||await readFile(path,'utf8')!==text)throw Error('安装包缓存对象冲突');return false;}catch(e){if(e.code!=='ENOENT')throw e;}
      const tmp=path+'.'+randomUUID()+'.tmp';
      try{
        await writeFile(tmp,text,{flag:'wx',mode:0o600});
        // link prevents replacing an already published immutable object.
        try{await link(tmp,path);return true;}catch(e){if(e.code!=='EEXIST')throw e;const st=await lstat(path);if(!st.isFile()||st.isSymbolicLink()||st.size>MAX_OBJECT||await readFile(path,'utf8')!==text)throw Error('安装包缓存对象冲突');return false;}
      }finally{await rm(tmp,{force:true}).catch(()=>{});}
    }
  };
}
export async function stagePackageStream(source,key,salt,store,{expectedSha}={}){
  const whole=createHash('sha256'),buffer=Buffer.alloc(PACKAGE_PART);
  let used=0,size=0,chunks=0,cipherBytes=0,root=null,parts=[],first=Buffer.alloc(0);
  async function write(type,raw){
    const obj=encryptPackageObject(key,type,raw);
    await store.put(obj.id,obj.text);
    cipherBytes+=Buffer.byteLength(obj.text);
    return obj.id;
  }
  async function page(){
    if(!parts.length)return;
    root=await write('page',Buffer.from(JSON.stringify({previous:root,start:chunks-parts.length,parts})));
    parts=[];
  }
  async function flush(){
    if(!used)return;
    const raw=buffer.subarray(0,used);
    parts.push(await write('chunk',raw));chunks++;used=0;
    if(parts.length===PAGE_PARTS)await page();
  }
  try{
    for await(const input of source){
      const data=Buffer.isBuffer(input)?input:Buffer.from(input);
      if(first.length<4)first=Buffer.concat([first,data.subarray(0,4-first.length)]);
      whole.update(data);size+=data.length;
      if(!Number.isSafeInteger(size))throw Error('安装包超过文件系统精确计数范围');
      for(let pos=0;pos<data.length;){
        const n=Math.min(data.length-pos,PACKAGE_PART-used);
        data.copy(buffer,used,pos,pos+n);used+=n;pos+=n;
        if(used===PACKAGE_PART)await flush();
      }
    }
    await flush();await page();
    const sha256=whole.digest('hex');
    if(first.length!==4||first.readUInt32LE(0)!==0x04034b50||!root||expectedSha&&sha256!==expectedSha)throw Error('原始 ZIP 内容或 SHA256 校验失败');
    return {size,sha256,stream:{v:1,salt,root,chunks,cipherBytes}};
  }finally{buffer.fill(0);}
}
async function pageChain(meta,key,get){
  const pages=[];let id=meta.root,end=meta.chunks;
  // Each page must move the index backwards. This rejects cycles and
  // forged lengths without materializing the package or its chunk list.
  while(id){
    const text=await get(id);
    const {raw}=decryptPackageObject(key,id,text,'page');
    let p;try{p=JSON.parse(raw.toString('utf8'));}finally{raw.fill(0);}
    if(!Number.isSafeInteger(p.start)||p.start<0||!Array.isArray(p.parts)||!p.parts.length||p.parts.length>PAGE_PARTS||!p.parts.every(validId)||p.start+p.parts.length!==end||!(p.previous===null||validId(p.previous)))throw Error('安装包索引损坏');
    // Keep only compact page IDs in memory. Re-read a page when consuming
    // its chunks, so even huge packages do not materialize their full index.
    pages.push(id);end=p.start;id=p.previous;
  }
  if(end!==0)throw Error('安装包索引不完整');
  return pages.reverse();
}
async function* packagePages(meta,key,get){
  for(const id of await pageChain(meta,key,get)){
    const text=await get(id),{raw}=decryptPackageObject(key,id,text,'page');
    try{yield {id,text,parts:JSON.parse(raw.toString('utf8')).parts};}finally{raw.fill(0);}
  }
}
export async function* packageObjects(record,key,get){
  const meta=streamMeta(record?.packageBackup?.stream);if(!meta)throw Error('安装包索引无效');
  for await(const p of packagePages(meta,key,get)){
    for(const id of p.parts){
      const text=await get(id),{raw}=decryptPackageObject(key,id,text,'chunk');raw.fill(0);
      yield {id,text};
    }
    yield {id:p.id,text:p.text};
  }
}
export async function* packagePlaintext(record,key,get){
  const p=record.packageBackup,meta=streamMeta(p?.stream);if(!meta)throw Error('安装包索引无效');
  const hash=createHash('sha256');let size=0,index=0;
  for await(const page of packagePages(meta,key,get)){
    for(const id of page.parts){
      const {raw}=decryptPackageObject(key,id,await get(id),'chunk');
      try{
        index++;size+=raw.length;
        if(size>p.size||index<meta.chunks&&raw.length!==PACKAGE_PART)throw Error('安装包分片长度不一致');
        hash.update(raw);yield raw;
      }finally{raw.fill(0);}
    }
  }
  if(index!==meta.chunks||size!==p.size||hash.digest('hex')!==p.sha256)throw Error('安装包最终 SHA256 校验失败');
}
export async function uploadPackageObjects(records,password,store,put,{previous=[]}={}){
  const old=new Map(previous.map(x=>[JSON.stringify([x.packageDomain||'extensions',x.id]),x.packageBackup?.stream]));
  const seen=new Set();let uploaded=0,reused=0,bytes=0;
  const keys=new Map();
  try{
    for(const record of records){
      const meta=streamMeta(record.packageBackup?.stream);if(!meta)continue;
      const prior=old.get(JSON.stringify([record.packageDomain||'extensions',record.id]));
      if(prior?.root===meta.root&&prior?.salt===meta.salt)continue;
      if(!keys.has(meta.salt))keys.set(meta.salt,await packageKey(password,meta.salt));
      for await(const obj of packageObjects(record,keys.get(meta.salt),id=>store.get(id))){
        if(seen.has(obj.id))continue;seen.add(obj.id);
        if(await put(obj.id,obj.text)){uploaded++;bytes+=Buffer.byteLength(obj.text);}else reused++;
      }
    }
    return {uploaded,reused,bytes};
  }finally{for(const key of keys.values())key.fill(0);}
}
export function packageVolume(records,previous=[]){
  const roots=new Set(),prior=new Set(previous.map(x=>x.packageBackup?.stream?.root).filter(Boolean));
  let size=0,cipherBytes=0,newBytes=0,packages=0,missing=0,links=0;
  for(const x of records||[]){
    const p=x.packageBackup;if(!p||p.mode==='missing'){missing++;continue;}if(p.mode==='link'){links++;continue;}
    const meta=streamMeta(p.stream);
    if(!meta){if(Number.isSafeInteger(p.size)&&p.size>0){packages++;size+=p.size;}continue;}
    packages++;size+=p.size;
    if(!roots.has(meta.root)){roots.add(meta.root);cipherBytes+=meta.cipherBytes;if(!prior.has(meta.root))newBytes+=meta.cipherBytes;}
  }
  return {size,cipherBytes,newBytes,packages,missing,links,large:newBytes>=100*1024*1024};
}
export async function exportPackageFile(dataDir,record,key,get){
  const p=record?.packageBackup;
  if(!p||typeof p.name!=='string'||!(/^[A-Za-z0-9][A-Za-z0-9_.+-]{0,199}\.zip$/.test(p.name))||p.name.includes('..'))throw Error('安装包文件名无效');
  const root=await privateDir(dataDir,'package-exports'),dir=join(root,randomUUID());await mkdir(dir,{mode:0o700});
  const final=join(dir,p.name),tmp=final+'.partial';
  let file;
  try{
    file=await open(tmp,'wx',0o600);
    for await(const chunk of packagePlaintext(record,key,get))await file.writeFile(chunk);
    await file.sync();await file.close();file=null;
    await rename(tmp,final);return {path:final,size:p.size,sha256:p.sha256};
  }catch(e){await file?.close().catch(()=>{});await rm(tmp,{force:true}).catch(()=>{});throw e;}
}
export const OFFLINE_MAGIC='HANAKOSYNC-PACKAGES-1';
export async function exportOfflinePackageBundle(dataDir,envelope,records,password,store){
  const root=await privateDir(dataDir,'offline-backups'),final=join(root,'HanakoSync-'+randomUUID()+'.hspkg'),tmp=final+'.partial';
  const file=await open(tmp,'wx',0o600),keys=new Map(),seen=new Set();
  async function write(text){await file.writeFile(text,'utf8');}
  try{
    await write(OFFLINE_MAGIC+'\n'+JSON.stringify({envelope})+'\n');
    for(const record of records){
      const meta=streamMeta(record.packageBackup?.stream);if(!meta)continue;
      if(!keys.has(meta.salt))keys.set(meta.salt,await packageKey(password,meta.salt));
      for await(const obj of packageObjects(record,keys.get(meta.salt),id=>store.get(id))){
        if(seen.has(obj.id))continue;seen.add(obj.id);await write(obj.id+'\t'+obj.text+'\n');
      }
    }
    await file.sync();await file.close();await rename(tmp,final);return final;
  }catch(e){await file.close().catch(()=>{});await rm(tmp,{force:true}).catch(()=>{});throw e;}
  finally{for(const key of keys.values())key.fill(0);}
}
