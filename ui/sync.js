import {hana} from './assets/sdk.js';
import {createBridge} from './bridge.js';
import {createFeedback} from './feedback.js';

const bridge = createBridge(hana);
const $ = (id) => document.getElementById(id);
const feedback = createFeedback(document);

let remote = null;
let onlineEnvelope = null;
let onlineSnapshotId = null;
let onlineCredentialIds = [];
let sourceState = null;
let sourceRows = [];
let pulled = false;
let loaded = false;
let busy = false;
let timer;
let visibilityEpoch = 0;
let connectionEdited = false;
let unloading = false;
let recoveryBlocked = false;
let historySource=null,cloudHistoryPage=1,cloudHistoryMore=false;

const toast = (m, t = 'info') => feedback.toast(m, t);

function maskPassword() {
  $('password').type = 'password';
  $('toggle-password').setAttribute('aria-pressed', 'false');
  $('toggle-password').setAttribute('aria-label', '显示同步密码');
  $('toggle-password').title = '显示同步密码';
  $('eye-slash').setAttribute('hidden', '');
}

function hide() {
  clearTimeout(timer);
  $('secret').textContent = '';
}

// 空下拉框自动禁用并显示占位文本，避免点击后弹出空白小条
function setSelectOptions(el, opts, emptyText) {
  if (!opts.length) {
    el.replaceChildren(new Option(emptyText, ''));
    el.disabled = true;
    return;
  }
  el.replaceChildren(...opts);
  el.disabled = false;
}

function updateButtons() {
  $('sync').disabled = busy || recoveryBlocked || !loaded;
  for (const b of $('domains').querySelectorAll('.domain-expand')) {
    b.disabled = busy || !loaded;
  }
  $('push').disabled = busy || recoveryBlocked || !pulled || !loaded;
  $('restore').disabled = busy || !(onlineSnapshotId||onlineEnvelope) || !onlineCredentialIds.length;
  $('reveal').disabled = $('restore').disabled || !$('restore').value;
  const hasSelectedSource=sourceRows.some(g=>!g.disabled&&g.input.checked&&g.rows.some(x=>x.input.checked));
  $('auto-restore').disabled = busy || recoveryBlocked || !sourceState || !hasSelectedSource || $('restore-source').value === 'backup';
  $('export').disabled = busy || !sourceState || !hasSelectedSource || $('restore-source').value !== 'backup';
  $('source-all').disabled = $('source-none').disabled = busy || !sourceState;
  $('restore-backup').disabled = busy || !$('backup-list').value;
  if($('open-offline-history'))$('open-offline-history').disabled=busy||!$('offline-history-list').value;
  if($('open-cloud-history'))$('open-cloud-history').disabled=busy||!$('cloud-history-list').value;
  if($('cloud-history-prev'))$('cloud-history-prev').disabled=busy||cloudHistoryPage<=1;
  if($('cloud-history-next'))$('cloud-history-next').disabled=busy||!cloudHistoryMore;
}

function invalidate() {
  remote = null;
  onlineEnvelope = null;
  onlineSnapshotId = null;
  onlineCredentialIds = [];
  pulled = false;
  setSelectOptions($('restore'), [], '暂无可查看的供应商凭据');
  hide();
  updateButtons();
}

function clear() {
  visibilityEpoch++;
  invalidate();
  maskPassword();
  $('repo').value = '';
  $('token').value = '';
  $('password').value = '';
  if ($('restore-source').value === 'cloud') resetSource();
  setSelectOptions($('restore'), [], '暂无可查看的供应商凭据');
  $('diff').textContent = '';
  updateButtons();
}

function updateConnectionBanner() {
  const {repo, token, password} = inputs();
  const readyConn = Boolean(repo && token && password.length >= 16);
  const dot = $('conn-dot');
  const text = $('conn-summary');
  if (dot) {
    dot.dataset.ready = readyConn ? 'true' : 'false';
  }
  if (text) {
    text.textContent = repo
      ? (repo + (readyConn ? ' · 已就绪' : ' · 请补全 Token/密码'))
      : '尚未配置 GitHub 私有仓库';
  }
}

function switchTab(tabId) {
  for (const btn of document.querySelectorAll('.nav-tab')) {
    btn.setAttribute('aria-selected', String(btn.dataset.tab === tabId));
  }
  for (const id of ['sync', 'restore', 'history', 'settings']) {
    const panel = $('panel-' + id);
    if (panel) {
      panel.hidden = id !== tabId;
    }
  }
}

function switchSettingsSubtab(subId) {
  for (const btn of document.querySelectorAll('.sub-tab')) {
    btn.setAttribute('aria-selected', String(btn.dataset.subtab === subId));
  }
  for (const id of ['basic', 'advanced']) {
    const panel = $('subpanel-' + id);
    if (panel) {
      panel.hidden = id !== subId;
    }
  }
}

for (const btn of document.querySelectorAll('.nav-tab')) {
  btn.addEventListener('click', () => {switchTab(btn.dataset.tab);if(btn.dataset.tab==='history')refreshBackupsList().catch(e=>toast(e.message,'danger'));});
}
for (const btn of document.querySelectorAll('.sub-tab')) {
  btn.addEventListener('click', () => switchSettingsSubtab(btn.dataset.subtab));
}
if ($('goto-settings')) {
  $('goto-settings').addEventListener('click', () => {
    switchTab('settings');
    switchSettingsSubtab('basic');
  });
}

for (const id of ['repo', 'token', 'password']) {
  $(id).addEventListener('input', () => {
    connectionEdited = true;
    updateConnectionBanner();
    invalidate();
    if ($('restore-source').value === 'cloud') {historySource=null;resetSource();}
    setSelectOptions($('cloud-history-list'),[],'请重新读取历史');cloudHistoryPage=1;cloudHistoryMore=false;updateButtons();
  });
}
updateConnectionBanner();

