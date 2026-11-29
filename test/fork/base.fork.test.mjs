import {test,before,after} from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {JsonRpcProvider,Contract,ContractFactory,AbiCoder,keccak256,ZeroAddress,parseEther,Wallet} from "ethers";
import {compile} from "../../scripts/compile.mjs";
import {startAnvil} from "../helpers/anvil.mjs";
import {configSchema} from "../../backend/schema.mjs";
import {BaseRpcChain} from "../../backend/chain.mjs";
import {buildCatalog} from "../../backend/routes.mjs";
import {ExecutionPlanner} from "../../backend/planner.mjs";

const config=JSON.parse(fs.readFileSync(new URL("../../config/base-mainnet.json",import.meta.url),"utf8"));
const rpc=process.env.BASE_RPC_URL;
const coder=AbiCoder.defaultAbiCoder();
const poolType="tuple(address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks)";
let compiled,anvil,provider,admin,user;
function artifact(name){for(const group of Object.values(compiled))if(group[name])return group[name];throw Error(name);}
async function deploy(name,args=[]){const a=artifact(name);const c=await new ContractFactory(a.abi,a.evm.bytecode.object,admin).deploy(...args);await c.waitForDeployment();return c;}
async function tx(p){return(await p).wait();}
const address=name=>config.contracts[name].address;
const erc20=["function balanceOf(address) view returns(uint256)","function approve(address,uint256) returns(bool)","function allowance(address,address) view returns(uint256)"];

before(async()=>{
  if(!rpc)throw Error("Set BASE_RPC_URL to a Base archive-capable RPC endpoint. Fork tests never send real transactions.");
  if(!process.env.BASE_ANVIL_BIN)throw Error("Set BASE_ANVIL_BIN to the Base v1.5.1 Anvil binary; stock Anvil cannot execute native B20 tokens.");
  compiled=compile({includeTests:true});
  anvil=await startAnvil({forkUrl:rpc,forkBlockNumber:config.forkBlock,binaryPath:process.env.BASE_ANVIL_BIN,nativeBase:true});
  provider=new JsonRpcProvider(anvil.url,undefined,{cacheTimeout:-1,batchMaxCount:1});provider.pollingInterval=10;
  admin=await provider.getSigner(0);user=await provider.getSigner(1);
});
after(()=>{provider?.destroy();anvil?.stop();});

test("pinned Base deployment bytecodes and factory bindings match the manifest",async()=>{
  assert.equal((await provider.getNetwork()).chainId,8453n);
  for(const [name,entry] of Object.entries(config.contracts))assert.equal(keccak256(await provider.getCode(entry.address)),entry.codeHash,name);
  const v2=new Contract(address("aerodromeV2Router"),["function defaultFactory() view returns(address)"],provider);
  const cl=new Contract(address("slipstreamRouter"),["function factory() view returns(address)"],provider);
  assert.equal((await v2.defaultFactory()).toLowerCase(),address("aerodromeV2Factory").toLowerCase());
  assert.equal((await cl.factory()).toLowerCase(),address("slipstreamFactory").toLowerCase());
});

