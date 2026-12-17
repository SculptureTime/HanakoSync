import {lstat,readFile,readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {installationSourceKey} from './portable-extension-config.js';
import {sanitizePortableExtensionRecord,hasAgentLocalCredential} from './host/adapter.js';
import {installedPackageHint,packageMeta} from './install-packages.js';
const REGISTRIES=[['installs.json','device'],['studio-installs.json','studio-shared'],['studio-local-installs.json','studio-local']];
const MAX_BYTES=4*1024*1024;
const safeId=x=>typeof x==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.-]{0,199}$/.test(x)&&!x.includes('..')&&!['__proto__','constructor','prototype'].includes(x.toLowerCase());
const folders={app:'apps',connector:'connectors',skill:'skills',recipe:'recipes',bundle:'bundles',role:'roles','sticker-pack':'sticker-packs'};
async function safeStat(home,parts){
  let path=home;
  for(let n=0;n<parts.length;n++){
    path=join(path,parts[n]);let st;
    try{st=await lstat(path);}catch(e){if(e.code==='ENOENT')return null;throw e;}
    if(st.isSymbolicLink()||(n<parts.length-1&&!st.isDirectory()))throw Error('unsafe-path');
    if(n===parts.length-1)return st;
  }
  return null;
}
export async function collectExtensionInventory(home,{reader=null}={}){
  const items=[],seen=new Map(),sources={},warnings=[],placements=Object.create(null),ambiguous=new Set();
  let valid=0,issue=false,roleIssue=false;
  const warn=(name,code,role=false)=>{issue=true;if(role)roleIssue=true;warnings.push(name+': '+code);sources[name]=code;};
  const resourceWarning=(name,code)=>{roleIssue=true;warnings.push(name+': '+code);};
  const roots=[''];
  try{
    const studios=await safeStat(home,['studios']);
    if(studios){
      if(!studios.isDirectory())throw Error('unsafe-studios');
      for(const ent of await readdir(join(home,'studios'),{withFileTypes:true})){
        if(!safeId(ent.name))continue;
        if(ent.isSymbolicLink()){warn('studio','unsafe-path',true);continue;}
        if(ent.isDirectory())roots.push('studios/'+ent.name);
      }
    }
  }catch{warn('studio','read-failed',true);}
  for(const root of roots){
    const parts=root?root.split('/'):[],prefix=root?root+'/':'';
    let recognized=0;
    for(const [name,scope] of REGISTRIES){
      if(root&&scope==='device')continue;
      const rel=prefix+'extensions/'+name,label=root?'studio-'+roots.indexOf(root)+'/'+name:name;
      const role=scope==='studio-local';
      try{
        const st=await safeStat(home,[...parts,'extensions',name]);
        if(!st){sources[label]='absent';continue;}
        if(!st.isFile()||st.size>MAX_BYTES){warn(label,'unreadable',true);continue;}
        const transform=buf=>{
          const records=JSON.parse(buf.toString('utf8'))?.records;
          if(!records||typeof records!=='object'||(!Array.isArray(records)&&Object.getPrototypeOf(records)!==Object.prototype))return null;
          return (Array.isArray(records)?records:Object.values(records)).filter(rec=>rec?.id!=='hanako-sync').map(rec=>{
            const clean=sanitizePortableExtensionRecord(rec);return clean?{clean,packageHint:installedPackageHint(rec)||null}:null;
          });
        };
        const file=join(home,rel),records=reader?(await reader.project(file,MAX_BYTES,{policy:'extension-registry-v1',transform,portable:value=>Array.isArray(value)&&!hasAgentLocalCredential(JSON.stringify(value))})).value:transform(await readFile(file));
        if(!records){warn(label,'invalid-schema',true);continue;}
        valid++;recognized++;sources[label]='complete';
        for(const row of records){
          if(!row){warn(label,'invalid-record',true);continue;}
          const {clean,packageHint}=row,id=clean.id;
          const item={...clean,installScope:scope,inventoryFormat:'install-v1',...(packageHint?{packageHint}:{})};
          if(seen.has(id)){
            // Distinct registrations sharing an ID cannot be safely collapsed.
            ambiguous.add(id);delete placements[id];warn(label,'duplicate-id',item.kind==='role'||seen.get(id).kind==='role');continue;
          }
          seen.set(id,item);items.push(item);
          if(safeId(id)&&Object.hasOwn(folders,item.kind)){
            const candidate=prefix+folders[item.kind]+'/'+id;
            try{
              const dir=await safeStat(home,candidate.split('/'));
              if(dir?.isDirectory())placements[id]=candidate;
              else if(item.kind==='role'){
                // Only use one verified role directory under a recognized root.
                const hits=[];
                for(const r of roots){
                  const loc=(r?r+'/':'')+'roles/'+id;
                  if((await safeStat(home,loc.split('/')))?.isDirectory())hits.push(loc);
                }
                if(hits.length===1)placements[id]=hits[0];
                else resourceWarning(label,hits.length?'ambiguous-role-root':'role-directory-missing');
              }
            }catch{warn(label,'unsafe-install-directory',item.kind==='role');}
          }
        }
      }catch{warn(label,'read-or-parse-failed',true);}
    }
    if(root&&!recognized)warn('studio-'+roots.indexOf(root),'registry-layout-unverified',true);
  }
  for(const root of roots){
    const parts=root?root.split('/'):[],prefix=root?root+'/':'';
    try{
      const st=await safeStat(home,[...parts,'roles']);
      if(st){
        if(!st.isDirectory())throw Error('invalid-role-root');
        for(const ent of await readdir(join(home,prefix+'roles'),{withFileTypes:true})){
          if(!safeId(ent.name))continue;
          if(ent.isSymbolicLink()||ent.isDirectory()&&placements[ent.name]!==prefix+'roles/'+ent.name)resourceWarning(root?'studio-'+roots.indexOf(root)+'/roles':'roles','unregistered-role-directory');
        }
      }
    }catch{resourceWarning('roles','read-failed');}
  }
  return {items:items.filter(x=>!ambiguous.has(x.id)).sort((a,b)=>a.id.localeCompare(b.id)),status:issue?(items.length||valid?'partial':'failed'):valid?'complete':'unsupported',roleStatus:roleIssue?'partial':valid?'complete':'unsupported',warnings:[...new Set(warnings)],sources,placements,ambiguousCount:ambiguous.size};
}
const labels={'device':'设备级','studio-shared':'Studio 共享','studio-local':'Studio 本地'};
export function extensionInventoryLabel(item){
  const base=item.name||item.id;
  return [base,item.version?'v'+item.version:'',item.kind||'',labels[item.installScope]||'',item.hostEnabled===false?'已禁用':item.hostEnabled===true?'已启用':'',item.userConfig?.status==='complete'?'配置 '+item.userConfig.stores.length+' 组':item.userConfig?.status==='partial'?'部分配置':item.userConfig?.status==='unsupported'?'配置未验证':''].filter(Boolean).join(' · ');
}
export function extensionInstallPlan(local,remote){
  const l=new Map((local||[]).map(x=>[x.id,x])),r=new Map((remote||[]).map(x=>[x.id,x]));
  const items=[];
  for(const id of [...new Set([...l.keys(),...r.keys()])].sort()){
    const a=l.get(id),b=r.get(id);
    let action;
    const sourceChanged=!!a&&!!b&&(installationSourceKey(a.source)!==installationSourceKey(b.source)||a.version===b.version&&!!a.packageHint?.sha256&&!!b.packageHint?.sha256&&a.packageHint.sha256!==b.packageHint.sha256);
    if(!a)action='install';
    else if(!b)action='local-only';
    else if(a.kind&&b.kind&&a.kind!==b.kind||a.installScope&&b.installScope&&a.installScope!==b.installScope||a.ref&&b.ref&&a.ref!==b.ref)action='review';
    else if(a.version!==b.version)action='version';
    else if(sourceChanged)action='source';
    else if(typeof a.hostEnabled==='boolean'&&typeof b.hostEnabled==='boolean'&&a.hostEnabled!==b.hostEnabled)action='enabled';
    if(!action)continue;
    // Never return unknown legacy config/files or arbitrary nested metadata.
    items.push({id,action,sourceChanged,local:a?extensionInventoryLabel(a):null,remote:b?extensionInventoryLabel(b):null,source:b?sanitizePortableExtensionRecord(b)?.source||null:null,package:packageMeta(b)});
  }
  return items;
}
