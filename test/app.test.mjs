import test from "node:test";
import assert from "node:assert/strict";
import {generateKeyPairSync,sign} from "node:crypto";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {PrivyClient} from "@privy-io/node";
import {AppStore} from "../backend/app/store.mjs";
import {buildApp} from "../backend/app/server.mjs";
import {createIdentityVerifier,embeddedIdentity} from "../backend/app/identity.mjs";
import {geoSignature,visitorRegion} from "../backend/app/geofence.mjs";
import worker from "../edge/geofence-worker.mjs";

const appId="test-zyneth",origin="https://zyneth.test",secret="test-geofence-secret-32-bytes-minimum";
const owner="0x0000000000000000000000000000000000000011";
const second="0x0000000000000000000000000000000000000022";
const {privateKey,publicKey}=generateKeyPairSync("ec",{namedCurve:"P-256"});
const user=(id="did:privy:alice",address=owner)=>({id,linked_accounts:[
  {type:"google_oauth",email:"private@example.test",name:"Private Real Name"},
  {type:"wallet",chain_type:"ethereum",connector_type:"embedded",wallet_client_type:"privy",wallet_index:0,id:"wallet-"+id,
    address,delegated:false,imported:false,user_can_sign:true}
]});
function jwt(overrides={},key=privateKey){
  const now=Math.floor(Date.now()/1000),head=Buffer.from(JSON.stringify({alg:"ES256",typ:"JWT"})).toString("base64url");
  const payload=Buffer.from(JSON.stringify({iss:"privy.io",aud:appId,iat:now,exp:now+3600,sid:"session-alice",sub:"did:privy:alice",app_client_id:"root",...overrides})).toString("base64url");
  const message=head+"."+payload;
  return message+"."+sign("sha256",Buffer.from(message),{key,dsaEncoding:"ieee-p1363"}).toString("base64url");
}
function verifier(users=new Map([["did:privy:alice",user()]])){
  const calls=[];
  const client=new PrivyClient({appId,appSecret:"not-a-real-secret",jwtVerificationKey:publicKey.export({type:"spki",format:"pem"}),maxRetries:0,
    fetch:async(input)=>{
      calls.push(String(input));const id=decodeURIComponent(new URL(String(input)).pathname.split("/").pop());
      return new Response(JSON.stringify(users.get(id)??{error:"not found"}),{status:users.has(id)?200:404,headers:{"content-type":"application/json"}});
    }});
  return {identityVerifier:createIdentityVerifier({appId,appSecret:"not-a-real-secret",client}),calls};
}
function headers(method,path,extra={}){
  const fields={country:"GB",ip:"203.0.113.7",at:String(Date.now()),id:crypto.randomUUID(),method,path};
  return {"x-zyneth-country":fields.country,"x-zyneth-client-ip":fields.ip,"x-zyneth-geo-at":fields.at,"x-zyneth-geo-id":fields.id,"x-zyneth-geo-proof":geoSignature(secret,fields),origin,...extra};
}
async function setup(t){
  const store=new AppStore(":memory:"),{identityVerifier,calls}=verifier(new Map([["did:privy:alice",user()],["did:privy:bob",user("did:privy:bob",second)]]));
  const app=await buildApp({store,identityVerifier,origin,geoSecret:secret});
  t.after(async()=>{await app.close();store.close();});
  const request=(method,url,payload,cookie,extra={})=>app.inject({method,url,payload,headers:headers(method,url,{...(cookie?{cookie}:{}),...extra})});
  const login=async(token=jwt())=>{const response=await request("POST","/api/auth/session",{},null,{authorization:"Bearer "+token});
    assert.equal(response.statusCode,200,response.body);return {cookie:response.headers["set-cookie"].split(";")[0],profile:response.json().profile,response};};
  return {store,app,request,login,calls};
}
const fields={handle:"alice_views",displayName:"Alice",bio:"I believe in robotics.",theme:"mint",isPublic:true};

test("social identity selects only the primary user-controlled embedded EVM wallet",()=>{
  const data=user();data.linked_accounts.unshift({type:"wallet",address:second,chain_type:"ethereum",connector_type:"injected",wallet_client_type:"metamask"});
  assert.equal(embeddedIdentity(data,data.id).address,owner);
  for(const mutation of [{delegated:true},{imported:true},{user_can_sign:false},{wallet_index:1}]){
    const bad=user();Object.assign(bad.linked_accounts[1],mutation);assert.throws(()=>embeddedIdentity(bad,bad.id));
  }
  assert.throws(()=>embeddedIdentity({id:data.id,linked_accounts:[data.linked_accounts[2]]},data.id));
});

