const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
export const RELAY_LIMIT = 64 * 1024 * 1024;
export const RELAY_FRAME = 768 * 1024;
export const DIRECT_WAIT_MS = 12000;
const SIGNAL = 0, TEXT = 1, BINARY = 2;

export async function relayKeys(secret, host) {
  const material = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey', 'deriveBits']);
  const parameters = label => ({name:'HKDF', hash:'SHA-256', salt:encoder.encode('QRDrop Cloudflare relay v1'), info:encoder.encode(label)});
  const key = label => crypto.subtle.deriveKey(parameters(label), material, {name:'AES-GCM', length:256}, false, ['encrypt', 'decrypt']);
  const [out, incoming, room, verify] = await Promise.all([
    key(host ? 'host-to-guest' : 'guest-to-host'),
    key(host ? 'guest-to-host' : 'host-to-guest'),
    crypto.subtle.deriveBits(parameters('room'), material, 192),
    crypto.subtle.deriveBits(parameters('verification'), material, 32),
  ]);
  const roomId = Array.from(new Uint8Array(room), b => b.toString(16).padStart(2,'0')).join('');
  return {out, incoming, roomId, code:String(new DataView(verify).getUint32(0) % 1000000).padStart(6, '0')};
}

function sequence(n) {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, n);
  return bytes;
}

export async function sealFrame(key, n, kind, value) {
  const payload = typeof value === 'string' ? encoder.encode(value) : new Uint8Array(value);
  if (payload.byteLength > RELAY_FRAME) throw Error('中継のメッセージが大きすぎます。');
  const plain = new Uint8Array(1 + payload.length);
  plain[0] = kind;
  plain.set(payload, 1);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt({name:'AES-GCM', iv, additionalData:sequence(n)}, key, plain);
  const frame = new Uint8Array(iv.length + cipher.byteLength);
  frame.set(iv);
  frame.set(new Uint8Array(cipher), 12);
  return frame;
}

export async function openFrame(key, n, frame) {
  if (!(frame instanceof ArrayBuffer) || frame.byteLength < 29 || frame.byteLength > RELAY_FRAME + 29) throw Error('不正な中継フレーム');
  const plain = new Uint8Array(await crypto.subtle.decrypt({name:'AES-GCM', iv:frame.slice(0,12), additionalData:sequence(n)}, key, frame.slice(12)));
  const kind = plain[0];
  if (kind > BINARY) throw Error('不正な中継メッセージ');
  return {kind, data:kind === BINARY ? plain.buffer.slice(1) : decoder.decode(plain.subarray(1))};
}

export function relayEndpoint(config, origin) {
  if (typeof config !== 'string' || !config) return null;
  try {
    const url = new URL(config);
    if (url.protocol === 'https:' && /^[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev$/.test(url.hostname) &&
        !url.port && !url.search && !url.hash && !url.username && !url.password && url.pathname === '/') return url.origin;
    if (url.origin === origin && ['localhost','127.0.0.1'].includes(url.hostname) &&
        url.pathname === '/' && !url.search && !url.hash && !url.username && !url.password) return url.origin;
  } catch {}
  return null;
}

export class RelayChannel extends EventTarget {
  constructor(socket, keys, hooks) {
    super();
    this.socket = socket;
    this.keys = keys;
    this.readyState = 'connecting';
    this.bufferedAmountLowThreshold = 1024 * 1024;
    this.queued = 0;
    this.tx = Promise.resolve();
    this.rx = Promise.resolve();
    this.sent = 0;
    this.received = 0;
    this.hooks = hooks;
    socket.binaryType = 'arraybuffer';
    const deadline = setTimeout(() => this.close(), 8000);
    socket.onopen = () => { clearTimeout(deadline); hooks.status('Cloudflare中継：待機中'); };
    socket.onerror = () => hooks.status('Cloudflare中継：接続できません。');
    socket.onclose = event => {
      clearTimeout(deadline);
      clearTimeout(this.drainTimer);
      this.readyState = 'closed';
      this.dispatchEvent(new Event('close'));
      this.onclose?.(event);
      hooks.closed(event);
    };
    socket.onmessage = ({data}) => {
      this.rx = this.rx.then(async () => {
        if (this.readyState === 'closed') return;
        if (data === 'paired') { await hooks.paired(); return; }
        const frame = await openFrame(this.keys.incoming, this.received++, data);
        if (this.readyState === 'closed') return;
        if (frame.kind === SIGNAL) await hooks.signal(JSON.parse(frame.data));
        else if (this.readyState === 'open') this.onmessage?.({data:frame.data});
      }).catch(() => this.close());
    };
  }

  get bufferedAmount() { return this.queued + this.socket.bufferedAmount; }

  activate() { if (this.socket.readyState === 1) this.readyState = 'open'; }

  sendSignal(value) { return this.enqueue(SIGNAL, JSON.stringify(value)); }

  send(value) { this.enqueue(typeof value === 'string' ? TEXT : BINARY, value).catch(() => this.close()); }

  enqueue(kind, value) {
    const size = (typeof value === 'string' ? encoder.encode(value).length : value.byteLength) + 29;
    if (size > RELAY_FRAME + 29 || this.bufferedAmount > 6 * 1024 * 1024 ||
        this.socket.readyState !== 1 || this.readyState === 'closed') {
      return Promise.reject(Error('中継に送信できません。'));
    }
    this.queued += size;
    const result = this.tx.then(async () => {
      if (this.socket.readyState !== 1 || this.readyState === 'closed') throw Error('中継が切断されました。');
      const frame = await sealFrame(this.keys.out, this.sent++, kind, value);
      if (this.readyState === 'closed') throw Error('中継が切断されました。');
      this.socket.send(frame);
    }).finally(() => {
      this.queued -= size;
      this.checkBuffer();
    });
    this.tx = result.catch(() => this.close());
    return result;
  }

  checkBuffer() {
    if (this.drainTimer || this.readyState === 'closed') return;
    if (this.bufferedAmount <= this.bufferedAmountLowThreshold) this.dispatchEvent(new Event('bufferedamountlow'));
    else this.drainTimer = setTimeout(() => { this.drainTimer = null; this.checkBuffer(); }, 50);
  }

  close() {
    this.readyState = 'closed';
    clearTimeout(this.drainTimer);
    this.socket.close();
  }
}
