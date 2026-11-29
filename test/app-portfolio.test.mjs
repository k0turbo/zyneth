import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {setTimeout as sleep} from "node:timers/promises";
import {AppStore} from "../backend/app/store.mjs";
import {buildApp} from "../backend/app/server.mjs";
import {WorkPool} from "../backend/app/work-pool.mjs";
import {projectEvent} from "../backend/app/events.mjs";
import {internalGrant} from "../backend/app/portfolio.mjs";
import {fingerprint,grantFingerprint,proposalInputSchema,proposalDigest} from "../backend/thesis/policy.mjs";
import {ExecutionError} from "../backend/errors.mjs";
import {tradingFeePolicy} from "../backend/trading-fees.mjs";

const owner="0x0000000000000000000000000000000000000011",other="0x0000000000000000000000000000000000000022",vault="0x0000000000000000000000000000000000000033";
const hash="0x"+"a".repeat(64);
const event=(type,data,line)=>({type,data,meta:{position:{line,index:0},endOfLine:true}});
function proposalFor(context){
  const proposal=proposalInputSchema.parse({action:context.vault===null?"create_vault":"deposit",executionExplanation:"Synthetic user-review fixture",
    execution:context.vault===null?null:{slippageBps:50,orders:null},thesis:"A synthetic fixture thesis",allocations:Array.from({length:5},(_,i)=>({assetId:"asset"+i,weightBps:2000,rationale:"Fixture",evidenceIds:["e"+i]}))});
  const authorization=grantFingerprint(internalGrant(context)),researchId="0x"+"b".repeat(64);
  const tradingFees=tradingFeePolicy({usdc:other,feeRecipient:owner});
  return {id:fingerprint({authorization,researchId,proposal,tradingFees}),authorization,researchId,expiresAt:Math.floor(Date.now()/1000)+300,...proposal,tradingFees,style:context.style,mode:context.mode,budgetUsdc:context.budgetUsdc,status:"proposal"};
}
async function setup(t,options={}){
  const store=new AppStore(":memory:"),identityVerifier={appId:"test",appClientId:"root",verify:async token=>({userId:token,walletId:"wallet-"+token,address:token==="alice"?owner:other,sid:"sid-"+token,expiresAt:Date.now()+3600000})};
  const privateData={vault,positions:[{amount:"123"}]},calls={create:0,send:0,cancel:0};
  const portfolio={
    thesis:{checkProposal:async(raw,grant,proposal)=>{if(proposal.expiresAt<=Math.floor(Date.now()/1000))throw new ExecutionError("PROPOSAL_EXPIRED","Expired",409);}},
    requireOwner:async(address,selected)=>{if(address!==owner||selected!==vault)throw new ExecutionError("WRONG_OWNER","Wrong vault",403);},
    nonce:async(address,selected)=>{if(address!==owner||selected!==vault)throw new ExecutionError("WRONG_OWNER","Wrong vault",403);return "0";},
    listVaults:async address=>({vaults:address===owner?[vault]:[],total:address===owner?1:0,nextCursor:null}),
    wallet:async()=>({usdc:{amount:"123",decimals:6},ethWei:"1000"}),
    portfolio:async()=>privateData,
    createVault:async address=>({kind:"create_vault",context:{owner:address,tokens:[]},payload:{transaction:{from:address,to:vault,data:"0x1234",value:"0x0",chainId:"0x2105"}},expiresAt:Math.floor(Date.now()/1000)+90}),
    purchase:async(context,proposal)=>{
      if(context.mode!=="deposit")throw new ExecutionError("DISCUSSION_ONLY","Discussion only",422);
      if(proposal.expiresAt<=Math.floor(Date.now()/1000))throw new ExecutionError("PROPOSAL_EXPIRED","Proposal expired",409);
      return {kind:"execute",payload:{expectedVaultNonce:"0",transaction:{from:context.owner,to:context.vault,data:"0x1234",value:"0x0",chainId:"0x2105"}},expiresAt:Math.floor(Date.now()/1000)+90};
    },
    validate:async(profile,review)=>({valid:true,reviewId:review.id,transaction:review.payload.transaction}),
    inspect:async()=>({status:"submitted",nonce:"1"}),
    ...options.portfolio
  };
  const agent={create:async()=>{calls.create++;return "wrun_"+calls.create;},
    send:async()=>{calls.send++;return {accepted:true,deliveryId:"delivery_"+calls.send};},
    cancel:async()=>{calls.cancel++;return {cancellationRequested:true};},
    read:async(conversation,cursor,consume)=>{
      const proposal=proposalFor(conversation.context);
      const events=[event("call.requested",{callId:"call1",capability:{kind:"tool",name:"propose_basket"}},0),
        event("call.settled",{callId:"call1",outcome:"completed",output:proposal},1),
        event("content.completed",{kind:"reasoning",phase:"reply",value:"PRIVATE REASONING"},2),
        event("content.completed",{kind:"text",phase:"reply",partId:"part1",value:"Review this proposal."},3)];
      for(const value of events.filter(value=>value.meta.position.line>=cursor))await consume(value);
      return 4;
    },...options.agent};
  const app=await buildApp({store,identityVerifier,portfolio,agent,origin:"http://127.0.0.1:3000",allowLocalPreview:true,workPool:options.workPool});
  t.after(async()=>{await app.close();store.close();});
  const request=(method,url,payload,cookie)=>app.inject({method,url,payload,headers:{origin:"http://127.0.0.1:3000",...(cookie?{cookie}:{})}});
  const login=async token=>{
    const response=await app.inject({method:"POST",url:"/api/auth/session",headers:{origin:"http://127.0.0.1:3000",authorization:"Bearer "+token},payload:{}});
    assert.equal(response.statusCode,200,response.body);
    return {cookie:response.headers["set-cookie"].split(";")[0],profile:response.json().profile};
  };
  const alice=await login("alice"),bob=await login("bob");
  const create=async(mode="deposit")=>{
    const body={id:randomUUID(),vault,style:"safe",mode,budgetUsdc:mode==="deposit"?"1000":"0",slippageBps:50};
    const response=await request("POST","/api/conversations",body,alice.cookie);assert.equal(response.statusCode,200,response.body);
    return {body,conversation:response.json().conversation};
  };
  const agree=async(conversation,proposal)=>{
    const response=await request("POST","/api/conversations/"+conversation.id+"/agreements",{proposalId:proposal.id,agreementDigest:proposalDigest(proposal)},alice.cookie);
    assert.equal(response.statusCode,200,response.body);return response.json().agreement;
  };
  return {store,app,request,alice,bob,calls,portfolio,agent,create,agree,privateData};
}