$('envelope').addEventListener('input', () => {
  if ($('restore-source').value === 'offline') {historySource=null;resetSource();}
});
$('offline-package-file').addEventListener('change',()=>{if($('restore-source').value==='offline'){historySource=null;resetSource();}});
$('offline-password').addEventListener('input', () => {
  if ($('restore-source').value !== 'cloud') resetSource();
});
function resetSource() {
  document.getElementById('package-recovery')?.remove();
  sourceState=null; sourceRows=[];
  $('source-inventory').replaceChildren();
  $('source-inventory').append(Object.assign(document.createElement('p'),{className:'note',textContent:'先读取数据，再选择具体项目。'}));
  $('restore-result').textContent='';
  updateButtons();
}
function updateSourceUi() {
  const mode=$('restore-source').value;
  $('offline-fields').hidden=mode==='cloud';
  $('offline-file-row').hidden=mode!=='offline';
  $('restore-options').hidden=mode==='backup';
  $('auto-restore').hidden=mode==='backup';
  $('export').hidden=mode!=='backup';
  $('source-load').textContent=mode==='cloud'?'读取 GitHub 备份':mode==='offline'?'检查离线密文':'读取本地数据';
  $('source-inventory-title').textContent=mode==='backup'?'备份范围':'恢复范围';
  $('source-note').textContent=mode==='cloud'?'使用 GitHub 连接单向恢复，不修改云端快照。':mode==='offline'?'仅使用填写的密文和离线密码，不访问 GitHub。':'只读取本地并生成密文，不访问 GitHub。';
  resetSource();
}
$('restore-source').addEventListener('change',()=>{historySource=null;updateSourceUi();});
function renderPackageRecovery(r){
  document.getElementById('package-recovery')?.remove();
  if(!r.packages?.length)return;
  const box=node('details','domain-card package-recovery');box.id='package-recovery';
  const pending=r.packages.filter(x=>!x.installed).length;
  box.append(node('summary','package-heading','安装包 · '+r.packages.length+' 项，待安装 '+pending+' 项'));
  const list=node('div','package-list');box.append(list);
  const draw=items=>{
    list.replaceChildren();
    for(const x of items){
      const p=x.package,row=node('div','package-row');
      const title=node('div','package-title');title.append(node('strong','',(x.domain==='roles'?'角色 · ':'')+x.id),node('span','note',(x.version||'未知版本')+' · '+(x.installed?'已安装同版本':'待手动安装')));row.append(title);
      if(p.stale)row.append(node('p','note','上次备份保留，本次未能重新验证'));
      if(p.mode==='link'){
        const a=document.createElement('a');a.href=p.url;a.target='_blank';a.rel='noopener noreferrer';a.textContent='下载安装包';a.title='SHA256: '+p.sha256;row.append(a);
      }else if(p.mode==='archive'||p.mode==='directory'){
        row.append(action(p.mode==='directory'?'导出 ZIP（待验证）':'导出安装包',async()=>{
          if(!r.packageSourceId)return toast('请先重新读取备份','warning');
          try{
            if(p.stream){
              const exported=await req('packages.export',{packageSourceId:r.packageSourceId,id:x.id,domain:x.domain});
              row.append(node('p','note','安装包已校验并保存：'+exported.path));
              toast('安装包已保存，请在宿主手动安装','success');return;
            }
            const parts=[];let offset=0;
            while(offset<p.size){
              const chunk=await req('packages.chunk',{packageSourceId:r.packageSourceId,id:x.id,domain:x.domain,offset});
              if(chunk.size!==p.size)throw Error('安装包大小不一致');
              const bytes=Uint8Array.from(atob(chunk.data),c=>c.charCodeAt(0));
              if(!bytes.length||bytes.length!==Math.min(256*1024,p.size-offset))throw Error('安装包分片异常');
              parts.push(bytes);offset+=bytes.length;
            }
            const url=URL.createObjectURL(new Blob(parts,{type:'application/zip'}));
            const a=document.createElement('a');a.href=url;a.download=p.name;document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),30000);
            toast('已发起安装包导出，请使用 Hanako 手动安装','success');
          }catch(e){toast(e.message,'danger');}
        }));
      }else row.append(node('p','note','没有可用安装包，请从原市场或原作者手动获取'));
      list.append(row);
    }
  };
  draw(r.packages);
  if(r.packageSourceId)box.append(action('重新检测安装状态',async()=>{
    try{const next=await req('packages.recheck',{packageSourceId:r.packageSourceId});draw(next.packages);box.querySelector('summary').textContent='安装包 · '+next.packages.length+' 项，待安装 '+next.packages.filter(x=>!x.installed).length+' 项';toast('安装状态已刷新；请点击确认恢复配置','success');}catch(e){toast(e.message,'danger');}
  }));
  $('source-inventory').after(box);
}
function packageVolumeNote(volume){
  if(!volume||(!volume.packages&&!volume.links&&!volume.missing))return '';
  const mb=n=>(n/1024/1024).toFixed(2)+' MiB';
  return '；安装包实际体积 '+mb(volume.size)+'，预计新增密文最多 '+mb(volume.newBytes)+'（上传时核对远端已有分片并去重），链接 '+volume.links+' 项，缺失 '+volume.missing+' 项'+(volume.large?'。备份体积较大，确认后仍可继续，请确保磁盘及 GitHub 仓库空间充足。':'');
}
async function importOfflineFile(file,password){
  const reader=file.stream().getReader(),decoder=new TextDecoder();
  let pending='',lineNo=0,envelope='',importId=null;
  async function consume(line){
    lineNo++;
    if(lineNo===1){if(line!=='HANAKOSYNC-INDEXED-4')throw Error('不支持旧版离线文件，请重新备份');return;}
    if(lineNo===2){
      const root=JSON.parse(line);
      importId=(await req('packages.offline.start',{root,password})).importId;return;
    }
    if(!line)return;
    if(!importId||line.length>800000)throw Error('离线文件分片格式错误');
    await req('packages.offline.put',{importId,record:JSON.parse(line)});
  }
  try{
    for(;;){
      const {value,done}=await reader.read();pending+=decoder.decode(value||new Uint8Array(),{stream:!done});
      for(let n;(n=pending.indexOf('\n'))>=0;){const line=pending.slice(0,n);pending=pending.slice(n+1);await consume(line);}
      if(done)break;
      if(pending.length>800000)throw Error('离线文件分片过大或损坏');
    }
    if(pending)await consume(pending);
    if(!importId)throw Error('离线文件不完整');
    envelope=(await req('packages.offline.finish',{importId})).envelope;return envelope;
  }catch(e){if(importId)await req('packages.offline.abort',{importId}).catch(()=>{});await reader.cancel().catch(()=>{});throw e;}finally{reader.releaseLock();}
}
function renderSourceInventory(r) {
  const labels={providers:'供应商与模型',agents:'助手',roles:'角色',settings:'全局设置 / MCP',skills:'Skills 脚本',extensions:'扩展及安装包',schedules:'定时任务',workspaces:'工作区规则',sessions:'聊天记录'};
  const root=$('source-inventory');root.replaceChildren();sourceRows=[];
  const isBackup=$('restore-source').value==='backup';
  const check=(label,disabled=false)=>{
    const row=node('label','detail-item'),input=node('input');
    input.type='checkbox';input.checked=!disabled;input.disabled=disabled;
    row.append(input,node('span','',label));return {row,input};
  };
  for(const d of domainIds){
    const entries=r.inventory?.[d]||[],status=r.snapshot?.domainStatus?.[d];
    if(!entries.length)continue;
    const cap=r.host?.domainCapabilities?.[d];
    const disabled=(!isBackup&&cap?.write===false&&!cap?.restoreWrite)||['failed','denied','unsupported','excluded'].includes(status);
    // Match the sync page. Do not nest a checkbox/label inside a native
    // summary: clicking the label or disclosure marker can conflict in WebView.
    const card=node('div','domain-card'),head=node('div','domain-row');
    const group=check(labels[d],disabled);
    const count=node('span','domain-count',entries.length+' 项'+(disabled?' · 不可自动恢复':status==='partial'?'（部分）':''));
    const toggle=node('button','domain-expand source-expand','展开');
    toggle.type='button';toggle.setAttribute('aria-expanded','false');
    const body=node('div','domain-detail');body.hidden=true;
    const list=node('div','detail-scroll');body.append(list);
    toggle.onclick=()=>{
      body.hidden=!body.hidden;toggle.textContent=body.hidden?'展开':'收起';
      toggle.setAttribute('aria-expanded',String(!body.hidden));
    };
    head.append(group.row,count,toggle);card.append(head,body);
    const rows=[];
    if(d==='schedules'&&!isBackup)body.append(node('p','domain-note','支持自动恢复所选任务定义；新建或修改的任务默认禁用，恢复后可在 Hanako 查看。'));
    for(const item of entries){
      const entity=check(item.label||item.id,disabled);
      list.append(entity.row);
      if(d==='workspaces'&&!isBackup){
        const button=node('button','','恢复到本机映射');button.type='button';
        button.onclick=async()=>{
          if(busy||!sourceState)return;
          button.disabled=true;
          try{
            const password=sourceState.mode==='offline'?$('offline-password').value:$('password').value;
            const p=await req('workspace.restorePreview',{envelope:sourceState.envelope,password,id:item.id});
            if(p.skipped.length){toast(p.skipped[0].reason,'danger');return;}
            if(!p.files.length){toast('规则无需更新','success');return;}
            if(!await feedback.ask({title:'恢复工作区规则',message:p.files.join('、'),acceptLabel:'恢复'}))return;
            const r=await req('workspace.restoreCommit',{planId:p.planId});toast('已恢复 '+r.written+' 个规则文件','success');
          }catch(e){toast(e.message,'danger');}finally{button.disabled=false;}
        };list.append(button);
      }
      if(d==='schedules'&&!isBackup){
        const detail=node('button','', '查看任务定义');
        detail.type='button';
        const output=node('textarea','');output.readOnly=true;output.rows=8;output.hidden=true;output.style.width='100%';
        detail.onclick=async()=>{
          if(!output.hidden){output.hidden=true;output.value='';detail.textContent='查看任务定义';return;}
          if(busy||!sourceState)return;
          detail.disabled=true;
          const source=sourceState;
          try{
            const password=source.mode==='offline'?$('offline-password').value:$('password').value;
            const result=await req('restore.scheduleDefinition',{envelope:source.envelope,password,id:item.id});
            if(sourceState!==source)return;
            output.value=JSON.stringify(result,null,2);output.hidden=false;detail.textContent='隐藏任务定义';
          }catch(e){toast(e.message||'读取任务定义失败','error');}finally{detail.disabled=false;}
        };
        list.append(detail,output);
      }
      const rec={id:item.id,input:entity.input,models:[],mediaModels:[],key:null,archiveDays:item.archiveDays||[]};
      if(d==='sessions'&&item.archiveDays?.length)list.append(node('p','domain-note',item.archiveDays[0]+' — '+item.archiveDays.at(-1)));
      if(d==='providers'){
        const child=node('div','provider-models');
        if(item.hasKey&&!item.isOAuth){const k=check('同步 API Key',disabled);rec.key=k.input;child.append(k.row);}
        for(const id of item.models||[]){const m=check(id,disabled);rec.models.push({id,input:m.input});child.append(m.row);}
        for(const row of item.mediaModels||[]){const m=check((mediaLabels[row.kind]||row.kind)+' · '+row.id,disabled);rec.mediaModels.push({...row,input:m.input});child.append(m.row);}
        if(item.mediaModelCount>(item.mediaModels||[]).length)child.append(node('p','domain-note','旧目录未列出媒体模型名称，默认随供应商恢复。'));
        list.append(child);
      }
      entity.input.onchange=()=>{
        for(const m of [...rec.models,...rec.mediaModels])m.input.checked=entity.input.checked;
        if(rec.key)rec.key.checked=entity.input.checked;
        group.input.checked=rows.some(x=>x.input.checked);
        updateButtons();
      };
      for(const m of [...rec.models.map(x=>x.input),...rec.mediaModels.map(x=>x.input),...(rec.key?[rec.key]:[])])m.onchange=()=>{
        if(m.checked){entity.input.checked=true;group.input.checked=true;}
        updateButtons();
      };
      rows.push(rec);
    }
    if(d==='sessions'&&!isBackup&&!disabled&&rows.some(x=>x.archiveDays.length)){
      const date=node('input','');date.type='date';
      const filter=node('button','','按日期选择完整会话');filter.type='button';
      filter.onclick=()=>{if(!date.value)return;for(const x of rows)x.input.checked=x.archiveDays.includes(date.value);group.input.checked=rows.some(x=>x.input.checked);updateButtons();};
      body.prepend(date,filter);
    }
    group.input.onchange=()=>{
      for(const x of rows){x.input.checked=group.input.checked;for(const m of [...x.models,...x.mediaModels])m.input.checked=group.input.checked;if(x.key)x.key.checked=group.input.checked;}
      updateButtons();
    };
    root.append(card);sourceRows.push({domain:d,input:group.input,rows,disabled});
  }
  if(!sourceRows.length)root.append(node('p','note','当前备份没有可列出的数据，请检查备份来源或重新生成备份。'));
  else if(sourceRows.every(x=>x.disabled))root.append(node('p','note','当前备份中的项目暂不支持恢复。'));
  updateButtons();
}
function sourceSelection(){
  const domains=[],items=Object.fromEntries(domainIds.map(d=>[d,[]])),models=[],mediaModels=[],keys=[],includeKeys=[];
  for(const g of sourceRows){
    if(g.disabled||!g.input.checked)continue;
    if(!g.rows.some(x=>x.input.checked))continue;
    domains.push(g.domain);
    for(const x of g.rows){
      if(!x.input.checked)items[g.domain].push(x.id);
      if(g.domain==='settings'&&x.id==='mcp-credentials.json'&&x.input.checked)includeKeys.push('@mcp-api-keys');
      if(g.domain==='providers'){
        for(const m of x.models)if(!x.input.checked||!m.input.checked)models.push([x.id,m.id]);
        for(const m of x.mediaModels)if(!x.input.checked||!m.input.checked)mediaModels.push([x.id,m.kind,m.id]);
        if(x.input.checked&&x.key?.checked)includeKeys.push(x.id);
        else keys.push(x.id);
      }
    }
  }
  return {domains,includeKeys,selection:{items,models,mediaModels,keys}};
}
function sourceBulk(on){
  if(busy)return;
  for(const g of sourceRows){if(g.disabled)continue;g.input.checked=on;g.input.onchange();}
}
$('source-all').onclick=()=>sourceBulk(true);
$('source-none').onclick=()=>sourceBulk(false);