test("real Privy SDK verifies ES256 signature, issuer, audience, expiration and app client before account lookup",async()=>{
  const {identityVerifier,calls}=verifier();
  assert.equal((await identityVerifier.verify(jwt())).address,owner);assert.equal(calls.length,1);
  const other=generateKeyPairSync("ec",{namedCurve:"P-256"}).privateKey;
  for(const token of [jwt({},other),jwt({iss:"attacker"}),jwt({aud:"wrong"}),jwt({exp:1}),jwt({app_client_id:"another-client"}),"forged"]){
    await assert.rejects(identityVerifier.verify(token),error=>error.code==="UNAUTHORIZED");
  }
  assert.equal(calls.length,1,"unverified identities must never trigger user lookup");
});

test("account creation defaults to public pseudonymous profile and an opaque secure session",async t=>{
  const {login,request,store}=await setup(t),{cookie,profile,response}=await login();
  assert.match(profile.handle,/^zyneth_[a-f0-9]{10}$/);assert.equal(profile.displayName,profile.handle);assert.equal(profile.isPublic,true);assert.equal(profile.walletAddress,owner);
  assert.match(response.headers["set-cookie"],/HttpOnly; SameSite=Strict/);assert.match(response.headers["set-cookie"],/; Secure/);
  const stored=store.db.prepare("SELECT * FROM app_sessions").get();assert.notEqual(stored.token_hash,cookie.split("=")[1]);
  const publicResponse=await request("GET","/api/profiles/"+profile.handle);
  assert.equal(publicResponse.statusCode,200);
  for(const privateValue of [owner,"private@example.test","Private Real Name",profile.id,"did:privy:alice","wallet-"]){assert.ok(!publicResponse.body.includes(privateValue));}
  assert.deepEqual(Object.keys(publicResponse.json().profile).sort(),["bio","displayName","handle","isPublic","joinedAt","theme"].sort());
});

test("private toggle hides directory, canonical handle and old aliases immediately; handles cannot be taken over",async t=>{
  const {login,request}=await setup(t),alice=await login(),original=alice.profile.handle;
  assert.equal((await request("PATCH","/api/me",fields,alice.cookie)).statusCode,200);
  assert.equal((await request("PATCH","/api/me",{...fields,handle:"alice_new",isPublic:false},alice.cookie)).statusCode,200);
  for(const handle of [original,fields.handle,"alice_new"])assert.equal((await request("GET","/api/profiles/"+handle)).statusCode,404);
  assert.deepEqual((await request("GET","/api/profiles")).json().profiles,[]);
  const bob=await login(jwt({sub:"did:privy:bob",sid:"session-bob"}));
  assert.equal((await request("PATCH","/api/me",fields,bob.cookie)).statusCode,409);
  assert.equal((await request("GET","/api/me",undefined,alice.cookie)).json().profile.handle,"alice_new");
});

test("wallet, ownership and identity cannot be modified through profile updates",async t=>{
  const {request,login}=await setup(t),{cookie}=await login();
  for(const field of [{walletAddress:second},{id:"another-profile"},{privy_id:"did:privy:bob"},{isPublic:"false"},{handle:"admin"}]){
    assert.equal((await request("PATCH","/api/me",{...fields,...field},cookie)).statusCode,400);
  }
  assert.equal((await request("PATCH","/api/me",fields)).statusCode,401);
  assert.equal((await request("GET","/api/me",undefined,cookie)).json().profile.walletAddress,owner);
});

test("cross-origin writes are blocked and logout revokes all app sessions for the provider session",async t=>{
  const {request,login,store}=await setup(t),first=await login(),other=await login();
  assert.equal((await request("PATCH","/api/me",fields,first.cookie,{origin:"https://attacker.test"})).statusCode,403);
  assert.equal((await request("POST","/api/auth/logout",{},first.cookie)).statusCode,200);
  for(const cookie of [first.cookie,other.cookie])assert.equal((await request("GET","/api/me",undefined,cookie)).statusCode,401);
  assert.equal((await request("POST","/api/auth/session",{},null,{authorization:"Bearer "+jwt()})).statusCode,401);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM app_sessions").get().n,0);
});

test("sessions expire and changed provider wallets require recovery review",async t=>{
  const {login,store}=await setup(t),{cookie,profile}=await login();
  assert.equal(store.session(cookie.split("=")[1],Date.now()+16*60000),null);
  assert.throws(()=>store.ensureProfile({userId:"did:privy:alice",walletId:"replacement",address:second}),error=>error.code==="WALLET_RECOVERY_REQUIRED");
  assert.equal(store.profile(profile.id).wallet,owner);
});

