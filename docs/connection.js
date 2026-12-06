// A failed website probe alone does not prove that the device has no Internet.
export async function automaticConnectionPlan({localOnly=false, onlineHint, probe=async()=>false}={}) {
  if(localOnly)return {local:true,reason:'private'};
  if(onlineHint!==false)return {local:false,reason:'available'};
  let reachable=false;try{reachable=await probe();}catch{}
  return reachable?{local:false,reason:'reachable'}:{local:true,reason:'offline'};
}

// Conservative framing works across mobile SCTP implementations, including the header.
export function payloadBytes(peer, header = 16) {
  const limit = peer?.sctp?.maxMessageSize;
  const frame = Math.min(16384, Number.isFinite(limit) && limit > 0 ? limit : 16384);
  if (frame <= header) throw Error('転送サイズを合意できませんでした。両端末を更新して接続し直してください。');
  return Math.floor(frame - header);
}

export function writableLane(lanes, high, timeoutMs = 30000) {
  const best = () => lanes.filter(l => l.readyState === 'open').sort((a,b) => a.bufferedAmount-b.bufferedAmount)[0];
  const first = best();
  if (!first) return Promise.reject(Error('closed'));
  if (first.bufferedAmount < high) return first;
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      for (const lane of lanes) for (const event of ['bufferedamountlow','close','error']) lane.removeEventListener(event, check);
    };
    const check = () => {
      const lane = best();
      if (!lane) { cleanup(); reject(Error('closed')); }
      else if (lane.bufferedAmount < high) { cleanup(); resolve(lane); }
    };
    const timer = setTimeout(() => { cleanup(); reject(Error('通信の応答がありません。再接続してください。')); }, timeoutMs);
    for (const lane of lanes) for (const event of ['bufferedamountlow','close','error']) lane.addEventListener(event, check);
    check();
  });
}

export function candidateSummary(sdp = '') {
  const result = {host:0,srflx:0,relay:0,tcp:0};
  const seen = new Set();
  for (const line of sdp.split(/\r?\n/)) {
    const fields = line.trim().split(/\s+/);
    if (!fields[0].startsWith('a=candidate:') || fields[1] !== '1' || fields[6] !== 'typ') continue;
    const key = [fields[2].toLowerCase(),fields[4],fields[5],fields[7]].join('|');
    if (seen.has(key)) continue;seen.add(key);
    if (fields[2].toLowerCase() === 'tcp') result.tcp++;
    else if (fields[2].toLowerCase() === 'udp' && ['host','srflx','relay'].includes(fields[7])) result[fields[7]]++;
  }
  return result;
}

export function connectionDiagnosis({local,remote,localOnly=false,stage='waiting',errors=[]}) {
  const counts = c => `端末内 ${c.host} / 外部アドレス ${c.srflx} / 中継 ${c.relay}`;
  const lines = [`モード：${localOnly?'同じWi-Fi・テザリング専用':'通常（同じ・異なるネットワーク）'}`,`本端末：${counts(local)}`];
  if(remote)lines.push(`相手：${counts(remote)}`);
  if(errors.length)lines.push('候補探索の通知：ICE '+[...new Set(errors)].filter(Number.isInteger).join(', '));
  if(stage==='gathering')lines.push('候補を探索中です。一部の探索先で通知があっても、ほかの候補で接続できる場合があります。');
  else if(stage==='connecting')lines.push('返信を受け取り、端末間で接続を確認中です。両端末の画面を開いたまま待ってください。');
  else if(stage==='waiting')lines.push('相手の返信待ちです。自動返信が届かない場合は返信QRを読み取ってください。');
  else if(stage==='connected')lines.push('端末間の接続が成立しました。');
  else if(localOnly)lines.push('同じWi-Fi・テザリングに接続されているか確認し、新しいQRでつなぎ直してください。');
  else if(!local.srflx&&!local.relay)lines.push('本端末で外部アドレス・中継候補を取得できていません。別ネットワークへの直接接続は難しい場合があります。STUNの利用許可、または許可済みTURN設定を確認してください。');
  else lines.push('候補はありますが接続が成立していません。遅延・NAT・通信制限のどれかは、この結果だけでは断定できません。再試行、または管理者が許可した通信経路を確認してください。');
  if(local.tcp)lines.push('TCP候補は現行QR形式の転送対象外です。UDPが禁止されている場合、許可済みTURNが必要になることがあります。');
  lines.push('この診断にはIPアドレス・接続コード・認証情報・ファイル内容を含みません。');
  return lines.join('\n');
}

// QR negotiation is not trickle ICE: wait for all candidates, not just the first STUN reply.
export function waitForCandidates(peer, { offline = false, timeoutMs } = {}) {
  const withTurn = (peer.getConfiguration().iceServers || []).some(s =>
    (Array.isArray(s.urls) ? s.urls : [s.urls]).some(u => /^turns?:/i.test(u)));
  return new Promise(resolve => {
    let timer;
    const finish = () => {
      clearTimeout(timer);
      peer.removeEventListener('icegatheringstatechange', changed);
      peer.removeEventListener('connectionstatechange', changed);
      resolve({complete:peer.iceGatheringState === 'complete', candidates:candidateSummary(peer.localDescription?.sdp)});
    };
    const changed = () => {
      if (peer.iceGatheringState === 'complete' || peer.connectionState === 'closed') finish();
    };
    peer.addEventListener('icegatheringstatechange', changed);
    peer.addEventListener('connectionstatechange', changed);
    timer = setTimeout(finish, timeoutMs ?? (offline ? 5000 : withTurn ? 20000 : 12000));
    changed();
  });
}

// Reacquire after returning from the camera/another app. Unsupported browsers keep working.
export function screenAwake(nav, doc, needed) {
  let lock = null, pending = null, generation = 0;
  const release = () => {
    generation++;
    const old = lock; lock = null;
    if (old) Promise.resolve(old.release()).catch(() => {});
  };
  const sync = async () => {
    if (doc.hidden || !needed()) { release(); return; }
    if (!nav.wakeLock || lock || pending) return;
    const mine = generation;
    pending = (async () => {
      try {
        const acquired = await nav.wakeLock.request('screen');
        if (mine !== generation || doc.hidden || !needed()) { await acquired.release(); return; }
        lock = acquired;
        acquired.addEventListener('release', () => { if (lock === acquired) lock = null; });
      } catch { /* power saving, permission or unsupported platform: non-fatal */ }
    })();
    await pending; pending = null;
    if (mine !== generation && !doc.hidden && needed()) await sync();
  };
  return { sync, release };
}