for(const venue of ["classic","slipstream"])test(`real ${venue} WETH/USDC buy and reverse swap clear all allowances`,async()=>{
  const classic=venue==="classic";
  const adapter=await deploy(classic?"AerodromeV2Adapter":"AerodromeSlipstreamAdapter",[
    admin.address,address(classic?"aerodromeV2Router":"slipstreamRouter"),address(classic?"aerodromeV2Factory":"slipstreamFactory")]);
  await tx(adapter.setPoolAllowed(config.weth,config.usdc,classic?false:100,true));
  const weth=new Contract(config.weth,[...erc20,"function deposit() payable"],user),usdc=new Contract(config.usdc,erc20,user);
  await tx(weth.deposit({value:parseEther("0.01")}));
  const deadline=BigInt((await provider.getBlock("latest")).timestamp)+3600n;
  const data=(input,output)=>classic?coder.encode(["uint256","tuple(address from,address to,bool stable,address factory)[]"],[deadline,[{from:input,to:output,stable:false,factory:address("aerodromeV2Factory")}]])
    :coder.encode(["uint256","tuple(address tokenOut,int24 tickSpacing)[]"],[deadline,[{tokenOut:output,tickSpacing:100}]]);
  const input=parseEther("0.001");const before=await usdc.balanceOf(user.address);
  await tx(weth.approve(adapter.target,input));
  await tx(adapter.connect(user).swap(config.weth,config.usdc,input,1n,user.address,data(config.weth,config.usdc),{gasLimit:2_000_000}));
  const received=await usdc.balanceOf(user.address)-before;
  assert.ok(received>0n);assert.equal(await weth.balanceOf(adapter.target),0n);assert.equal(await usdc.balanceOf(adapter.target),0n);
  assert.equal(await weth.allowance(adapter.target,await adapter.router()),0n);
  await tx(usdc.approve(adapter.target,received));
  const wethBefore=await weth.balanceOf(user.address);
  await tx(adapter.connect(user).swap(config.usdc,config.weth,received,1n,user.address,data(config.usdc,config.weth),{gasLimit:2_000_000}));
  assert.ok(await weth.balanceOf(user.address)>wethBefore);assert.equal(await usdc.allowance(adapter.target,await adapter.router()),0n);
});

test("real Uniswap Universal Router 2.1.2 executes approved v4 pools with both token directions",async()=>{
  const a=await deploy("MockERC20",["FORK_A"]),b=await deploy("MockERC20",["FORK_B"]);
  const key={currency0:BigInt(a.target)<BigInt(b.target)?a.target:b.target,currency1:BigInt(a.target)<BigInt(b.target)?b.target:a.target,fee:3000,tickSpacing:60,hooks:ZeroAddress};
  const manager=new Contract(address("poolManager"),[`function initialize(${poolType},uint160) returns(int24)`],admin);
  await tx(manager.initialize(key,2n**96n));
  const seeder=await deploy("V4LiquiditySeeder",[address("poolManager")]);
  for(const token of [a,b]){await tx(token.mint(seeder.target,10n**25n));await tx(token.mint(user.address,10n**20n));}
  await tx(seeder.seed(key,10n**22n));
  const adapter=await deploy("UniswapV4Adapter",[admin.address,address("uniswapRouter212"),address("permit2"),address("poolManager")]);
  await tx(adapter.setPoolAllowed(key,true));
  const deadline=BigInt((await provider.getBlock("latest")).timestamp)+3600n;
  const data=coder.encode([poolType,"uint256","uint256","bytes"],[key,deadline,0n,"0x"]);
  const permit2=new Contract(address("permit2"),["function allowance(address,address,address) view returns(uint160 amount,uint48 expiration,uint48 nonce)"],provider);
  for(const [input,output] of [[a,b],[b,a]]){
    const amount=10n**16n,minimum=amount*99n/100n;
    const before=await output.balanceOf(user.address);
    await tx(input.connect(user).approve(adapter.target,amount));
    await tx(adapter.connect(user).swap(input.target,output.target,amount,minimum,user.address,data));
    assert.ok(await output.balanceOf(user.address)-before>=minimum);
    assert.equal(await input.balanceOf(adapter.target),0n);assert.equal(await output.balanceOf(adapter.target),0n);
    assert.equal(await input.allowance(adapter.target,address("permit2")),0n);
    const allowance=await permit2.allowance(adapter.target,input.target,address("uniswapRouter212"));
    assert.equal(allowance.amount,0n);assert.ok(allowance.expiration<=BigInt((await provider.getBlock("latest")).timestamp));
  }
});

