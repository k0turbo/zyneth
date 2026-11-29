import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {randomUUID} from "node:crypto";
import {AppStore} from "../backend/app/store.mjs";

const dayMs=86400000,now=()=>Math.floor(Date.now()/dayMs)*dayMs+3600000;
const identity={userId:"allowance-owner",address:"0x0000000000000000000000000000000000000011",walletId:"included-wallet"};
const account=(store,at)=>store.ensureProfile(identity,at);
function conversation(store,profile){const id=randomUUID();store.beginConversation(id,profile.id,{},"0");return id;}
function message(store,profile,cid,at){const id=randomUUID();store.claimMessage(cid,id,id);store.chargeMessage(profile.id,cid,id,at);store.settleMessage(cid,id,"accepted",{accepted:true});return id;}

test("100 daily included messages carry forward across idle days, sessions and persistent database restarts",async t=>{
  const directory=await mkdtemp(join(tmpdir(),"zyneth-allowance-")),filename=join(directory,"app.sqlite");
  let store=new AppStore(filename);t.after(async()=>{store.close();await rm(directory,{recursive:true,force:true});});
  const at=now(),profile=account(store,at),cid=conversation(store,profile);
  assert.equal(store.aiAllowance(profile.id,at).remainingMessages,100);
  for(let i=0;i<10;i++)message(store,profile,cid,at);
  assert.equal(store.aiAllowance(profile.id,at).remainingMessages,90);
  const renewal=store.aiAllowance(profile.id,at+dayMs);
  assert.equal(renewal.remainingMessages,190);assert.equal(renewal.nextGrantAt,new Date(Math.floor(at/dayMs)*dayMs+2*dayMs).toISOString());
  assert.equal(store.aiAllowance(profile.id,at+4*dayMs).remainingMessages,490);
  assert.equal(store.aiAllowance(profile.id,at+dayMs).remainingMessages,490,"clock rollback cannot grant twice");
  store.close();store=new AppStore(filename);
  assert.equal(store.aiAllowance(profile.id,at+4*dayMs).remainingMessages,490);
  const second=conversation(store,profile);for(let i=0;i<151;i++)message(store,profile,second,at+4*dayMs);
  assert.equal(store.aiAllowance(profile.id,at+4*dayMs).remainingMessages,339,"carried messages are spendable above 100 in a day and 50 in a conversation");
});

test("message reservations are idempotent and shared across conversations; exhaustion cannot create a negative balance",()=>{
  const store=new AppStore(":memory:"),at=now(),profile=account(store,at),cid=conversation(store,profile),other=conversation(store,profile);
  try{
    const id=randomUUID();store.claimMessage(cid,id,"hello");store.chargeMessage(profile.id,cid,id,at);store.chargeMessage(profile.id,cid,id,at);
    assert.equal(store.aiAllowance(profile.id,at).remainingMessages,99);
    store.releaseUnsentMessage(cid,id);store.releaseUnsentMessage(cid,id);
    assert.equal(store.aiAllowance(profile.id,at).remainingMessages,100,"definitely unsent reservation refunded exactly once");
    for(let i=0;i<100;i++)message(store,profile,i%2?cid:other,at);
    const last=randomUUID();store.claimMessage(cid,last,last);
    assert.throws(()=>store.chargeMessage(profile.id,cid,last,at),{code:"AI_ALLOWANCE_EXHAUSTED"});
    store.releaseUnsentMessage(cid,last);assert.equal(store.aiAllowance(profile.id,at).remainingMessages,0);
    assert.equal(store.aiAllowance(profile.id,at+dayMs).remainingMessages,100);
  }finally{store.close();}
});

test("foreign accounts cannot consume another account's reserved message allowance",()=>{
  const store=new AppStore(":memory:"),at=now(),profile=account(store,at);
  const outsider=store.ensureProfile({...identity,userId:"other",address:"0x0000000000000000000000000000000000000022",walletId:"other-wallet"},at);
  try{
    const cid=conversation(store,profile),id=randomUUID();store.claimMessage(cid,id,"private");
    assert.throws(()=>store.chargeMessage(outsider.id,cid,id,at),{code:"INVALID_MESSAGE"});
    assert.equal(store.aiAllowance(profile.id,at).remainingMessages,100);assert.equal(store.aiAllowance(outsider.id,at).remainingMessages,100);
  }finally{store.close();}
});

test("legacy daily usage migrates once, preserving today's consumption without inventing historical carryover",async t=>{
  const directory=await mkdtemp(join(tmpdir(),"zyneth-allowance-migration-")),filename=join(directory,"app.sqlite"),at=now();
  t.after(()=>rm(directory,{recursive:true,force:true}));
  let store=new AppStore(filename),profile=account(store,at);store.close();
  const legacy=new DatabaseSync(filename);legacy.exec("DROP TABLE app_ai_message_debits; DROP TABLE app_ai_allowances;");
  legacy.prepare("INSERT INTO app_model_usage VALUES(?,?,30)").run(profile.id,Math.floor(at/dayMs));legacy.close();
  store=new AppStore(filename);assert.equal(store.aiAllowance(profile.id,at).remainingMessages,70);store.close();
  store=new AppStore(filename);try{assert.equal(store.aiAllowance(profile.id,at).remainingMessages,70);assert.equal(store.aiAllowance(profile.id,at+dayMs).remainingMessages,170);}finally{store.close();}
});