test("verified wallet owns vault selection and context; caller ownership and model overrides are rejected",async t=>{
  const {request,alice,bob,create}=await setup(t);
  assert.equal((await request("POST","/api/me/vault",{vault},alice.cookie)).statusCode,200);
  assert.equal((await request("POST","/api/me/vault",{vault},bob.cookie)).statusCode,403);
  const {body,conversation}=await create();
  assert.equal(conversation.context.owner,owner);
  assert.ok(!JSON.stringify(conversation).includes("wrun_"));
  for(const extra of [{owner:other},{sessionId:"wrun_other"},{model:"other"}])assert.equal((await request("POST","/api/conversations",{...body,id:randomUUID(),...extra},alice.cookie)).statusCode,400);
  assert.equal((await request("POST","/api/conversations",{...body,id:randomUUID()},bob.cookie)).statusCode,403);
});

test("conversation creation and message acceptance are idempotent without repeating upstream calls",async t=>{
  const {request,alice,calls,create}=await setup(t),{body,conversation}=await create();
  assert.equal((await request("POST","/api/conversations",body,alice.cookie)).statusCode,200);assert.equal(calls.create,1);
  assert.equal((await request("POST","/api/conversations",{...body,budgetUsdc:"2000"},alice.cookie)).statusCode,409);
  const url="/api/conversations/"+conversation.id+"/messages",message={id:randomUUID(),text:"Test my view"};
  const first=await request("POST",url,message,alice.cookie),second=await request("POST",url,message,alice.cookie);
  assert.equal(first.statusCode,200,first.body);assert.deepEqual(first.json(),second.json());assert.equal(calls.send,1);
  assert.equal((await request("POST",url,{...message,text:"Different view"},alice.cookie)).statusCode,409);
  assert.equal((await request("GET","/api/ai/allowance",undefined,alice.cookie)).json().allowance.remainingMessages,99);
});

