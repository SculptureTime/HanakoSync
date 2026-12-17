import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,basename} from 'node:path';
import {randomBytes} from 'node:crypto';
import {emptyIndexedSnapshot,readIndexedSnapshot,withIndexedRepository} from '../lib/indexed-snapshot.js';
import {exportIndexedOffline,importIndexedEnvelope,OFFLINE_INDEX_MAGIC,startIndexedOfflineImport,listIndexedOfflineHistory,importIndexedHistory} from '../lib/indexed-offline.js';

const pw='test-only-offline-password-123';
test('offline V4 copy is portable, rejects legacy/tampered files, no network',async()=>{
  const a=await mkdtemp(join(tmpdir(),'hs-off-a-')),b=await mkdtemp(join(tmpdir(),'hs-off-b-'));let imported;
  try{
    const snap=emptyIndexedSnapshot();snap.scope=['agents'];snap.domainStatus.agents='complete';snap.agents=[{id:'a',files:{'AGENTS.md':'private-content'}}];
    const backup=await exportIndexedOffline(a,snap,pw);assert.ok(backup.envelope.startsWith(OFFLINE_INDEX_MAGIC));assert.ok(backup.offlineFile);assert.equal(await readFile(backup.offlineFile,'utf8'),backup.envelope);assert.ok(!backup.envelope.includes('private-content'));
    imported=await importIndexedEnvelope(b,backup.envelope,pw);
    assert.deepEqual((await withIndexedRepository(imported.transport,pw,r=>readIndexedSnapshot(r))).agents,snap.agents);
    await assert.rejects(importIndexedEnvelope(b,backup.envelope,'incorrect-password-123456'));
    await assert.rejects(importIndexedEnvelope(b,'{"version":2}',pw),/不支持/);
    const lines=backup.envelope.trimEnd().split('\n'),obj=JSON.parse(lines[2]);obj.text=obj.text.replace(/"a":"./,'"a":"!');lines[2]=JSON.stringify(obj);
    await assert.rejects(importIndexedEnvelope(b,lines.join('\n')+'\n',pw));
  }finally{await imported?.close();await rm(a,{recursive:true,force:true});await rm(b,{recursive:true,force:true});}
});
test('large offline data uses bounded file records and selected restore',async()=>{
  const a=await mkdtemp(join(tmpdir(),'hs-off-large-'));let imported,session;
  try{
    const snap=emptyIndexedSnapshot();snap.scope=['agents'];snap.domainStatus.agents='complete';snap.agents=[{id:'a',files:{big:randomBytes(900000).toString('base64')}},{id:'b',files:{x:'small'}}];
    const result=await exportIndexedOffline(a,snap,pw);assert.equal(result.envelope,null);assert.ok(result.offlineFile);
    const lines=(await readFile(result.offlineFile,'utf8')).trimEnd().split('\n');assert.ok(lines.every(x=>Buffer.byteLength(x)<=800000));
    session=await startIndexedOfflineImport(a,JSON.parse(lines[1]),pw);
    for(const line of lines.slice(2))await session.put(JSON.parse(line));
    imported=await session.finish();
    const chosen=await withIndexedRepository(imported.transport,pw,r=>readIndexedSnapshot(r,{domains:['agents'],selection:{items:{agents:['a']}}}));
    assert.deepEqual(chosen.agents,[snap.agents[1]]);
  }finally{await session?.close();await rm(a,{recursive:true,force:true});}
});

test('offline import cannot claim verified when a referenced content object is absent',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'hs-off-missing-'));
  try{
    const snap=emptyIndexedSnapshot();snap.scope=['agents'];snap.domainStatus.agents='complete';snap.agents=[{id:'a',files:{'AGENTS.md':'missing-body-test'}}];
    const out=await exportIndexedOffline(dir,snap,pw),lines=out.envelope.trimEnd().split('\n');
    const at=lines.findIndex((line,i)=>i>1&&JSON.parse(line).scope===undefined&&JSON.parse(JSON.parse(line).text).t==='chunk');
    assert.ok(at>1);lines.splice(at,1);await assert.rejects(importIndexedEnvelope(dir,lines.join('\n')+'\n',pw));
  }finally{await rm(dir,{recursive:true,force:true});}
});

test('offline history retains small and large archives across restarts; opens only validated local IDs',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'hs-local-history-'));let source;
  try{
    const snap=emptyIndexedSnapshot();snap.scope=['agents'];snap.domainStatus.agents='complete';snap.agents=[{id:'a',files:{'AGENTS.md':'historical first'}}];
    const first=await exportIndexedOffline(dir,snap,pw);
    snap.agents[0].files['AGENTS.md']='historical second';
    const second=await exportIndexedOffline(dir,snap,pw);
    const rows=await listIndexedOfflineHistory(dir);assert.equal(rows.length,2);assert.ok(rows.some(x=>x.id===basename(first.offlineFile)));assert.ok(rows.some(x=>x.id===basename(second.offlineFile)));
    await assert.rejects(importIndexedHistory(dir,'../outside.hspkg',pw));
    await assert.rejects(importIndexedHistory(dir,basename(first.offlineFile),'wrong-password-for-history'));
    source=await importIndexedHistory(dir,basename(first.offlineFile),pw);
    const restored=await withIndexedRepository(source.transport,pw,r=>readIndexedSnapshot(r));assert.equal(restored.agents[0].files['AGENTS.md'],'historical first');
    await source.close();source=null;
    const raw=await readFile(second.offlineFile,'utf8');await writeFile(second.offlineFile,raw.slice(0,-80));
    await assert.rejects(importIndexedHistory(dir,basename(second.offlineFile),pw));
  }finally{await source?.close();await rm(dir,{recursive:true,force:true});}
});
