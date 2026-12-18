// Paths are local-only, explicitly mapped by the user. ResourceIO performs
// the host's permission checks; never fall back to unrestricted Node I/O.
import {join,resolve,isAbsolute,dirname,basename} from 'node:path';
import {readFile,writeFile,rename,mkdir} from 'node:fs/promises';
import {randomUUID,createHash} from 'node:crypto';
import {extractResourceText} from './resource-probe.js';
import {createEncryptedBackupStore,hasAgentLocalCredential} from './host/adapter.js';
const idOK=x=>typeof x==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.-]{0,199}$/.test(x)&&!x.includes('..');
const allowedPath=x=>typeof x==='string'&&x.length<=512&&x.split('/').every(s=>s&&s!=='.'&&s!=='..'&&!s.startsWith('.')&&!/[:\\\x00-\x1f]/.test(s)&&!['node_modules','__proto__','constructor','prototype'].includes(s.toLowerCase()))&&/^(?:AGENTS(?:-[^/]+)?|CLAUDE)\.md$/i.test(basename(x));
const ref=path=>({kind:'local-file',path});
export function validateWorkspaceMappings(value){
  if(!Array.isArray(value))throw Error('工作区映射必须为数组');
  const seen=new Set(),paths=new Set();
  return value.map(x=>{
    if(!idOK(x?.id)||seen.has(x.id)||typeof x.path!=='string'||!isAbsolute(x.path)||typeof x.name!=='string'||!x.name.trim())throw Error('工作区名称、ID 或绝对路径无效');
    const path=resolve(x.path);
    if(path===dirname(path)||/(^|[\\/])\.(?:hanako|codex|ssh|git)(?:[\\/]|$)/i.test(path)||paths.has(path.toLowerCase()))throw Error('工作区路径不能为受保护目录、根目录或重复目录');
    seen.add(x.id);paths.add(path.toLowerCase());
    const files=x.files??['AGENTS.md'];
    if(!Array.isArray(files)||files.some(f=>!allowedPath(f))||new Set(files.map(f=>f.toLowerCase())).size!==files.length)throw Error('规则文件须为相对路径 AGENTS.md、AGENTS-*.md 或 CLAUDE.md');
    return {id:x.id,name:x.name.trim().slice(0,240),path,files};
  });
}
const mapPath=dataDir=>join(dataDir,'workspace-mappings.json');
export async function loadWorkspaceMappings(dataDir){
  if(!dataDir)return [];
  try{return validateWorkspaceMappings(JSON.parse(await readFile(mapPath(dataDir),'utf8')));}catch(e){if(e.code==='ENOENT')return [];throw e;}
}
export async function saveWorkspaceMappings(dataDir,value){
  const rows=validateWorkspaceMappings(value);
  await mkdir(dataDir,{recursive:true});
  const tmp=mapPath(dataDir)+'.'+randomUUID()+'.tmp';
  await writeFile(tmp,JSON.stringify(rows,null,2),{flag:'wx',mode:0o600});await rename(tmp,mapPath(dataDir));
  return rows;
}
async function readRule(resources,path){
  const s=await resources.stat(ref(path));
  if(s?.exists===false)return {text:null,version:null};
  if(!s||s.isDirectory===true||s.isSymbolicLink===true)throw Error('规则文件状态不可确认');
  const raw=await resources.read(ref(path)),text=extractResourceText(raw).text;
  if(text===null||hasAgentLocalCredential(text))throw Error('规则文件不可读取或包含本机凭据');
  return {text,version:raw?.version??s?.version??null};
}
export async function collectWorkspaceRules(ctx,discovered=[],discoveryIncomplete=false){
  const mappings=await loadWorkspaceMappings(ctx?.dataDir),items=[],warnings=discoveryIncomplete?['工作区登记读取不完整']:[];
  for(const item of discovered||[]){
    if(mappings.some(m=>m.id===item.id||m.path.toLowerCase()===String(item.path).toLowerCase()))continue;
    try{
      const m=validateWorkspaceMappings([item])[0];
      if(typeof ctx?.resources?.list==='function'){
        const raw=await ctx.resources.list(ref(m.path)),entries=raw?.items??raw?.entries??raw;
        if(!Array.isArray(entries))throw Error('unknown-resource-list');
        for(const e of entries){const name=e?.name;if(typeof name==='string'&&allowedPath(name)&&!name.includes('/')&&!m.files.includes(name))m.files.push(name);}
      }
      mappings.push(m);
    }catch{warnings.push('已登记工作区不可访问或规则清单不可确认');}
  }
  if(!mappings.length)return {items,status:warnings.length?'partial':'excluded',warnings};
  if(!ctx?.resources?.stat||!ctx?.resources?.read)return {items,status:'unsupported',warnings:['ResourceIO 不可用']};
  for(const m of mappings){
    try{
      const dir=await ctx.resources.stat(ref(m.path));
      if(dir?.exists!==true||dir.isDirectory!==true||dir.isSymbolicLink===true)throw Error('工作区目录不可访问');
      const files={};for(const f of m.files){const r=await readRule(ctx.resources,join(m.path,f));if(r.text!==null)files[f]=r.text;}
      items.push({id:m.id,name:m.name,files});
    }catch{warnings.push(m.id+'：规则读取不完整');}
  }
  return {items,status:warnings.length?'partial':'complete',warnings};
}
export async function planWorkspaceRestore(ctx,rows,discovered=[]){
  const mappings=new Map((await loadWorkspaceMappings(ctx.dataDir)).map(x=>[x.id,x])),ops=[],skipped=[],destinations=new Set();
  for(const item of discovered||[])if(!mappings.has(item.id))try{mappings.set(item.id,validateWorkspaceMappings([item])[0]);}catch{}
  for(const row of rows){
    const m=mappings.get(row.id);
    if(!m){skipped.push({id:row.id,reason:'未配置本机目标路径'});continue;}
    const r=ctx.resources;
    const dir=await r.stat(ref(m.path));
    if(dir?.exists!==true||dir.isDirectory!==true||dir.isSymbolicLink===true)throw Error('请先创建并授权目标工作区目录');
    for(const [file,text] of Object.entries(row.files||{})){
      if(!allowedPath(file)||typeof text!=='string'||hasAgentLocalCredential(text))throw Error('源规则文件不合法');
      const path=join(m.path,file);
      if(destinations.has(path.toLowerCase()))throw Error('工作区目标路径重复');destinations.add(path.toLowerCase());
      const parent=await r.stat(ref(dirname(path)));
      if(parent?.exists!==true||parent.isDirectory!==true||parent.isSymbolicLink===true)throw Error('请先创建规则文件的目标子目录');
      const before=await readRule(r,path);
      if(before.text===text)continue;
      if(before.text!==null&&(!before.version||typeof r.writeExpectedVersion!=='function'))throw Error('宿主未提供规则版本校验，不覆盖现有文件');
      if(before.text===null&&typeof r.delete!=='function')throw Error('宿主未提供新文件回滚接口');
      ops.push({id:row.id,root:m.path,file,path,before,text});
    }
  }
  const fingerprint=createHash('sha256').update(JSON.stringify(ops)).digest('hex');
  return {ops,skipped,fingerprint};
}
export async function applyWorkspaceRestore(ctx,rows,expected,discovered=[]){
  const plan=await planWorkspaceRestore(ctx,rows,discovered);
  if(plan.fingerprint!==expected)throw Error('工作区路径或规则已变化，请重新预览');
  if(!plan.ops.length)return {written:0,skipped:plan.skipped};
  const store=createEncryptedBackupStore(join(ctx.dataDir,'workspace-rules'));
  const backup=await store.create({hostHome:'workspace-rules',reason:'workspace-rules',files:Object.fromEntries(plan.ops.map((o,i)=>[String(i),o]))});
  const r=ctx.resources,completed=[];
  async function write(o,prior,next){
    if(prior.text!==null){const x=await r.writeExpectedVersion(ref(o.path),next,prior.version);if(x?.conflict||x?.ok===false)throw Error('规则版本冲突');}
    else await r.write(ref(o.path),next);
  }
  try{
    for(const o of plan.ops){
      const current=await readRule(r,o.path);
      if(current.text!==o.before.text||current.version!==o.before.version)throw Error('规则已变化');
      await write(o,current,o.text);completed.push(o);
      if((await readRule(r,o.path)).text!==o.text)throw Error('规则回读校验失败');
    }
  }catch(e){
    let rollbackFailed=false;
    for(const o of completed.reverse())try{
      const current=await readRule(r,o.path);
      if(current.text!==o.text)throw Error('第三方修改');
      if(o.before.text===null)await r.delete(ref(o.path));else await write(o,current,o.before.text);
      if((await readRule(r,o.path)).text!==o.before.text)throw Error('回滚校验失败');
    }catch{rollbackFailed=true;}
    throw Error(rollbackFailed?'工作区回滚不完整，保留加密回滚点 '+backup.id:e.message);
  }
  return {written:completed.length,backupId:backup.id,skipped:plan.skipped};
}
