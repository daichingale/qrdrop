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
  assert.equal((await waitForCandidates(new Peer(),{timeoutMs:5})).complete,false);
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
function harness(overrides={}){
  const elements=new Map(),peers=[],channels=[],network=[];
  const el=id=>{if(!elements.has(id))elements.set(id,{value:'',checked:false,textContent:'',innerHTML:'',classList:{add(){},remove(){},toggle(){},contains(){return true;}},getContext(){return {};},setAttribute(){},focus(){this.focused=true;},play:async()=>{},srcObject:null});return elements.get(id);};
  class RTC extends Peer {
    constructor(config){super();this.config=config;peers.push(this);}
    createDataChannel(){const ch=Object.assign(new EventTarget(),{readyState:'connecting',bufferedAmount:0,close(){this.readyState='closed';},send(v){channels.push(v);}});return ch;}
    async createOffer(){return {type:'offer',sdp:'test'};}
    async createAnswer(){return {type:'answer',sdp:'test'};}
    async setRemoteDescription(description){this.remoteDescription=description;}
    async setLocalDescription(sdp){this.localDescription=sdp;}
    close(){this.connectionState='closed';this.dispatchEvent(new Event('connectionstatechange'));}
  }
  const context={...connection,WORKER_ORIGIN:'',relayEndpoint:()=>null,console,AbortController,TextEncoder,TextDecoder,URL,URLSearchParams,crypto,Uint8Array,DataView,Blob,File,Map,Set,Promise,performance,setTimeout,clearTimeout,
    navigator:{userAgent:'Android',onLine:true,mediaDevices:{}},document:{hidden:false,getElementById:el,createElement:()=>el('canvas')},window:{scrollTo(){}},matchMedia:()=>({matches:false}),location:{origin:'https://approved.example',pathname:'/',hostname:'approved.example'},
    RTCPeerConnection:RTC,init:async()=>{},packWithRelay:()=> 'QD1|test',packLegacy(){},kindLegacy(){},unpackLegacy(){},unpackWithRelay(){},kindWithRelay(){},qr_svg:s=>s,b64u:b=>Buffer.from(b).toString('base64url'),unb64u:s=>new Uint8Array(Buffer.from(s,'base64url')),
    myId:()=> 'test-id',myName:()=> 'Test phone',async closeAll(){},canResume:()=>false,EventSource:class{constructor(url){network.push(url);}close(){}},
  };
  Object.assign(context, overrides);
  runInNewContext(appSource+`;globalThis.api={setupLocalPreference,saveAll,addSaver:link=>savers.push(link),showUsage,prepareCore,copyQrCode,show,showCopyPayload:(code,link='')=>{myCode=code;myLink=link;},startHost,startWorkerRelay,acceptWorkerOffer,startLocalTransfer,startOnlineTransfer,startAutomaticTransfer,retryConnection,offerMode:()=>{scanMode='offer';},handleCode,relayListen,stopRelay,parseJoin,onConnected,connectPeer,reset,startScan,startScanCamera,decodeFrom,sendAll,sendText,offerFiles,readDroppedFiles,addItem,onMessage,acceptIncoming,acceptAnswer,stopAuto,remember:()=>{peerInfo={id:"saved-phone"};peers=[{id:"saved-phone",topic:"test-topic"}];sending=[{_ui:{err(){}}}];},setManualLocal:()=>{$('o-nonet').checked=true;},setSessionLocal:()=>{sessionLocalOnly=true;},setItemRenderer:renderer=>{addItem=renderer;},state:()=>({pc,dc,myLink,autoPeer,lastAttempt,workerSession}),transfer:(p,ch,files)=>{pc=p;dc=ch;lanes=[ch];outQueue=files;},};`,context);
  return {context,api:context.api,el,peers,channels,network};
}
test('the local-only choice survives a fresh page and stays separate from temporary session mode', () => {
  const values = new Map();
  const localStorage = {getItem: key => values.get(key), setItem: (key, value) => values.set(key, value)};
  const first = harness({localStorage});
  first.api.setupLocalPreference();
  assert.equal(first.el('o-nonet').checked, false);
  assert.equal(first.el('local-guide').hidden, true);
  first.api.setSessionLocal();
  first.api.reset();
  assert.equal(values.size, 0);

  first.el('o-nonet').checked = true;
  first.el('o-nonet').onchange();
  const reopened = harness({localStorage});
  reopened.api.setupLocalPreference();
  assert.equal(reopened.el('o-nonet').checked, true);
  assert.equal(reopened.el('local-guide').hidden, false);
  reopened.api.remember();
  reopened.api.reset();
  assert.equal(reopened.network.length, 0);

  reopened.el('o-nonet').checked = false;
  reopened.el('o-nonet').onchange();
  assert.equal(reopened.el('local-guide').hidden, true);
  const automatic = harness({localStorage});
  automatic.api.setupLocalPreference();
  assert.equal(automatic.el('o-nonet').checked, false);
});

