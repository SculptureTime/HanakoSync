import {createCipheriv,createDecipheriv,createHash,createHmac,randomBytes,scrypt} from 'node:crypto';
import {promisify} from 'node:util';
import {gzipSync,gunzipSync} from 'node:zlib';

const derive=promisify(scrypt);
const MAX_RAW=64*1024*1024, PART=320*1024, MAX_REFS=1024, MAX_BUNDLE=100*1024*1024;
const idOK=id=>typeof id==='string'&&/^[a-f0-9]{64}$/.test(id);
const error=()=>new Error('加密分片不完整、密码错误或数据已被修改');
const keyFor=(p,s)=>derive(p,s,32,{N:65536,r:8,p:1,maxmem:96*1024*1024});
const hmac=(key,bytes)=>createHmac('sha256',key).update('hanako-sync:shard:v3:').update(bytes).digest('hex');
const cipherHash=value=>createHash('sha256').update(value,'utf8').digest('hex');
function b64(s,max){
  if(typeof s!=='string'||s.length>max*2||!/^[A-Za-z0-9+/]*={0,2}$/.test(s))throw error();
  const b=Buffer.from(s,'base64');if(b.length>max||b.toString('base64')!==s)throw error();return b;
}
function encrypt(key,bytes,aad){
  const iv=randomBytes(12), c=createCipheriv('aes-256-gcm',key,iv);c.setAAD(Buffer.from(aad));
  const compressed=gzipSync(bytes);
  try{return [iv.toString('base64'),c.update(compressed).toString('base64')+'' , c.final().toString('base64'),c.getAuthTag().toString('base64')].join('.');}
  finally{compressed.fill(0);}
}
function decrypt(key,value,aad,max){
  if(typeof value!=='string'||value.length>2*max+1024)throw error();
  const fields=value.split('.');if(fields.length!==4)throw error();
  const [iv,first,last,tag]=fields;
  const v=b64(iv,12),t=b64(tag,16);if(v.length!==12||t.length!==16)throw error();
  const d=createDecipheriv('aes-256-gcm',key,v);d.setAAD(Buffer.from(aad));d.setAuthTag(t);
  const compressed=Buffer.concat([d.update(Buffer.concat([b64(first,max+1024),b64(last,max+1024)])),d.final()]);
  try{return gunzipSync(compressed,{maxOutputLength:max});}finally{compressed.fill(0);}
}
export function parseShardRoot(value){
  const root=typeof value==='string'?JSON.parse(value):value;
  if(root?.version!==3||root.kind!=='hanako-sync-shards'||typeof root.manifest!=='string'||root.manifest.length>900000||
     !Array.isArray(root.refs)||root.refs.length>MAX_REFS||!root.refs.every(idOK)||new Set(root.refs).size!==root.refs.length)throw error();
  const salt=b64(root.salt,16);if(salt.length!==16)throw error();
  return root;
}
export function parseShardBundle(value){
  if(typeof value!=='string'||value.length>MAX_BUNDLE)throw error();
  const b=JSON.parse(value);if(b?.version!==3||b.kind!=='hanako-sync-bundle'||!b.chunks||Array.isArray(b.chunks)||typeof b.chunks!=='object')throw error();
  const root=parseShardRoot(b.root), keys=Object.keys(b.chunks);
  if(keys.length!==root.refs.length||!root.refs.every(id=>Object.hasOwn(b.chunks,id)&&typeof b.chunks[id]==='string'&&b.chunks[id].length<=600000))throw error();
  return {root,chunks:b.chunks};
}
export function isShardBundle(value){try{return JSON.parse(value)?.kind==='hanako-sync-bundle';}catch{return false;}}
export function isShardRoot(value){try{return JSON.parse(value)?.kind==='hanako-sync-shards';}catch{return false;}}
const pack=(root,chunks)=>JSON.stringify({version:3,kind:'hanako-sync-bundle',root,chunks});
export {pack as packShardBundle};

