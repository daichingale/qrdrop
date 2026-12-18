import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createTransferServer} from '../server/https-transfer.mjs';
test('authorized upload, download, expiry, revoke, size and origin controls',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'qrdrop-test-')),origin='https://approved.example',token='test-only-random-upload-key-123456';
  const s=await createTransferServer({dir,origin,token,ttl:2000});
  await new Promise(r=>s.listen(0,'127.0.0.1',r));
  const base='http://127.0.0.1:'+s.address().port+'/api/https-transfer/';
  const ciphertext=Buffer.alloc(128,73);
  const call=(path,opts={})=>fetch(base+path,{method:'POST',...opts,headers:{Origin:origin,...opts.headers}});
  const upload=(key=token,body=ciphertext)=>call('upload',{headers:{'Content-Type':'application/octet-stream','X-QRDrop-Upload-Key':key},body});
  try{
    for (const [file, type] of [['ui.css','text/css'], ['install-app.mjs','text/javascript']]) {
      const asset = await fetch(new URL('/'+file,base));
      assert.equal(asset.status,200);
      assert.match(asset.headers.get('content-type'),new RegExp('^'+type));
      await asset.text();
    }
    assert.equal((await upload('bad')).status,401);
    assert.equal((await call('upload',{headers:{Origin:'https://other.example'}})).status,403);
    assert.equal((await upload(token,Buffer.alloc(1))).status,413);
    const res=await upload();assert.equal(res.status,201);
    const {id}=await res.json();assert.match(id,/^[a-f0-9]{48}$/);
    assert.deepEqual(await readdir(dir),[id+'.enc']);
    const get=await call('download/'+id);assert.equal(get.status,200);assert.match(get.headers.get('cache-control'),/no-store/);
    assert.deepEqual(Buffer.from(await get.arrayBuffer()),ciphertext);
    assert.equal((await call('revoke/'+id)).status,401);
    assert.equal((await call('revoke/'+id,{headers:{'X-QRDrop-Upload-Key':token}})).status,204);
    assert.equal((await call('download/'+id)).status,404);
    const again=await (await upload()).json();await new Promise(r=>setTimeout(r,2200));
    assert.equal((await call('download/'+again.id)).status,404);
  }finally{s.closeAllConnections();await new Promise(r=>s.close(r));await rm(dir,{recursive:true,force:true});}
});