function syncRestoreModeUi() {
  $('restore-priority-wrap').hidden = $('restore-mode').value !== 'merge';
  $('restore-priority').value = '';
  updateButtons();
}
$('restore-mode').addEventListener('change', syncRestoreModeUi);
syncRestoreModeUi();

async function req(path, b = {}) {
  await ready;
  await bootstrap;
  return bridge.invoke(path, b);
}

function inputs() {
  return {repo: $('repo').value.trim(), token: $('token').value, password: $('password').value};
}

const domainIds = ['providers','agents','roles','settings','extensions','skills','schedules','workspaces','sessions'];
let inventory = null;
let inventoryStatus = {};
let inventoryCaps = {};
let inventoryDiagnostics = {};
const excludedItems = Object.fromEntries(domainIds.map(d => [d,new Set()]));
const excludedModels = new Set(),excludedMediaModels=new Set();
const mediaLabels={image_generation:'图片生成',video_generation:'视频生成',speech_generation:'语音生成',speech_recognition:'语音识别'};
const mediaKey=(p,m)=>JSON.stringify([p,m.kind,m.id]);
const excludedKeys = new Set();
const expandedProviders = new Set();
const modelKey = (p,m) => JSON.stringify([p,m]);
const cardFor = d => $('domains').querySelector('[data-domain="'+d+'"]');
const domainBox = d => cardFor(d).querySelector('.domain-row input');
const entries = d => inventory?.[d] || [];
const domainEnabled = d => domainBox(d).checked;
function selectedDomains() { return domainIds.filter(domainEnabled); }
function keys() {
  const ids=domainEnabled('providers') ? entries('providers').filter(p => !excludedItems.providers.has(p.id) && !p.isOAuth && p.hasKey && !excludedKeys.has(p.id)).map(p => p.id) : [];
  if(domainEnabled('settings')&&entries('settings').some(x=>x.id==='mcp-credentials.json')&&!excludedItems.settings.has('mcp-credentials.json'))ids.push('@mcp-api-keys');
  return ids;
}
function selection() {
  return {items:Object.fromEntries(domainIds.map(d=>[d,[...excludedItems[d]]])),models:[...excludedModels].map(s=>JSON.parse(s)),mediaModels:[...excludedMediaModels].map(s=>JSON.parse(s)),keys:[...excludedKeys]};
}
function node(tag,cls,text) {
  const e=document.createElement(tag); if(cls)e.className=cls;if(text!==undefined)e.textContent=text;return e;
}
function checkItem(label,checked,change,disabled=false) {
  const l=node('label','detail-item'),i=document.createElement('input');
  i.type='checkbox';i.checked=checked;i.disabled=disabled;i.onchange=()=>{if(!busy)change(i.checked);};
  l.append(i,node('span','',label));return l;
}
function action(label,fn) {const b=node('button','',label);b.type='button';b.onclick=()=>{if(!busy)fn();};return b;}
function setProvider(p,on){
  if(on){excludedItems.providers.delete(p.id);excludedKeys.delete(p.id);for(const id of p.models||[])excludedModels.delete(modelKey(p.id,id));for(const m of p.mediaModels||[])excludedMediaModels.delete(mediaKey(p.id,m));}
  else{excludedItems.providers.add(p.id);if(!p.isOAuth)excludedKeys.add(p.id);for(const id of p.models||[])excludedModels.add(modelKey(p.id,id));for(const m of p.mediaModels||[])excludedMediaModels.add(mediaKey(p.id,m));}
}
function setDomainItems(d,on) {
  excludedItems[d].clear();
  if(d==='providers'){excludedModels.clear();excludedMediaModels.clear();excludedKeys.clear();}
  if(!on) for(const x of entries(d)) {if(d==='providers')setProvider(x,false);else excludedItems[d].add(x.id);}
  domainBox(d).checked=on;domainBox(d).indeterminate=false;
}
function updateCounts() {
  for(const d of domainIds){
    const box=domainBox(d),card=cardFor(d),all=entries(d);
    if(inventory && all.length && all.every(x=>excludedItems[d].has(x.id)))box.checked=false;
    const on=box.checked;
    const selected=on?all.filter(x=>!excludedItems[d].has(x.id)):[];
    const some=selected.length<all.length || (d==='providers' && selected.some(p=>(p.models||[]).some(id=>excludedModels.has(modelKey(p.id,id)))||(p.mediaModels||[]).some(m=>excludedMediaModels.has(mediaKey(p.id,m)))||(!p.isOAuth&&excludedKeys.has(p.id))));
    box.indeterminate=on&&some;
    const count=(n,total)=>n===total?String(total):n+'/'+total;
    let label='—';
    if(inventory) {
      if(d==='providers'){
        const total=all.reduce((n,p)=>n+(p.models||[]).length,0);
        const chosen=selected.reduce((n,p)=>n+(p.models||[]).filter(id=>!excludedModels.has(modelKey(p.id,id))).length,0);
        const mediaTotal=all.reduce((n,p)=>n+(p.mediaModelCount||0),0),mediaChosen=selected.reduce((n,p)=>n+(p.mediaModelCount||0)-(p.mediaModels||[]).filter(m=>excludedMediaModels.has(mediaKey(p.id,m))).length,0);
        label=count(selected.length,all.length)+' 家 · '+count(chosen,total)+' 模型'+(mediaTotal?' · '+count(mediaChosen,mediaTotal)+' 媒体':'');
      }else label=count(selected.length,all.length)+' 项';
      const st=inventoryStatus[d];
      if(d==='roles'&&st==='unsupported')label='角色库未验证';
      else if(['failed','denied','unsupported'].includes(st))label='不可读取';
      else if(st==='partial'&&d!=='sessions')label+='（部分）';
      if(!['failed','denied','unsupported','excluded'].includes(st)&&inventoryCaps[d]?.write===false)label+=inventoryCaps[d]?.restoreWrite?' · 可恢复':' · 仅备份';
    }
    card.querySelector('.domain-count').textContent=label;
  }
  $('selection-hint').textContent=inventory?selectedDomains().length+'/'+domainIds.length+' 类已选':'刷新后查看详情';
}
/* [legacy] 每个子域内重复的全选/取消全选工具栏（保留注释方便回退；现在直接勾选分类或供应商复选框即可一键全选/取消）
function detailToolbar(d,body,render) {
  const bar=node('div','detail-toolbar');
  bar.append(action('全选',()=>{setDomainItems(d,true);render();updateCounts();}),action('取消全选',()=>{setDomainItems(d,false);render();updateCounts();}));
  body.append(bar);return bar;
}
*/
function renderProviders(body) {
  body.replaceChildren();
  // detailToolbar('providers',body,()=>renderProviders(body)); // [legacy] 移除重复全选按钮
  const list=node('div','detail-scroll');
  for(const p of entries('providers')){
    const wrap=node('div','provider-entry'),row=node('div','provider-line'),models=node('div','provider-models');
    models.hidden=!expandedProviders.has(p.id);
    const selected=domainEnabled('providers')&&!excludedItems.providers.has(p.id);
    const label=checkItem(p.label,selected,on=>{
      if(on)domainBox('providers').checked=true;
      setProvider(p,on);updateCounts();renderProviders(body);
    });
    const n=(p.models||[]).filter(id=>selected&&!excludedModels.has(modelKey(p.id,id))).length;
    const stat=node('span','provider-meta',n+'/'+(p.models||[]).length+' 模型');
    const expand=action(models.hidden?'展开':'收起',()=>{models.hidden=!models.hidden;if(models.hidden)expandedProviders.delete(p.id);else expandedProviders.add(p.id);expand.textContent=models.hidden?'展开':'收起';expand.setAttribute('aria-expanded',String(!models.hidden));});
    expand.setAttribute('aria-expanded',String(!models.hidden));
    if (p.isOAuth) {
      row.append(label,stat,expand);
    } else {
      const keyPill=node('label','provider-key-pill');
      const keyBox=document.createElement('input');
      keyBox.type='checkbox';
      keyBox.checked=selected&&!excludedKeys.has(p.id);
      keyBox.onchange=()=>{
        if(busy){return;}
        if(keyBox.checked){domainBox('providers').checked=true;excludedItems.providers.delete(p.id);excludedKeys.delete(p.id);}
        else{excludedKeys.add(p.id);}
        updateCounts();
        renderProviders(body);
      };
      keyPill.title=p.hasKey?'同步 API Key':'同步 API Key（本地未配置）';
      keyPill.append(keyBox,node('span','',p.hasKey?'同步 API Key':'Key(空)'));
      row.append(label,keyPill,stat,expand);
    }
    wrap.append(row);
    if(p.isOAuth){
      models.append(node('p','domain-note','OAuth 登录凭据不迁移'));
    }
    /* [legacy] 供应商内部重复的“全选模型/取消全选模型”按钮（保留注释方便回退；直接勾选供应商即可全选/取消全部模型）
    const tools=node('div','detail-toolbar');
    const bulk=on=>{if(on){domainBox('providers').checked=true;excludedItems.providers.delete(p.id);}for(const id of p.models||[]){if(on)excludedModels.delete(modelKey(p.id,id));else excludedModels.add(modelKey(p.id,id));}updateCounts();renderProviders(body);};
    tools.append(action('全选模型',()=>bulk(true)),action('取消全选模型',()=>bulk(false)));models.append(tools);
    */
    for(const id of p.models||[]){
      models.append(checkItem(id,selected&&!excludedModels.has(modelKey(p.id,id)),on=>{if(on){domainBox('providers').checked=true;excludedItems.providers.delete(p.id);excludedModels.delete(modelKey(p.id,id));}else excludedModels.add(modelKey(p.id,id));updateCounts();renderProviders(body);}));
    }
    for(const m of p.mediaModels||[]){const key=mediaKey(p.id,m);models.append(checkItem((mediaLabels[m.kind]||m.kind)+' · '+m.id,selected&&!excludedMediaModels.has(key),on=>{if(on){domainBox('providers').checked=true;excludedItems.providers.delete(p.id);excludedMediaModels.delete(key);}else excludedMediaModels.add(key);updateCounts();renderProviders(body);}));}
    wrap.append(models);list.append(wrap);
  }
  if(!entries('providers').length){list.append(node('p','domain-note','暂无可读取项目'));}
  body.append(list);
}
function renderDomain(d) {
  const body=cardFor(d).querySelector('.domain-detail');
  if(d==='providers'){renderProviders(body);return;}
  body.replaceChildren();
  // detailToolbar(d,body,()=>renderDomain(d)); // [legacy] 移除重复全选按钮
  if(inventoryCaps[d]?.write===false){body.append(node('p','domain-note',inventoryCaps[d]?.restoreWrite?'支持在恢复页写回；扩展和角色需先安装。':'当前仅支持备份，不支持自动恢复'));}
  const diagnostic=inventoryDiagnostics[d];
  if(diagnostic?.warnings?.length&&['partial','unsupported','failed','denied'].includes(inventoryStatus[d])){
    const info=node('details','domain-note');info.append(node('summary','','查看未完整读取的原因'));for(const msg of diagnostic.warnings)info.append(node('p','',msg));body.append(info);
  }
  if(d==='settings'&&diagnostic?.mcpStatus==='unsupported')body.append(node('p','domain-note','MCP 配置封存或格式未验证，未读取；原有备份保留。'));
  if(d==='sessions'){body.append(node('p','domain-note','这里只展示会话名称，同步时读取正文'));}
  if(d==='extensions'){
    const detail=node('div','domain-note'),btn=action('查看远端安装差异',async()=>{
      btn.disabled=true;detail.replaceChildren(node('p','','正在读取远端清单…'));
      try{
        const r=await req('extensions.plan',{...inputs(),selection:selection()});
        const status={complete:'完整',partial:'不完整',failed:'读取失败',unsupported:'不可读取',excluded:'未备份',denied:'权限不足'};
        detail.replaceChildren(node('p','','本地：'+(status[r.localStatus]||'未知')+' · 远端：'+(status[r.remoteStatus]||'未知')));
        if(!r.complete){detail.append(node('p','','清单不完整或不可读取，无法确认缺失项目'));return;}
        const labels={install:'待安装',version:'版本不同',enabled:'启用状态不同',source:'市场来源不同',review:'安装类型/范围不同','local-only':'仅本地'};
        for(const x of r.items||[]){
          detail.append(node('p','',(labels[x.action]||x.action)+(x.sourceChanged&&x.action!=='source'?'（来源同时变化）':'')+'：'+x.id+'（'+(x.local||'无')+' → '+(x.remote||'无')+'）'));
          if(x.source){const value=typeof x.source==='string'?x.source:Object.values(x.source).join(' · ');detail.append(node('p','','来源：'+value));}
        }
        if(!r.items?.length)detail.append(node('p','','没有发现安装清单差异'));
      }catch(e){detail.replaceChildren(node('p','','读取失败：'+e.message));toast(e.message,'error');}
      finally{btn.disabled=false;}
    });
    body.append(btn,detail);
  }
  const list=node('div','detail-scroll');
  if(entries(d).length>30){
    const search=node('input','detail-search');search.type='search';search.placeholder='搜索项目';search.oninput=()=>{const q=search.value.toLowerCase();for(const e of list.children)e.hidden=!e.textContent.toLowerCase().includes(q);};body.append(search);
  }
  for(const x of entries(d)){list.append(checkItem(x.label,domainEnabled(d)&&!excludedItems[d].has(x.id),on=>{if(on){domainBox(d).checked=true;excludedItems[d].delete(x.id);}else excludedItems[d].add(x.id);updateCounts();}));}
  if(!entries(d).length){list.append(node('p','domain-note','暂无可读取项目'));}
  body.append(list);
}
function redrawOpen(){updateCounts();for(const d of domainIds)if(!cardFor(d).querySelector('.domain-detail').hidden)renderDomain(d);}
for(const d of domainIds){
  const card=cardFor(d),box=domainBox(d),toggle=card.querySelector('.domain-expand'),body=card.querySelector('.domain-detail');
  box.onchange=()=>{if(busy)return;setDomainItems(d,box.checked);redrawOpen();};
  toggle.onclick=()=>{if(busy||!inventory)return;body.hidden=!body.hidden;toggle.textContent=body.hidden?'展开':'收起';toggle.setAttribute('aria-expanded',String(!body.hidden));if(!body.hidden)renderDomain(d);};
}
$('select-all').onclick=()=>{if(busy)return;for(const d of domainIds)setDomainItems(d,true);redrawOpen();};
$('select-none').onclick=()=>{if(busy)return;for(const d of domainIds)setDomainItems(d,false);redrawOpen();};
function setInventory(r){
  inventory=r.inventory||{};inventoryStatus=r.snapshot?.domainStatus||{};inventoryCaps=r.host?.domainCapabilities||{};inventoryDiagnostics=r.snapshot?.domainDiagnostics||{};
  for(const d of domainIds)if(!domainEnabled(d))setDomainItems(d,false);
  redrawOpen();
}

