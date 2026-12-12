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
  assert.equal(m.icon,'assets/icon.png');
  const icon=readFileSync(resolve(root,m.icon));
  assert(icon.length>33);
  assert.equal(icon.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
  assert(icon.readUInt32BE(16)>0 && icon.readUInt32BE(20)>0);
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
