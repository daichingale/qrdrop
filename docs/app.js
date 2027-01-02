import { WORKER_ORIGIN } from './relay-config.js';
import { relayKeys, RelayChannel, relayEndpoint, RELAY_LIMIT, DIRECT_WAIT_MS } from './worker-relay.js';
import { initOptical } from './optical.js';
import { payloadBytes, writableLane, waitForCandidates, screenAwake, candidateSummary, connectionDiagnosis, automaticConnectionPlan } from './connection.js';
import { initHttpsTransfer } from './https-transfer.js';
import { packWithRelay, unpackWithRelay, kindWithRelay } from './ice.js';
import init, { pack_sdp as packLegacy, unpack_sdp as unpackLegacy, packed_kind as kindLegacy, safety_code, qr_svg, qr_decode_rgba, Hasher } from './pkg/qrdrop_core.js';
import { initStore, canResume, probe, openSink, fileId, usage, clearAll, closeAll, freeSpace } from './store.js';
import { listPeers, savePeer, deletePeer, touchPeer, myId, myName, setMyName, newPairKey, peerRecord, seal, unseal, b64u, unb64u } from './peers.js';

const $ = (id) => document.getElementById(id);
const UA = navigator.userAgent;
const IOS = /iPhone|iPad|iPod/.test(UA) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const ANDROID = /Android/.test(UA);
const STANDALONE = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const EXT_TYPES = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', heic: 'image/heic', heif: 'image/heif',
  mp4: 'video/mp4', m4v: 'video/x-m4v', mov: 'video/quicktime', '3gp': 'video/3gpp', webm: 'video/webm', mkv: 'video/x-matroska', pdf: 'application/pdf' };
const guessType = (name, type) => type || EXT_TYPES[(/\.([a-z0-9]+)$/i.exec(name) || [])[1]?.toLowerCase()] || '';
const READ = 4 * 1024 * 1024;     // read files in 4 MB slices
const HIGH = 4 * 1024 * 1024;     // per-lane: pause sending above this buffered amount
const LOW = 1 * 1024 * 1024;      // per-lane: resume below this
const MAX_TEXT_LENGTH = 100000;
const HDR = 16;                   // chunk header: u32 batch id + u32 file index + f64 byte offset
let LANES = 4;                    // parallel connections opened (1 = main only)
let ACTIVE = 0;                   // lanes actually used for data (0 = all); tuned automatically per device pair
let onlineRequested = false, sessionLocalOnly = false, automaticSelection = true, selectionGeneration = 0;
const noNet = () => $('o-nonet').checked || sessionLocalOnly || (!onlineRequested && navigator.onLine === false);
const pack_sdp = (sdp, offer) => packWithRelay(sdp, offer, packLegacy);
const unpack_sdp = code => unpackWithRelay(code, unpackLegacy);
const packed_kind = code => kindWithRelay(code, kindLegacy);

let corePromise;
function prepareCore() {
  return corePromise ??= init().catch(cause => {
    corePromise = undefined;
    throw new Error('QR転送の準備ができませんでした。通信状況を確認して、もう一度お試しください。', { cause });
  });
}

let pc = null, dc = null, role = null, myCode = '';
let lanes = [];                   // open data channels used for file data (main + extra)
let extra = [];                   // extra RTCPeerConnections negotiated over the main channel
let scanMode = null, stream = null, scanTimer = null, detector = null;
let peerInfo = null;              // {id, name} of the device on the other end (from its hello)
let viaPeer = null;               // remembered device record, when connected by tapping its name
let resumeQueue = null;           // {peer, files}: files whose sending was interrupted

let optical = null;
const awake = screenAwake(navigator, document, () => !!(pc || dc || workerSession || stream || optical?.active()));
let disconnectTimer, lastAttempt = null;
let relayGeneration = 0;
const workerOrigin = relayEndpoint(WORKER_ORIGIN, location.origin);
let workerSession = null;

function stopWorkerRelay() {
  const session = workerSession;
  workerSession = null;
  if (!session) return;
  clearTimeout(session.timer);
  clearTimeout(session.expiry);
  session.channel?.close();
}

function workerStatus(text) {
  $('worker-diagnosis').textContent = text;
  $('connection-diagnostics').hidden = false;
}

function closeDirect() {
  const p = pc, d = dc;
  pc = dc = null;
  try { d?.close(); } catch {}
  try { p?.close(); } catch {}
}

function activateWorkerRelay(session) {
  if (workerSession !== session || session.channel.readyState === 'closed') return;
  clearTimeout(session.timer);
  clearTimeout(session.expiry);
  closeDirect();
  wireChannel(session.channel);
  session.channel.activate();
  if (session.channel.readyState !== 'open') return connectionFailed();
  LANES = 1;
  onConnected();
}

async function startWorkerRelay(secret, host) {
  stopWorkerRelay();
  const session = {host, code:null, paired:false, channel:null, chosen:false, bytes:0};
  workerSession = session;
  workerStatus('Cloudflare中継：接続を確認中');
  const keys = await relayKeys(secret, host);
  if (workerSession !== session) return null;
  const endpoint = new URL('/v1/' + keys.roomId + '/' + (host ? 'host' : 'guest'), workerOrigin);
  endpoint.protocol = endpoint.protocol === 'https:' ? 'wss:' : 'ws:';
  const channel = session.channel = new RelayChannel(new WebSocket(endpoint), keys, {
    status:workerStatus,
    paired() {
      if (workerSession !== session) return;
      session.paired = true;
      workerStatus('Cloudflare中継：相手を検出。直接接続を優先しています。');
      return sendWorkerAnswer(session);
    },
    async signal(message) {
      if (workerSession !== session) return;
      if (host && message.t === 'answer' && !session.answer) {
        if (typeof message.code !== 'string' || message.code.length > 12000) throw Error('Invalid answer');
        session.answer = true;
        if (message.code && pc) {
          try { await acceptAnswer(message.code); } catch { workerStatus('WebRTC返信を使用できません。中継を試します。'); }
        }
        if (workerSession !== session) return;
        const wait = message.code && pc && pc.connectionState !== 'failed' ? DIRECT_WAIT_MS : 0;
        session.timer = setTimeout(async () => {
          if (workerSession !== session || dc?.readyState === 'open') return;
          session.chosen = true;
          try {
            await channel.sendSignal({t:'relay'});
            activateWorkerRelay(session);
          } catch { if (workerSession === session) connectionFailed(); }
        }, wait);
      } else if (!host && message.t === 'relay' && session.answer) {
        session.chosen = true;
        activateWorkerRelay(session);
      }
    },
    closed(event) {
      if (workerSession !== session || dc === channel) return;
      stopWorkerRelay();
      if (role === 'guest' && dc?.readyState === 'open') { onConnected(); return; }
      workerStatus(event.code === 1008 ? 'Cloudflare中継：通信上限に達しました。' : 'Cloudflare中継：未接続。直接通信には返信QRを使用できます。');
      if (!pc || session.chosen || pc.connectionState === 'failed') connectionFailed();
    },
  });
  session.expiry = setTimeout(() => {
    if (workerSession === session && dc !== channel) channel.close();
  }, 180000);
  return session;
}

function sendWorkerAnswer(session) {
  if (!session.host && session.paired && session.code !== null && !session.answer) {
    session.answer = true;
    return session.channel.sendSignal({t:'answer', code:session.code});
  }
}

async function acceptWorkerOffer(code, secret) {
  role = 'guest';
  lastAttempt = {side:'guest', local:false, automatic:automaticSelection, method:lastAttempt?.side === 'guest' ? lastAttempt.method : undefined};
  const session = await startWorkerRelay(secret, false);
  if (!session) return;
  if (code !== '~') {
    try { return await acceptOffer(code, null, null, session); }
    catch {
      if (workerSession !== session) throw Error('直接接続とCloudflare中継を開始できませんでした。');
      closeDirect();
    }
  }
  if (workerSession !== session) return;
  showQR('Cloudflare中継に接続中…', '相手のQRDropを開いたままお待ちください。', false);
  $('show-status').textContent = '暗号化された接続を準備中…';
  session.code = '';
  await sendWorkerAnswer(session);
}

// ------------------------------------------------------------------ views
let qrCopyAttempt = 0;

function show(v) {
  qrCopyAttempt++;
  $('qr-copy-status').textContent = '';
  hideManualQrCode();
  if (v !== 'home') optical?.stop();
  for (const s of ['home', 'show', 'scan', 'conn']) $('v-' + s).classList.toggle('hidden', s !== v);
  window.scrollTo(0, 0);
  awake.sync();
}
function fmt(n) {
  if (n < 1024) return Math.round(n) + ' B';
  const u = ['KB', 'MB', 'GB', 'TB']; let i = -1;
  do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
  return n.toFixed(n < 10 ? 1 : 0) + ' ' + u[i];
}
function esc(s) { return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
// Only use a TURN server explicitly approved and configured by the user. Never publish credentials.
function turnServer() {
  if (noNet()) return null;
  const urls = $('o-turn-url').value.trim(), username = $('o-turn-user').value.trim(), credential = $('o-turn-pass').value;
  if (!urls && !username && !credential && !$('o-turn-only').checked) return null;
  if (!/^turns?:[^\s/?#]+(?::\d+)?(?:\?transport=tcp)?$/i.test(urls) || !username || !credential)
    throw new Error('中継設定を確認してください。管理者から指定されたTURN URL・ユーザー名・パスワードが必要です。');
  return { urls, username, credential };
}
function rtcConfig() {
  if (noNet()) return { iceServers: [] };
  const turn = turnServer();
  const iceServers = [{ urls:'stun:stun.l.google.com:19302' },{ urls:'stun:stun.cloudflare.com:3478' }];
  if (turn) iceServers.push(turn);
  return { iceServers, iceTransportPolicy: turn && $('o-turn-only').checked ? 'relay' : 'all' };
}
const connectionAdvice = () => noNet() ? 'インターネットなしの直接接続に失敗しました。同じWi-Fi・テザリングへの接続を確認してください。Wi-Fiも使わない場合は「QRだけで送る」を使ってください。' : '接続できませんでした。端末間通信が制限されている場合は、許可済みTURN・HTTPS転送、または小さいデータ向けの「QRだけで送る」を利用してください。';
function connectionFailed(dropped = false) {
  const local = noNet();if(pc) updateConnectionDiagnosis(pc,'failed');reset(connectionAdvice(), dropped);
  $('auto-help').hidden=false;
  if (!local) {
    $('advanced-options').open = true;
    $('https-transfer').open = true;
  }
}
let connectTimer;
function connectionTimeout(p, delay = 60000) {
  clearTimeout(connectTimer);
  connectTimer = setTimeout(() => { if (pc === p && dc?.readyState !== 'open' && p.remoteDescription) { connectionFailed(); } }, delay);
}
async function showRoute(p) {
  let timer;
  try {
    const stats = await Promise.race([p.getStats(),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('stats timeout')),1500);})]);
    if (p !== pc) return;
    const transport = [...stats.values()].find(s => s.type === 'transport' && s.selectedCandidatePairId);
    const pair = transport ? stats.get(transport.selectedCandidatePairId) : [...stats.values()].find(s => s.type === 'candidate-pair' && s.state === 'succeeded' && s.nominated);
    const local = pair && stats.get(pair.localCandidateId), remote = pair && stats.get(pair.remoteCandidateId);
    $('connection-route').textContent = local && remote ? (local.candidateType === 'relay' || remote.candidateType === 'relay' ? '中継通信（TURN）' : '直接通信（P2P）') : '通信経路：判定できません';
    if (local?.candidateType === 'relay' || remote?.candidateType === 'relay') LANES = 1;
  } catch {if(p===pc)$('connection-route').textContent='接続済み（通信経路の詳細を取得できませんでした）';} finally {clearTimeout(timer);}
}