function formatDomains(d) {
  if (!d) {
    return '';
  }
  return '数据域：供应商 ' + d.providers + ' · 模型 ' + d.models + ' · 助手 ' + d.agents + ' · 角色 ' + d.roles + ' · 设置 ' + d.settings + ' · Skills ' + d.skills + ' · 扩展 ' + d.extensions + ' · 定时任务 ' + (d.schedules||0) + ' · 工作区 ' + (d.workspaces||0) + ' · 聊天 ' + d.sessions;
}

function formatDomainDiff(dd) {
  if (!dd) {
    return '';
  }
  const labels = {agents: '助手', roles: '角色', settings: '全局设置', skills: 'Skills', extensions: '扩展', schedules: '定时任务', workspaces:'工作区规则', sessions: '聊天记录'};
  return Object.entries(labels).map(([k, label]) => {
    const x = dd[k];
    if (!x) {
      return '';
    }
    return label + '：本地 ' + x.localCount + ' / 远端 ' + x.remoteCount + '（仅本地 ' + x.localOnly + '，仅远端 ' + x.remoteOnly + '，差异 ' + x.changed + '）';
  }).filter(Boolean).join('\n');
}

function show(s, d = [], dd = null, extra = '', credentials = null) {
  hide();
  const lines = [
    '快照 v' + (s.version || 1) + '：' + s.createdAt,
    formatDomains(s.domains),
    ...s.providers.map((p) => p.id + ' · ' + p.models.length + ' 个模型（' + (p.paramCount || 0) + ' 项参数）· ' + (p.hasKey ? '有加密 Key' : '无 Key')),
  ];
  if (d.length > 0) {
    lines.push('', ...d.map((x) => x.id + '：' + x.state + '\n  本地 ' + x.localModels.join(', ') + '\n  远端 ' + x.remoteModels.join(', ')));
  }
  const ddText = formatDomainDiff(dd);
  if (ddText) {
    lines.push('', ddText);
  }
  if (extra) {
    lines.push('', extra);
  }
  $('diff').textContent = lines.filter((x) => x !== undefined).join('\n');
  const selected=$('restore').value;
  onlineCredentialIds=[...new Set((credentials??s.providers.filter(p=>p.hasKey&&!p.isOAuth)).map(p=>p.id))];
  setSelectOptions($('restore'),onlineCredentialIds.map(id=>new Option(id,id)),'暂无可查看的供应商凭据');
  if(onlineCredentialIds.includes(selected))$('restore').value=selected;
  updateButtons();
}

