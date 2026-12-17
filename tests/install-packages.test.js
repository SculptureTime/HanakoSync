import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import {packageKey,packageSalt,packageObjectStore,packagePlaintext} from '../lib/package-stream.js';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {unzipSync} from 'fflate';
import {installedPackageHint,resolvePackageLink,collectLocalPackages,prepareInstallPackages,packageBytes,packagePlan,zipInstalledFiles} from '../lib/install-packages.js';
import {seal,openSnapshot} from '../lib/core.js';
import {parseShardBundle} from '../lib/session-shards.js';
import {mergeSnapshots} from '../lib/merge.js';
import {portableMcpConnector,restoreMcpStore} from '../lib/portable-mcp.js';
const sha=b=>createHash('sha256').update(b).digest('hex');
const item={id:'demo',kind:'app',version:'1.2.3',installScope:'device',ref:'app:demo',packageHint:{repo:'owner/demo'}};
const zip=zipInstalledFiles([['demo/manifest.json',Buffer.from('{"id":"demo","version":"1.2.3"}')],['demo/image.png',Buffer.from([0,1,2,255])]]);
test('exact release asset metadata, no token and no source archive or wrong version',async()=>{
  const url='https://github.com/owner/demo/releases/download/v1.2.3/app-demo-1.2.3.zip';
  const fetcher=async (url2,opts)=>{
    assert.equal(opts.headers.Authorization,undefined);assert(url2.startsWith('https://api.github.com/repos/owner/demo/'));
    return {ok:true,json:async()=>({tag_name:'v1.2.3',assets:[{name:'app-demo-1.2.4.zip',size:8,digest:'sha256:'+sha(zip),browser_download_url:url.replace('1.2.3.zip','1.2.4.zip')},{name:'app-demo-1.2.3.zip',size:zip.length,digest:'sha256:'+sha(zip),browser_download_url:url}]})};
  };
  assert.equal((await resolvePackageLink(item,fetcher)).url,url);
  assert.equal(await resolvePackageLink({...item,packageHint:{...item.packageHint,sha256:'f'.repeat(64)}},fetcher),null);
  const hint=installedPackageHint({source:{archive:{url,sha256:sha(zip)},token:'private'},approval:{local:true}});
  assert.equal(hint.sha256,sha(zip));assert(!JSON.stringify(hint).includes('private'));
});
test('verified original is preferred, otherwise reconstruct exact identity and preserve binary resources',async()=>{
  const home=await mkdtemp(join(tmpdir(),'hana-package-'));
  try{
    await mkdir(join(home,'extensions','snapshots'),{recursive:true});await writeFile(join(home,'extensions','snapshots','original.zip'),zip);
    const verified={...item,packageHint:{...item.packageHint,sha256:sha(zip)}};
    const options={dataDir:home,password:'long-test-password',salt:packageSalt('owner/test')};
    async function unpack(record){const key=await packageKey(options.password,options.salt);try{const parts=[];for await(const bytes of packagePlaintext(record,key,id=>packageObjectStore(home).get(id)))parts.push(Buffer.from(bytes));return Buffer.concat(parts);}finally{key.fill(0);}}
    const original=(await collectLocalPackages(home,[verified],[verified],options))[0];
    assert.equal(original.packageBackup.mode,'archive');assert.deepEqual(await unpack(original),zip);
    await mkdir(join(home,'apps','demo'),{recursive:true});await writeFile(join(home,'apps','demo','manifest.json'),'{"id":"demo","version":"1.2.3"}');
    await writeFile(join(home,'apps','demo','image.png'),Buffer.from([0,1,2,255]));
    const rebuilt=(await collectLocalPackages(home,[item],[item],options))[0];
    assert.equal(rebuilt.packageBackup.mode,'directory');
    assert.deepEqual(Buffer.from(unzipSync(await unpack(rebuilt))['demo/image.png']),Buffer.from([0,1,2,255]));
    await writeFile(join(home,'apps','demo','.env'),'private');
    assert.equal((await collectLocalPackages(home,[item],[item],options))[0].packageBackup.mode,'missing');
  }finally{await rm(home,{recursive:true,force:true});}
});
test('package bytes encrypted separately, unaffected by configuration change, archive export verified',async()=>{
  const record={...item,packageBackup:{mode:'archive',name:'app-demo-1.2.3.zip',size:zip.length,sha256:sha(zip),data:zip.toString('base64')}};
  const snap={version:2,createdAt:'2026-12-16T00:00:00Z',providers:[],extensions:[record],settings:{x:1}};
  const a=await seal(snap,'long-password-for-test');
  const next=await seal({...snap,settings:{x:2}},'long-password-for-test',{previousEnvelope:a});
  const decoded=await openSnapshot(next,'long-password-for-test');
  assert.deepEqual(packageBytes(decoded.extensions[0]),zip);
  assert(parseShardBundle(a).root.refs.some(id=>parseShardBundle(next).root.refs.includes(id)));
  assert.equal(packagePlan({extensions:[item]},decoded)[0].installed,true);
  const clone={...snap,extensions:[{...item}]};
  await prepareInstallPackages(clone,{extensions:[item]},snap,{online:false,localReader:()=>[]});
  assert.equal(clone.extensions[0].packageBackup.sha256,sha(zip));
});