function updateConnectionDiagnosis(p, stage) {
  let text = connectionDiagnosis({local:candidateSummary(p.localDescription?.sdp),remote:p.remoteDescription?candidateSummary(p.remoteDescription.sdp):null,localOnly:noNet(),stage,errors:p._iceErrors||[]});
  if(p._gatherComplete===false)text+='\n候補収集：上限時間で終了。新しいQRで再試行できます。';
  $('connection-diagnostics').hidden=false;$('diagnosis-text').textContent=text;
}
function retryConnection() {
  if(!lastAttempt)return;
  const attempt={...lastAttempt};
  if(attempt.automatic)return startAutomaticTransfer(attempt.side, attempt.method);
  return attempt.local ? startLocalTransfer(attempt.side) : startOnlineTransfer(attempt.side);
}

// ------------------------------------------------------------------ WebRTC setup
function newPC() {
  const p = new RTCPeerConnection(rtcConfig());
  p.onicecandidateerror = e => {
    if (p !== pc || dc?.readyState === 'open') return;
    p._iceErrors ||= [];if(Number.isInteger(e.errorCode)&&p._iceErrors.length<16)p._iceErrors.push(e.errorCode);
    updateConnectionDiagnosis(p, p.iceGatheringState!=='complete'?'gathering':p.remoteDescription?'connecting':'waiting');
  };
  p.onconnectionstatechange = () => {
    const s = p.connectionState;
    if (s === 'failed' && p === pc && !workerSession) { connectionFailed(true); }
    if (s === 'connected' && p === pc) { clearTimeout(disconnectTimer); if (p === pc && dc?.readyState === 'open') showRoute(p); }
    if (s === 'closed' && p === pc) reset('接続が閉じられました。もう一度接続すると受信済み部分から再開できます。', true);
    if (s === 'disconnected' && p === pc) {
      clearTimeout(disconnectTimer);
      $('connection-route').textContent = '通信の復帰を待っています…両端末でこの画面を開いてください。';
      disconnectTimer = setTimeout(() => { if (p === pc && p.connectionState === 'disconnected') reset('通信が戻りませんでした。もう一度接続すると受信済み部分から再開できます。', true); }, 15000);
    }
  };
  return p;
}
// QR contains a complete snapshot; later ICE candidates cannot be delivered separately.
async function gathered(p) {
  const result=await waitForCandidates(p, {offline:noNet()});
  p._gatherComplete=result.complete;
  if(p===pc){updateConnectionDiagnosis(p,p.remoteDescription?'connecting':'waiting');if(!result.complete)$('show-status').textContent='候補収集の上限時間に達しました。得られた候補で接続を試します。つながらない場合はQRを作り直してください。';}
  return result;
}
function wireChannel(ch) {
  dc = ch;
  dc.binaryType = 'arraybuffer';
  dc.bufferedAmountLowThreshold = LOW;
  dc.onopen = () => { if (ch === dc && (!workerSession || (role === 'host' && !workerSession.chosen))) onConnected(); };
  dc.onmessage = (event) => {
    if (ch !== dc) return;
    if (workerSession && ch !== workerSession.channel && role === 'guest') {
      // The first direct application message proves the host chose the RTC channel.
      onConnected();
    }
    onMessage(event);
  };
  dc.onclose = () => { if (ch === dc && (!workerSession || ch === workerSession.channel)) reset('切断されました。受信済みの部分は保存されているので、もう一度つなぐと続きから送れます。', true); };
}

async function probeAppNetwork() {
  // HEAD bypasses the GET-only offline cache. Only the existing app origin is contacted.
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),1500);
  try {const response=await fetch(new URL('manifest.webmanifest',location.origin+location.pathname),{method:'HEAD',cache:'no-store',credentials:'same-origin',redirect:'error',signal:controller.signal});return response.status>=100&&response.status<=599;}catch{return false;}finally{clearTimeout(timer);}
}
async function startAutomaticTransfer(side, method = 'camera') {
  stopAuto();if(pc || dc || workerSession)reset();stopRelay();stopPeerListen();
  const ticket=++selectionGeneration;
  automaticSelection=true;
  sessionLocalOnly = false;
  if (side === 'guest' && method === 'code') {
    onlineRequested = false;
    $('auto-help').hidden = true;
    $('e-core').classList.add('hidden');
    return startScan('offer', method);
  }
  $('auto-status').textContent='接続環境を確認しています…';
  const plan=await automaticConnectionPlan({localOnly:$('o-nonet').checked,onlineHint:navigator.onLine,probe:probeAppNetwork});
  if(ticket!==selectionGeneration)return;
  sessionLocalOnly=plan.local;onlineRequested=!plan.local;
  $('auto-status').textContent=plan.local?'同じWi-Fiで接続します。相手の返信QRも読み取ってください。':'使える接続経路を自動で試します。自動返信が届かない場合は、相手の返信QRを読み取ってください。';
  $('auto-help').hidden=true;$('e-core').classList.add('hidden');
  if(side==='host')return startHost();
  if(side==='guest')return startScan('offer');
  throw Error('操作が不正です。');
}

async function startLocalTransfer(side) {
  selectionGeneration++;automaticSelection=false;
  onlineRequested=false;
  stopAuto();
  if (pc || dc || workerSession) reset();
  sessionLocalOnly = true;
  stopRelay();stopPeerListen();
  $('e-core').classList.add('hidden');
  if (side === 'host') return startHost();
  if (side === 'guest') return startScan('offer');
  throw Error('接続方法が不正です。');
}

async function startOnlineTransfer(side) {
  selectionGeneration++;automaticSelection=false;
  stopAuto();
  if(pc || dc || workerSession)reset();stopRelay();stopPeerListen();
  onlineRequested=true;sessionLocalOnly=false;
  if(side==='host')return startHost();
  if(side==='guest')return startScan('offer');
  throw Error('接続方法が不正です。');
}

async function startHost() {
  if (pc || dc || workerSession) reset();
  lastAttempt={side:'host',local:noNet(),automatic:automaticSelection};
  role = 'host'; viaPeer = null;
  LANES = Math.min(8, Math.max(1, Number($('o-lanes').value) || 4));
  const local = noNet();
  const secret = !local && workerOrigin ? crypto.getRandomValues(new Uint8Array(32)) : null;
  const relayOnly = secret && $('o-worker-only').checked;
  const ticket = selectionGeneration;
  const description = local ? '相手の端末でQRDropの「受け取る」を押し、このQRを読み取ってください。' : '接続後はどちらからも送れます。';
  showQR('<span class="step">1</span>このQRを相手の端末に見せる', description, true);
  $('show-status').textContent = '接続情報を準備中…';
  const coreReady = prepareCore().catch(error => {
    if (ticket === selectionGeneration) fail(error.message);
  });
  if (!local) await coreReady;
  if (ticket !== selectionGeneration) return;
  if (!relayOnly) {
    try {
      const mine = pc = newPC();
      wireChannel(mine.createDataChannel('qd', { ordered: true }));
      const candidatesReady = (async () => {
        const offer = await mine.createOffer();
        if (pc !== mine) return;
        await mine.setLocalDescription(offer);
        if (pc === mine) await gathered(mine);
      })();
      await Promise.all([coreReady, candidatesReady]);
      if (pc !== mine || ticket !== selectionGeneration) return;
      myCode = pack_sdp(mine.localDescription.sdp, true);
    } catch (error) {
      if (ticket !== selectionGeneration) return;
      if (!secret) return fail(error.message || '利用できる接続候補がありません。');
      closeDirect();
      myCode = '~';
    }
  } else myCode = '~';
  if (ticket !== selectionGeneration) return;
  if (secret) await startWorkerRelay(secret, true);
  if (ticket !== selectionGeneration) return;
  relayKey = noNet() || secret ? null : crypto.getRandomValues(new Uint8Array(16));
  myLink = joinUrl(myCode, relayKey, secret);
  renderQR(noNet() ? '#c=' + encodeURIComponent(myCode) + '&n=1' : myLink);
  $('show-status').textContent = secret ? '相手の読み取りを待っています。直接接続できない場合は暗号化中継に切り替わります。' :
    relayKey ? '相手の読み取りを待っています…' : '相手が読み取ったら、下の「返信QRを読み取る」を押してください。';
  $('b-copy').textContent = local ? '接続リンクをコピー' : '参加用リンクをコピー（メッセージで送る場合）';
  $('reply-actions').classList.toggle('hidden', myCode === '~');
  if (relayKey) relayListen(relayKey).catch(() => {
    if (ticket !== selectionGeneration || !pc) return;
    $('show-status').textContent = '自動返信を受け取れません。相手に出た返信QRを読み取ってください。';
  });
}

// deliver(code): sends our answer back automatically (encrypted relay); returns when sent.
// peerName: set when the offer came from a remembered device (no QR shown at all).
async function acceptOffer(code, deliver, peerName, session) {
  lastAttempt={side:'guest',local:noNet(),automatic:automaticSelection,method:lastAttempt?.side === 'guest' ? lastAttempt.method : undefined};
  role = 'guest';
  const mine = pc = newPC();
  mine.ondatachannel = (e) => { if (pc === mine) wireChannel(e.channel); };
  await mine.setRemoteDescription({ type: 'offer', sdp: unpack_sdp(code) });
  if (pc !== mine) return;
  await mine.setLocalDescription(await mine.createAnswer());
  if (pc !== mine) return;
  showQR(peerName ? `${esc(peerName)}とつないでいます…` : '<span class="step">2</span>つないでいます…', '', !peerName);
  $('b-copy').textContent = 'コードをコピー（カメラが使えない時）';
  $('show-status').textContent = '接続情報を準備中…';
  await gathered(mine);
  if (pc !== mine) return;
  if (dc?.readyState === 'open') return;
  connectionTimeout(mine, 120000);
  try { myCode = pack_sdp(mine.localDescription.sdp, false); }
  catch (e) {
    if (session) throw e;
    return fail('利用できる接続候補がありません。Wi-FiまたはTURN設定・管理者の許可状況を確認してください。');
  }
  myLink = myCode;
  if (session) {
    session.code = myCode;
    sendWorkerAnswer(session)?.catch(() => session.channel.close());
    renderQR(myCode);
    $('show-desc').textContent = '直接接続を試しています。自動返信が使えないときは、相手にこの返信QRを読み取ってもらってください。';
    $('show-status').textContent = '';
    return;
  }
  if (deliver) {
    try {
      await deliver(myCode);
      if (pc !== mine || dc?.readyState === 'open') return;
      $('show-desc').textContent = peerName ? '' : '相手に自動で返事を送りました。数秒でつながります。つながらない時だけ、このQRを相手に読み取ってもらってください。';
      $('show-status').textContent = '';
      if (!peerName) renderQR(myCode);
      return;
    } catch { if (pc !== mine || dc?.readyState === 'open') return; if (peerName) return fail('通信できませんでした。ネット接続を確認してください。'); }
  }
  $('show-title').innerHTML = '<span class="step">2</span>このQRを相手に読み取ってもらう';
  $('show-desc').textContent = (deliver ? '自動送信できませんでした（ネット未接続など）。' : '') + '相手に返信QRを読み取ってもらうか、コピーした返信コードを貼り付けてもらってください。';
  renderQR(myCode);
  $('show-status').textContent = '相手の読み取りを待っています…';
}

