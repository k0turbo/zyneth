import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {JsonRpcProvider,getAddress,toQuantity} from "ethers";
import {compileBuild} from "../../scripts/compile.mjs";
import {buildFoundationPlan} from "../../backend/mainnet-deployment.mjs";
import {rehearseFoundation} from "../../scripts/rehearse-mainnet.mjs";

test("unsigned foundation rehearses exact production runtime and pause on real pinned Base dependencies",{timeout:180000},async()=>{
  const manifest=JSON.parse(fs.readFileSync(new URL("../../config/base-mainnet.json",import.meta.url),"utf8")),build=compileBuild();
  if(!process.env.BASE_RPC_URL||!process.env.BASE_ANVIL_BIN)throw Error("Explicit Base fork configuration is required");
  const provider=new JsonRpcProvider(process.env.BASE_RPC_URL,undefined,{cacheTimeout:-1,batchMaxCount:1});
  try{
    const deployer=getAddress("0x000000000000000000000000000000000000bEEF"),tag=toQuantity(manifest.forkBlock);
    const nonce=Number(BigInt(await provider.send("eth_getTransactionCount",[deployer,tag])));
    const block=await provider.send("eth_getBlockByNumber",[tag,false]);
    const plan=await buildFoundationPlan({request:{version:1,chainId:8453,deployer,administrator:deployer},nonce,build,manifest});
    const result=await rehearseFoundation({bundle:{plan,standardJsonInput:build.input,preflight:{block:{number:tag,hash:block.hash}}},
      build,manifest,rpcUrl:process.env.BASE_RPC_URL,binaryPath:process.env.BASE_ANVIL_BIN});
    assert.equal(result.status,"rehearsal_passed");assert.equal(result.mainnetTransactionsSent,0);assert.equal(result.releaseApproved,false);
    assert.equal(result.verification.executionPaused,true);assert.equal(result.verification.contracts.length,5);
    assert.ok(result.gasUsed.every(row=>BigInt(row.gasUsed)>0n));
  }finally{provider.destroy();}
});