test("included AI allowance is private, carries forward and rejects exhausted messages before upstream dispatch",async t=>{
  const {store,request,alice,bob,calls,create}=await setup(t),{conversation}=await create();
  assert.equal((await request("GET","/api/ai/allowance")).statusCode,401);
  store.db.prepare("UPDATE app_ai_allowances SET balance=0 WHERE profile_id=?").run(alice.profile.id);
  const url="/api/conversations/"+conversation.id+"/messages",body={id:randomUUID(),text:"An included prompt"};
  const rejected=await request("POST",url,body,alice.cookie);
  assert.equal(rejected.statusCode,429);assert.equal(rejected.json().error.code,"AI_ALLOWANCE_EXHAUSTED");assert.equal(calls.send,0);
  assert.equal((await request("GET","/api/ai/allowance",undefined,bob.cookie)).json().allowance.remainingMessages,100);
  store.db.prepare("UPDATE app_ai_allowances SET accrued_day=accrued_day-1 WHERE profile_id=?").run(alice.profile.id);
  assert.equal((await request("GET","/api/ai/allowance",undefined,alice.cookie)).json().allowance.remainingMessages,100);
  assert.equal((await request("POST",url,body,alice.cookie)).statusCode,200);assert.equal(calls.send,1);
  assert.equal((await request("GET","/api/ai/allowance",undefined,alice.cookie)).json().allowance.remainingMessages,99);
});

test("market references require an owned conversation and validated IDs without consuming an AI message",async t=>{
  const {request,alice,bob,portfolio,calls,create}=await setup(t),{conversation}=await create();
  let inputs;
  portfolio.thesis.referencePrices=async(raw,grant,{signal})=>{inputs=raw;assert.equal(grant.context.owner,owner);assert.ok(signal instanceof AbortSignal);
    return {status:"observations",executionProtection:"not_evaluated",assets:[]};};
  const url="/api/conversations/"+conversation.id+"/market-references?assetIds=USDC,asset1";
  assert.equal((await request("GET",url)).statusCode,401);assert.equal((await request("GET",url,undefined,bob.cookie)).statusCode,404);
  const response=await request("GET",url,undefined,alice.cookie);assert.equal(response.statusCode,200,response.body);assert.equal(response.headers["cache-control"],"no-store");
  assert.deepEqual(inputs,{assetIds:["USDC","asset1"]});assert.equal(response.json().references.executionProtection,"not_evaluated");
  assert.equal((await request("GET",url+",bad/field",undefined,alice.cookie)).statusCode,400);
  assert.equal((await request("GET",url+"&owner="+other,undefined,alice.cookie)).statusCode,400);
  assert.equal((await request("GET","/api/ai/allowance",undefined,alice.cookie)).json().allowance.remainingMessages,100);assert.equal(calls.send,0);
});

