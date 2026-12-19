// Optical transport: screen -> camera only. No fetch, WebRTC, Bluetooth or server.
export const OPTICAL_MAX = 32 * 1024;
const BLOCK = 256, WIRE_MAX = OPTICAL_MAX + 1056;
const te = new TextEncoder(), td = new TextDecoder('utf-8', {fatal:true});
const b64 = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
const unb64 = s => Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/').padEnd(Math.ceil(s.length/4)*4,'=')),c=>c.charCodeAt(0));
const random = n => crypto.getRandomValues(new Uint8Array(n));
const aes = key => crypto.subtle.importKey('raw',key,'AES-GCM',false,['encrypt','decrypt']);
const aad = id => te.encode('qrdrop-optical-v1:'+id);
async function safety(key,wire) {
  const bytes=new Uint8Array(key.length+wire.length);bytes.set(key);bytes.set(wire,key.length);
  const digest=await crypto.subtle.digest('SHA-256',bytes);
  return String(new DataView(digest).getUint32(0)%1000000).padStart(6,'0');
}
export async function opticalFrames(file,{text=false}={}) {
  if(!Number.isSafeInteger(file.size)||file.size<0||file.size>OPTICAL_MAX)throw Error('QR転送は32 KiBまでです。大きいファイルはWi-Fi・テザリング接続を使ってください。');
  const meta=te.encode(JSON.stringify({name:file.name,size:file.size,text}));
  if(meta.length>1024)throw Error('ファイル名が長すぎます。');
  const data=new Uint8Array(await file.arrayBuffer());if(data.length!==file.size)throw Error('ファイルサイズが不正です。');
  const plain=new Uint8Array(4+meta.length+data.length);new DataView(plain.buffer).setUint32(0,meta.length);plain.set(meta,4);plain.set(data,4+meta.length);
  const id=b64(random(12)),key=random(32),iv=random(12);
  const cipher=new Uint8Array(await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:aad(id)},await aes(key),plain));
  const wire=new Uint8Array(iv.length+cipher.length);wire.set(iv);wire.set(cipher,12);
  const count=Math.ceil(wire.length/BLOCK),frames=[];
  for(let i=0;i<count;i++)frames.push(['QDO1',id,i,count,wire.length,b64(key),b64(wire.slice(i*BLOCK,(i+1)*BLOCK))].join('|'));
  return {frames,safety:await safety(key,wire)};
}
export function collectOptical(state,frame) {
  if(typeof frame!=='string'||frame.length>512)throw Error('QRデータが不正です。');
  const p=frame.split('|');
  if(p.length!==7||p[0]!=='QDO1'||!/^[-_A-Za-z0-9]{16}$/.test(p[1])||!/^[-_A-Za-z0-9]{43}$/.test(p[5]))throw Error('QRだけ転送用のQRを読み取ってください。');
  if(!p.slice(2,5).every(v=>/^(0|[1-9][0-9]{0,5})$/.test(v)))throw Error('QRの番号が不正です。');
  const index=Number(p[2]),count=Number(p[3]),size=Number(p[4]);
  if(size<32||size>WIRE_MAX||count!==Math.ceil(size/BLOCK)||index>=count)throw Error('QRデータの容量・番号が不正です。');
  if(!/^[-_A-Za-z0-9]+$/.test(p[6]))throw Error('QRデータが不正です。');
  const bytes=unb64(p[6]);if(bytes.length!==Math.min(BLOCK,size-index*BLOCK)||b64(bytes)!==p[6]||b64(unb64(p[5]))!==p[5])throw Error('QRの長さが不正です。');
  if(state&&(state.id!==p[1]||state.key!==p[5]||state.size!==size||state.count!==count))throw Error('別の転送のQRです。新しく受け取る場合は「受信をやり直す」を押してください。');
  state ||= {id:p[1],key:p[5],size,count,parts:new Map()};
  if(state.parts.has(index)&&b64(state.parts.get(index))!==p[6])throw Error('同じ番号のQR内容が変わっています。受信をやり直してください。');
  state.parts.set(index,bytes);return state;
}
export async function finishOptical(state) {
  if(!state||state.parts.size!==state.count)throw Error('まだすべてのQRを受信していません。');
  const wire=new Uint8Array(state.size);
  for(let i=0;i<state.count;i++){const part=state.parts.get(i);if(!part)throw Error('QRが不足しています。');wire.set(part,i*BLOCK);}
  const key=unb64(state.key);
  const plain=await crypto.subtle.decrypt({name:'AES-GCM',iv:wire.slice(0,12),additionalData:aad(state.id)},await aes(key),wire.slice(12));
  const n=new DataView(plain).getUint32(0);if(n>1024||n>plain.byteLength-4)throw Error('ファイル情報が不正です。');
  const meta=JSON.parse(td.decode(new Uint8Array(plain,4,n))),data=plain.slice(4+n);
  if(typeof meta.name!=='string'||typeof meta.text!=='boolean'||meta.size!==data.byteLength||data.byteLength>OPTICAL_MAX)throw Error('ファイル情報が不正です。');
  const name=meta.name.replace(/[/\\\u0000-\u001f\u007f]/g,'_').slice(0,240)||'download';
  return {name,blob:new Blob([data],{type:'application/octet-stream'}),text:meta.text?td.decode(data):null,safety:await safety(key,wire)};
}
export function initOptical(qrSvg,decode,{prepareQr=()=>{},beforeCamera=()=>{},beforeUse=()=>{},showIncoming=()=>{},activity=()=>{}}={}) {
  const $=id=>document.getElementById(id),panel=$('optical-transfer'),status=$('opt-status'),video=$('opt-video');
  const dialog=$('opt-dialog'),preview=$('opt-preview'),enlarge=$('opt-enlarge'),qr=$('opt-qr');
  enlarge.onclick=()=>{
    if (!qr.firstElementChild || dialog.open) return;
    dialog.showModal();
    $('opt-dialog-preview').append(preview);
  };
  $('opt-shrink').onclick=()=>dialog.close();
  dialog.addEventListener('close',()=>{
    if (!dialog.open) $('opt-inline').append(preview);
  });
  let camera=null,timer=null,generation=0,frames=[],index=0,playing=false,state=null,saved=null,scanner=null;
  const say=t=>{status.textContent=t;};
  const buttons=()=>{const enabled=frames.length>0;$('opt-pause').disabled=!enabled;$('opt-prev').disabled=!enabled;$('opt-next').disabled=!enabled;$('opt-pause').textContent=playing?'QRの切り替えを一時停止':'QRの切り替えを再開';};
  const stop=()=>{generation++;clearTimeout(timer);timer=null;playing=false;if(camera)camera.getTracks().forEach(t=>t.stop());camera=null;video.srcObject=null;video.hidden=true;qr.innerHTML='';enlarge.hidden=true;if(dialog.open)dialog.close();buttons();activity();};
  const clearSave=()=>{if(saved)URL.revokeObjectURL(saved);saved=null;$('opt-save').classList.add('hidden');$('opt-save').removeAttribute('href');$('opt-output').hidden=true;$('opt-output').value='';};
  const draw=()=>{qr.innerHTML=qrSvg(frames[index]);enlarge.hidden=typeof dialog.showModal!=='function';$('opt-number').textContent=`QR ${index+1} / ${frames.length} · 読み落としは次の周回で集められます`;};
  const cycle=()=>{clearTimeout(timer);if(!playing||document.hidden)return;timer=setTimeout(()=>{index=(index+1)%frames.length;draw();cycle();},Number($('opt-speed').value)||1200);};
  $('opt-send').onclick=async()=>{
    beforeUse();stop();const run=generation;clearSave();frames=[];$('opt-qr').innerHTML='';$('opt-number').textContent='';buttons();
    try{
      const file=$('opt-file').files[0],text=$('opt-text').value;
      if(!file&&!text)throw Error('短文または小さいファイルを選んでください。');
      const input=file||new File([text],'message.txt');say('暗号化・QRを準備中…');
      const [encoded]=await Promise.all([opticalFrames(input,{text:!file}),prepareQr()]);if(run!==generation)return;
      frames=encoded.frames;index=0;playing=true;draw();buttons();cycle();activity();
      say(`送信側の確認番号：${encoded.safety}。相手の受信完了後、同じ番号か確認してください。QRを見た人は復号できます。`);
    }catch(e){if(run===generation)say(e.message);}
  };
  $('opt-pause').onclick=()=>{if(!frames.length)return;playing=!playing;if(playing)draw();buttons();cycle();activity();};
  for(const [id,step]of [['opt-prev',-1],['opt-next',1]])$(id).onclick=()=>{if(!frames.length)return;playing=false;clearTimeout(timer);timer=null;index=(index+step+frames.length)%frames.length;draw();buttons();activity();};
  $('opt-speed').onchange=cycle;
  async function finishReception(run) {
    const result=await finishOptical(state);if(run!==generation)return;stop();
    saved=URL.createObjectURL(result.blob);const a=$('opt-save');a.href=saved;a.download=result.name;a.textContent=result.name+' を保存';a.classList.remove('hidden');
    if(result.text!==null){$('opt-output').value=result.text;$('opt-output').hidden=false;}
    say(`受信完了・確認番号：${result.safety}。送信側と一致することを確認して保存してください。`);
  }
  $('opt-receive').onclick=async()=>{
    beforeUse();stop();const run=generation;clearSave();frames=[];$('opt-qr').innerHTML='';$('opt-number').textContent='';buttons();
    try{
      beforeCamera();
      if(state&&state.parts.size===state.count){await finishReception(run);return;}
      say('カメラの許可を確認しています…');
      const stream=await navigator.mediaDevices.getUserMedia({video:{facingMode:'environment',width:{ideal:1280},height:{ideal:1280}},audio:false});
      if(run!==generation){stream.getTracks().forEach(t=>t.stop());return;}
      camera=stream;video.srcObject=stream;video.hidden=false;await video.play();if(run!==generation)return;activity();
      if('BarcodeDetector'in window)try{scanner=new BarcodeDetector({formats:['qr_code']});}catch{}
      const scan=async()=>{
        if(run!==generation||!camera)return;
        try{
          if(video.readyState>=2){
            const found=scanner?await scanner.detect(video):[];
            const code=found[0]?.rawValue||await decode(video,video.videoWidth,video.videoHeight);
            if(run!==generation)return;
            if(code){
              state=collectOptical(state,code);const received=state.parts.size;
              $('opt-progress').max=state.count;$('opt-progress').value=received;
              const missing=Array.from({length:state.count},(_,i)=>i).filter(i=>!state.parts.has(i)).slice(0,8).map(i=>i+1);
              say(`受信 ${received} / ${state.count} QR。${missing.length?'不足番号：'+missing.join(', ')+'。画面を映し続けてください。':'復号・整合性検査中…'}`);
              if(received===state.count){
                await finishReception(run);return;
              }
            }
          }
        }catch(e){if(state&&state.parts.size===state.count)stop();say(e.name==='OperationError'?'整合性検査に失敗しました。保存せず受信をやり直してください。':e.message);}
        if(run===generation)timer=setTimeout(scan,200);
      };scan();
    }catch(e){if(run!==generation)return;stop();say('カメラを使えません。ブラウザのカメラ許可を確認してください。'+(e.message||''));}
  };
  $('opt-stop').onclick=()=>{stop();say('停止しました。受信した部分はこの画面を開いている間だけ保持します。');};
  $('opt-clear').onclick=()=>{stop();state=null;clearSave();$('opt-progress').value=0;say('受信を初期化しました。「カメラで受け取る」を押してください。');};
  panel.addEventListener('toggle',()=>{if(!panel.open)stop();else beforeUse();});
  $('advanced-options').addEventListener('toggle',()=>{if(!$('advanced-options').open)stop();});
  document.addEventListener('visibilitychange',()=>{if(document.hidden)stop();});
  buttons();return {stop,active:()=>!!(camera||playing),receiveQr:async code=>{state=collectOptical(state,code);showIncoming();panel.open=true;await $('opt-receive').onclick();}};
}
