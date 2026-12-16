import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,open,writeFile,readFile,lstat,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {createInterface} from 'node:readline';
import {packageSalt,packageKey,PACKAGE_PART,packageObjectStore,stagePackageStream,packagePlaintext,packageObjects,packageVolume,uploadPackageObjects,exportPackageFile,exportOfflinePackageBundle,decryptPackageObject} from '../lib/package-stream.js';
import {collectLocalPackages} from '../lib/install-packages.js';
import {client} from '../lib/github.js';
import {seal,openSnapshot} from '../lib/core.js';

const password='stream-test-password-123456';
const salt=packageSalt('owner/private');
const pkg={id:'large',kind:'app',version:'1',ref:'app:large',installScope:'device'};
const snap=extensions=>({version:2,createdAt:'2026-12-16T00:00:00Z',scope:['extensions'],domainStatus:{extensions:'complete'},providers:[],extensions});
async function digestFile(path){const h=createHash('sha256');for await(const b of createReadStream(path,{highWaterMark:128*1024}))h.update(b);return h.digest('hex');}
test('105 MiB installed package passes former 16/32/64/100 MiB limits, root stays small, streamed ZIP round-trips',async()=>{
  const home=await mkdtemp(join(tmpdir(),'hana-stream-large-')),cache=join(home,'cache'),receiver=join(home,'receiver');
  try{
    const app=join(home,'apps','large');await mkdir(app,{recursive:true});await mkdir(cache);await mkdir(receiver);
    await writeFile(join(app,'manifest.json'),'{"id":"large","version":"1"}');
    const file=await open(join(app,'payload.bin'),'wx');await file.truncate(105*1024*1024);await file.close();
    const result=(await collectLocalPackages(home,[pkg],[pkg],{dataDir:cache,password,salt}))[0];
    const record={...pkg,packageBackup:result.packageBackup};
    assert.equal(record.packageBackup.mode,'directory');
    assert(record.packageBackup.size>105*1024*1024);
    assert.equal(record.packageBackup.data,undefined);
    assert(record.packageBackup.stream.chunks>200);
    const volume=packageVolume([record]);
    assert.equal(volume.size,record.packageBackup.size);assert(volume.large);
    const envelope=await seal(snap([record]),password);
    assert(envelope.length<10000);
    const reopened=await openSnapshot(envelope,password);
    assert.equal(reopened.extensions[0].packageBackup.stream.root,record.packageBackup.stream.root);
    const offline=await exportOfflinePackageBundle(cache,envelope,[record],password,packageObjectStore(cache));
    const key=await packageKey(password,salt);
    try{
      const lines=createInterface({input:createReadStream(offline),crlfDelay:Infinity});let n=0;
      for await(const line of lines){
        n++;if(n===1){assert.equal(line,'HANAKOSYNC-PACKAGES-1');continue;}
        if(n===2){assert.equal(JSON.parse(line).envelope,envelope);continue;}
        const tab=line.indexOf('\t'),id=line.slice(0,tab),text=line.slice(tab+1);
        assert.equal(tab,64);const {raw}=decryptPackageObject(key,id,text);raw.fill(0);
        await packageObjectStore(receiver).put(id,text);
      }
      const exported=await exportPackageFile(receiver,record,key,id=>packageObjectStore(receiver).get(id));
      assert.equal((await lstat(exported.path)).size,record.packageBackup.size);
      assert.equal(await digestFile(exported.path),record.packageBackup.sha256);
    }finally{key.fill(0);}
  }finally{await rm(home,{recursive:true,force:true});}
});

test('GitHub package object retry and restart reuse stable ciphertext; root remains unchanged until all objects are present',async()=>{
  const home=await mkdtemp(join(tmpdir(),'hana-stream-resume-'));
  try{
    const key=await packageKey(password,salt),store=packageObjectStore(home);
    async function* source(){
      for(let n=0;n<5;n++){const b=Buffer.alloc(PACKAGE_PART,n+1);if(n===0)b.writeUInt32LE(0x04034b50);yield b;}
    }
    let a,b;
    try{a=await stagePackageStream(source(),key,salt,store);b=await stagePackageStream(source(),key,salt,store);}finally{key.fill(0);}
    assert.deepEqual(a,b);
    const record={...pkg,packageBackup:{mode:'archive',name:'app-large-1.zip',...a}};
    const remote=new Map(),puts=new Map();let seq=0,failAfter=2,failed=false,loseOnce=true;
    const fetcher=async(url,opt)=>{
      const path=url.split('/contents/')[1];if(!path)return Response.json({private:true,default_branch:'main'});
      const old=remote.get(path);
      if(opt.method==='PUT'){
        if(path.startsWith('hanako-sync-packages/')&&failAfter===0){failed=true;return new Response(null,{status:503});}
        const body=JSON.parse(opt.body);
        if((body.sha??null)!==(old?.sha??null))return new Response(null,{status:409});
        const sha='sha-'+(++seq);remote.set(path,{sha,content:body.content});puts.set(path,(puts.get(path)||0)+1);
        if(path.startsWith('hanako-sync-packages/')){
          if(failAfter>0)failAfter--;
          if(loseOnce){loseOnce=false;throw Error('response lost after write');}
        }
        return Response.json({content:{sha}});
      }
      return old?Response.json({...old,type:'file',encoding:'base64',size:Buffer.from(old.content,'base64').length}):new Response(null,{status:404});
    };
    const gh=client('owner/private','fake-token-123456789',fetcher);
    const oldEnvelope=await seal(snap([]),password),first=await gh.write(oldEnvelope,null);
    const send=()=>uploadPackageObjects([record],password,store,(id,text)=>gh.putPackageObject(id,text));
    await assert.rejects(send());assert(failed);
    assert.equal((await gh.read()).sha,first.sha);
    const previouslyUploaded=[...remote.keys()].filter(x=>x.startsWith('hanako-sync-packages/'));
    assert.equal(previouslyUploaded.length,2);
    failAfter=-1;
    const resumed=await send();assert.equal(resumed.reused,2);
    assert.equal(resumed.uploaded,4); // five raw chunks and one index page
    for(const path of previouslyUploaded)assert.equal(puts.get(path),1);
    const nextEnvelope=await seal(snap([record]),password);
    await gh.write(nextEnvelope,first.sha);
    const read=await openSnapshot((await gh.read()).envelope,password);
    const restoreKey=await packageKey(password,salt);
    try{
      const output=await exportPackageFile(home,read.extensions[0],restoreKey,id=>gh.readPackageObject(id));
      assert.equal(await digestFile(output.path),a.sha256);
      const chunks=[];for await(const x of packageObjects(record,restoreKey,id=>store.get(id)))chunks.push(x.id);
      const firstId=chunks[0],text=await store.get(firstId);
      const corrupt=JSON.parse(text);corrupt.a=Buffer.alloc(16,1).toString('base64');
      assert.throws(()=>decryptPackageObject(restoreKey,firstId,JSON.stringify(corrupt)));
    }finally{restoreKey.fill(0);}
  }finally{await rm(home,{recursive:true,force:true});}
});