async function acceptAnswer(code) {
  const mine = pc;
  if (!mine || mine.remoteDescription || mine._answerApplying) return;
  mine._answerApplying = true;
  try {
    await mine.setRemoteDescription({ type: 'answer', sdp: unpack_sdp(code) });
    if (pc !== mine || dc?.readyState === 'open') return;
    stopRelay();clearTimeout(inviteTimer);connectionTimeout(mine);updateConnectionDiagnosis(mine,'connecting');
    show('show');$('show-status').textContent = 'つないでいます…両端末でQRDropを開いてください。';
  } finally { mine._answerApplying = false; }
}

function showQR(title, desc, withQR) {
  $('show-title').innerHTML = title;
  $('show-desc').textContent = desc;
  $('show-qr').innerHTML = '';
  $('show-qr').classList.toggle('hidden', !withQR);
  $('b-copy').classList.toggle('hidden', !withQR);
  $('b-copy').disabled = true;
  $('reply-actions').classList.add('hidden');
  $('b-retry-show').classList.toggle('hidden', !lastAttempt);
  show('show');
}
function renderQR(text) {
  $('show-qr').innerHTML = qr_svg(text);
  $('b-copy').disabled = false;
}

function hideManualQrCode() {
  $('qr-copy-fallback').hidden = true;
  $('qr-copy-value').value = '';
}

async function copyQrCode() {
  const text = myLink || myCode;
  if (!text) return;
  const attempt = ++qrCopyAttempt;
  const status = $('qr-copy-status');
  status.textContent = '';
  try {
    await navigator.clipboard.writeText(text);
    if (attempt !== qrCopyAttempt) return;
    hideManualQrCode();
    status.textContent = 'コピーしました。';
  } catch {
    if (attempt !== qrCopyAttempt) return;
    const field = $('qr-copy-value');
    field.value = text;
    $('qr-copy-fallback').hidden = false;
    status.textContent = '自動でコピーできませんでした。下の欄からコピーしてください。';
    if (document.activeElement === $('b-copy') || document.activeElement === document.body) {
      field.focus();
      field.select();
    }
  }
}

// The code and the one-time key ride in the URL fragment (#…), which browsers never send to any server.
function joinUrl(code, key, secret) {
  return location.origin + location.pathname + '#c=' + encodeURIComponent(code) + (key ? '&k=' + b64u(key) : '') + (noNet() ? '&n=1' : '&n=0') + (secret ? '&r=' + b64u(secret) : '');
}
function parseJoin(txt) {
  txt = String(txt || '').trim();
  const i = txt.indexOf('#c=');
  if (i < 0) return { code: txt, key: null, nonet: false, mode:null };
  const p = new URLSearchParams(txt.slice(i + 1));
  let key = null;
  try { const k = unb64u(p.get('k') || ''); if (k.length === 16) key = k; } catch {}
  let secret = null;
  const encoded = p.get('r') || '';
  if (/^[A-Za-z0-9_-]{43}$/.test(encoded)) {
    const bytes = unb64u(encoded);
    if (bytes.length === 32) secret = bytes;
  }
  return { secret, code: p.get('c') || '', key, nonet: p.get('n') === '1', mode:p.get('n')==='1'?'local':(p.get('n')==='0'||key)?'online':null };
}

// ------------------------------------------------------------------ encrypted relay for the reply
// Lets a PC without a camera get the phone's reply automatically. The relay (ntfy.sh, a public
// pub/sub service) only ever sees AES-GCM ciphertext under a key that exists solely inside the QR
// code, on a random topic. It cannot read, alter or forge the reply; at worst it can drop it, and
// then the manual QR fallback still works. File data never goes through it.
const RELAY = location.hostname === 'localhost' ? location.origin + '/relay' : 'https://ntfy.sh';
let relayKey = null, relayES = null, myLink = '';
async function relayTopic(key) {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', key));
  return 'qrdrop-' + [...h.slice(0, 16)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
async function aesKey(key) { return crypto.subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt', 'decrypt']); }
const AAD = new TextEncoder().encode('qrdrop-answer-v1');
async function relayPost(topic, body) {
  if (noNet()) throw Error('offline');
  const ctl = new AbortController();const t = setTimeout(() => ctl.abort(), 6000);
  try {
    const r=await fetch(`${RELAY}/${topic}`,{method:'POST',body,signal:ctl.signal,referrerPolicy:'no-referrer',credentials:'omit',cache:'no-store',redirect:'error'});
    if(!r.ok)throw Error('relay '+r.status);
  } finally {clearTimeout(t);}
}
async function relaySend(key, code) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: AAD }, await aesKey(key), new TextEncoder().encode(code)));
  const body = new Uint8Array(12 + ct.length); body.set(iv); body.set(ct, 12);
  await relayPost(await relayTopic(key), b64u(body));
}
async function relayListen(key) {
  stopRelay();
  const owner = pc, generation = relayGeneration;
  if (noNet()) throw new Error('offline');
  const k = await aesKey(key);
  const topic = await relayTopic(key);
  if (pc !== owner || generation !== relayGeneration || !owner || owner.remoteDescription || noNet()) return;
  const es = new EventSource(`${RELAY}/${topic}/sse?since=all`);
  relayES = es;
  es.onerror = () => { if (relayES === es && pc && !pc.remoteDescription) $('show-status').textContent = '自動返信の通信に失敗しました。相手に出た返信QRを読み取るか、コードを貼り付けてください。'; };
  es.onmessage = async (e) => {
    if (es !== relayES || pc !== owner) return;
    let msg; try { msg = JSON.parse(e.data); } catch { return; }
    if (msg.event && msg.event !== 'message') return;
    try {
      const b = unb64u(String(msg.message || ''));
      const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b.slice(0, 12), additionalData: AAD }, k, b.slice(12));
      const code = new TextDecoder().decode(pt);
      if (pc === owner && es === relayES && packed_kind(code) === 'answer') await acceptAnswer(code);
    } catch { /* not ours / tampered: ignore */ }
  };
}
function stopRelay() { relayGeneration++;if (relayES) { relayES.close(); relayES = null; } }

// ------------------------------------------------------------------ remembered devices
let peers = [], peerES = null, invite = null, inviteTimer = null;
// automatic reconnect after a drop (e.g. an iPhone screen locked mid-transfer): both sides retry,
// and whichever comes back first reconnects; the rest of the files then resume automatically.
let autoPeer = null, autoTimer = null, autoTries = 0, autoResumed = false;
const acceptedIds = new Set();    // file ids accepted in this session: re-offers of these are taken automatically
const AUTO_DELAYS = [1500, 3000, 6000, 10000, 15000, 20000, 30000, 30000, 45000, 60000, 60000, 60000, 60000, 60000, 60000];
function info(m) { const e = $('i-core'); e.textContent = m || ''; e.classList.toggle('hidden', !m); }
function stopAuto() { autoPeer = null; clearTimeout(autoTimer); autoTries = 0; info(''); }
function scheduleAuto() {
  clearTimeout(autoTimer);
  if (!autoPeer) return;
  if (autoTries >= AUTO_DELAYS.length) { const p = peers.find((x) => x.id === autoPeer); stopAuto(); info(''); $('e-core').textContent = `${p ? p.name : '相手'}に再接続できませんでした。相手の端末でQRDropを開いて、名前を押してください。`; $('e-core').classList.remove('hidden'); return; }
  autoTimer = setTimeout(tryAuto, AUTO_DELAYS[autoTries]);
}
function tryAuto() {
  if (!autoPeer || pc) return;
  if (document.hidden) return;                       // resumes on visibilitychange
  const p = peers.find((x) => x.id === autoPeer);
  if (!p) return stopAuto();
  autoTries++;
  $('e-core').classList.add('hidden');
  info(`${p.name}に自動で再接続しています…（相手の画面でもQRDropを開いてください）`);
  connectPeer(p, true).catch(() => { if (!pc) scheduleAuto(); });
}
const seen = new Set();
async function refreshPeers() {
  peers = await listPeers();
  const box = $('peer-list');
  box.innerHTML = '';
  for (const p of peers) {
    const row = document.createElement('div'); row.className = 'peer';
    const b = document.createElement('button'); b.className = 'sec peer-btn';
    const d = new Date(p.last);
    b.innerHTML = `<span class="pn"></span><small>前回 ${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}</small>`;
    b.querySelector('.pn').textContent = p.name;
    b.onclick = () => connectPeer(p).catch((e) => fail(String(e.message || e)));
    const x = document.createElement('button'); x.className = 'sec sm'; x.textContent = '削除'; x.title = 'この端末を忘れる';
    x.onclick = async () => { await deletePeer(p.id); refreshPeers(); };
    row.append(b, x); box.append(row);
  }
  $('c-peers').classList.toggle('hidden', !peers.length);
  peerListen();
}
// Listen on every remembered device's topic (one stream) while not connected.
function peerListen() {
  stopPeerListen();
  if (noNet() || !peers.length || (dc && dc.readyState === 'open')) return;
  const byTopic = new Map(peers.map((p) => [p.topic, p]));
  const es = new EventSource(`${RELAY}/${peers.map((p) => p.topic).join(',')}/sse`);
  peerES = es;
  es.onmessage = async (e) => {
    if (noNet() || peerES !== es) return;
    let msg; try { msg = JSON.parse(e.data); } catch { return; }
    if (msg.event && msg.event !== 'message') return;
    const p = byTopic.get(msg.topic); if (!p) return;
    let o; try { o = await unseal(p.key, String(msg.message || '')); } catch { return; }
    if (noNet() || peerES !== es) return;
    const key = `${o.k}:${o.n}`;
    if (o.from === myId() || o.from !== p.id || seen.has(key) || Math.abs(Date.now() - Number(o.ts)) > 5 * 60 * 1000) return;
    seen.add(key);
    if (o.k === 'offer') {
      try { await prepareCore(); }
      catch (error) { if (peerES === es) fail(error.message); return; }
      if (noNet() || peerES !== es) return;
      if (dc && dc.readyState === 'open') return;            // busy with another connection
      if (invite && invite.peer === p.id && myId() < p.id) return;   // both called at once: keep ours
      if (pc || dc || workerSession) reset();
      viaPeer = p;
      if (o.nn) sessionLocalOnly = true;
      const deliver = async (code) => relayPost(p.topic, await seal(p.key, { k: 'answer', from: myId(), n: o.n, ts: Date.now(), code }));
      acceptOffer(String(o.code), deliver, p.name).catch((err) => fail(String(err.message || err)));
    } else if (o.k === 'answer' && invite && invite.peer === p.id && invite.n === o.n) {
      acceptAnswer(String(o.code)).catch((err) => fail(String(err.message || err)));
    }
  };
}
function stopPeerListen() { if (peerES) { peerES.close(); peerES = null; } }

