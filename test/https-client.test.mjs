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
