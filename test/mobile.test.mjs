import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {runInNewContext} from 'node:vm';
const load=async p=>import('data:text/javascript;base64,'+Buffer.from(await readFile(new URL(p,import.meta.url))).toString('base64'));
const connection=await load('../docs/connection.js');
const {payloadBytes,waitForCandidates,screenAwake,writableLane}=connection;
const tick=()=>new Promise(r=>setImmediate(r));
class Peer extends EventTarget {
  iceGatheringState='gathering';connectionState='new';sctp={maxMessageSize:16384};
  getConfiguration(){return this.config||{iceServers:[]};}
}
test('mobile SCTP framing includes header and respects smaller negotiated limits',()=>{
  for(const limit of [0,Infinity,65536,16384,1024]){
    const n=payloadBytes({sctp:{maxMessageSize:limit}});
    assert.ok(n+16<=16384);if(Number.isFinite(limit)&&limit>0)assert.ok(n+16<=limit);
  }
  assert.throws(()=>payloadBytes({sctp:{maxMessageSize:16}}));
});
test('QR ICE waits for late mobile candidates and ends on complete, close or deadline',async()=>{
  const peer=new Peer();let finished=false;
  const result=waitForCandidates(peer,{timeoutMs:1000}).then(()=>{finished=true;});
  peer.dispatchEvent(new Event('icecandidate'));await tick();assert.equal(finished,false);
  peer.iceGatheringState='complete';peer.dispatchEvent(new Event('icegatheringstatechange'));await result;
  const closed=new Peer(),pending=waitForCandidates(closed,{timeoutMs:1000});closed.connectionState='closed';closed.dispatchEvent(new Event('connectionstatechange'));await pending;
  await waitForCandidates(new Peer(),{timeoutMs:5});
});
test('mobile background/foreground releases and reacquires wake lock without leaking pending requests',async()=>{
  const doc={hidden:false};let needed=true,calls=0,releases=0,resolve;
  const sentinel=()=>Object.assign(new EventTarget(),{release:async()=>{releases++;}});
  const nav={wakeLock:{request:async()=>{calls++;return sentinel();}}};
  const wake=screenAwake(nav,doc,()=>needed);
  await wake.sync();await wake.sync();assert.equal(calls,1);
  doc.hidden=true;await wake.sync();assert.equal(releases,1);
  doc.hidden=false;await wake.sync();assert.equal(calls,2);
  needed=false;await wake.sync();assert.equal(releases,2);
  let pendingNeeded=true;
  const pending=screenAwake({wakeLock:{request:()=>new Promise(r=>{resolve=r;})}},doc,()=>pendingNeeded);
  const request=pending.sync();pending.release();pendingNeeded=false;resolve(sentinel());await request;assert.equal(releases,3);
  await screenAwake({},doc,()=>true).sync();
});
test('backpressure resumes on drainage and rejects when all channels close or stall',async()=>{
  const lane=Object.assign(new EventTarget(),{readyState:'open',bufferedAmount:100});
  const wait=writableLane([lane],10,1000);lane.bufferedAmount=0;lane.dispatchEvent(new Event('bufferedamountlow'));assert.equal(await wait,lane);
  lane.bufferedAmount=100;const closed=writableLane([lane],10,1000);lane.readyState='closed';lane.dispatchEvent(new Event('close'));await assert.rejects(closed,/closed/);
  lane.readyState='open';await assert.rejects(writableLane([lane],10,5),/応答/);
});

