import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { JsonRpcProvider, Contract, ContractFactory, AbiCoder, MaxUint256, ZeroAddress, solidityPacked, keccak256 } from "ethers";
import { compile } from "../scripts/compile.mjs";
import { startAnvil } from "./helpers/anvil.mjs";

let compiled, anvil;
const coder = AbiCoder.defaultAbiCoder();
const poolType = "tuple(address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks)";
const classicType = "tuple(address from,address to,bool stable,address factory)[]";
const hopType = "tuple(address tokenOut,int24 tickSpacing)[]";

before(async () => { compiled = compile({includeTests:true}); anvil = await startAnvil(); });
after(() => anvil?.stop());
function artifact(name) { for(const group of Object.values(compiled)) if(group[name]) return group[name]; throw Error(name); }
async function deploy(name,signer,args=[]) { const a=artifact(name); const c=await new ContractFactory(a.abi,a.evm.bytecode.object,signer).deploy(...args); await c.waitForDeployment(); return c; }
async function tx(promise) { return (await promise).wait(); }
async function rejects(action,expected,interfaces=[]) {
  await assert.rejects(async()=>{const r=await action(); if(typeof r?.wait === "function")await r.wait();},error=>{
    if(!expected)return true;
    const raw=error.data??error.info?.error?.data; const data=typeof raw==="string"?raw:raw?.data??raw?.result;
    for(const iface of interfaces) {try{if(iface.parseError(data)?.name===expected)return true;}catch{}}
    assert.fail(`Expected ${expected}, received ${error.shortMessage??error.message}: ${data}`);
  });
}

async function fixture(t) {
  const provider=new JsonRpcProvider(anvil.url,undefined,{cacheTimeout:-1,batchMaxCount:1});
  t.after(()=>provider.destroy()); await provider.send("anvil_reset",[]);
  const admin=await provider.getSigner(0), user=await provider.getSigner(1), stranger=await provider.getSigner(2);
  const tokens=[];
  for(let i=0;i<6;i++)tokens.push(await deploy("MockERC20",admin,[`TOKEN${i}`]));
  const factory=await deploy("MockDexFactory",admin);
  const permit2=await deploy("MockPermit2",admin);
  const router=await deploy("MockDexRouter",admin,[factory.target,permit2.target]);
  const v2=await deploy("AerodromeV2Adapter",admin,[admin.address,router.target,factory.target]);
  const cl=await deploy("AerodromeSlipstreamAdapter",admin,[admin.address,router.target,factory.target]);
  const v4=await deploy("UniswapV4Adapter",admin,[admin.address,router.target,permit2.target,factory.target]);
  const deadline=BigInt((await provider.getBlock("latest")).timestamp)+86400n;
  const key=(a,b,hooks=ZeroAddress)=>({currency0:BigInt(a)<BigInt(b)?a:b,currency1:BigInt(a)<BigInt(b)?b:a,fee:3000,tickSpacing:60,hooks});
  const route=(a,b)=>({from:a,to:b,stable:false,factory:factory.target});
  const encodeV2=(routes,expiry=deadline)=>coder.encode(["uint256",classicType],[expiry,routes]);
  const encodeCL=(hops,expiry=deadline)=>coder.encode(["uint256",hopType],[expiry,hops]);
  const encodeV4=(pool,expiry=deadline,minPrice=0n,hookData="0x")=>coder.encode([poolType,"uint256","uint256","bytes"],[pool,expiry,minPrice,hookData]);
  async function allow(a,b) {
    await tx(factory.setPool(a,b,0,true)); await tx(factory.setPool(a,b,100,true));
    await tx(v2.setPoolAllowed(a,b,false,true)); await tx(cl.setPoolAllowed(a,b,100,true)); await tx(v4.setPoolAllowed(key(a,b),true));
  }
  await allow(tokens[0].target,tokens[1].target);
  for(const token of tokens) {await tx(token.mint(user.address,10n**24n)); await tx(token.mint(router.target,10n**24n));}
  for(const adapter of [v2,cl,v4])await tx(tokens[0].connect(user).approve(adapter.target,MaxUint256));
  const data=[encodeV2([route(tokens[0].target,tokens[1].target)]),encodeCL([{tokenOut:tokens[1].target,tickSpacing:100}]),encodeV4(key(tokens[0].target,tokens[1].target))];
  const adapters=[v2,cl,v4];
  const swap=(i,input=100n,min=100n,encoded=data[i],recipient=user.address)=>adapters[i].connect(user).swap(tokens[0].target,tokens[1].target,input,min,recipient,encoded);
  return {provider,admin,user,stranger,tokens,factory,permit2,router,v2,cl,v4,deadline,key,route,encodeV2,encodeCL,encodeV4,allow,data,adapters,swap};
}