async function connectPeer(p, auto = false) {
  if (noNet()) { stopAuto(); info('インターネットなしでは名前による接続は使えません。両端末でQRを読み取って接続してください。'); return; }
  if (!auto) stopAuto();
  const ticket = selectionGeneration;
  try { await prepareCore(); }
  catch (error) { if (ticket === selectionGeneration) fail(error.message); return; }
  if (ticket !== selectionGeneration) return;
  lastAttempt={side:'host',local:false,automatic:automaticSelection};
  if (pc || dc || workerSession) reset();
  $('e-core').classList.add('hidden');
  role = 'host'; viaPeer = p;
  LANES = Math.min(8, Math.max(1, Number($('o-lanes').value) || 4));
  const mine = pc = newPC();
  // mark "I'm calling p" right away, so a call from p arriving meanwhile is resolved consistently
  const my = invite = { peer: p.id, n: b64u(crypto.getRandomValues(new Uint8Array(9))) };
  wireChannel(mine.createDataChannel('qd', { ordered: true }));
  await mine.setLocalDescription(await mine.createOffer());
  if (pc !== mine) return;                         // replaced meanwhile (we answered p's call instead)
  showQR(`${esc(p.name)}に接続しています…`, '相手の端末でQRDropを開いておいてください（画面がついている状態）。', false);
  $('show-status').textContent = '';
  await gathered(mine);
  if (pc !== mine) return;
  try { myCode = pack_sdp(mine.localDescription.sdp, true); }
  catch (e) { return fail('利用できる接続候補がありません。Wi-FiまたはTURN設定・管理者の許可状況を確認してください。'); }
  if (!peerES) peerListen();
  await relayPost(p.topic, await seal(p.key, { k: 'offer', from: myId(), n: my.n, ts: Date.now(), code: myCode, nn: noNet() ? 1 : 0 }));
  if (pc !== mine || dc?.readyState === 'open') return;
  clearTimeout(inviteTimer);
  inviteTimer = setTimeout(() => {
    if (pc !== mine || (dc && dc.readyState === 'open')) return;
    if (auto) { reset(); return; }                     // reset() schedules the next automatic try
    fail(`${p.name}が見つかりませんでした。相手の端末でQRDropを開いてから、もう一度押してください。`);
  }, auto ? 25000 : 45000);
}

async function onConnected() {
  const relay = workerSession?.channel === dc ? workerSession : null;
  if (!relay) {
    const attemptedRelay = !!workerSession;
    stopWorkerRelay();
    if (attemptedRelay) workerStatus('Cloudflare中継：直接接続が成立したためファイル転送には使いません。');
  }
  clearTimeout(connectTimer);
  clearTimeout(disconnectTimer);
  stopScan(); stopRelay(); stopPeerListen(); clearTimeout(inviteTimer); invite = null;
  if (relay) $('safety').textContent = relay.channel.keys.code;
  else try { $('safety').textContent = safety_code(pc.localDescription.sdp, pc.remoteDescription.sdp); } catch { $('safety').textContent = '---'; }
  $('peer-name').textContent = viaPeer ? `${viaPeer.name}と接続中` : '接続中';
  show('conn');
  awake.sync();
  lanes = [dc];
  const connectedPC = pc;
  $('connection-route').textContent = '通信経路を確認中…';
  if (relay) {
    $('connection-route').textContent = 'Cloudflare中継（AES-256-GCMで暗号化）';
    workerStatus('Cloudflare中継：接続済み。1方向につき合計64 MiB、接続開始から最大30分。');
  } else updateConnectionDiagnosis(connectedPC,'connected');
  send({ t: 'hello', id: myId(), name: myName(), remember: !relay && $('o-remember').checked });
  if (relay) return;
  await showRoute(connectedPC);
  if (pc !== connectedPC) return;
  if (role === 'host' && !$('o-turn-only').checked) for (let k = 1; k < LANES; k++) openLane(k).catch(() => {});
}

async function onHello(m) {
  peerInfo = { id: String(m.id || '').slice(0, 40), name: String(m.name || '相手').slice(0, 40) };
  loadTuned();
  $('peer-name').textContent = `${peerInfo.name}と接続中`;
  if (viaPeer) { touchPeer(peerInfo.id, peerInfo.name).then(refreshPeersQuiet); }
  else if (role === 'host' && m.remember && $('o-remember').checked && peerInfo.id) {
    const raw = newPairKey();
    await savePeer(await peerRecord(peerInfo.id, peerInfo.name, raw));
    send({ t: 'pair', key: b64u(raw) });
    refreshPeersQuiet();
  }
  const wasAuto = autoPeer === peerInfo.id;
  if (wasAuto) stopAuto();
  if (resumeQueue && resumeQueue.peer === peerInfo.id && resumeQueue.files.length) {
    if (wasAuto || autoResumed) {
      const q = resumeQueue;
      setTimeout(() => { if (resumeQueue === q && !busy && !outQueue) offerFiles(q.files); }, 600);
    } else {
      $('resume-text').textContent = `前回中断したファイルが${resumeQueue.files.length}件あります`;
      $('c-resume').classList.remove('hidden');
    }
  }
  autoResumed = false;
  if (pendingShare && !busy) sendPendingShare();
}
async function onPair(m) {
  if (role !== 'guest' || !peerInfo || !$('o-remember').checked) return;
  try { await savePeer(await peerRecord(peerInfo.id, peerInfo.name, unb64u(m.key))); refreshPeersQuiet(); } catch {}
}
async function refreshPeersQuiet() { await refreshPeers(); }   // peerListen() itself stays quiet while connected

// ------------------------------------------------------------------ extra lanes
// Extra connections are negotiated over the already-authenticated, encrypted main
// channel, so no more QR scans are needed and the peer's DTLS fingerprints are
// delivered just as safely as the first one.
function addLane(ch) {
  ch.binaryType = 'arraybuffer';
  ch.bufferedAmountLowThreshold = LOW;
  ch.onmessage = onMessage;
  ch.onopen = () => { if (!lanes.includes(ch)) lanes.push(ch); updLanes(); };
  ch.onclose = () => { lanes = lanes.filter((x) => x !== ch); updLanes(); };
}
function lanePC() {
  const p = new RTCPeerConnection(rtcConfig());
  extra.push(p);
  return p;
}
async function openLane(k) {
  const p = lanePC();
  addLane(p.createDataChannel('lane' + k, { ordered: true }));
  await p.setLocalDescription(await p.createOffer());
  await gathered(p);
  p._k = k;
  send({ t: 'lane-offer', k, sdp: p.localDescription.sdp });
}
async function onLaneOffer(m) {
  if (extra.length >= 8) return;
  const p = lanePC();
  p.ondatachannel = (e) => addLane(e.channel);
  await p.setRemoteDescription({ type: 'offer', sdp: String(m.sdp) });
  await p.setLocalDescription(await p.createAnswer());
  await gathered(p);
  send({ t: 'lane-answer', k: m.k, sdp: p.localDescription.sdp });
}
async function onLaneAnswer(m) {
  const p = extra.find((x) => x._k === m.k && !x.remoteDescription);
  if (p) await p.setRemoteDescription({ type: 'answer', sdp: String(m.sdp) });
}
function updLanes() {
  const el = $('lanes'); if (!el) return;
  const used = ACTIVE ? Math.min(ACTIVE, lanes.length) : lanes.length;
  el.textContent = lanes.length > 1 ? `並列 ${used} 本で転送${autoLanes() ? '（自動調整）' : ''}` : '';
}
const autoLanes = () => $('o-lanes').value === '0';
const laneKey = () => 'qd-lanes:' + (peerInfo ? peerInfo.id : '');
function loadTuned() {
  ACTIVE = 0;
  if (!autoLanes() || !peerInfo) return;
  try { const v = JSON.parse(localStorage.getItem(laneKey()) || 'null'); if (v && Date.now() - v.t < 14 * 864e5) ACTIVE = v.k; } catch {}
  updLanes();
}
function saveTuned(k) { ACTIVE = k; try { localStorage.setItem(laneKey(), JSON.stringify({ k, t: Date.now() })); } catch {} updLanes(); }

// Auto-tuning: during the first seconds of a big transfer, try 1, 2 and all lanes for ~1.2 s each,
// measure what actually drained from the send buffers, and keep the fastest (fewest lanes on a tie).
function makeTuner() {
  if (!autoLanes() || ACTIVE || lanes.length < 2) return null;
  const steps = [...new Set([1, 2, lanes.length])];
  let idx = 0, t0 = 0, d0 = 0; const rates = [];
  const delivered = () => sentBytes - lanes.reduce((a, l) => a + l.bufferedAmount, 0);
  return {
    active: () => steps[idx],
    tick() {
      const now = performance.now();
      if (!t0) { t0 = now; d0 = delivered(); return; }
      if (now - t0 < 1200) return;
      rates.push((delivered() - d0) / (now - t0));
      idx++; t0 = now; d0 = delivered();
      if (idx >= steps.length) {
        const best = Math.max(...rates);
        const k = steps[rates.findIndex((r) => r >= best * 0.93)];
        saveTuned(k);
        this.done = true;
      }
    },
  };
}
let sentBytes = 0;

// ------------------------------------------------------------------ scanning
let scanGeneration = 0;
async function startScan(mode, method = 'camera') {
  const codeOnly = method === 'code';
  scanMode = mode;
  if (mode === 'offer') lastAttempt = {side:'guest',local:noNet(),automatic:automaticSelection,method};
  $('scan-title').textContent = codeOnly
    ? (mode === 'offer' ? 'コードで参加' : '返信コードでつなぐ')
    : (mode === 'offer' ? '相手のQRを読み取る' : '相手の返信QRを読み取る');
  $('e-scan').classList.add('hidden');
  $('t-paste').value = '';
  $('scan-camera').hidden = codeOnly;
  $('scan-code').open = codeOnly;
  $('scan-code').setAttribute('data-entry', method);
  $('b-retry-camera').hidden = true;
  show('scan');
  if (codeOnly) {
    stopScan();
    detector = null;
    $('t-paste').focus();
    return;
  }
  $('scan-title').focus();
  return startScanCamera();
}

async function startScanCamera() {
  stopScan();
  const attempt = scanGeneration;
  $('e-scan').classList.add('hidden');
  $('b-retry-camera').hidden = true;
  $('scan-preview').hidden = false;
  $('scan-status').textContent = 'カメラを起動しています…';
  detector = null;
  if (noNet()) prepareCore().catch(() => {});
  if ('BarcodeDetector' in window) { try { detector = new BarcodeDetector({ formats: ['qr_code'] }); } catch { detector = null; } }
  try {
    const camera = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment', width: { ideal: 1280 }, height: { ideal: 1280 } }, audio: false });
    if (attempt !== scanGeneration) { camera.getTracks().forEach(t => t.stop()); return; }
    stream = camera;awake.sync();
    const v = $('cam'); v.srcObject = stream; await v.play();
    if (attempt !== scanGeneration) return;
    const fm = stream.getVideoTracks()[0].getSettings().facingMode;
    v.classList.toggle('mirror', fm !== 'environment');
    $('scan-status').textContent = '画面を明るくして、QRを枠に合わせてください。';
    loop();
  } catch (e) {
    if (attempt !== scanGeneration) return;
    stopScan();
    awake.sync();
    $('scan-preview').hidden = true;
    $('scan-status').textContent = 'カメラを起動できませんでした。もう一度試すか、スクリーンショットやコードを使ってください。';
    $('b-retry-camera').hidden = false;
  }
}
let cvs, ctx;
const QR_FRAME_LIMIT = 720;
const QR_SCREENSHOT_TILE_LIMIT = 1280;

function decodeQrRegion(source, x, y, width, height, pixelLimit = QR_FRAME_LIMIT) {
  const scale = Math.min(1, pixelLimit / Math.max(width, height));
  cvs.width = Math.max(1, Math.round(width * scale));
  cvs.height = Math.max(1, Math.round(height * scale));
  ctx.drawImage(source, x, y, width, height, 0, 0, cvs.width, cvs.height);
  const frame = ctx.getImageData(0, 0, cvs.width, cvs.height);
  return qr_decode_rgba(frame.data, cvs.width, cvs.height);
}

