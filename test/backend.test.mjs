import {test} from "node:test";
import assert from "node:assert/strict";
import {getAddress} from "ethers";
import {configSchema, splitBudget} from "../backend/schema.mjs";
import {ExecutionPlanner} from "../backend/planner.mjs";
import {ExecutionError} from "../backend/errors.mjs";
import {buildServer} from "../backend/server.mjs";
import {vaultInterface, tokenInterface} from "../backend/routes.mjs";
import {BaseRpcChain} from "../backend/chain.mjs";

const address = n => getAddress(`0x${n.toString(16).padStart(40,"0")}`);
const hash = `0x${"11".repeat(32)}`;
const deployment = n => ({address: address(n), codeHash: hash});
const token = "test-service-token-with-more-than-32-bytes";
const auth = {authorization: `Bearer ${token}`};
function fixture() {
  const assets = [{id:"USDC",address:address(1)},{id:"WETH",address:"0x4200000000000000000000000000000000000006"}, ...[2,3,4,5].map(n=>({id:`asset${n}`,address:address(n)}))];
  const config = configSchema.parse({chainId:8453, registry:deployment(20),factory:deployment(21),usdc:address(1),feeRecipient:address(40),assets,
    adapters:[{id:"dex",kind:"classic",deployment:deployment(22),router:deployment(23),factory:deployment(24)},
      {id:"cheap",kind:"classic",deployment:deployment(25),router:deployment(26),factory:deployment(24)}],
    routes:[...assets.slice(1).map(a=>({id:`buy-${a.id}`,adapterId:"dex",tokens:["USDC",a.id],stable:[false]})),
      {id:"alternative",adapterId:"cheap",tokens:["USDC","WETH"],stable:[false]},
      {id:"gas",adapterId:"dex",tokens:["WETH","USDC"],stable:[false]}],gasRouteId:"gas"});
  let simulations=0;
  const chain = {
    async snapshot(){return {number:100,hash,timestamp:1000,maxFeePerGas:2n,maxPriorityFeePerGas:1n};},
    async validateVault(){return {nonce:0n,currentTokens:assets.slice(1).map(a=>a.address),balances:new Map(assets.map(a=>[a.address.toLowerCase(),0n])),approvalRequired:false};},
    async quote(route,amount){return route.id === "gas" ? 1000000000000000n : route.id === "alternative" ? 199n : 200n;},
    async simulate(intent,data){simulations++;const decoded=vaultInterface.decodeFunctionData("execute",data);
      const cheap=decoded[3][0].adapter===address(25);const totalFee=cheap?1n:100n;
      return {estimate:100000n,gasLimit:130000n,l1Fee:0n,operatorFee:0n,totalFee};},
    async assertFresh(){return 10n**18n;},
  };
  const request={owner:address(30),vault:address(31),style:"safe",budgetUsdc:"1000",allocations:assets.slice(1).map(a=>({assetId:a.id,weightBps:2000}))};
  return {config,chain,request,assets,planner:new ExecutionPlanner(config,chain),simulations:()=>simulations};
}

test("allocation arithmetic preserves every USDC unit and rejects duplicate, invalid, and dust budgets",()=>{
  const {request}=fixture(); const allocations=request.allocations.map((a,i)=>({...a,weightBps:[3333,2222,2222,1111,1112][i]}));
  for(const budget of [10n,11n,100000001n,(1n<<128n)-1n]) {
    const result=splitBudget(budget,allocations);assert.equal(result.reduce((sum,a)=>sum+BigInt(a.amount),0n),budget);assert.ok(result.every(a=>BigInt(a.amount)>0n));
  }
  assert.throws(()=>splitBudget(1n,allocations));assert.throws(()=>splitBudget(100n,allocations.map(a=>({...a,assetId:"same"}))));
  assert.throws(()=>splitBudget(100n,allocations.map(a=>({...a,weightBps:1}))));
});

