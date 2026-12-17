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
