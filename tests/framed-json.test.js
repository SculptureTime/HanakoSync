import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtemp,readFile,writeFile,rm,readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {writeFramedJson,readFramedJson,isFramedJson,framedLazyObject} from '../lib/framed-json.js';
test('framed IPC roundtrip over 32 MiB, bounded authenticated frames and no plaintext',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'hs-framed-'));const path=join(dir,'data.enc'),key=randomBytes(32);
  try{
    const s='中文😀'.repeat(120000),value={list:Array.from({length:45},(_,i)=>({id:i,content:s})),empty:{},nested:[null,false,NaN,undefined],proto:JSON.parse('{"__proto__":{"x":1},"constructor":7}'),secret:'test-only-credential',keyText:{['键'.repeat(10000)]:s.slice(0,20)}};
    const metrics=await writeFramedJson(path,value,key,'job:request');assert.ok(metrics.plainBytes>32*1024*1024);assert.ok(metrics.frames>128);assert.equal(metrics.maxFrameBytes,256*1024);
    assert.equal(await isFramedJson(path),true);
    const restored=await readFramedJson(path,key,'job:request');assert.deepEqual(restored,JSON.parse(JSON.stringify(value)));assert.equal(Object.prototype.x,undefined);
    assert.deepEqual(await readdir(dir),['data.enc']);
  }finally{key.fill(0);await rm(dir,{recursive:true,force:true});}
});
test('framed stream rejects missing terminal, reordered, modified, wrong direction or trailing frames',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'hs-framed-bad-'));const path=join(dir,'data.enc'),key=randomBytes(32);
  try{
    await writeFramedJson(path,{value:'secret-marker'.repeat(100000)},key,'job:response');
    const raw=await readFile(path);assert.equal(raw.includes('secret-marker'),false);
    await assert.rejects(readFramedJson(path,key,'job:request'));
    const header=Buffer.from('HANAKO-FRAMED-JSON-3\n').length+16,len=32+raw.readUInt32BE(header),second=header+len,len2=32+raw.readUInt32BE(second);
    const variants=[raw.subarray(0,-32),Buffer.concat([raw,Buffer.from([0])]),Buffer.concat([raw.subarray(0,header),raw.subarray(second,second+len2),raw.subarray(header,second),raw.subarray(second+len2)])];
    const corrupt=Buffer.from(raw);corrupt[header+40]^=1;variants.push(corrupt);
    await writeFramedJson(path,{value:'other--marker'.repeat(100000)},key,'job:response');const other=await readFile(path),otherLen=32+other.readUInt32BE(header);
    variants.push(Buffer.concat([raw.subarray(0,header),other.subarray(header,header+otherLen),raw.subarray(header+len)]),Buffer.concat([raw.subarray(0,-32),other.subarray(-32)]));
    for(const v of variants){await writeFile(path,v);await assert.rejects(readFramedJson(path,key,'job:response'));}
    const cyclic={};cyclic.x=cyclic;await assert.rejects(writeFramedJson(path,cyclic,key,'job:response'));assert.deepEqual(await readdir(dir),['data.enc']);
  }finally{key.fill(0);await rm(dir,{recursive:true,force:true});}
});

test('lazy rollback source emits file preimages incrementally and rejects duplicate keys',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'hs-lazy-rollback-')),path=join(dir,'data.enc'),key=randomBytes(32);
  try{
    let count=0;
    const files=framedLazyObject(async function*(){for(let i=0;i<40;i++){count++;yield ['file-'+i,'a'.repeat(900000)];}});
    const metrics=await writeFramedJson(path,{files},key,'rollback:test');
    assert.equal(count,40);assert.ok(metrics.plainBytes>32*1024*1024);
    const result=await readFramedJson(path,key,'rollback:test');assert.equal(Object.keys(result.files).length,40);assert.equal(result.files['file-39'].length,900000);
    const invalid=framedLazyObject(async function*(){yield ['same','first'];yield ['same','second'];});
    await assert.rejects(writeFramedJson(path,invalid,key,'rollback:test'));assert.deepEqual(await readdir(dir),['data.enc']);
  }finally{key.fill(0);await rm(dir,{recursive:true,force:true});}
});
