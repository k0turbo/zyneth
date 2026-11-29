import {z} from "zod";
import {ContractFactory,Interface,getAddress,getCreateAddress,keccak256,zeroPadValue,ZeroAddress} from "ethers";
import {fingerprint} from "./thesis/policy.mjs";
import {PRODUCTION_FEE_RECIPIENT} from "./trading-fees.mjs";
import {requireExecution} from "./errors.mjs";

export const BASE_USDC="0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const address=z.string().transform((value,ctx)=>{try{const result=getAddress(value);if(result===ZeroAddress)throw Error();return result;}catch{ctx.addIssue({code:"custom",message:"A nonzero address is required"});return z.NEVER;}});
export const foundationRequestSchema=z.object({version:z.literal(1),chainId:z.literal(8453),deployer:address,administrator:address}).strict();
const abi=new Interface(["function owner() view returns(address)","function pendingOwner() view returns(address)","function executionPaused() view returns(bool)",
  "function setExecutionPaused(bool)","function usdc() view returns(address)","function registry() view returns(address)","function feeRecipient() view returns(address)",
  "function router() view returns(address)","function factory() view returns(address)","function permit2() view returns(address)","function poolManager() view returns(address)",
  "function defaultFactory() view returns(address)","function decimals() view returns(uint8)"]);
const requiredContracts=["aerodromeV2Router","aerodromeV2Factory","slipstreamRouter","slipstreamFactory","uniswapRouter212","poolManager","permit2","slipstreamQuoter","uniswapV4Quoter"];
const codePresent=value=>typeof value==="string"&&/^0x(?:[0-9a-fA-F]{2})+$/.test(value);
const fail=(condition,message)=>requireExecution(condition,"DEPLOYMENT_CHECK_FAILED",message,503);
function artifact(build,name){
  for(const [source,group] of Object.entries(build.contracts))if(source.startsWith("contracts/")&&group[name])return {source,...group[name]};
  throw Error("Missing production artifact");
}
function runtimeCode(build,definition,bindings){
  let code=definition.evm.deployedBytecode.object;
  for(const [id,ranges] of Object.entries(definition.evm.deployedBytecode.immutableReferences??{})){
    const value=bindings[build.immutableNames[id]];
    if(!value)throw Error("Unmapped constructor immutable");
    for(const {start,length} of ranges){const word=zeroPadValue(value,length).slice(2);code=code.slice(0,start*2)+word+code.slice((start+length)*2);}
  }
  return "0x"+code;
}

/// Deterministic unsigned EOA CREATE requests. No signer, gas-price assumption, asset choice or activation.
export async function buildFoundationPlan({request,nonce,build,manifest}){
  request=foundationRequestSchema.parse(request);
  fail(Number.isSafeInteger(nonce)&&nonce>=0&&nonce<=Number.MAX_SAFE_INTEGER-5,"Invalid deployment nonce");
  fail(manifest.chainId===8453&&getAddress(manifest.usdc)===BASE_USDC,"Unexpected Mainnet settlement configuration");
  for(const name of requiredContracts){const entry=manifest.contracts[name];fail(entry&&getAddress(entry.address)!==ZeroAddress&&/^0x[0-9a-fA-F]{64}$/.test(entry.codeHash),"Incomplete dependency manifest");}
  const target=name=>getAddress(manifest.contracts[name].address),admin=request.administrator;
  const registry=getCreateAddress({from:request.deployer,nonce});
  const definitions=[
    ["ZynethAssetRegistry",[admin,BASE_USDC],{usdc:BASE_USDC}],
    ["AerodromeV2Adapter",[admin,target("aerodromeV2Router"),target("aerodromeV2Factory")],{router:target("aerodromeV2Router"),factory:target("aerodromeV2Factory")}],
    ["AerodromeSlipstreamAdapter",[admin,target("slipstreamRouter"),target("slipstreamFactory")],{router:target("slipstreamRouter"),factory:target("slipstreamFactory")}],
    ["UniswapV4Adapter",[admin,target("uniswapRouter212"),target("permit2"),target("poolManager")],{router:target("uniswapRouter212"),permit2:target("permit2"),poolManager:target("poolManager")}],
    ["ZynethVaultFactory",[registry,PRODUCTION_FEE_RECIPIENT],{registry,feeRecipient:PRODUCTION_FEE_RECIPIENT}],
  ];
  const transactions=[];
  for(const [index,[name,args,bindings]] of definitions.entries()){
    const definition=artifact(build,name),data=(await new ContractFactory(definition.abi,definition.evm.bytecode.object).getDeployTransaction(...args)).data;
    transactions.push({name,source:definition.source,constructorArguments:args,expectedAddress:getCreateAddress({from:request.deployer,nonce:nonce+index}),
      expectedRuntimeCodeHash:keccak256(runtimeCode(build,definition,bindings)),initCodeHash:keccak256(data),
      transaction:{chainId:8453,from:request.deployer,to:null,nonce:nonce+index,value:"0",data}});
  }
  const core={version:1,chainId:8453,phase:"foundation_only",request,startingNonce:nonce,feeRecipient:PRODUCTION_FEE_RECIPIENT,usdc:BASE_USDC,
    build:{compilerVersion:build.compilerVersion,standardInputDigest:fingerprint(build.input)},dependencyManifestDigest:fingerprint(manifest),transactions,
    administrativeCalls:[{name:"Pause registry",requires:"administrator_signature",transaction:{chainId:8453,from:admin,to:registry,value:"0",data:abi.encodeFunctionData("setExecutionPaused",[true])}}]};
  return {...core,planDigest:fingerprint(core),releaseApproved:false,tradingActivationIncluded:false,
    notice:"Unsigned foundation only. Submit the five EOA creations in nonce order, then execute the separate administrator pause call. No assets, adapters or pools are enabled. Never activate trading before economic protection, audit and live operational review."};
}