test("ambiguous upstream delivery is never automatically submitted again",async t=>{
  let sends=0;
  const {request,alice,create}=await setup(t,{agent:{send:async()=>{sends++;throw Error("private-provider-URL");}}}),{conversation}=await create();
  const url="/api/conversations/"+conversation.id+"/messages",body={id:randomUUID(),text:"Do not duplicate"};
  const first=await request("POST",url,body,alice.cookie);
  assert.equal(first.statusCode,503);assert.ok(!first.body.includes("private-provider-URL"));
  assert.equal((await request("POST",url,body,alice.cookie)).statusCode,409);assert.equal(sends,1);
  assert.equal((await request("GET","/api/ai/allowance",undefined,alice.cookie)).json().allowance.remainingMessages,99,"uncertain delivery keeps one reservation, never a second charge");
});

test("foreign conversations, events, cancellation, proposals, reviews and receipts all remain inaccessible",async t=>{
  const {request,alice,bob,create,agree}=await setup(t),{conversation}=await create(),base="/api/conversations/"+conversation.id;
  const events=(await request("GET",base+"/events",undefined,alice.cookie)).json().events,proposal=events.find(row=>row.type==="proposal").proposal;
  const agreement=await agree(conversation,proposal);
  const response=await request("POST",base+"/reviews",{proposalId:proposal.id,agreementId:agreement.id},alice.cookie);assert.equal(response.statusCode,200,response.body);
  const review=response.json().review;
  await request("POST","/api/reviews/"+review.id+"/validate",{},alice.cookie);
  await request("POST","/api/transactions",{reviewId:review.id,hash},alice.cookie);
  for(const [method,url,body] of [["POST",base+"/messages",{id:randomUUID(),text:"Steal"}],["GET",base+"/events"],["GET",base+"/research"],["POST",base+"/cancel",{}],
    ["POST",base+"/reviews",{proposalId:proposal.id,agreementId:agreement.id}],["POST",base+"/agreements",{proposalId:proposal.id,agreementDigest:proposalDigest(proposal)}],
    ["GET","/api/reviews/"+review.id],["POST","/api/reviews/"+review.id+"/validate",{}],["GET","/api/transactions/"+hash]]){
    assert.equal((await request(method,url,body,bob.cookie)).statusCode,404,url);
    assert.equal((await request(method,url,body)).statusCode,401,url);
  }
  assert.deepEqual((await request("GET","/api/conversations",undefined,bob.cookie)).json().conversations,[]);
  assert.deepEqual((await request("GET","/api/transactions",undefined,bob.cookie)).json().transactions,[]);
});

test("event projection preserves durable cursor and approved proposals while excluding reasoning and raw authentication",async t=>{
  const {request,alice,store,create}=await setup(t),{conversation}=await create();
  const result=await request("GET","/api/conversations/"+conversation.id+"/events",undefined,alice.cookie);
  assert.equal(result.statusCode,200,result.body);assert.equal(result.json().nextCursor,4);
  assert.ok(!result.body.includes("PRIVATE REASONING"));assert.ok(!result.body.includes("wrun_"));assert.ok(!result.body.includes("Bearer"));
  const proposal=result.json().events.find(row=>row.type==="proposal").proposal;
  assert.equal(store.proposal(conversation.id,proposal.id).authorization,proposal.authorization);
  assert.deepEqual((await request("GET","/api/conversations/"+conversation.id+"/events?cursor=4",undefined,alice.cookie)).json().events,[]);
});

test("assistant prose and uncorrelated tool-like content cannot become an actionable proposal",async t=>{
  const {store,create}=await setup(t),{conversation}=await create(),value=proposalFor(conversation.context);
  projectEvent(store,conversation,event("content.completed",{kind:"text",phase:"reply",value:JSON.stringify(value)},0));
  projectEvent(store,conversation,event("call.settled",{callId:"unknown",outcome:"completed",output:value},1));
  assert.throws(()=>store.proposal(conversation.id,value.id),error=>error.code==="NOT_FOUND");
  projectEvent(store,conversation,event("call.requested",{callId:"known",capability:{kind:"tool",name:"propose_basket"}},2));
  assert.throws(()=>projectEvent(store,conversation,event("call.settled",{callId:"known",outcome:"completed",output:{...value,budgetUsdc:"999"}},3)),error=>error.code==="INVALID_AGENT_RESPONSE");
  assert.equal(projectEvent(store,conversation,event("delivery.consumed",{deliveryId:"d1",parts:[{kind:"text",text:"Original prompt"}]},4)).text,"Original prompt");
});

