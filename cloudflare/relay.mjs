const FRAME_LIMIT = 768 * 1024 + 29;
const DIRECTION_LIMIT = 72 * 1024 * 1024;
const ROOM_TTL = 30 * 60 * 1000;

export default {
  fetch(request, env) {
    const url = new URL(request.url);
    const room = /^\/v1\/([0-9a-f]{48})\/(host|guest)$/.exec(url.pathname);
    if (request.headers.get('Origin') !== env.APP_ORIGIN) return new Response(null, {status:403});
    if (request.method === 'GET' && url.pathname === '/v1/health') return Response.json({protocol:'qrdrop-relay-v1'}, {
      headers:{'Access-Control-Allow-Origin':env.APP_ORIGIN,'Cache-Control':'no-store'},
    });
    if (!room || request.method !== 'GET' || request.headers.get('Upgrade')?.toLowerCase() !== 'websocket')
      return new Response(null, {status:404});
    return env.ROOMS.get(env.ROOMS.idFromName(room[1])).fetch(request);
  }
};

export class RelayRoom {
  constructor(ctx) { this.ctx = ctx; }

  async fetch(request) {
    const role = new URL(request.url).pathname.split('/').at(-1);
    const opposite = role === 'host' ? 'guest' : 'host';
    if (this.ctx.getWebSockets(role).length) return new Response(null, {status:409});
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1], [role]);
    pair[1].serializeAttachment({role, opposite, bytes:0, expires:Date.now()+ROOM_TTL});
    if (!(await this.ctx.storage.getAlarm())) await this.ctx.storage.setAlarm(Date.now()+ROOM_TTL);
    const sockets = this.ctx.getWebSockets();
    if (sockets.length === 2 && sockets.every(socket => socket.readyState === 1)) {
      // The second fetch may finish its alarm write before the first fetch. Notify once.
      if (!sockets.some(socket => socket.deserializeAttachment().paired)) {
        for (const socket of sockets) {
          socket.serializeAttachment({...socket.deserializeAttachment(), paired:true});
          socket.send('paired');
        }
      }
    }
    return new Response(null, {status:101, webSocket:pair[0]});
  }

  webSocketMessage(socket, message) {
    const state = socket.deserializeAttachment();
    const peer = this.ctx.getWebSockets(state.opposite).find(candidate => candidate.readyState === 1);
    if (!state.paired || !peer || Date.now() >= state.expires ||
        !(message instanceof ArrayBuffer) || message.byteLength < 29 || message.byteLength > FRAME_LIMIT ||
        state.bytes + message.byteLength > DIRECTION_LIMIT) {
      socket.close(1008, 'Relay limits or invalid frame');
      return;
    }
    socket.serializeAttachment({...state, bytes:state.bytes + message.byteLength});
    peer.send(message);
  }

  webSocketClose(socket) {
    if (!socket.deserializeAttachment()?.paired) return;
    for (const peer of this.ctx.getWebSockets()) {
      if (peer !== socket && peer.readyState === 1) peer.close(1000, 'Peer left');
    }
  }

  webSocketError(socket) { this.webSocketClose(socket); }

  alarm() {
    for (const socket of this.ctx.getWebSockets()) {
      if (socket.readyState === 1) socket.close(1000, 'Room expired');
    }
  }
}