async function decodeFrom(src, w, h, {searchEdges = false} = {}) {
  if (detector) {
    try { const r = await detector.detect(src); if (r.length) return r[0].rawValue; } catch {}
  }
  await prepareCore();
  if (!cvs) {
    cvs = document.createElement('canvas');
    ctx = cvs.getContext('2d', { willReadFrequently: true });
  }
  const whole = decodeQrRegion(src, 0, 0, w, h);
  if (whole || Math.max(w, h) <= QR_FRAME_LIMIT) return whole;

  // A phone held far from the webcam often occupies the middle of the frame.
  const side = Math.max(1, Math.round(Math.min(w, h) * 0.75));
  const center = decodeQrRegion(src, (w - side) / 2, (h - side) / 2, side, side);
  if (center || !searchEdges) return center;

  // Screenshots can put the small code anywhere. Overlap crops to include codes across crop edges.
  const tileWidth = Math.ceil(w / 2), tileHeight = Math.ceil(h / 2);
  const lastX = w - tileWidth, lastY = h - tileHeight;
  for (const y of new Set([0, Math.round(lastY / 2), lastY])) {
    for (const x of new Set([0, Math.round(lastX / 2), lastX])) {
      const code = decodeQrRegion(src, x, y, tileWidth, tileHeight, QR_SCREENSHOT_TILE_LIMIT);
      if (code) return code;
    }
  }
  return null;
}
async function loop() {
  const attempt = scanGeneration;
  const v = $('cam');
  if (!stream) return;
  if (v.readyState >= 2) {
    let txt;
    try { txt = await decodeFrom(v, v.videoWidth, v.videoHeight); }
    catch (error) {
      if (attempt === scanGeneration) { stopScan(); scanErr(error.message); }
      return;
    }
    if (attempt !== scanGeneration || !stream) return;
    if (txt && (await handleCode(txt))) return;
  }
  if (attempt === scanGeneration) scanTimer = setTimeout(loop, 120);
}
function stopScan() {
  scanGeneration++;
  clearTimeout(scanTimer);
  if (stream) stream.getTracks().forEach((t) => t.stop());
  stream = null;
  $('cam').srcObject = null;
}
async function handleCode(raw) {
  if(String(raw).trim().startsWith('QDO1|')){
    if(scanMode!=='offer'||pc||!optical){scanErr('このQRは小さいデータを画面だけで渡すためのものです。「受け取る」から読み取ってください。');return false;}
    try{await optical.receiveQr(String(raw).trim());return true;}catch(e){scanErr(e.message||'QRを読み取れませんでした。');return false;}
  }
  const j = parseJoin(raw), txt = j.code;
  const attempt = scanGeneration;
  try { await prepareCore(); }
  catch (error) { if (attempt === scanGeneration) fail(error.message); return true; }
  if (attempt !== scanGeneration) return true;
  let kind;
  try { kind = txt === '~' && j.secret && workerOrigin ? 'offer' : packed_kind(txt); } catch { return false; }
  if (kind !== scanMode) {
    scanErr(kind === 'offer' ? 'これは「接続を開始」側のQRです。相手の2つ目のQRを読み取ってください。' : 'これは返信用のQRです。相手の「接続を開始」のQRを読み取ってください。');
    return false;
  }
  stopScan();
  if (navigator.vibrate) navigator.vibrate(40);
  try {
    if (scanMode === 'offer') {
      if(j.mode==='online' && $('o-nonet').checked){fail('外部通信を使わない設定が有効です。ネットを使う相手と接続する場合は、ホームで「同じWi-Fiで直接つなぐ」をオフにし、「受け取る」を選び直してください。');return true;}
      if(j.mode){onlineRequested=j.mode==='online';sessionLocalOnly=j.mode==='local';}
      viaPeer = null;
      if (j.secret && workerOrigin && !noNet()) await acceptWorkerOffer(txt, j.secret);
      else await acceptOffer(txt, j.key && !noNet() ? (c) => relaySend(j.key, c) : null);
    } else await acceptAnswer(txt);
  } catch (e) { fail('コードを読み込めませんでした: ' + (e.message || e)); }
  return true;
}
function scanErr(m) { $('e-scan').textContent = m; $('e-scan').classList.remove('hidden'); }

// ------------------------------------------------------------------ transfer protocol
// text (main channel):
//   {t:'offer',files:[{name,size,type,id}]}  {t:'accept',from:{i:bytesAlreadyHere}}  {t:'reject'}
//   {t:'done',i,hash}  {t:'ack',i,ok}  {t:'cancel',i}  {t:'text',v}  {t:'hello',…}  {t:'pair',key}
//   {t:'lane-offer',k,sdp}  {t:'lane-answer',k,sdp}
// binary (any lane): [u32 batch][u32 file index][f64 byte offset][data], spread over all lanes and put back
//   in order on the receiver, which streams it to disk (OPFS) and hashes it in a worker.
// Resume: each file has an id (hash of name/size/mtime/head/tail). The receiver answers an offer
//   with how many bytes of each id it already has; the sender hashes that prefix locally and
//   only sends the rest. The final BLAKE3 check covers the whole file either way.
let outQueue = null;      // files waiting for accept
let inOffer = null;       // incoming offer
let rxs = new Map();      // file index -> receive state
let rxDone = 0;
let sending = null;       // files being sent (for acks)
let busy = false;

function send(o) { if (dc && dc.readyState === 'open') dc.send(JSON.stringify(o)); }

function readDroppedFiles(dataTransfer) {
  const items = [...(dataTransfer?.items ?? [])].filter(item => item.kind === 'file');
  if (!items.length) return {files: [...(dataTransfer?.files ?? [])], hasFolder: false};

  const files = [];
  let hasFolder = false;
  for (const item of items) {
    const getEntry = item.getAsEntry ?? item.webkitGetAsEntry;
    if (getEntry?.call(item)?.isDirectory) {
      hasFolder = true;
      continue;
    }
    const file = item.getAsFile();
    if (file) files.push(file);
  }
  return {files, hasFolder};
}

async function offerFiles(files) {
  if (!dc || dc.readyState !== 'open') return;
  if (busy || outQueue) return alert2('前の転送が終わるまでお待ちください');
  const list = [...files];
  if (!list.length) return;
  const relay = workerSession?.channel === dc ? workerSession : null;
  const bytes = list.reduce((sum, file) => sum + file.size, 0);
  if (relay && (relay.bytes + bytes > RELAY_LIMIT || list.length > 100)) {
    return alert2('Cloudflare中継では合計64 MiB・一度に100件まで送れます。');
  }
  outQueue = list;
  for (const f of list) { f._cancel = null; f._acked = false; f._doneSent = false; f._ui = addItem('↑ ' + f.name, f.size, '準備中…', f); }
  let ids;
  try {
    ids = await Promise.all(list.map(fileId));
  } catch {
    if (outQueue !== list) return;
    outQueue = null;
    for (const f of list) f._ui.err('送信準備に失敗しました');
    alert2('ファイルを読み込めませんでした。端末で開けることを確かめ、選び直してください。');
    return;
  }
  if (outQueue !== list) return;
  for (const [index, file] of list.entries()) file._id = ids[index];
  $('c-resume').classList.add('hidden');
  list.batch = crypto.getRandomValues(new Uint32Array(1))[0];
  send({ t: 'offer', b: list.batch, files: list.map((f) => ({ name: f.name, size: f.size, type: f.type, id: f._id })) });
  for (const f of list) { f._ui.wait('相手の承認待ち…'); f._ui.cancelable(() => cancelOut(f)); }
}

function alert2(m) { const p = document.createElement('p'); p.className = 'err'; p.textContent = m; $('drop').after(p); setTimeout(() => p.remove(), 8000); }

// pick the open lane with the least queued data; wait if all are full
function pickLane(limit) {
  const use = limit ? lanes.slice(0, limit) : (ACTIVE ? lanes.slice(0, ACTIVE) : lanes);
  return writableLane(use, HIGH);
}

function cancelOut(f) {
  if (f._cancel || f._acked) return;
  f._cancel = 'local';
  if (outQueue && outQueue.includes(f)) {          // not accepted yet: withdraw it
    f._ui.err('取り消しました');
    if (outQueue.every((x) => x._cancel)) { send({ t: 'cancel', b: outQueue.batch, i: -1 }); outQueue = null; }
  }
}
function outFinished(f) {
  if (!sending || f._acked) return;
  f._acked = true;
  if ((sending._acks = (sending._acks || 0) + 1) >= sending.length) { sending = null; busy = false; resumeQueue = null; }
}

async function sendAll(from) {
  busy = true;
  const files = outQueue, owner = dc; outQueue = null; sending = files;
  const relay = workerSession?.channel === owner ? workerSession : null;
  for (let i = 0; i < files.length; i++) {
    const f = files[i], ui = f._ui;
    if (f._cancel) { if (f._cancel === 'local') send({ t: 'cancel', b: files.batch, i }); ui.err('中止しました'); outFinished(f); continue; }
    const start = Math.min(f.size, Math.max(0, Number(from && from[i]) || 0));
    const h = new Hasher();
    try {
      // hash the part the receiver already has (local disk read only, nothing is sent)
      if (start) ui.wait(`続きから再開（${fmt(start)}受信済み）`);
      for (let off = 0; off < start; off += READ) h.update(new Uint8Array(await f.slice(off, Math.min(off + READ, start)).arrayBuffer()));
      f._t0 = performance.now(); f._base = start;
      let next = f.slice(start, start + READ).arrayBuffer();           // prefetch next slice while sending
      let stopped = false;
      let tuner = !relay && f.size - start >= 48 * 1024 * 1024 ? makeTuner() : null;
      const chunkSize = relay ? 128 * 1024 - HDR : payloadBytes(pc, HDR);
      for (let off = start; off < f.size; off += READ) {
        const buf = new Uint8Array(await next);
        if (off + READ < f.size) next = f.slice(off + READ, off + 2 * READ).arrayBuffer();
        h.update(buf);
        for (let p = 0; p < buf.length; p += chunkSize) {
          if (f._cancel) { stopped = true; break; }
          const n = Math.min(chunkSize, buf.length - p);
          const msg = new Uint8Array(HDR + n);
          const dv = new DataView(msg.buffer);
          dv.setUint32(0, files.batch); dv.setUint32(4, i); dv.setFloat64(8, off + p);
          msg.set(buf.subarray(p, p + n), HDR);
          if (tuner) { tuner.tick(); if (tuner.done) tuner = null; }
          let l = pickLane(tuner ? tuner.active() : 0); if (l instanceof Promise) l = await l;
          if (dc !== owner || sending !== files) throw Error('closed');
          l.send(msg); sentBytes += msg.length;
          if (relay) relay.bytes += n;
        }
        if (stopped) break;
        ui.prog(off + buf.length, f._t0, start);
      }
      if (stopped) {
        if (f._cancel === 'local') send({ t: 'cancel', b: files.batch, i });
        ui.err(f._cancel === 'local' ? '中止しました（もう一度送ると続きから再開）' : '相手が中止しました');
        outFinished(f);
        continue;
      }
      if (dc !== owner || sending !== files) throw Error('closed');
      send({ t: 'done', b: files.batch, i, hash: h.finalize_hex() });
      f._doneSent = true;
      ui.wait('相手の検証待ち…');
    } catch (e) {
      if (sending !== files) return; // a newer connection/transfer already replaced this one
      // connection lost: remember what's left so it can resume after reconnecting
      const left = files.filter((x) => !x._acked && !x._cancel);
      for (const x of left) x._ui.err('切断されました（再接続すると続きから送れます）');
      if (peerInfo && left.length) resumeQueue = { peer: peerInfo.id, files: left };
      busy = false; sending = null;
      return;
    } finally { try { h.free(); } catch {} }
  }
}

