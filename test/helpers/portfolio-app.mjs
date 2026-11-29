import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {AppStore} from "../../backend/app/store.mjs";
import {buildApp} from "../../backend/app/server.mjs";
import {PortfolioService,internalGrant} from "../../backend/app/portfolio.mjs";

export async function verifyPortfolioApplication(t,{provider,thesis,cash,oldOwner,bootstrapAssets}){
  const newOwner=await provider.getSigner(2),store=new AppStore(":memory:"),portfolio=new PortfolioService(thesis,{bootstrapAssets});
  const origin="http://127.0.0.1:3000";
  const identityVerifier={appId:"isolated-evm",appClientId:"root",verify:async token=>({
    userId:token,walletId:"wallet-"+token,address:token==="new"?newOwner.address:oldOwner.address,sid:"sid-"+token,expiresAt:Date.now()+3600000
  })};
  const agent={create:async()=>"wrun_isolated_fixture",send:async()=>({accepted:true,deliveryId:"test-delivery"}),
    cancel:async()=>({cancellationRequested:true}),
    read:async(conversation,cursor,consume)=>{
      const saved=await thesis.propose({thesis:"Synthetic agent-to-account integration",
        allocations:bootstrapAssets.map((assetId,i)=>({assetId,weightBps:2000,rationale:"Isolated test classification",evidenceIds:["e"+i]}))},internalGrant(conversation.context));
      const events=[{type:"call.requested",data:{callId:"call-proposal",capability:{kind:"tool",name:"propose_basket"}}},
        {type:"call.settled",data:{callId:"call-proposal",outcome:"completed",output:saved}}];
      for(let i=cursor;i<events.length;i++)await consume({...events[i],meta:{position:{line:i,index:0},endOfLine:true}});
      return events.length;
    }};
  const app=await buildApp({store,identityVerifier,portfolio,agent,origin,allowLocalPreview:true});
  t.after(async()=>{await app.close();store.close();});
  const request=(method,url,payload,cookie)=>app.inject({method,url,payload,headers:{origin,...(cookie?{cookie}:{})}});
  const login=async token=>{
    const response=await app.inject({method:"POST",url:"/api/auth/session",payload:{},headers:{origin,authorization:"Bearer "+token}});
    assert.equal(response.statusCode,200,response.body);return {cookie:response.headers["set-cookie"].split(";")[0],profile:response.json().profile};
  };
  const account=await login("new"),outsider=await login("old");
  const success=async(method,url,body)=>{
    const response=await request(method,url,body,account.cookie);assert.equal(response.statusCode,200,response.body);return response.json();
  };
  const validate=async review=>{const result=await success("POST","/api/reviews/"+review.id+"/validate",{});assert.equal(result.valid,true);assert.deepEqual(result.transaction,review.payload.transaction);};
  const submit=async review=>{
    const {gas,...call}=review.payload.transaction,transaction=await newOwner.sendTransaction({...call,gasLimit:gas});
    await transaction.wait();
    const tracked=await success("POST","/api/transactions",{reviewId:review.id,hash:transaction.hash});
    assert.equal(tracked.status,"included");await provider.send("evm_mine",[]);
    const confirmed=await success("GET","/api/transactions/"+transaction.hash);assert.equal(confirmed.status,"confirmed");
    return {hash:transaction.hash,...confirmed};
  };
  const snapshot=await provider.send("evm_snapshot",[]);
  const setup=(await success("POST","/api/vaults/prepare",{})).review;
  assert.equal(setup.kind,"create_vault");assert.equal(setup.payload.assets.length,5);assert.equal(setup.payload.transaction.value,"0x0");
  assert.equal((await request("GET","/api/reviews/"+setup.id,undefined,outsider.cookie)).statusCode,404);
  await validate(setup);
  const creation=await submit(setup),vault=creation.vault;
  assert.ok(vault);assert.equal((await success("GET","/api/vaults")).vaults[0],vault);
  assert.equal((await success("GET","/api/portfolio")).selectedVault,vault);
  assert.equal((await request("POST","/api/me/vault",{vault},outsider.cookie)).statusCode,403);
  const empty=(await success("GET","/api/portfolio")).portfolio;
  assert.equal(empty.positions.length,6);assert.equal(empty.invested,false);assert.ok(empty.positions.every(row=>row.amount==="0"));
  await(await cash.mint(newOwner.address,1000n)).wait();
  const input={id:randomUUID(),vault,mode:"deposit",style:"safe",budgetUsdc:"1000",slippageBps:50};
  const conversation=(await success("POST","/api/conversations",input)).conversation;
  const universe=(await success("GET","/api/conversations/"+conversation.id+"/research")).universe;
  assert.equal(universe.assets.length,5);assert.ok(universe.assets.every(asset=>asset.evidence.length===1));
  const events=(await success("GET","/api/conversations/"+conversation.id+"/events")).events,proposal=events.find(value=>value.type==="proposal").proposal;
  assert.equal(proposal.budgetUsdc,"1000");
  const approval=(await success("POST","/api/conversations/"+conversation.id+"/reviews",{proposalId:proposal.id})).review;
  assert.equal(approval.kind,"approve");
  assert.equal(approval.payload.transaction.to,cash.target);await validate(approval);
  const approved=await submit(approval);
  assert.equal(await cash.allowance(newOwner.address,vault),1000n);
  assert.equal((await request("POST","/api/reviews/"+approval.id+"/validate",{},account.cookie)).statusCode,409);
  const execution=(await success("POST","/api/reviews/"+approval.id+"/refresh",{})).review;
  assert.equal(execution.kind,"execute");assert.notEqual(execution.id,approval.id);assert.equal(execution.payload.orders.length,5);
  await validate(execution);
  assert.equal((await request("POST","/api/transactions",{reviewId:execution.id,hash:approved.hash},account.cookie)).statusCode,409);
  const done=await submit(execution);assert.equal(done.confirmationPolicy,"two_Base_L2_blocks_not_Ethereum_finality");
  const usedReview=await request("POST","/api/reviews/"+execution.id+"/validate",{},account.cookie);
  assert.equal(usedReview.statusCode,409);assert.equal(usedReview.json().error.code,"REVIEW_STALE");
  const usedIntent=await request("POST","/api/reviews/"+execution.id+"/refresh",{},account.cookie);
  assert.equal(usedIntent.statusCode,409);assert.equal(usedIntent.json().error.code,"INTENT_STALE");
  // Intentionally replay a consumed vault nonce only on the isolated chain to verify failed receipts.
  const {gas:failedGas,...failedCall}=execution.payload.transaction;
  const failed=await newOwner.sendTransaction({...failedCall,gasLimit:failedGas});
  await assert.rejects(failed.wait(),error=>error.receipt?.status===0);
  const failedReceipt=await success("POST","/api/transactions",{reviewId:execution.id,hash:failed.hash});
  assert.equal(failedReceipt.status,"reverted");
  assert.equal(await cash.balanceOf(newOwner.address),0n);
  const funded=(await success("GET","/api/portfolio")).portfolio;
  assert.equal(funded.invested,true);assert.equal(funded.nonce,"1");
  assert.ok(funded.positions.filter(row=>!row.settlementCash).every(row=>BigInt(row.amount)>0n));
  const publicHoldings=await request("GET","/api/profiles/"+account.profile.handle+"/portfolio");
  assert.equal(publicHoldings.statusCode,200);assert.ok(!publicHoldings.body.includes("budgetUsdc"));assert.ok(!publicHoldings.body.includes("proposalId"));
  await success("PATCH","/api/me",{handle:account.profile.handle,displayName:"Private fixture",bio:"",theme:"mint",isPublic:false});
  assert.equal((await request("GET","/api/profiles/"+account.profile.handle+"/portfolio")).statusCode,404);
  await provider.send("evm_revert",[snapshot]);
  const reorg=await success("GET","/api/transactions/"+creation.hash);assert.equal(reorg.status,"reorged");
  assert.equal((await success("GET","/api/portfolio")).selectedVault,null);
}