test("full-plan scoring can prefer lower gross output when the simulated fee is lower",async()=>{
  const f=fixture(),result=await f.planner.prepareBasket(f.request);
  assert.equal(result.status,"ready");assert.equal(result.orders[0].routeId,"alternative");assert.equal(result.transaction.chainId,"0x2105");
  assert.equal(result.routeSearch.globallyOptimal,false);assert.equal(f.simulations(),2);
  const call=vaultInterface.decodeFunctionData("execute",result.transaction.data);
  assert.equal(call[0].length,5);assert.equal(call[2],1000n);assert.equal(call[3].length,5);assert.equal(call[4],0n);assert.equal(call[5],1090n);
  assert.ok(call[3].every(trade=>trade.minAmountOut>0n));
  assert.equal(result.id,(await f.planner.prepareBasket(f.request)).id);
});

test("approval gating returns exact spender and amount without executable vault calldata or simulation",async()=>{
  const f=fixture();const validate=f.chain.validateVault;
  f.chain.validateVault=async(...args)=>({...await validate(...args),approvalRequired:true});
  const result=await f.planner.prepareBasket(f.request);
  assert.equal(result.status,"approval_required");assert.equal(result.transaction,undefined);assert.equal(f.simulations(),0);
  assert.equal(result.approval.chainId,"0x2105");assert.equal(result.approval.to,f.config.usdc);
  const approval=tokenInterface.decodeFunctionData("approve",result.approval.data);assert.equal(approval[0],f.request.vault);assert.equal(approval[1],1000n);
});

test("inclusive buy quotes use net DEX input while authorization and USDC approval retain the gross budget",async()=>{
  const f=fixture(),quote=f.chain.quote;
  f.chain.quote=async(route,amount,...rest)=>{
    if(route.id!=="gas")assert.equal(amount,19900000n);
    return quote(route,amount,...rest);
  };
  const plan=await f.planner.prepareBasket({...f.request,budgetUsdc:"100000000"});
  const decoded=vaultInterface.decodeFunctionData("execute",plan.transaction.data);
  assert.equal(decoded[2],100000000n);assert.ok(decoded[3].every(order=>order.amountIn===20000000n));
  assert.equal(plan.tradingFees.buyFeeUsdc,"500000");assert.equal(plan.tradingFees.investedUsdc,"99500000");
  assert.ok(plan.orders.every(order=>order.swapAmountIn==="19900000"&&order.tradingFeeUsdc==="100000"));
  assert.equal(plan.tradingFees.policy.recipient,f.config.feeRecipient);
});

test("sell quotes and funding floors subtract the USDC fee before funding a replacement purchase",async()=>{
  const f=fixture(),validate=f.chain.validateVault;
  f.chain.validateVault=async(...args)=>{const state=await validate(...args);state.balances.set(f.assets[1].address.toLowerCase(),100n);return state;};
  const original=f.chain.quote;
  f.chain.quote=async(route,...args)=>route.id==="gas"?100000000n:original(route,...args);
  const request={owner:f.request.owner,vault:f.request.vault,style:"safe",depositUsdc:"0",targetAssets:f.request.allocations.map(a=>a.assetId),
    orders:[{tokenIn:"WETH",tokenOut:"USDC",amountIn:"100",minAmountOut:"99500000"},{tokenIn:"USDC",tokenOut:"asset2",amountIn:"99500000"}]};
  const plan=await f.planner.prepare(request);
  assert.equal(plan.orders[0].grossQuotedAmountOut,"100000000");assert.equal(plan.orders[0].quotedAmountOut,"99500000");
  assert.equal(plan.orders[1].swapAmountIn,"99002500");assert.equal(plan.tradingFees.totalQuotedFeeUsdc,"997500");
  await assert.rejects(f.planner.prepare({...request,orders:[request.orders[0],{...request.orders[1],amountIn:"100000000"}]}),{code:"SIMULATION_FAILED"});
});