function hideIncomingRequest() {
  $('c-incoming').classList.add('hidden');
  $('incoming-status').textContent = '';
}

function onMessage(e) {
  if (typeof e.data !== 'string') return onChunk(e.data);
  let m; try { m = JSON.parse(e.data); } catch { return; }
  if (m.t === 'offer') {
    if (busy || inOffer) return send({ t: 'reject' });
    const files = (Array.isArray(m.files) ? m.files : []).slice(0, 1000).map((f) => ({
      name: String(f.name).slice(0, 255), size: Math.max(0, Number(f.size) || 0), type: guessType(String(f.name), String(f.type || '').slice(0, 100)),
      id: /^[0-9a-f]{32}$/.test(f.id) ? f.id : b64u(crypto.getRandomValues(new Uint8Array(16))).replace(/[^A-Za-z0-9]/g, 'x'),
    }));
    files.batch = Number(m.b) >>> 0;
    files.phase = 'waiting';
    inOffer = files;
    if ($('o-auto').checked || files.every((f) => acceptedIds.has(f.id))) {
      acceptIncoming();
    } else {
      const total = files.reduce((a, f) => a + f.size, 0);
      $('incoming-total').textContent = `${files.length}件 · 合計 ${fmt(total)}`;
      const list = $('in-list');
      list.innerHTML = files.map((f) => `<div class="item"><div class="body"><div class="n">${esc(f.name)}</div><div class="m">${fmt(f.size)}</div></div></div>`).join('');
      $('c-incoming').classList.remove('hidden');
      list.scrollTop = 0;
      $('incoming-status').textContent = `${files.length}件の受け取りリクエストがあります。`;
    }
    if (navigator.vibrate) navigator.vibrate([60, 60, 60]);
  } else if (m.t === 'accept' && outQueue && outQueue.batch === m.b) {
    sendAll(m.from || {});
  } else if (m.t === 'reject' && outQueue) {
    for (const f of outQueue) f._ui.err('相手が断りました');
    outQueue = null;
  } else if (m.t === 'done' && inOffer && inOffer.batch === m.b && inOffer[m.i]) {
    const s = rxState(m.i); if (!s) return;
    s.hash = String(m.hash); tryFinish(m.i, s);
  } else if (m.t === 'ack' && sending && sending.batch === m.b && sending[m.i]) {
    const f = sending[m.i];
    if (f._acked) return;
    if (m.ok) { f._ui.prog(f.size, f._t0, f._base); f._ui.ok('送信完了 · 相手で検証OK · ' + fmt((f.size - (f._base || 0)) / ((performance.now() - f._t0) / 1000)) + '/s'); }
    else f._ui.err('相手側で検証に失敗しました');
    outFinished(f);
  } else if (m.t === 'cancel') {
    onRemoteCancel(Number(m.i), m.b);
  } else if (m.t === 'text') {
    showText(String(m.v || '').slice(0, MAX_TEXT_LENGTH));
  } else if (m.t === 'hello') {
    onHello(m);
  } else if (m.t === 'pair') {
    onPair(m);
  } else if (m.t === 'lane-offer') {
    onLaneOffer(m).catch(() => {});
  } else if (m.t === 'lane-answer') {
    onLaneAnswer(m).catch(() => {});
  }
}

function onRemoteCancel(i, b) {
  if (i === -1 && inOffer && inOffer.batch === b) {
    const offer = inOffer;
    hideIncomingRequest();
    if (offer.phase === 'receiving') {
      offer.forEach((file, index) => {
        if (file._fin) return;
        acceptedIds.delete(file.id);
        rxStop(index, '相手が送信を取り消しました');
      });
    } else {
      inOffer = null;
      if (offer.phase === 'checking') busy = false;
      alert2('相手が送信を取り消しました');
    }
    return;
  }
  if (sending && sending.batch === b && sending[i]) {
    const f = sending[i];
    if (!f._cancel) f._cancel = 'remote';
    if (f._doneSent && !f._acked) { f._ui.err('相手が中止しました'); outFinished(f); }   // otherwise the send loop handles it
    return;
  }
  if (inOffer && inOffer.batch === b && inOffer[i] && !inOffer[i]._fin) rxStop(i, '相手が中止しました（もう一度送ってもらうと続きから再開）');
}

function rxStop(i, msg) {
  const f = inOffer[i]; f._fin = true;
  const s = rxs.get(i); rxs.delete(i);
  if (s) s.ready.then((k) => k && k.close(false));
  f._ui.err(msg);
  if (++rxDone >= inOffer.length) { inOffer = null; rxDone = 0; busy = false; }
}

function rxState(i) {
  if (!inOffer || !inOffer[i]) return null;
  let s = rxs.get(i);
  if (!s) {
    const f = inOffer[i];
    if (f._fin || !f._ui) return null;    // not accepted (yet), or already finished/stopped
    s = { f, i, from: f._from || 0, next: f._from || 0, ooo: new Map(), q: [], sink: null, t0: performance.now(), ui: f._ui, hash: null };
    s.ready = openSink(f.id, s.from, f.type, f.size).then((k) => {
      if (k.from !== s.from) throw new Error('再開位置を確認できませんでした。もう一度送ってもらってください');
      s.sink = k;
      for (const [off, buf] of s.q) k.write(off, buf, HDR);
      s.q = [];
      return k;
    }).catch((err) => { if (!f._fin) { send({ t: 'cancel', b: inOffer.batch, i }); rxStop(i, /quota/i.test(err.message) ? '空き容量が足りません' : String(err.message || err)); } return null; });
    rxs.set(i, s);
  }
  return s;
}

function onChunk(buf) {
  if (buf.byteLength < HDR) return;
  const dv = new DataView(buf);
  if (!inOffer || dv.getUint32(0) !== inOffer.batch) return;     // leftover from a cancelled/older transfer
  const i = dv.getUint32(4), off = dv.getFloat64(8);
  const s = rxState(i); if (!s) return;
  if (off !== s.next) {                     // arrived early on a faster lane: park it
    if (off > s.next && off < s.f.size) s.ooo.set(off, buf);
    return;
  }
  take(s, off, buf);
  let nx;
  while ((nx = s.ooo.get(s.next))) { s.ooo.delete(s.next); take(s, s.next, nx); }
  if (!s.lastUi || performance.now() - s.lastUi > 150) { s.ui.prog(s.next, s.t0, s.from); s.lastUi = performance.now(); }
  tryFinish(i, s);
}
function take(s, off, buf) {
  s.next += buf.byteLength - HDR;
  if (s.sink) s.sink.write(off, buf, HDR); else s.q.push([off, buf]);
}

async function tryFinish(i, s) {
  if (s.hash === null || s.next < s.f.size || s.finishing) return;
  s.finishing = true;
  const { f, ui } = s;
  const sink = await s.ready;
  if (!sink || f._fin) return;
  let r;
  const b = inOffer.batch;
  try { r = await sink.finish(); } catch (err) { send({ t: 'ack', b, i, ok: false }); return rxStop(i, '保存できませんでした: ' + (err.message || err)); }
  if (f._fin) return;                     // stopped meanwhile (disk full, cancelled): keep that message
  rxs.delete(i); f._fin = true;
  const ok = r.hash === s.hash && r.size === f.size;
  send({ t: 'ack', b, i, ok });
  if (ok) {
    const secs = (performance.now() - s.t0) / 1000;
    ui.prog(f.size, null);
    ui.ok((s.from ? `続きから受信完了（${fmt(s.from)}は前回分）` : '受信完了') + ' · 検証OK · ' + fmt((f.size - s.from) / secs) + '/s', r.blob, f.name);
  } else {
    sink.close(true);
    ui.err('データが壊れています（検証失敗）。破棄しました');
  }
  if (++rxDone >= inOffer.length) { inOffer = null; rxDone = 0; busy = false; }
}

async function acceptIncoming() {
  if (!inOffer || busy) return;
  const offer = inOffer, channel = dc;
  busy = true;
  offer.phase = 'checking';
  hideIncomingRequest();
  const have = await probe(offer.map((f) => ({ id: f.id, size: f.size })));
  if (inOffer !== offer || dc !== channel) return;
  if (canResume()) {
    const need = offer.reduce((a, f) => a + f.size - (have[f.id] || 0), 0);
    const free = await freeSpace();
    if (inOffer !== offer || dc !== channel) return;
    if (free !== null && need > free) {
      busy = false; inOffer = null; send({ t: 'reject' });
      alert2(`空き容量が足りません（必要 ${fmt(need)}・空き ${fmt(free)}）。端末の空きを増やすか、詳細設定の一時保存データを削除してください`);
      return;
    }
  }
  const from = {};
  offer.forEach((f, i) => {
    acceptedIds.add(f.id);
    f._from = have[f.id] || 0; from[i] = f._from;
    f._ui = addItem('↓ ' + f.name, f.size, f._from ? `続きから再開（${fmt(f._from)}受信済み）` : '待機中…');
    if (f._from) f._ui.prog(f._from, null);
    f._ui.cancelable(() => { if (!f._fin) { acceptedIds.delete(f.id); send({ t: 'cancel', b: offer.batch, i }); rxStop(i, '中止しました（もう一度送ってもらうと続きから再開）'); } });
  });
  offer.phase = 'receiving';
  send({ t: 'accept', b: offer.batch, from });
}

function textSendError(message = '') {
  const error = $('text-send-error');
  error.textContent = message;
  error.classList.toggle('hidden', !message);
}

function sendText() {
  const input = $('t-send');
  const text = input.value.trim();
  if (!text) return;
  if (!dc || dc.readyState !== 'open') {
    textSendError('送信できません。接続を確認してから、もう一度送ってください。');
    return;
  }
  const payload = text.length <= MAX_TEXT_LENGTH ? JSON.stringify({t:'text',v:text}) : null;
  const limit = workerSession?.channel === dc ? undefined : pc?.sctp?.maxMessageSize;
  if (!payload || (Number.isFinite(limit) && limit > 0 && new TextEncoder().encode(payload).length > limit)) {
    textSendError('テキストが長すぎます。短く分けるか、ファイルとして送ってください。');
    return;
  }
  try {
    dc.send(payload);
  } catch {
    textSendError('送信できませんでした。接続を確認してから、もう一度送ってください。');
    return;
  }
  textSendError();
  input.value = '';
  input.style.height = '';
  textItem('↑ 送ったテキスト', text, false);
}
function showText(v) {
  textItem('↓ 受け取ったテキスト', v, true);
  if (navigator.vibrate) navigator.vibrate(60);
}
function fileBadge(name) {
  const m = /\.([a-z0-9]{1,5})$/i.exec(name);
  return m ? m[1].toUpperCase() : 'FILE';
}
function fmtTime(sec) {
  if (!isFinite(sec) || sec < 0) return '';
  if (sec < 60) return `残り${Math.max(1, Math.round(sec))}秒`;
  if (sec < 3600) return `残り${Math.floor(sec / 60)}分${Math.round(sec % 60)}秒`;
  return `残り${Math.floor(sec / 3600)}時間${Math.round((sec % 3600) / 60)}分`;
}
let savers = [];   // download links of received files, for "save all"
const previewUrls = new Set();
function updSaveAll() { $('b-saveall').classList.toggle('hidden', savers.length < 2); }

function setSavingAll(pending) {
  const button = $('b-saveall');
  button.disabled = pending;
  button.textContent = pending ? '保存を開始中…' : 'すべて保存';
}

