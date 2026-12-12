import {collect,seal,openSnapshot,summary,diff,SyncError} from './lib/core.js';
import {client} from './lib/github.js';
export const name='hanako-sync';
export async function apply(ctx){let busy=false;return await ctx.routes.register(app=>{function route(path,handler){app.post('/sync/'+path,async c=>{c.header?.('Cache-Control','no-store');if(busy)return c.json({ok:false,error:'已有操作正在进行'},409);busy=true;try{const body=await c.req.json();return c.json({ok:true,...await handler(body)});}catch(e){return c.json({ok:false,error:e instanceof SyncError?e.message:'操作失败，请检查宿主权限或版本'},400);}finally{busy=false;}});}
route('list',async()=>({snapshot:summary(await collect(ctx,[],{allowEmpty:true}))}));
route('export',async b=>{const s=await collect(ctx,b.includeKeys||[]);return {envelope:await seal(s,b.password),snapshot:summary(s)};});
route('inspect',async b=>{const s=await openSnapshot(b.envelope,b.password);return {snapshot:summary(s),diff:diff(await collect(ctx,[],{allowEmpty:true}),s)};});
route('pull',async b=>{const r=await client(b.repo,b.token).read();if(!r)return {exists:false,sha:null};const s=await openSnapshot(r.envelope,b.password);return {exists:true,sha:r.sha,envelope:r.envelope,snapshot:summary(s),diff:diff(await collect(ctx,[],{allowEmpty:true}),s)};});
route('push',async b=>{if(!Object.hasOwn(b,'expectedSha')||!(b.expectedSha===null||typeof b.expectedSha==='string'))throw new SyncError('必须先拉取远端');const s=await collect(ctx,b.includeKeys||[]);const gh=client(b.repo,b.token);const current=await gh.read();if((current?.sha||null)!==b.expectedSha)throw new SyncError('远端已变化，请重新拉取');if(current){const old=await openSnapshot(current.envelope,b.password);const next=new Map(s.providers.map(p=>[p.id,p]));for(const p of old.providers){if(p.apiKey&&!next.get(p.id)?.apiKey)throw new SyncError('本次会丢失远端已有凭据；请先恢复该供应商并勾选备份，或使用新的备份仓库');}}return await gh.write(await seal(s,b.password),b.expectedSha);});
// 明确的单供应商人工恢复；不自动写宿主，也不向模型工具暴露。
route('reveal',async b=>{if(b.confirm!==true)throw new SyncError('需明确确认显示凭据');const s=await openSnapshot(b.envelope,b.password);const p=s.providers.find(p=>p.id===b.id);if(!p?.apiKey)throw new SyncError('该供应商未备份 API Key');return {credential:{id:p.id,baseUrl:p.baseUrl,api:p.api,apiKey:p.apiKey}};});
});}
export default {name,apply};