test('package metadata is not a host configuration conflict and selected remote artifact survives no-op sync',()=>{
  const local={version:2,createdAt:'2026-12-16T00:00:00Z',scope:['extensions'],domainStatus:{extensions:'complete'},providers:[],extensions:[item]};
  const remote={...local,extensions:[{...item,packageBackup:{mode:'archive',name:'app-demo-1.2.3.zip',size:zip.length,sha256:sha(zip),data:zip.toString('base64')}}]};
  const out=mergeSnapshots(remote,local,remote,{strategy:'local'});
  assert.equal(out.localWriteNeeded,false);assert.equal(out.remoteWriteNeeded,false);assert.equal(out.conflicts.length,0);
  assert.deepEqual(packageBytes(out.remoteTarget.extensions[0]),zip);
  const legacy=mergeSnapshots(local,local,local,{strategy:'local'});
  assert.equal(legacy.remoteWriteNeeded,true);assert(legacy.remoteWritableDomains.includes('extensions'));
});
test('MCP portable launch options preserve target credentials and never activate restored commands',()=>{
  const input={id:'demo',transport:'stdio',command:'npx',args:['-y','@modelcontextprotocol/server-test'],env:{LOG_LEVEL:'info',API_KEY:'secret',PATH:'C:\\secret'},enabled:true};
  const portable=portableMcpConnector(input);
  assert.deepEqual(portable.args,input.args);assert.deepEqual(portable.env,{LOG_LEVEL:'info'});
  assert.equal(portableMcpConnector({...input,args:['--token','private']}).args,undefined);
  const old={mcp:{connectors:[{...input,args:['--token','local-token'],env:{API_KEY:'target'}}]}};
  const restored=restoreMcpStore(JSON.stringify(old),[portable,{...portable,id:'new'}]);
  assert.deepEqual(restored.data.mcp.connectors[0].args,['--token','local-token']);
  assert.equal(restored.data.mcp.connectors[0].env.API_KEY,'target');
  assert.equal(restored.data.mcp.connectors[1].enabled,false);
  assert.deepEqual(restored.data.mcp.connectors[1].args,input.args);
});

test('role-only package preparation and merge do not require extension selection',async()=>{
  const {packageRecords}=await import('../lib/install-packages.js');
  const roleInstall={id:'role-a',kind:'role',version:'1',installScope:'studio-local',source:{repo:'owner/roles'}};
  const local={version:2,scope:['roles'],domainStatus:{roles:'complete'},providers:[],roles:[{id:'role-a',installation:roleInstall,files:{'prompt.md':'hi'}}],extensions:[]};
  const target=structuredClone(local);
  const artifact={mode:'archive',name:'role-role-a-1.zip',sha256:sha(zip),size:zip.length,data:zip.toString('base64')};
  await prepareInstallPackages(target,local,null,{online:false,localReader:async rows=>{assert.equal(rows.length,1);assert.equal(rows[0].kind,'role');return [{id:'role-a',packageBackup:artifact}];}});
  assert.deepEqual(target.roles[0].packageBackup,artifact);assert.equal(target.extensions.length,0);
  assert.equal(packageRecords(target)[0].packageDomain,'roles');
  const plan=packagePlan(local,target);assert.equal(plan[0].domain,'roles');assert.equal(plan[0].installed,true);
  const merged=mergeSnapshots(target,local,target,{strategy:'local'});
  assert.equal(merged.localWriteNeeded,false);assert.deepEqual(merged.remoteTarget.roles[0].packageBackup,artifact);
});