test("a cash-only exit needs no DEX quote and reports no invented USDC gas conversion",async()=>{
  const f=fixture(),validate=f.chain.validateVault;
  f.chain.validateVault=async(...args)=>{const state=await validate(...args);state.balances.set(f.config.usdc.toLowerCase(),123n);return state;};
  f.chain.quote=async()=>{throw Error("Cash-only exit must not depend on a DEX");};
  f.chain.simulate=async(intent,data)=>{assert.equal(vaultInterface.decodeFunctionData("liquidate",data)[0].length,0);return {estimate:100000n,gasLimit:130000n,l1Fee:0n,operatorFee:0n,totalFee:100n};};
  const plan=await f.planner.prepare({action:"liquidate",owner:f.request.owner,vault:f.request.vault,style:"safe",targetAssets:f.request.allocations.map(row=>row.assetId),depositUsdc:"0",orders:[]});
  assert.equal(plan.action,"liquidate");assert.equal(plan.liquidation.minimumUsdcReturned,"123");assert.equal(plan.liquidation.recipient,f.request.owner);
  assert.equal(plan.fees.referenceFeeUsdc,null);assert.equal(plan.tradingFees.totalQuotedFeeUsdc,"0");assert.equal(plan.routeSearch.feeConversion,"not_quoted");
});

test("strict proposal boundary rejects invented assets, extra calldata, excess slippage, and invalid weights",async()=>{
  const f=fixture();
  await assert.rejects(f.planner.prepareBasket({...f.request,calldata:"0x1234"}));
  await assert.rejects(f.planner.prepareBasket({...f.request,slippageBps:101}),{code:"SLIPPAGE_POLICY"});
  await assert.rejects(f.planner.prepareBasket({...f.request,allocations:f.request.allocations.map(a=>({...a,assetId:"invented"}))}),{code:"INVALID_ALLOCATION"});
  const allocations=structuredClone(f.request.allocations);allocations[0].assetId="invented";
  await assert.rejects(f.planner.prepareBasket({...f.request,allocations}),{code:"UNKNOWN_ASSET"});
});

test("registry rejection, unavailable routes, bytecode changes and full simulation failures fail closed",async()=>{
  for(const [stage,code] of [["validateVault","INVALID_BASKET"],["quote","DEPLOYMENT_MISMATCH"],["assertFresh","STALE_NONCE"]]) {
    const f=fixture();f.chain[stage]=async()=>{throw new ExecutionError(code,"Rejected");};
    await assert.rejects(f.planner.prepareBasket(f.request),{code});
  }
  const unavailable=fixture();unavailable.chain.quote=async()=>{throw Error("illiquid");};
  await assert.rejects(unavailable.planner.prepareBasket(unavailable.request),{code:"NO_ROUTE"});
  const failed=fixture();failed.chain.simulate=async()=>{throw Error("revert");};
  await assert.rejects(failed.planner.prepareBasket(failed.request),{code:"SIMULATION_FAILED"});
});

test("route failure falls back to another approved route, and ETH fees must be funded",async()=>{
  const f=fixture();const quote=f.chain.quote;
  f.chain.quote=async(route,...args)=>{if(route.id==="buy-WETH")throw Error("revert");return quote(route,...args);};
  assert.equal((await f.planner.prepareBasket(f.request)).orders[0].routeId,"alternative");
  f.chain.assertFresh=async()=>0n;await assert.rejects(f.planner.prepareBasket(f.request),{code:"INSUFFICIENT_GAS_BALANCE"});
});

test("rebalance funding uses minimum proceeds, never optimistic sale quotes",async()=>{
  const f=fixture();const validate=f.chain.validateVault;
  f.chain.validateVault=async(...args)=>{const state=await validate(...args);state.balances.set(f.assets[1].address.toLowerCase(),100n);return state;};
  await assert.rejects(f.planner.prepare({owner:f.request.owner,vault:f.request.vault,style:"safe",targetAssets:f.request.allocations.map(a=>a.assetId),depositUsdc:"0",
    orders:[{tokenIn:"WETH",tokenOut:"USDC",amountIn:"100"},{tokenIn:"USDC",tokenOut:"asset2",amountIn:"1000000000000000"}]}),{code:"SIMULATION_FAILED"});
  assert.equal(f.simulations(),0);
});

