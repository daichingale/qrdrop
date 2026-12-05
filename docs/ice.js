export function packWithRelay(sdp,offer,pack){
  const rows=sdp.split(/\r?\n/), relay=new Set();
  for(const row of rows){
    const f=row.trim().split(/\s+/);
    if(f[0].startsWith("a=candidate:")&&f[1]==="1"&&f[2]?.toLowerCase()==="udp"&&f[6]==="typ"&&f[7]==="relay")relay.add(f[4]+","+f[5]);
  }
  if(!relay.size)return pack(sdp,offer);
  // Feed relay addresses to the existing compact codec as temporary srflx records.
  const normalized=rows.map(row=>/^a=candidate:.*\s+typ relay(?:\s|$)/.test(row)?row.replace(" typ relay"," typ srflx"):row).join("\r\n");
  const parts=pack(normalized,offer).split("|");
  parts[0]="QD2";
  parts[5]=parts[5].split(";").map(c=>{const [type,addr,port]=c.split(",");return relay.has(addr+","+port)?["r",addr,port].join(","):c}).join(";");
  return parts.join("|");
}

export function unpackWithRelay(code,unpack){
  if(!code.trim().startsWith("QD2|"))return unpack(code);
  const parts=code.trim().split("|");
  if(parts.length!==6||!["O","A"].includes(parts[1]))throw Error("QRDrop QD2: invalid code");
  const addresses=new Set();
  parts[0]="QD1";
  parts[5]=parts[5].split(";").map(c=>{const [type,addr,port]=c.split(",");if(type!=="r")return c;if(!/^[a-zA-Z0-9.:-]{1,64}$/.test(addr)||!/^\d{1,5}$/.test(port)||Number(port)<1||Number(port)>65535)throw Error("Invalid relay candidate");addresses.add(addr+","+Number(port));return ["s",addr,port].join(",")}).join(";");
  return unpack(parts.join("|")).split(/\r?\n/).map(row=>{
    const f=row.split(/\s+/);
    if(f[0].startsWith("a=candidate:")&&f[7]==="srflx"&&addresses.has(f[4]+","+f[5])){
      f[3]=String(16777215);f[7]="relay";return f.join(" ");
    }
    return row;
  }).join("\r\n");
}

export function kindWithRelay(code,kind){
  if(!code.trim().startsWith("QD2|"))return kind(code);
  const p=code.trim().split("|");
  if(p.length!==6||!["O","A"].includes(p[1])||!p[5].split(";").some(x=>x.startsWith("r,")))throw Error("Invalid QD2");
  return kind("QD1|"+p.slice(1).join("|"));
}
