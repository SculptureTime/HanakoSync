import {hana} from './assets/sdk.js';
import {createBridge} from './bridge.js';
import {createFeedback} from './feedback.js';
const bridge=createBridge(hana);
const $=id=>document.getElementById(id);
const feedback=createFeedback(document);
let remote=null,pulled=false,loaded=false,busy=false,timer,visibilityEpoch=0,connectionEdited=false,unloading=false;
const toast=(m,t='info')=>feedback.toast(m,t);
function maskPassword(){ $('password').type='password';$('toggle-password').setAttribute('aria-pressed','false');$('toggle-password').setAttribute('aria-label','显示同步密码');$('toggle-password').title='显示同步密码';$('eye-slash').setAttribute('hidden',''); }
function hide(){clearTimeout(timer);$('secret').textContent='';}
function updateButtons(){
  $('push').disabled=busy||!pulled||!loaded;
  $('reveal').disabled=busy||!$('restore').options.length;
}
function invalidate(){remote=null;pulled=false;hide();updateButtons();}
function clear(){
  visibilityEpoch++;invalidate();maskPassword();
  $('repo').value='';$('token').value='';$('password').value='';$('envelope').value='';
  $('restore').replaceChildren();$('diff').textContent='';updateButtons();
}
for(const id of ['repo','token','password'])$(id).addEventListener('input',()=>{connectionEdited=true;invalidate();});
$('envelope').addEventListener('input',()=>{hide();$('restore').replaceChildren();updateButtons();});
async function req(path,b={}){await ready;await bootstrap;return bridge.invoke(path,b);}
function inputs(){return {repo:$('repo').value.trim(),token:$('token').value,password:$('password').value};}
function keys(){return [...$('providers').querySelectorAll('input:checked')].map(x=>x.value);}
function show(s,d=[]){
  hide();
  $('diff').textContent='快照：'+s.createdAt+'\n'+s.providers.map(p=>p.id+' · '+p.models.length+' 个模型 · '+(p.hasKey?'有加密 Key':'无 Key')).join('\n')+'\n\n'+d.map(x=>x.id+'：'+x.state+'\n  本地 '+x.localModels.join(', ')+'\n  远端 '+x.remoteModels.join(', ')).join('\n');
  $('restore').replaceChildren(...s.providers.filter(p=>p.hasKey).map(p=>new Option(p.id,p.id)));updateButtons();
}
function bind(id,f){
  $(id).onclick=async()=>{
    if(busy)return;
    busy=true;
    const fields=[...document.querySelectorAll('input,textarea,select,main button')].filter(x=>x.id!=='hide');
    const old=fields.map(x=>x.disabled);
    fields.forEach(x=>x.disabled=true);
    $(id).setAttribute('aria-busy','true');
    try{await bootstrap;if(!unloading)await f();}
    catch(e){toast(e.message||'操作失败','danger');}
    finally{fields.forEach((x,i)=>x.disabled=old[i]);busy=false;$(id).removeAttribute('aria-busy');updateButtons();}
  };
}
bind('list',async()=>{
  const selected=new Set(keys());const r=await req('list');
  $('providers').replaceChildren(...r.snapshot.providers.map(p=>{
    const l=document.createElement('label'),i=document.createElement('input');i.type='checkbox';i.value=p.id;
    i.checked=selected.has(p.id);l.append(i,document.createTextNode(' '+p.id+'（'+p.models.length+' 个模型）'));return l;
  }));
  loaded=true;toast('已读取模型目录','success');
});
bind('export',async()=>{
  if(!loaded)throw Error('请先刷新模型目录');
  const epoch=visibilityEpoch;
  const r=await req('export',{password:inputs().password,includeKeys:keys()});
  if(epoch!==visibilityEpoch)return;
  $('envelope').value=r.envelope;show(r.snapshot);toast('加密快照已生成，可以复制密文保存','success');
});
bind('inspect',async()=>{
  const epoch=visibilityEpoch;
  const r=await req('inspect',{envelope:$('envelope').value,password:inputs().password});
  if(epoch!==visibilityEpoch)return;
  show(r.snapshot,r.diff);toast('密文验证成功','success');
});
bind('pull',async()=>{
  invalidate();const epoch=visibilityEpoch;const r=await req('pull',inputs());
  if(epoch!==visibilityEpoch)return;
  remote=r.sha;pulled=true;
  if(r.exists){$('envelope').value=r.envelope;show(r.snapshot,r.diff);}
  // Empty repository is a valid first-pull state. Preserve local encrypted backup and restore selection.
  toast(r.exists?'已拉取，请检查差异后再上传':'仓库无快照，可以首次上传','success');
  try{await req('connection.save',inputs());}catch(e){toast('拉取成功，但连接保存失败：'+e.message,'danger');}
});
bind('push',async()=>{
  if(!loaded)throw Error('先刷新模型目录');
  if(!pulled)throw Error('请先拉取并比较');
  const approved=await feedback.ask({title:remote===null?'首次上传加密快照':'更新远端加密快照',message:remote===null?'将当前模型目录和选中的 API Key 加密后上传到指定私有仓库。':'确认用当前模型目录替换远端快照？旧快照保留在 Git 历史中。',acceptLabel:'确认上传'});
  if(!approved){toast('已取消上传');return;}
  const expectedSha=remote;const payload={...inputs(),expectedSha,includeKeys:keys()};
  invalidate();toast('正在上传加密快照…');
  await req('push',payload);toast('上传成功，请重新拉取确认','success');
});
bind('reveal',async()=>{
  hide();const epoch=visibilityEpoch;
  const approved=await feedback.ask({title:'显示所选 API Key',message:'只在当前页面显示此供应商的凭据，30 秒后自动隐藏。请勿截图或分享明文。',acceptLabel:'确认显示'});
  if(!approved){toast('已取消显示');return;}
  if(epoch!==visibilityEpoch||document.hidden)return;
  const r=await req('reveal',{envelope:$('envelope').value,password:inputs().password,id:$('restore').value,confirm:true});
  if(epoch!==visibilityEpoch||document.hidden)return;
  $('secret').textContent='Base URL: '+r.credential.baseUrl+'\nAPI: '+r.credential.api+'\nKey: '+r.credential.apiKey;
  timer=setTimeout(hide,30000);toast('请手动恢复，30 秒后自动隐藏','success');
});
$('hide').onclick=()=>{visibilityEpoch++;feedback.cancelConfirmation();hide();};
bind('save-connection',async()=>{await req('connection.save',inputs());toast('连接信息已加密保存','success');});
bind('clear',async()=>{
  if(!await feedback.ask({title:'清除已保存连接',message:'删除本机保存的仓库、Token 和同步密码，并清空当前页面中的敏感信息。不会删除 GitHub 上的快照。',acceptLabel:'确认清除'}))return;
  await req('connection.clear');connectionEdited=true;clear();toast('已清除本机连接信息','success');
});
$('toggle-password').onclick=()=>{
  if(busy)return;
  const shown=$('password').type==='password';
  if(!shown){maskPassword();return;}
  $('password').type='text';$('toggle-password').setAttribute('aria-pressed','true');$('toggle-password').setAttribute('aria-label','隐藏同步密码');$('toggle-password').title='隐藏同步密码';$('eye-slash').removeAttribute('hidden');
};
window.addEventListener('pagehide',()=>{unloading=true;feedback.clear();clear();});
document.addEventListener('visibilitychange',()=>{if(document.hidden){visibilityEpoch++;feedback.cancelConfirmation();hide();maskPassword();}});
bind('diagnostics',async()=>{
  const r=await req('diagnostics');$('diagnostic-result').textContent=JSON.stringify(r.diagnostics,null,2);
  const failed=Object.values(r.diagnostics.checks).some(x=>!x.ok);
  toast(failed?'自检完成：部分宿主接口失败，请查看具体检查项':'自检完成：未读取凭据、未联网',failed?'danger':'success');
});
const ready=Promise.resolve().then(()=>hana.ready());
const bootstrap=ready.then(async()=>{
  const h=await bridge.health();if(unloading)return;toast('宿主已连接 · '+h.version,'success');
  try{
    const r=await bridge.invoke('connection.load');
    if(r.connection&&!connectionEdited&&!unloading){for(const id of ['repo','token','password'])$(id).value=r.connection[id];maskPassword();}
  }catch(e){if(!unloading)toast(e.message||'读取已保存连接失败','danger');}
}).catch(()=>{if(!unloading)toast('宿主路由连接失败，请检查扩展是否启用','danger');});
try{const theme=()=>{const t=hana.theme.getSnapshot();document.documentElement.style.colorScheme=t?.appearance==='dark'?'dark':'light';};theme();hana.theme.subscribe(theme);}catch{}
updateButtons();