test("private toggle is checked again after asynchronous public portfolio reads",async t=>{
  let finish,started;
  const reading=new Promise(resolve=>{started=resolve;}),blocked=new Promise(resolve=>{finish=resolve;});
  const {request,alice,store,privateData}=await setup(t,{portfolio:{portfolio:async()=>{started();await blocked;return privateData;}}});
  await request("POST","/api/me/vault",{vault},alice.cookie);
  const result=request("GET","/api/profiles/"+alice.profile.handle+"/portfolio");
  await reading;
  store.updateProfile(alice.profile.id,{handle:alice.profile.handle,displayName:"Private",bio:"",theme:"mint",isPublic:false});
  finish();
  const response=await result;assert.equal(response.statusCode,404);assert.ok(!response.body.includes("123"));
});

test("review expiry, discussion mode and stale proposals prevent returning an executable review",async t=>{
  const {request,alice,store,create,agree}=await setup(t),{conversation}=await create("discuss");
  const proposal=proposalFor(conversation.context);store.saveProposal(conversation.id,proposal);
  const agreement=await agree(conversation,proposal);
  assert.equal((await request("POST","/api/conversations/"+conversation.id+"/reviews",{proposalId:proposal.id,agreementId:agreement.id},alice.cookie)).statusCode,422);
  const deposit=await create(),expired=proposalFor(deposit.conversation.context);expired.expiresAt=1;store.saveProposal(deposit.conversation.id,expired);
  assert.equal((await request("POST","/api/conversations/"+deposit.conversation.id+"/agreements",{proposalId:expired.id,agreementDigest:proposalDigest(expired)},alice.cookie)).statusCode,409);
});

test("unvalidated reviews cannot track transactions and mismatched transactions cannot claim a receipt",async t=>{
  const {request,alice,portfolio,store,create,agree}=await setup(t),{conversation}=await create(),proposal=proposalFor(conversation.context);
  store.saveProposal(conversation.id,proposal);const agreement=await agree(conversation,proposal);
  const prepared=await request("POST","/api/conversations/"+conversation.id+"/reviews",{proposalId:proposal.id,agreementId:agreement.id},alice.cookie),review=prepared.json().review;
  assert.equal((await request("POST","/api/transactions",{reviewId:review.id,hash},alice.cookie)).statusCode,409);
  assert.equal((await request("POST","/api/reviews/"+review.id+"/validate",{},alice.cookie)).statusCode,200);
  portfolio.inspect=async()=>{throw new ExecutionError("TRANSACTION_MISMATCH","Mismatch",409);};
  assert.equal((await request("POST","/api/transactions",{reviewId:review.id,hash},alice.cookie)).statusCode,409);
  assert.deepEqual((await request("GET","/api/transactions",undefined,alice.cookie)).json().transactions,[]);
});

test("a vault nonce changing during preparation cannot turn one authorized intent into another deposit",async t=>{
  let nonce="0";
  const {request,alice,store,create,agree}=await setup(t,{portfolio:{
    nonce:async() => nonce,
    purchase:async()=>{nonce="1";return {kind:"execute",payload:{expectedVaultNonce:"1"},expiresAt:Math.floor(Date.now()/1000)+90};}
  }});
  const {conversation}=await create(),proposal=proposalFor(conversation.context);store.saveProposal(conversation.id,proposal);
  const agreement=await agree(conversation,proposal);
  const response=await request("POST","/api/conversations/"+conversation.id+"/reviews",{proposalId:proposal.id,agreementId:agreement.id},alice.cookie);
  assert.equal(response.statusCode,409);assert.equal(response.json().error.code,"INTENT_STALE");
  assert.deepEqual((await request("GET","/api/reviews",undefined,alice.cookie)).json().reviews,[]);
});