test("provider bearer logout also revokes an expired or already-pruned application cookie",async t=>{
  const {request,login,store}=await setup(t);await login();
  store.prune(Date.now()+16*60000);
  assert.equal((await request("POST","/api/auth/logout",{},null,{authorization:"Bearer "+jwt()})).statusCode,200);
  assert.equal((await request("POST","/api/auth/session",{},null,{authorization:"Bearer "+jwt()})).statusCode,401);
});

test("profiles, aliases, privacy and session revocation survive reopening persistent storage",async()=>{
  const directory=await mkdtemp(join(tmpdir(),"zyneth-account-test-")),file=join(directory,"app.sqlite");
  let store;
  try{
    store=new AppStore(file);
    const identity={userId:"did:privy:alice",walletId:"wallet-alice",address:owner},profile=store.ensureProfile(identity);
    store.updateProfile(profile.id,{...fields,isPublic:false});
    const session=store.createSession(profile.id,"sid",Date.now()+3600000);
    store.logout(session.token);store.close();store=new AppStore(file);
    assert.equal(store.ensureProfile(identity).id,profile.id);
    assert.equal(store.publicProfile(fields.handle),undefined);
    assert.equal(store.session(session.token),null);
    assert.throws(()=>store.createSession(profile.id,"sid",Date.now()+3600000),error=>error.code==="SESSION_REVOKED");
    assert.equal(store.db.prepare("SELECT profile_id FROM app_handles WHERE handle=?").get(fields.handle).profile_id,profile.id);
  }finally{store?.close();await rm(directory,{recursive:true,force:true});}
});

test("geofence rejects US, untrusted headers, direct origin access and signed proofs reused on another path",async t=>{
  const {app,request}=await setup(t);
  assert.equal((await app.inject("/api/config")).statusCode,451);
  assert.equal((await app.inject({url:"/api/config",headers:{"x-vercel-ip-country":"GB"}})).statusCode,451);
  assert.equal((await request("GET","/api/config",undefined,null,{"x-zyneth-country":"US"})).statusCode,451);
  assert.equal((await app.inject({url:"/api/profiles",headers:headers("GET","/api/config")})).statusCode,451);
  assert.equal((await request("GET","/api/config")).statusCode,200);
  const h=headers("GET","/api/config");h["x-zyneth-geo-at"]="1000000000000";
  assert.equal(visitorRegion({headers:h,ip:"127.0.0.1",method:"GET",raw:{url:"/api/config"}},{origin,geoSecret:secret}).allowed,false);
});

test("trusted edge denies US/unknown and its WebCrypto HMAC matches the application verifier",async()=>{
  for(const country of ["US",undefined]){
    const request=new Request("https://zyneth.test/api/config");Object.defineProperty(request,"cf",{value:{country}});
    assert.equal((await worker.fetch(request,{ZYNETH_ORIGIN:"https://origin.test",ZYNETH_GEO_SECRET:secret})).status,451);
  }
  const original=globalThis.fetch;let forwarded;
  try{
    globalThis.fetch=async request=>{forwarded=request;return new Response("ok");};
    const request=new Request("https://zyneth.test/api/config?test=1",{headers:{"cf-connecting-ip":"203.0.113.8","x-zyneth-country":"US"}});
    Object.defineProperty(request,"cf",{value:{country:"GB"}});
    await worker.fetch(request,{ZYNETH_ORIGIN:"https://origin.test",ZYNETH_GEO_SECRET:secret});
    const region=visitorRegion({headers:Object.fromEntries(forwarded.headers),ip:"127.0.0.1",method:"GET",raw:{url:"/api/config?test=1"}},{origin,geoSecret:secret});
    assert.equal(region.allowed,true);assert.equal(region.country,"GB");assert.equal(forwarded.url,"https://origin.test/api/config?test=1");
  }finally{globalThis.fetch=original;}
});

test("auth errors and private provider data are sanitized; unsupported inputs are bounded",async t=>{
  const {request}=await setup(t);
  const denied=await request("POST","/api/auth/session",{},null,{authorization:"Bearer invalid"});
  assert.equal(denied.statusCode,401);assert.ok(!denied.body.includes("not-a-real-secret"));
  assert.equal((await request("POST","/api/auth/session",{walletAddress:owner})).statusCode,400);
  assert.equal((await request("POST","/api/auth/session",{data:"x".repeat(17000)})).statusCode,413);
});