test('local-only mode can still be toggled when browser storage is unavailable', () => {
  const blocked = () => { throw new Error('storage unavailable'); };
  const h = harness({localStorage:{getItem:blocked, setItem:blocked}});
  h.api.setupLocalPreference();
  h.el('o-nonet').checked = true;
  h.el('o-nonet').onchange();
  assert.equal(h.el('local-guide').hidden, false);
  assert.equal(h.network.length, 0);
});

test('receive storage is counted only while its settings are visible', async () => {
  let reads = 0;
  const h = harness({canResume: () => true, usage: async () => {
    reads++;
    return {bytes: 2048, files: 2};
  }});
  const options = h.el('advanced-options');
  const details = h.el('turn-settings');
  const home = h.el('v-home');
  let homeHidden = false;
  home.classList.contains = () => homeHidden;

  await h.api.showUsage();
  options.open = true;
  await h.api.showUsage();
  assert.equal(reads, 0);

  details.open = true;
  await h.api.showUsage();
  assert.equal(reads, 1);
  assert.match(h.el('st-usage').textContent, /2\.0 KB.*2件/);

  options.open = false;
  await h.api.showUsage();
  options.open = true;
  homeHidden = true;
  await h.api.showUsage();
  assert.equal(reads, 1);
});

test('clipboard failure exposes the exact local join link or the reply code for manual copy', async () => {
  const h = harness();
  const field = h.el('qr-copy-value');
  h.context.document.activeElement = h.el('b-copy');
  field.select = () => { field.selected = true; };
  h.el('show-status').textContent = '相手の読み取りを待っています…';
  const offlineLink = 'https://approved.example/#c=QD1%7Coffer&n=1';
  h.api.showCopyPayload('QD1|offer', offlineLink);
  h.context.navigator.clipboard = {writeText: async () => { throw new Error('denied'); }};
  await h.api.copyQrCode();
  assert.equal(h.el('qr-copy-fallback').hidden, false);
  assert.equal(field.value, offlineLink);
  assert.ok(field.focused && field.selected);
  assert.match(h.el('qr-copy-status').textContent, /下の欄からコピー/);
  assert.equal(h.el('show-status').textContent, '相手の読み取りを待っています…');

  h.api.show('scan');
  assert.equal(h.el('qr-copy-fallback').hidden, true);
  assert.equal(field.value, '');
  assert.equal(h.el('qr-copy-status').textContent, '');
  h.api.showCopyPayload('QD1|reply');
  delete h.context.navigator.clipboard;
  await h.api.copyQrCode();
  assert.equal(field.value, 'QD1|reply');

  let copied;
  h.context.navigator.clipboard = {writeText: async text => { copied = text; }};
  await h.api.copyQrCode();
  assert.equal(copied, 'QD1|reply');
  assert.equal(h.el('qr-copy-fallback').hidden, true);
  assert.equal(field.value, '');
  assert.equal(h.el('qr-copy-status').textContent, 'コピーしました。');
});

test('a clipboard response from an earlier QR screen cannot reveal an old code', async () => {
  const h = harness();
  let deny;
  h.api.showCopyPayload('QD1|old');
  h.context.navigator.clipboard = {writeText: () => new Promise((_, reject) => { deny = reject; })};
  const pending = h.api.copyQrCode();
  h.api.show('show');
  h.api.showCopyPayload('QD1|new');
  deny(new Error('denied'));
  await pending;
  assert.equal(h.el('qr-copy-fallback').hidden, true);
  assert.equal(h.el('qr-copy-value').value, '');
  assert.equal(h.el('qr-copy-status').textContent, '');
});

test('temporary QR core failure allows connection retry and shares the successful initialization', async () => {
  let starts = 0;
  let finish;
  const h = harness({init: () => {
    starts++;
    if (starts === 1) return Promise.reject(new Error('fetch failed'));
    return new Promise(resolve => { finish = resolve; });
  }});
  h.el('o-nonet').checked = true;
  await h.api.startHost();
  assert.match(h.el('e-core').textContent, /QR転送の準備ができませんでした/);
  assert.equal(h.api.state().pc, null);

  const retry = h.api.retryConnection();
  const reader = h.api.prepareCore();
  reader.catch(() => {});
  assert.equal(starts, 2);
  await tick();
  const peer = h.peers.at(-1);
  peer.iceGatheringState = 'complete';
  peer.dispatchEvent(new Event('icegatheringstatechange'));
  finish();
  await Promise.all([retry, reader]);
  assert.match(h.api.state().myLink, /[&]n=1$/);
  assert.equal(h.network.length, 0);
  await h.api.prepareCore();
  assert.equal(starts, 2);
  h.api.reset();
});