test("native B20 NVDAc and AAPLc buy and sell through their deployed Aerodrome pools",async()=>{
  const adapter=await deploy("AerodromeV2Adapter",[admin.address,address("aerodromeV2Router"),address("aerodromeV2Factory")]);
  await tx(adapter.setPoolAllowed(config.weth,config.usdc,false,true));
  const weth=new Contract(config.weth,[...erc20,"function deposit() payable"],user),usdc=new Contract(config.usdc,erc20,user);
  const deadline=BigInt((await provider.getBlock("latest")).timestamp)+3600n;
  const route=(input,output)=>[{from:input,to:output,stable:false,factory:address("aerodromeV2Factory")}];
  const data=(input,output)=>coder.encode(["uint256","tuple(address from,address to,bool stable,address factory)[]"],[deadline,route(input,output)]);
  const router=new Contract(address("aerodromeV2Router"),["function getAmountsOut(uint256,tuple(address from,address to,bool stable,address factory)[]) view returns(uint256[])"] ,provider);
  const factory=new Contract(address("aerodromeV2Factory"),["function getPool(address,address,bool) view returns(address)"],provider);
  await tx(weth.deposit({value:parseEther("0.1")}));await tx(weth.approve(adapter.target,parseEther("0.1")));
  await tx(adapter.connect(user).swap(config.weth,config.usdc,parseEther("0.1"),1n,user.address,data(config.weth,config.usdc),{gasLimit:2_000_000}));
  for(const stock of config.referenceStocks) {
    const token=new Contract(stock.address,[...erc20,"function symbol() view returns(string)"],user);
    assert.equal(await token.symbol(),stock.symbol,"Requires native B20 precompile execution, not ERC20 replacement bytecode");
    assert.equal((await factory.getPool(config.usdc,stock.address,false)).toLowerCase(),stock.usdcClassicPool.toLowerCase());
    await tx(adapter.setPoolAllowed(config.usdc,stock.address,false,true));
    const spend=10_000_000n;
    const quote=await router.getAmountsOut(spend,route(config.usdc,stock.address));
    const minimum=quote[1]*99n/100n;assert.ok(minimum>0n);
    const stockBefore=await token.balanceOf(user.address);
    await tx(usdc.approve(adapter.target,spend));
    await tx(adapter.connect(user).swap(config.usdc,stock.address,spend,minimum,user.address,data(config.usdc,stock.address),{gasLimit:2_000_000}));
    const received=await token.balanceOf(user.address)-stockBefore;assert.ok(received>=minimum);
    const exitQuote=await router.getAmountsOut(received,route(stock.address,config.usdc));
    const exitMinimum=exitQuote[1]*99n/100n;assert.ok(exitMinimum>0n);
    await tx(token.approve(adapter.target,received));const cashBefore=await usdc.balanceOf(user.address);
    await tx(adapter.connect(user).swap(stock.address,config.usdc,received,exitMinimum,user.address,data(stock.address,config.usdc),{gasLimit:2_000_000}));
    assert.ok(await usdc.balanceOf(user.address)-cashBefore>=exitMinimum);
    assert.equal(await token.balanceOf(adapter.target),0n);assert.equal(await token.allowance(adapter.target,address("aerodromeV2Router")),0n);
  }
});