test("all production adapters execute exact input and clear token and Permit2 approvals",async t=>{
  const f=await fixture(t);
  for(let i=0;i<3;i++) {
    const before=await f.tokens[1].balanceOf(f.user.address);
    await tx(f.swap(i));
    assert.equal(await f.tokens[1].balanceOf(f.user.address),before+100n);
    assert.equal(await f.tokens[0].balanceOf(f.adapters[i].target),0n);
    assert.equal(await f.tokens[1].balanceOf(f.adapters[i].target),0n);
    assert.equal(await f.tokens[0].allowance(f.adapters[i].target,f.router.target),0n);
    assert.equal(await f.tokens[0].allowance(f.adapters[i].target,f.permit2.target),0n);
  }
  const allowance=await f.permit2.allowance(f.v4.target,f.tokens[0].target,f.router.target);
  assert.equal(allowance.amount,0n); assert.ok(allowance.expiration<=BigInt((await f.provider.getBlock("latest")).timestamp));
});

test("typed v4 encoding fixes command/actions, preserves quote bounds, and derives direction",async t=>{
  const f=await fixture(t); const pool=f.key(f.tokens[0].target,f.tokens[1].target);
  const data=f.encodeV4(pool,f.deadline,10n**36n);
  await tx(f.swap(2,100n,100n,data));
  assert.equal(await f.router.lastCommands(),"0x10"); assert.equal(await f.router.lastActions(),"0x060c0f");
  assert.equal(await f.router.lastMinHopPrice(),10n**36n); assert.equal(await f.router.lastDeadline(),f.deadline);
  assert.equal(await f.router.lastZeroForOne(),pool.currency0===f.tokens[0].target);
  await tx(f.tokens[1].connect(f.user).approve(f.v4.target,100n));
  await tx(f.v4.connect(f.user).swap(f.tokens[1].target,f.tokens[0].target,100n,100n,f.user.address,data));
  assert.equal(await f.router.lastZeroForOne(),pool.currency0===f.tokens[1].target);
});

test("three-hop classic and Slipstream routes are contiguous and correctly encoded",async t=>{
  const f=await fixture(t); const a=f.tokens.map(x=>x.target);
  await f.allow(a[1],a[2]);await f.allow(a[2],a[3]);
  const classic=f.encodeV2([f.route(a[0],a[1]),f.route(a[1],a[2]),f.route(a[2],a[3])]);
  await tx(f.v2.connect(f.user).swap(a[0],a[3],100n,100n,f.user.address,classic));
  const hops=[{tokenOut:a[1],tickSpacing:100},{tokenOut:a[2],tickSpacing:100},{tokenOut:a[3],tickSpacing:100}];
  await tx(f.cl.connect(f.user).swap(a[0],a[3],100n,100n,f.user.address,f.encodeCL(hops)));
  assert.equal(await f.router.lastPath(),solidityPacked(["address","int24","address","int24","address","int24","address"],[a[0],100,a[1],100,a[2],100,a[3]]));
});