async function saveAll() {
  if ($('b-saveall').disabled || savers.length < 2) return;
  const session = savers;
  const batch = [...session];
  setSavingAll(true);
  try {
    for (const [index, link] of batch.entries()) {
      if (session !== savers) break;
      link.click();
      if (index + 1 < batch.length) await new Promise(resolve => setTimeout(resolve, 350));
    }
  } finally {
    if (session === savers) setSavingAll(false);
  }
}

function textItem(label, v, incoming) {
  $('c-xfer').classList.remove('hidden');
  const el = document.createElement('div');
  el.className = 'item done';
  el.innerHTML = `<div class="thumb">${incoming ? '↓' : '↑'}</div><div class="body"><div class="m"></div><div class="n txt"></div><div class="acts"></div></div>`;
  el.querySelector('.m').textContent = label;
  el.querySelector('.txt').textContent = v;
  const acts = el.querySelector('.acts');
  const url = /^https?:\/\/\S+$/i.test(v) ? v : null;
  if (url && incoming) {
    const a = document.createElement('a'); a.href = url; a.target = '_blank'; a.rel = 'noopener noreferrer';
    a.className = 'btn'; a.textContent = '開く'; acts.append(a);
  }
  const b = document.createElement('button'); b.className = 'sec'; b.textContent = 'コピー';
  b.onclick = () => navigator.clipboard.writeText(v).then(() => { b.textContent = 'コピーしました'; }).catch(() => {});
  acts.append(b);
  $('xfer').prepend(el);
}

function addItem(name, size, msg, file) {
  $('c-xfer').classList.remove('hidden');
  const el = document.createElement('div');
  el.className = 'item';
  el.innerHTML = `<div class="thumb"></div><div class="body"><div class="n"></div><div class="bar"><i></i></div><div class="m"></div><div class="acts"></div></div>`;
  el.querySelector('.n').textContent = name;
  const th = el.querySelector('.thumb');
  const setThumb = (blob) => {
    if (blob && /^image\/(png|jpe?g|gif|webp|avif|bmp)$/i.test(blob.type) && blob.size < 50 * 1024 * 1024) {
      const img = document.createElement('img');
      const url = URL.createObjectURL(blob);
      previewUrls.add(url);
      img.alt = '';
      img.onerror = () => {
        if (previewUrls.delete(url)) URL.revokeObjectURL(url);
        img.remove();
        th.textContent = fileBadge(name);
      };
      img.src = url;
      th.textContent = '';
      th.append(img);
    } else th.textContent = fileBadge(name);
  };
  setThumb(file);
  const st = el.querySelector('.m'); st.textContent = `${fmt(size)} · ${msg}`;
  $('xfer').prepend(el);
  const bar = el.querySelector('i'), acts = el.querySelector('.acts');
  let cancelBtn = null;
  const clearCancel = () => { if (cancelBtn) { cancelBtn.remove(); cancelBtn = null; } };
  return {
    prog(n, t0, base = 0) {
      bar.style.width = (size ? (n / size) * 100 : 100).toFixed(1) + '%';
      if (t0) {
        const s = (performance.now() - t0) / 1000, rate = (n - base) / s;
        st.textContent = s > 0.3 && rate > 0 ? `${fmt(n)} / ${fmt(size)} · ${fmt(rate)}/s · ${fmtTime((size - n) / rate)}` : `${fmt(n)} / ${fmt(size)}`;
      }
    },
    cancelable(fn) {
      clearCancel();
      cancelBtn = document.createElement('button'); cancelBtn.className = 'sec'; cancelBtn.textContent = '中止';
      cancelBtn.onclick = () => { fn(); clearCancel(); };
      acts.append(cancelBtn);
    },
    ok(m, blob, fname) {
      clearCancel();
      el.classList.add('done'); bar.style.width = '100%'; st.textContent = `${fmt(size)} · ${m}`;
      if (!blob) return;
      setThumb(blob);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a'); a.href = url; a.download = fname;
      savers.push(a); updSaveAll();
      const file = new File([blob], fname, { type: blob.type });
      const media = /^(image|video)\//.test(blob.type);
      const canShare = navigator.canShare && blob.size < (IOS ? 4 * 1024 ** 3 : 300 * 1024 * 1024) && navigator.canShare({ files: [file] });
      const share = () => navigator.share({ files: [file] }).catch(() => {});
      const btn = (label, fn, sec) => { const b = document.createElement('button'); b.textContent = label; if (sec) b.className = 'sec'; b.onclick = fn; acts.append(b); };
      if (IOS && media && canShare) {           // iPhone: the share sheet is how a file gets into Photos
        btn(blob.type.startsWith('video') ? 'ビデオを保存' : '写真に保存', share);
        btn('ファイルに保存', () => a.click(), true);
      } else {
        btn('保存', () => a.click());
        if (canShare) btn('共有', share, true);
      }
    },
    wait(m) { st.textContent = `${fmt(size)} · ${m}`; },
    err(m) { clearCancel(); el.classList.add('err'); st.textContent = `${fmt(size)} · ${m}`; },
  };
}

// ------------------------------------------------------------------ home-screen install & Android share menu
function setupInstallHint() {
  let dismissed = false; try { dismissed = localStorage.getItem('qd-hint-x') === '1'; } catch {}
  if (STANDALONE || dismissed || !(IOS || ANDROID)) return;
  $('install-text').textContent = IOS
    ? 'Safariの共有ボタン →「ホーム画面に追加」。アプリのように開けて、つないだ端末の記憶も消えにくくなります。'
    : 'Chromeのメニュー →「ホーム画面に追加（インストール）」。ギャラリーの共有メニューからQRDropで直接送れるようになります。';
  $('c-install').classList.remove('hidden');
  $('b-install-x').onclick = () => { $('c-install').classList.add('hidden'); try { localStorage.setItem('qd-hint-x', '1'); } catch {} };
}
// Files/links shared to QRDrop from another app (Android share menu) are parked by sw.js in IndexedDB.
let pendingShare = null;
function shareDB() {
  return new Promise((res, rej) => { const r = indexedDB.open('qrdrop-share', 1); r.onupgradeneeded = () => r.result.createObjectStore('items', { keyPath: 'id' }); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
}
async function takeShared() {
  const d = await shareDB();
  return new Promise((res) => {
    const t = d.transaction('items', 'readwrite'), st = t.objectStore('items'), g = st.get('pending');
    g.onsuccess = () => { st.delete('pending'); res(g.result || null); };
    g.onerror = () => res(null);
  });
}
async function loadShared() {
  if (!new URLSearchParams(location.search).has('shared')) return;
  history.replaceState(null, '', location.pathname);
  let item = null; try { item = await takeShared(); } catch {}
  if (!item || (!item.files?.length && !item.text)) return;
  pendingShare = item;
  const n = item.files?.length || 0, total = (item.files || []).reduce((a, f) => a + f.size, 0);
  $('share-text').textContent = n ? `送る準備ができています：${n}件（${fmt(total)}）` : '送る準備ができています：テキスト・URL';
  $('c-share').classList.remove('hidden');
  $('b-share-x').onclick = () => { pendingShare = null; $('c-share').classList.add('hidden'); };
}
function sendPendingShare() {
  if (!pendingShare) return;
  const it = pendingShare; pendingShare = null; $('c-share').classList.add('hidden');
  if (it.text) { $('t-send').value = it.text; sendText(); }
  if (it.files?.length) setTimeout(() => offerFiles(it.files), 300);
}

// ------------------------------------------------------------------ lifecycle
function fail(msg) { reset(msg);if(msg)$('auto-help').hidden=false; }
// dropped: the connection went away by itself (not the user pressing 切断)
function reset(msg, dropped = false) {
  selectionGeneration++;
  clearTimeout(connectTimer);clearTimeout(disconnectTimer);awake.release();
  const pid = peerInfo && peerInfo.id;
  const midRx = !!(inOffer && busy && inOffer.some((f) => f._ui && !f._fin));
  stopScan(); stopRelay(); clearTimeout(inviteTimer); invite = null; relayKey = null; myLink = '';
  // keep partial downloads on disk for resuming
  for (const s of rxs.values()) s.ready.then((k) => k && k.close(false));
  const storageClosed = closeAll();
  if (sending) {
    const left = sending.filter((x) => !x._acked && !x._cancel);
    if (peerInfo && left.length) resumeQueue = { peer: peerInfo.id, files: left };
  }
  closeDirect();
  stopWorkerRelay();
  for (const x of extra) { try { x.close(); } catch {} }
  for (const url of previewUrls) URL.revokeObjectURL(url);
  previewUrls.clear();
  for (const a of savers) URL.revokeObjectURL(a.href);
  savers = []; updSaveAll(); setSavingAll(false); $('o-auto').checked = false;
  extra = []; lanes = [];
  sessionLocalOnly = false; onlineRequested = false;
  role = null; viaPeer = null; peerInfo = null; outQueue = inOffer = sending = null; rxs = new Map(); rxDone = 0; busy = false;
  $('xfer').innerHTML = ''; $('c-xfer').classList.add('hidden'); hideIncomingRequest(); $('c-resume').classList.add('hidden');
  show('home');
  $('b-retry-home').classList.toggle('hidden', !lastAttempt);
  const e = $('e-core');
  if (msg) { e.textContent = msg; e.classList.remove('hidden'); } else e.classList.add('hidden');
  peerListen();
  storageClosed.then(showUsage);
  if (dropped && pid && peers.some((p) => p.id === pid) && ((resumeQueue && resumeQueue.peer === pid) || midRx)) {
    autoPeer = pid; autoTries = 0; autoResumed = true;
    $('e-core').classList.add('hidden');
  }
  if (autoPeer) { info(`接続が切れました。自動で再接続して続きを送ります…`); scheduleAuto(); }
}
let storeReady;

function storageUsageVisible() {
  return $('advanced-options').open && $('turn-settings').open && !$('v-home').classList.contains('hidden');
}

async function showUsage() {
  if (!storageUsageVisible()) return;
  await storeReady;
  if (!storageUsageVisible()) return;
  if (!canResume()) { $('st-usage').textContent = 'このブラウザでは途中からの再開は使えません（受信データはメモリに置きます）'; $('b-clear').classList.add('hidden'); return; }
  try {
    const u = await usage();
    $('st-usage').textContent = u.files ? `受信データの一時保存：${fmt(u.bytes)}（${u.files}件・7日で自動削除）` : '受信データの一時保存：なし';
    $('b-clear').classList.toggle('hidden', !u.files);
  } catch {}
}

function setupLocalPreference() {
  const toggle = $('o-nonet');
  try { toggle.checked = localStorage.getItem('qd-local-only') === '1'; } catch {}
  const updateGuide = () => { $('local-guide').hidden = !toggle.checked; };
  toggle.onchange = () => {
    try { localStorage.setItem('qd-local-only', toggle.checked ? '1' : '0'); } catch {}
    sessionLocalOnly = false;
    onlineRequested = false;
    stopRelay();
    peerListen();
    updateGuide();
  };
  updateGuide();
}

// Preparation check talks only to the installed worker; no files leave the device.
function setupOfflineStatus() {
  let generation = 0;
  const button = $('offline-check');
  const panel = button.closest('details');
  const check = async () => {
    const mine = ++generation, label = $('offline-ready');
    label.textContent = 'オフライン保存を確認中…';
    if (!navigator.serviceWorker) {label.textContent='このブラウザではオフライン保存を確認できません。今開いている画面ではQR転送を使えます。';return;}
    let timer, port, expired = false;
    try {
      const result = await Promise.race([
        navigator.serviceWorker.ready.then(reg => new Promise((resolve,reject) => {
          if (expired || !reg.active) return reject(Error('not active'));
          const channel = new MessageChannel();port=channel.port1;
          port.onmessage = e => resolve(e.data);
          reg.active.postMessage({type:'QRDROP_OFFLINE_STATUS'},[channel.port2]);
        })),
        new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('timeout')),5000);})
      ]);
      if(mine!==generation)return;
      label.textContent = result?.ready === true ? 'この端末にオフライン起動用データを保存済みです。相手の端末でも確認してください。' : 'オフライン保存が未完了です。オンラインで開き直して、もう一度確認してください。';
    } catch {if(mine===generation)label.textContent='保存を確認できませんでした。オンラインで開き直してから再確認してください。';}
    finally {expired=true;clearTimeout(timer);port?.close();}
  };
  button.onclick = check;
  const checkIfVisible = () => { if (!panel || panel.open) check(); };
  panel?.addEventListener('toggle', checkIfVisible);
  navigator.serviceWorker?.addEventListener('controllerchange', checkIfVisible);
  checkIfVisible();
}