test('cancel during lazy QR core initialization never starts a connection',async()=>{
  let release;
  const h=harness({init:()=>new Promise(resolve=>{release=resolve;})});
  const task=h.api.startHost();
  assert.equal(h.peers.length,0);
  h.api.reset();
  release();
  await task;
  assert.equal(h.peers.length,0);
  assert.equal(h.api.state().myLink,'');
});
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
test('camera retry preserves the reply code and restores the preview after failure', async () => {
  const h = harness();
  const track = {getSettings: () => ({facingMode:'environment'}), stop() {}};
  const stream = {getTracks: () => [track], getVideoTracks: () => [track]};
  let attempts = 0;
  h.context.navigator.mediaDevices.getUserMedia = async () => {
    if (++attempts === 1) throw new Error('camera unavailable');
    return stream;
  };
  try {
    await h.api.startScan('answer');
    assert.equal(h.el('b-retry-camera').hidden, false);
    assert.equal(h.el('scan-preview').hidden, true);
    h.el('t-paste').value = 'reply code';

    await h.api.startScanCamera();
    assert.equal(attempts, 2);
    assert.equal(h.el('b-retry-camera').hidden, true);
    assert.equal(h.el('scan-preview').hidden, false);
    assert.equal(h.el('cam').srcObject, stream);
    assert.equal(h.el('t-paste').value, 'reply code');
    assert.match(h.el('scan-title').textContent, /返信QR/);
  } finally {
    h.api.reset();
  }
});

test('joining with a code focuses the input and skips network probing and camera permission',async()=>{
  let probes=0,cameraRequests=0;
  const h=harness({fetch:async()=>{probes++;}});
  h.context.navigator.mediaDevices.getUserMedia=async()=>{cameraRequests++;};
  await h.api.startAutomaticTransfer('guest','code');
  assert.equal(h.el('scan-camera').hidden,true);
  assert.equal(h.el('scan-code').open,true);
  assert.equal(h.el('t-paste').focused,true);
  assert.equal(h.api.state().lastAttempt.method,'code');
  await h.api.retryConnection();
  assert.equal(probes,0);
  assert.equal(cameraRequests,0);
});
test('screenshot scanning checks overlapping edge crops without adding live camera passes', async () => {
  const h = harness();
  const regions = [];
  const canvas = {
    getContext: () => ({
      drawImage: (_source, x, y, width, height) => regions.push({x,y,width,height}),
      getImageData: () => ({data: regions.at(-1)}),
    }),
  };
  h.context.document.createElement = () => canvas;
  h.context.qr_decode_rgba = (crop, width, height) => {
    const limit = regions.length <= 2 ? 720 : 1280;
    assert.ok(width <= limit && height <= limit);
    return crop.x === 1200 && crop.y === 800 ? 'edge-code' : null;
  };
  assert.equal(await h.api.decodeFrom({},2400,1600), null);
  assert.equal(regions.length, 2);
  regions.length = 0;
  assert.equal(await h.api.decodeFrom({},2400,1600,{searchEdges:true}), 'edge-code');
  assert.equal(regions.length, 11);
  assert.deepEqual(regions.at(-1), {x:1200,y:800,width:1200,height:800});
});

test('dragging retains a zero-byte file while leaving out folders and text', () => {
  const h = harness();
  const empty = new File([], 'empty');
  const regular = new File(['hello'], 'readme.txt');
  const items = [
    {kind:'file', getAsFile: () => empty},
    {kind:'file', getAsEntry: () => ({isDirectory:true}), getAsFile: () => assert.fail('folder read attempted')},
    {kind:'file', webkitGetAsEntry: () => ({isDirectory:false}), getAsFile: () => regular},
    {kind:'string'},
  ];
  const mixed = h.api.readDroppedFiles({items});
  assert.deepEqual(Array.from(mixed.files), [empty, regular]);
  assert.equal(mixed.hasFolder, true);
  const fallback = h.api.readDroppedFiles({files:[empty]});
  assert.deepEqual(Array.from(fallback.files), [empty]);
  assert.equal(fallback.hasFolder, false);
  assert.equal(h.api.readDroppedFiles({items:[{kind:'string'}]}).files.length, 0);
});

