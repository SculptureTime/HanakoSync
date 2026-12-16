import {lstat,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {sanitizePortableExtensionRecord} from './host/adapter.js';
import {installedPackageHint,packageMeta} from './install-packages.js';
const REGISTRIES=[['installs.json','device'],['studio-installs.json','studio-shared'],['studio-local-installs.json','studio-local']];
const MAX_BYTES=4*1024*1024;
const MAX_ITEMS=300;
export async function collectExtensionInventory(home){
  const items=[],seen=new Set(),sources={},warnings=[];let valid=0,issue=false;
  const warn=(name,code)=>{issue=true;warnings.push(name+': '+code);sources[name]=code;};
  async function stat(path){try{return await lstat(path);}catch(e){if(e.code==='ENOENT')return null;throw e;}}
  let ext,studios;
  try{ext=await stat(join(home,'extensions'));studios=await stat(join(home,'studios'));}
  catch{return {items,status:'failed',warnings:['扩展目录不可读取'],sources};}
  if(!ext)return {items,status:'unsupported',warnings:['未找到安装登记目录'],sources};
  if(!ext.isDirectory()||ext.isSymbolicLink())return {items,status:'failed',warnings:['扩展登记目录不安全'],sources};
  for(const [name,scope] of REGISTRIES){
    try{
      const path=join(home,'extensions',name),st=await stat(path);
      if(!st){sources[name]='absent';continue;}
      if(!st.isFile()||st.isSymbolicLink()||st.size>MAX_BYTES){warn(name,'unreadable');continue;}
      const buf=await readFile(path);if(buf.length>MAX_BYTES){warn(name,'too-large');continue;}
      const raw=JSON.parse(buf.toString('utf8')),records=raw?.records;
      if(!records||typeof records!=='object'||(!Array.isArray(records)&&Object.getPrototypeOf(records)!==Object.prototype)){warn(name,'invalid-schema');continue;}
      valid++;sources[name]='complete';
      for(const rec of Array.isArray(records)?records:Object.values(records)){
        if(rec?.id==='hanako-sync')continue;
        const clean=sanitizePortableExtensionRecord(rec);
        if(!clean){warn(name,'invalid-record');continue;}
        // Keep historical raw ID for single records. A duplicate ID cannot safely
        // be mapped to old snapshots; never silently choose a placement.
        if(seen.has(clean.id)){warn(name,'duplicate-id');continue;}
        seen.add(clean.id);
        if(items.length>=MAX_ITEMS){warn(name,'too-many-records');continue;}
        const packageHint=installedPackageHint(rec);
        items.push({...clean,installScope:scope,inventoryFormat:'install-v1',...(packageHint?{packageHint}:{})});
      }
    }catch{warn(name,'read-or-parse-failed');}
  }
  // Do not infer the active Studio from directory names or merge different
  // Studios. If it may be separate, absence is not proof of an empty registry.
  if(studios&&(sources['studio-installs.json']==='absent'||sources['studio-local-installs.json']==='absent'))warn('studio','active-studio-unverified');
  return {items:items.sort((a,b)=>a.id.localeCompare(b.id)),status:issue?(items.length||valid?'partial':'failed'):valid?'complete':'unsupported',warnings,sources};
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
    if(!a)action='install';
    else if(!b)action='local-only';
    else if(a.kind&&b.kind&&a.kind!==b.kind||a.installScope&&b.installScope&&a.installScope!==b.installScope||a.ref&&b.ref&&a.ref!==b.ref)action='review';
    else if(a.version!==b.version)action='version';
    else if(typeof a.hostEnabled==='boolean'&&typeof b.hostEnabled==='boolean'&&a.hostEnabled!==b.hostEnabled)action='enabled';
    else if(JSON.stringify(a.source||null)!==JSON.stringify(b.source||null))action='source';
    if(!action)continue;
    // Never return unknown legacy config/files or arbitrary nested metadata.
    items.push({id,action,local:a?extensionInventoryLabel(a):null,remote:b?extensionInventoryLabel(b):null,source:b?sanitizePortableExtensionRecord(b)?.source||null:null,package:packageMeta(b)});
  }
  return items;
}
