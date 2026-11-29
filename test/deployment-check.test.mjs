import test from "node:test";
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {getAddress,ZeroAddress} from "ethers";
import {ExecutionPlanner} from "../backend/planner.mjs";
import {checkDeployment} from "../backend/deployment-check.mjs";
import {ExecutionError} from "../backend/errors.mjs";
import {parseResearch} from "../backend/thesis/research.mjs";
import {deploymentReport} from "../scripts/check-deployment.mjs";

const addr=n=>getAddress("0x"+n.toString(16).padStart(40,"0")),hash="0x"+"a".repeat(64),dep=n=>({address:addr(n),codeHash:hash});
function fixture({missingSale=false}={}){
  const clock=Date.now(),assets=[{id:"USDC",address:addr(1)},{id:"WETH",address:"0x4200000000000000000000000000000000000006"},
    ...["crypto2","crypto3","stock1","stock2","speculative"].map((id,i)=>({id,address:addr(i+2)}))];
  const config={chainId:8453,usdc:addr(1),feeRecipient:addr(30),registry:dep(10),factory:dep(11),assets,
    adapters:[{id:"dex",kind:"classic",deployment:dep(12),router:dep(13),factory:dep(14)}],
    routes:assets.slice(1).flatMap(asset=>[{id:"buy-"+asset.id,adapterId:"dex",tokens:["USDC",asset.id],stable:[false]},
      ...(!(missingSale&&asset.id==="stock1")?[{id:"sell-"+asset.id,adapterId:"dex",tokens:[asset.id,"USDC"],stable:[false]}]:[])]),gasRouteId:"sell-WETH"};
  const state={paused:false,reorg:false,stale:false,wrongBinding:false,badDecimals:false,poolDisabled:false},reads=[],verified=[],routes=[];
  const chain={snapshot:async()=>({number:100,hash,timestamp:Math.floor(clock/1000),tag:"0x64",verified:new Set()}),
    verifyDeployment:async deployment=>verified.push(deployment.address),verifyTradingFees:async()=>{},
    read:async(address,iface,method,args)=>{
      if(method==="registry")return [state.wrongBinding?addr(99):config.registry.address];if(method==="usdc")return [config.usdc];
      if(method==="owner")return [addr(20)];if(method==="pendingOwner")return [ZeroAddress];if(method==="executionPaused")return [state.paused];
      if(method==="decimals")return [address===config.usdc?(state.badDecimals?18n:6n):18n];
      if(method==="assets"){const asset=assets.find(row=>row.address===args[0]);return [asset.id.startsWith("stock")?1n:0n,asset.id==="speculative"?1n:0n,true,true];}
      throw Error("Unexpected read");
    },checkRoute:async route=>{routes.push(route.id);if(state.poolDisabled)throw new ExecutionError("POOL_DISABLED","Disabled");},
    provider:{send:async(method,args)=>{
      reads.push(method);if(method==="eth_getCode")return "0x1234";
      if(method==="eth_getBlockByNumber")return {number:state.stale?"0x100":"0x64",hash:state.reorg&&args[0]!=="latest"?"0x"+"b".repeat(64):hash,timestamp:"0x"+Math.floor(clock/1000).toString(16)};
      throw Error("Unexpected or mutating RPC");
    }}};
  return {planner:new ExecutionPlanner(config,chain),state,reads,verified,routes,clock,assets};
}

test("deployment report verifies pins, routing and both product styles without signing or claiming release approval",async()=>{
  const f=fixture(),report=await checkDeployment(f.planner,{now:()=>f.clock});
  assert.equal(report.status,"configuration_verified");assert.equal(report.releaseApproved,false);assert.equal(report.tradingConfigurationAvailable,true);
  assert.deepEqual(report.styleAvailability,{safe:true,volatile:true});assert.equal(report.verifiedRouteCount,12);
  assert.equal(f.routes.length,12);assert.equal(f.verified.length,5);assert.ok(f.reads.every(method=>["eth_getCode","eth_getBlockByNumber"].includes(method)));
  assert.equal(report.administration.multisigVerification,"not_performed");assert.equal(report.research.status,"not_checked");
});

test("missing sell routes, a pause or stale supplied evidence cannot report an available trading configuration",async()=>{
  const missing=fixture({missingSale:true});assert.equal((await checkDeployment(missing.planner,{now:()=>missing.clock})).tradingConfigurationAvailable,false);
  const paused=fixture();paused.state.paused=true;assert.equal((await checkDeployment(paused.planner,{now:()=>paused.clock})).tradingConfigurationAvailable,false);
  const f=fixture(),research=parseResearch({version:1,assets:f.assets.slice(1).map(asset=>({assetId:asset.id,name:asset.id,symbol:asset.id,evidence:[{
    id:"e-"+asset.id,title:"PRIVATE FEED TITLE",summary:"PRIVATE FEED CONTENT",sourceUrl:"https://example.invalid/private",
    asOf:new Date(f.clock-120000).toISOString(),expiresAt:new Date(f.clock-60000).toISOString()}]}))},f.planner.catalog);
  const report=await checkDeployment(f.planner,{research,now:()=>f.clock});assert.equal(report.tradingConfigurationAvailable,false);
  assert.equal(report.research.eligibleAssetsWithFreshEvidence,0);assert.ok(!JSON.stringify(report).includes("PRIVATE FEED"));
});

test("mismatched bindings, invalid USDC decimals, pool revocation, reorg and stale verification fail closed",async()=>{
  for(const [field,code] of [["wrongBinding","DEPLOYMENT_MISMATCH"],["badDecimals","DEPLOYMENT_MISMATCH"],["poolDisabled","POOL_DISABLED"],["reorg","CHAIN_REORG"],["stale","VERIFICATION_STALE"]]){
    const f=fixture();f.state[field]=true;await assert.rejects(checkDeployment(f.planner,{now:()=>f.clock}),{code});
  }
  const f=fixture();await assert.rejects(checkDeployment(f.planner,{now:()=>f.clock+100000}),{code:"STALE_CHAIN_DATA"});
});

test("the CLI fails without deployment settings and never prints credentials or private paths",async()=>{
  const result=await deploymentReport({BASE_RPC_URL:"https://rpc.invalid/PRIVATE_KEY",ZYNETH_EXECUTION_CONFIG:"private-missing-config"});
  assert.equal(result.status,"failed");assert.ok(!JSON.stringify(result).includes("PRIVATE_KEY"));assert.ok(!JSON.stringify(result).includes("private-missing-config"));
  const child=spawnSync(process.execPath,["scripts/check-deployment.mjs"],{env:{...process.env,BASE_RPC_URL:"",ZYNETH_EXECUTION_CONFIG:""},encoding:"utf8",windowsHide:true});
  assert.equal(child.status,1);assert.equal(JSON.parse(child.stdout).releaseApproved,false);assert.equal(child.stderr,"");
});
