import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile,stat} from 'node:fs/promises';
import {runInNewContext} from 'node:vm';

test('published offline asset list and module imports resolve under the project subpath',async()=>{
  const root=new URL('../docs/',import.meta.url),sw=await readFile(new URL('sw.js',root),'utf8');
  const match=sw.match(/const FILES = (\[[\s\S]*?\]);/);assert.ok(match);
  const assets=runInNewContext(match[1]);
  for(const asset of assets){const s=await stat(new URL(asset,root));assert.ok(asset==='./'?s.isDirectory():s.isFile(),asset);}
  for(const file of ['app.js','optical.js','connection.js','https-transfer.js','ice.js','store.js','peers.js']){
    const text=await readFile(new URL(file,root),'utf8');
    for(const [,path] of text.matchAll(/(?:from\s+|import\s*)['"](\.\/?[^'"]+)['"]/g)){
      assert.ok((await stat(new URL(path,new URL(file,root)))).isFile(),file+': '+path);
    }
  }
  const html=await readFile(new URL('index.html',root),'utf8');
  assert.match(html,/2026\.12\.25\.1/);
  for (const [,path] of html.matchAll(/<(?:script type="module" src|link rel="stylesheet" href)="([^"]+)"/g)) {
    assert.ok(assets.some(asset=>new URL(asset,root).href===new URL(path,root).href),path+' must work offline');
  }
  assert.match(html,/<script type="module" src="app.js"><\/script>/);
});
