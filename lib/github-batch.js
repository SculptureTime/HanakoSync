// Git Data API batch staging. Never force-update a branch and never replace
// a different existing immutable blob. The manifest remains a separate CAS.
import {createHash} from 'node:crypto';
const SHA=/^[a-f0-9]{40}$/;
const sha=v=>typeof v==='string'&&SHA.test(v);
const fail=msg=>new Error(msg);
const blobHash=text=>createHash('sha1').update('blob '+Buffer.byteLength(text)+'\0').update(text).digest('hex');
const MAX_BYTES=2*1024*1024,MAX_ITEMS=64;
export async function openGitBatch({request,check,branch,expectedRootSha,rootPath='manifest.json',onCommit=()=>{}}){
  const suffix=branch.split('/').map(encodeURIComponent).join('/');
  const refPath='/git/ref/heads/'+suffix,updatePath='/git/refs/heads/'+suffix;
  const treeCache=new Map();
  async function head(allowMissing=false){
    const ref=await request(refPath);
    if(ref.missing&&allowMissing)return null;
    if(ref.object?.type!=='commit'||!sha(ref.object.sha))throw fail('Git Data 分支引用无效');
    const commit=await request('/git/commits/'+ref.object.sha);
    if(commit.sha!==ref.object.sha||!sha(commit.tree?.sha))throw fail('Git Data 提交索引无效');
    return {commit:ref.object.sha,tree:commit.tree.sha};
  }
  async function tree(id){
    if(treeCache.has(id))return treeCache.get(id);
    const value=await request('/git/trees/'+id);
    if(value.sha!==id||value.truncated||!Array.isArray(value.tree))throw fail('Git Data 目录索引不完整');
    const rows=new Map();
    for(const row of value.tree){if(typeof row.path!=='string'||rows.has(row.path)||!sha(row.sha))throw fail('Git Data 目录项无效');rows.set(row.path,row);}
    treeCache.set(id,rows);
    if(treeCache.size>256)treeCache.delete(treeCache.keys().next().value);
    return rows;
  }
  async function lookup(root,path){
    const parts=path.split('/');let id=root;
    for(let i=0;i<parts.length;i++){
      const row=(await tree(id)).get(parts[i]);if(!row)return null;
      if(i===parts.length-1){if(row.type!=='blob'||row.mode!=='100644')throw fail('不可变对象路径类型异常');return row.sha;}
      if(row.type!=='tree')throw fail('不可变对象目录类型异常');id=row.sha;
    }
    return null;
  }
  async function assertRoot(state){if(await lookup(state.tree,rootPath)!==expectedRootSha)throw fail('远端索引已变化，请重新比较');}
  let current=await head(true);
  if(!current)return null; // Only preflight absence permits Contents fallback.
  await assertRoot(current);
  let pending=new Map(),bytes=0,closed=false,tail=Promise.resolve();
  const metrics={batches:0,created:0,reused:0,cipherBytes:0};
  function serial(fn){const p=tail.then(fn);tail=p.catch(()=>{});return p;}
  function validate(path,text){if(typeof path!=='string'||!/^([a-z0-9-]+\/)+[a-f0-9]{64}\.enc$/.test(path)||typeof text!=='string'||Buffer.byteLength(text)>740000||!text.length)throw fail('批量对象路径或数据无效');}
  async function flush(){
    if(!pending.size)return;
    if((await check()).default_branch!==branch)throw fail('GitHub 默认分支已变化');
    current=await head();await assertRoot(current);
    const entries=[];
    for(const [path,row] of pending){
      const old=await lookup(current.tree,path);
      if(old&&old!==row.sha)throw fail('不可变加密对象冲突，拒绝覆盖');
      if(old===row.sha){metrics.reused++;continue;}
      entries.push({path,mode:'100644',type:'blob',content:row.text});
    }
    if(entries.length){
      const made=await request('/git/trees','POST',{base_tree:current.tree,tree:entries});
      if(!sha(made.sha))throw fail('Git Data 批量树创建失败');
      // Verify paths and blob identities against the immutable returned tree.
      for(const row of entries)if(await lookup(made.sha,row.path)!==pending.get(row.path).sha)throw fail('Git Data 批量对象校验失败');
      if(await lookup(made.sha,rootPath)!==expectedRootSha)throw fail('批量暂存不得修改根索引');
      const commit=await request('/git/commits','POST',{message:'Hanako Sync: stage encrypted objects',tree:made.sha,parents:[current.commit]});
      if(!sha(commit.sha)||commit.tree?.sha!==made.sha||!Array.isArray(commit.parents)||commit.parents.length!==1||commit.parents[0].sha!==current.commit)throw fail('Git Data 提交校验失败');
      if((await head()).commit!==current.commit)throw fail('远端分支已变化，请重新执行备份');
      try{
        const updated=await request(updatePath,'PATCH',{sha:commit.sha,force:false});
        if(updated.object?.sha!==commit.sha)throw fail('Git Data 分支更新未确认');
      }catch(e){
        // A response can be lost after the atomic non-force ref update.
        // Confirm the current branch actually contains this exact batch.
        const observed=await head();await assertRoot(observed);
        for(const row of entries)if(await lookup(observed.tree,row.path)!==pending.get(row.path).sha)throw e;
      }
      current=await head();await assertRoot(current);
      for(const row of entries)if(await lookup(current.tree,row.path)!==pending.get(row.path).sha)throw fail('Git Data 暂存回读校验失败');
      metrics.batches++;metrics.created+=entries.length;
      metrics.cipherBytes+=entries.reduce((n,x)=>n+Buffer.byteLength(x.content),0);
      onCommit({...metrics});
    }
    pending.clear();bytes=0;
  }
  return {
    put(path,text){return serial(async()=>{
      if(closed)throw fail('批量上传会话已关闭');validate(path,text);
      const id=blobHash(text),old=pending.get(path);
      if(old){if(old.sha!==id)throw fail('不可变加密对象冲突，拒绝覆盖');metrics.reused++;return false;}
      const existing=await lookup(current.tree,path);
      if(existing){if(existing!==id)throw fail('不可变加密对象冲突，拒绝覆盖');metrics.reused++;return false;}
      const size=Buffer.byteLength(JSON.stringify({path,mode:'100644',type:'blob',content:text}));
      if(pending.size&&(pending.size>=MAX_ITEMS||bytes+size>MAX_BYTES))await flush();
      pending.set(path,{sha:id,text});bytes+=size;
      if(pending.size>=MAX_ITEMS||bytes>=MAX_BYTES)await flush();
      return true;
    });},
    finish(){return serial(async()=>{if(closed)throw fail('批量上传会话已关闭');await flush();if((await check()).default_branch!==branch)throw fail('GitHub 默认分支已变化');current=await head();await assertRoot(current);closed=true;return {...metrics,branch};});},
    abort(){return serial(async()=>{closed=true;pending.clear();bytes=0;});},
  };
}
