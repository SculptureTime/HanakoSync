import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {collectExtensionInventory,extensionInstallPlan} from '../lib/extension-inventory.js';
import {mergeSnapshots} from '../lib/merge.js';
const rec=(id,version='1.0.0',kind='app')=>({id,version,kind,ref:kind+':'+id,hostEnabled:false,source:{repo:'owner/repo',url:'https://example.com/index.json',location:'C:\\private',token:'private',approval:{granted:true}},approval:{granted:true},location:'C:\\private'});
test('extension inventory reads device, shared and local registries without approvals or paths',async()=>{
  const root=await mkdtemp(join(tmpdir(),'hanako-ext-'));
  try{
    const dir=join(root,'extensions');await mkdir(dir);
    for(const [file,records] of [['installs.json',{'app:demo':rec('demo'),'app:hanako-sync':rec('hanako-sync')}],['studio-installs.json',[rec('skill-a','2','skill')]],['studio-local-installs.json',[rec('role-a','1','role')]]])await writeFile(join(dir,file),JSON.stringify({schemaVersion:1,records}));
    const x=await collectExtensionInventory(root);assert.equal(x.status,'complete');assert.equal(x.items.length,3);
    assert.equal(x.items.find(i=>i.id==='demo').hostEnabled,false);
    assert.equal(x.items.find(i=>i.id==='role-a').installScope,'studio-local');
    assert(!JSON.stringify(x.items).includes('private'));assert(!JSON.stringify(x.items).includes('approval'));assert(!JSON.stringify(x.items).includes('location'));
    await writeFile(join(dir,'studio-installs.json'),'{');assert.equal((await collectExtensionInventory(root)).status,'partial');
    await writeFile(join(dir,'studio-installs.json'),JSON.stringify({records:[rec('demo')]}));assert.equal((await collectExtensionInventory(root)).status,'partial');
  }finally{await rm(root,{recursive:true,force:true});}
});
const snap=(extensions,status='complete')=>({version:2,createdAt:'2026-12-15T00:00:00Z',scope:['extensions'],domainStatus:{extensions:status},providers:[],extensions});
test('remote missing extension is checklist only; partial source preserves remote',()=>{
  const local=snap([]),remote=snap([{id:'demo',kind:'app',version:'1.0.0'}]);
  const m=mergeSnapshots(null,local,remote,{strategy:'remote'});
  assert.equal(m.localWriteNeeded,false);assert.deepEqual(m.localTarget.extensions,[]);
  assert.deepEqual(m.remoteTarget.extensions,remote.extensions);assert(m.blockedDomains.some(x=>x.domain==='extensions'));
  const plan=extensionInstallPlan(local.extensions,remote.extensions);assert.equal(plan[0].action,'install');
  assert.deepEqual(mergeSnapshots(null,snap([],'partial'),remote,{strategy:'local'}).remoteTarget.extensions,remote.extensions);
});

test('portable record changes preserve source and install scope as one tuple',()=>{
  const a={id:'demo',kind:'app',version:'1',installScope:'device',source:{repo:'owner/a'},inventoryFormat:'install-v1'};
  const b={...a,version:'2',source:{repo:'owner/b'}};
  const merged=mergeSnapshots(null,snap([a]),snap([b]),{strategy:'remote'});
  assert.deepEqual(merged.remoteTarget.extensions,[b]);
  assert.deepEqual(merged.localTarget.extensions,[a]);
  assert.equal(merged.localWriteNeeded,false);
  assert.equal(extensionInstallPlan([a],[b])[0].action,'version');
});
