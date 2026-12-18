import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {saveWorkspaceMappings,collectWorkspaceRules,planWorkspaceRestore,applyWorkspaceRestore,validateWorkspaceMappings} from '../lib/portable-workspaces.js';
test('workspace mapping is local, verified RuleIO reads named files, restores other path and rolls back failed writes',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'hs-workspaces-')),src=join(dir,'src'),dst=join(dir,'dst');
  const files=new Map([[join(src,'AGENTS.md'),{text:'规则',version:'1'}],[join(src,'AGENTS-extra.md'),{text:'额外',version:'2'}],[join(dst,'AGENTS.md'),{text:'旧规则',version:'3'}]]);let seq=10,fail=false;
  const ctx={dataDir:dir,resources:{
    stat:async({path})=>[src,dst].includes(path)?{exists:true,isDirectory:true}:files.has(path)?{exists:true,version:files.get(path).version}:{exists:false},
    read:async({path})=>({content:files.get(path).text,version:files.get(path).version}),
    write:async({path},text)=>{if(fail)throw Error('write failed');files.set(path,{text,version:String(++seq)});},
    writeExpectedVersion:async({path},text,version)=>{if(files.get(path).version!==version)return {conflict:true};files.set(path,{text,version:String(++seq)});return {ok:true};},
    delete:async({path})=>files.delete(path),
  }};
  try{
    assert.throws(()=>validateWorkspaceMappings([{id:'p',name:'P',path:src,files:['../AGENTS.md']}]));
    await saveWorkspaceMappings(dir,[{id:'p',name:'P',path:src,files:['AGENTS.md','AGENTS-extra.md']}]);
    const s=await collectWorkspaceRules(ctx);assert.equal(s.status,'complete');assert.deepEqual(s.items,[{id:'p',name:'P',files:{'AGENTS.md':'规则','AGENTS-extra.md':'额外'}}]);assert(!JSON.stringify(s).includes(src));
    await saveWorkspaceMappings(dir,[{id:'p',name:'P',path:dst}]);
    const p=await planWorkspaceRestore(ctx,s.items);
    fail=true;await assert.rejects(applyWorkspaceRestore(ctx,s.items,p.fingerprint),/write failed/);assert.equal(files.get(join(dst,'AGENTS.md')).text,'旧规则');
    fail=false;const again=await planWorkspaceRestore(ctx,s.items);const result=await applyWorkspaceRestore(ctx,s.items,again.fingerprint);assert.equal(result.written,2);assert.equal(files.get(join(dst,'AGENTS.md')).text,'规则');
    assert.equal((await planWorkspaceRestore(ctx,s.items)).ops.length,0);
  }finally{await rm(dir,{recursive:true,force:true});}
});
