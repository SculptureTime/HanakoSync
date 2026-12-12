// In-app feedback, independent of browser confirm/alert and host modal policy.
export function createFeedback(doc, {schedule=setTimeout, cancelTimer=clearTimeout}={}){
  const $=id=>doc.getElementById(id);
  const stack=$('toast-stack'),backdrop=$('confirm-backdrop'),yes=$('confirm-accept'),no=$('confirm-cancel');
  const notices=new Map();
  let pending=null;
  function dismiss(el){
    if(!notices.has(el))return;
    cancelTimer(notices.get(el));notices.delete(el);el.remove();
  }
  function toast(message,tone='info'){
    if(!['info','success','danger'].includes(tone))tone='info';
    while(notices.size>=4)dismiss(notices.keys().next().value);
    const el=doc.createElement('div');el.className='toast';el.dataset.tone=tone;
    if(tone==='danger')el.setAttribute('role','alert');
    const text=doc.createElement('span');text.textContent=String(message);
    const close=doc.createElement('button');close.type='button';close.textContent='×';close.setAttribute('aria-label','关闭提示');
    close.addEventListener('click',()=>dismiss(el));el.append(text,close);stack.append(el);
    notices.set(el,schedule(()=>dismiss(el),tone==='danger'?6000:3500));
  }
  function finish(accepted){
    if(!pending)return;
    const {resolve,focus}=pending;pending=null;backdrop.hidden=true;
    $('confirm-title').textContent='';$('confirm-message').textContent='';
    if(focus?.isConnected&&!focus.disabled)focus.focus();
    resolve(accepted);
  }
  function ask({title,message,acceptLabel='确认'}){
    if(pending)return Promise.resolve(false);
    return new Promise(resolve=>{
      pending={resolve,focus:doc.activeElement};
      $('confirm-title').textContent=title;$('confirm-message').textContent=message;yes.textContent=acceptLabel;
      backdrop.hidden=false;no.focus();
    });
  }
  yes.addEventListener('click',()=>finish(true));
  no.addEventListener('click',()=>finish(false));
  backdrop.addEventListener('click',e=>{if(e.target===backdrop)finish(false);});
  doc.addEventListener('keydown',e=>{
    if(!pending)return;
    if(e.key==='Escape'){e.preventDefault();finish(false);}
    if(e.key==='Tab'){e.preventDefault();(doc.activeElement===yes?no:yes).focus();}
  });
  function clear(){finish(false);for(const el of [...notices.keys()])dismiss(el);}
  return {toast,ask,clear,cancelConfirmation:()=>finish(false)};
}