// 冲突与变更确认弹窗：支持逐项选择保留本地/采用云端/跳过；纯覆盖模式仅展示准确差异清单，避免选项与执行不一致
function askPlanConfirmation({title, subtitle, counts, items, acceptLabel = '确认执行', readOnlyChoices = false, sourceLabel = '云端'}) {
  return new Promise((resolve) => {
    const backdrop = $('plan-backdrop');
    const listEl = $('plan-list');
    const decisions = {};
    for (const item of items) {
      decisions[item.id] = item.defaultChoice || 'local';
    }

    $('plan-title').textContent = title;
    $('plan-subtitle').textContent = subtitle;
    $('kpi-add').textContent = String(counts?.added || 0);
    $('kpi-mod').textContent = String(counts?.modified || 0);
    $('kpi-del').textContent = String(counts?.deleted || 0);
    $('kpi-conf').textContent = String(counts?.conflicts || 0);
    $('plan-accept').textContent = acceptLabel;
    $('plan-all-local').hidden = readOnlyChoices;
    $('plan-all-remote').hidden = readOnlyChoices;
    $('plan-all-remote').textContent = '全部以'+sourceLabel+'为准';

    function updateCounter() {
      if (readOnlyChoices) {
        $('plan-counter').textContent = '共 ' + items.length + ' 项差异将按所选策略处理';
        return;
      }
      let localCount = 0;
      let remoteCount = 0;
      let skipCount = 0;
      for (const val of Object.values(decisions)) {
        if (val === 'local') {
          localCount++;
        } else if (val === 'remote') {
          remoteCount++;
        } else {
          skipCount++;
        }
      }
      $('plan-counter').textContent = '当前选择：本地 ' + localCount + ' 项，'+sourceLabel+' ' + remoteCount + ' 项，跳过 ' + skipCount + ' 项';
    }

    function renderList() {
      listEl.replaceChildren();
      if (items.length === 0) {
        const empty = document.createElement('p');
        empty.className = 'note';
        empty.textContent = '未发现配置差异。';
        listEl.append(empty);
        updateCounter();
        return;
      }
      for (const item of items) {
        const card = document.createElement('div');
        card.className = 'plan-item';
        const head = document.createElement('div');
        head.className = 'plan-item-head';
        const titleSpan = document.createElement('span');
        titleSpan.textContent = item.title;
        const detailSpan = document.createElement('span');
        detailSpan.className = 'note';
        detailSpan.textContent = item.detail + (readOnlyChoices && item.kind==='conflict' ? ' · '+(item.defaultChoice==='remote'?'采用'+sourceLabel:'保留本地') : '');
        head.append(titleSpan, detailSpan);

        const cols = document.createElement('div');
        cols.className = 'plan-item-cols';
        const colL = document.createElement('div');
        colL.textContent = '本地：' + item.localSummary;
        const colR = document.createElement('div');
        colR.textContent = sourceLabel+'：' + item.remoteSummary;
        cols.append(colL, colR);

        card.append(head, cols);
        if (!readOnlyChoices) {
          const choices = document.createElement('div');
          choices.className = 'plan-choices';
          for (const [val, label] of [['local', '保留本地'], ['remote', '采用'+sourceLabel], ['skip', '跳过']]) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.textContent = label;
            btn.dataset.active = decisions[item.id] === val ? 'true' : 'false';
            btn.onclick = () => {
              decisions[item.id] = val;
              renderList();
            };
            choices.append(btn);
          }
          card.append(choices);
        }
        listEl.append(card);
      }
      updateCounter();
    }

    function close(accepted) {
      backdrop.hidden = true;
      $('plan-all-local').onclick = null;
      $('plan-all-remote').onclick = null;
      $('plan-cancel').onclick = null;
      $('plan-accept').onclick = null;
      resolve(accepted ? {accepted: true, decisions} : {accepted: false, decisions: {}});
    }

    $('plan-all-local').onclick = () => {
      for (const item of items) {
        decisions[item.id] = 'local';
      }
      renderList();
    };
    $('plan-all-remote').onclick = () => {
      for (const item of items) {
        decisions[item.id] = 'remote';
      }
      renderList();
    };
    $('plan-cancel').onclick = () => close(false);
    $('plan-accept').onclick = () => close(true);

    renderList();
    backdrop.hidden = false;
  });
}

