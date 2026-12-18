import {randomUUID} from 'node:crypto';
import {openGitBatch} from './github-batch.js';
import {SyncError} from './core.js';
import {parseIndexRoot} from './indexed-backup.js';
import {isShardRoot,isShardBundle,parseShardRoot,parseShardBundle,packShardBundle} from './session-shards.js';
const path='hanako-sync.v1.enc';
export function normalizeRepository(value) {
  if (typeof value !== 'string') throw new SyncError('请填写 GitHub 仓库名称或链接');
  const input = value.trim();
  const match = /^(?:https?:\/\/github\.com\/)?([\w.-]{1,100})\/([\w.-]{1,104})\/?$/i.exec(input);
  if (!match) throw new SyncError('请填写 owner/repo 或 GitHub 仓库首页链接');
  const owner = match[1], name = match[2].replace(/\.git$/i, '');
  if (!name || name.length > 100 || [owner, name].some(x => x === '.' || x === '..')) throw new SyncError('GitHub 仓库名称无效');
  return owner + '/' + name;
}
export function client(repo,token,fetcher){if(typeof fetcher!=='function')throw new SyncError('宿主未提供受控网络接口');repo=normalizeRepository(repo);if(typeof token!=='string'||token.length<15||token.length>1024||/\s/.test(token))throw new SyncError('GitHub Token 格式错误');const url='https://api.github.com/repos/'+repo.split('/').map(encodeURIComponent).join('/');const headers={Authorization:'Bearer '+token,Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28','Content-Type':'application/json'};const net={requests:0,requestBodyBytes:0,responseJsonBytes:0};async function req(suffix='',method='GET',body,retries=0){let r;net.requests++;if(body)net.requestBodyBytes+=Buffer.byteLength(JSON.stringify(body));try{r=await fetcher(url+suffix,{method,headers,redirect:'error',timeoutMs:12000,maxResponseBytes:5242880,cacheTtlMs:0,...(body?{body:JSON.stringify(body)}:{})});}catch{throw new SyncError('GitHub 网络请求失败');}if(r.status===429||r.status===403&&(r.headers?.get?.('retry-after')||r.headers?.get?.('x-ratelimit-remaining')==='0')){
  const retryRaw=r.headers?.get?.('retry-after')||'0',retry=Number.isFinite(Number(retryRaw))?Number(retryRaw):Math.max(0,Math.ceil((Date.parse(retryRaw)-Date.now())/1000)||0),reset=Number(r.headers?.get?.('x-ratelimit-reset')||0)||0;
  const seconds=Math.max(1,retry,reset?Math.ceil(reset-Date.now()/1000):0);
  net.rateLimited=(net.rateLimited||0)+1;
  if(method==='GET'&&retries<2&&seconds<=15){await new Promise(resolve=>setTimeout(resolve,seconds*1000));return req(suffix,method,body,retries+1);}
  throw Object.assign(new SyncError('GitHub 请求限流，请在 '+seconds+' 秒后重试，已暂存对象可复用'),{permanent:true});
}if(r.status===404)return {missing:true};if(r.status===409||r.status===422)throw new SyncError('远端版本冲突或仓库尚未初始化，请重新拉取');if(!r.ok)throw new SyncError('GitHub 请求失败（HTTP '+r.status+'）');try{const value=await r.json();net.responseJsonBytes+=Buffer.byteLength(JSON.stringify(value));return value;}catch{throw new SyncError('GitHub 响应格式错误');}}
async function check(){const r=await req();if(r.missing)throw new SyncError('仓库不存在或 Token 无访问权限');if(r.private!==true)throw new SyncError('仅允许私有仓库');if(!r.default_branch)throw new SyncError('仓库须先初始化 README');return r;}
// Root retains the historical filename; immutable encrypted shards are written first.
const shardPath=id=>'hanako-sync-shards/'+id+'.enc';
async function readFileAt(p,branch){
  const r=await req('/contents/'+p+(branch?'?ref='+encodeURIComponent(branch):''));if(r.missing)return null;
  if(r.type!=='file'||r.encoding!=='base64'||typeof r.content!=='string'||typeof r.sha!=='string'||r.size>4200000)throw new SyncError('远端文件格式不支持');
  return {sha:r.sha,envelope:Buffer.from(r.content,'base64').toString('utf8')};
}
async function read(){
  await check();const rootFile=await readFileAt(path);if(!rootFile)return null;
  if(!isShardRoot(rootFile.envelope))return rootFile;
  const root=parseShardRoot(rootFile.envelope),chunks=Object.create(null);let bytes=0;
  for(let i=0;i<root.refs.length;i+=4){
    await Promise.all(root.refs.slice(i,i+4).map(async id=>{
      const file=await readFileAt(shardPath(id));
      if(!file||file.envelope.length>600000)throw new SyncError('远端加密分片缺失或异常，已停止读取');
      bytes+=file.envelope.length;if(bytes>100*1024*1024)throw new SyncError('远端分片超过读取上限');
      chunks[id]=file.envelope;
    }));
  }
  return {sha:rootFile.sha,envelope:packShardBundle(root,chunks)};
}
async function put(p,envelope,sha,branch){
  if(typeof envelope!=='string'||envelope.length>4200000)throw new SyncError('加密数据过大');
  const r=await req('/contents/'+p,'PUT',{message:'Hanako Sync: encrypted snapshot',content:Buffer.from(envelope).toString('base64'),...(sha?{sha}:{}),...(branch?{branch}:{})});
  if(r.missing||!r.content?.sha)throw new SyncError('上传未确认');return {sha:r.content.sha};
}
async function write(envelope,expectedSha){
  await check();const current=await readFileAt(path);
  if((current?.sha||null)!==expectedSha)throw new SyncError('远端已变化，重新拉取比较后再上传');
  if(!isShardBundle(envelope)){
    if(current&&isShardRoot(current.envelope))throw new SyncError('分片仓库不得降级为旧版单文件快照');
    return put(path,envelope,expectedSha);
  }
  const {root,chunks}=parseShardBundle(envelope);
  const existing=current&&isShardRoot(current.envelope)?new Set(parseShardRoot(current.envelope).refs):new Set();
  for(const id of root.refs){
    // Verify referenced existing ciphertext rather than trusting an unverified path.
    if(existing.has(id)){
      const old=await readFileAt(shardPath(id));
      if(!old||old.envelope!==chunks[id])throw new SyncError('远端已有加密分片不匹配，已停止提交');
      continue;
    }
    const old=await readFileAt(shardPath(id));
    if(old){if(old.envelope!==chunks[id])throw new SyncError('远端分片冲突，请重新拉取');continue;}
    try{await put(shardPath(id),chunks[id],null);}
    catch(e){const retry=await readFileAt(shardPath(id));if(!retry||retry.envelope!==chunks[id])throw e;}
  }
  // SHA CAS makes the manifest commit the only visible publication point.
  const latest=await readFileAt(path);
  if((latest?.sha||null)!==expectedSha)throw new SyncError('远端清单已变化，旧分片保留，请重新拉取');
  return put(path,JSON.stringify(root),expectedSha);
}
function packagePath(id){if(typeof id!=='string'||!/^[a-f0-9]{64}$/.test(id))throw new SyncError('安装包分片 ID 无效');return 'hanako-sync-packages/'+id.slice(0,2)+'/'+id+'.enc';}
async function readPackageObject(id,ref){
  let last;
  for(let attempt=0;attempt<4;attempt++){
    try{
      const value=await readFileAt(packagePath(id),ref);
      if(!value||value.envelope.length>740000)throw Object.assign(new SyncError('远端安装包分片缺失或损坏'),{permanent:true});
      return value.envelope;
    }catch(e){if(e.permanent)throw e;last=e;if(attempt<3)await new Promise(resolve=>setTimeout(resolve,500*2**attempt));}
  }
  throw last;
}
async function putPackageObject(id,text){
  if(typeof text!=='string'||text.length>740000)throw new SyncError('安装包分片格式无效');
  const p=packagePath(id);
  let last;
  for(let attempt=0;attempt<4;attempt++){
    try{
      const old=await readFileAt(p);
      if(old){
        if(old.envelope!==text)throw Object.assign(new SyncError('远端安装包分片冲突，拒绝覆盖'),{permanent:true});
        return false;
      }
      try{await put(p,text,null);}catch(e){
        // A lost PUT response is indistinguishable from a successful write.
        const confirmed=await readFileAt(p);if(!confirmed||confirmed.envelope!==text)throw e;
      }
      const check=await readFileAt(p);
      if(!check||check.envelope!==text)throw new SyncError('安装包分片上传未通过回读校验');
      return true;
    }catch(e){
      if(e.permanent)throw e;last=e;
      if(attempt<3)await new Promise(resolve=>setTimeout(resolve,500*2**attempt));
    }
  }
  throw last||new SyncError('安装包分片上传失败，可重新执行继续上传');
}
// Indexed protocol uses its own root and immutable object namespace.
// V4 UI uses only these indexed methods; historical helpers are not RPC entry points.
const indexRootPath='manifest.json';
function indexObjectPath(id,scope){
  if(typeof id!=='string'||!/^[a-f0-9]{64}$/.test(id))throw new SyncError('索引对象 ID 无效');
  if(scope===undefined)return 'objects/'+id.slice(0,2)+'/'+id+'.enc';
  const domains='providers|agents|roles|settings|mcp|extensions|skills|schedules|workspaces|sessions|packages';
  if(typeof scope!=='string'||!new RegExp('^(?:'+domains+')(?:/indexes|/[a-f0-9]{64}/(?:indexes|chunks|(?:resources|models|media-models)/[a-f0-9]{64}/chunks))$').test(scope))throw new SyncError('索引对象路径无效');
  return scope+'/'+id.slice(0,2)+'/'+id+'.enc';
}
async function readIndexRoot(){
  await check();
  const file=await readFileAt(indexRootPath);
  if(!file){
    if(await readFileAt(path))throw new SyncError('检测到旧版备份，请清空测试数据仓库或新建仓库后重新备份');
    return null;
  }
  try{return {sha:file.sha,root:parseIndexRoot(file.envelope)};}catch{throw new SyncError('不支持的备份协议，请重新备份');}
}
async function readIndexObject(id,scope,ref){
  const p=indexObjectPath(id,scope);let last;
  for(let attempt=0;attempt<4;attempt++){
    try{const file=await readFileAt(p,ref);
      if(!file||Buffer.byteLength(file.envelope)>740000)throw Object.assign(new SyncError('远端索引对象缺失或损坏'),{permanent:true});
      return file.envelope;
    }catch(e){if(e.permanent)throw e;last=e;if(attempt<3)await new Promise(resolve=>setTimeout(resolve,250*2**attempt));}
  }
  throw last;
}
async function putIndexObject(id,text,scope){
  if(typeof text!=='string'||!text.length||Buffer.byteLength(text)>740000)throw new SyncError('索引对象格式无效');
  const p=indexObjectPath(id,scope);let last;
  for(let attempt=0;attempt<4;attempt++){
    try{
      const old=await readFileAt(p);
      if(old){
        if(old.envelope!==text)throw Object.assign(new SyncError('索引对象冲突，拒绝覆盖'),{permanent:true});
        return false;
      }
      try{await put(p,text,null);}catch(e){
        const confirmed=await readFileAt(p);
        if(!confirmed||confirmed.envelope!==text)throw e;
      }
      const confirmed=await readFileAt(p);
      if(!confirmed||confirmed.envelope!==text)throw new SyncError('索引对象上传校验失败');
      return true;
    }catch(e){
      if(e.permanent)throw e;last=e;
      if(attempt<3)await new Promise(resolve=>setTimeout(resolve,500*2**attempt));
    }
  }
  throw last;
}
// Caller must finish staging and validating the referenced object graph first.
// CAS on the root is the only publication point.
async function publishIndexRoot(root,expectedSha,branch){
  const validated=parseIndexRoot(root);
  let current;
  if(branch){
    if((await check()).default_branch!==branch)throw new SyncError('GitHub 默认分支已变化');
    const file=await readFileAt(indexRootPath,branch);
    current=file?{sha:file.sha,root:parseIndexRoot(file.envelope)}:null;
  }else current=await readIndexRoot();
  if((current?.sha||null)!==expectedSha)throw new SyncError('远端索引已变化，请重新比较');
  if(current&&current.root.salt!==validated.salt)throw new SyncError('禁止替换已发布索引的加密盐值');
  if(branch){if(!await readFileAt(indexObjectPath(validated.root),branch))throw new SyncError('远端根索引对象缺失');}else await readIndexObject(validated.root);
  const envelope=JSON.stringify(validated);
  if(current&&JSON.stringify(current.root)===envelope)return {sha:current.sha,unchanged:true};
  return put(indexRootPath,envelope,expectedSha,branch);
}
async function listIndexHistory(page=1,ref){
  const info=await check();
  if(!Number.isSafeInteger(page)||page<1||page>100000)throw new SyncError('历史备份页码无效');
  const rows=await req('/commits?path=manifest.json&sha='+encodeURIComponent(ref||info.default_branch)+'&per_page=30&page='+page);
  if(rows.missing)return {items:[],page,hasMore:false};
  if(!Array.isArray(rows)||rows.some(x=>!sha40(x?.sha)))throw new SyncError('GitHub 历史记录格式无效');
  return {items:rows.filter(x=>/^[a-f0-9]{40}$/.test(x?.sha||'')).map(x=>({id:x.sha,createdAt:x.commit?.committer?.date||x.commit?.author?.date||null})),page,hasMore:rows.length===30};
}
async function readIndexHistorySource(commit){
  if(typeof commit!=='string'||!/^[a-f0-9]{40}$/.test(commit))throw new SyncError('历史提交 ID 无效');
  await check();const file=await readFileAt(indexRootPath,commit);
  if(!file)throw new SyncError('此历史提交没有备份根索引');
  let root;try{root=parseIndexRoot(file.envelope);}catch{throw new SyncError('此历史备份使用旧协议，当前版本不支持恢复');}
  return {current:{sha:file.sha,root},transport:{readIndexObject:(id,scope)=>readIndexObject(id,scope,commit),readPackageObject:id=>readPackageObject(id,commit)}};
}
// Maintenance uses one non-force Git commit, including a changed manifest blob
// (same authenticated root). In-flight publishers with an old manifest SHA fail CAS.
const sha40=x=>typeof x==='string'&&/^[a-f0-9]{40}$/.test(x);
const managedObject=p=>{try{const parts=p.split('/'),id=parts.at(-1).slice(0,-4);if(!p.endsWith('.enc'))return false;return p===packagePath(id)||p===indexObjectPath(id,parts[0]==='objects'?undefined:parts.slice(0,-2).join('/'));}catch{return false;}};
async function maintenanceHead(){
  const info=await check(),branch=info.default_branch,suffix=branch.split('/').map(encodeURIComponent).join('/');
  const ref=await req('/git/ref/heads/'+suffix),head=ref.object?.sha;
  if(!sha40(head))throw new SyncError('无法确认分支 HEAD');
  const commit=await req('/git/commits/'+head);
  if(commit.sha!==head||!sha40(commit.tree?.sha))throw new SyncError('无法确认分支树');
  return {branch,suffix,head,tree:commit.tree.sha};
}
async function maintenanceInventory(){
  const h=await maintenanceHead(),tree=await req('/git/trees/'+h.tree+'?recursive=1');
  if(tree.sha!==h.tree||tree.truncated!==false||!Array.isArray(tree.tree))throw new SyncError('GitHub 树不完整，停止清理');
  const files=tree.tree.filter(x=>x.type==='blob'&&x.mode==='100644'&&managedObject(x.path));
  const root=await readIndexHistorySource(h.head);
  return {...h,files,root};
}
async function maintenanceDelete(inventory,paths){
  const h=await maintenanceHead();
  if(h.head!==inventory.head||h.branch!==inventory.branch)throw new SyncError('分支已变化，重新预览清理');
  const allowed=new Set(inventory.files.map(x=>x.path));
  if(new Set(paths).size!==paths.length||paths.some(p=>!allowed.has(p)||!managedObject(p)))throw new SyncError('无效的清理对象');
  if(!paths.length)return {removed:0};
  // Unique metadata changes the manifest blob SHA without changing its root.
  const manifest=JSON.stringify({...inventory.root.current.root,maintenance:randomUUID()});
  let tree=h.tree;
  for(let i=0;i<paths.length;i+=500){
    const entries=paths.slice(i,i+500).map(path=>({path,mode:'100644',type:'blob',sha:null}));
    if(i===0)entries.push({path:indexRootPath,mode:'100644',type:'blob',content:manifest});
    const made=await req('/git/trees','POST',{base_tree:tree,tree:entries});
    if(!sha40(made.sha))throw new SyncError('清理树创建失败');tree=made.sha;
  }
  const c=await req('/git/commits','POST',{message:'Hanako Sync: remove unreferenced encrypted objects',tree,parents:[h.head]});
  if(!sha40(c.sha)||c.tree?.sha!==tree||c.parents?.length!==1||c.parents[0].sha!==h.head)throw new SyncError('清理提交校验失败');
  if((await maintenanceHead()).head!==h.head)throw new SyncError('分支已变化，停止清理');
  const updated=await req('/git/refs/heads/'+h.suffix,'PATCH',{sha:c.sha,force:false});
  if(updated.object?.sha!==c.sha)throw new SyncError('清理提交未确认');
  return {removed:paths.length,commit:c.sha};
}
async function beginIndexBatch(expectedSha){
  const info=await check();
  const batch=await openGitBatch({request:req,check,branch:info.default_branch,expectedRootSha:expectedSha,onCommit:m=>{net.batchCommits=(net.batchCommits||0)+1;}});
  if(!batch)return null;
  return {putIndexObject:(id,text,scope)=>batch.put(indexObjectPath(id,scope),text),putPackageObject:(id,text)=>batch.put(packagePath(id),text),finish:batch.finish,abort:batch.abort};
}
return {indexConcurrency:2,indexMetrics:()=>({...net}),read,write,check,readPackageObject,putPackageObject,readIndexRoot,readIndexObject,putIndexObject,publishIndexRoot,beginIndexBatch,listIndexHistory,readIndexHistorySource,maintenanceInventory,maintenanceDelete,indexObjectPath,packagePath};}
