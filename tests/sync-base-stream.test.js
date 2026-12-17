import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createSyncStateStore} from '../lib/merge.js';
import {isFramedJson} from '../lib/framed-json.js';
test('large local sync baseline persists in bounded encrypted frames and survives restart',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'hs-base-stream-'));
  try{
    const snapshot={version:2,scope:['agents'],providers:[],agents:Array.from({length:40},(_,i)=>({id:'a'+i,files:{'AGENTS.md':'large-secret-test-'.repeat(60000)}}))};
    const path=join(dir,'sync-base.vault.json');
    await createSyncStateStore(dir).save('owner/repo','sha',snapshot,{indexSalt:'f'.repeat(32),pendingRestartVerification:true});
    assert.ok(await isFramedJson(path));const raw=await readFile(path);assert.equal(raw.includes('large-secret-test-'),false);
    const state=await createSyncStateStore(dir).load('owner/repo');assert.deepEqual(state.snapshot,snapshot);assert.equal(state.sha,'sha');assert.equal(state.modelLoadStatus,'unverified');assert.equal(state.indexSalt,'f'.repeat(32));assert.equal(await createSyncStateStore(dir).load('owner/other'),null);
    await writeFile(path,raw.subarray(0,-32));assert.equal(await createSyncStateStore(dir).load('owner/repo'),null);
    await createSyncStateStore(dir).clear();
  }finally{await rm(dir,{recursive:true,force:true});}
});