async function refreshBackupsList() {
  const r = await req('backups.list');
  setSelectOptions($('backup-list'), (r.backups || []).map((b) => new Option(b.createdAt + ' · ' + b.reason + '（' + (b.nativeAgentCount ? b.nativeAgentCount + ' 助手原生配置' : b.fileCount + ' 文件') + '）', b.id)), '暂无回滚点');
  setSelectOptions($('offline-history-list'),(r.offlineBackups||[]).map(b=>new Option(b.createdAt+' · '+(b.size/1024/1024).toFixed(2)+' MiB · '+b.id,b.id)),'暂无本地离线备份');
  updateButtons();
}
async function refreshCloudHistory(page=1){
  const r=await req('backups.cloud.list',{...inputs(),page});
  cloudHistoryPage=r.page;cloudHistoryMore=r.hasMore;
  setSelectOptions($('cloud-history-list'),(r.items||[]).map(b=>new Option((b.createdAt||'未知时间')+' · '+b.id.slice(0,10),b.id)),'暂无此页 GitHub 备份');
  $('cloud-history-page').textContent='第 '+r.page+' 页';updateButtons();
}
function openHistory(mode,id){
  if(!id)throw Error('请先选择备份');
  historySource={mode,id};$('restore-source').value=mode;updateSourceUi();switchTab('restore');
  $('source-note').textContent=mode==='offline'?'已选择本地加密备份：'+id+'，请输入离线密码后读取。':'已选择 GitHub 历史提交：'+id.slice(0,12)+'，点击读取备份。';
  $('source-load').textContent='读取所选历史备份';
}

const operationLabels = {
  list: '正在刷新本地数据（会话仅统计）', sync: '正在处理双向同步', pull: '正在拉取并比较',
  push: '正在处理上传', export: '正在生成加密备份', inspect: '正在检查密文',
  'source-load': '正在读取备份来源', 'auto-restore': '正在处理恢复', diagnostics: '正在运行自检',
  'probe-runtime': '正在运行脚本探测', 'probe-resources': '正在验证 ResourceIO',
};
function bind(id, f) {
  $(id).onclick = async () => {
    if (busy) {
      return;
    }
    busy = true;
    const button = $(id);
    const originalLabel = button.textContent;
    const started = Date.now();
    const label = operationLabels[id] || '正在处理：' + originalLabel;
    $('operation-text').textContent = label;
    $('operation-elapsed').textContent = '0 秒';
    $('operation-progress').hidden = false;
    if (id === 'list') {
      button.textContent = '正在读取…';
      $('refresh-state').textContent = '正在加载，请勿重复点击';
    }
    const clock = setInterval(() => {
      $('operation-elapsed').textContent = Math.floor((Date.now() - started) / 1000) + ' 秒';
    }, 1000);
    let succeeded = false;
    const fields = [...document.querySelectorAll('input,textarea,select,main button')].filter((x) => x.id !== 'hide');
    const old = fields.map((x) => x.disabled);
    fields.forEach((x) => {
      x.disabled = true;
    });
    $(id).setAttribute('aria-busy', 'true');
    try {
      await bootstrap;
      if (!unloading) {
        await f();
        succeeded = true;
      }
    } catch (e) {
      toast(e.message || '操作失败', 'danger');
    } finally {
      clearInterval(clock);
      $('operation-progress').hidden = true;
      if (id === 'list') {
        button.textContent = originalLabel;
        $('refresh-state').textContent = succeeded ? '已刷新 · ' + ((Date.now() - started) / 1000).toFixed(1) + ' 秒' : '刷新失败，原数据保留';
      }
      fields.forEach((x, i) => {
        x.disabled = old[i];
      });
      busy = false;
      $(id).removeAttribute('aria-busy');
      updateButtons();
    }
  };
}

bind('list', async () => {
  const r = await req('list', {domains:domainIds});
  setInventory(r);
  loaded = true;
  toast('本地数据刷新完成', 'success');
});

bind('source-load',async()=>{
  const mode=$('restore-source').value;
  resetSource();
  let r;
  if(mode==='backup')r=await req('list',{domains:domainIds});
  else if(mode==='offline'&&historySource?.mode==='offline')r=await req('restore.history',{backupId:historySource.id,password:$('offline-password').value});
  else if(mode==='offline'){
    const password=$('offline-password').value,file=$('offline-package-file').files?.[0];
    const envelope=file?await importOfflineFile(file,password):$('envelope').value.trim();
    if(!envelope)throw Error('请先选择离线备份文件或粘贴密文');
    r=await req('restore.inventory',{envelope,password});
    r.envelope ||= envelope;
  }else if(historySource?.mode==='cloud')r=await req('restore.cloud',{...inputs(),historyCommit:historySource.id});
  else r=await req('restore.cloud',inputs());
  sourceState={...r,mode};
  renderSourceInventory(r);
  renderPackageRecovery(r);
  $('restore-result').textContent=formatDomains(r.snapshot.domains);
  toast('数据读取完成，请选择范围','success');
});

bind('export',async()=>{
  if(sourceState?.mode!=='backup')throw Error('请先读取本地数据');
  const selected=sourceSelection();
  if(!selected.domains.length)throw Error('请至少选择一个备份项目');
  const r=await req('export',{...selected,password:$('offline-password').value});
  $('envelope').value=r.envelope||'';
  $('restore-result').textContent=formatDomains(r.snapshot.domains)+(r.packages?.length?'\n安装包：'+r.packages.map(x=>x.id+' / '+x.package.mode).join('、'):'')+packageVolumeNote(r.packageVolume)+(r.offlineFile?'\n完整离线备份文件（请复制到安全位置）：'+r.offlineFile:'');
  await refreshBackupsList().catch(()=>{});
  toast('离线加密备份已保存至历史记录','success');
});

bind('auto-restore',async()=>{
  const source=$('restore-source').value;
  if(!sourceState||sourceState.mode!==source||!sourceState.envelope)throw Error('请先读取所选备份来源');
  const selected=sourceSelection();
  if(!selected.domains.length)throw Error('请至少选择一个可恢复项目');
  const mode=$('restore-mode').value,mergePriority=$('restore-priority').value;
  if(mode==='merge'&&!['manual','local','remote'].includes(mergePriority))throw Error('请选择合并冲突策略：本地优先、备份优先或手动选择');
  const preview=await req('restore.preview',{
    envelope:sourceState.envelope,password:source==='offline'?$('offline-password').value:inputs().password,
    ...(source==='cloud'?{repo:inputs().repo}:{}),source,...selected,includeKeys:true,mode,mergePriority
  });
  if (!preview.hostCompatible && mode !== 'local') {
    throw Error(preview.hostReason || '当前宿主版本不支持自动写回，请使用下方手动查看兜底');
  }
  let modeLabel = '1. 以备份为准（覆盖本地）';
  if (mode === 'local') {
    modeLabel = '2. 以本地为准（不修改宿主）';
  } else if (mode === 'merge') {
    modeLabel = '3. 合并备份与本地（' + (mergePriority === 'manual' ? '手动确认' : mergePriority === 'local' ? '以本地为主' : '以备份为主') + '）';
  }
  const choice = await askPlanConfirmation({
    sourceLabel: source === 'cloud' ? 'GitHub 备份' : '离线密文',
    title: '恢复变更确认',
    subtitle: '恢复方式：' + modeLabel + '；确认后将创建加密回滚备份并执行事务恢复。' +
      (preview.blockedDomains?.length ? '；跳过：' + preview.blockedDomains.map(x => x.domain + '（' + x.reason + '）').join('、') : ''),
    counts: preview.counts,
    items: preview.items,
    acceptLabel: '确认恢复',
    readOnlyChoices: Boolean(preview.readOnlyChoices),
  });
  if (!choice.accepted) {
    toast('已取消恢复');
    return;
  }
  const r = await req('restore.commit', {planId: preview.planId, decisions: choice.decisions});
  const rep = r.report;
  const lines = ['恢复方式：' + modeLabel];
  if (r.mode === 'local') {
    lines.push('已保留本地数据，未对宿主目录执行写回。');
  } else if (rep.noChanges) {
    lines.push((rep.blockedDomains?.length||r.merge?.blockedDomains?.length)?'没有可执行的恢复变更，以下项目尚未恢复。':'所选数据无可执行差异，未执行写入。');
  } else {
    if(rep.effectMode==='LIVE'&&rep.sdkApplied?.length){
      lines.push('原生配置已恢复并回读校验：' + rep.sdkApplied.length + ' 个助手，无需重启。');
    }else lines.push('写入 ' + (rep.filesWritten || rep.writtenFiles || []).length + ' 个文件，删除 ' + (rep.filesDeleted?.length || 0) + ' 个文件');
    if(rep.applied?.sessions)lines.push('已写入聊天会话 '+rep.applied.sessions+' 项，重启后核对');
    if(rep.applied?.schedules)lines.push('已恢复定时任务 '+rep.applied.schedules+' 项');
    if (rep.backupId) {
      lines.push('已生成加密回滚备份：' + rep.backupId);
    }
    if (rep.restartRecommended) {
      lines.push('提示：文件已写入并校验，需重启宿主确认配置生效。');
    }
    for (const warning of rep.warnings || []) lines.push('注意：' + warning);
  }
  const blockedRestore=[...(rep.blockedDomains || []),...(r.merge?.blockedDomains || []),...(rep.skipped||[])];
  for (const blocked of blockedRestore) {
    lines.push('未恢复：' + blocked.domain + (blocked.entityId?' / '+blocked.entityId:blocked.id?' / '+blocked.id:'') + '（' + blocked.reason + '）');
    if(blocked.domain==='extensions'&&blocked.source)lines.push('安装来源：'+(typeof blocked.source==='string'?blocked.source:JSON.stringify(blocked.source)));
  }
  $('restore-result').textContent=lines.join('\n');
  await refreshBackupsList().catch(() => {});
  toast(r.mode === 'local' ? '已按「以本地为准」保留本地数据' : blockedRestore.length ? (rep.noChanges?'所选项目未能恢复，请查看结果':'部分数据已恢复，仍有未恢复项目') : rep.noChanges ? '无差异，无需写入宿主' : rep.restartRecommended ? '文件已恢复，重启宿主后确认生效' : '恢复完成', blockedRestore.length?'warning':'success');
});

