import {Interface} from "ethers";
import {factoryInterface,registryInterface,sameAddress} from "./routes.mjs";
import {tradingFeePolicy} from "./trading-fees.mjs";
import {requireExecution} from "./errors.mjs";
import {fingerprint} from "./thesis/policy.mjs";
import {freshEvidence} from "./thesis/research.mjs";

const metadata=new Interface(["function decimals() view returns(uint8)","function assets(address) view returns(uint8 kind,uint8 risk,bool registered,bool enabled)"]);
const ownership=new Interface(["function owner() view returns(address)","function pendingOwner() view returns(address)"]);
function styles(rows){return {safe:rows.filter(r=>r.kind==="crypto"&&r.risk==="established").length>=3&&rows.filter(r=>r.kind==="stock"&&r.risk==="established").length>=2,
  volatile:rows.filter(r=>r.kind==="crypto").length>=3&&rows.filter(r=>r.kind==="stock").length>=2&&rows.some(r=>r.risk==="speculative")};}

/// Read-only configuration verification. This is not an audit, trade simulation, or release approval.
export async function checkDeployment(planner,{research=null,now=()=>Date.now()}={}){
  const {chain,config,catalog}=planner,context=await chain.snapshot();
  const fresh=timestamp=>requireExecution(timestamp*1000<=now()+5000&&now()-timestamp*1000<=90000,"STALE_CHAIN_DATA","Chain head is too old for deployment verification",503);
  fresh(context.timestamp);
  await chain.verifyDeployment(config.factory,context);await chain.verifyDeployment(config.registry,context);
  requireExecution(sameAddress((await chain.read(config.factory.address,factoryInterface,"registry",[],context))[0],config.registry.address)
    &&sameAddress((await chain.read(config.registry.address,registryInterface,"usdc",[],context))[0],config.usdc),"DEPLOYMENT_MISMATCH","Settlement or registry binding changed",503);
  await chain.verifyTradingFees(context);
  const paused=(await chain.read(config.registry.address,registryInterface,"executionPaused",[],context))[0];
  const registryOwner=(await chain.read(config.registry.address,ownership,"owner",[],context))[0];
  const pendingOwner=(await chain.read(config.registry.address,ownership,"pendingOwner",[],context))[0];
  const assets=[];
  for(const asset of catalog.assets.values()){
    const code=await chain.provider.send("eth_getCode",[asset.address,context.tag]);
    requireExecution(typeof code==="string"&&/^0x(?:[0-9a-fA-F]{2})+$/.test(code),"MISSING_TOKEN_CODE","Catalog token has no valid deployed code",503);
    const decimals=Number((await chain.read(asset.address,metadata,"decimals",[],context))[0]);
    if(sameAddress(asset.address,config.usdc)){
      requireExecution(decimals===6,"DEPLOYMENT_MISMATCH","Settlement token must use six decimals",503);
      assets.push({assetId:asset.id,address:asset.address,decimals,kind:"cash",risk:null,enabled:true,registered:false});continue;
    }
    const [kind,risk,registered,enabled]=await chain.read(config.registry.address,metadata,"assets",[asset.address],context);
    requireExecution(!registered||(kind<=1n&&risk<=1n),"INVALID_ASSET_METADATA","Registry classification is invalid",503);
    assets.push({assetId:asset.id,address:asset.address,decimals,registered,enabled,
      kind:registered?(kind===0n?"crypto":"stock"):"intermediate",risk:registered?(risk===0n?"established":"speculative"):null});
  }
  for(const adapter of config.adapters)for(const deployment of [adapter.deployment,adapter.router,adapter.factory,adapter.quoter,adapter.poolManager,adapter.permit2].filter(Boolean))
    await chain.verifyDeployment(deployment,context);
  for(const route of catalog.routes.values())await chain.checkRoute(route,context);
  const eligible=assets.filter(row=>row.registered&&row.enabled);
  const coverage=eligible.map(row=>({assetId:row.assetId,buy:[...catalog.routes.values()].some(r=>r.tokens[0]===catalog.cash.id&&r.tokens.at(-1)===row.assetId),
    sell:[...catalog.routes.values()].some(r=>r.tokens[0]===row.assetId&&r.tokens.at(-1)===catalog.cash.id)}));
  const researched=research?eligible.filter(row=>{const record=research.assets.find(r=>r.assetId===row.assetId);return record&&freshEvidence(record,now()).length>0;}):null;
  const [original,latest]=await Promise.all([chain.provider.send("eth_getBlockByNumber",[context.tag,false]),chain.provider.send("eth_getBlockByNumber",["latest",false])]);
  requireExecution(original?.hash===context.hash,"CHAIN_REORG","Verification block is no longer canonical",409);
  const lag=Number(BigInt(latest.number))-context.number;
  requireExecution(lag>=0&&lag<=config.policy.maxBlockLag,"VERIFICATION_STALE","Deployment verification became stale",409);fresh(Number(BigInt(latest.timestamp)));
  const routeCoverage=coverage.every(row=>row.buy&&row.sell),styleAvailability=styles(eligible);
  return {status:"configuration_verified",releaseApproved:false,chainId:8453,checkedAt:new Date(now()).toISOString(),
    block:{number:context.number,hash:context.hash},configurationDigest:fingerprint(config),tradingFees:tradingFeePolicy(config),
    administration:{registryOwner,pendingOwner,multisigVerification:"not_performed"},
    executionPaused:paused,assets,styleAvailability,routeCoverage:coverage,verifiedRouteCount:catalog.routes.size,
    research:researched?{status:"checked",id:research.id,eligibleAssetsWithFreshEvidence:researched.length,styleAvailability:styles(researched)}:{status:"not_checked"},
    tradingConfigurationAvailable:!paused&&routeCoverage&&styleAvailability.safe&&styleAvailability.volatile
      &&(!researched||(styles(researched).safe&&styles(researched).volatile)),
    notice:"Configuration checks do not establish liquidity, fair value, audit completion, model/provider readiness or release approval. Quotes and full-call simulation are still required for every transaction."};
}
