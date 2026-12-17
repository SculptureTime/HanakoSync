import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile,writeFile,mkdir} from 'node:fs/promises';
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

test('role-only archive contains its original package and restores in an independent local directory',async()=>{
  const {collectLocalPackages,prepareInstallPackages,packagePlan,packageRecords,zipInstalledFiles}=await import('../lib/install-packages.js');
  const {packageObjectStore,packageSalt,packageKey,packagePlaintext}=await import('../lib/package-stream.js');
  const {createHash}=await import('node:crypto');
  const a=await mkdtemp(join(tmpdir(),'hs-role-a-')),b=await mkdtemp(join(tmpdir(),'hs-role-b-'));let source;
  try{
    const zip=zipInstalledFiles([['role-a/manifest.json',Buffer.from('{"id":"role-a","version":"1","kind":"role"}')],['role-a/prompt.md',Buffer.from('original role')]]);
    await mkdir(join(a,'extensions','snapshots'),{recursive:true});
    await writeFile(join(a,'extensions','snapshots','role.zip'),zip);
    const item={id:'role-a',kind:'role',version:'1',installScope:'studio-local',ref:'role:role-a',source:{repo:'owner/role'},packageHint:{repo:'owner/role',sha256:createHash('sha256').update(zip).digest('hex')}};
    const snap=emptyIndexedSnapshot();snap.scope=['roles'];snap.domainStatus.roles='complete';snap.roles=[{id:item.id,installation:item,files:{'prompt.md':'custom role'},images:{}}];
    const salt=packageSalt(null);
    await prepareInstallPackages(snap,structuredClone(snap),null,{online:false,localReader:rows=>collectLocalPackages(a,[item],rows,{dataDir:a,password:pw,salt})});
    assert.equal(snap.roles[0].packageBackup.mode,'archive');assert.equal(snap.extensions.length,0);
    const backup=await exportIndexedOffline(a,snap,pw,packageObjectStore(a));
    assert.equal(backup.envelope,null);
    const dest=join(b,'indexed-offline-v4');await mkdir(dest,{recursive:true});
    await writeFile(join(dest,basename(backup.offlineFile)),await readFile(backup.offlineFile));
    source=await importIndexedHistory(b,basename(backup.offlineFile),pw,packageObjectStore(b));
    const plan=packagePlan(emptyIndexedSnapshot(),source.catalog.snapshot);
    assert.equal(plan.length,1);assert.equal(plan[0].domain,'roles');assert.equal(plan[0].installed,false);
    const actual=await withIndexedRepository(source.transport,pw,r=>readIndexedSnapshot(r,{domains:['roles']}));
    assert.deepEqual(actual.roles,snap.roles);
    const record=packageRecords(actual)[0],key=await packageKey(pw,record.packageBackup.stream.salt);
    try{
      const parts=[];for await(const chunk of packagePlaintext(record,key,id=>packageObjectStore(b).get(id)))parts.push(Buffer.from(chunk));
      assert.deepEqual(Buffer.concat(parts),zip);
    }finally{key.fill(0);}
  }finally{await source?.close();await rm(a,{recursive:true,force:true});await rm(b,{recursive:true,force:true});}
});
