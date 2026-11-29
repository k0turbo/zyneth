import {test,before,after} from "node:test";
import assert from "node:assert/strict";
import solc from "solc";
import {Contract,ContractFactory,JsonRpcProvider,getAddress,keccak256,ZeroAddress} from "ethers";
import {compile,compileBuild} from "../scripts/compile.mjs";
import {foundationRequestSchema,buildFoundationPlan,prepareFoundation,verifyFoundation,BASE_USDC} from "../backend/mainnet-deployment.mjs";
import {PRODUCTION_FEE_RECIPIENT} from "../backend/trading-fees.mjs";
import {runMainnetPreparation} from "../scripts/prepare-mainnet.mjs";
import {startAnvil} from "./helpers/anvil.mjs";

let build,mocks,anvil,provider,deployer,administrator,manifest;
const names=["aerodromeV2Router","aerodromeV2Factory","slipstreamRouter","slipstreamFactory","uniswapRouter212","poolManager","permit2","slipstreamQuoter","uniswapV4Quoter"];
const definition=(collection,name)=>Object.values(collection).find(group=>group[name])?.[name];
async function deploy(name,args=[]){const a=definition(mocks,name),c=await new ContractFactory(a.abi,a.evm.bytecode.object,deployer).deploy(...args);await c.waitForDeployment();return c;}
before(async()=>{
  build=compileBuild();mocks=compile({includeTests:true});anvil=await startAnvil();
  provider=new JsonRpcProvider(anvil.url,undefined,{cacheTimeout:-1,batchMaxCount:1});provider.pollingInterval=10;
  deployer=await provider.getSigner(0);administrator=await provider.getSigner(1);
  const cash=await deploy("MockUSDC");await provider.send("anvil_setCode",[BASE_USDC,await provider.getCode(cash.target)]);
  const factory=await deploy("MockDexFactory"),permit2=await deploy("MockPermit2"),router=await deploy("MockDexRouter",[factory.target,permit2.target]);
  const target=name=>name.includes("Router")?router.target:name==="permit2"?permit2.target:factory.target;
  manifest={chainId:8453,usdc:BASE_USDC,contracts:Object.fromEntries(await Promise.all(names.map(async name=>[name,{address:target(name),codeHash:keccak256(await provider.getCode(target(name)))}])))};
});
after(()=>{provider?.destroy();anvil?.stop();});
const request=()=>({version:1,chainId:8453,deployer:deployer.address,administrator:administrator.address});

test("complete standard JSON reproduces production bytecode and metadata without test sources",()=>{
  assert.ok(Object.keys(build.input.sources).some(name=>name.startsWith("@openzeppelin/")));
  assert.ok(!Object.keys(build.input.sources).some(name=>name.startsWith("test/")));
  const reproduced=JSON.parse(solc.compile(JSON.stringify(build.input)));
  assert.equal(reproduced.errors,undefined);
  for(const [source,contracts] of Object.entries(build.contracts))for(const [name,artifact] of Object.entries(contracts)){
    assert.equal(reproduced.contracts[source][name].evm.bytecode.object,artifact.evm.bytecode.object);
    assert.equal(reproduced.contracts[source][name].metadata,artifact.metadata);
  }
});

test("unsigned plan fixes Mainnet fees and constructor bindings without assets, activation or signing authority",async()=>{
  const plan=await buildFoundationPlan({request:request(),nonce:100,build,manifest});
  assert.equal(plan.transactions.length,5);assert.equal(plan.releaseApproved,false);assert.equal(plan.tradingActivationIncluded,false);
  assert.equal(plan.feeRecipient,PRODUCTION_FEE_RECIPIENT);assert.equal(plan.usdc,BASE_USDC);
  assert.deepEqual(plan.transactions.map(row=>row.transaction.nonce),[100,101,102,103,104]);
  assert.ok(plan.transactions.every(row=>row.transaction.from===deployer.address&&row.transaction.value==="0"&&row.transaction.to===null));
  assert.equal(plan.administrativeCalls[0].transaction.from,administrator.address);
  assert.equal(plan.administrativeCalls[0].transaction.to,plan.transactions[0].expectedAddress);
  assert.ok(!("gasLimit" in plan.transactions[0].transaction));
  assert.throws(()=>foundationRequestSchema.parse({...request(),feeRecipient:deployer.address}));
  assert.throws(()=>foundationRequestSchema.parse({...request(),administrator:ZeroAddress}));
  await assert.rejects(buildFoundationPlan({request:{...request(),chainId:1},nonce:0,build,manifest}));
  await assert.rejects(buildFoundationPlan({request:request(),nonce:-1,build,manifest}));
  await assert.rejects(buildFoundationPlan({request:request(),nonce:0,build,manifest:{...manifest,usdc:deployer.address}}));
});