// ------------------------------------------------------------------ wiring
function main() {
  if (!window.RTCPeerConnection && !workerOrigin) { $('e-core').textContent = 'このブラウザはWebRTCに対応していません'; $('e-core').classList.remove('hidden'); }
  storeReady = initStore((id, err) => {
    if (!inOffer) return;
    const i = inOffer.findIndex((f) => f.id === id);
    if (i >= 0 && !inOffer[i]._fin) { send({ t: 'cancel', b: inOffer.batch, i }); rxStop(i, /quota|short/i.test(err) ? '空き容量が足りません（シークレットモードでは保存できる量が限られます）' : '保存できませんでした'); }
  });
  $('advanced-options').addEventListener('toggle', showUsage);
  $('turn-settings').addEventListener('toggle', showUsage);
  $('o-name').value = myName();
  $('o-name').onchange = () => { setMyName($('o-name').value); $('o-name').value = myName(); };
  try { $('o-remember').checked = localStorage.getItem('qd-remember') !== '0'; } catch {}
  $('o-remember').onchange = () => { try { localStorage.setItem('qd-remember', $('o-remember').checked ? '1' : '0'); } catch {} };
  initHttpsTransfer(qr_svg, prepareCore);
  $('worker-options').hidden = !workerOrigin;
  $('b-worker-test').onclick = async () => {
    workerStatus('Cloudflare中継：HTTPS到達性を確認中…');
    try {
      const response = await fetch(new URL('/v1/health', workerOrigin), {
        credentials:'omit', redirect:'error', cache:'no-store', signal:AbortSignal.timeout(6000),
      });
      if (!response.ok || (await response.json()).protocol !== 'qrdrop-relay-v1') throw Error('Unexpected relay response');
      workerStatus('Cloudflare中継：HTTPS到達可。WebSocketは「Cloudflare中継のみ」で2台接続して確認できます。');
    } catch { workerStatus('Cloudflare中継：HTTPS応答なし。学校回線から中継先に接続できるか確認してください。'); }
  };
  optical = initOptical(qr_svg, decodeFrom, {prepareQr:prepareCore, beforeCamera:stopScan, beforeUse:()=>{ sessionLocalOnly=true;stopRelay();stopPeerListen();stopAuto(); }, showIncoming:()=>{stopScan();show('home');$('advanced-options').open=true;}, activity:()=>awake.sync()});
  setupLocalPreference();
  setupOfflineStatus();
  $('b-cloud-qr').onclick = async () => {
    const field = $('o-cloud-url'), input = field.value;
    const out = $('cloud-qr'), status = $('cloud-status'); out.innerHTML = ''; status.textContent = '';
    try { await prepareCore(); }
    catch (error) { if (field.value === input) status.textContent = error.message; return; }
    if (field.value !== input) return;
    try {
      const url = new URL(input.trim());
      if (url.protocol !== 'https:' || url.username || url.password) throw new Error('HTTPSの共有リンクを入力してください。');
      out.innerHTML = qr_svg(url.href);
      status.textContent = '相手の標準カメラで読み取ってください。アクセス権は共有サービス側の設定が適用されます。';
    } catch { status.textContent = '有効なHTTPS共有リンクを入力してください（長すぎるリンクは短縮せず、元のサービスで共有リンクを作り直してください）。'; }
  };
  $('o-cloud-url').oninput = () => { $('cloud-qr').innerHTML = ''; $('cloud-status').textContent = ''; };
  $('b-clear').onclick = async () => { await clearAll(); showUsage(); };
  refreshPeers();
  $('b-host').onclick = () => startAutomaticTransfer('host').catch(e=>fail(String(e.message||e)));
  $('b-guest').onclick = () => startAutomaticTransfer('guest').catch(e=>fail(String(e.message||e)));
  $('b-join-code').onclick = () => startAutomaticTransfer('guest', 'code').catch(e=>fail(String(e.message||e)));
  $('b-open-optical').onclick = () => {
    $('advanced-options').open = true;
    $('optical-transfer').open = true;
    $('optical-transfer').querySelector('summary').focus();
  };
  $('b-retry-home').onclick = $('b-retry-show').onclick = () => Promise.resolve(retryConnection()).catch(e=>fail(String(e.message||e)));
  $('b-copy-diagnosis').onclick = () => navigator.clipboard.writeText([$('diagnosis-text').textContent, $('worker-diagnosis').textContent].filter(Boolean).join('\n')).catch(()=>{});
  $('b-scan-answer').onclick = () => startScan('answer');
  $('b-answer-code').onclick = () => startScan('answer', 'code');
  $('b-copy').onclick = copyQrCode;
  $('b-cancel1').onclick = () => { reset(); $('b-host').focus(); };
  $('b-cancel2').onclick = () => {
    const codeOnly = $('scan-camera').hidden;
    if (role === 'host' && scanMode === 'answer') {
      stopScan();
      show('show');
      $(codeOnly ? 'b-answer-code' : 'b-scan-answer').focus();
      return;
    }
    reset();
    $(codeOnly ? 'b-join-code' : 'b-guest').focus();
  };
  $('b-retry-camera').onclick = () => {
    $('scan-title').focus();
    return startScanCamera();
  };
  $('b-img').onclick = () => $('f-img').click();
  $('f-img').onchange = async (e) => {
    const file = e.target.files[0]; e.target.value = '';
    if (!file) return;
    const attempt = scanGeneration;
    let bmp;
    try {
      bmp = await createImageBitmap(file);
      const txt = await decodeFrom(bmp, bmp.width, bmp.height, {searchEdges: true});
      if (attempt !== scanGeneration) return;
      if (!txt) return scanErr('画像からQRが見つかりませんでした');
      await handleCode(txt);
    } catch (error) { if (attempt === scanGeneration) scanErr(error.message); }
    finally { bmp?.close(); }
  };
  $('b-paste').onclick = async () => {
    const text = $('t-paste').value.trim();
    $('e-scan').classList.add('hidden');
    if (!text) { scanErr('リンクかコードを貼り付けてください。'); $('t-paste').focus(); return; }
    if (!(await handleCode(text)) && $('e-scan').classList.contains('hidden')) scanErr('コードを読み取れませんでした。相手に表示されたリンクかコードを確認してください。');
  };
  $('b-text').onclick = sendText;
  $('t-send').onkeydown = (e) => {
    if (e.key === 'Enter' && !e.isComposing && (e.ctrlKey || e.metaKey || (!e.shiftKey && matchMedia('(pointer:fine)').matches))) { e.preventDefault(); sendText(); }
  };
  $('t-send').oninput = () => {
    textSendError();
    const input = $('t-send');
    input.style.height = '46px';
    input.style.height = Math.min(160, input.scrollHeight + 2) + 'px';
  };
  $('f-send').onchange = (e) => { offerFiles(e.target.files); e.target.value = ''; };
  $('f-media').onchange = (e) => { offerFiles(e.target.files); e.target.value = ''; };
  if (IOS) $('ios-note').classList.remove('hidden');
  if (IOS || ANDROID) $('drop').classList.add('hidden');      // phones: no drag & drop
  setupInstallHint();
  loadShared();
  $('b-resume').onclick = () => { if (resumeQueue) offerFiles(resumeQueue.files); };
  const connected = () => !$('v-conn').classList.contains('hidden');
  window.addEventListener('dragover', (e) => { if (!connected()) return; e.preventDefault(); $('drop').classList.add('over'); });
  window.addEventListener('dragleave', (e) => { if (!e.relatedTarget) $('drop').classList.remove('over'); });
  window.addEventListener('drop', (e) => {
    if (!connected()) return;
    e.preventDefault(); $('drop').classList.remove('over');
    const {files, hasFolder} = readDroppedFiles(e.dataTransfer);
    if (hasFolder) alert2('フォルダはそのまま送れません。中のファイルを選んでください');
    if (files.length) offerFiles(files);
  });
  // join links: on first load, and when the page is already open and only the #… part changes
  const joinFromHash = () => {
    if (!location.hash.startsWith('#c=')) return;
    const link = location.hash;
    history.replaceState(null, '', location.pathname);
    if (pc || dc || workerSession) reset();
    else stopScan();
    scanMode = 'offer';
    handleCode(link).then((ok) => { if (!ok) reset('QRのコードが正しくありません'); });
  };
  window.addEventListener('hashchange', joinFromHash);
  joinFromHash();
  $('b-accept').onclick = acceptIncoming;
  $('b-saveall').onclick = saveAll;
  // PC: Ctrl+V a screenshot or copied file to send it; pasted text goes into the text box
  document.addEventListener('paste', (e) => {
    if ($('v-conn').classList.contains('hidden') || e.target === $('t-send')) return;
    const fs = [...(e.clipboardData?.files || [])];
    if (fs.length) { e.preventDefault(); offerFiles(fs); return; }
    const t = e.clipboardData?.getData('text');
    if (t) { e.preventDefault(); $('t-send').value = t; $('t-send').oninput(); $('t-send').focus(); }
  });
  $('b-reject').onclick = () => { hideIncomingRequest(); inOffer = null; send({ t: 'reject' }); };
  $('b-close').onclick = () => { stopAuto(); reset(); };
  // phones pause background tabs: re-listen for remembered devices when we come back
  const foreground = () => {
    awake.sync();
    if (document.hidden) return;
    if (pc && ['failed', 'closed'].includes(pc.connectionState)) {
      reset('画面を離れている間に切断されました。もう一度接続してください。', true);
    } else if (pc && role === 'host' && !pc.remoteDescription && relayKey) {
      relayListen(relayKey).catch(() => {});
    } else if (!pc) {
      peerListen();if (autoPeer) { clearTimeout(autoTimer);tryAuto(); }
    }
  };
  document.addEventListener('visibilitychange', foreground);
  window.addEventListener('pageshow', foreground);
  window.addEventListener('online', foreground);
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || /[?&]sw=1/.test(location.search))) navigator.serviceWorker.register('sw.js').catch(() => {});
}
main();

// test hook (used by automated tests only)
window.__qd = {
  sendText, decodeFrom, offerFiles, qr_svg, qr_decode_rgba, startHost, prepareCore,
  setLanes: (n) => { $('o-lanes').innerHTML += `<option value="${n}">${n}</option>`; $('o-lanes').value = String(n); },
  probe: (files) => probe(files), lanes: () => lanes.length, code: () => myCode, peers: () => peers.map((p) => p.name), canResume,
  dropLink: () => { for (const x of extra) x.close(); pc && pc.close(); },   // simulate the network going away
};
