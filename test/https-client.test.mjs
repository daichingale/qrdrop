import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
const source=await readFile(new URL('../docs/https-transfer.js',import.meta.url),'utf8');
const {encryptFile,decryptFile}=await import('data:text/javascript;base64,'+Buffer.from(source).toString('base64'));
test('AES-GCM round trip, Japanese filename, wrong key and tampering',async()=>{
  const key=crypto.getRandomValues(new Uint8Array(32));
  const file=new File([new Uint8Array([0,1,2,255]),'PDF test'],'授業資料.pdf');
  const cipher=await encryptFile(file,key);
  const bytes=new Uint8Array(await cipher.arrayBuffer());
  const restored=await decryptFile(bytes,key);
  assert.equal(restored.name,file.name);
  assert.deepEqual(new Uint8Array(await restored.blob.arrayBuffer()),new Uint8Array(await file.arrayBuffer()));
  assert.notDeepEqual(new Uint8Array(await (await encryptFile(file,key)).arrayBuffer()),bytes);
  await assert.rejects(decryptFile(bytes,crypto.getRandomValues(new Uint8Array(32))));
  const tampered=bytes.slice();tampered[tampered.length-1]^=1;
  await assert.rejects(decryptFile(tampered,key));
  await assert.rejects(encryptFile({size:32*1024*1024+1},key),/32 MiB/);
});

test('UI requires explicit consent and reports missing backend before reading file contents',async()=>{
  const {initHttpsTransfer}=await import('data:text/javascript;base64,'+Buffer.from(source).toString('base64'));
  const ids=new Map(),old={document:globalThis.document,window:globalThis.window,location:globalThis.location,fetch:globalThis.fetch};
  let calls=0,reads=0;
  const element=id=>{if(!ids.has(id))ids.set(id,{textContent:'',value:'',checked:false,disabled:false,files:[],classList:{add(){},remove(){}},removeAttribute(){},scrollIntoView(){}});return ids.get(id);};
  globalThis.document={getElementById:element};globalThis.window={addEventListener(){}};globalThis.location={origin:'https://approved.example',pathname:'/',hash:''};
  globalThis.fetch=async()=>{calls++;return new Response('',{status:404});};
  try{
    initHttpsTransfer(()=>'<svg/>');
    element('https-file').files=[{size:16,name:'test',arrayBuffer(){reads++;throw Error('should never read');}}];element('https-token').value='test';
    assert.equal(calls,0);assert.equal(element('https-receive').disabled,true);
    await element('https-upload').onclick();
    assert.equal(calls,0);assert.match(element('https-status').textContent,/同意/);
    element('https-consent').checked=true;
    await element('https-upload').onclick();
    assert.equal(calls,1);assert.equal(reads,0);assert.match(element('https-status').textContent,/未設定/);
    assert.equal(element('https-upload').disabled,false);
    assert.equal(element('https-server').textContent,'https://approved.example');
  }finally{for(const [k,v]of Object.entries(old)){if(v===undefined)delete globalThis[k];else globalThis[k]=v;}}
});