test("preparation only reads RPC and rejects pending nonces, delegated deployers, wrong networks and changed dependencies",async()=>{
  for(const mode of ["pending","delegated","network","binding","reorg","collision"]){
    const predicted=await buildFoundationPlan({request:request(),nonce:await provider.getTransactionCount(deployer.address),build,manifest});
    const guarded={send:async(method,args)=>{
      assert.ok(["eth_chainId","eth_getBlockByNumber","eth_getCode","eth_getTransactionCount","eth_call"].includes(method));
      if(mode==="network"&&method==="eth_chainId")return "0x1";
      if(mode==="pending"&&method==="eth_getTransactionCount"&&args[1]==="pending")return "0xffff";
      if(mode==="delegated"&&method==="eth_getCode"&&args[0]===deployer.address)return "0xef0100";
      if(mode==="collision"&&method==="eth_getCode"&&args[0]===predicted.transactions[0].expectedAddress)return "0x1234";
      if(mode==="binding"&&method==="eth_getCode"&&args[0]===manifest.contracts.aerodromeV2Router.address)return "0x1234";
      const value=await provider.send(method,args);return mode==="reorg"&&method==="eth_getBlockByNumber"&&args[0]!=="latest"?{...value,hash:"0x"+"a".repeat(64)}:value;
    }};
    await assert.rejects(prepareFoundation({provider:guarded,request:request(),build,manifest}),{code:"DEPLOYMENT_CHECK_FAILED"},mode);
  }
});

test("exact unsigned creations deploy on EVM; only the chosen administrator can pause; verified code includes every immutable",async()=>{
  const prepared=await prepareFoundation({provider,request:request(),build,manifest}),{plan}=prepared;
  assert.equal(prepared.preflight.status,"dependencies_verified");assert.equal(prepared.preflight.multisigPolicyVerified,false);
  const hashes=[];
  for(const row of plan.transactions){const sent=await deployer.sendTransaction({...row.transaction,gasLimit:6_000_000});const receipt=await sent.wait();hashes.push(sent.hash);assert.equal(receipt.contractAddress,row.expectedAddress);}
  const registry=new Contract(plan.transactions[0].expectedAddress,definition(build.contracts,"ZynethAssetRegistry").abi,deployer);
  await assert.rejects(registry.setExecutionPaused(true));
  await assert.rejects(verifyFoundation({provider,plan,transactionHashes:hashes,build,manifest}),/Registry must remain paused/);
  await(await administrator.sendTransaction(plan.administrativeCalls[0].transaction)).wait();
  const report=await verifyFoundation({provider,plan,transactionHashes:hashes,build,manifest});
  assert.equal(report.status,"foundation_verified");assert.equal(report.executionPaused,true);assert.equal(report.releaseApproved,false);
  for(const row of plan.transactions)assert.equal(keccak256(await provider.getCode(row.expectedAddress)),row.expectedRuntimeCodeHash,row.name);
  for(const row of plan.transactions.slice(1,4))assert.equal(await registry.adapters(row.expectedAddress),false);
  // The verifier reconstructs the plan from the local compiler instead of trusting a supplied digest/code hash.
  const altered=structuredClone(plan);altered.transactions[4].constructorArguments[1]=deployer.address;
  await assert.rejects(verifyFoundation({provider,plan:altered,transactionHashes:hashes,build,manifest}),/plan or build changed/);
  await assert.rejects(verifyFoundation({provider,plan,transactionHashes:[...hashes].reverse(),build,manifest}),/receipt.*mismatched/);
  const guarded={send:async(method,args)=>{const result=await provider.send(method,args);
    return method==="eth_getCode"&&args[0]===plan.transactions[4].expectedAddress?"0x1234":result;}};
  await assert.rejects(verifyFoundation({provider:guarded,plan,transactionHashes:hashes,build,manifest}),/runtime differs/);
  const reorged={send:async(method,args)=>{const result=await provider.send(method,args);
    return method==="eth_getTransactionReceipt"?{...result,blockHash:"0x"+"b".repeat(64)}:result;}};
  await assert.rejects(verifyFoundation({provider:reorged,plan,transactionHashes:hashes,build,manifest}),/not canonical/);
});

test("CLI failures do not expose private filenames, credentials or raw provider errors",async()=>{
  const result=await runMainnetPreparation(["prepare","PRIVATE_PATH","PRIVATE_OUTPUT"],{BASE_RPC_URL:"https://secret:password@example.invalid/key"});
  assert.equal(result.status,"failed");assert.equal(result.releaseApproved,false);
  assert.ok(!/PRIVATE_PATH|PRIVATE_OUTPUT|secret|password|example.invalid/.test(JSON.stringify(result)));
});
