import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {runInNewContext} from 'node:vm';
const source=await readFile(new URL('../docs/sw.js',import.meta.url),'utf8');
function harness(){
  const handlers={},removed=[],storage=new Map();let network=0;
  const cache={match:async key=>storage.get(String(key)),addAll:async()=>{}};
  const context={URL,Promise,console,location:{origin:'https://approved.example'},self:{registration:{scope:'https://approved.example/qrdrop/'},addEventListener:(name,fn)=>{handlers[name]=fn;},skipWaiting(){},clients:{claim(){}}},caches:{open:async()=>cache,keys:async()=>['qrdrop-v14','qrdrop-v15','another-app'],delete:async key=>{removed.push(key);return true;}},fetch:()=>{network++;return Promise.reject(Error('network unavailable'));}};
  runInNewContext(source+';globalThis.assets=FILES;globalThis.version=C;',context);
  return {handlers,removed,storage,context,network:()=>network};
}
test('offline cached app navigation, query URL and optical module never wait on network',async()=>{
  const h=harness();
  for(const path of ['','optical.js','pkg/qrdrop_core_bg.wasm']){
    const url='https://approved.example/qrdrop/'+path,reply={body:'cached '+path};h.storage.set(url,reply);
    let promise;h.handlers.fetch({request:{url:url+'?offline=1',method:'GET'},respondWith:p=>{promise=p;}});
    assert.equal(await promise,reply);
  }
  assert.equal(h.network(),0);
});
test('offline status checks every required asset; incomplete cache cannot report ready',async()=>{
  const h=harness(),scope='https://approved.example/qrdrop/';
  const status=async()=>{let result,promise;h.handlers.message({data:{type:'QRDROP_OFFLINE_STATUS'},ports:[{postMessage:v=>{result=v;}}],waitUntil:p=>{promise=p;}});await promise;return result;};
  assert.equal((await status()).ready,false);
  for(const asset of h.context.assets)h.storage.set(new URL(asset,scope).href,{ok:true});
  assert.equal((await status()).ready,true);h.storage.delete(scope+'optical.js');assert.equal((await status()).ready,false);
});
test('service worker never caches API or external traffic and keeps unrelated apps caches',async()=>{
  const h=harness();
  for(const url of ['https://approved.example/api/https-transfer/status/id','https://other.example/optical.js']){
    let handled=false;h.handlers.fetch({request:{url,method:'GET'},respondWith:()=>{handled=true;}});assert.equal(handled,false);
  }
  let promise;h.handlers.activate({waitUntil:p=>{promise=p;}});await promise;assert.deepEqual(h.removed,['qrdrop-v14','qrdrop-v15']);
});