test("pool administration requires ownership and two-step transfer",async t=>{
  const f=await fixture(t); const a=f.tokens.map(x=>x.target);
  for(const [adapter,args] of [[f.v2,[a[0],a[1],false,false]],[f.cl,[a[0],a[1],100,false]],[f.v4,[f.key(a[0],a[1]),false]]]) {
    await rejects(()=>adapter.connect(f.stranger).setPoolAllowed(...args),"OwnableUnauthorizedAccount",[adapter.interface]);
    await rejects(()=>adapter.renounceOwnership(),"RenunciationDisabled",[adapter.interface]);
    await tx(adapter.transferOwnership(f.stranger.address));assert.equal(await adapter.owner(),f.admin.address);
    await tx(adapter.connect(f.stranger).acceptOwnership());assert.equal(await adapter.owner(),f.stranger.address);
  }
});

test("disabling a pool takes effect without changing router or token approvals",async t=>{
  const f=await fixture(t);const a=f.tokens.map(x=>x.target);
  await tx(f.v2.setPoolAllowed(a[0],a[1],false,false));await tx(f.cl.setPoolAllowed(a[0],a[1],100,false));await tx(f.v4.setPoolAllowed(f.key(a[0],a[1]),false));
  for(let i=0;i<3;i++)await rejects(()=>f.swap(i),"PoolNotAllowed",[f.adapters[i].interface]);
});

test("unknown factories, missing pools, and unreviewed pools are rejected",async t=>{
  const f=await fixture(t);const a=f.tokens.map(x=>x.target);
  await rejects(()=>f.v2.setPoolAllowed(a[0],a[2],false,true),"PoolNotFound",[f.v2.interface]);
  await rejects(()=>f.cl.setPoolAllowed(a[0],a[2],100,true),"PoolNotFound",[f.cl.interface]);
  const bad=f.route(a[0],a[1]);bad.factory=f.stranger.address;
  await rejects(()=>f.swap(0,100n,100n,f.encodeV2([bad])),"InvalidRoute",[f.v2.interface]);
  await rejects(()=>f.swap(2,100n,100n,f.encodeV4({...f.key(a[0],a[1]),fee:500})),"PoolNotAllowed",[f.v4.interface]);
});

test("classic routes reject gaps, loops, wrong endpoints, empty routes, and excessive hops",async t=>{
  const f=await fixture(t);const a=f.tokens.map(x=>x.target);
  const malformed=[[],[f.route(a[1],a[0])],[f.route(a[0],a[1]),f.route(a[2],a[3])],[f.route(a[0],a[1]),f.route(a[1],a[0])],Array(4).fill(f.route(a[0],a[1]))];
  for(const routes of malformed)await rejects(()=>f.swap(0,100n,100n,f.encodeV2(routes)),"InvalidRoute",[f.v2.interface]);
});

test("Slipstream rejects loops, wrong endpoints, zero spacing, and oversized paths",async t=>{
  const f=await fixture(t);const a=f.tokens.map(x=>x.target);
  const malformed=[[],[{tokenOut:a[0],tickSpacing:100}],[{tokenOut:a[1],tickSpacing:0}],Array(4).fill({tokenOut:a[1],tickSpacing:100})];
  for(const hops of malformed)await rejects(()=>f.swap(1,100n,100n,f.encodeCL(hops)),"InvalidRoute",[f.cl.interface]);
  await f.allow(a[0],a[2]);
  await rejects(()=>f.swap(1,100n,100n,f.encodeCL([{tokenOut:a[2],tickSpacing:100}])) ,"InvalidRoute",[f.cl.interface]);
});

