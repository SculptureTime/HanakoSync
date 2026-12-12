import test from 'node:test';
import assert from 'node:assert/strict';
import {createBridge} from '../ui/bridge.js';
test('official UI bridge uses relative health and allowlisted RPC paths',async()=>{const calls=[];const bridge=createBridge({api:{fetch:async(path,init)=>{calls.push({path,init});return Response.json({ok:true,app:'hanako-sync',version:'0.1.4'});}}});await bridge.health();await bridge.invoke('diagnostics');assert.equal(calls[0].path,'health');assert.equal(calls[1].path,'rpc');assert.deepEqual(JSON.parse(calls[1].init.body),{method:'diagnostics',params:{}});});
test('UI bridge distinguishes HTTP denial without disclosing raw host error',async()=>{const bridge=createBridge({api:{fetch:async()=>Response.json({error:'private-token-example'},{status:403})}});await assert.rejects(bridge.invoke('diagnostics'),e=>e.message.includes('403')&&!e.message.includes('private-token-example'));});