test('text send keeps the draft when the message will not fit or the channel throws', () => {
  const h = harness();
  const sent = [], history = [];
  const field = h.el('t-send');
  field.style = {};
  h.context.document.createElement = () => ({
    querySelector: selector => selector === '.txt'
      ? {set textContent(text) { history.push(text); }}
      : {append() {}},
  });
  h.el('xfer').prepend = () => {};

  const peer = {sctp:{maxMessageSize:64}};
  const channel = {readyState:'open',send: message => sent.push(message)};
  h.api.transfer(peer, channel, null);
  const tooManyCharacters = 'x'.repeat(100001);
  field.value = tooManyCharacters;
  h.api.sendText();
  assert.equal(field.value, tooManyCharacters);
  assert.equal(sent.length, 0);

  const tooManyBytes = '語'.repeat(20);
  field.value = tooManyBytes;
  h.api.sendText();
  assert.equal(field.value, tooManyBytes);
  assert.match(h.el('text-send-error').textContent, /長すぎ/);
  assert.equal(sent.length, 0);

  channel.send = () => { throw new Error('connection reset'); };
  field.value = '下書き';
  h.api.sendText();
  assert.equal(field.value, '下書き');
  assert.match(h.el('text-send-error').textContent, /送信できません/);
  assert.equal(history.length, 0);

  channel.send = message => sent.push(JSON.parse(message));
  h.api.sendText();
  assert.equal(field.value, '');
  assert.equal(h.el('text-send-error').textContent, '');
  assert.deepEqual(sent, [{t:'text',v:'下書き'}]);
  assert.deepEqual(history, ['下書き']);
});

test('a failed file preparation frees the batch so a new send can proceed', async () => {
  let finishPendingRead;
  const h = harness({
    fileId: async file => {
      if (file.name === 'unreadable.bin') throw Error('file unavailable');
      if (file.name === 'pending.bin') return new Promise(resolve => { finishPendingRead = resolve; });
      return 'next-file-id';
    },
    setTimeout: () => 0,
  });
  const statuses = new Map(), messages = [], notices = [];
  h.api.setItemRenderer((name, size, message, file) => ({
    err: text => statuses.set(file.name, text),
    wait: text => statuses.set(file.name, text),
    cancelable() {},
  }));
  h.el('drop').after = notice => notices.push(notice.textContent);
  h.api.transfer(null, {readyState:'open',send: message => messages.push(JSON.parse(message))}, null);
  const file = name => new File(['test'], name);
  await h.api.offerFiles([file('unreadable.bin'), file('pending.bin')]);
  assert.match(notices[0], /読み込めません/);
  assert.match(statuses.get('unreadable.bin'), /失敗/);
  assert.match(statuses.get('pending.bin'), /失敗/);
  assert.equal(messages.length, 0);

  await h.api.offerFiles([file('retry.bin')]);
  finishPendingRead('old-file-id');
  await tick();
  assert.match(statuses.get('retry.bin'), /相手の承認待ち/);
  assert.deepEqual(messages.map(message => message.files.map(file => file.name)), [['retry.bin']]);
});
test('incoming file decisions sit directly under the connection details and before sending', async () => {
  const html = await readFile(new URL('../docs/index.html', import.meta.url), 'utf8');
  assert.match(html, /id="v-conn"[\s\S]*id="safety"[\s\S]*id="incoming-status" class="visually-hidden" role="status"[\s\S]*id="c-incoming"[\s\S]*id="in-list" tabindex="0"[\s\S]*id="b-accept"[\s\S]*id="b-reject"[\s\S]*id="f-media"/);
});

test('a withdrawal during receive preparation releases the receiver and discards the pending check', async () => {
  let finishFirstProbe;
  const h = harness({
    canResume: () => false,
    probe: ([file]) => file.id === 'a'.repeat(32)
      ? new Promise(resolve => { finishFirstProbe = resolve; })
      : Promise.resolve({}),
    setTimeout: () => 0,
  });
  const rendered = [], messages = [];
  h.el('drop').after = () => {};
  h.api.setItemRenderer(name => { rendered.push(name); return {cancelable() {}}; });
  h.api.transfer(null, {readyState:'open',send: message => messages.push(JSON.parse(message))}, null);
  const inbound = message => h.api.onMessage({data: JSON.stringify(message)});
  h.el('in-list').scrollTop = 100;
  inbound({t:'offer',b:10,files:[{name:'withdrawn.txt',size:1,id:'a'.repeat(32)}]});
  assert.equal(h.el('incoming-status').textContent, '1件の受け取りリクエストがあります。');
  assert.equal(h.el('incoming-total').textContent, '1件 · 合計 1 B');
  assert.equal(h.el('in-list').scrollTop, 0);
  assert.deepEqual(messages, []);
  const first = h.api.acceptIncoming();
  assert.equal(h.el('incoming-status').textContent, '');
  inbound({t:'cancel',b:10,i:-1});
  inbound({t:'offer',b:11,files:[{name:'next.txt',size:1,id:'b'.repeat(32)}]});
  await h.api.acceptIncoming();
  finishFirstProbe({});
  await first;

  assert.deepEqual(rendered, ['↓ next.txt']);
  assert.deepEqual(messages.map(({t,b}) => [t,b]), [['accept',11]]);
});

