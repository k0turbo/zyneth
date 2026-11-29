export default {async fetch(request,env) {
  const country=request.cf?.country,ip=request.headers.get("cf-connecting-ip");
  if(!country||country==="US"||country==="XX"||!ip)return new Response("Zyneth is unavailable in your region.",{status:451,headers:{"cache-control":"no-store"}});
  let target;try{target=new URL(env.ZYNETH_ORIGIN);}catch{return new Response("Service unavailable",{status:503});}
  const incoming=new URL(request.url);target.pathname=incoming.pathname;target.search=incoming.search;
  if(target.protocol!=="https:"||target.username||target.password||typeof env.ZYNETH_GEO_SECRET!=="string"||env.ZYNETH_GEO_SECRET.length<32)return new Response("Service unavailable",{status:503});
  const at=String(Date.now()),id=crypto.randomUUID();
  const key=await crypto.subtle.importKey("raw",new TextEncoder().encode(env.ZYNETH_GEO_SECRET),{name:"HMAC",hash:"SHA-256"},false,["sign"]);
  const bytes=await crypto.subtle.sign("HMAC",key,new TextEncoder().encode(JSON.stringify(["zyneth-geo-v1",country,ip,at,id,request.method,incoming.pathname+incoming.search])));
  const proof=Array.from(new Uint8Array(bytes),value=>value.toString(16).padStart(2,"0")).join("");
  const headers=new Headers(request.headers);
  for(const name of [...headers.keys()])if(name.startsWith("x-zyneth-")||name==="x-forwarded-for")headers.delete(name);
  headers.set("x-zyneth-country",country);headers.set("x-zyneth-client-ip",ip);headers.set("x-zyneth-geo-at",at);headers.set("x-zyneth-geo-id",id);headers.set("x-zyneth-geo-proof",proof);
  return fetch(new Request(target,{method:request.method,headers,body:["GET","HEAD"].includes(request.method)?undefined:request.body,redirect:"manual"}));
}};