test("logout during a conversation read stops private response delivery",async t=>{
  let cookie,storeReference;
  const {request,alice,store,create}=await setup(t,{agent:{read:async(conversation,cursor,consume)=>{
    storeReference.logout(cookie.split("=")[1]);await consume(event("content.completed",{kind:"text",phase:"reply",value:"Do not leak after logout"},0));return 1;
  }}});
  cookie=alice.cookie;storeReference=store;
  const {conversation}=await create(),response=await request("GET","/api/conversations/"+conversation.id+"/events",undefined,alice.cookie);
  assert.equal(response.statusCode,401);assert.ok(!response.body.includes("Do not leak"));
});

test("timed-out work retains bounded capacity until the actual underlying request settles",async()=>{
  const pool=new WorkPool({max:1,perAccount:1,timeoutMs:15});let finish;
  const pending=pool.run("alice",()=>new Promise(resolve=>{finish=resolve;}));
  await assert.rejects(pending,error=>error.code==="SERVICE_TIMEOUT");
  assert.equal(pool.active,1);await assert.rejects(pool.run("bob",async()=>1),error=>error.code==="SERVICE_BUSY");
  finish();await sleep(0);assert.equal(await pool.run("bob",async()=>2),2);
});

test("a model proposal or free-text yes cannot substitute for an authenticated user's exact agreement",async t=>{
  const {request,alice,store,create,agree}=await setup(t),{conversation}=await create(),proposal=proposalFor(conversation.context);
  store.saveProposal(conversation.id,proposal);
  const base="/api/conversations/"+conversation.id;
  assert.equal((await request("POST",base+"/reviews",{proposalId:proposal.id,agreementId:randomUUID()},alice.cookie)).statusCode,404);
  assert.equal((await request("POST",base+"/messages",{id:randomUUID(),text:"yes"},alice.cookie)).statusCode,200);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM app_agreements").get().n,0);
  assert.equal((await request("POST",base+"/agreements",{proposalId:proposal.id,agreementDigest:"0x"+"f".repeat(64)},alice.cookie)).statusCode,409);
  const agreement=await agree(conversation,proposal);
  const response=await request("POST",base+"/reviews",{proposalId:proposal.id,agreementId:agreement.id},alice.cookie);
  assert.equal(response.statusCode,200,response.body);
});

test("revised proposals invalidate old agreement while durable event replay cannot restore or revoke newer terms",async t=>{
  const {store,create,agree,alice}=await setup(t),{conversation}=await create(),first=proposalFor(conversation.context);
  store.saveProposal(conversation.id,first,{line:1,index:0});const firstAgreement=await agree(conversation,first);
  const revised={...first,expiresAt:first.expiresAt+1};
  store.saveProposal(conversation.id,revised,{line:3,index:0});
  assert.throws(()=>store.agreement(firstAgreement.id,alice.profile.id,conversation.id),error=>error.code==="AGREEMENT_EXPIRED");
  const nextAgreement=await agree(conversation,revised);
  store.saveProposal(conversation.id,first,{line:1,index:0});
  assert.equal(store.agreement(nextAgreement.id,alice.profile.id,conversation.id).termsHash,proposalDigest(revised));
  assert.equal(store.proposal(conversation.id,first.id).expiresAt,revised.expiresAt);
});

