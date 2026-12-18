// Single-process, bounded temporary ciphertext store. Deploy behind an approved TLS reverse proxy.
import http from 'node:http';
import { promises as fs, createReadStream } from 'node:fs';
import { randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { resolve, dirname, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT=resolve(dirname(fileURLToPath(import.meta.url)),'../docs');
const MAX=32*1024*1024+8192, CAP=256*1024*1024, TTL=3600000, MAX_ACTIVE=4;
const ID=/^[a-f0-9]{48}$/;
const CHUNK=1024*1024;
const hash=v=>createHash('sha256').update(v).digest();
const equal=(a,b)=>timingSafeEqual(hash(a),hash(b));
const MIME={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.mjs':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.wasm':'application/wasm','.png':'image/png','.svg':'image/svg+xml','.webmanifest':'application/manifest+json'};
function reply(res,status,body='') {res.writeHead(status,{'Content-Type':'text/plain; charset=utf-8','Content-Length':Buffer.byteLength(body)});res.end(body);}
export async function createTransferServer({dir,origin,token,ttl=TTL,cap=CAP}){
  if(!dir||!origin||typeof token!=='string'||token.length<24)throw Error('Set a dedicated data directory, public origin and a random upload key (at least 24 characters).');
  await fs.mkdir(dir,{recursive:true,mode:0o700});
  const root=resolve(dir);
  let active=0,reserved=0;
  const sessions=new Map();
  const pathFor=id=>resolve(root,id+'.enc');
  const purge=async()=>{
    let total=0;
    for(const name of await fs.readdir(root)){
      if(!/^[a-f0-9]{48}\.enc$/.test(name))continue;
      const path=resolve(root,name);
      try{const s=await fs.stat(path);if(Date.now()-s.mtimeMs>=ttl){await fs.unlink(path);continue;}total+=s.size;}catch(e){if(e.code!=='ENOENT')throw e;}
    }
    return total;
  };
  // Partial sessions live only in this process and expire from creation, never from retry.
  for(const n of await fs.readdir(root))if(/^[a-f0-9]{48}\.tmp$/.test(n))await fs.unlink(resolve(root,n));
  await purge();
  let stored=await purge();
  let lock=Promise.resolve();
  function exclusive(fn){const next=lock.then(fn);lock=next.catch(()=>{});return next;}
  async function expireSessions(){for(const [id,s] of sessions)if(Date.now()>=s.expiresAt){await fs.unlink(s.path).catch(e=>{if(e.code!=='ENOENT')throw e;});reserved-=s.size;sessions.delete(id);}}
  const timer=setInterval(()=>exclusive(async()=>{await expireSessions();stored=await purge();}).catch(()=>{}),30000);timer.unref();
  const server=http.createServer(async(req,res)=>{
    res.setHeader('Cache-Control','no-store, max-age=0');res.setHeader('Referrer-Policy','no-referrer');res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('X-Frame-Options','DENY');
    try{
      const url=new URL(req.url,'http://localhost'),p=url.pathname;
      if(!p.startsWith('/api/')){
        if(req.method!=='GET'&&req.method!=='HEAD')return reply(res,405);
        const relative=p==='/'?'index.html':decodeURIComponent(p.slice(1));
        if(!/^[a-zA-Z0-9_./-]+$/.test(relative)||relative.split('/').some(x=>x.startsWith('.')))return reply(res,404);
        const file=resolve(ROOT,relative);
        if(!file.startsWith(ROOT+sep)||!MIME[extname(file)])return reply(res,404);
        let s;try{s=await fs.stat(file);}catch{return reply(res,404);}
        if(!s.isFile())return reply(res,404);
        res.writeHead(200,{'Content-Type':MIME[extname(file)],'Content-Length':s.size});
        if(req.method==='HEAD')return res.end();
        const stream=createReadStream(file);stream.on('error',()=>res.destroy());return stream.pipe(res);
      }
      if(req.method!=='POST')return reply(res,405);
      if(req.headers.origin!==origin)return reply(res,403,'Origin not allowed');
      const prefix='/api/https-transfer/';
      if(!p.startsWith(prefix))return reply(res,404);
      const action=p.slice(prefix.length);
      const authenticated=()=>equal(String(req.headers['x-qrdrop-upload-key']||''),token);
      if(action==='config'){
        res.setHeader('Content-Type','application/json');
        return res.end(JSON.stringify({protocol:'qrdrop-https-v2',maxBytes:MAX,chunkBytes:CHUNK,ttlMs:ttl}));
      }
      if(action==='start'){
        if(!authenticated())return reply(res,401);
        const size=Number(req.headers['x-qrdrop-size']);
        if(!Number.isSafeInteger(size)||size<32||size>MAX)return reply(res,413);
        return await exclusive(async()=>{
          await expireSessions();stored=await purge();
          if(sessions.size>=MAX_ACTIVE)return reply(res,429);
          if(stored+reserved+size>cap)return reply(res,507);
          const id=randomBytes(24).toString('hex'),path=resolve(root,id+'.tmp'),expiresAt=Date.now()+ttl;
          await fs.writeFile(path,'',{flag:'wx',mode:0o600});
          sessions.set(id,{size,path,offset:0,expiresAt});reserved+=size;
          res.setHeader('Content-Type','application/json');res.statusCode=201;res.end(JSON.stringify({id,expiresAt}));
        });
      }
      const [operation,sessionId]=action.split('/');
      if(['status','chunk','finish'].includes(operation)&&action.split('/').length===2&&ID.test(sessionId)){
        if(!authenticated())return reply(res,401);
        if(active>=MAX_ACTIVE)return reply(res,429);
        active++;
        try{
          // Buffer at most one bounded chunk before entering the mutation lock.
          const chunks=[];let received=0;
          if(operation==='chunk'){
            const len=Number(req.headers['content-length']);
            if(!Number.isSafeInteger(len)||len<1||len>CHUNK)return reply(res,413);
            for await(const chunk of req){received+=chunk.length;if(received>len)return reply(res,413);chunks.push(chunk);}
            if(received!==len)return reply(res,400);
          }
          return await exclusive(async()=>{
            await expireSessions();const s=sessions.get(sessionId);
            if(!s){
              if(operation!=='chunk'){
                const stat=await fs.stat(pathFor(sessionId)).catch(()=>null);
                if(stat&&Date.now()-stat.mtimeMs<ttl){res.setHeader('Content-Type','application/json');return res.end(JSON.stringify({id:sessionId,offset:stat.size,size:stat.size,complete:true,expiresAt:stat.mtimeMs+ttl}));}
              }
              return reply(res,404,'Session expired or server restarted');
            }
            if(operation==='chunk'){
              const offset=Number(req.headers['x-qrdrop-offset']);
              if(!Number.isSafeInteger(offset)||offset!==s.offset)return reply(res,409,'Offset mismatch');
              if(s.offset+received>s.size)return reply(res,413);
              // Roll back a partial filesystem write before allowing another retry.
              try{await fs.appendFile(s.path,Buffer.concat(chunks));}
              catch(e){await fs.truncate(s.path,s.offset);throw e;}
              s.offset+=received;
            }
            if(operation==='finish'){
              if(s.offset!==s.size)return reply(res,409,'Incomplete upload');
              const created=new Date(s.expiresAt-ttl);await fs.utimes(s.path,created,created);
              await fs.rename(s.path,pathFor(sessionId));
              reserved-=s.size;stored+=s.size;sessions.delete(sessionId);
            }
            res.setHeader('Content-Type','application/json');res.end(JSON.stringify({id:sessionId,offset:s.offset,size:s.size,expiresAt:s.expiresAt}));
          });
        }finally{active--;}
      }
      if(action==='upload'){
        if(!authenticated())return reply(res,401);
        if(req.headers['content-type']!=='application/octet-stream')return reply(res,415);
        const len=Number(req.headers['content-length']);
        if(!Number.isSafeInteger(len)||len<32||len>MAX)return reply(res,413);
        if(active>=MAX_ACTIVE)return reply(res,429);
        active++;
        let allocated=false,tmp=null;
        try{
          const admitted=await exclusive(async()=>{stored=await purge();if(stored+reserved+len>cap)return false;reserved+=len;return true;});
          if(!admitted)return reply(res,507);
          allocated=true;
          const id=randomBytes(24).toString('hex');
          tmp=resolve(root,id+'.tmp');
          const file=await fs.open(tmp,'wx',0o600);
          let received=0;
          try{for await(const chunk of req){received+=chunk.length;if(received>len||received>MAX)throw Error('size mismatch');await file.writeFile(chunk);}}finally{await file.close();}
          if(received!==len)throw Error('size mismatch');
          await exclusive(async()=>{await fs.rename(tmp,pathFor(id));tmp=null;stored+=len;reserved-=len;allocated=false;});
          const body=JSON.stringify({id,expiresAt:Date.now()+ttl});
          res.writeHead(201,{'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)});res.end(body);
        }finally{if(tmp)await fs.unlink(tmp).catch(()=>{});if(allocated)await exclusive(()=>{reserved-=len;});active--;}
        return;
      }
      const [op,id,...rest]=action.split('/');
      if(rest.length||!ID.test(id||''))return reply(res,404);
      const file=pathFor(id);
      if(op==='revoke'){
        if(!authenticated())return reply(res,401);
        await exclusive(async()=>{const s=sessions.get(id);if(s){await fs.unlink(s.path).catch(e=>{if(e.code!=='ENOENT')throw e;});reserved-=s.size;sessions.delete(id);}await fs.unlink(file).catch(e=>{if(e.code!=='ENOENT')throw e;});stored=await purge();});
        return reply(res,204);
      }
      if(op==='download'){
        let f;try{f=await fs.open(file,'r');}catch(e){if(e.code==='ENOENT')return reply(res,404);throw e;}
        try{
          const s=await f.stat();
          if(Date.now()-s.mtimeMs>=ttl){await f.close();return reply(res,404);}
          const offset=Number(req.headers['x-qrdrop-offset']||0),length=Math.min(CHUNK,s.size-offset);
          const partial=req.headers['x-qrdrop-offset']!==undefined;
          if(partial&&(!Number.isSafeInteger(offset)||offset<0||offset>=s.size)){await f.close();return reply(res,416);}
          res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Length':partial?length:s.size,'X-QRDrop-Size':s.size,'Content-Disposition':'attachment; filename="encrypted.bin"'});
          const stream=f.createReadStream(partial?{start:offset,end:offset+length-1}:{});stream.on('error',()=>res.destroy());res.on('close',()=>stream.destroy());stream.pipe(res);return;
        }catch(e){await f.close().catch(()=>{});throw e;}
      }
      return reply(res,404);
    }catch{if(!res.headersSent)reply(res,500);else res.destroy();}
  });
  server.requestTimeout=120000;server.headersTimeout=15000;server.keepAliveTimeout=5000;server.maxConnections=64;
  server.on('close',()=>clearInterval(timer));
  return server;
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const origin=process.env.QRDROP_PUBLIC_ORIGIN;
  if(!origin||!/^https:\/\/[^/?#]+$/.test(origin))throw Error('QRDROP_PUBLIC_ORIGIN must be the approved HTTPS origin, without a path.');
  const server=await createTransferServer({dir:process.env.QRDROP_DATA_DIR,origin,token:process.env.QRDROP_UPLOAD_KEY});
  server.listen(Number(process.env.PORT||8787),'127.0.0.1',()=>console.log('QRDrop HTTPS backend listening on loopback; terminate TLS at the approved reverse proxy.'));
}
