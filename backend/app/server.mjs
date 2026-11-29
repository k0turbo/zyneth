import Fastify from "fastify";
import {ExecutionError,requireExecution} from "../errors.mjs";
import {profileSchema,emptySchema,publicProfile,privateProfile} from "./schema.mjs";
import {visitorRegion} from "./geofence.mjs";
import {registerPortfolioRoutes} from "./portfolio-routes.mjs";
import {tradingFeePolicy} from "../trading-fees.mjs";

const CSP="default-src 'self'; script-src 'self' https://challenges.cloudflare.com; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'; frame-src https://auth.privy.io https://verify.walletconnect.com https://verify.walletconnect.org https://challenges.cloudflare.com; connect-src 'self' https://auth.privy.io https://*.rpc.privy.systems https://challenges.cloudflare.com; worker-src 'self'; manifest-src 'self'";
export async function buildApp({store,identityVerifier,origin,allowLocalPreview=false,geoSecret,portfolio=null,agent=null,workPool}) {
  const url=new URL(origin);
  requireExecution(url.origin===origin && !url.username && !url.password,"INVALID_CONFIG","APP_ORIGIN must be an origin without a trailing slash",503);
  requireExecution(url.protocol==="https:" || (url.protocol==="http:" && allowLocalPreview && ["localhost","127.0.0.1","[::1]"].includes(url.hostname)),"INVALID_CONFIG","Application origin must use HTTPS",503);
  const app=Fastify({logger:false,bodyLimit:16384,requestTimeout:15000,connectionTimeout:15000,trustProxy:false});
  const cookieName=url.protocol==="https:"?"__Host-zyneth":"zyneth_preview";
  const cookieToken=req=>{
    const part=(req.headers.cookie??"").split(";").map(v=>v.trim()).find(v=>v.startsWith(cookieName+"="));
    const token=part?.slice(cookieName.length+1);
    return token && /^[A-Za-z0-9_-]{43}$/.test(token)?token:null;
  };
  const cookie=(token,seconds)=>cookieName+"="+token+"; Path=/; HttpOnly; SameSite=Strict; Max-Age="+seconds+(url.protocol==="https:"?"; Secure":"");
  const current=req=>{const row=store.session(cookieToken(req));requireExecution(row,"UNAUTHORIZED","Sign in to continue",401);return row;};
  app.addHook("onRequest",async(req,reply)=>{
    reply.header("cache-control","no-store").header("x-content-type-options","nosniff").header("referrer-policy","no-referrer")
      .header("content-security-policy",CSP).header("x-frame-options","DENY");
    if(url.protocol==="https:")reply.header("strict-transport-security","max-age=31536000");
    if(req.url==="/health")return;
    const region=visitorRegion(req,{origin,allowLocalPreview,geoSecret});
    requireExecution(region.allowed,"REGION_UNAVAILABLE","Zyneth is unavailable in your region",451);
    store.limit("ip:"+region.ip,240);
    if(!["GET","HEAD"].includes(req.method)){
      requireExecution(req.headers.origin===origin && (!req.headers["sec-fetch-site"] || req.headers["sec-fetch-site"]==="same-origin"),
        "FORBIDDEN_ORIGIN","This action must originate from Zyneth",403);
    }
  });
  app.setErrorHandler((error,req,reply)=>{
    if(error instanceof ExecutionError)return reply.code(error.statusCode).send({error:{code:error.code,message:error.message}});
    if(error.name==="ZodError" || error.statusCode===400)return reply.code(400).send({error:{code:"INVALID_REQUEST",message:"Check the submitted fields"}});
    if(error.statusCode===413)return reply.code(413).send({error:{code:"REQUEST_TOO_LARGE",message:"Request exceeds the size limit"}});
    if(error.statusCode===415)return reply.code(415).send({error:{code:"INVALID_REQUEST",message:"Send a JSON request body"}});
    return reply.code(500).send({error:{code:"INTERNAL_ERROR",message:"Unable to complete this request"}});
  });
  app.get("/health",async()=>({status:"ok"}));
  app.get("/api/config",async()=>({chainId:8453,privyAppId:identityVerifier?.appId??null,privyAppClientId:identityVerifier?.appClientId??null,
    tradingFees:portfolio?.config?tradingFeePolicy(portfolio.config):null,
    aiAllowance:{included:true,unit:"user_messages",dailyGrant:100,carryover:true,renewalTimezone:"UTC"},
    preview:allowLocalPreview,capabilities:{profiles:true,trading:!!(portfolio&&agent),funding:false,portfolioRead:!!portfolio,transactionReviews:!!portfolio,agentConversations:!!(portfolio&&agent),marketReferences:!!portfolio?.thesis?.references}}));
  app.get("/api/session",async req=>{const profile=store.session(cookieToken(req));return {profile:profile?privateProfile(profile):null};});
  app.get("/api/ai/allowance",async req=>({allowance:store.aiAllowance(current(req).id)}));
  app.post("/api/auth/session",async(req,reply)=>{
    emptySchema.parse(req.body);requireExecution(identityVerifier,"AUTH_UNAVAILABLE","Social sign-in is not configured",503);
    store.limit("auth:"+visitorRegion(req,{origin,allowLocalPreview,geoSecret}).ip,20);
    const match=/^Bearer (\S+)$/.exec(req.headers.authorization??"");
    requireExecution(match,"UNAUTHORIZED","Sign in to continue",401);
    const identity=await identityVerifier.verify(match[1]),profile=store.ensureProfile(identity);
    const session=store.createSession(profile.id,identity.sid,identity.expiresAt,cookieToken(req));
    reply.header("set-cookie",cookie(session.token,Math.max(0,Math.floor((session.expiresAt-Date.now())/1000))));
    return {profile:privateProfile({...profile,session_expires_at:session.expiresAt})};
  });
  app.post("/api/auth/logout",async(req,reply)=>{
    emptySchema.parse(req.body);
    if(req.headers.authorization){
      requireExecution(identityVerifier,"AUTH_UNAVAILABLE","Social sign-in is not configured",503);
      const match=/^Bearer (\S+)$/.exec(req.headers.authorization);
      requireExecution(match,"UNAUTHORIZED","Sign in to continue",401);
      const identity=await identityVerifier.verify(match[1]);
      store.revokeSid(identity.sid,identity.expiresAt);
    }
    store.logout(cookieToken(req));reply.header("set-cookie",cookie("",0));return {signedOut:true};
  });
  app.get("/api/me",async req=>({profile:privateProfile(current(req))}));
  app.patch("/api/me",async req=>{
    const profile=current(req);store.limit("edit:"+profile.id,30);
    return {profile:privateProfile({...store.updateProfile(profile.id,profileSchema.parse(req.body)),session_expires_at:profile.session_expires_at})};
  });
  app.get("/api/profiles",async()=>({profiles:store.publicProfiles().map(publicProfile)}));
  app.get("/api/profiles/:handle",async req=>{
    const handle=req.params.handle;
    requireExecution(/^[a-z0-9_]{3,24}$/i.test(handle),"NOT_FOUND","Profile not found",404);
    const profile=store.publicProfile(handle);requireExecution(profile,"NOT_FOUND","Profile not found",404);
    return {profile:publicProfile(profile)};
  });
  registerPortfolioRoutes(app,{store,current,portfolio,agent,pool:workPool});
  app.setNotFoundHandler((req,reply)=>reply.code(404).send({error:{code:"NOT_FOUND",message:"Not found"}}));
  const cleanup=setInterval(()=>store.prune(),60000);cleanup.unref();
  app.addHook("onClose",async()=>clearInterval(cleanup));
  return app;
}

