import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,readdir,rm,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {createIndexedFileReader} from '../lib/indexed-file-cache.js';

test('encrypted local file cache survives reader restart and detects edits, tampering and symlinks',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'indexed-file-')),source=join(dir,'source.md'),master=randomBytes(32);
  try{
    await writeFile(source,'portable-body');
    let reader=createIndexedFileReader(dir,master);
    assert.equal((await reader.read(source,1024)).toString(),'portable-body');assert.equal(reader.metrics.bodyReads,1);reader.close();
    reader=createIndexedFileReader(dir,master);
    assert.equal((await reader.read(source,1024)).toString(),'portable-body');assert.equal(reader.metrics.cacheHits,1);assert.equal(reader.metrics.bodyReads,0);
    const folder=join(dir,'indexed-cache-v4','file-content'),paths=await readdir(folder);
    assert.equal(paths.length,1);const cipher=join(folder,paths[0]);assert.ok(!(await readFile(cipher)).includes(Buffer.from('portable-body')));
    await writeFile(cipher,Buffer.alloc(41));assert.equal((await reader.read(source,1024)).toString(),'portable-body');assert.equal(reader.metrics.bodyReads,1);
    await writeFile(source,'modified-body');assert.equal((await reader.read(source,1024)).toString(),'modified-body');assert.equal(reader.metrics.bodyReads,2);
    await reader.read(source,1024,{cache:false});assert.equal(reader.metrics.bodyReads,3);
    const link=join(dir,'link.md');await symlink(source,link);await assert.rejects(reader.read(link,1024));reader.close();
  }finally{master.fill(0);await rm(dir,{recursive:true,force:true});}
});

test('sanitized projections persist only portable values, bind policy and source revision, never cache selected secrets',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'hs-projection-cache-')),source=join(dir,'config.json'),key=Buffer.alloc(32,7);
  try{
    await writeFile(source,JSON.stringify({theme:'dark',token:'secret-marker-not-cache'}));
    const project=raw=>({theme:JSON.parse(raw.toString()).theme});
    let reader=createIndexedFileReader(dir,key);
    const options={policy:'v1',transform:project,portable:v=>typeof v.theme==='string'};
    const a=await reader.project(source,1024,options);reader.close();
    reader=createIndexedFileReader(dir,key);
    assert.deepEqual(await reader.project(source,1024,options),a);assert.equal(reader.metrics.bodyReads,0);assert.equal(reader.metrics.projectionHits,1);
    const files=await readdir(join(dir,'indexed-cache-v4','file-content'));
    assert.equal(files.length,1);assert.equal((await readFile(join(dir,'indexed-cache-v4','file-content',files[0]))).includes('secret-marker-not-cache'),false);
    await reader.project(source,1024,{...options,policy:'v2'});assert.equal(reader.metrics.bodyReads,1);
    const actual=await reader.project(source,1024,{...options,cache:false,transform:b=>JSON.parse(b.toString())});assert.equal(actual.value.token,'secret-marker-not-cache');
    await writeFile(source,JSON.stringify({theme:'light',token:'new'}));assert.equal((await reader.project(source,1024,options)).value.theme,'light');assert.equal(reader.metrics.bodyReads,3);
    reader.close();
  }finally{await rm(dir,{recursive:true,force:true});}
});