test('a delayed free-space check cannot affect the next connection after disconnect', async () => {
  let finishSpaceCheck;
  const h = harness({
    canResume: () => true,
    probe: async () => ({}),
    freeSpace: () => new Promise(resolve => { finishSpaceCheck = resolve; }),
    setTimeout: () => 0,
  });
  const messages = [], notices = [];
  h.el('drop').after = notice => notices.push(notice.textContent);
  h.api.transfer(null, {readyState:'open',close(){},send: message => messages.push(JSON.parse(message))}, null);
  h.api.onMessage({data:JSON.stringify({t:'offer',b:12,files:[{name:'old.txt',size:1,id:'c'.repeat(32)}]})});
  const accepting = h.api.acceptIncoming();
  await tick();
  h.api.reset();
  h.api.transfer(null, {readyState:'open',send: message => messages.push(JSON.parse(message))}, null);
  finishSpaceCheck(0);
  await accepting;
  assert.deepEqual(messages, []);
  assert.deepEqual(notices, []);
});

test('a batch withdrawal crossing approval ends all receive rows and allows another offer', async () => {
  const h = harness({canResume: () => false,probe: async () => ({})});
  const messages = [], errors = [];
  h.api.transfer(null, {readyState:'open',send: message => messages.push(JSON.parse(message))}, null);
  h.api.setItemRenderer(name => ({cancelable(){},err(){ errors.push(name); }}));
  const inbound = message => h.api.onMessage({data:JSON.stringify(message)});
  inbound({t:'offer',b:13,files:[
    {name:'one.txt',size:1,id:'d'.repeat(32)},
    {name:'two.txt',size:1,id:'e'.repeat(32)},
  ]});
  await h.api.acceptIncoming();
  inbound({t:'cancel',b:13,i:-1});
  inbound({t:'offer',b:14,files:[{name:'retry.txt',size:1,id:'d'.repeat(32)}]});
  assert.deepEqual(messages.map(({t,b}) => [t,b]), [['accept',13]]);
  await h.api.acceptIncoming();
  assert.deepEqual(errors, ['↓ one.txt','↓ two.txt']);
  assert.deepEqual(messages.map(({t,b}) => [t,b]), [['accept',13],['accept',14]]);
});

test('save all starts each selected download once and excludes later arrivals', async () => {
  const callbacks = [], downloads = [];
  const h = harness({setTimeout: callback => callbacks.push(callback)});
  const button = h.el('b-saveall');
  const addFile = name => h.api.addSaver({click: () => downloads.push(name)});
  addFile('first.txt');
  addFile('second.txt');

  const saving = h.api.saveAll();
  assert.equal(button.disabled, true);
  assert.deepEqual(downloads, ['first.txt']);
  addFile('later.txt');
  await h.api.saveAll();
  callbacks.shift()();
  await saving;

  assert.deepEqual(downloads, ['first.txt', 'second.txt']);
  assert.equal(button.disabled, false);
  assert.equal(button.textContent, 'すべて保存');
});

test('disconnect stops pending batch downloads without enabling a new session’s active button', async () => {
  const callbacks = [], downloads = [];
  const h = harness({setTimeout: callback => callbacks.push(callback)});
  const button = h.el('b-saveall');
  const addFile = name => h.api.addSaver({href: 'blob:' + name, click: () => downloads.push(name)});
  addFile('old-1');
  addFile('old-2');
  const first = h.api.saveAll();
  h.api.reset();
  assert.equal(button.disabled, false);
  addFile('new-1');
  addFile('new-2');
  const next = h.api.saveAll();

  callbacks.shift()();
  await first;
  assert.deepEqual(downloads, ['old-1', 'new-1']);
  assert.equal(button.disabled, true);
  callbacks.shift()();
  await next;
  assert.deepEqual(downloads, ['old-1', 'new-1', 'new-2']);
  assert.equal(button.disabled, false);
});

