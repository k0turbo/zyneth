import fs from "node:fs/promises";
import {fileURLToPath} from "node:url";
import {resolve} from "node:path";
import {JsonRpcProvider,toQuantity} from "ethers";
import {compileBuild} from "./compile.mjs";
import {buildFoundationPlan,verifyFoundation} from "../backend/mainnet-deployment.mjs";
import {fingerprint} from "../backend/thesis/policy.mjs";
import {startAnvil} from "../test/helpers/anvil.mjs";

/// The sole broadcasting connection in this tool is a newly spawned loopback Anvil fork.
/// Mainnet is used only as the fork's read source. No private key or remote signer is accepted.
export async function rehearseFoundation({bundle,rpcUrl,binaryPath,build=compileBuild(),manifest}){
  if(!rpcUrl||!binaryPath)throw Error("An explicit RPC read source and Base Anvil binary are required");
  const url=new URL(rpcUrl);if(url.protocol!=="https:")throw Error("Fork read source requires HTTPS");
  const expected=await buildFoundationPlan({request:bundle.plan.request,nonce:bundle.plan.startingNonce,build,manifest});
  if(fingerprint(expected)!==fingerprint(bundle.plan)||fingerprint(bundle.standardJsonInput)!==fingerprint(build.input))throw Error("Plan or source input changed");
  const forkBlockNumber=Number(BigInt(bundle.preflight.block.number));
  let anvil,provider;
  try{
    anvil=await startAnvil({forkUrl:rpcUrl,forkBlockNumber,binaryPath,nativeBase:true});
    provider=new JsonRpcProvider(anvil.url,8453,{staticNetwork:true,cacheTimeout:-1,batchMaxCount:1});provider.pollingInterval=10;
    const forkBlock=await provider.send("eth_getBlockByNumber",[toQuantity(forkBlockNumber),false]);
    if(forkBlock?.hash!==bundle.preflight.block.hash)throw Error("Fork block is no longer canonical");
    if(BigInt(await provider.send("eth_getTransactionCount",[expected.request.deployer,"latest"]))!==BigInt(expected.startingNonce))throw Error("Fork deployer nonce mismatch");
    for(const account of new Set([expected.request.deployer,expected.request.administrator])){
      await provider.send("anvil_impersonateAccount",[account]);await provider.send("anvil_setBalance",[account,toQuantity(10n**18n)]);
    }
    const hashes=[],gas=[];
    for(const row of expected.transactions){
      const request={from:row.transaction.from,data:row.transaction.data,value:"0x0",nonce:toQuantity(row.transaction.nonce)};
      request.gas=await provider.send("eth_estimateGas",[request]);
      const hash=await provider.send("eth_sendTransaction",[request]),receipt=await provider.waitForTransaction(hash);
      if(receipt.status!==1)throw Error("Fork deployment failed");hashes.push(hash);gas.push({name:row.name,gasUsed:receipt.gasUsed.toString()});
    }
    const pause=expected.administrativeCalls[0].transaction;
    const hash=await provider.send("eth_sendTransaction",[{from:pause.from,to:pause.to,data:pause.data,value:"0x0"}]);
    if((await provider.waitForTransaction(hash)).status!==1)throw Error("Fork pause failed");
    // A pinned historical rehearsal does not establish current Mainnet liveness.
    const end=await provider.send("eth_getBlockByNumber",["latest",false]);
    const verification=await verifyFoundation({provider,plan:expected,transactionHashes:hashes,build,manifest,now:()=>Number(BigInt(end.timestamp))*1000});
    return {status:"rehearsal_passed",environment:"isolated_base_fork",mainnetTransactionsSent:0,releaseApproved:false,
      planDigest:expected.planDigest,forkBlock:{number:forkBlockNumber,hash:forkBlock.hash},gasUsed:gas,verification,
      notice:"Local impersonation and artificial ETH only. These are not Mainnet receipts or a funding/fee quote. Fresh preparation, wallet gas/fee review, actual receipts and independent release requirements remain mandatory."};
  }finally{provider?.destroy();anvil?.stop();}
}
export async function runRehearsal(args=process.argv.slice(2),env=process.env){
  try{
    if(args.length!==2)throw Error("Expected bundle and new output file");
    const file=await fs.open(args[0],"r");let bundle;
    try{if((await file.stat()).size>4194304)throw Error("Oversize bundle");const buffer=Buffer.alloc(4194305),{bytesRead}=await file.read(buffer,0,buffer.length,0);
      if(bytesRead>4194304)throw Error("Oversize bundle");bundle=JSON.parse(buffer.subarray(0,bytesRead).toString("utf8"));}finally{await file.close();}
    const manifest=JSON.parse(await fs.readFile(new URL("../config/base-mainnet.json",import.meta.url),"utf8"));
    const report=await rehearseFoundation({bundle,rpcUrl:env.BASE_RPC_URL,binaryPath:env.BASE_ANVIL_BIN,manifest});
    await fs.writeFile(args[1],JSON.stringify(report,null,2)+"\n",{flag:"wx",mode:0o600});
    return {status:report.status,planDigest:report.planDigest,mainnetTransactionsSent:0,releaseApproved:false};
  }catch{return {status:"failed",releaseApproved:false,mainnetTransactionsSent:0,message:"Local fork rehearsal failed. Check the private bundle, source build, canonical fork block, RPC read access and Base Anvil binary. Existing output files are never overwritten."};}
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const report=await runRehearsal();process.stdout.write(JSON.stringify(report,null,2)+"\n");if(report.status==="failed")process.exitCode=1;
}