const appSource=(await readFile(new URL('../docs/app.js',import.meta.url),'utf8')).replace(/^import .*;\r?\n/gm,'').split('// ------------------------------------------------------------------ wiring')[0];
function harness(){
  const elements=new Map(),peers=[],channels=[],network=[];
  const el=id=>{if(!elements.has(id))elements.set(id,{value:'',checked:false,textContent:'',innerHTML:'',classList:{add(){},remove(){},toggle(){},contains(){return true;}},getContext(){return {};},play:async()=>{},srcObject:null});return elements.get(id);};
  class RTC extends Peer {
    constructor(config){super();this.config=config;peers.push(this);}
    createDataChannel(){const ch=Object.assign(new EventTarget(),{readyState:'connecting',bufferedAmount:0,close(){this.readyState='closed';},send(v){channels.push(v);}});return ch;}
    async createOffer(){return {type:'offer',sdp:'test'};}
    async setLocalDescription(sdp){this.localDescription=sdp;}
    close(){this.connectionState='closed';this.dispatchEvent(new Event('connectionstatechange'));}
  }
  const context={...connection,console,TextEncoder,TextDecoder,URL,URLSearchParams,crypto,Uint8Array,DataView,Blob,File,Map,Set,Promise,performance,setTimeout,clearTimeout,
    navigator:{userAgent:'Android',onLine:true,mediaDevices:{}},document:{hidden:false,getElementById:el,createElement:()=>el('canvas')},window:{scrollTo(){}},matchMedia:()=>({matches:false}),location:{origin:'https://approved.example',pathname:'/',hostname:'approved.example'},
    RTCPeerConnection:RTC,packWithRelay:()=> 'QD1|test',packLegacy(){},unpackLegacy(){},unpackWithRelay(){},kindWithRelay(){},qr_svg:s=>s,b64u:b=>Buffer.from(b).toString('base64url'),
    closeAll(){},canResume:()=>false,EventSource:class{constructor(url){network.push(url);}close(){}},
  };
  runInNewContext(appSource+`;globalThis.api={startHost,startLocalTransfer,reset,startScan,sendAll,acceptAnswer,stopAuto,remember:()=>{peerInfo={id:"saved-phone"};peers=[{id:"saved-phone",topic:"test-topic"}];sending=[{_ui:{err(){}}}];},state:()=>({pc,dc,myLink,autoPeer}),transfer:(p,ch,files)=>{pc=p;dc=ch;lanes=[ch];outQueue=files;},};`,context);
  return {context,api:context.api,el,peers,channels,network};
}
test('cancel during ICE gathering never resurrects QR/listener; offline QR makes no external connection',async()=>{
  const h=harness(),task=h.api.startHost();await tick();assert.equal(h.peers.length,1);
  h.api.reset();await task;assert.equal(h.api.state().pc,null);assert.equal(h.network.length,0);assert.equal(h.api.state().myLink,'');
  h.el('o-nonet').checked=true;
  const manual=h.api.startHost();await tick();const peer=h.peers[1];peer.iceGatheringState='complete';peer.dispatchEvent(new Event('icegatheringstatechange'));await manual;
  assert.equal(h.network.length,0);assert.ok(!h.api.state().myLink.includes('&k='));h.api.reset();
});
test('cancel while camera permission is pending stops the late camera stream',async()=>{
  const h=harness();let resolve,stopped=0;
  h.context.navigator.mediaDevices.getUserMedia=()=>new Promise(r=>{resolve=r;});
  const scan=h.api.startScan('offer');h.api.reset();
  resolve({getTracks:()=>[{stop(){stopped++;}}]});await scan;
  assert.equal(stopped,1);assert.equal(h.el('cam').srcObject,null);
});
test('actual P2P sender frames mobile file losslessly within 16 KiB including headers',async()=>{
  const h=harness(),core=await load('../docs/pkg/qrdrop_core.js');core.initSync({module:await readFile(new URL('../docs/pkg/qrdrop_core_bg.wasm',import.meta.url))});h.context.Hasher=core.Hasher;
  const data=Buffer.alloc(100123);for(let i=0;i<data.length;i++)data[i]=i%251;
  const file=new File([data],'mobile.bin');file._ui={prog(){},wait(){},err(m){throw Error(m);}};
  const files=[file];files.batch=42;
  const packets=[],channel={readyState:'open',bufferedAmount:0,send:v=>packets.push(v)},peer={sctp:{maxMessageSize:16384}};
  h.api.transfer(peer,channel,files);await h.api.sendAll({});
  const restored=Buffer.alloc(data.length);let received=0;
  for(const packet of packets.filter(p=>typeof p!=='string')){
    assert.ok(packet.byteLength<=16384);const view=new DataView(packet.buffer);assert.equal(view.getUint32(0),42);assert.equal(view.getUint32(4),0);
    restored.set(packet.subarray(16),view.getFloat64(8));received+=packet.byteLength-16;
  }
  assert.equal(received,data.length);assert.deepEqual(restored,data);
  const done=JSON.parse(packets.find(p=>typeof p==='string'));const hasher=new core.Hasher();hasher.update(data);assert.equal(done.hash,hasher.finalize_hex());hasher.free();
});