test("backend quotes, purchases and fully liquidates a mixed native-stock vault across the three protocols",{timeout:300000},async()=>{
  // Public deterministic Anvil accounts may already have EIP-7702 delegations on the forked chain.
  // A fresh local owner exercises EOA support without overwriting any forked account code.
  const owner=Wallet.createRandom().connect(provider);
  await tx(admin.sendTransaction({to:owner.address,value:parseEther("1")}));
  console.info("Backend fork: fresh owner funded");
  const classic=await deploy("AerodromeV2Adapter",[admin.address,address("aerodromeV2Router"),address("aerodromeV2Factory")]);
  const slip=await deploy("AerodromeSlipstreamAdapter",[admin.address,address("slipstreamRouter"),address("slipstreamFactory")]);
  const v4=await deploy("UniswapV4Adapter",[admin.address,address("uniswapRouter212"),address("permit2"),address("poolManager")]);
  await tx(classic.setPoolAllowed(config.weth,config.usdc,false,true));await tx(slip.setPoolAllowed(config.weth,config.usdc,100,true));
  const weth=new Contract(config.weth,[...erc20,"function deposit() payable"],owner),cash=new Contract(config.usdc,[...erc20,"function transfer(address,uint256) returns(bool)"],owner);
  await tx(weth.deposit({value:parseEther("0.2")}));await tx(weth.approve(classic.target,parseEther("0.2")));
  const expiry=BigInt((await provider.getBlock("latest")).timestamp)+3600n;
  const funding=coder.encode(["uint256","tuple(address from,address to,bool stable,address factory)[]"],[expiry,[{from:config.weth,to:config.usdc,stable:false,factory:address("aerodromeV2Factory")}]]);
  await tx(classic.connect(owner).swap(config.weth,config.usdc,parseEther("0.2"),1n,owner.address,funding,{gasLimit:2000000}));
  console.info("Backend fork: USDC acquired through deployed DEX");
  const testTokens=[await deploy("MockERC20",["FORK_CRYPTO_A"]),await deploy("MockERC20",["FORK_CRYPTO_B"])];
  const manager=new Contract(address("poolManager"),[`function initialize(${poolType},uint160) returns(int24)`],admin);
  const seeder=await deploy("V4LiquiditySeeder",[address("poolManager")]);
  await tx(cash.transfer(seeder.target,100000000n));
  const keys=[];
  for(const token of testTokens){
    const sorted=[config.usdc,token.target].sort((a,b)=>BigInt(a)<BigInt(b)?-1:1);
    const key={currency0:sorted[0],currency1:sorted[1],fee:3000,tickSpacing:60,hooks:ZeroAddress};keys.push(key);
    await tx(manager.initialize(key,2n**96n));await tx(token.mint(seeder.target,10n**12n));await tx(seeder.seed(key,1000000000n));await tx(v4.setPoolAllowed(key,true));
  }
  const constituents=[config.weth,...testTokens.map(t=>t.target),...config.referenceStocks.map(t=>t.address)];
  for(const stock of config.referenceStocks)await tx(classic.setPoolAllowed(config.usdc,stock.address,false,true));
  const registry=await deploy("ZynethAssetRegistry",[admin.address,config.usdc]);
  for(let i=0;i<5;i++)await tx(registry.registerAsset(constituents[i],i<3?0:1,0));
  for(const adapter of [classic,slip,v4])await tx(registry.setAdapterEnabled(adapter.target,true));
  const factory=await deploy("ZynethVaultFactory",[registry.target,admin.address]);await tx(factory.connect(owner).createVault(constituents,0));
  const vault=await factory.vaultAt(owner.address,0);
  console.info("Backend fork: pools seeded and vault created");
  const dep=async c=>({address:c.target,codeHash:keccak256(await provider.getCode(c.target))});
  const executionConfig=configSchema.parse({chainId:8453,usdc:config.usdc,feeRecipient:admin.address,registry:await dep(registry),factory:await dep(factory),
    assets:[{id:"USDC",address:config.usdc},...constituents.map((a,i)=>({id:`asset${i}`,address:a}))],
    adapters:[{id:"classic",kind:"classic",deployment:await dep(classic),router:config.contracts.aerodromeV2Router,factory:config.contracts.aerodromeV2Factory},
      {id:"slip",kind:"slipstream",deployment:await dep(slip),router:config.contracts.slipstreamRouter,factory:config.contracts.slipstreamFactory,quoter:config.contracts.slipstreamQuoter},
      {id:"v4",kind:"v4",deployment:await dep(v4),router:config.contracts.uniswapRouter212,poolManager:config.contracts.poolManager,permit2:config.contracts.permit2,quoter:config.contracts.uniswapV4Quoter}],
    routes:[{id:"gas",adapterId:"classic",tokens:["asset0","USDC"],stable:[false]},
      {id:"weth-classic",adapterId:"classic",tokens:["USDC","asset0"],stable:[false]},
      {id:"weth-slip",adapterId:"slip",tokens:["USDC","asset0"],tickSpacing:[100]},
      ...keys.map((poolKey,i)=>({id:`v4-${i}`,adapterId:"v4",tokens:["USDC",`asset${i+1}`],poolKey})),
      ...keys.map((poolKey,i)=>({id:`v4-sell-${i}`,adapterId:"v4",tokens:[`asset${i+1}`,"USDC"],poolKey})),
      ...[3,4].map(i=>({id:`stock-${i}`,adapterId:"classic",tokens:["USDC",`asset${i}`],stable:[false]})),
      ...[3,4].map(i=>({id:`stock-sell-${i}`,adapterId:"classic",tokens:[`asset${i}`,"USDC"],stable:[false]}))],gasRouteId:"gas",
    policy:{maxBlockLag:100}});
  const catalog=buildCatalog(executionConfig),chain=new BaseRpcChain(provider,executionConfig,catalog),planner=new ExecutionPlanner(executionConfig,chain);
  const snapshot=await chain.snapshot();
  for(const id of ["weth-classic","weth-slip","v4-0","v4-1","stock-3","stock-4"])assert.ok(await chain.quote(catalog.routes.get(id),2000000n,snapshot,vault)>0n,id);
  console.info("Backend fork: all protocol quotes passed");
  const request={owner:owner.address,vault,style:"safe",budgetUsdc:"10000000",ttlSeconds:300,allocations:constituents.map((a,i)=>({assetId:`asset${i}`,weightBps:2000}))};
  const approval=await planner.prepareBasket(request);assert.equal(approval.status,"approval_required");await tx(owner.sendTransaction(approval.approval));
  console.info("Backend fork: exact approval confirmed");
  const plan=await planner.prepareBasket(request);assert.equal(plan.status,"ready");assert.ok(BigInt(plan.fees.l1DataFeeUpperBoundWei)>0n);
  console.info("Backend fork: complete plan simulated");
  const treasuryBefore=await cash.balanceOf(admin.address);
  const {gas,...call}=plan.transaction;await tx(owner.sendTransaction({...call,gasLimit:gas}));
  assert.equal(await cash.balanceOf(admin.address)-treasuryBefore,50000n);
  for(const constituent of constituents)assert.ok(await new Contract(constituent,erc20,provider).balanceOf(vault)>0n);
  assert.equal(await new Contract(vault,["function nonce() view returns(uint256)"],provider).nonce(),1n);
  const orders=[];
  for(let i=0;i<constituents.length;i++)orders.push({tokenIn:`asset${i}`,tokenOut:"USDC",amountIn:(await new Contract(constituents[i],erc20,provider).balanceOf(vault)).toString(),minAmountOut:"1"});
  const exit=await planner.prepareLiquidation({owner:owner.address,vault,style:"safe",orders,ttlSeconds:300});
  assert.equal(exit.action,"liquidate");assert.equal(exit.liquidation.recipient,owner.address);assert.equal(exit.liquidation.closesVault,true);
  const ownerBefore=await cash.balanceOf(owner.address),feesBefore=await cash.balanceOf(admin.address);
  const {gas:exitGas,...exitCall}=exit.transaction;await tx(owner.sendTransaction({...exitCall,gasLimit:exitGas}));
  assert.ok(await cash.balanceOf(owner.address)>ownerBefore);assert.ok(await cash.balanceOf(admin.address)>feesBefore);
  assert.equal(await cash.balanceOf(vault),0n);
  for(const constituent of constituents)assert.equal(await new Contract(constituent,erc20,provider).balanceOf(vault),0n);
  assert.equal(await new Contract(vault,["function closed() view returns(bool)"],provider).closed(),true);
});
