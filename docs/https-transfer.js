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
async function request(path, options={}) {
  const res=await fetch(api(path),{...options,cache:'no-store',credentials:'same-origin',referrerPolicy:'no-referrer',redirect:'error',signal:AbortSignal.timeout(120000)});
  if(!res.ok) {
    if(res.status===401||res.status===403) throw Error('サーバーの利用権限または送信用キーを確認してください。');
    if(res.status===404||res.status===405) throw Error('転送サーバーが未設定か、共有期限が切れています。');
    if(res.status===413) throw Error('ファイルが大きすぎます。');
    if(res.status===429||res.status===507) throw Error('サーバーが混雑しています。');
    throw Error('通信できませんでした（HTTP '+res.status+'）。');
  }
  return res;
}
export function initHttpsTransfer(qrSvg) {
  const panel=$('https-transfer'), status=$('https-status'), qr=$('https-qr'), upload=$('https-upload'), receive=$('https-receive');
  let incoming=null, busy=false, savedUrl=null, outgoing=null;
  const say=s=>{status.textContent=s;};
  const disable=v=>{busy=v;upload.disabled=v;receive.disabled=v||!incoming;$('https-revoke').disabled=v||!outgoing;};
  const clearSave=()=>{if(savedUrl)URL.revokeObjectURL(savedUrl);savedUrl=null;$('https-save').classList.add('hidden');$('https-save').removeAttribute('href');};
  function readHash() {
    if(!location.hash.startsWith('#https='))return;
    const p=new URLSearchParams(location.hash.slice(1)),id=p.get('https'),key=p.get('key');
    history.replaceState(null,'',location.pathname+location.search);
    panel.open=true; panel.scrollIntoView({block:'nearest'}); clearSave();
    if(!/^[a-f0-9]{48}$/.test(id||'')||!/^[A-Za-z0-9_-]{43}$/.test(key||'')){incoming=null;disable(busy);say('共有QRが正しくありません。');return;}
    const raw=unb64(key);
    if(raw.length!==32){incoming=null;disable(busy);say('共有鍵が正しくありません。');return;}
    incoming={id,raw};disable(busy);say('共有ファイルを受信できます。「受け取る」を押してください。');
  }
  upload.onclick=async()=>{
    if(busy)return;
    const file=$('https-file').files[0],token=$('https-token').value;
    if(!file||!token){say('ファイルと管理者指定の送信用キーを入力してください。');return;}
    if(file.size>MAX){say('ファイルは32 MiBまでです。');return;}
    disable(true);qr.innerHTML='';outgoing=null;$('https-copy').classList.add('hidden');
    try {
      say('暗号化しています…');
      const key=random(32), body=await encryptFile(file,key);
      say('許可済みサーバーへ送信中…');
      const res=await request('upload',{method:'POST',headers:{'Content-Type':'application/octet-stream','X-QRDrop-Upload-Key':token},body});
      const obj=await res.json();
      if(!/^[a-f0-9]{48}$/.test(obj.id||''))throw Error('サーバーの応答が正しくありません。');
      const link=location.origin+location.pathname+'#https='+obj.id+'&key='+b64(key);
      outgoing={id:obj.id,link};
      qr.innerHTML=qrSvg(link);$('https-copy').classList.remove('hidden');
      say('相手にQRを読み取ってもらってください。有効期限は最大1時間です。');
    } catch(e){say(e.message||'転送できませんでした。');} finally {disable(false);}
  };
  receive.onclick=async()=>{
    if(busy||!incoming)return;
    const item=incoming;disable(true);clearSave();
    try {
      say('暗号化ファイルを受信中…');
      const res=await request('download/'+item.id,{method:'POST'});
      if(Number(res.headers.get('Content-Length'))>MAX+8192)throw Error('受信サイズが大きすぎます。');
      const reader=res.body.getReader();let total=0;const chunks=[];
      try{for(;;){const {value,done}=await reader.read();if(done)break;total+=value.length;if(total>MAX+8192)throw Error('受信サイズが大きすぎます。');chunks.push(value);}}finally{await reader.cancel().catch(()=>{});}
      const bytes=new Uint8Array(total);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.length;}
      say('復号・改ざん検査中…');
      const result=await decryptFile(bytes,item.raw);
      savedUrl=URL.createObjectURL(result.blob);const a=$('https-save');a.href=savedUrl;a.download=result.name;a.textContent=result.name+' を保存';a.classList.remove('hidden');
      say('受信しました。保存ボタンを押してください。');
    }catch(e){say(e.name==='OperationError'?'復号できません。共有QRまたはファイルの整合性を確認してください。':e.message||'受信できませんでした。');}finally{disable(false);}
  };
  $('https-copy').onclick=async()=>{if(!outgoing)return;try{await navigator.clipboard.writeText(outgoing.link);say('共有リンクをコピーしました。');}catch{say('コピーできませんでした。QRを利用してください。');}};
  $('https-revoke').onclick=async()=>{
    if(busy||!outgoing)return;disable(true);
    try{await request('revoke/'+outgoing.id,{method:'POST',headers:{'X-QRDrop-Upload-Key':$('https-token').value}});outgoing=null;qr.innerHTML='';$('https-copy').classList.add('hidden');say('共有を終了しました。');}catch(e){say(e.message);}finally{disable(false);}
  };
  window.addEventListener('hashchange',readHash);readHash();
}
