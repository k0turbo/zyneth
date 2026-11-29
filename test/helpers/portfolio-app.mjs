import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {AppStore} from "../../backend/app/store.mjs";
import {buildApp} from "../../backend/app/server.mjs";
import {PortfolioService,internalGrant} from "../../backend/app/portfolio.mjs";
import {fingerprint} from "../../backend/thesis/policy.mjs";
import {vaultInterface} from "../../backend/routes.mjs";

export async function verifyPortfolioApplication(t,{provider,thesis,cash,registry,oldOwner,bootstrapAssets:assetIds}){
  const newOwner=await provider.getSigner(2),store=new AppStore(":memory:"),portfolio=new PortfolioService(thesis),history=new Map();
  const origin="http://127.0.0.1:3000";
  const identityVerifier={appId:"isolated-evm",appClientId:"root",verify:async token=>({
    userId:token,walletId:"wallet-"+token,address:token==="new"?newOwner.address:oldOwner.address,sid:"sid-"+token,expiresAt:Date.now()+3600000
  })};
  const agent={create:async()=>"wrun_isolated_fixture",send:async()=>({accepted:true,deliveryId:"test-delivery"}),cancel:async()=>({cancellationRequested:true}),
    read:async(conversation,cursor,consume)=>{
      let record=history.get(conversation.id);
      if(!record){record={context:null,events:[]};history.set(conversation.id,record);}
      const contextHash=fingerprint(conversation.context);
      if(record.context!==contextHash){
        const action=conversation.context.vault===null?"create_vault":["rebalance","liquidate"].includes(conversation.context.mode)?conversation.context.mode:"deposit";
        const exitOrders=action==="liquidate"?(await thesis.portfolio(internalGrant(conversation.context))).positions.filter(row=>!row.settlementCash&&BigInt(row.amount)>0n)
          .map(row=>({tokenIn:row.assetId,tokenOut:"USDC",amountIn:row.amount,minAmountOut:"99"})):null;
        const saved=await thesis.propose({action,thesis:"Synthetic user instruction for "+action,executionExplanation:"Explicit synthetic trades for user review",
          execution:action==="create_vault"?null:{slippageBps:50,orders:action==="liquidate"?exitOrders:action==="rebalance"?[
            {tokenIn:assetIds[0],tokenOut:"USDC",amountIn:"10",minAmountOut:"99"},{tokenIn:"USDC",tokenOut:assetIds[1],amountIn:"99",minAmountOut:"99"}
          ]:null},
          allocations:action==="liquidate"?[]:assetIds.map((assetId,i)=>({assetId,weightBps:action==="rebalance"?[1000,3000,2000,2000,2000][i]:2000,rationale:"Synthetic fixture",evidenceIds:["e"+i]}))
        },internalGrant(conversation.context));
        const callId="call-"+record.events.length;
        record.events.push({type:"call.requested",data:{callId,capability:{kind:"tool",name:"propose_basket"}}},
          {type:"call.settled",data:{callId,outcome:"completed",output:saved}});
        record.context=contextHash;
      }
      for(let i=cursor;i<record.events.length;i++)await consume({...record.events[i],meta:{position:{line:i,index:0},endOfLine:true}});
      return record.events.length;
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
    const {gas,...call}=review.payload.transaction,transaction=await newOwner.sendTransaction({...call,gasLimit:gas});await transaction.wait();
    const tracked=await success("POST","/api/transactions",{reviewId:review.id,hash:transaction.hash});
    assert.equal(tracked.status,"included");await provider.send("evm_mine",[]);
    const confirmed=await success("GET","/api/transactions/"+transaction.hash);assert.equal(confirmed.status,"confirmed");
    return {hash:transaction.hash,...confirmed};
  };
  const proposeAndAgree=async conversation=>{
    const events=(await success("GET","/api/conversations/"+conversation.id+"/events")).events;
    const proposal=events.filter(value=>value.type==="proposal").at(-1).proposal;
    const agreement=(await success("POST","/api/conversations/"+conversation.id+"/agreements",{proposalId:proposal.id,agreementDigest:proposal.agreementDigest})).agreement;
    return {proposal,agreement};
  };
  const reviewFor=async(conversation,proposal,agreement)=>(await success("POST","/api/conversations/"+conversation.id+"/reviews",{proposalId:proposal.id,agreementId:agreement.id})).review;
  const snapshot=await provider.send("evm_snapshot",[]);
  const conversation=(await success("POST","/api/conversations",{id:randomUUID(),vault:null,mode:"deposit",style:"safe",budgetUsdc:"1000"})).conversation;
  assert.equal(conversation.context.vault,null);
  assert.deepEqual((await portfolio.thesis.portfolio(internalGrant(conversation.context))).positions,[]);
  const initial=await proposeAndAgree(conversation);
  assert.equal(initial.proposal.action,"create_vault");
  const setup=(await success("POST","/api/vaults/prepare",{conversationId:conversation.id,proposalId:initial.proposal.id,agreementId:initial.agreement.id})).review;
  assert.equal(setup.kind,"create_vault");assert.equal(setup.payload.assets.length,5);
  assert.equal((await request("GET","/api/reviews/"+setup.id,undefined,outsider.cookie)).statusCode,404);
  await validate(setup);const creation=await submit(setup),vault=creation.vault;
  assert.ok(vault);assert.equal((await success("GET","/api/portfolio")).selectedVault,vault);
  assert.equal(store.conversation(conversation.id,account.profile.id).context.vault,vault);
  assert.equal((await request("POST","/api/me/vault",{vault},outsider.cookie)).statusCode,403);
  const empty=(await success("GET","/api/portfolio")).portfolio;
  assert.equal(empty.positions.length,6);assert.equal(empty.invested,false);assert.ok(empty.positions.every(row=>row.amount==="0"));
  await(await cash.mint(newOwner.address,1000n)).wait();
  const rebound=store.conversation(conversation.id,account.profile.id);
  const universe=(await success("GET","/api/conversations/"+conversation.id+"/research")).universe;assert.equal(universe.assets.length,5);
  const deposit=await proposeAndAgree(rebound),approval=await reviewFor(rebound,deposit.proposal,deposit.agreement);
  assert.equal(approval.kind,"approve");assert.equal(approval.payload.transaction.to,cash.target);await validate(approval);
  const approved=await submit(approval);assert.equal(await cash.allowance(newOwner.address,vault),1000n);
  assert.equal((await request("POST","/api/reviews/"+approval.id+"/validate",{},account.cookie)).statusCode,409);
  const execution=(await success("POST","/api/reviews/"+approval.id+"/refresh",{})).review;
  assert.equal(execution.kind,"execute");assert.equal(execution.payload.orders.length,5);await validate(execution);
  assert.equal((await request("POST","/api/transactions",{reviewId:execution.id,hash:approved.hash},account.cookie)).statusCode,409);
  const done=await submit(execution);assert.equal(done.confirmationPolicy,"two_Base_L2_blocks_not_Ethereum_finality");
  const usedIntent=await request("POST","/api/reviews/"+execution.id+"/refresh",{},account.cookie);
  assert.equal(usedIntent.statusCode,409);assert.equal(usedIntent.json().error.code,"INTENT_STALE");
  const {gas:failedGas,...failedCall}=execution.payload.transaction,failed=await newOwner.sendTransaction({...failedCall,gasLimit:failedGas});
  await assert.rejects(failed.wait(),error=>error.receipt?.status===0);
  assert.equal((await success("POST","/api/transactions",{reviewId:execution.id,hash:failed.hash})).status,"reverted");
  assert.equal(await cash.balanceOf(newOwner.address),0n);
  const funded=(await success("GET","/api/portfolio")).portfolio;assert.equal(funded.invested,true);assert.equal(funded.nonce,"1");
  assert.ok(funded.positions.filter(row=>!row.settlementCash).every(row=>BigInt(row.amount)>0n));

  // The synthetic agent specifies the sales, buys and target percentages. The server does not choose a strategy.
  const rebalanceConversation=(await success("POST","/api/conversations/"+conversation.id+"/intent",{mode:"rebalance",style:"safe",budgetUsdc:"0"})).conversation;
  const rebalance=await proposeAndAgree(rebalanceConversation),trade=await reviewFor(rebalanceConversation,rebalance.proposal,rebalance.agreement);
  const decoded=vaultInterface.decodeFunctionData("execute",trade.payload.transaction.data);
  assert.equal(decoded[2],0n);assert.deepEqual(decoded[3].map(order=>order.amountIn),[10n,99n]);
  await validate(trade);await submit(trade);
  const after=(await success("GET","/api/portfolio")).portfolio;
  assert.equal(after.nonce,"2");assert.equal(after.positions[0].amount,"90");assert.equal(after.positions[1].amount,"200");
  for(let i=2;i<5;i++)assert.equal(after.positions[i].amount,"100","unrequested positions stay unchanged");
  const publicHoldings=await request("GET","/api/profiles/"+account.profile.handle+"/portfolio");
  assert.equal(publicHoldings.statusCode,200);assert.ok(!publicHoldings.body.includes("budgetUsdc"));assert.ok(!publicHoldings.body.includes("agreement"));
  await success("PATCH","/api/me",{handle:account.profile.handle,displayName:"Private fixture",bio:"",theme:"mint",isPublic:false});
  assert.equal((await request("GET","/api/profiles/"+account.profile.handle+"/portfolio")).statusCode,404);

  const liquidating=(await success("POST","/api/conversations/"+conversation.id+"/intent",{mode:"liquidate",style:"safe",budgetUsdc:"0"})).conversation;
  await(await registry.setAssetEnabled(thesis.catalog.assets.get(assetIds[0]).address,false)).wait();
  const originalResearch=thesis.research;thesis.research=async()=>{throw Error("Research deliberately unavailable for exit verification");};
  const exit=await proposeAndAgree(liquidating),exitReview=await reviewFor(liquidating,exit.proposal,exit.agreement);
  assert.equal(exitReview.kind,"liquidate");assert.equal(exitReview.payload.liquidation.recipient,newOwner.address);assert.equal(exitReview.payload.liquidation.closesVault,true);
  assert.equal(exitReview.payload.depositUsdc,"0");assert.equal(exitReview.payload.orders.length,5);await validate(exitReview);
  const closed=await submit(exitReview);assert.equal(closed.liquidation.usdcReturned,"499");
  assert.equal(await cash.balanceOf(newOwner.address),499n);
  thesis.research=originalResearch;
  const exited=(await success("GET","/api/portfolio")).portfolio;assert.equal(exited.closed,true);assert.equal(exited.nonce,"3");
  assert.ok(exited.positions.every(row=>row.amount==="0"));
  assert.equal((await request("POST","/api/reviews/"+exitReview.id+"/refresh",{},account.cookie)).statusCode,409);
  await provider.send("evm_revert",[snapshot]);
  assert.equal((await success("GET","/api/transactions/"+closed.hash)).status,"reorged");
  assert.equal((await success("GET","/api/transactions/"+creation.hash)).status,"reorged");
  assert.equal((await success("GET","/api/portfolio")).selectedVault,null);
}