test('image preview object URLs are released on decode failure and disconnect', () => {
  const h = harness();
  const images = [], revoked = [];
  let nextUrl = 0;
  h.context.URL = {
    createObjectURL: () => 'blob:test-' + ++nextUrl,
    revokeObjectURL: url => revoked.push(url),
  };
  h.el('xfer').prepend = () => {};
  h.context.document.createElement = tag => {
    if (tag === 'img') {
      const image = {remove() {}};
      images.push(image);
      return image;
    }
    return {querySelector: () => ({append() {}})};
  };
  const photo = new File(['test'], 'photo.png', {type:'image/png'});
  h.api.addItem('photo.png', photo.size, '準備中…', photo);
  h.api.addItem('damaged.png', photo.size, '準備中…', photo);
  images[1].onerror();
  assert.deepEqual(revoked, ['blob:test-2']);

  h.api.reset();
  assert.deepEqual(revoked, ['blob:test-2','blob:test-1']);
  images[0].onerror();
  h.api.reset();
  assert.deepEqual(revoked, ['blob:test-2','blob:test-1']);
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


test('local sending gathers Wi-Fi candidates while the QR core is still loading', async () => {
  let finishCore;
  let externalProbes = 0;
  const h = harness({
    init: () => new Promise(resolve => { finishCore = resolve; }),
    fetch: async () => { externalProbes++; },
  });
  h.context.navigator.onLine = false;
  h.el('o-turn-url').value = 'turn:incomplete.example';
  h.api.setManualLocal();
  const sending = h.api.startAutomaticTransfer('host');
  await tick();
  const peer = h.peers[0];
  assert.ok(peer?.localDescription);
  assert.equal(peer.getConfiguration().iceServers.length, 0);
  assert.equal(externalProbes, 0);

  peer.iceGatheringState = 'complete';
  peer.dispatchEvent(new Event('icegatheringstatechange'));
  await tick();
  assert.equal(h.el('show-qr').innerHTML, '');
  finishCore();
  await sending;
  assert.match(h.el('show-qr').innerHTML, /^#c=.*&n=1$/);
  assert.equal(h.network.length, 0);
  h.api.reset();
});

test('cancelling a local attempt during QR loading closes its peer and leaves no QR', async () => {
  let finishCore;
  const h = harness({init: () => new Promise(resolve => { finishCore = resolve; })});
  h.api.setManualLocal();
  const sending = h.api.startAutomaticTransfer('host');
  await tick();
  const peer = h.peers[0];
  assert.ok(peer);
  h.api.reset();
  finishCore();
  await sending;
  assert.equal(peer.connectionState, 'closed');
  assert.equal(h.api.state().pc, null);
  assert.equal(h.el('show-qr').innerHTML, '');
});

test('hotspot photo/video entry forces local ICE and an offline app-camera QR, without external listeners',async()=>{
  const h=harness();
  h.el('o-turn-url').value='turns:approved.example:443?transport=tcp';h.el('o-turn-user').value='user';h.el('o-turn-pass').value='password';h.el('o-turn-only').checked=true;
  const task=h.api.startLocalTransfer('host');await tick();const peer=h.peers[0];
  assert.equal(h.el('o-nonet').checked,false);assert.equal(peer.getConfiguration().iceServers.length,0);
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


test('normal mode clears stale session-local state and ignores unreliable offline hint',async()=>{
  const h=harness();h.api.setSessionLocal();h.context.navigator.onLine=false;
  const pending=h.api.startOnlineTransfer('host');await tick();const peer=h.peers[0];
  assert.equal(h.el('o-nonet').checked,false);assert.equal(peer.getConfiguration().iceServers.length,2);
  peer.iceGatheringState='complete';peer.dispatchEvent(new Event('icegatheringstatechange'));await pending;
  assert.match(h.api.state().myLink,/&n=0$/);h.api.reset();
});
test('QR link mode is explicit and old normal links with reply key remain normal',()=>{
  const h=harness(),key=Buffer.alloc(16,1).toString('base64url');
  assert.equal(h.api.parseJoin('#c=code&n=1').mode,'local');
  assert.equal(h.api.parseJoin('#c=code&n=0').mode,'online');
  assert.equal(h.api.parseJoin('#c=code&k='+key).mode,'online');
  assert.equal(h.api.parseJoin('QD1|raw').mode,null);
});
test('manual retry uses a fresh peer and retains chosen network mode',async()=>{
  const h=harness();const first=h.api.startLocalTransfer('host');await tick();const old=h.peers[0];
  old.iceGatheringState='complete';old.dispatchEvent(new Event('icegatheringstatechange'));await first;
  const retry=h.api.retryConnection();await tick();const next=h.peers[1];assert.equal(old.connectionState,'closed');assert.notEqual(next,old);assert.equal(next.getConfiguration().iceServers.length,0);
  next.iceGatheringState='complete';next.dispatchEvent(new Event('icegatheringstatechange'));await retry;h.api.reset();
});
test('late failure from replaced host preparation cannot reset a new attempt',async()=>{
  const h=harness();let reject,count=0;
  h.context.RTCPeerConnection.prototype.createOffer=()=>++count===1?new Promise((_,r)=>{reject=r;}):Promise.resolve({type:'offer',sdp:'test'});
  const old=h.api.startHost();await tick();const current=h.api.startHost();await tick();const peer=h.peers[1];
  reject(Error('old closed task'));await old;assert.equal(h.api.state().pc,peer);
  peer.iceGatheringState='complete';peer.dispatchEvent(new Event('icegatheringstatechange'));await current;h.api.reset();
});
test('overlapping reply listeners create only the latest authorized listener',async()=>{
  const h=harness();h.api.transfer({remoteDescription:null},{readyState:'connecting'},[]);
  const key=crypto.getRandomValues(new Uint8Array(16));await Promise.all([h.api.relayListen(key),h.api.relayListen(key)]);
  assert.equal(h.network.length,1);h.api.stopRelay();
});
test('hello is sent immediately while route statistics are still pending',async()=>{
  const h=harness();let resolve;const packets=[];
  const peer={getStats:()=>new Promise(r=>{resolve=r;})};h.api.transfer(peer,{readyState:'open',send:v=>packets.push(JSON.parse(v))},[]);
  const connected=h.api.onConnected();await tick();assert.equal(packets[0].t,'hello');resolve(new Map());await connected;h.api.reset();
});
test('candidate diagnostics distinguish missing external candidates and never include addresses or secrets',()=>{
  const {candidateSummary,connectionDiagnosis}=connection;
  const sdp=['a=candidate:1 1 udp 1 192.168.23.4 1234 typ host','a=candidate:2 1 udp 1 abc-123.local 2345 typ host','a=candidate:3 1 udp 1 203.0.113.2 4567 typ srflx','a=candidate:4 1 udp 1 2001:db8::2 5678 typ relay','a=candidate:5 1 tcp 1 192.168.23.4 9 typ host tcptype active','a=ice-pwd:super-secret'].join('\r\n');
  const c=candidateSummary(sdp);assert.deepEqual(c,{host:2,srflx:1,relay:1,tcp:1});
  const report=connectionDiagnosis({local:c,remote:null,stage:'failed',errors:[701,701]});assert.ok(!report.includes('192.168'));assert.ok(!report.includes('super-secret'));assert.match(report,/断定できません/);
  const missing=connectionDiagnosis({local:{host:1,srflx:0,relay:0,tcp:0},stage:'failed'});assert.match(missing,/取得できていません/);
  assert.match(connectionDiagnosis({local:c,stage:'waiting'}),/返信待ち/);
});


test('incoming normal QR accepts a remote TURN candidate without local TURN credentials',async()=>{
  const h=harness();h.el('o-nonet').checked=false;h.api.offerMode();h.context.kindWithRelay=()=> 'offer';h.context.unpackWithRelay=()=> 'remote SDP';
  h.context.waitForCandidates=async()=>({complete:true});
  assert.equal(await h.api.handleCode('#c='+encodeURIComponent('QD2|O|remote')+'&n=0'),true);
  assert.equal(h.el('o-nonet').checked,false);assert.equal(h.peers.length,1);assert.equal(h.peers[0].getConfiguration().iceServers.length,2);assert.equal(h.api.state().pc,h.peers[0]);h.api.reset();
});

test('incoming normal QR cannot silently enable networking in explicitly local-only mode',async()=>{
  const h=harness();h.el('o-nonet').checked=true;h.api.offerMode();h.context.kindWithRelay=()=> 'offer';
  await h.api.handleCode('#c=remote&n=0');assert.equal(h.el('o-nonet').checked,true);assert.equal(h.peers.length,0);assert.equal(h.network.length,0);assert.match(h.el('e-core').textContent,/選び直して/);
});

test('remembered-peer call updates QR retry role without starting stale guest mode',async()=>{
  const h=harness();h.context.navigator.mediaDevices.getUserMedia=async()=>{throw Error('no camera');};
  await h.api.startOnlineTransfer('guest');
  const pending=h.api.connectPeer({id:'other-phone',name:'Other phone'});await tick();
  assert.equal(h.api.state().lastAttempt.side,'host');assert.equal(h.api.state().lastAttempt.local,false);
  h.api.reset();await pending;
});


test('automatic plan respects external-traffic restriction and uses a probe only for a negative hint',async()=>{
  let calls=0;const probe=async()=>{calls++;return true;};
  assert.equal((await connection.automaticConnectionPlan({localOnly:true,onlineHint:true,probe})).local,true);assert.equal(calls,0);
  assert.equal((await connection.automaticConnectionPlan({onlineHint:true,probe})).local,false);assert.equal(calls,0);
  assert.equal((await connection.automaticConnectionPlan({onlineHint:false,probe})).local,false);assert.equal(calls,1);
  assert.equal((await connection.automaticConnectionPlan({onlineHint:false,probe:async()=>false})).local,true);
});
test('automatic entry clears protocol-derived local state and retries with fresh environment detection',async()=>{
  const h=harness();h.api.setSessionLocal();h.context.navigator.onLine=true;
  const pending=h.api.startAutomaticTransfer('host');await tick();let peer=h.peers[0];assert.equal(peer.getConfiguration().iceServers.length,2);
  peer.iceGatheringState='complete';peer.dispatchEvent(new Event('icegatheringstatechange'));await pending;assert.equal(h.api.state().lastAttempt.automatic,true);
  h.context.navigator.onLine=false;h.context.fetch=async()=>{throw Error('offline');};
  const retry=h.api.retryConnection();await tick();peer=h.peers[1];assert.equal(peer.getConfiguration().iceServers.length,0);
  peer.iceGatheringState='complete';peer.dispatchEvent(new Event('icegatheringstatechange'));await retry;h.api.reset();
});
test('cancel during automatic reachability probe cannot create a late peer',async()=>{
  const h=harness();let resolve;h.context.navigator.onLine=false;h.context.AbortController=AbortController;
  h.context.fetch=()=>new Promise(r=>{resolve=r;});
  const pending=h.api.startAutomaticTransfer('host');await tick();h.api.reset();resolve({ok:true});await pending;assert.equal(h.peers.length,0);
});
test('explicit local restriction in automatic mode makes no reachability or external request',async()=>{
  const h=harness();h.api.setManualLocal();h.context.fetch=()=>{throw Error('must not run');};
  const pending=h.api.startAutomaticTransfer('host');await tick();const peer=h.peers[0];assert.equal(peer.getConfiguration().iceServers.length,0);
  peer.iceGatheringState='complete';peer.dispatchEvent(new Event('icegatheringstatechange'));await pending;assert.equal(h.network.length,0);h.api.reset();
});

test('automatic mode treats HTTP errors as reachability evidence rather than an offline signal',async()=>{
  const h=harness();h.context.navigator.onLine=false;h.context.fetch=async()=>({ok:false,status:404});
  const pending=h.api.startAutomaticTransfer('host');await tick();const peer=h.peers[0];assert.equal(peer.getConfiguration().iceServers.length,2);
  peer.iceGatheringState='complete';peer.dispatchEvent(new Event('icegatheringstatechange'));await pending;h.api.reset();
});

const workerRelay = await load('../docs/worker-relay.js');

function mockCloudflare() {
  const rooms = new Map();
  return class MockSocket {
    readyState = 0;
    bufferedAmount = 0;
    constructor(address) {
      const url = new URL(address);
      const [, , id, role] = url.pathname.split('/');
      const room = rooms.get(id) || {};
      rooms.set(id, room);
      room[role] = this;
      this.other = () => room[role === 'host' ? 'guest' : 'host'];
      setImmediate(() => {
        if (this.readyState === 3) return;
        this.readyState = 1;
        this.onopen();
        const other = this.other();
        if (other?.readyState === 1) {
          this.onmessage({data:'paired'});
          other.onmessage({data:'paired'});
        }
      });
    }
    send(frame) {
      const data = frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength);
      const other = this.other();
      setImmediate(() => { if (other?.readyState === 1) other.onmessage({data}); });
    }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.other()?.close();
      setImmediate(() => this.onclose?.({code:1000}));
    }
  };
}

async function waitUntil(condition) {
  for (let i=0;i<80;i++) {
    if (condition()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('Timed out waiting for connection');
}

for (const direct of [true,false]) {
  test(direct ? 'host chooses open WebRTC ahead of Cloudflare relay' : 'both QR peers automatically switch when WebRTC never opens', async () => {
    const config = {...workerRelay, WORKER_ORIGIN:'https://qrdrop-relay.test.workers.dev', DIRECT_WAIT_MS:35, WebSocket:mockCloudflare(),
      safety_code:()=> '123456', listPeers:async()=>[], unpackWithRelay:()=> 'test',
    };
    const host = harness(config), guest = harness(config);
    try {
      const invite = host.api.startHost();
      await tick();
      const hostPeer = host.peers[0];
      hostPeer.iceGatheringState = 'complete';
      hostPeer.dispatchEvent(new Event('icegatheringstatechange'));
      await invite;
      const join = host.api.parseJoin(host.api.state().myLink);
      assert.equal(join.secret.length, 32);
      assert.equal(join.key, null);
      const receiving = guest.api.acceptWorkerOffer(join.code, join.secret);
      await waitUntil(() => guest.peers.length);
      const guestPeer = guest.peers[0];
      guestPeer.iceGatheringState = 'complete';
      guestPeer.dispatchEvent(new Event('icegatheringstatechange'));
      await receiving;
      if (direct) {
        await waitUntil(() => hostPeer.remoteDescription);
        const guestChannel = guestPeer.createDataChannel();
        guestPeer.ondatachannel({channel:guestChannel});
        const hostChannel = host.api.state().dc;
        hostChannel.readyState = guestChannel.readyState = 'open';
        hostChannel.send = data => guestChannel.onmessage({data});
        hostChannel.onopen();
        await waitUntil(() => !guest.api.state().workerSession);
        assert.equal(host.api.state().dc,hostChannel);
        assert.equal(guest.api.state().dc,guestChannel);
      } else {
        await waitUntil(() => host.api.state().dc?.readyState === 'open' && guest.api.state().dc?.readyState === 'open');
        assert.match(host.el('connection-route').textContent,/Cloudflare/);
        assert.match(guest.el('connection-route').textContent,/Cloudflare/);
        assert.equal(host.el('safety').textContent,guest.el('safety').textContent);
        assert.equal(hostPeer.connectionState,'closed');
        assert.equal(guestPeer.connectionState,'closed');
      }
    } finally {
      host.api.reset();
      guest.api.reset();
    }
  });
}
