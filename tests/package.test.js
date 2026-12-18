import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,statSync} from 'node:fs';
import {resolve,dirname,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const read=p=>readFileSync(resolve(root,p),'utf8');
test('v2 manifest has real app icon, card face asset, UI entry, and matching package version',()=>{
  const m=JSON.parse(read('manifest.json'));
  assert.equal(m.manifestVersion,2);
  assert.equal(m.version,JSON.parse(read('package.json')).version);
  assert(statSync(resolve(root,m.entry)).isFile());
  assert.equal(m.icon,'assets/icon.svg');
  assert.match(read(m.icon),/<svg[\s>]/);
  assert(statSync(resolve(root,m.icon)).size>0);
  for(const card of m.contributes.cards){
    assert.equal(card.realization,'page');
    assert.equal(card.siteNavEntry,true);
    assert(statSync(resolve(root,'ui',card.pageIcon)).isFile());
    const image=card.face?.image;
    assert.equal(typeof image,'string');
    assert.match(image,/\.(png|webp|svg)$/i);
    const asset=resolve(root,'ui',image);
    assert(asset.startsWith(resolve(root,'ui')+sep));
    assert(statSync(asset).size>0);
    if(image.endsWith('.svg'))assert.match(readFileSync(asset,'utf8'),/<svg[\s>]/);
    assert(statSync(resolve(root,'ui',card.route.replace(/^\//,''))).isFile());
  }
  assert(read('ui/sync.html').includes(m.version));
});

test('UI uses reference SDK bridge and module entry',()=>{assert(read('ui/sync.html').includes('type="module"'));assert(read('ui/sync.js').includes("from './assets/sdk.js'"));assert(!read('ui/sync.js').includes('X-Hana-App-Surface-Session'));});

test('confirmation and transient toast use in-page UI, not native confirm or inline status',()=>{const html=read('ui/sync.html'),js=read('ui/sync.js');assert(html.includes('id="toast-stack"'));assert(html.includes('id="confirm-backdrop"'));assert(html.includes('id="plan-backdrop"'));assert(!html.includes('id="status"'));assert(!/\b(?:window\.)?confirm\s*\(/.test(js));assert.equal((js.match(/await feedback\.ask\(/g)||[]).length,7);assert(html.includes('id="index-audit"'));assert(js.includes("req('index.audit',inputs())"));assert.equal((js.match(/await askPlanConfirmation\(/g)||[]).length,3);assert(read('scripts/build.mjs').includes("'ui/feedback.js'"));assert(read('scripts/build.mjs').includes("'lib/host/adapter.js'"));assert(read('scripts/build.mjs').includes("'lib/host/registry.js'"));assert(read('scripts/build.mjs').includes("'lib/host/adapters/hana-1.6.60.js'"));assert(read('scripts/build.mjs').includes("'lib/merge.js'"));assert(read('scripts/build.mjs').includes("'lib/resource-probe.js'"));});

test('tabbed layout, single-layer scroll panels and password visibility control',()=>{const html=read('ui/sync.html'),js=read('ui/sync.js');assert.match(html,/html,body\{[^}]*overflow:hidden/);assert(html.includes('id="panel-sync"'));assert(html.includes('id="panel-history"'));assert(html.includes('id="panel-settings"'));assert(html.includes('id="subpanel-basic"'));assert(html.includes('id="subpanel-advanced"'));assert(!html.includes('加密模型备份 · 手动恢复 · 不修改宿主数据'));assert(!html.includes('模型读取需在扩展权限中允许'));assert(html.includes('id="toggle-password"'));assert(js.includes("bridge.invoke('connection.load')"));assert(js.includes("req('connection.save',inputs())"));assert(js.includes("req('connection.clear')"));});

test('all nine UI domains selected, repo spellcheck disabled and persistent progress feedback',()=>{const html=read('ui/sync.html'),js=read('ui/sync.js');for(const d of ['providers','agents','roles','settings','extensions','skills','schedules','workspaces','sessions'])assert(html.includes('value="'+d+'" checked'));assert(!html.includes('（需确认）'));assert.match(html,/<input id="repo"[^>]*spellcheck="false"/);assert(html.includes('id="operation-progress"'));assert(html.includes('id="refresh-state"'));assert(js.includes('正在读取…'));assert(js.includes('clearInterval(clock)'));});

test('compact inventory uses expandable rows, bulk selections and selection-aware requests',()=>{const html=read('ui/sync.html'),js=read('ui/sync.js');assert(!html.includes('id="local-summary"'));assert(html.includes('id="select-all"'));assert(html.includes('id="select-none"'));assert.equal((html.match(/class="domain-expand"/g)||[]).length,9);assert(js.includes('同步 API Key'));assert(js.includes('全选模型'));assert(js.includes('取消全选模型'));assert(js.includes('selection:selection()'));assert(js.includes('setInventory(r)'));assert(!js.includes("querySelectorAll('input:checked')"));});


test('v0.2.8 separates online pull from offline ciphertext and uses source inventory for restore',()=>{
  const html=read('ui/sync.html'),js=read('ui/sync.js');
  for(const id of ['panel-restore','restore-source','offline-password','source-inventory','source-load'])assert(html.includes('id="'+id+'"'));
  const pull=js.slice(js.indexOf("bind('pull'"),js.indexOf("bind('push'"));
  assert(pull.includes('onlineSnapshotId=r.snapshotId||null'));assert(pull.includes('compact:true'));assert(pull.includes('r.credentialProviders'));
  assert(!pull.includes("$('envelope').value"));
  const sync=js.slice(js.indexOf("bind('sync'"),js.indexOf("bind('pull'"));
  assert(!sync.includes("$('envelope').value"));
  assert(js.includes("req('restore.inventory',{envelope,password})"));
  assert(js.includes("req('restore.cloud',inputs())"));
  assert(js.includes("password:$('offline-password').value"));
});


test('v0.2.9 merge recovery requires explicit conflict priority',()=>{
  const html=read('ui/sync.html'),js=read('ui/sync.js');
  assert.match(html,/<select id="restore-priority">\s*<option value="" selected disabled>/);
  assert(html.includes('本地优先（保留本地冲突字段）'));
  assert(html.includes('备份优先（采用备份冲突字段）'));
  assert(js.includes("if(mode==='merge'&&!['manual','local','remote'].includes(mergePriority))"));
});


test('restore scope renders selectable explicit rows, expands actual children and displays empty state',async()=>{
  const {runInNewContext}=await import('node:vm');
  const js=read('ui/sync.js'),html=read('ui/sync.html');
  const start=js.indexOf('function renderSourceInventory(r) {'),end=js.indexOf('function sourceBulk(',start);
  assert(start>=0&&end>start);
  class Element{
    constructor(tag,cls='',text=''){this.tag=tag;this.className=cls;this.textContent=text;this.children=[];this.hidden=false;this.attributes={};}
    append(...xs){this.children.push(...xs);}
    replaceChildren(...xs){this.children=xs;}
    setAttribute(k,v){this.attributes[k]=v;}
  }
  const root=new Element('div'),source={value:'cloud'};
  const context={sourceRows:[],domainIds:['providers','agents','roles','settings','extensions','skills','schedules','sessions'],node:(...a)=>new Element(...a),$:id=>id==='source-inventory'?root:source,updateButtons(){}};
  runInNewContext(js.slice(start,end),context);
  context.renderSourceInventory({inventory:{providers:[{id:'p',label:'P',models:['m'],hasKey:true}],settings:[{id:'preferences.json',label:'偏好'}],sessions:[{id:'s'}]},snapshot:{domainStatus:{providers:'complete',settings:'complete',sessions:'complete'}},host:{domainCapabilities:{providers:{write:true},settings:{write:false,restoreWrite:true},sessions:{write:false}}}});
  assert.equal(root.children.length,3);
  const [head,body]=root.children[0].children;
  assert.equal(head.className,'domain-row');assert.equal(body.hidden,true);
  head.children[2].onclick();assert.equal(body.hidden,false);assert.equal(head.children[2].textContent,'收起');
  assert(body.children[0].children.length>=2);
  head.children[2].onclick();assert.equal(body.hidden,true);
  assert.equal(context.sourceRows[1].disabled,false);assert.equal(context.sourceRows[2].disabled,true);
  assert.deepEqual(Array.from(context.sourceSelection().domains),['providers','settings']);
  context.sourceRows[1].rows[0].input.checked=false;context.sourceRows[1].rows[0].input.onchange();
  assert.deepEqual(Array.from(context.sourceSelection().domains),['providers']);
  context.renderSourceInventory({inventory:{},snapshot:{domainStatus:{}}});
  assert.equal(root.children.length,1);assert.match(root.children[0].textContent,/没有可列出/);
  assert.match(html,/#source-inventory\s*\{[^}]*flex:none/);
  assert.match(html,/\.single-col > \*\{[^}]*flex-shrink:0/);
});


test('credential dropdown re-enables after generic busy-state restoration and has all backed-up IDs',async()=>{
  const {runInNewContext}=await import('node:vm');
  const js=read('ui/sync.js'),begin=js.indexOf('function updateButtons() {'),end=js.indexOf('function invalidate()',begin);
  const fields=new Map(),$=id=>{if(!fields.has(id))fields.set(id,{disabled:true,value:id==='restore'?'one':'',querySelectorAll:()=>[]});return fields.get(id);};
  const context={$,busy:true,recoveryBlocked:false,loaded:true,pulled:true,cloudHistoryPage:1,cloudHistoryMore:false,sourceRows:[],sourceState:null,onlineEnvelope:null,onlineSnapshotId:'id',onlineCredentialIds:['one','two']};
  runInNewContext(js.slice(begin,end),context);context.updateButtons();assert.equal($('restore').disabled,true);
  context.busy=false;context.updateButtons();assert.equal($('restore').disabled,false);assert.equal($('reveal').disabled,false);
  context.onlineCredentialIds=[];context.updateButtons();assert.equal($('restore').disabled,true);assert.equal($('reveal').disabled,true);
  assert(js.includes('r.credentialProviders'));assert(js.includes("compact:true"));
});

// Integrity failure is a successful read-only RPC with a failed audit result,
// not a transport error that the UI bridge would swallow.
test('audit reports damaged objects through the UI bridge without marking RPC failed',async()=>{
  const {runInNewContext}=await import('node:vm');
  const main=read('index.js'),line=main.split('\n').find(x=>x.includes("route('index.audit',"));
  let handler;runInNewContext(line,{route:(path,h)=>{assert.equal(path,'index.audit');handler=h;},indexed:{audit:async()=>({ok:false,issues:[{domain:'agents',id:'damaged'}]})}});
  const response={ok:true,...await handler({})};assert.equal(response.ok,true);assert.equal(response.integrityOk,false);assert.equal(response.issues[0].id,'damaged');
  assert(read('ui/sync.js').includes('r.integrityOk&&r.issues?.length===0'));
});

test('history distinguishes offline backups, cloud history, and local rollback points',()=>{const html=read('ui/sync.html'),js=read('ui/sync.js');for(const id of ['offline-history-list','cloud-history-list','backup-list','open-offline-history','open-cloud-history'])assert(html.includes('id="'+id+'"'));assert(js.includes("req('restore.history'"));assert(js.includes("req('backups.cloud.list'"));assert(js.includes("btn.dataset.tab==='history'"));});

test('model availability is checked explicitly, never on page entry',()=>{const js=read('ui/sync.js');assert(!js.includes("bridge.invoke('sync.verifyRestart'"));assert(js.includes("bind('verify-model-load'"));assert(read('ui/sync.html').includes('id="model-verify-result"'));});