function parseManifest(key,root){
  const plain=decrypt(key,root.manifest,'hanako-sync:manifest:v3',512*1024);
  try{
    const m=JSON.parse(plain.toString('utf8'));
    if(!Array.isArray(m.head)||!Array.isArray(m.buckets)||m.buckets.length!==16||!m.buckets.every(Array.isArray))throw error();
    if(m.packages!==undefined&&(!Array.isArray(m.packages)||m.packages.length>300||m.packages.some(x=>typeof x.id!=='string'||!Array.isArray(x.parts))||new Set(m.packages.map(x=>x.id)).size!==m.packages.length))throw error();
    const refs=[...m.head,...m.buckets.flat(),...(m.packages||[]).flatMap(x=>x.parts)];
    if(!m.lookup||typeof m.lookup!=='object'||Array.isArray(m.lookup)||Object.keys(m.lookup).length!==root.refs.length||!Object.entries(m.lookup).every(([hash,id])=>idOK(hash)&&root.refs.includes(id))||new Set(Object.values(m.lookup)).size!==root.refs.length)throw error();
    if(!refs.every(idOK)||refs.length>MAX_REFS||new Set(refs).size!==root.refs.length||!root.refs.every(id=>refs.includes(id)))throw error();
    return m;
  }finally{plain.fill(0);}
}
function readPart(key,chunks,id){
  if(typeof chunks[id]!=='string'||cipherHash(chunks[id])!==id)throw error();
  return decrypt(key,chunks[id],'hanako-sync:part:v3',PART);
}
export async function sealShards(snapshot,password,previous=null){
  let old=null,salt=randomBytes(16);
  if(previous&&isShardBundle(previous)){old=parseShardBundle(previous);salt=b64(old.root.salt,16);}
  const key=await keyFor(password,salt);
  try{
    const oldManifest=old?parseManifest(key,old.root):null;
    let size=0;const chunks=Object.create(null), refs=new Set(), lookup=Object.create(null);
    function split(value){
      const raw=Buffer.from(JSON.stringify(value));
      try{
        size+=raw.length;if(size>MAX_RAW)throw new Error('分片快照超过 64 MiB 原始数据上限');
        const ids=[];
        for(let i=0;i<raw.length;i+=PART){
          const part=raw.subarray(i,i+PART), fingerprint=hmac(key,part);
          let id=lookup[fingerprint];
          if(!id){
            const priorId=oldManifest?.lookup[fingerprint];
            if(priorId&&Object.hasOwn(old.chunks,priorId)){
              const prior=readPart(key,old.chunks,priorId);
              try{if(!prior.equals(part))throw error();}finally{prior.fill(0);}
              id=priorId;chunks[id]=old.chunks[id];
            }else{
              const encrypted=encrypt(key,part,'hanako-sync:part:v3');
              id=cipherHash(encrypted);chunks[id]=encrypted;
            }
            lookup[fingerprint]=id;refs.add(id);if(refs.size>MAX_REFS)throw error();
          }
          ids.push(id);
        }
        return ids;
      }finally{raw.fill(0);}
    }
    const {sessions=[],...head}=snapshot;
    const packages=[];
    if(Array.isArray(head.extensions))head.extensions=head.extensions.map(item=>{
      if(typeof item.packageBackup?.data!=='string')return item;
      const {data,...meta}=item.packageBackup;
      packages.push({id:item.id,parts:split(data)});
      return {...item,packageBackup:meta};
    });
    const buckets=Array.from({length:16},()=>[]);
    for(const session of sessions){
      const bucket=parseInt(hmac(key,Buffer.from('session:'+session.id)).slice(0,2),16)%16;
      buckets[bucket].push(session);
    }
    // Stable bucket membership; unchanged buckets retain their encrypted chunks.
    const m={head:split(head),buckets:buckets.map(list=>split(list.sort((a,b)=>a.id.localeCompare(b.id)))),order:sessions.map(s=>s.id),...(packages.length?{packages}:{}),lookup};
    const manifestBytes=Buffer.from(JSON.stringify(m));
    let encryptedManifest;
    try{if(manifestBytes.length>512*1024)throw error();encryptedManifest=encrypt(key,manifestBytes,'hanako-sync:manifest:v3');}finally{manifestBytes.fill(0);}
    const root={version:3,kind:'hanako-sync-shards',salt:salt.toString('base64'),refs:[...refs].sort(),manifest:encryptedManifest};
    parseShardRoot(root);
    const result=pack(root,chunks);if(result.length>MAX_BUNDLE)throw error();return result;
  }finally{key.fill(0);}
}
export async function openShards(value,password){
  const {root,chunks}=parseShardBundle(value),key=await keyFor(password,b64(root.salt,16));
  let size=0;
  try{
    const m=parseManifest(key,root);
    function join(ids){
      const parts=[];
      try{
        for(const id of ids){const part=readPart(key,chunks,id);parts.push(part);size+=part.length;if(size>MAX_RAW)throw error();}
        const raw=Buffer.concat(parts);try{return JSON.parse(raw.toString('utf8'));}finally{raw.fill(0);}
      }finally{for(const p of parts)p.fill(0);}
    }
    const head=join(m.head),sessions=m.buckets.flatMap(ids=>{const x=join(ids);if(!Array.isArray(x))throw error();return x;});
    const map=new Map(sessions.map(s=>[s.id,s]));
    if(!Array.isArray(m.order)||m.order.length!==sessions.length||map.size!==sessions.length||new Set(m.order).size!==sessions.length||!m.order.every(id=>map.has(id)))throw error();
    if(head?.version!==2||Object.hasOwn(head,'sessions'))throw error();
    for(const pkg of m.packages||[]){const item=head.extensions?.find(x=>x.id===pkg.id),data=join(pkg.parts);if(!item?.packageBackup||typeof data!=='string'||Object.hasOwn(item.packageBackup,'data'))throw error();item.packageBackup.data=data;}
    return {...head,sessions:m.order.map(id=>map.get(id))};
  }finally{key.fill(0);}
}