test("explicit agreed output floors survive quote refresh and a worse quote cannot lower them",async()=>{
  const f=fixture(),orders=f.request.allocations.map(row=>({tokenIn:"USDC",tokenOut:row.assetId,amountIn:"200",minAmountOut:"200"}));
  const request={owner:f.request.owner,vault:f.request.vault,style:"safe",depositUsdc:"1000",targetAssets:f.request.allocations.map(row=>row.assetId),orders};
  const plan=await f.planner.prepare(request),decoded=vaultInterface.decodeFunctionData("execute",plan.transaction.data);
  assert.ok(decoded[3].every(trade=>trade.minAmountOut===200n));
  const original=f.chain.quote;f.chain.quote=async(route,amount,...rest)=>route.id==="gas"?original(route,amount,...rest):199n;
  await assert.rejects(f.planner.prepare(request),error=>error.code==="NO_ROUTE");
});

test("freshness boundary rejects reorgs, expiration, fee jumps and changed execution state",async()=>{
  const f=fixture();
  for(const code of ["CHAIN_REORG","QUOTE_EXPIRED","STALE_NONCE","FEE_CHANGED","STATE_CHANGED"]){
    const latest={number:"0x64",timestamp:"0x3e8",hash,baseFeePerGas:"0x1"};
    const provider={async send(method,args){
      if(method==="eth_getBlockByNumber")return args[0]==="latest"?{...latest,number:code==="QUOTE_EXPIRED"?"0x100":latest.number,baseFeePerGas:code==="FEE_CHANGED"?"0x100":latest.baseFeePerGas}:{...latest,hash:code==="CHAIN_REORG"?`0x${"22".repeat(32)}`:hash};
      if(method==="eth_call"){
        const selector=args[0].data.slice(0,10);
        if(selector===vaultInterface.getFunction("nonce").selector)return vaultInterface.encodeFunctionResult("nonce",[code==="STALE_NONCE"?1n:0n]);
        if(selector===vaultInterface.getFunction("closed").selector)return vaultInterface.encodeFunctionResult("closed",[false]);
        if(selector===vaultInterface.getFunction("execute").selector)throw Error("revert");
        return `0x${"0".repeat(64)}`;
      }
      throw Error(method);
    }};
    const chain=new BaseRpcChain(provider,f.config,f.planner.catalog);
    await assert.rejects(chain.assertFresh({number:100,tag:"0x64",hash,maxFeePerGas:2n,maxPriorityFeePerGas:1n},1090n,f.request,0n,vaultInterface.encodeFunctionData("execute",[f.assets.slice(1).map(a=>a.address),0,0,[],0,1090])),{code});
  }
});

test("private API rejects missing auth, extra fields and oversized bodies without leaking RPC secrets",async t=>{
  const f=fixture(),app=buildServer({planner:f.planner,serviceToken:token});t.after(()=>app.close());
  assert.equal((await app.inject({method:"GET",url:"/healthz"})).statusCode,200);
  assert.equal((await app.inject({method:"POST",url:"/v1/baskets/prepare",payload:f.request})).statusCode,401);
  assert.equal((await app.inject({method:"POST",url:"/v1/baskets/prepare",headers:auth,payload:{...f.request,key:"forbidden"}})).statusCode,400);
  assert.equal((await app.inject({method:"POST",url:"/v1/baskets/prepare",headers:auth,payload:{large:"x".repeat(33000)}})).statusCode,413);
  const good=await app.inject({method:"POST",url:"/v1/baskets/prepare",headers:auth,payload:f.request});assert.equal(good.statusCode,200);assert.equal(good.headers["cache-control"],"no-store");
  f.chain.snapshot=async()=>{throw Error("https://rpc.invalid/private-provider-key");};
  const failure=await app.inject({method:"POST",url:"/v1/baskets/prepare",headers:auth,payload:f.request});
  assert.equal(failure.statusCode,503);assert.ok(!failure.body.includes("private-provider-key"));
});

test("timed-out RPC work retains capacity until it actually settles",async t=>{
  let release;const pending=new Promise(resolve=>{release=resolve;});
  const app=buildServer({planner:{prepare:()=>pending},serviceToken:token,maxConcurrent:1,timeoutMs:15});t.after(()=>app.close());
  const call=()=>app.inject({method:"POST",url:"/v1/plans/prepare",headers:auth,payload:{}});
  assert.equal((await call()).statusCode,504);assert.equal((await call()).statusCode,429);
  release({status:"done"});await pending;await new Promise(resolve=>setImmediate(resolve));
  assert.equal((await call()).statusCode,200);
});
