import {mkdir} from "node:fs/promises";
import {resolve,dirname} from "node:path";
import {AppStore} from "./store.mjs";
import {createIdentityVerifier} from "./identity.mjs";
import {buildApp} from "./server.mjs";

const preview=process.argv.includes("--preview");
if(preview && process.env.NODE_ENV==="production")throw Error("Local preview cannot run in production");
const port=Number(process.env.APP_PORT??3000);
if(!Number.isSafeInteger(port)||port<1||port>65535)throw Error("Invalid APP_PORT");
const origin=process.env.APP_ORIGIN??(preview?"http://127.0.0.1:"+port:null);
if(!origin)throw Error("APP_ORIGIN is required");
if(!preview && (!process.env.PRIVY_APP_ID || !process.env.PRIVY_APP_SECRET || Buffer.byteLength(process.env.ZYNETH_GEO_SECRET??"")<32))
  throw Error("Production requires Privy credentials and a trusted geofence secret");
const filename=preview?":memory:":resolve(process.env.ZYNETH_APP_DB??"data/zyneth.sqlite");
if(!preview)await mkdir(dirname(filename),{recursive:true});
const store=new AppStore(filename);
const identityVerifier=process.env.PRIVY_APP_ID&&process.env.PRIVY_APP_SECRET?createIdentityVerifier({
  appId:process.env.PRIVY_APP_ID,appSecret:process.env.PRIVY_APP_SECRET,appClientId:process.env.PRIVY_APP_CLIENT_ID??"root"
}):null;
const app=await buildApp({store,identityVerifier,origin,allowLocalPreview:preview,geoSecret:process.env.ZYNETH_GEO_SECRET});
await app.listen({host:"127.0.0.1",port});
console.log("Zyneth application listening at "+origin+(preview?" (local preview; in-memory profiles)":""));
for(const signal of ["SIGINT","SIGTERM"])process.once(signal,async()=>{await app.close();store.close();process.exit(0);});

