import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createTransferServer} from '../server/https-transfer.mjs';
const source=await readFile(new URL('../docs/https-transfer.js',import.meta.url),'utf8');
const {encryptFile,decryptFile,uploadChunks,downloadChunks,capabilities}=await import('data:text/javascript;base64,'+Buffer.from(source).toString('base64'));

test('real client/server: interrupted committed upload, download resume, authenticated deletion and tampering',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'qrdrop-resume-')),origin='https://approved.example',token='test-only-random-upload-key-123456';
  const server=await createTransferServer({dir,origin,token});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const base='http://127.0.0.1:'+server.address().port;
  const originalFetch=globalThis.fetch,oldLocation=globalThis.location;
  globalThis.location={origin,pathname:'/'};
  let loseChunk=true,loseFinish=true,downloadCalls=0,interruptDownload=false;
  globalThis.fetch=async(url,opts)=>{
    const path=new URL(url).pathname;
    const res=await originalFetch(base+path,{...opts,headers:{...opts.headers,Origin:origin}});
    if(path.includes('/chunk/')&&loseChunk){loseChunk=false;await res.arrayBuffer();throw new TypeError('lost response after commit');}
    if(path.includes('/finish/')&&loseFinish){loseFinish=false;await res.arrayBuffer();throw new TypeError('lost finish response');}
    if(path.includes('/download/')){downloadCalls++;if(interruptDownload&&downloadCalls===2){await res.arrayBuffer();throw new TypeError('offline');}}
    return res;
  };
  try{
    assert.equal((await capabilities()).chunkBytes,1024*1024);
    const file=new File([Buffer.alloc(2*1024*1024+321,71)],'学校資料.txt'),key=crypto.getRandomValues(new Uint8Array(32));
    const item={body:await encryptFile(file,key)};
    await assert.rejects(uploadChunks(item,'wrong'),/キー/);
    await assert.rejects(uploadChunks(item,token),/通信できません/);
    assert.match(item.id,/^[a-f0-9]{48}$/);
    const progress=[];
    await assert.rejects(uploadChunks(item,token,{progress:(n)=>progress.push(n)}),/通信できません/);
    assert.equal(progress[0],1024*1024); // committed chunk is never appended twice
    await uploadChunks(item,token); // finish is idempotent after its response is lost
    const incoming={id:item.id};interruptDownload=true;
    await assert.rejects(downloadChunks(incoming),/通信できません/);
    assert.equal(incoming.offset,1024*1024);
    interruptDownload=false;
    const bytes=await downloadChunks(incoming);
    assert.deepEqual(Buffer.from(await (await decryptFile(bytes,key)).blob.arrayBuffer()),Buffer.from(await file.arrayBuffer()));
    const bad=bytes.slice();bad[1024*1024]^=1;await assert.rejects(decryptFile(bad,key));
    const revoke=await originalFetch(base+'/api/https-transfer/revoke/'+item.id,{method:'POST',headers:{Origin:origin,'X-QRDrop-Upload-Key':token}});
    assert.equal(revoke.status,204);
    await assert.rejects(downloadChunks({id:item.id}),/期限切れ/);
    globalThis.fetch=async()=>new Response('<html>Pages</html>',{status:404});
    await assert.rejects(capabilities(),/未設定/);
  }finally{globalThis.fetch=originalFetch;if(oldLocation===undefined)delete globalThis.location;else globalThis.location=oldLocation;server.closeAllConnections();await new Promise(r=>server.close(r));await rm(dir,{recursive:true,force:true});}
});

test('partial sessions: offset conflict, capacity reservation, expiry, revoke and origin/auth checks',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'qrdrop-limits-')),origin='https://approved.example',token='test-only-random-upload-key-123456';
  const server=await createTransferServer({dir,origin,token,ttl:1000,cap:128});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const base='http://127.0.0.1:'+server.address().port+'/api/https-transfer/';
  const call=(path,headers={},body)=>fetch(base+path,{method:'POST',headers:{Origin:origin,'X-QRDrop-Upload-Key':token,...headers},body});
  try{
    assert.equal((await call('start',{'X-QRDrop-Size':'128',Origin:'https://other.example'})).status,403);
    assert.equal((await call('start',{'X-QRDrop-Size':'128','X-QRDrop-Upload-Key':'wrong'})).status,401);
    const {id}=await (await call('start',{'X-QRDrop-Size':'128'})).json();
    assert.equal((await call('start',{'X-QRDrop-Size':'32'})).status,507);
    assert.equal((await call('chunk/'+id,{'X-QRDrop-Offset':'1'},Buffer.alloc(64))).status,409);
    assert.equal((await call('finish/'+id)).status,409);
    assert.equal((await call('chunk/'+id,{'X-QRDrop-Offset':'0'},Buffer.alloc(129))).status,413);
    assert.equal((await call('chunk/'+id,{'X-QRDrop-Offset':'0'},Buffer.alloc(64))).status,200);
    assert.equal((await call('download/'+id)).status,404); // partial ciphertext cannot be shared
    await new Promise(r=>setTimeout(r,1100));
    assert.equal((await call('status/'+id)).status,404);
    const next=await (await call('start',{'X-QRDrop-Size':'128'})).json();
    assert.equal((await call('revoke/'+next.id)).status,204);
    assert.equal((await call('status/'+next.id)).status,404);
    assert.equal((await call('start',{'X-QRDrop-Size':'128'})).status,201);
  }finally{server.closeAllConnections();await new Promise(r=>server.close(r));await rm(dir,{recursive:true,force:true});}
});

test('restart discards partial sessions, retains completed ciphertext and original TTL',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'qrdrop-restart-')),origin='https://approved.example',token='test-only-random-upload-key-123456';
  let server;
  const open=async()=>{server=await createTransferServer({dir,origin,token});await new Promise(r=>server.listen(0,'127.0.0.1',r));return 'http://127.0.0.1:'+server.address().port+'/api/https-transfer/';};
  const close=async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));};
  let base=await open();
  const call=(path,headers={},body)=>fetch(base+path,{method:'POST',headers:{Origin:origin,'X-QRDrop-Upload-Key':token,...headers},body});
  try{
    const partial=await (await call('start',{'X-QRDrop-Size':'64'})).json();
    const complete=await (await call('start',{'X-QRDrop-Size':'64'})).json();
    await call('chunk/'+complete.id,{'X-QRDrop-Offset':'0'},Buffer.alloc(64,1));
    const done=await (await call('finish/'+complete.id)).json();assert.equal(done.expiresAt,complete.expiresAt);
    assert.equal((await call('download/'+complete.id,{'X-QRDrop-Offset':'64'})).status,416);
    await close();base=await open();
    assert.equal((await call('status/'+partial.id)).status,404);
    const state=await (await call('status/'+complete.id)).json();assert.equal(state.complete,true);assert.ok(Math.abs(state.expiresAt-complete.expiresAt)<2);
    const res=await call('download/'+complete.id,{'X-QRDrop-Offset':'0'});assert.equal(res.status,200);assert.equal((await res.arrayBuffer()).byteLength,64);
  }finally{await close();await rm(dir,{recursive:true,force:true});}
});
