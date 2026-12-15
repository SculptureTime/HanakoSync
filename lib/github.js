import {SyncError} from './core.js';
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
export function client(repo,token,fetcher){if(typeof fetcher!=='function')throw new SyncError('宿主未提供受控网络接口');repo=normalizeRepository(repo);if(typeof token!=='string'||token.length<15||token.length>1024||/\s/.test(token))throw new SyncError('GitHub Token 格式错误');const url='https://api.github.com/repos/'+repo.split('/').map(encodeURIComponent).join('/');const headers={Authorization:'Bearer '+token,Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28','Content-Type':'application/json'};async function req(suffix='',method='GET',body){let r;try{r=await fetcher(url+suffix,{method,headers,redirect:'error',timeoutMs:12000,maxResponseBytes:5242880,cacheTtlMs:0,...(body?{body:JSON.stringify(body)}:{})});}catch{throw new SyncError('GitHub 网络请求失败');}if(r.status===404)return {missing:true};if(r.status===409||r.status===422)throw new SyncError('远端版本冲突或仓库尚未初始化，请重新拉取');if(!r.ok)throw new SyncError('GitHub 请求失败（HTTP '+r.status+'）');try{return await r.json()}catch{throw new SyncError('GitHub 响应格式错误');}}
async function check(){const r=await req();if(r.missing)throw new SyncError('仓库不存在或 Token 无访问权限');if(r.private!==true)throw new SyncError('仅允许私有仓库');if(!r.default_branch)throw new SyncError('仓库须先初始化 README');return r;}
async function read(){await check();const r=await req('/contents/'+path);if(r.missing)return null;if(r.type!=='file'||r.encoding!=='base64'||typeof r.content!=='string'||typeof r.sha!=='string'||r.size>4200000)throw new SyncError('远端文件格式不支持');return {sha:r.sha,envelope:Buffer.from(r.content,'base64').toString('utf8')};}
async function write(envelope,expectedSha){await check();const current=await read();if((current?.sha||null)!==expectedSha)throw new SyncError('远端已变化，重新拉取比较后再上传');if(typeof envelope!=='string'||envelope.length>4200000)throw new SyncError('加密数据过大');const r=await req('/contents/'+path,'PUT',{message:'Hanako Sync: encrypted snapshot',content:Buffer.from(envelope).toString('base64'),...(expectedSha?{sha:expectedSha}:{})});if(r.missing||!r.content?.sha)throw new SyncError('上传未确认');return {sha:r.content.sha};}return {read,write};}