async function head(provider,now){
  fail(BigInt(await provider.send("eth_chainId",[]))===8453n,"RPC is not Base Mainnet");
  const block=await provider.send("eth_getBlockByNumber",["latest",false]);
  const timestamp=Number(BigInt(block?.timestamp??"0x0"));
  fail(block?.hash&&Number.isSafeInteger(timestamp)&&timestamp*1000<=now()+5000&&now()-timestamp*1000<=90000,"Chain head is unavailable or stale");
  return {number:block.number,hash:block.hash,timestamp};
}
async function canonical(provider,block){fail((await provider.send("eth_getBlockByNumber",[block.number,false]))?.hash===block.hash,"Verification block was reorganized");}
async function read(provider,target,method,block){return abi.decodeFunctionResult(method,await provider.send("eth_call",[{to:target,data:abi.encodeFunctionData(method)},block.number]))[0];}
async function checkDependencies(provider,manifest,block){
  for(const name of requiredContracts){const entry=manifest.contracts[name],code=await provider.send("eth_getCode",[entry.address,block.number]);
    fail(codePresent(code)&&keccak256(code)===entry.codeHash,"External deployment code changed");}
  fail(codePresent(await provider.send("eth_getCode",[BASE_USDC,block.number]))&&await read(provider,BASE_USDC,"decimals",block)===6n,"Invalid Base USDC");
  for(const [router,method,target] of [["aerodromeV2Router","defaultFactory","aerodromeV2Factory"],["slipstreamRouter","factory","slipstreamFactory"],["uniswapRouter212","poolManager","poolManager"]])
    fail(getAddress(await read(provider,manifest.contracts[router].address,method,block))===getAddress(manifest.contracts[target].address),"External router binding changed");
}

/// Read-only Mainnet preflight. A pending deployer nonce or existing target invalidates predictions.
export async function prepareFoundation({provider,request,build,manifest,now=()=>Date.now()}){
  request=foundationRequestSchema.parse(request);
  const block=await head(provider,now);
  fail(!codePresent(await provider.send("eth_getCode",[request.deployer,block.number])),"Use a dedicated EOA deployer without delegated code");
  const nonceHex=await provider.send("eth_getTransactionCount",[request.deployer,block.number]);
  const nonce=Number(BigInt(nonceHex));
  fail(BigInt(await provider.send("eth_getTransactionCount",[request.deployer,"pending"]))===BigInt(nonceHex),"Deployer has pending transactions");
  const plan=await buildFoundationPlan({request,nonce,build,manifest});
  await checkDependencies(provider,manifest,block);
  for(const row of plan.transactions)fail(!codePresent(await provider.send("eth_getCode",[row.expectedAddress,block.number])),"Predicted address already has code");
  await canonical(provider,block);
  fail(BigInt(await provider.send("eth_getTransactionCount",[request.deployer,"latest"]))===BigInt(nonceHex)
    &&BigInt(await provider.send("eth_getTransactionCount",[request.deployer,"pending"]))===BigInt(nonceHex),"Deployer nonce changed during preparation");
  return {plan,preflight:{status:"dependencies_verified",block,checkedAt:new Date(now()).toISOString(),releaseApproved:false,
    administratorCodePresent:codePresent(await provider.send("eth_getCode",[request.administrator,block.number])),multisigPolicyVerified:false,
    gasAndFunding:"not_evaluated",notice:"Preparation is a point-in-time read. Recheck dependency pins and deployer nonce immediately before signing. Gas limits, fee caps, funding and administrator signing policy require review."},
    standardJsonInput:build.input};
}

