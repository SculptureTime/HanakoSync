import {createHash} from 'node:crypto';
import {readFile,writeFile,mkdir,rm,lstat} from 'node:fs/promises';
import {resolve,dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {zipSync,unzipSync} from 'fflate';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const read=p=>readFile(join(root,p));
const hash=b=>createHash('sha256').update(b).digest('hex');
const m=JSON.parse(await read('manifest.json'));
const pkg=JSON.parse(await read('package.json'));
const provenance=JSON.parse(await read('vendor/hana-sdk/SDK_PROVENANCE.json'));
if(m.manifestVersion!==2||m.version!==pkg.version||m.id!=='hanako-sync'||provenance.version!=='1.6.60-beta'||provenance.license!=='Apache-2.0')throw Error('Manifest or SDK identity mismatch');
for(const [path,want] of Object.entries(provenance.files)){
  if(path.split('/').some(x=>!x||x==='..'||x==='.')||path.includes('\\'))throw Error('Invalid SDK path');
  if(hash(await read('vendor/hana-sdk/'+path))!==want)throw Error('SDK SHA256 mismatch: '+path);
}
const stage=join(root,'dist','hanako',m.id);
const release=join(root,'release');
await rm(stage,{recursive:true,force:true});
await mkdir(stage,{recursive:true});await mkdir(release,{recursive:true});
const entries={};
async function put(dest,source,transform){
  if(!/^[\w./-]+$/.test(dest)||dest.split('/').some(x=>!x||x==='..'||x==='.')||entries[m.id+'/'+dest])throw Error('Unsafe or duplicate path: '+dest);
  const st=await lstat(join(root,source));if(!st.isFile()||st.isSymbolicLink())throw Error('Invalid input file: '+source);
  let b=await read(source);if(transform)b=Buffer.from(transform(b.toString('utf8')));if(!b.length)throw Error('Empty input: '+source);
  const out=join(stage,dest);await mkdir(dirname(out),{recursive:true});await writeFile(out,b);entries[m.id+'/'+dest]=new Uint8Array(b);
}
for(const path of ['manifest.json','package.json','assets/icon.svg','lib/core.js','lib/extension-inventory.js','lib/install-packages.js','lib/package-stream.js','lib/package-zip-stream.js','lib/portable-mcp.js','lib/portable-schedules.js','lib/portable-sessions.js','lib/portable-workspaces.js','lib/portable-extension-config.js','lib/native-agents.js','lib/session-shards.js','lib/indexed-backup.js','lib/incremental-json.js','lib/index-cache.js','lib/indexed-file-cache.js','lib/indexed-repository.js','lib/indexed-resources.js','lib/indexed-snapshot.js','lib/indexed-offline.js','lib/indexed-app.js','lib/indexed-remote-cache.js','lib/framed-json.js','lib/github.js','lib/github-batch.js','lib/connection-store.js','lib/host-store.js','lib/host/adapter.js','lib/host/registry.js','lib/host/adapters/hana-1.6.60.js','lib/merge.js','lib/resource-probe.js','lib/runtime-runner.js','scripts/runtime-worker.js','ui/sync.html','ui/sync.js','ui/bridge.js','ui/feedback.js','ui/assets/cover.svg','ui/assets/nav-icon.svg','README.md'])await put(path,path);
await put('index.js','index.js',s=>{const from='./vendor/hana-sdk/dist/app-contract/server-client.js';if(!s.includes(from))throw Error('SDK entry import missing');return s.replace(from,'./sdk/app-contract/server-client.js');});
for(const path of Object.keys(provenance.files).filter(x=>x.startsWith('dist/app-contract/')&&x.endsWith('.js')))await put('sdk/'+path.slice(5),'vendor/hana-sdk/'+path);
await put('sdk/LICENSE','vendor/hana-sdk/LICENSE');
await put('sdk/SDK_PROVENANCE.json','vendor/hana-sdk/SDK_PROVENANCE.json');
await put('ui/assets/sdk.js','vendor/hana-sdk/dist/ui.js');
const required=[m.entry,m.icon,'ui/assets/sdk.js','sdk/app-contract/server-client.js'];
for(const c of m.contributes.cards){if(c.realization!=='page'||!c.siteNavEntry)throw Error('Full page entry missing');required.push('ui/'+c.route.replace(/^\//,''),'ui/'+c.face.image,'ui/'+c.pageIcon);}
for(const path of required)if(!entries[m.id+'/'+path]?.length)throw Error('Missing declared resource: '+path);
// Verify all runtime relative static import targets; no external npm runtime dependencies.
for(const [name,bytes] of Object.entries(entries)){
  if(!name.endsWith('.js')||name.endsWith('/ui/assets/sdk.js'))continue;
  const src=Buffer.from(bytes).toString('utf8');
  for(const match of src.matchAll(/(?:\bfrom\s*|\bimport\s*)['"]([^'"]+)['"]/g)){
    const spec=match[1];if(spec.startsWith('node:'))continue;
    if(!spec.startsWith('.'))throw Error('Unbundled runtime import: '+spec);
    const target=join(dirname(name),spec).replaceAll('\\','/');
    if(!entries[target])throw Error('Unresolved relative import: '+name+' -> '+spec);
  }
}
const zipped=zipSync(entries,{level:6});
const expanded=unzipSync(zipped);
if(Object.keys(expanded).length!==Object.keys(entries).length)throw Error('ZIP entry count mismatch');
for(const [path,bytes] of Object.entries(entries))if(!expanded[path]||hash(expanded[path])!==hash(bytes))throw Error('ZIP data mismatch: '+path);
const name='HanakoSync-v'+m.version+'-install.zip';
await writeFile(join(release,name),zipped);
const digest=hash(zipped);await writeFile(join(release,name+'.sha256'),digest+'  '+name+'\n');
await writeFile(join(release,'SHA256SUMS.txt'),digest+'  '+name+'\n');
console.log('Verified SDK '+provenance.version+', '+Object.keys(entries).length+' runtime files');
console.log('Built '+name+' SHA256 '+digest);
console.log('Local-install preview, not official extension-pack output or market acceptance.');