test("v4 validates token ordering, ERC20 currencies, fees, spacing, and exact hook identity",async t=>{
  const f=await fixture(t);const base=f.key(f.tokens[0].target,f.tokens[1].target);
  for(const key of [{...base,currency0:ZeroAddress},{...base,currency0:base.currency1,currency1:base.currency0},{...base,fee:1000001},{...base,tickSpacing:0},{...base,tickSpacing:32768},{...base,fee:0x800000}]) {
    await rejects(()=>f.v4.setPoolAllowed(key,true),"InvalidRoute",[f.v4.interface]);
  }
  await rejects(()=>f.v4.setPoolAllowed({...base,hooks:f.stranger.address},true),"PoolNotFound",[f.v4.interface]);
  const hookKey={...base,hooks:f.factory.target}; await tx(f.v4.setPoolAllowed(hookKey,true));
  await tx(f.swap(2,100n,100n,f.encodeV4(hookKey,f.deadline,0n,"0x1234")));
  assert.equal(await f.router.lastHookData(),"0x1234");
  await rejects(()=>f.swap(2,100n,100n,f.encodeV4(base,f.deadline,0n,"0x1234")),"InvalidRoute",[f.v4.interface]);
  await rejects(()=>f.swap(2,100n,100n,f.encodeV4(hookKey,f.deadline,0n,`0x${"11".repeat(2049)}`)),"InvalidRoute",[f.v4.interface]);
});

test("v4 refuses a key unrelated to the requested token pair",async t=>{
  const f=await fixture(t);const key=f.key(f.tokens[0].target,f.tokens[2].target);await tx(f.v4.setPoolAllowed(key,true));
  await rejects(()=>f.swap(2,100n,100n,f.encodeV4(key)),"InvalidRoute",[f.v4.interface]);
});

test("all adapters bind recipients, validate deadlines, and reject malformed calldata",async t=>{
  const f=await fixture(t);const a=f.tokens.map(x=>x.target);
  const expired=[f.encodeV2([f.route(a[0],a[1])],1n),f.encodeCL([{tokenOut:a[1],tickSpacing:100}],1n),f.encodeV4(f.key(a[0],a[1]),1n)];
  for(let i=0;i<3;i++) {
    await rejects(()=>f.swap(i,100n,100n,f.data[i],f.stranger.address),"InvalidSwap",[f.adapters[i].interface]);
    await rejects(()=>f.swap(i,0n),"InvalidSwap",[f.adapters[i].interface]);
    await rejects(()=>f.swap(i,100n,0n),"InvalidSwap",[f.adapters[i].interface]);
    await rejects(()=>f.swap(i,100n,100n,expired[i]),"InvalidDeadline",[f.adapters[i].interface]);
    await rejects(()=>f.swap(i,100n,100n,"0xdeadbeef"));
  }
});

test("partial input spending, over-spending, insufficient output, and recipient diversion revert atomically",async t=>{
  const f=await fixture(t);
  for(let i=0;i<3;i++)for(const mode of [1,2,3,4,5]) {
    await tx(f.router.configure(mode,100n,"0x"));
    const before=await f.tokens[0].balanceOf(f.user.address);
    await rejects(()=>f.swap(i));
    assert.equal(await f.tokens[0].balanceOf(f.user.address),before);
    assert.equal(await f.tokens[0].allowance(f.adapters[i].target,f.router.target),0n);
    assert.equal(await f.tokens[0].allowance(f.adapters[i].target,f.permit2.target),0n);
    assert.equal((await f.permit2.allowance(f.v4.target,f.tokens[0].target,f.router.target)).amount,0n);
  }
});

test("preexisting input/output donations cannot be spent or counted as swap proceeds",async t=>{
  const f=await fixture(t);
  for(let i=0;i<3;i++) {
    await tx(f.tokens[0].mint(f.adapters[i].target,77n));await tx(f.tokens[1].mint(f.adapters[i].target,88n));
    await tx(f.swap(i));
    assert.equal(await f.tokens[0].balanceOf(f.adapters[i].target),77n);assert.equal(await f.tokens[1].balanceOf(f.adapters[i].target),88n);
    await tx(f.router.configure(3,100n,"0x"));await rejects(()=>f.swap(i),"InsufficientOutput",[f.adapters[i].interface]);
    await tx(f.router.configure(0,100n,"0x"));
  }
});