test('duplicate answer and late answer after cancellation never replace the active connection',async()=>{
  const h=harness();let resolve,calls=0;
  const peer={sctp:{maxMessageSize:16384},setRemoteDescription:()=>{calls++;return new Promise(r=>{resolve=r;});},close(){}};
  h.api.transfer(peer,{readyState:'connecting',close(){}},[]);
  const first=h.api.acceptAnswer('answer');await h.api.acceptAnswer('answer');assert.equal(calls,1);
  h.api.reset();resolve();await first;assert.equal(h.api.state().pc,null);
});


test('rapid background/foreground during pending wake lock request reacquires once',async()=>{
  const doc={hidden:false};let resolve,calls=0,releases=0;
  const sentinel=()=>Object.assign(new EventTarget(),{release:async()=>{releases++;}});
  const nav={wakeLock:{request:()=>{calls++;return calls===1?new Promise(r=>{resolve=r;}):Promise.resolve(sentinel());}}};
  const wake=screenAwake(nav,doc,()=>true),first=wake.sync();
  doc.hidden=true;await wake.sync();doc.hidden=false;await wake.sync();
  resolve(sentinel());await first;
  assert.equal(calls,2);assert.equal(releases,1);wake.release();assert.equal(releases,2);
});
test('failed ICE during an accepted transfer preserves remembered-peer auto reconnect',async()=>{
  const h=harness(),task=h.api.startHost();await tick();const peer=h.peers[0];
  peer.iceGatheringState='complete';peer.dispatchEvent(new Event('icegatheringstatechange'));await task;
  h.api.remember();peer.connectionState='failed';peer.onconnectionstatechange();
  assert.equal(h.api.state().pc,null);assert.equal(h.api.state().autoPeer,'saved-phone');
  h.api.stopAuto();
});


test('hotspot photo/video entry forces local ICE and an offline app-camera QR, without external listeners',async()=>{
  const h=harness();
  h.el('o-turn-url').value='turns:approved.example:443?transport=tcp';h.el('o-turn-user').value='user';h.el('o-turn-pass').value='password';h.el('o-turn-only').checked=true;
  const task=h.api.startLocalTransfer('host');await tick();const peer=h.peers[0];
  assert.equal(h.el('o-nonet').checked,true);assert.equal(peer.getConfiguration().iceServers.length,0);
  peer.iceGatheringState='complete';peer.dispatchEvent(new Event('icegatheringstatechange'));await task;
  assert.equal(h.network.length,0);assert.match(h.el('show-qr').innerHTML,/^#c=/);assert.match(h.el('show-qr').innerHTML,/&n=1$/);assert.ok(!h.el('show-qr').innerHTML.includes('&k='));h.api.reset();
});
test('large P2P video resumes from receiver offset across read slices with exact bytes and whole-file hash',async()=>{
  const h=harness(),core=await load('../docs/pkg/qrdrop_core.js');core.initSync({module:await readFile(new URL('../docs/pkg/qrdrop_core_bg.wasm',import.meta.url))});h.context.Hasher=core.Hasher;
  const data=Buffer.alloc(6*1024*1024+517);for(let i=0;i<data.length;i++)data[i]=i%251;
  const file=new File([data],'video.mp4');file._ui={prog(){},wait(){},err(m){throw Error(m);}};
  const files=[file];files.batch=93;const start=700003,restored=Buffer.from(data);restored.fill(0,start);
  let received=0,done;
  const channel={readyState:'open',bufferedAmount:0,send:packet=>{
    if(typeof packet==='string'){done=JSON.parse(packet);return;}
    const view=new DataView(packet.buffer),offset=view.getFloat64(8);
    assert.ok(offset>=start);assert.ok(packet.byteLength<=16384);assert.equal(view.getUint32(0),93);
    restored.set(packet.subarray(16),offset);received+=packet.byteLength-16;
  }};
  h.api.transfer({sctp:{maxMessageSize:16384}},channel,files);await h.api.sendAll({0:start});
  assert.equal(received,data.length-start);assert.deepEqual(restored,data);
  const hasher=new core.Hasher();hasher.update(data);assert.equal(done.hash,hasher.finalize_hex());hasher.free();
});
