// Streaming deterministic ZIP/ZIP64 writer; no plaintext temporary archive.
// File contents are streamed through the credential guard and CRC accumulator.
import {constants} from 'node:fs';
import {lstat,open} from 'node:fs/promises';
import {crc32} from 'node:zlib';
import {hasAgentLocalCredential} from './host/adapter.js';
const MAX32=0xffffffff,MAX16=0xffff;
const u64=(buf,n,offset)=>buf.writeBigUInt64LE(BigInt(n),offset);
const extra=values=>{const b=Buffer.alloc(4+8*values.length);b.writeUInt16LE(1);b.writeUInt16LE(8*values.length,2);values.forEach((n,i)=>u64(b,n,4+i*8));return b;};
export async function* stableFileChunks(path,expected,{inspect=false}={}){
  const before=await lstat(path);
  const same=st=>st.isFile()&&!st.isSymbolicLink()&&st.size===expected.size&&st.mtimeMs===expected.mtimeMs&&st.ino===expected.ino&&st.dev===expected.dev;
  if(!same(before))throw Error('安装文件在备份期间变化');
  const file=await open(path,constants.O_RDONLY|(constants.O_NOFOLLOW||0));
  let n=0,tail='',binary=false;
  try{
    if(!same(await file.stat()))throw Error('安装文件在备份期间变化');
    for await(const buf of file.createReadStream({highWaterMark:128*1024,autoClose:false})){
      n+=buf.length;
      if(inspect&&!binary){
        if(buf.includes(0))binary=true;
        else{const text=tail+buf.toString('utf8');if(hasAgentLocalCredential(text))throw Error('安装目录疑似含本机凭据');tail=text.slice(-4096);}
      }
      yield buf;
    }
    if(n!==before.size||!same(await file.stat())||!same(await lstat(path)))throw Error('安装文件在备份期间变化');
  }finally{await file.close();}
}
export async function* streamInstalledZip(entries){
  const centrals=[];let offset=0,count=0,needs64=false;
  for await(const ent of entries){
    const name=Buffer.from(ent.name,'utf8'),size=ent.stat.size,start=offset;
    if(!name.length||name.length>MAX16||!Number.isSafeInteger(size)||size<0)throw Error('ZIP 文件名或大小无效');
    const big=size>=MAX32,largeOffset=start>=MAX32,localExtra=big?extra([size,size]):Buffer.alloc(0);
    needs64||=big||largeOffset;
    const head=Buffer.alloc(30);head.writeUInt32LE(0x04034b50);head.writeUInt16LE(big?45:20,4);head.writeUInt16LE(0x808,6);
    if(big){head.writeUInt32LE(MAX32,18);head.writeUInt32LE(MAX32,22);}
    head.writeUInt16LE(name.length,26);head.writeUInt16LE(localExtra.length,28);
    for(const b of [head,name,localExtra]){offset+=b.length;if(b.length)yield b;}
    let crc=0,n=0;
    for await(const b of stableFileChunks(ent.path,ent.stat,{inspect:true})){crc=crc32(b,crc);n+=b.length;offset+=b.length;yield b;}
    if(n!==size)throw Error('ZIP 文件大小变化');
    const desc=Buffer.alloc(big?24:16);desc.writeUInt32LE(0x08074b50);desc.writeUInt32LE(crc,4);
    if(big){u64(desc,size,8);u64(desc,size,16);}else{desc.writeUInt32LE(size,8);desc.writeUInt32LE(size,12);}
    offset+=desc.length;yield desc;
    const vals=[...(big?[size,size]:[]),...(largeOffset?[start]:[])],centExtra=vals.length?extra(vals):Buffer.alloc(0);
    const c=Buffer.alloc(46);c.writeUInt32LE(0x02014b50);c.writeUInt16LE(vals.length?45:20,4);c.writeUInt16LE(vals.length?45:20,6);c.writeUInt16LE(0x808,8);
    c.writeUInt32LE(crc,16);c.writeUInt32LE(big?MAX32:size,20);c.writeUInt32LE(big?MAX32:size,24);c.writeUInt16LE(name.length,28);c.writeUInt16LE(centExtra.length,30);c.writeUInt32LE(largeOffset?MAX32:start,42);
    centrals.push(c,name,centExtra);count++;
  }
  if(!count)throw Error('空安装目录');
  const centralStart=offset;
  for(const b of centrals){offset+=b.length;if(b.length)yield b;}
  const centralSize=offset-centralStart;
  needs64||=count>=MAX16||centralSize>=MAX32||centralStart>=MAX32;
  if(needs64){
    const z=Buffer.alloc(56);z.writeUInt32LE(0x06064b50);u64(z,44,4);z.writeUInt16LE(45,12);z.writeUInt16LE(45,14);u64(z,count,24);u64(z,count,32);u64(z,centralSize,40);u64(z,centralStart,48);
    const loc=Buffer.alloc(20);loc.writeUInt32LE(0x07064b50);u64(loc,offset,8);loc.writeUInt32LE(1,16);yield z;yield loc;
  }
  const end=Buffer.alloc(22);end.writeUInt32LE(0x06054b50);end.writeUInt16LE(needs64?MAX16:count,8);end.writeUInt16LE(needs64?MAX16:count,10);end.writeUInt32LE(needs64?MAX32:centralSize,12);end.writeUInt32LE(needs64?MAX32:centralStart,16);yield end;
}
