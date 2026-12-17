import {createHash} from 'node:crypto';
import {lstat,readdir,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {crc32,deflateRawSync} from 'node:zlib';
import {streamMeta,packageObjectStore,packageKey,stagePackageStream} from './package-stream.js';
import {stableFileChunks,streamInstalledZip} from './package-zip-stream.js';
import {hasAgentLocalCredential} from './host/adapter.js';
import {sameInstallation,installationSourceKey} from './portable-extension-config.js';

// Legacy inline archive decoding remains for old backups only.
const hash=b=>createHash('sha256').update(b).digest('hex');
const digest=x=>typeof x==='string'&&/^[a-f0-9]{64}$/i.test(x)?x.toLowerCase():undefined;
const token=x=>typeof x==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.+-]{0,199}$/.test(x)&&!x.includes('..')&&!['__proto__','constructor','prototype'].includes(x.toLowerCase());
const repoPattern=/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const kinds={'app':'apps','role':'roles','connector':'connectors','skill':'skills','recipe':'recipes','bundle':'bundles','sticker-pack':'sticker-packs'};
const packageName=x=>token(x.kind)&&token(x.id)&&token(x.version)?x.kind+'-'+x.id+'-'+x.version+'.zip':null;
function releaseParts(value){
  if(typeof value!=='string'||value.length>1024)return null;
  try{
    const u=new URL(value);
    if(u.protocol!=='https:'||u.host!=='github.com'||u.username||u.password||u.search||u.hash)return null;
    const m=/^\/([^/]+)\/([^/]+)\/releases\/download\/([^/]+)\/([^/]+)$/.exec(u.pathname);
    if(!m)return null;
    const [,owner,repo,rawTag,rawName]=m,tag=decodeURIComponent(rawTag),name=decodeURIComponent(rawName);
    if(!repoPattern.test(owner+'/'+repo)||!token(tag)||!token(name)||!name.endsWith('.zip'))return null;
    return {repo:owner+'/'+repo,tag,name,url:u.toString()};
  }catch{return null;}
}
function repoOf(value){
  if(typeof value!=='string')return null;
  const r=value.replace(/^https:\/\/github\.com\//,'').replace(/\/$/,'').replace(/\.git$/,'');
  return repoPattern.test(r)&&!r.includes('..')?r:null;
}
export function installedPackageHint(raw){
  const source=raw?.source&&typeof raw.source==='object'?raw.source:{};
  const archive=source.archive||raw?.archive||{};
  const sha256=digest(archive.sha256)||digest(source.sha256)||digest(raw?.integrity?.archiveSha256)||digest(raw?.integrity?.archive?.sha256);
  const rel=releaseParts(archive.url||source.packageUrl||source.downloadUrl||raw?.packageUrl);
  const repo=rel?.repo||repoOf(source.repository)||repoOf(source.repo)||repoOf(raw?.repository);
  const tag=rel?.tag||(token(source.tag)?source.tag:null);
  return repo||sha256?{...(repo?{repo}:{}),...(tag?{tag}:{}),...(sha256?{sha256}:{}),...(rel?{url:rel.url}:{})}:undefined;
}
export function packageIdentity(item){return JSON.stringify([item.id,item.kind||'',item.version||'',item.installScope||'',item.ref||'',item.packageHint?.sha256||'',installationSourceKey(item.source)]);}
export function packageMeta(record){
  const x=record?.packageBackup;
  if(!x||!['link','archive','directory','missing'].includes(x.mode))return null;
  if(x.mode==='missing')return {mode:x.mode,reason:'未找到可靠下载链接或可备份的本地安装包'};
  if(!digest(x.sha256)||!token(x.name)||!Number.isSafeInteger(x.size)||x.size<1)return null;
  if(x.mode==='link'){
    const rel=releaseParts(x.url);
    if(!rel||rel.name!==x.name)return null;
    return {mode:x.mode,name:x.name,sha256:x.sha256,size:x.size,url:rel.url,...(x.stale?{stale:true}:{})};
  }
  const stream=streamMeta(x.stream);
  if(x.stream&&!stream)return null;
  return {mode:x.mode,name:x.name,sha256:x.sha256,size:x.size,...(stream?{stream}:{}),...(x.stale?{stale:true}:{})};
}
export function packageBytes(record){
  const meta=packageMeta(record);
  if(!meta||!['archive','directory'].includes(meta.mode))throw Error('此项目没有本地备份包');
  const data=record.packageBackup.data;
  if(typeof data!=='string')throw Error('旧版内嵌安装包数据无效');
  const bytes=Buffer.from(data,'base64');
  if(bytes.toString('base64')!==data||bytes.length!==meta.size||hash(bytes)!==meta.sha256||bytes.readUInt32LE(0)!==0x04034b50)throw Error('安装包校验失败');
  return bytes;
}
export async function resolvePackageLink(item,fetcher){
  const hint=item.packageHint||{},repo=repoOf(hint.repo)||repoOf(item.source?.repo)||repoOf(item.source?.repository);
  const name=packageName(item);
  if(!repo||!name||typeof fetcher!=='function')return null;
  const known=releaseParts(hint.url);
  const expected=digest(hint.sha256);
  const tags=[...new Set([hint.tag,'v'+item.version,item.version].filter(token))];
  for(const tag of tags){
    try{
      // Public release metadata only: NEVER send the private backup repository PAT.
      const res=await fetcher('https://api.github.com/repos/'+repo+'/releases/tags/'+encodeURIComponent(tag),{method:'GET',headers:{Accept:'application/vnd.github+json'},redirect:'error',timeoutMs:5000,maxResponseBytes:1024*1024,cacheTtlMs:0});
      if(!res.ok)continue;
      const release=await res.json();
      if(release.draft||release.tag_name!==tag||!Array.isArray(release.assets))continue;
      for(const asset of release.assets){
        const rel=releaseParts(asset.browser_download_url),sha256=digest(String(asset.digest||'').replace(/^sha256:/,''));
        if(!rel||rel.repo.toLowerCase()!==repo.toLowerCase()||rel.tag!==tag||rel.name!==asset.name||!sha256||!Number.isSafeInteger(asset.size)||asset.size<1)continue;
        // A verified installed archive digest allows a nonstandard asset filename.
        // Otherwise require the official kind/id/version archive filename exactly.
        if(expected?sha256!==expected:asset.name!==name)continue;
        if(known&&expected&&known.repo.toLowerCase()!==repo.toLowerCase())continue;
        return {mode:'link',name:asset.name,sha256,size:asset.size,url:rel.url};
      }
    }catch{/* inaccessible releases use the local fallback */}
  }
  return null;
}
async function regular(root,segments){
  let path=root;
  for(const segment of segments){
    path=join(path,segment);let st;
    try{st=await lstat(path);}catch(e){if(e.code==='ENOENT')return null;throw e;}
    if(st.isSymbolicLink())throw Error('安装包路径含链接');
  }
  return path;
}
const safeSegment=s=>typeof s==='string'&&s.length<=200&&s!=='.'&&s!=='..'&&!/[\\/:*\x00-\x1f]/.test(s)&&!s.endsWith('.')&&!s.endsWith(' ')&&!/^(?:\.env(?:\.|$)|\.git$|\.npmrc$|\.ssh$|app-data$|plugin-data$|storage$|auth\.json$|credentials?(?:\.|$)|secrets?(?:\.|$)|tokens?(?:\.|$)|approval(?:\.|$))/i.test(s)&&!/\.(?:pem|key|p12|pfx|sqlite|db)$/i.test(s);
// Deterministic ZIP (standard UTF-8 paths, no timestamps). This is a local
// directory reconstruction, NOT an official market-approved original.
export function zipInstalledFiles(entries){
  const locals=[],centrals=[];let offset=0;
  for(const [path,raw] of entries){
    const name=Buffer.from(path),compressed=deflateRawSync(raw,{level:6}),crc=crc32(raw),head=Buffer.alloc(30),central=Buffer.alloc(46);
    head.writeUInt32LE(0x04034b50);head.writeUInt16LE(20,4);head.writeUInt16LE(0x800,6);head.writeUInt16LE(8,8);head.writeUInt32LE(crc,14);head.writeUInt32LE(compressed.length,18);head.writeUInt32LE(raw.length,22);head.writeUInt16LE(name.length,26);
    central.writeUInt32LE(0x02014b50);central.writeUInt16LE(20,4);central.writeUInt16LE(20,6);central.writeUInt16LE(0x800,8);central.writeUInt16LE(8,10);central.writeUInt32LE(crc,16);central.writeUInt32LE(compressed.length,20);central.writeUInt32LE(raw.length,24);central.writeUInt16LE(name.length,28);central.writeUInt32LE(offset,42);
    locals.push(head,name,compressed);centrals.push(central,name);offset+=head.length+name.length+compressed.length;

  }
  const center=Buffer.concat(centrals),end=Buffer.alloc(22);end.writeUInt32LE(0x06054b50);end.writeUInt16LE(entries.length,8);end.writeUInt16LE(entries.length,10);end.writeUInt32LE(center.length,12);end.writeUInt32LE(offset,16);
  return Buffer.concat([...locals,center,end]);
}
async function findOriginal(home,expected){
  if(!expected)return null;
  const root=await regular(home,['extensions','snapshots']);if(!root)return null;
  async function walk(dir){
    for(const ent of await readdir(dir,{withFileTypes:true})){
      if(ent.isSymbolicLink()||!safeSegment(ent.name))continue;
      const path=join(dir,ent.name);
      if(ent.isDirectory()){const found=await walk(path);if(found)return found;}
      else if(ent.isFile()&&/\.zip$/i.test(ent.name)){
        const st=await lstat(path);if(st.size<4)continue;
        const h=createHash('sha256');let first=Buffer.alloc(0);
        for await(const b of stableFileChunks(path,st)){
          if(first.length<4)first=Buffer.concat([first,b.subarray(0,4-first.length)]);
          h.update(b);
        }
        if(first.length===4&&first.readUInt32LE(0)===0x04034b50&&h.digest('hex')===expected)return {path,stat:st};
      }
    }
    return null;
  }
  return walk(root);
}
async function installedDirectory(home,item,placements){
  if(!Object.hasOwn(kinds,item.kind)||!token(item.id)||!token(item.version))return null;
  const place=placements?.[item.id];
  if(item.installScope!=='device'&&!place&&await regular(home,['studios']))return null;
  const parts=place?place.split('/'):[kinds[item.kind],item.id];
  if(parts.some(x=>!token(x))||parts.at(-2)!==kinds[item.kind]||parts.at(-1)!==item.id||!(parts.length===2||parts.length===4&&parts[0]==='studios'))return null;
  const dir=await regular(home,parts);
  if(!dir||!(await lstat(dir)).isDirectory())return null;
  const manifest=await regular(dir,['manifest.json']);if(!manifest)return null;
  const st=await lstat(manifest);if(!st.isFile()||st.size>1024*1024)return null;
  const identity=JSON.parse(await readFile(manifest,'utf8'));
  if(identity.id!==item.id||identity.version!==item.version||(identity.kind&&identity.kind!==item.kind))return null;
  return dir;
}
async function* installedEntries(dir,id){
  const seen=new Set();
  async function* walk(path,prefix){
    const list=(await readdir(path,{withFileTypes:true})).sort((a,b)=>a.name.localeCompare(b.name,'en'));
    for(const ent of list){
      if(!safeSegment(ent.name)||ent.isSymbolicLink())throw Error('安装目录含私有文件或链接，不能完整打包');
      const rel=prefix+ent.name,full=join(path,ent.name),st=await lstat(full);
      if(st.isSymbolicLink())throw Error('安装目录含链接');
      if(st.isDirectory())yield* walk(full,rel+'/');
      else if(st.isFile()){
        if(seen.has(rel.toLowerCase()))throw Error('安装目录路径重复');
        seen.add(rel.toLowerCase());yield {name:id+'/'+rel,path:full,stat:st};
      }else throw Error('安装目录含特殊文件');
    }
  }
  yield* walk(dir,'');
}
export async function collectLocalPackages(home,installed,requests,{dataDir,password,salt,placements}={}){
  const result=[],store=packageObjectStore(dataDir),key=await packageKey(password,salt);
  try{
    for(const want of requests){
      const item=installed.find(x=>packageIdentity(x)===packageIdentity(want));
      if(!item)continue;
      const name=packageName(item);if(!name)continue;
      try{
        const original=await findOriginal(home,item.packageHint?.sha256);
        const dir=original?null:await installedDirectory(home,item,placements);
        if(!original&&!dir){result.push({id:item.id,packageBackup:{mode:'missing'}});continue;}
        const source=original?stableFileChunks(original.path,original.stat):streamInstalledZip(installedEntries(dir,item.id));
        const staged=await stagePackageStream(source,key,salt,store,{expectedSha:original?item.packageHint.sha256:undefined});
        result.push({id:item.id,packageBackup:{mode:original?'archive':'directory',name,...staged}});
      }catch(e){
        if(['ENOSPC','EDQUOT','EIO'].includes(e?.code))throw e;
        result.push({id:item.id,packageBackup:{mode:'missing'}});
      }
    }
    return result;
  }finally{key.fill(0);}
}
async function preparePackageList(snapshot,local,previous,{fetcher,localReader,online=true}={}){
  const candidates=new Map((local?.extensions||[]).map(x=>[x.id,x])),old=new Map((previous?.extensions||[]).map(x=>[x.id,x]));
  const work=(snapshot.extensions||[]).filter(item=>candidates.has(item.id)&&packageIdentity(candidates.get(item.id))===packageIdentity(item));
  const missing=[],deadline=Date.now()+20000;
  function priorFor(item){const prior=old.get(item.id);return prior&&packageIdentity(prior)===packageIdentity(item)?prior:null;}
  // Bounded concurrent public Release metadata lookup.
  for(let n=0;n<work.length;n+=4){
    await Promise.all(work.slice(n,n+4).map(async item=>{
      const current=candidates.get(item.id),prior=priorFor(item),priorMeta=packageMeta(prior);
      if(online&&Date.now()<deadline){
        const link=await resolvePackageLink(current,async (...args)=>{
          if(Date.now()>=deadline||typeof fetcher!=='function')throw Error('Release 查询不可用');
          return fetcher(...args);
        });
        if(link){item.packageBackup=link;return;}
      }
      // Only an exact registered original hash is immutable. Re-scan
      // reconstructed directories even when their version has not changed.
      if(online&&priorMeta?.mode==='archive'&&priorMeta.stream&&digest(current.packageHint?.sha256)===priorMeta.sha256){
        item.packageBackup=prior.packageBackup;return;
      }
      missing.push(current);
    }));
  }
  if(missing.length){
    const items=typeof localReader==='function'?await localReader(missing):[];
    for(const current of missing){
      const item=snapshot.extensions.find(x=>x.id===current.id),prior=priorFor(item);
      const next=items.find(x=>x.id===current.id)?.packageBackup;
      if(next&&next.mode!=='missing'){item.packageBackup=next;continue;}
      const meta=packageMeta(prior);
      if(meta&&['archive','directory'].includes(meta.mode)){
        if(meta.stream&&online){item.packageBackup={...prior.packageBackup,stale:true};continue;}
        if(!meta.stream)try{packageBytes(prior);item.packageBackup={...prior.packageBackup,stale:true};continue;}catch{}
      }
      if(meta?.mode==='link'&&online){item.packageBackup={...prior.packageBackup,stale:true};continue;}
      item.packageBackup={mode:'missing'};
    }
  }
  return snapshot;
}
// Role installation metadata belongs to the role project, independently of
// whether the user also selected the extension inventory.
export function rolePackageRecord(role){
  const x=role?.installation;
  if(!x||x.id!==role.id||x.kind!=='role'||!x.version)return null;
  return {...x,packageDomain:'roles',...(role.packageBackup?{packageBackup:role.packageBackup}:{})};
}
export function packageRecords(snapshot){
  return [...(snapshot?.extensions||[]).map(x=>({...x,packageDomain:'extensions'})),...(snapshot?.roles||[]).map(rolePackageRecord).filter(Boolean)];
}
export const packageRecordKey=x=>JSON.stringify([x.packageDomain||'extensions',x.id]);
export function attachPackageRecords(snapshot,records){
  const byKey=new Map(records.map(x=>[packageRecordKey(x),x]));
  for(const item of packageRecords(snapshot)){
    const ready=byKey.get(packageRecordKey(item));
    if(!ready||packageIdentity(ready)!==packageIdentity(item)||!packageMeta(ready))continue;
    const row=(snapshot[item.packageDomain]||[]).find(x=>x.id===item.id);
    if(row)row.packageBackup=ready.packageBackup;
  }
}
export async function prepareInstallPackages(snapshot,local,previous,options={}){
  for(const domain of ['extensions','roles']){
    const rows=s=>packageRecords(s).filter(x=>x.packageDomain===domain);
    const target={extensions:rows(snapshot)};
    if(!target.extensions.length)continue;
    await preparePackageList(target,{extensions:rows(local)},{extensions:rows(previous)},options);
    attachPackageRecords(snapshot,target.extensions);
  }
  return snapshot;
}
export function packagePlan(local,backup){
  const installed=packageRecords(local);
  return packageRecords(backup).map(item=>{
    const match=installed.find(x=>x.packageDomain===item.packageDomain&&sameInstallation(x,item));
    return {id:item.id,domain:item.packageDomain,kind:item.kind,version:item.version,installed:Boolean(match),package:packageMeta(item)||{mode:'missing'}};
  });
}