test("new instructions and user revocation invalidate prepared reviews, while a bound approval message preserves agreement",async t=>{
  const {request,store,alice,create,agree}=await setup(t),{conversation}=await create(),proposal=proposalFor(conversation.context),base="/api/conversations/"+conversation.id;
  store.saveProposal(conversation.id,proposal);const agreement=await agree(conversation,proposal);
  const review=(await request("POST",base+"/reviews",{proposalId:proposal.id,agreementId:agreement.id},alice.cookie)).json().review;
  assert.equal((await request("POST",base+"/messages",{id:randomUUID(),text:"I agree to this displayed proposal",agreementId:agreement.id},alice.cookie)).statusCode,200);
  assert.equal((await request("POST","/api/reviews/"+review.id+"/validate",{},alice.cookie)).statusCode,200);
  assert.equal((await request("POST",base+"/messages",{id:randomUUID(),text:"Change the percentages"},alice.cookie)).statusCode,200);
  assert.equal((await request("POST","/api/reviews/"+review.id+"/validate",{},alice.cookie)).statusCode,409);
  const next=await agree(conversation,proposal);
  assert.equal((await request("POST",base+"/agreements/"+next.id+"/revoke",{},alice.cookie)).statusCode,200);
  assert.throws(()=>store.agreement(next.id,alice.profile.id,conversation.id),error=>error.code==="AGREEMENT_EXPIRED");
});

test("a foreign or stale agreement is rejected before any upstream message attempt",async t=>{
  const {request,alice,calls,create}=await setup(t),{conversation}=await create();
  const response=await request("POST","/api/conversations/"+conversation.id+"/messages",{id:randomUUID(),text:"Confirm",agreementId:randomUUID()},alice.cookie);
  assert.equal(response.statusCode,404);assert.equal(calls.send,0);
});

test("user intent can change in the same conversation and prior agreement cannot authorize it",async t=>{
  const {request,store,alice,create,agree}=await setup(t),{conversation}=await create(),proposal=proposalFor(conversation.context),base="/api/conversations/"+conversation.id;
  store.saveProposal(conversation.id,proposal);const agreement=await agree(conversation,proposal);
  const response=await request("POST",base+"/intent",{mode:"rebalance",budgetUsdc:"0",style:"volatile"},alice.cookie);
  assert.equal(response.statusCode,200,response.body);assert.equal(response.json().conversation.id,conversation.id);
  assert.equal(response.json().conversation.context.mode,"rebalance");assert.equal(response.json().conversation.context.style,"volatile");
  assert.equal(store.db.prepare("SELECT session_id FROM app_conversations WHERE id=?").get(conversation.id).session_id,"wrun_1");
  assert.throws(()=>store.agreement(agreement.id,alice.profile.id,conversation.id),error=>error.code==="AGREEMENT_EXPIRED");
});

test("usage and pause reporting exposes observed counters, never fabricated credits or private continuation metadata",async t=>{
  const {store,create}=await setup(t),{conversation}=await create();
  const usage=projectEvent(store,conversation,event("usage.recorded",{kind:"model",usage:{inputTokens:900,outputTokens:60,cacheReadTokens:200,cacheWriteTokens:0,providerSecret:"private"}},0));
  assert.equal(usage.type,"model_usage");assert.equal(usage.usage.costUsd,null);assert.equal(usage.billingCreditBalance,false);
  assert.ok(!JSON.stringify(usage).includes("providerSecret"));
  const pause=projectEvent(store,conversation,event("interaction.opened",{interactionId:"private-interaction",request:{kind:"budget",prompt:"private internal prompt",link:{url:"https://private.invalid"}}},1));
  assert.equal(pause.type,"usage_limit");assert.equal(pause.state,"paused");
  assert.ok(!JSON.stringify(pause).includes("private"));
  assert.equal(projectEvent(store,conversation,event("turn.paused",{awaiting:[{interactionId:"private"}]},2)).type,"turn_paused");
  assert.equal(projectEvent(store,conversation,event("turn.settled",{outcome:"failed",error:{message:"private-provider-key"}},3)).outcome,"failed");
  assert.equal(projectEvent(store,conversation,event("turn.settled",{outcome:"cancelled"},4)).outcome,"cancelled");
  assert.equal(projectEvent(store,conversation,event("usage.recorded",{kind:"model",usage:{inputTokens:-1}},5)),null);
});
