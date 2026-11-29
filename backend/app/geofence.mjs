import {createHmac,timingSafeEqual} from "node:crypto";

export function geoSignature(secret,{country,ip,at,id,method,path}) {
  return createHmac("sha256",secret).update(JSON.stringify(["zyneth-geo-v1",country,ip,at,id,method,path])).digest("hex");
}
export function visitorRegion(request,{origin,allowLocalPreview=false,geoSecret,now=Date.now()}) {
  const loopback=["127.0.0.1","::1","::ffff:127.0.0.1"].includes(request.ip);
  const host=new URL(origin).hostname;
  if(allowLocalPreview && process.env.NODE_ENV!=="production" && loopback && ["127.0.0.1","localhost","[::1]"].includes(host))return {allowed:true,country:"LOCAL",ip:request.ip};
  const h=request.headers,country=h["x-zyneth-country"],ip=h["x-zyneth-client-ip"],at=h["x-zyneth-geo-at"],id=h["x-zyneth-geo-id"],proof=h["x-zyneth-geo-proof"];
  if(typeof geoSecret!=="string"||Buffer.byteLength(geoSecret)<32 || !/^[A-Z]{2}$/.test(country??"") || ["US","XX","T1"].includes(country)
    ||typeof ip!=="string"||ip.length>100||!/^\d{13}$/.test(at??"")||Number(at)>now+5000||now-Number(at)>60000
    ||typeof id!=="string"||id.length>80||!/^[a-f0-9]{64}$/.test(proof??""))return {allowed:false};
  const expected=geoSignature(geoSecret,{country,ip,at,id,method:request.method,path:request.raw.url});
  return timingSafeEqual(Buffer.from(expected,"hex"),Buffer.from(proof,"hex"))?{allowed:true,country,ip}:{allowed:false};
}
