import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
const load=async p=>import('data:text/javascript;base64,'+Buffer.from(await readFile(new URL(p,import.meta.url))).toString('base64'));
const core=await load('../docs/pkg/qrdrop_core.js');
core.initSync({module:await readFile(new URL('../docs/pkg/qrdrop_core_bg.wasm',import.meta.url))});
const {packWithRelay,unpackWithRelay,kindWithRelay}=await load('../docs/ice.js');
const sdp=['v=0','a=ice-ufrag:abc','a=ice-pwd:abcdefghijklmnopqrstuv','a=fingerprint:sha-256 '+Array(32).fill('AB').join(':'),'a=candidate:1 1 UDP 2122260223 192.168.1.2 12345 typ host','a=candidate:2 1 udp 16777215 203.0.113.2 54321 typ relay raddr 0.0.0.0 rport 0',''].join('\r\n');
test('actual shipped WASM: QD1 remains identical; QD2 relay offer/answer survives compact codec',()=>{
  const direct=sdp.split('\r\n').filter(x=>!x.includes('typ relay')).join('\r\n');
  assert.equal(packWithRelay(direct,true,core.pack_sdp),core.pack_sdp(direct,true));
  for(const offer of [true,false]){
    const code=packWithRelay(sdp,offer,core.pack_sdp);
    assert.match(code,/^QD2\|/);
    assert.equal(kindWithRelay(code,core.packed_kind),offer?'offer':'answer');
    const restored=unpackWithRelay(code,core.unpack_sdp);
    assert.match(restored,/203\.0\.113\.2 54321 typ relay/);
    assert.match(restored,/192\.168\.1\.2 12345 typ host/);
  }
  assert.throws(()=>unpackWithRelay('QD2|O|abc|pwd|fp|r,203.0.113.2,99999',core.unpack_sdp));
});


test('real compact codec preserves IPv6 and mDNS host candidates for local or cross-network negotiation',()=>{
  const mixed=sdp+'a=candidate:8 1 udp 1 2001:db8::1234 34567 typ srflx raddr :: rport 0\r\n'+'a=candidate:9 1 udp 1 a1234567-1234-1234-1234-123456789abc.local 23456 typ host\r\n';
  const code=packWithRelay(mixed,true,core.pack_sdp),restored=unpackWithRelay(code,core.unpack_sdp);
  assert.match(restored,/2001:db8::1234 34567 typ srflx/);assert.match(restored,/a1234567-1234-1234-1234-123456789abc.local 23456 typ host/);
});
