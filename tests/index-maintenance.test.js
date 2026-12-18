import test from 'node:test';
import assert from 'node:assert/strict';
import {createIndexedAppService} from '../lib/indexed-app.js';
import {emptyIndexedSnapshot} from '../lib/indexed-snapshot.js';
import {indexedFixture} from './indexed-fixtures.js';
test('maintenance marks current and history references, previews only orphan objects and rejects stale confirmation',async()=>{
  const password='maintenance-password-123456',snap=emptyIndexedSnapshot();snap.domainStatus.agents='complete';snap.scope=['agents'];snap.agents=[{id:'a',files:{'AGENTS.md':'old rule'}}];
  const path=(id,scope)=>(scope||'objects')+'/'+id;
  async function source(snapshot){
    const rows=(await indexedFixture(snapshot,password)).trim().split('\n'),root=JSON.parse(rows[1]),objects=new Map(rows.slice(2).map(x=>{const v=JSON.parse(x);return [path(v.id,v.scope),v.text];}));
    return {current:{root,sha:root.root},objects,transport:{readIndexObject:async(id,scope)=>{const v=objects.get(path(id,scope));if(!v)throw Error('missing');return v;}}};
  }
  const old=await source(snap);snap.agents[0].files['AGENTS.md']='new';const current=await source(snap);
  const orphan='objects/orphan';let head='head1',removed=[];
  const api={indexObjectPath:path,packagePath:id=>'packages/'+id,maintenanceInventory:async()=>({head,root:current,files:[...new Set([...old.objects.keys(),...current.objects.keys(),orphan])].map(path=>({path,sha:path,size:9}))}),
    listIndexHistory:async()=>({items:[{id:'old'}],hasMore:false}),readIndexHistorySource:async()=>old,
    maintenanceDelete:async(_,paths)=>{removed=paths;return {removed:paths.length};}};
  const app=createIndexedAppService({github:()=>api,dataDir:null});
  const preview=await app.maintenance({password});assert.equal(preview.versions,2);assert.equal(preview.candidates,1);
  head='head2';await assert.rejects(app.maintenance({password,fingerprint:preview.fingerprint}),/范围已变化/);assert.deepEqual(removed,[]);
  const next=await app.maintenance({password});assert.equal((await app.maintenance({password,fingerprint:next.fingerprint})).removed,1);assert.deepEqual(removed,[orphan]);
  old.objects.clear();await assert.rejects(app.maintenance({password}));await app.clear();
});
