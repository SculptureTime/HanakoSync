export function createBridge(hana){
  async function request(path,init,label=path){
    const r=await hana.api.fetch(path,init);
    let j;try{j=await r.json();}catch{throw Error('宿主路由 '+label+' 请求失败（HTTP '+r.status+'，未返回有效 JSON）');}
    if(!r.ok||!j?.ok)throw Error(j?.app==='hanako-sync'&&typeof j.error==='string'?j.error:'宿主路由 '+label+' 请求失败（HTTP '+r.status+'）');
    return j;
  }
  return {health:()=>request('health',{method:'GET'}),invoke:(method,params={})=>request('rpc',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({method,params})},method)};
}
