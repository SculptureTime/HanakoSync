import test from 'node:test';
import assert from 'node:assert/strict';
import {parseIncrementalJson} from '../lib/incremental-json.js';
import {indexedJsonBlocks,stageIndexedJson,readIndexedJson,indexKey} from '../lib/indexed-backup.js';
async function* pieces(s,n){for(let i=0;i<s.length;i+=n)yield s.slice(i,i+n);}
test('incremental JSON matches canonical values across token, Unicode and escape boundaries',async()=>{
  const x=JSON.parse('{"__proto__":{"safe":true},"constructor":7,"s":"\\uD800\\uDC00\\n\\t\\\\\\\"","a":[null,false,true,-1.2e-9,{},[],0],"2":"中文😀"}');
  const raw=[...indexedJsonBlocks(x)].join('');
  for(const size of [1,2,3,5,37,128])assert.deepEqual(await parseIncrementalJson(pieces(raw,size)),x);
  assert.equal(Object.prototype.safe,undefined);
  for(const invalid of ['','[1,]','{"x":1,}','{"a":1,"a":2}','[1 2]','{"a" 2}','true false','"\\u00xz"','"unfinished','01','1e','{"a":','[','[1}']){
    await assert.rejects(parseIncrementalJson(pieces(invalid,1)));
  }
});
test('large authenticated resource reads without assembling serialized JSON',async()=>{
  const key=await indexKey('test-only-large-json-password','a'.repeat(32)),objects=new Map();
  try{
    const value={files:Array.from({length:25},(_,i)=>({id:i,body:'汉字😀'.repeat(140000)}))};
    const desc=await stageIndexedJson(value,key,async(id,text)=>{objects.set(id,text);});
    assert.ok(desc.size>32*1024*1024);
    assert.deepEqual(await readIndexedJson(desc,key,async id=>objects.get(id)),value);
  }finally{key.fill(0);}
});