bind('sync', async () => {
  const domains = selectedDomains();
  if (domains.length === 0) {
    throw Error('请至少勾选一个同步数据域');
  }
  const strategy = $('strategy').value;
  const epoch = visibilityEpoch;
  toast('正在拉取并生成双向同步预览…');
  const preview = await req('sync.preview', {...inputs(), compact:true, includeKeys: keys(), domains, strategy, restoreKeys: true, selection:selection()});
  if (epoch !== visibilityEpoch) {
    return;
  }
  if (preview.localWriteNeeded && !preview.hostCompatible) {
    throw Error(preview.hostReason || '当前宿主不兼容自动写回');
  }
  const choice = await askPlanConfirmation({
    title: '同步冲突确认',
    subtitle: '发现 ' + preview.items.length + ' 项差异（其中冲突 ' + preview.counts.conflicts + ' 项）。确认后才执行写回与上传。'+packageVolumeNote(preview.packageVolume),
    counts: preview.counts,
    items: preview.items,
    acceptLabel: '确认执行同步',
  });
  if (!choice.accepted) {
    toast('已取消同步，未修改任何数据');
    return;
  }
  toast('正在执行事务写回与远端同步…');
  const r = await req('sync.commit', {planId: preview.planId, decisions: choice.decisions});
  if (epoch !== visibilityEpoch) {
    return;
  }
  remote = r.sha;
  pulled = true;
  onlineEnvelope=r.envelope||null;
  onlineSnapshotId=r.snapshotId||null;
  const notes = [
    '双向同步完成（策略：' + r.merge.strategy + '，冲突：' + r.merge.conflicts.length + '）',
    '写回本地：' + (r.merge.localWriteNeeded ? '已写入 ' + (r.restoreReport?.filesWritten?.length || 0) + ' 个文件' : '本地已是最新'),
    '更新远端：' + (r.merge.remoteWriteNeeded ? '已上传并校验新快照' : '远端已是最新'),
  ];
  show(r.snapshot, r.diff || [], r.domainDiff, notes.join('\n'),r.credentialProviders);
  await refreshBackupsList().catch(() => {});
  toast('双向同步完成' + (r.restoreReport?.restartRecommended ? '（建议重启宿主）' : ''), 'success');
  try {
    await req('connection.save',inputs());
  } catch (e) {
    toast('同步成功，但连接保存失败：' + e.message, 'danger');
  }
});

bind('pull', async () => {
  invalidate();
  const epoch = visibilityEpoch;
  const r = await req('pull', {...inputs(), compact:true, domains: selectedDomains(), selection:selection()});
  if (epoch !== visibilityEpoch) {
    return;
  }
  remote = r.sha;
  pulled = true;
  if (r.exists) {
    onlineEnvelope=r.envelope||null;
    onlineSnapshotId=r.snapshotId||null;
    show(r.snapshot,r.diff,r.domainDiff,'',r.credentialProviders);
  }
  toast(r.exists ? '已拉取并比较；单向恢复请进入恢复页选择 GitHub' : '仓库无快照，可以首次上传或双向同步', 'success');
  try {
    await req('connection.save',inputs());
  } catch (e) {
    toast('拉取成功，但连接保存失败：' + e.message, 'danger');
  }
});

bind('push', async () => {
  if (!loaded) {
    throw Error('先刷新本地数据');
  }
  if (!pulled) {
    throw Error('请先拉取并比较');
  }
  const domains = selectedDomains();
  if (domains.length === 0) {
    throw Error('请至少勾选一个同步数据域');
  }
  const expectedSha = remote;
  toast('正在生成强制上传差异预览…');
  const preview = await req('push.preview', {...inputs(), expectedSha, includeKeys: keys(), domains, selection:selection()});
  const blockedNote = preview.blockedDomains?.length > 0
    ? '（已阻止 ' + preview.blockedDomains.map((b) => b.domain).join(', ') + ' 覆盖）'
    : '';
  const choice = await askPlanConfirmation({
    title: remote === null ? '首次上传加密快照确认' : '强制覆盖上传差异确认',
    subtitle: '仅已勾选且完整读取的项目（' + preview.appliedDomains.join(', ') + '）会更新远端，未勾选项目保留远端原样' + blockedNote+packageVolumeNote(preview.packageVolume),
    counts: preview.counts,
    items: preview.items,
    acceptLabel: '确认上传',
    readOnlyChoices: true,
  });
  if (!choice.accepted) {
    toast('已取消上传');
    return;
  }
  invalidate();
  toast('正在上传加密快照…');
  await req('push.commit', {planId: preview.planId});
  try{
    const refreshed=await req('pull',{...inputs(),compact:true,domains:selectedDomains(),selection:selection()});
    remote=refreshed.sha;pulled=true;
    onlineEnvelope=refreshed.envelope||null;onlineSnapshotId=refreshed.snapshotId||null;
    if(refreshed.exists)show(refreshed.snapshot,refreshed.diff,refreshed.domainDiff,'',refreshed.credentialProviders);
    toast('上传成功，已重新读取远端凭据清单','success');
  }catch(e){
    toast('上传成功，但刷新远端凭据清单失败：'+e.message+'；请重新拉取','warning');
  }
});

bind('refresh-backups', async () => {
  await refreshBackupsList();
  toast('已刷新历史加密备份列表', 'success');
});

bind('refresh-cloud-history',()=>refreshCloudHistory(1));
bind('cloud-history-prev',()=>refreshCloudHistory(cloudHistoryPage-1));
bind('cloud-history-next',()=>refreshCloudHistory(cloudHistoryPage+1));
bind('open-offline-history',async()=>openHistory('offline',$('offline-history-list').value));
bind('open-cloud-history',async()=>openHistory('cloud',$('cloud-history-list').value));
for(const id of ['backup-list','offline-history-list','cloud-history-list'])$(id).addEventListener('change',updateButtons);
bind('restore-backup', async () => {
  const backupId = $('backup-list').value;
  if (!backupId) {
    throw Error('请先选择历史备份版本');
  }
  const approved = await feedback.ask({
    title: '恢复到历史备份',
    message: '确认将宿主配置回滚到加密备份版本 ' + backupId + '？回滚前仍会自动保存当前状态。',
    acceptLabel: '确认回滚',
  });
  if (!approved) {
    toast('已取消回滚');
    return;
  }
  const r = await req('backups.restore', {backupId, confirm: true});
  const status = await req('journal.status');
  recoveryBlocked = status.needsRecovery;
  updateButtons();
  await refreshBackupsList().catch(() => {});
  toast('已回滚 ' + r.result.filesRestored.length + ' 个文件，建议重启宿主', 'success');
});