/// Verify actual creations, exact constructor-patched runtime code and paused administration at a canonical block.
export async function verifyFoundation({provider,plan,transactionHashes,build,manifest,now=()=>Date.now()}){
  fail(fingerprint(plan)===fingerprint(await buildFoundationPlan({request:plan.request,nonce:plan.startingNonce,build,manifest})),"Deployment plan or build changed");
  fail(Array.isArray(transactionHashes)&&transactionHashes.length===5&&new Set(transactionHashes).size===5
    &&transactionHashes.every(value=>/^0x[0-9a-fA-F]{64}$/.test(value)),"Five distinct deployment transaction hashes are required");
  const block=await head(provider,now);await checkDependencies(provider,manifest,block);
  for(const [index,row] of plan.transactions.entries()){
    const hash=transactionHashes[index],receipt=await provider.send("eth_getTransactionReceipt",[hash]),tx=await provider.send("eth_getTransactionByHash",[hash]);
    fail(receipt?.status==="0x1"&&receipt.contractAddress&&getAddress(receipt.contractAddress)===row.expectedAddress
      &&BigInt(receipt.blockNumber)<=BigInt(block.number),"Creation receipt is missing, failed or mismatched");
    fail((await provider.send("eth_getBlockByNumber",[receipt.blockNumber,false]))?.hash===receipt.blockHash,"Creation receipt is not canonical");
    fail(tx&&tx.hash===hash&&tx.blockHash===receipt.blockHash&&getAddress(tx.from)===row.transaction.from&&tx.to===null
      &&BigInt(tx.nonce)===BigInt(row.transaction.nonce)&&BigInt(tx.value)===0n&&BigInt(tx.chainId)===8453n&&tx.input===row.transaction.data,"Creation transaction does not match the plan");
    const code=await provider.send("eth_getCode",[row.expectedAddress,block.number]);
    fail(codePresent(code)&&keccak256(code)===row.expectedRuntimeCodeHash,"Deployed runtime differs from the reviewed build");
    if(row.name!=="ZynethVaultFactory")fail(getAddress(await read(provider,row.expectedAddress,"owner",block))===plan.request.administrator
      &&getAddress(await read(provider,row.expectedAddress,"pendingOwner",block))===ZeroAddress,"Administration is not finalized");
  }
  const registry=plan.transactions[0].expectedAddress,factory=plan.transactions[4].expectedAddress;
  fail(await read(provider,registry,"executionPaused",block)===true,"Registry must remain paused for launch review");
  fail(getAddress(await read(provider,registry,"usdc",block))===BASE_USDC&&getAddress(await read(provider,factory,"registry",block))===registry
    &&getAddress(await read(provider,factory,"feeRecipient",block))===PRODUCTION_FEE_RECIPIENT,"Settlement, registry or fee binding changed");
  await canonical(provider,block);
  return {status:"foundation_verified",chainId:8453,checkedAt:new Date(now()).toISOString(),block,planDigest:plan.planDigest,
    releaseApproved:false,executionPaused:true,administrator:plan.request.administrator,multisigPolicyVerified:false,
    contracts:plan.transactions.map(row=>({name:row.name,address:row.expectedAddress,codeHash:row.expectedRuntimeCodeHash})),
    notice:"Foundation verification is not trading approval. Asset/pool curation, economic guards, audit, live identity/model/wallet checks and operations remain release requirements."};
}
