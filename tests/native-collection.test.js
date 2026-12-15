import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {collectHostDomains} from '../lib/host-store.js';
import {mergeSnapshots} from '../lib/merge.js';

test('role:list is not a user role source; accessible empty role dir is distinct from unavailable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hana-role-'));
  let calls = 0;
  const ctx = {roles:{list:async()=>{calls++;return {roles:[{roleId:'own-app-template'}]};}}};
  try {
    const missing = await collectHostDomains(ctx, root, ['roles']);
    assert.equal(missing.domainStatus.roles, 'unsupported');
    assert.equal(missing.domainDiagnostics.roles.empty, false);
    await mkdir(join(root,'roles'));
    const empty = await collectHostDomains(ctx, root, ['roles']);
    assert.equal(empty.domainStatus.roles, 'complete');
    assert.equal(empty.roles.length, 0);
    assert.equal(calls,0);
  } finally {await rm(root,{recursive:true,force:true});}
});

test('entries retains >200 messages, branches, order and leaf; list-only does not fetch entries', async () => {
  const entries = Array.from({length: 250}, (_, i) => ({id:'m'+i,parentId:i?'m'+(i-1):null,type:'message',timestamp:'2026-12-15T00:00:00Z',message:{role:'user',content:'hi'}}));
  entries.push({id:'fork',parentId:'m20',type:'custom',timestamp:'2026-12-15T00:00:00Z'});
  let calls=0;
  const ctx={sessions:{list:async()=>({sessions:[{id:'s'}]}),entries:async()=>{calls++;return {entries,leafId:'fork'};},history:async()=>{throw Error('legacy history called');}}};
  const listing=await collectHostDomains(ctx,null,['sessions'],{sessionListOnly:true});
  assert.equal(calls,0);
  assert.equal(listing.domainDiagnostics.sessions.count,1);
  const snap=await collectHostDomains(ctx,null,['sessions']);
  assert.equal(snap.domainStatus.sessions,'complete');
  assert.deepEqual(snap.sessions[0].messages,entries);
  assert.equal(snap.sessions[0].meta.leafId,'fork');
  assert.equal(calls,1);
});

test('unavailable or malformed session entries never produce complete snapshots', async () => {
  for(const entries of [undefined,async()=>({messages:[]}),async()=>({error:'denied'}),async()=>{throw Error('read failed');}]){
    const snap=await collectHostDomains({sessions:{list:async()=>({sessions:[{id:'s'}]}),entries}},null,['sessions']);
    assert.equal(snap.domainStatus.sessions,'partial');
  }
});

test('native session merge retains selected entry order and matching leaf', () => {
  const make = (messages,leafId) => ({version:2,createdAt:'2026-12-15T00:00:00Z',scope:['sessions'],domainStatus:{sessions:'complete'},providers:[],sessions:[{id:'s',meta:{leafId,syncEntryFormat:'session:entries'},messages,files:{}}]});
  const base=make([{id:'root'}],'root');
  const local=make([{id:'root'},{id:'b',parentId:'root',timestamp:'2026-12-15T03:00:00Z'},{id:'a',parentId:'root',timestamp:'2026-12-15T01:00:00Z'}],'a');
  const remote=make([{id:'root'},{id:'r',parentId:'root'}],'r');
  const merged=mergeSnapshots(base,local,remote,{strategy:'local'});
  assert.deepEqual(merged.remoteTarget.sessions[0],local.sessions[0]);
});

test('partial role/session projections cannot replace a cloud snapshot or trigger a redundant second push', () => {
  const make = (status, roles, sessions) => ({version:2,createdAt:'2026-12-15T00:00:00Z',scope:['roles','sessions'],domainStatus:{providers:'excluded',agents:'excluded',settings:'excluded',skills:'excluded',extensions:'excluded',roles:status,sessions:status},providers:[],roles,sessions});
  const local=make('partial',[{id:'role-local'}],[{id:'session-local'}]);
  const remote=make('complete',[{id:'role-remote'}],[{id:'session-remote'}]);
  const result=mergeSnapshots(remote,local,remote,{strategy:'local'});
  assert.deepEqual(result.remoteTarget.roles,remote.roles);
  assert.deepEqual(result.remoteTarget.sessions,remote.sessions);
  assert.equal(result.remoteWriteNeeded,false);
  const excluded=make('excluded',[],[]);
  assert.equal(mergeSnapshots(excluded,local,excluded,{strategy:'local'}).remoteWriteNeeded,false);
});
