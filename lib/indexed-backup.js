import {parseIncrementalJson} from './incremental-json.js';
// Indexed protocol v4 foundation. No legacy envelope or host RPC dependencies.
// Reuse the audited content-addressed object codec with a separate key namespace.
import {createHmac,randomBytes} from 'node:crypto';
import {PACKAGE_PART,packageKey,encryptPackageObject,decryptPackageObject,packageObjectId} from './package-stream.js';

export const INDEX_VERSION=4;
export const INDEX_LAYOUT='project-resources-shared-v2';
export const INDEX_DOMAINS=Object.freeze(['providers','agents','roles','settings','mcp','extensions','skills','schedules','workspaces','sessions','packages']);
const HEX=/^[a-f0-9]{64}$/, SALT=/^[a-f0-9]{32}$/;
const validId=x=>typeof x==='string'&&HEX.test(x);
const domainOK=x=>INDEX_DOMAINS.includes(x);
const fail=()=>new Error('索引或加密对象无效');
const statuses=new Set(['complete','partial','excluded','denied','failed','sealed']);
const PAGE_PARTS=256;
const own=(x,k)=>Object.hasOwn(x,k);
export const newIndexSalt=()=>randomBytes(16).toString('hex');
export async function indexKey(password,salt){
  if(typeof password!=='string'||password.length<16||password.length>1024||!SALT.test(salt))throw fail();
  return packageKey('hanako-sync:index:v4:'+password,salt);
}
function fingerprint(key){return createHmac('sha256',key.subarray(32)).update('hanako-sync:index:v4:content\0');}
export function parseIndexRoot(input){
  let x;try{x=typeof input==='string'?JSON.parse(input):input;}catch{throw fail();}
  if(x?.version!==INDEX_VERSION||x.kind!=='hanako-sync-index'||x.layout!==INDEX_LAYOUT||typeof x.salt!=='string'||!SALT.test(x.salt)||!validId(x.root))throw new Error('不支持的备份协议，请重新备份');
  return {version:INDEX_VERSION,kind:'hanako-sync-index',layout:INDEX_LAYOUT,salt:x.salt,root:x.root};
}
function descriptor(x){
  if(!x||!validId(x.root)||!validId(x.hash)||!Number.isSafeInteger(x.size)||x.size<0||!Number.isSafeInteger(x.chunks)||x.chunks<0||x.chunks!==Math.ceil(x.size/PACKAGE_PART))throw fail();
  return x;
}
function decode(raw){try{return JSON.parse(raw.toString('utf8'));}catch{throw fail();}finally{raw.fill(0);}}
async function putObject(key,type,raw,put){
  const {id,text}=encryptPackageObject(key,type,raw);
  await put(id,text,type);return id;
}
async function getObject(key,id,type,get){
  if(!validId(id))throw fail();
  return decryptPackageObject(key,id,await get(id,type),type).raw;
}
// Streams are staged in bounded chunks; the page chain has no fixed total cap.
export async function stageIndexedBytes(source,key,put,{concurrency=1,knownChunks=null,onChunkReuse=null}={}){
  if(!Number.isInteger(concurrency)||concurrency<1||concurrency>8)throw fail();
  const hash=fingerprint(key),buf=Buffer.alloc(PACKAGE_PART);
  let used=0,size=0,chunks=0,previous=null,parts=[],pending=[];
  async function drain(){const batch=pending;pending=[];const results=await Promise.allSettled(batch.map(o=>put(o.id,o.text,'chunk')));for(let i=0;i<results.length;i++)if(results[i].status==='fulfilled')knownChunks?.add(batch[i].id);const failed=results.find(x=>x.status==='rejected');if(failed)throw failed.reason;}
  async function page(){
    await drain();
    const raw=Buffer.from(JSON.stringify({kind:'index-byte-page',previous,start:chunks-parts.length,parts}));
    try{previous=await putObject(key,'page',raw,put);}finally{raw.fill(0);}
    parts=[];
  }
  async function flush(){
    if(!used)return;
    const raw=buf.subarray(0,used),id=packageObjectId(key,'chunk',raw);
    parts.push(id);chunks++;used=0;
    if(knownChunks?.has(id)||pending.some(x=>x.id===id)){onChunkReuse?.();return;}
    pending.push(encryptPackageObject(key,'chunk',raw));
    if(pending.length>=concurrency)await drain();
    if(parts.length===PAGE_PARTS)await page();
  }
  try{
    for await(const input of source){
      const data=Buffer.isBuffer(input)?input:Buffer.from(input);
      size+=data.length;if(!Number.isSafeInteger(size))throw fail();hash.update(data);
      for(let pos=0;pos<data.length;){
        const n=Math.min(PACKAGE_PART-used,data.length-pos);data.copy(buf,used,pos,pos+n);used+=n;pos+=n;
        if(used===PACKAGE_PART)await flush();
      }
    }
    await flush();if(parts.length||previous===null)await page();
    return {root:previous,hash:hash.digest('hex'),size,chunks};
  }finally{buf.fill(0);}
}
async function pageList(desc,key,get){
  const pages=[];let id=desc.root,end=desc.chunks;
  while(id!==null){
    const p=decode(await getObject(key,id,'page',get));
    if(p?.kind!=='index-byte-page'||!Number.isSafeInteger(p.start)||p.start<0||!Array.isArray(p.parts)||p.parts.length>PAGE_PARTS||!p.parts.every(validId)||p.start+p.parts.length!==end||!(p.previous===null||validId(p.previous))||(!p.parts.length&&(desc.chunks!==0||p.previous!==null)))throw fail();
    pages.push(id);end=p.start;id=p.previous;
  }
  if(end!==0)throw fail();return pages.reverse();
}
// Read only authenticated page metadata, never chunk bodies.
export async function* indexedChunkIds(input,key,get){
  const d=descriptor(input);for(const id of await pageList(d,key,get)){const p=decode(await getObject(key,id,'page',get));yield* p.parts;}
}
// Consumer must finish iteration before committing a restore; final hash is checked at EOF.
export async function* readIndexedBytes(input,key,get,{concurrency=1}={}){
  if(!Number.isInteger(concurrency)||concurrency<1||concurrency>8)throw fail();
  const d=descriptor(input),hash=fingerprint(key);let size=0,count=0;
  for(const id of await pageList(d,key,get)){
    const p=decode(await getObject(key,id,'page',get));
    for(let i=0;i<p.parts.length;i+=concurrency){
      const batch=await Promise.allSettled(p.parts.slice(i,i+concurrency).map(part=>getObject(key,part,'chunk',get)));
      try{
        const failed=batch.find(x=>x.status==='rejected');if(failed)throw failed.reason;
        for(const result of batch){
          const raw=result.value;count++;size+=raw.length;
          if(size>d.size||(count<d.chunks&&raw.length!==PACKAGE_PART))throw fail();
          hash.update(raw);yield raw;
        }
      }finally{for(const result of batch)if(result.status==='fulfilled')result.value.fill(0);}
    }
  }
  if(count!==d.chunks||size!==d.size||hash.digest('hex')!==d.hash)throw fail();
}
// Stable JSON ordering for semantic configuration hashes. JSON values only.
export function canonicalIndexedJson(value){
  const normalized=JSON.parse(JSON.stringify(value));
  function sort(v){
    if(Array.isArray(v))return v.map(sort);
    if(v===null||typeof v!=='object')return v;
    const result=Object.create(null);
    for(const k of Object.keys(v).sort())result[k]=sort(v[k]);
    return result;
  }
  return JSON.stringify(sort(normalized));
}
// Emit canonical JSON incrementally, including long strings without a
// second full-size serialized copy. Inputs are JSON-compatible host values.
export function* indexedJsonPieces(value){
  const active=new Set();
  function* str(v){
    yield '"';
    for(let i=0;i<v.length;){
      let end=Math.min(i+16384,v.length);
      if(end<v.length&&v.charCodeAt(end-1)>=0xD800&&v.charCodeAt(end-1)<=0xDBFF&&v.charCodeAt(end)>=0xDC00&&v.charCodeAt(end)<=0xDFFF)end++;
      yield JSON.stringify(v.slice(i,end)).slice(1,-1);i=end;
    }
    yield '"';
  }
  function norm(v,k){if(v&&typeof v.toJSON==='function')return v.toJSON(k);return v;}
  const omitted=v=>v===undefined||typeof v==='function'||typeof v==='symbol';
  function* walk(v,k,normalized=false){
    if(!normalized)v=norm(v,k);
    if(typeof v==='string'){yield* str(v);return;}
    if(v===null||typeof v!=='object'){const raw=JSON.stringify(v);if(raw===undefined)throw fail();yield raw;return;}
    if(active.has(v))throw fail();active.add(v);
    try{
      if(Array.isArray(v)){
        yield '[';
        for(let i=0;i<v.length;i++){if(i)yield ',';const item=norm(v[i],String(i));yield* walk(omitted(item)?null:item,String(i),true);}
        yield ']';
      }else{
        yield '{';let first=true;
        // JS enumeration orders canonical integer keys numerically.
        const keys=Object.keys(Object.fromEntries(Object.keys(v).sort().map(x=>[x,0])));
        for(const name of keys){const item=norm(v[name],name);if(omitted(item))continue;if(!first)yield ',';first=false;yield* str(name);yield ':';yield* walk(item,name,true);}
        yield '}';
      }
    }finally{active.delete(v);}
  }
  yield* walk(value,'');
}
export function* indexedJsonBlocks(value){let block='';for(const piece of indexedJsonPieces(value)){block+=piece;if(block.length>=32768){yield block;block='';}}if(block)yield block;}
export function indexedJsonFingerprint(value,key){
  const hash=fingerprint(key);let size=0;
  for(const piece of indexedJsonBlocks(value)){hash.update(piece);size+=Buffer.byteLength(piece);}
  return {hash:hash.digest('hex'),size};
}
export async function stageIndexedJson(value,key,put,options){
  return stageIndexedBytes(indexedJsonBlocks(value),key,put,options);
}
export async function readIndexedJson(desc,key,get,options){
  const decoder=new TextDecoder('utf-8',{fatal:true});
  async function* decoded(){for await(const raw of readIndexedBytes(desc,key,get,options))yield decoder.decode(raw,{stream:true});yield decoder.decode();}
  return parseIncrementalJson(decoded());
}
// Opaque paths are stable across renames, scoped to the encryption key and domain.
export function indexedProjectScope(domain,id,key){
  if(!domainOK(domain)||typeof id!=='string'||!id)throw fail();
  const opaque=createHmac('sha256',key.subarray(32)).update('hanako-sync:index:v4:project\0').update(JSON.stringify([domain,id])).digest('hex');
  return domain+'/'+opaque;
}
export const indexedScopedPut=(put,scope)=>(id,text)=>put(id,text,scope);
export const indexedScopedGet=(get,scope)=>id=>get(id,scope);
const semanticFields=['name','type','version','path','dependencies','catalog'];
export function indexedRowIdentity(row){
  const semantic={hash:row.hash,size:row.size};
  for(const k of semanticFields)if(own(row,k))semantic[k]=row[k];
  return canonicalIndexedJson(semantic);
}
function indexRow(x,requireData){
  if(!x||typeof x.id!=='string'||!x.id||!validId(x.hash)||!Number.isSafeInteger(x.size)||x.size<0||!['complete','partial'].includes(x.status))throw fail();
  if(x.project!==undefined){descriptor(x.project);if(typeof x.project.scope!=='string'||x.data!==undefined)throw fail();}
  else if(requireData||x.data!==undefined){const d=descriptor(x.data);if(d.hash!==x.hash||d.size!==x.size)throw fail();}
  if(x.dependencies!==undefined&&(!Array.isArray(x.dependencies)||x.dependencies.some(d=>!domainOK(d?.domain)||typeof d.id!=='string'||!d.id)))throw fail();
  return x;
}
export function validateDomainIndex(x,domain,{requireData=true}={}){
  if(!domainOK(domain)||x?.version!==INDEX_VERSION||x.domain!==domain||!statuses.has(x.status)||!Array.isArray(x.items))throw fail();
  const ids=new Set();
  for(const row of x.items){indexRow(row,requireData);if(ids.has(row.id))throw fail();ids.add(row.id);}
  return x;
}
export function makeDomainIndex(domain,status,items,options){
  return validateDomainIndex({version:INDEX_VERSION,domain,status,items:[...items].sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0)},domain,options);
}
export async function stageDomainIndex(index,key,put){
  validateDomainIndex(index,index.domain);
  const scope=index.domain+'/indexes';
  return {...await stageIndexedJson(index,key,indexedScopedPut(put,scope)),scope};
}
export async function loadDomainIndex(total,domain,key,get){
  if(!domainOK(domain))throw fail();
  if(!own(total.domains,domain))return null;
  const desc=total.domains[domain],scope=domain+'/indexes';
  if(desc.scope!==scope)throw fail();
  return validateDomainIndex(await readIndexedJson(desc,key,indexedScopedGet(get,scope)),domain);
}
function validateTotal(x){
  if(x?.version!==INDEX_VERSION||!x.domains||Array.isArray(x.domains)||typeof x.domains!=='object')throw fail();
  if(x.publishedAt!==undefined&&(typeof x.publishedAt!=='string'||!Number.isFinite(Date.parse(x.publishedAt))))throw fail();
  for(const [domain,d] of Object.entries(x.domains)){if(!domainOK(domain))throw fail();descriptor(d);}
  return x;
}
// The small total index contains only domain descriptors, not item bodies.
export async function stageTotalIndex(domains,key,salt,put){
  const total=validateTotal({version:INDEX_VERSION,publishedAt:new Date().toISOString(),domains});
  const raw=Buffer.from(JSON.stringify(total));
  try{return parseIndexRoot({version:INDEX_VERSION,kind:'hanako-sync-index',layout:INDEX_LAYOUT,salt,root:await putObject(key,'page',raw,indexedScopedPut(put,undefined))});}
  finally{raw.fill(0);}
}
export async function loadTotalIndex(root,key,get){
  return validateTotal(decode(await getObject(key,parseIndexRoot(root).root,'page',indexedScopedGet(get,undefined))));
}
// Only a complete observation establishes absence. Partial rows are never
// authoritative for overwriting a differing complete remote row.
export function compareDomainIndexes(local,remote,base=null){
  const domain=local?.domain||remote?.domain||base?.domain;
  if(local)validateDomainIndex(local,domain,{requireData:false});
  for(const x of [remote,base])if(x)validateDomainIndex(x,domain);
  const map=x=>new Map((x?.items||[]).map(r=>[r.id,r]));
  const l=map(local),r=map(remote),b=map(base);
  const ids=[...new Set([...l.keys(),...r.keys(),...b.keys()])].sort();
  const value=(row,index)=>row?.status==='complete'?indexedRowIdentity(row):row?undefined:index?.status==='complete'?null:undefined;
  return ids.map(id=>{
    const a=l.get(id),z=r.get(id),old=b.get(id);
    const lh=value(a,local),rh=value(z,remote),bh=value(old,base);
    let kind;
    if(lh===undefined||rh===undefined)kind='unknown';
    else if(lh===rh)kind='same';
    else if(base&&(bh===undefined||lh!==bh&&rh!==bh))kind='conflict';
    else if(lh===null)kind=base&&rh===bh?'local-delete':'remote-only';
    else if(rh===null)kind=base&&lh===bh?'remote-delete':'local-only';
    else if(!base)kind='conflict';
    else kind=lh===bh?'remote-change':'local-change';
    return {id,kind,local:a||null,remote:z||null,base:old||null};
  });
}
// Resolve selected item dependencies using indexes only. Missing dependencies
// are errors, not silent omissions. No content is read by this function.
export async function selectedIndexRows(total,selection,key,get){
  const cache=new Map(),seen=new Map(),result=[];
  const queue=[...selection];
  for(let i=0;i<queue.length;i++){
    const {domain,id}=queue[i];
    if(!domainOK(domain)||typeof id!=='string'||!id)throw fail();
    if(!seen.has(domain))seen.set(domain,new Set());
    if(seen.get(domain).has(id))continue;seen.get(domain).add(id);
    if(!cache.has(domain)){
      const index=await loadDomainIndex(total,domain,key,get);
      cache.set(domain,new Map((index?.items||[]).map(r=>[r.id,r])));
    }
    const row=cache.get(domain).get(id);
    if(!row||row.status!=='complete')throw new Error('所选备份项目或依赖不完整');
    result.push({domain,row});queue.push(...(row.dependencies||[]));
  }
  return result;
}