test("fee-charging inputs and outputs cannot bypass full receipt or net minimum checks",async t=>{
  const f=await fixture(t);
  await tx(f.tokens[0].setFee(100));
  for(let i=0;i<3;i++)await rejects(()=>f.swap(i),"UnexpectedBalance",[f.adapters[i].interface]);
  await tx(f.tokens[0].setFee(0));await tx(f.tokens[1].setFee(100));
  for(let i=0;i<3;i++)await rejects(()=>f.swap(i),"InsufficientOutput",[f.adapters[i].interface]);
});

test("reentrant router callbacks cannot spend adapter approvals",async t=>{
  const f=await fixture(t);
  for(let i=0;i<3;i++) {
    const callback=f.adapters[i].interface.encodeFunctionData("swap",[f.tokens[0].target,f.tokens[1].target,100n,100n,f.router.target,f.data[i]]);
    await tx(f.router.configure(6,100n,callback));await tx(f.swap(i));assert.equal(await f.router.reentrySucceeded(),false);
  }
});

test("constructors reject missing code and mismatched router/factory/manager bindings",async t=>{
  const f=await fixture(t);
  const other=await deploy("MockDexFactory",f.admin);
  for(const name of ["AerodromeV2Adapter","AerodromeSlipstreamAdapter"]) {
    await rejects(()=>deploy(name,f.admin,[f.admin.address,f.stranger.address,f.factory.target]));
    await rejects(()=>deploy(name,f.admin,[f.admin.address,f.router.target,other.target]));
  }
  await rejects(()=>deploy("UniswapV4Adapter",f.admin,[f.admin.address,f.router.target,f.permit2.target,other.target]));
  await rejects(()=>deploy("UniswapV4Adapter",f.admin,[f.admin.address,f.router.target,f.stranger.address,f.factory.target]));
});

test("a five-asset vault buys through all three adapters and rolls back a failed rebalance leg",async t=>{
  const f=await fixture(t);const usdc=f.tokens[0], constituents=f.tokens.slice(1);
  const registry=await deploy("ZynethAssetRegistry",f.admin,[f.admin.address,usdc.target]);
  for(let i=0;i<5;i++) {await tx(registry.registerAsset(constituents[i].target,i<3?0:1,0));await f.allow(usdc.target,constituents[i].target);}
  for(const adapter of f.adapters)await tx(registry.setAdapterEnabled(adapter.target,true));
  const basket=constituents.map(x=>x.target);
  const vault=await deploy("ZynethPortfolioVault",f.admin,[f.user.address,registry.target,basket,0,f.stranger.address]);
  await tx(usdc.connect(f.user).approve(vault.target,1000n));
  const trade=(tokenOut,index)=>({adapter:f.adapters[index].target,tokenIn:usdc.target,tokenOut,amountIn:100n,minAmountOut:100n,
    data:index===0?f.encodeV2([f.route(usdc.target,tokenOut)]):index===1?f.encodeCL([{tokenOut,tickSpacing:100}]):f.encodeV4(f.key(usdc.target,tokenOut))});
  const trades=basket.map((token,i)=>trade(token,i%3));
  await tx(vault.connect(f.user).execute(basket,0,500n,trades,0n,f.deadline));
  for(const token of constituents)assert.equal(await token.balanceOf(vault.target),100n);
  const cashBefore=await usdc.balanceOf(f.user.address);
  const failing=[...trades];failing[4]={...trades[4],minAmountOut:101n};
  await rejects(()=>vault.connect(f.user).execute(basket,0,500n,failing,1n,f.deadline));
  assert.equal(await vault.nonce(),1n);assert.equal(await usdc.balanceOf(f.user.address),cashBefore);
  for(const token of constituents)assert.equal(await token.balanceOf(vault.target),100n);
  for(const adapter of f.adapters)assert.equal(await usdc.allowance(vault.target,adapter.target),0n);
});
