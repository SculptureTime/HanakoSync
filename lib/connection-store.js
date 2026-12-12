import {randomBytes,randomUUID,createCipheriv,createDecipheriv} from 'node:crypto';
import {mkdir,readFile,writeFile,rename,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {SyncError} from './core.js';
const AAD=Buffer.from('hanako-sync:local-connection:v1');
export function validateConnection(value){
  const {repo,token,password}=value??{};
  if(typeof repo!=='string'||!(/^[\w.-]{1,100}\/[\w.-]{1,100}$/).test(repo)||repo.split('/').some(x=>x==='.'||x==='..'))throw new SyncError('仓库格式应为 owner/repo');
  if(typeof token!=='string'||token.length<15||token.length>1024||/\s/.test(token))throw new SyncError('GitHub Token 格式错误');
  if(typeof password!=='string'||password.length<16||password.length>1024)throw new SyncError('同步密码至少16字符');
  return {repo,token,password};
}
export function createConnectionStore(dataDir){
  const paths=()=>{
    if(typeof dataDir!=='string'||!dataDir)throw new SyncError('宿主未提供扩展私有数据目录');
    return {key:join(dataDir,'connection.key'),vault:join(dataDir,'connection.vault.json')};
  };
  let queue=Promise.resolve();
  function serial(fn){const next=queue.then(fn);queue=next.catch(()=>{});return next;}
  async function keyFor(path,create){
    let key;
    try{key=await readFile(path);}
    catch(e){
      if(e.code!=='ENOENT'||!create)throw e;
      key=randomBytes(32);
      try{await writeFile(path,key,{flag:'wx',mode:0o600});}
      catch(err){key.fill(0);if(err.code!=='EEXIST')throw err;key=await readFile(path);}
    }
    if(key.length!==32){key.fill(0);throw Error('Invalid local key');}
    return key;
  }
  async function atomic(path,value){
    const temp=path+'.'+randomUUID()+'.tmp';
    try{await writeFile(temp,value,{flag:'wx',mode:0o600});await rename(temp,path);}
    finally{await rm(temp,{force:true}).catch(()=>{});}
  }
  return {
    load:()=>serial(async()=>{
      const p=paths();let raw;
      try{raw=await readFile(p.vault,'utf8');}catch(e){if(e.code==='ENOENT')return null;throw new SyncError('无法读取本地连接配置');}
      let key,plain;
      try{
        const e=JSON.parse(raw);
        if(e.version!==1||raw.length>16000)throw Error('Invalid local vault');
        key=await keyFor(p.key,false);
        const iv=Buffer.from(e.iv,'base64'),tag=Buffer.from(e.tag,'base64');
        if(iv.length!==12||tag.length!==16)throw Error('Invalid local vault');
        const decipher=createDecipheriv('aes-256-gcm',key,iv);decipher.setAAD(AAD);decipher.setAuthTag(tag);
        plain=Buffer.concat([decipher.update(Buffer.from(e.data,'base64')),decipher.final()]);
        return validateConnection(JSON.parse(plain.toString('utf8')));
      }catch{throw new SyncError('本地连接配置无法解密，请清除已保存连接后重新填写');}
      finally{key?.fill(0);plain?.fill(0);}
    }),
    save:value=>serial(async()=>{
      const v=validateConnection(value),p=paths();let key,plain;
      try{
        await mkdir(dataDir,{recursive:true});
        // Never generate a replacement key over an existing encrypted vault.
        let exists=true;try{await readFile(p.vault);}catch(e){if(e.code==='ENOENT')exists=false;else throw e;}
        key=await keyFor(p.key,!exists);
        plain=Buffer.from(JSON.stringify(v));const iv=randomBytes(12);
        const cipher=createCipheriv('aes-256-gcm',key,iv);cipher.setAAD(AAD);
        const data=Buffer.concat([cipher.update(plain),cipher.final()]);
        await atomic(p.vault,JSON.stringify({version:1,iv:iv.toString('base64'),tag:cipher.getAuthTag().toString('base64'),data:data.toString('base64')}));
      }catch{throw new SyncError('本地连接保存失败，请检查扩展私有存储；必要时清除旧连接');}
      finally{key?.fill(0);plain?.fill(0);}
    }),
    clear:()=>serial(async()=>{
      const p=paths();
      try{await rm(p.vault,{force:true});await rm(p.key,{force:true});}
      catch{throw new SyncError('清除已保存连接失败');}
    })
  };
}
