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
      resolve();
    };
    const changed = () => {
      if (peer.iceGatheringState === 'complete' || peer.connectionState === 'closed') finish();
    };
    peer.addEventListener('icegatheringstatechange', changed);
    peer.addEventListener('connectionstatechange', changed);
    timer = setTimeout(finish, timeoutMs ?? (offline ? 1500 : withTurn ? 12000 : 8000));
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
