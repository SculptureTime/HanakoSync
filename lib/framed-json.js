// Bounded encrypted JSON event stream for the extension's own private IPC
// and transactional rollback files. No plaintext temp files; publish only
// after complete authentication. This is not a remote backup wire format.
import {createCipheriv,createDecipheriv,createHmac,randomBytes,randomUUID} from 'node:crypto';
import {open,rename,rm,lstat} from 'node:fs/promises';
const MAGIC=Buffer.from('HANAKO-FRAMED-JSON-3\n'),LEGACY_MAGIC=Buffer.from('HANAKO-FRAMED-JSON-2\n'),MAX=256*1024,SEG=8192;
const fail=()=>new Error('加密数据流不完整或认证失败');
const omitted=v=>v===undefined||typeof v==='function'||typeof v==='symbol';
const LAZY=Symbol('internal-framed-object');
export function framedLazyObject(entries){if(typeof entries!=='function')throw fail();return Object.freeze({[LAZY]:entries});}
async function* events(value){
  const active=new Set();
  function* string(v,key=false){
    if(v.length<=SEG){yield [key?'k':'v',v];return;}
    yield [key?'K':'s'];
    for(let i=0;i<v.length;i+=SEG)yield ['t',v.slice(i,i+SEG)];
    yield ['e'];
  }
  function norm(v,k){return v&&typeof v.toJSON==='function'?v.toJSON(k):v;}
  async function* visit(v){
    if(typeof v==='string'){yield* string(v);return;}
    if(v===null||typeof v!=='object'){if(omitted(v)||typeof v==='bigint')throw fail();yield ['v',v];return;}
    if(active.has(v))throw fail();active.add(v);
    try{
      if(v[LAZY]){yield ['o'];const keys=new Set();for await(const pair of v[LAZY]()){if(!Array.isArray(pair)||pair.length!==2||typeof pair[0]!=='string'||keys.has(pair[0]))throw fail();keys.add(pair[0]);yield* string(pair[0],true);yield* visit(pair[1]);}}
      else if(Array.isArray(v)){yield ['a'];for(let i=0;i<v.length;i++){const x=norm(v[i],String(i));yield* visit(omitted(x)?null:x);}}
      else{yield ['o'];for(const k of Object.keys(v)){const x=norm(v[k],k);if(omitted(x))continue;yield* string(k,true);yield* visit(x);}}
      yield ['e'];
    }finally{active.delete(v);}
  }
  yield* visit(norm(value,''));
}
function builder(){
  const stack=[];let root,hasRoot=false;
  function add(v){
    const top=stack.at(-1);
    if(!top){if(hasRoot)throw fail();hasRoot=true;root=v;}
    else if(top.kind==='a')top.value.push(v);
    else if(top.kind==='o'&&top.key!==undefined){Object.defineProperty(top.value,top.key,{value:v,enumerable:true,configurable:true,writable:true});top.key=undefined;}
    else throw fail();
  }
  function key(v){const top=stack.at(-1);if(top?.kind!=='o'||top.key!==undefined||typeof v!=='string'||Object.hasOwn(top.value,v))throw fail();top.key=v;}
  return {
    event(x){
      if(!Array.isArray(x)||typeof x[0]!=='string')throw fail();
      const [op,v]=x,top=stack.at(-1),str=top?.kind==='s'||top?.kind==='K';
      if(op==='t'&&str&&x.length===2&&typeof v==='string'){top.parts.push(v);return;}
      if(op==='e'&&x.length===1&&top){stack.pop();if(str){const value=top.parts.join('');if(top.kind==='K')key(value);else add(value);}else if(top.kind==='o'&&top.key!==undefined)throw fail();return;}
      if(str)throw fail();
      if(op==='k'&&x.length===2){key(v);return;}
      if(op==='v'&&x.length===2&&(v===null||['string','number','boolean'].includes(typeof v))){add(v);return;}
      if(x.length===1&&(op==='s'||op==='K')){stack.push({kind:op,parts:[]});return;}
      if(x.length===1&&(op==='a'||op==='o')){const value=op==='a'?[]:{};add(value);stack.push({kind:op,value});return;}
      throw fail();
    },
    finish(){if(!hasRoot||stack.length)throw fail();return root;}
  };
}
function streamKey(master,context,streamId){
  if(!Buffer.isBuffer(master)||master.length<32||typeof context!=='string'||!context)throw fail();
  const hash=createHmac('sha256',master);
  if(!streamId)return hash.update('hanako-sync:framed-json:v2\0').update(context).digest();
  return hash.update('hanako-sync:framed-json:v3\0').update(JSON.stringify(context)).update(streamId).digest();
}
function aad(context,sequence,final,streamId){
  return Buffer.from(JSON.stringify(streamId?['hanako-framed-json-v3',context,streamId.toString('hex'),sequence,final]:['hanako-framed-json-v2',context,sequence,final]));
}
async function writeAll(file,buf){let pos=0;while(pos<buf.length){const r=await file.write(buf,pos,buf.length-pos);if(!r.bytesWritten)throw fail();pos+=r.bytesWritten;}}
async function readExact(file,n,{eof=false}={}){const buf=Buffer.alloc(n);let pos=0;while(pos<n){const r=await file.read(buf,pos,n-pos);if(!r.bytesRead){if(eof&&!pos)return null;throw fail();}pos+=r.bytesRead;}return buf;}
export async function writeFramedJson(path,value,master,context){
  const streamId=randomBytes(16),key=streamKey(master,context,streamId),tmp=path+'.'+randomUUID()+'.partial';let file,seq=0,frames=0,plainBytes=0,block=[],size=0;
  async function flush(final=false){
    if(!final&&!size)return;
    const raw=final?Buffer.alloc(0):Buffer.from(block.join(''));
    try{
      const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,iv);
      cipher.setAAD(aad(context,seq++,final,streamId));
      const encrypted=Buffer.concat([cipher.update(raw),cipher.final()]),len=Buffer.alloc(4);len.writeUInt32BE(encrypted.length);
      await writeAll(file,len);await writeAll(file,iv);await writeAll(file,cipher.getAuthTag());await writeAll(file,encrypted);
      frames++;plainBytes+=raw.length;
    }finally{raw.fill(0);block=[];size=0;}
  }
  try{
    file=await open(tmp,'wx',0o600);await writeAll(file,MAGIC);await writeAll(file,streamId);
    for await(const event of events(value)){
      const line=JSON.stringify(event)+'\n',n=Buffer.byteLength(line);if(n>MAX)throw fail();
      if(size+n>MAX)await flush();
      block.push(line);size+=n;
    }
    await flush();await flush(true);await file.sync();await file.close();file=null;await rename(tmp,path);
    return {frames,plainBytes,maxFrameBytes:MAX};
  }finally{key.fill(0);await file?.close().catch(()=>{});await rm(tmp,{force:true}).catch(()=>{});}
}
export async function isFramedJson(path){
  const file=await open(path,'r');
  try{const b=Buffer.alloc(MAGIC.length);const r=await file.read(b,0,b.length,0);return r.bytesRead===b.length&&(b.equals(MAGIC)||b.equals(LEGACY_MAGIC));}finally{await file.close();}
}
export async function readFramedJson(path,master,context){
  let key,file,seq=0;
  try{
    const named=await lstat(path);if(!named.isFile()||named.isSymbolicLink())throw fail();
    file=await open(path,'r');const st=await file.stat();if(!st.isFile()||st.dev!==named.dev||st.ino!==named.ino)throw fail();
    const magic=await readExact(file,MAGIC.length),legacy=magic.equals(LEGACY_MAGIC);
    // Old local rollback files are tied to a unique backup ID; preserve
    // crash recovery. Never trust an old unbound sync-base or IPC stream.
    if(!magic.equals(MAGIC)&&!(legacy&&context.startsWith('rollback:')))throw fail();
    const streamId=legacy?null:await readExact(file,16);key=streamKey(master,context,streamId);
    const tree=builder();
    for(;;){
      const n=(await readExact(file,4)).readUInt32BE();if(n>MAX)throw fail();
      const iv=await readExact(file,12),tag=await readExact(file,16),data=await readExact(file,n),final=n===0;
      const dec=createDecipheriv('aes-256-gcm',key,iv);dec.setAAD(aad(context,seq++,final,streamId));dec.setAuthTag(tag);
      const raw=Buffer.concat([dec.update(data),dec.final()]);
      try{
        if(final){if(await readExact(file,1,{eof:true}))throw fail();return tree.finish();}
        const text=new TextDecoder('utf-8',{fatal:true}).decode(raw);if(!text.endsWith('\n'))throw fail();
        for(const line of text.slice(0,-1).split('\n'))tree.event(JSON.parse(line));
      }finally{raw.fill(0);}
    }
  }finally{key?.fill(0);await file?.close().catch(()=>{});}
}
