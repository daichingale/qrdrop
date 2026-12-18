// Explicit, encrypted store-and-forward fallback on an approved, same-origin HTTPS server.
const MAX = 32 * 1024 * 1024;
const te = new TextEncoder(), td = new TextDecoder('utf-8', { fatal: true });
const aad = te.encode('qrdrop-https-v1');
const $ = id => document.getElementById(id);
const random = n => crypto.getRandomValues(new Uint8Array(n));
const b64 = b => btoa(String.fromCharCode(...b)).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
const unb64 = s => Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/').padEnd(Math.ceil(s.length/4)*4,'=')), c=>c.charCodeAt(0));
const importKey = k => crypto.subtle.importKey('raw',k,'AES-GCM',false,['encrypt','decrypt']);
function api(path) { return new URL('api/https-transfer/'+path, location.origin+location.pathname); }
export async function encryptFile(file, rawKey) {
  if (file.size > MAX) throw Error('ファイルは32 MiBまでです。');
  const meta = te.encode(JSON.stringify({name:file.name,size:file.size}));
  if (meta.length > 4096) throw Error('ファイル名が長すぎます。');
  const bytes = new Uint8Array(4+meta.length+file.size);
  new DataView(bytes.buffer).setUint32(0,meta.length);
  bytes.set(meta,4);
  bytes.set(new Uint8Array(await file.arrayBuffer()),4+meta.length);
  const iv=random(12);
  const cipher = await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:aad},await importKey(rawKey),bytes);
  return new Blob([iv,cipher],{type:'application/octet-stream'});
}
export async function decryptFile(bytes, rawKey) {
  if (bytes.byteLength < 32 || bytes.byteLength > MAX+8192) throw Error('受信サイズが不正です。');
  const plain=await crypto.subtle.decrypt({name:'AES-GCM',iv:bytes.slice(0,12),additionalData:aad},await importKey(rawKey),bytes.slice(12));
  if (plain.byteLength<4) throw Error('ファイル情報が不正です。');
  const n=new DataView(plain).getUint32(0);
  if(n>4096 || n>plain.byteLength-4) throw Error('ファイル情報が不正です。');
  const meta=JSON.parse(td.decode(new Uint8Array(plain,4,n)));
  const size=plain.byteLength-4-n;
  if(typeof meta.name!=='string'||meta.size!==size||size>MAX) throw Error('ファイル情報が不正です。');
  const name=meta.name.replace(/[/\\\u0000-\u001f\u007f]/g,'_').slice(0,240)||'download';
  return {name,blob:new Blob([plain.slice(4+n)],{type:'application/octet-stream'})};
}
// No key or plaintext is persisted. Resume is available while this page remains open.
const CHUNK = 1024 * 1024;
export async function request(path, options={}) {
  let res;
  try {
    res=await fetch(api(path),{...options,cache:'no-store',credentials:'same-origin',referrerPolicy:'no-referrer',redirect:'error',signal:options.signal ? AbortSignal.any([options.signal,AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000)});
  } catch(e) {
    if(options.signal?.aborted)throw new DOMException('中断しました。再試行で続きから再開できます。','AbortError');
    throw Error(e.name==='TimeoutError'?'通信が30秒以内に応答しませんでした。再試行してください。':'通信できません。Wi-Fi・管理者の許可・サーバーの稼働状況を確認して再試行してください。');
  }
  if(!res.ok) {
    const messages={401:'サーバーの利用権限または送信用キーを確認してください。',403:'管理者の利用許可・認証を確認してください。',404:'専用サーバーが未設定か、共有期限切れ・サーバー再起動で転送が失われました。',405:'GitHub Pagesだけでは転送できません。管理者指定の専用サーバーで開いてください。',409:'送信位置が一致しません。再試行で確認します。',413:'ファイルが大きすぎます。',429:'サーバーが混雑しています。少し待って再試行してください。',507:'サーバーの保存容量が不足しています。'};
    const e=Error(messages[res.status]||'通信できませんでした（HTTP '+res.status+'）。');e.status=res.status;throw e;
  }
  return res;
}
export async function capabilities(signal) {
  let obj;
  const res=await request('config',{method:'POST',signal});
  try{obj=await res.json();}catch{throw Error('対応する専用バックエンドが未設定です。管理者指定のサーバーで開いてください。');}
  if(obj?.protocol!=='qrdrop-https-v2'||obj.chunkBytes!==CHUNK||obj.maxBytes!==MAX+8192)throw Error('対応する専用バックエンドが未設定です。管理者指定のサーバーで開いてください。');
  return obj;
}
export async function uploadChunks(item, token, {signal,progress=()=>{}}={}) {
  const headers={'X-QRDrop-Upload-Key':token};
  if(!item.id){
    const obj=await (await request('start',{method:'POST',headers:{...headers,'X-QRDrop-Size':String(item.body.size)},signal})).json();
    if(!/^[a-f0-9]{48}$/.test(obj.id||''))throw Error('サーバーの応答が正しくありません。');
    item.id=obj.id;
  }
  // Query committed bytes on every attempt, including after an ambiguous interrupted request.
  const state=await (await request('status/'+item.id,{method:'POST',headers,signal})).json();
  if(state.size!==item.body.size||!Number.isSafeInteger(state.offset)||state.offset<0||state.offset>state.size)throw Error('送信位置の応答が不正です。');
  let offset=state.offset;progress(offset,item.body.size);
  while(offset<item.body.size){
    const body=item.body.slice(offset,offset+CHUNK);
    const next=await (await request('chunk/'+item.id,{method:'POST',headers:{...headers,'Content-Type':'application/octet-stream','X-QRDrop-Offset':String(offset)},body,signal})).json();
    if(next.offset!==offset+body.size)throw Error('送信位置の応答が不正です。');
    offset=next.offset;progress(offset,item.body.size);
  }
  await request('finish/'+item.id,{method:'POST',headers,signal});
}
export async function downloadChunks(item,{signal,progress=()=>{}}={}) {
  item.chunks ||= [];item.offset ||= 0;
  while(!item.size || item.offset<item.size) {
    const res=await request('download/'+item.id,{method:'POST',headers:{'X-QRDrop-Offset':String(item.offset)},signal});
    const size=Number(res.headers.get('X-QRDrop-Size'));
    if(!Number.isSafeInteger(size)||size<32||size>MAX+8192||(item.size&&item.size!==size))throw Error('受信サイズが不正です。');
    item.size=size;
    // Enforce the bound while reading, even if a broken backend ignores the range.
    const reader=res.body.getReader(),parts=[];let length=0;
    try{for(;;){const {value,done}=await reader.read();if(done)break;length+=value.length;if(length>CHUNK||item.offset+length>size)throw Error('受信サイズが不正です。');parts.push(value);}}finally{await reader.cancel().catch(()=>{});}
    if(length!==Math.min(CHUNK,size-item.offset))throw Error('受信が途中で切れました。再試行してください。');
    item.chunks.push(...parts);item.offset+=length;progress(item.offset,size);
  }
  return new Uint8Array(await new Blob(item.chunks).arrayBuffer());
}
export function initHttpsTransfer(qrSvg, prepareQr = () => {}) {
  const panel=$('https-transfer'),status=$('https-status'),qr=$('https-qr'),upload=$('https-upload'),receive=$('https-receive');
  let incoming=null,busy=false,savedUrl=null,outgoing=null,pending=null,controller=null;
  const say=s=>{status.textContent=s;};
  const disable=v=>{busy=v;upload.disabled=v||!!outgoing;receive.disabled=v||!incoming;$('https-revoke').disabled=v||!(outgoing||pending);$('https-pause').disabled=!v;$('https-file').disabled=v||!!pending||!!outgoing;};
  const progress=(done,total)=>{const p=$('https-progress');p.hidden=false;p.value=done;p.max=total;$('https-bytes').textContent=`${Math.floor(done/total*100)}% (${done.toLocaleString()} / ${total.toLocaleString()} bytes)`;};
  const clearSave=()=>{if(savedUrl)URL.revokeObjectURL(savedUrl);savedUrl=null;$('https-save').classList.add('hidden');$('https-save').removeAttribute('href');};
  $('https-server').textContent=location.origin;
  function readHash() {
    if(!location.hash.startsWith('#https='))return;
    controller?.abort();
    const p=new URLSearchParams(location.hash.slice(1)),id=p.get('https'),key=p.get('key');
    history.replaceState(null,'',location.pathname+location.search);
    const options = panel.parentElement.closest('details');
    if (options) options.open = true;
    panel.open = true;
    panel.scrollIntoView({block:'nearest'});
    clearSave();incoming=null;
    if(!/^[a-f0-9]{48}$/.test(id||'')||!/^[A-Za-z0-9_-]{43}$/.test(key||'')){disable(busy);say('共有QRが正しくありません。');return;}
    const raw=unb64(key);
    if(raw.length!==32){disable(busy);say('共有鍵が正しくありません。');return;}
    incoming={id,raw};disable(busy);say('送信元と管理者の許可を確認し「受け取る」を押してください。');
  }
  upload.onclick=async()=>{
    if(busy||outgoing)return;
    const file=$('https-file').files[0],token=$('https-token').value;
    if(!$('https-consent').checked){say('送信先と一時保存への同意を確認してください。');return;}
    if((!file&&!pending)||!token){say('ファイルと管理者指定の送信用キーを入力してください。');return;}
    if(file?.size>MAX){say('ファイルは32 MiBまでです。');return;}
    disable(true);controller=new AbortController();const signal=controller.signal;
    try {
      say('専用バックエンドを確認中…');await capabilities(signal);
      if(!pending){say('暗号化しています…');const key=random(32);pending={key,body:await encryptFile(file,key)};}
      signal.throwIfAborted();say('暗号文を分割送信中…');
      await uploadChunks(pending,token,{signal,progress});
      const link=location.origin+location.pathname+'#https='+pending.id+'&key='+b64(pending.key);
      outgoing={id:pending.id,link};pending=null;
      // Keep deletion available even if QR rendering fails.
      $('https-copy').classList.remove('hidden');
      await prepareQr();signal.throwIfAborted();qr.innerHTML=qrSvg(link);
      say('共有QRを対象者にだけ渡してください。期限は送信開始から最大1時間です。');
    }catch(e){say(signal.aborted?'中断しました。再試行で続きから再開できます。':e.message||'送信できませんでした。');if(e.status===404&&pending?.id){pending=null;say(e.message+' ファイルを選び直して新規送信してください。');}}finally{disable(false);}
  };
  receive.onclick=async()=>{
    if(busy||!incoming)return;
    const item=incoming;disable(true);clearSave();controller=new AbortController();const signal=controller.signal;
    try {
      say('暗号文を分割受信中…');await capabilities(signal);
      const bytes=await downloadChunks(item,{signal,progress});
      say('復号・改ざん検査中…');const result=await decryptFile(bytes,item.raw);signal.throwIfAborted();
      savedUrl=URL.createObjectURL(result.blob);const a=$('https-save');a.href=savedUrl;a.download=result.name;a.textContent=result.name+' を保存';a.classList.remove('hidden');item.chunks=[];item.offset=0;
      say('整合性を確認しました。保存ボタンを押してください。');
    }catch(e){if(e.name==='OperationError'){item.chunks=[];item.offset=0;}say(signal.aborted?'中断しました。再試行で続きから再開できます。':e.name==='OperationError'?'復号・整合性検査に失敗しました。保存せず、共有QRを確認して再試行してください。':e.message||'受信できませんでした。');}finally{disable(false);}
  };
  $('https-pause').onclick=()=>controller?.abort();
  $('https-copy').onclick=async()=>{if(!outgoing)return;try{await navigator.clipboard.writeText(outgoing.link);say('共有リンクをコピーしました。');}catch{say('コピーできませんでした。QRを利用してください。');}};
  $('https-revoke').onclick=async()=>{
    const item=outgoing||pending;if(busy||!item)return;disable(true);
    try{if(item.id)await request('revoke/'+item.id,{method:'POST',headers:{'X-QRDrop-Upload-Key':$('https-token').value}});outgoing=pending=null;qr.innerHTML='';$('https-copy').classList.add('hidden');say('共有・途中送信を削除しました。');}catch(e){say(e.message);}finally{disable(false);}
  };
  window.addEventListener('hashchange',readHash);readHash();disable(false);
}
