import test from 'node:test';
import assert from 'node:assert/strict';
import {createFeedback} from '../ui/feedback.js';
function fixture(){
 const timers=new Map();let seq=0;
 const doc=new EventTarget();doc.activeElement=null;
 class El extends EventTarget{
   constructor(){super();this.children=[];this.dataset={};this.hidden=true;this.isConnected=true;}
   append(...els){for(const el of els){el.parent=this;this.children.push(el);}}
   remove(){if(this.parent)this.parent.children=this.parent.children.filter(x=>x!==this);}
   setAttribute(){}
   focus(){doc.activeElement=this;}
   click(){this.dispatchEvent(new Event('click'));}
 }
 const ids=Object.fromEntries(['toast-stack','confirm-backdrop','confirm-accept','confirm-cancel','confirm-title','confirm-message'].map(id=>[id,new El()]));
 doc.getElementById=id=>ids[id];doc.createElement=()=>new El();
 const fb=createFeedback(doc,{schedule:(fn,ms)=>{timers.set(++seq,{fn,ms});return seq;},cancelTimer:id=>timers.delete(id)});
 return {fb,ids,timers,doc};
}
test('explicit in-page confirmation resolves true, cancel resolves false, no browser dialog',async()=>{
 const {fb,ids,doc}=fixture();
 const opts={title:'Upload',message:'Encrypted only',acceptLabel:'Confirm upload'};
 let p=fb.ask(opts);
 assert.equal(ids['confirm-backdrop'].hidden,false);assert.equal(doc.activeElement,ids['confirm-cancel']);
 ids['confirm-accept'].click();assert.equal(await p,true);assert.equal(ids['confirm-backdrop'].hidden,true);
 p=fb.ask(opts);ids['confirm-cancel'].click();assert.equal(await p,false);
 p=fb.ask(opts);fb.cancelConfirmation();assert.equal(await p,false);
});
test('toast success 3500ms, error 6000ms, manual close and automatic expiry',()=>{
 const {fb,ids,timers}=fixture();fb.toast('success','success');fb.toast('error','danger');
 assert.deepEqual([...timers.values()].map(t=>t.ms),[3500,6000]);
 assert.equal(ids['toast-stack'].children.length,2);
 [...timers.values()][0].fn();assert.equal(ids['toast-stack'].children.length,1);
 ids['toast-stack'].children[0].children[1].click();assert.equal(ids['toast-stack'].children.length,0);assert.equal(timers.size,0);
 for(let i=0;i<6;i++)fb.toast('info');assert.equal(ids['toast-stack'].children.length,4);assert.equal(timers.size,4);
 fb.clear();assert.equal(timers.size,0);assert.equal(ids['toast-stack'].children.length,0);
});
