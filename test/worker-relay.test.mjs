import {test} from 'node:test';
import assert from 'node:assert/strict';
import worker, {RelayRoom} from '../cloudflare/relay.mjs';
import {relayKeys, sealFrame, openFrame, relayEndpoint} from '../docs/worker-relay.js';

test('relay frames encrypt metadata and binary data; reject tampering, replay and wrong direction', async () => {
  const secret = crypto.getRandomValues(new Uint8Array(32));
  const host = await relayKeys(secret,true), guest = await relayKeys(secret,false);
  assert.equal(host.roomId,guest.roomId);
  assert.equal(host.code,guest.code);
  const text = 'English-秘密のファイル名.txt';
  const first = await sealFrame(host.out,0,1,text);
  assert.equal(Buffer.from(first).includes(Buffer.from(text)),false);
  assert.deepEqual(await openFrame(guest.incoming,0,first.buffer),{kind:1,data:text});
  await assert.rejects(openFrame(guest.incoming,1,first.buffer));
  await assert.rejects(openFrame(host.incoming,0,first.buffer));
  first[15] ^= 1;
  await assert.rejects(openFrame(guest.incoming,0,first.buffer));
  const binary = crypto.getRandomValues(new Uint8Array(32768));
  const second = await sealFrame(guest.out,0,2,binary);
  assert.deepEqual(new Uint8Array((await openFrame(host.incoming,0,second.buffer)).data),binary);
});

test('relay config rejects unsafe endpoints and app origin gates Worker requests', async () => {
  const origin = 'https://daichingale.github.io';
  const endpoint = 'https://qrdrop-relay.test.workers.dev';
  assert.equal(relayEndpoint(endpoint,origin),endpoint);
  for (const bad of ['https://workers.dev.evil.test','http://test.workers.dev','https://qrdrop.x.workers.dev/path','https://x:y@qrdrop.x.workers.dev']) {
    assert.equal(relayEndpoint(bad,origin),null);
  }
  const env = {APP_ORIGIN:origin};
  assert.equal((await worker.fetch(new Request(endpoint+'/v1/health'),env)).status,403);
  const health = await worker.fetch(new Request(endpoint+'/v1/health',{headers:{Origin:origin}}),env);
  assert.equal(health.headers.get('Access-Control-Allow-Origin'),origin);
  assert.equal((await health.json()).protocol,'qrdrop-relay-v1');
});

test('room relays only binary ciphertext and stops at expiry or byte limit', () => {
  const inbound = [];
  const peer = {readyState:1,send:value=>inbound.push(value)};
  let state = {paired:true,opposite:'guest',bytes:0,expires:Date.now()+10000};
  let closed = 0;
  const socket = {deserializeAttachment:()=>state,serializeAttachment:value=>{state=value;},close:()=>{closed++;}};
  const room = new RelayRoom({getWebSockets:()=>[peer]});
  const ciphertext = new ArrayBuffer(40);
  room.webSocketMessage(socket,ciphertext);
  assert.equal(inbound[0],ciphertext);
  assert.equal(state.bytes,40);
  room.webSocketMessage(socket,'plaintext');
  state.bytes = 72 * 1024 * 1024;
  room.webSocketMessage(socket,ciphertext);
  state.bytes = 0;
  state.expires = Date.now()-1;
  room.webSocketMessage(socket,ciphertext);
  assert.equal(closed,3);
  assert.equal(inbound.length,1);
});