bind('reveal', async () => {
  hide();
  const epoch = visibilityEpoch;
  const approved = await feedback.ask({
    title: '显示所选 API Key',
    message: '只在当前页面显示此供应商的凭据，30 秒后自动隐藏。请勿截图或分享明文。',
    acceptLabel: '确认显示',
  });
  if (!approved) {
    toast('已取消显示');
    return;
  }
  if (epoch !== visibilityEpoch || document.hidden) {
    return;
  }
  const r = await req('reveal', {...(onlineSnapshotId?{snapshotId:onlineSnapshotId}:{envelope:onlineEnvelope}),password:inputs().password,id:$('restore').value,confirm:true});
  if (epoch !== visibilityEpoch || document.hidden) {
    return;
  }
  $('secret').textContent = 'Base URL: ' + r.credential.baseUrl + '\nAPI: ' + r.credential.api + '\nKey: ' + r.credential.apiKey;
  timer = setTimeout(hide, 30000);
  toast('已显示凭据，30 秒后自动隐藏', 'success');
});

$('restore').addEventListener('change',()=>{visibilityEpoch++;hide();updateButtons();});
$('hide').onclick = () => {
  visibilityEpoch++;
  feedback.cancelConfirmation();
  hide();
};

bind('save-connection', async () => {
  await req('connection.save', inputs());
  toast('连接信息已加密保存', 'success');
});

bind('clear', async () => {
  if (!(await feedback.ask({
    title: '清除已保存连接',
    message: '删除本机保存的仓库、Token、同步密码和本地合并基准，并清空当前页面中的敏感信息。不会删除 GitHub 上的快照。',
    acceptLabel: '确认清除',
  }))) {
    return;
  }
  await req('connection.clear');
  connectionEdited = true;
  clear();
  updateConnectionBanner();
  toast('已清除本机连接信息', 'success');
});

$('toggle-password').onclick = () => {
  if (busy) {
    return;
  }
  const shown = $('password').type === 'password';
  if (!shown) {
    maskPassword();
    return;
  }
  $('password').type = 'text';
  $('toggle-password').setAttribute('aria-pressed', 'true');
  $('toggle-password').setAttribute('aria-label', '隐藏同步密码');
  $('toggle-password').title = '隐藏同步密码';
  $('eye-slash').removeAttribute('hidden');
};

window.addEventListener('pagehide', () => {
  unloading = true;
  feedback.clear();
  clear();
  $('envelope').value=''; $('offline-password').value=''; resetSource();
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    visibilityEpoch++;
    feedback.cancelConfirmation();
    hide();
    maskPassword();
  }
});

bind('verify-model-load',async()=>{
  const r=await req('sync.verifyModelLoad',{repo:inputs().repo});
  const label=r.message||(r.modelLoadVerified?'所检查模型已出现在宿主可用列表':r.modelLoadStatus==='user_acknowledged'?'已人工确认，未证明全部模型已加载':'暂无待验证的模型');
  $('model-verify-result').textContent=[label,r.note,...(r.missingModels||[])].filter(Boolean).join('\n');
});
bind('workspace-load',async()=>{$('workspace-mappings').value=JSON.stringify((await req('workspace.mappings')).mappings,null,2);});
bind('workspace-save',async()=>{await req('workspace.saveMappings',{mappings:JSON.parse($('workspace-mappings').value)});toast('本机映射已保存','success');});
bind('index-clear-cache',async()=>{
  if(!await feedback.ask({title:'重建本地索引缓存',message:'只清除本地索引缓存，下次刷新重新计算；历史和同步基准保留。',acceptLabel:'清除缓存'}))return;
  await req('index.clearCache');toast('缓存已清除，下次刷新重建','success');
});
bind('index-maintenance',async()=>{
  const preview=await req('index.maintenance',inputs());
  $('diagnostic-result').textContent=JSON.stringify(preview,null,2);
  if(!preview.candidates){toast('没有无引用分片','success');return;}
  if(!await feedback.ask({title:'清理无引用分片',message:'已检查 '+preview.versions+' 个不同历史根，清理 '+preview.candidates+' 个无引用对象。保留所有历史提交；不会缩减 Git 历史存储用量。',acceptLabel:'开始清理'}))return;
  const result=await req('index.maintenance',{...inputs(),fingerprint:preview.fingerprint});
  $('diagnostic-result').textContent=JSON.stringify(result,null,2);toast('已清理 '+result.removed+' 个对象','success');
});
bind('index-audit',async()=>{
  if(!(await feedback.ask({title:'检查 GitHub 备份完整性',message:'将重新读取当前备份引用的加密索引、资源及安装包分片，可能产生较多网络请求；不会修改或删除备份和宿主配置。',acceptLabel:'开始检查'})))return;
  const r=await req('index.audit',inputs());
  $('diagnostic-result').textContent=JSON.stringify(r,null,2);
  toast(r.integrityOk&&r.issues?.length===0?'备份完整性检查通过':'发现缺失或损坏对象，请查看详情',r.integrityOk&&r.issues?.length===0?'success':'danger');
});

bind('diagnostics', async () => {
  const r = await req('diagnostics');
  const d = r.diagnostics;
  const rtState = d.runtime?.state || 'unknown';
  const summaryLines = [
    '受管脚本运行时：' + rtState + '（' + (d.runtime?.reason || '未知') + '）',
    '宿主数据目录：' + (d.host?.hostHome || '未知'),
    '原生设置/角色接口：' + (d.nativeRestore?.catalogState || '未知') + '；相关系统能力 ' + (d.nativeRestore?.systemCapabilities?.length || 0) + ' 项（仅探测，未验证写入）',
    '数据域恢复方式：供应商/模型 RESTART_REQUIRED · 助手 RESTART_REQUIRED · 全局设置/MCP RESTART_REQUIRED（单向恢复） · Skills LIVE · 扩展/角色/聊天 UNSUPPORTED',
    '',
    JSON.stringify(d, null, 2),
  ];
  $('diagnostic-result').textContent = summaryLines.join('\n');
  const failed = Object.values(d.checks).some((x) => !x.ok);
  toast(failed ? '自检完成：部分宿主接口失败，请查看具体检查项' : '自检完成：未读取凭据、未联网', failed ? 'danger' : 'success');
});

bind('probe-runtime', async () => {
  const probeDir = $('probe-dir').value.trim() || null;
  const r = await req('runtime.probe', {probeDir});
  $('diagnostic-result').textContent = JSON.stringify(r.probe, null, 2);
  toast(r.probe?.ok ? '受管脚本探测通过（' + r.probe.passed + '/' + r.probe.total + '，数据目录：' + (r.probe.dataHome?.path || '未知') + '）' : '受管脚本探测未完全通过，请查看详情', r.probe?.ok ? 'success' : 'danger');
});

bind('probe-resources', async () => {
  const testDir = $('probe-dir').value.trim();
  const r = await req('probe.resources', {testDir});
  $('diagnostic-result').textContent = JSON.stringify(r.probe, null, 2);
  const ok = Boolean(r.probe.resourcesAvailable && r.probe.dataDirProbe?.ok);
  toast(ok ? 'ResourceIO 模拟文件验证通过（不代表真实配置可写）' : 'ResourceIO 验证未完全通过，请查看详情', ok ? 'success' : 'danger');
});

const ready = Promise.resolve().then(() => hana.ready());
const bootstrap = ready.then(async () => {
  const h = await bridge.health();
  if (unloading) {
    return;
  }
  toast('宿主已连接 · ' + h.version, 'success');
  try {
    const r = await bridge.invoke('connection.load');
    if (r.connection && !connectionEdited && !unloading) {
      for (const id of ['repo', 'token', 'password']) {
        $(id).value = r.connection[id];
      }
      maskPassword();
      updateConnectionBanner();
      // Model availability is a manual read-only check, not a startup alert.
    }
  } catch (e) {
    if (!unloading) {
      toast(e.message || '读取已保存连接失败', 'danger');
    }
  }
  try {
    const j = await bridge.invoke('journal.status');
    if (j.needsRecovery && !unloading) {
      recoveryBlocked = true;
      updateButtons();
      toast('检测到上次未完成的同步/恢复事务，已暂停修改操作；请在「历史加密备份」中检查或回滚', 'danger');
    }
  } catch {
    // 忽略自检异常
  }
}).catch(() => {
  if (!unloading) {
    toast('宿主路由连接失败，请检查扩展是否启用', 'danger');
  }
});

try {
  const theme = () => {
    const t = hana.theme.getSnapshot();
    document.documentElement.style.colorScheme = t?.appearance === 'dark' ? 'dark' : 'light';
  };
  theme();
  hana.theme.subscribe(theme);
} catch {
  // 宿主未提供主题 API 时忽略
}

updateSourceUi();
updateButtons();
