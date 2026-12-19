import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
const load=async p=>import('data:text/javascript;base64,'+Buffer.from(await readFile(new URL(p,import.meta.url))).toString('base64'));
const {opticalFrames,collectOptical,finishOptical,OPTICAL_MAX,initOptical}=await load('../docs/optical.js');

test('optical binary transfer: out of order, duplicates, missed QR recovered on next loop, exact bytes and safety',async()=>{
  const data=Buffer.alloc(2501);for(let i=0;i<data.length;i++)data[i]=i%251;
  const encoded=await opticalFrames(new File([data],'授業資料.bin'));
  let state=null;for(const frame of encoded.frames.slice(1).reverse())state=collectOptical(state,frame);
  state=collectOptical(state,encoded.frames[1]);assert.equal(state.parts.size,encoded.frames.length-1);
  await assert.rejects(finishOptical(state),/まだすべて/);
  state=collectOptical(state,encoded.frames[0]);const result=await finishOptical(state);
  assert.equal(result.name,'授業資料.bin');assert.equal(result.safety,encoded.safety);assert.equal(result.text,null);
  assert.deepEqual(Buffer.from(await result.blob.arrayBuffer()),data);
});
test('optical UTF-8 text, empty file, maximum-size file, size and name bounds',async()=>{
  for(const [file,text]of [[new File(['Wi-Fiなしでこんにちは🌏'],'message.txt'),true],[new File([],'empty'),false],[new File([Buffer.alloc(OPTICAL_MAX,91)],'max.bin'),false]]){
    const encoded=await opticalFrames(file,{text});let state=null;
    for(const frame of encoded.frames){assert.ok(frame.length<=512);state=collectOptical(state,frame);}
    const result=await finishOptical(state);assert.deepEqual(Buffer.from(await result.blob.arrayBuffer()),Buffer.from(await file.arrayBuffer()));if(text)assert.equal(result.text,await file.text());
  }
  await assert.rejects(opticalFrames({size:OPTICAL_MAX+1}),/32 KiB/);
  await assert.rejects(opticalFrames(new File(['a'],'x'.repeat(1100))),/長すぎ/);
});
test('optical rejects cross-session mixing, altered ciphertext, conflicting frames, malformed headers and oversize QR',async()=>{
  const a=await opticalFrames(new File([Buffer.alloc(1000)],'a')),b=await opticalFrames(new File(['test'],'b'));
  let state=collectOptical(null,a.frames[0]);assert.throws(()=>collectOptical(state,b.frames[0]),/別の転送/);
  const changed=a.frames[0].split('|');changed[6]=(changed[6][0]==='A'?'B':'A')+changed[6].slice(1);
  assert.throws(()=>collectOptical(state,changed.join('|')),/同じ番号/);
  let tampered=null;for(const frame of [changed.join('|'),...a.frames.slice(1)])tampered=collectOptical(tampered,frame);
  await assert.rejects(finishOptical(tampered));
  for(const frame of ['','https://example.org','QDO1|bad','x'.repeat(513),a.frames[0].replace('|0|','|99999|')])assert.throws(()=>collectOptical(null,frame));
});
test('actual shipped WASM renders and decodes optical QR frames before complete decryption',async()=>{
  const core=await load('../docs/pkg/qrdrop_core.js');core.initSync({module:await readFile(new URL('../docs/pkg/qrdrop_core_bg.wasm',import.meta.url))});
  const encoded=await opticalFrames(new File(['QR only '.repeat(70)],'message.txt'),{text:true});let state=null;
  for(const frame of encoded.frames){
    const svg=core.qr_svg(frame),dim=Number(svg.match(/viewBox="0 0 (\d+)/)[1]),scale=4,width=dim*scale,rgba=new Uint8Array(width*width*4).fill(255);
    for(const [,x,y]of svg.matchAll(/M(\d+),(\d+)h1v1h-1z/g))for(let dy=0;dy<scale;dy++)for(let dx=0;dx<scale;dx++){
      const pos=((Number(y)*scale+dy)*width+Number(x)*scale+dx)*4;rgba[pos]=rgba[pos+1]=rgba[pos+2]=0;
    }
    const scanned=core.qr_decode_rgba(rgba,width,width);assert.equal(scanned,frame);state=collectOptical(state,scanned);
  }
  assert.equal((await finishOptical(state)).text,'QR only '.repeat(70));
});
test('optical camera permission cancellation closes late stream without touching network',async()=>{
  const old={document:globalThis.document,window:globalThis.window,navigator:globalThis.navigator};let resolve,stops=0,uses=0;
  const nodes=new Map(),element=id=>{if(!nodes.has(id))nodes.set(id,{disabled:false,textContent:'',hidden:false,value:'',classList:{add(){},remove(){}},addEventListener(){},removeAttribute(){},play:async()=>{},files:[]});return nodes.get(id);};
  Object.defineProperty(globalThis,'navigator',{configurable:true,value:{mediaDevices:{getUserMedia:()=>new Promise(r=>{resolve=r;})}}});
  globalThis.document={getElementById:element,addEventListener(){}};globalThis.window={};
  try{
    const controller=initOptical(()=>'',async()=>'',{beforeUse:()=>uses++});const pending=element('opt-receive').onclick();controller.stop();resolve({getTracks:()=>[{stop(){stops++;}}]});await pending;
    assert.equal(stops,1);assert.equal(uses,1);assert.equal(controller.active(),false);assert.equal(element('opt-video').srcObject,null);
  }finally{for(const [key,value]of Object.entries(old)){Object.defineProperty(globalThis,key,{configurable:true,writable:true,value});}}
});


test('single optical QR detected by common receive flow decrypts without reopening camera',async()=>{
  const encoded=await opticalFrames(new File(['automatic QR'],'message.txt'),{text:true});assert.equal(encoded.frames.length,1);
  const old={document:globalThis.document,window:globalThis.window,navigator:globalThis.navigator};const nodes=new Map();let shown=0,cameraCalls=0;
  const element=id=>{if(!nodes.has(id))nodes.set(id,{textContent:'',hidden:false,value:'',classList:{add(){},remove(){}},addEventListener(){},removeAttribute(){},play:async()=>{},files:[]});return nodes.get(id);};
  globalThis.document={getElementById:element,addEventListener(){}};globalThis.window={};Object.defineProperty(globalThis,'navigator',{configurable:true,value:{mediaDevices:{getUserMedia(){cameraCalls++;throw Error('not needed');}}}});
  try{
    const receiver=initOptical(()=>'',async()=>'',{showIncoming:()=>shown++});await receiver.receiveQr(encoded.frames[0]);
    assert.equal(shown,1);assert.equal(cameraCalls,0);assert.equal(element('opt-output').value,'automatic QR');assert.match(element('opt-status').textContent,/受信完了/);element('opt-clear').onclick();
  }finally{for(const [key,value]of Object.entries(old))Object.defineProperty(globalThis,key,{configurable:true,writable:true,value});}
});

test('enlarged optical QR reuses the preview and closes when display stops', async () => {
  const originalDocument = globalThis.document;
  const elements = new Map();
  let rendering = 0;
  const element = id => {
    if (!elements.has(id)) {
      const events = new Map();
      elements.set(id, {
        files: [], value: '', textContent: '', hidden: true,
        firstElementChild: null,
        set innerHTML(markup) { this.firstElementChild = markup ? {} : null; },
        classList: {add() {}, remove() {}},
        removeAttribute() {},
        append(child) { child.parentElement = this; },
        addEventListener(type, callback) { events.set(type, callback); },
        showModal() { this.open = true; },
        close() { this.open = false; events.get('close')(); },
      });
    }
    return elements.get(id);
  };
  globalThis.document = {getElementById: element, addEventListener() {}};
  try {
    const controller = initOptical(() => { rendering++; return '<svg/>'; }, async () => '');
    const preview = element('opt-preview');
    const modal = element('opt-dialog');
    const enlarge = element('opt-enlarge');
    assert.equal(enlarge.hidden, true);
    enlarge.onclick();
    assert.ok(!modal.open);

    element('opt-text').value = '送信テスト'.repeat(60);
    await element('opt-send').onclick();
    assert.equal(enlarge.hidden, false);
    enlarge.onclick();
    assert.equal(modal.open, true);
    assert.equal(preview.parentElement, element('opt-dialog-preview'));
    element('opt-next').onclick();
    assert.ok(rendering > 1);
    assert.match(element('opt-number').textContent, /^QR 2 \/ /);
    element('opt-shrink').onclick();
    assert.equal(preview.parentElement, element('opt-inline'));

    enlarge.onclick();
    controller.stop();
    assert.equal(modal.open, false);
    assert.equal(preview.parentElement, element('opt-inline'));
    assert.equal(element('opt-qr').firstElementChild, null);
    assert.equal(enlarge.hidden, true);
  } finally {
    globalThis.document = originalDocument;
  }
});
