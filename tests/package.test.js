import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,statSync} from 'node:fs';
import {resolve,dirname,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const read=p=>readFileSync(resolve(root,p),'utf8');
test('v2 manifest has real card face asset, UI entry, and matching package version',()=>{
  const m=JSON.parse(read('manifest.json'));
  assert.equal(m.manifestVersion,2);
  assert.equal(m.version,JSON.parse(read('package.json')).version);
  assert(statSync(resolve(root,m.entry)).isFile());
  for(const card of m.contributes.cards){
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
