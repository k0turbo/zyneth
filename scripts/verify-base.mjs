import fs from "node:fs";
import {JsonRpcProvider,keccak256} from "ethers";

const config=JSON.parse(fs.readFileSync(new URL("../config/base-mainnet.json",import.meta.url),"utf8"));
if(!process.env.BASE_RPC_URL)throw Error("Set BASE_RPC_URL to the Base RPC provider to verify.");
const provider=new JsonRpcProvider(process.env.BASE_RPC_URL,undefined,{batchMaxCount:1,cacheTimeout:-1});
try {
  if((await provider.getNetwork()).chainId!==BigInt(config.chainId))throw Error("RPC is not Base Mainnet");
  const block=await provider.getBlockNumber();
  for(const [name,entry] of Object.entries(config.contracts)) {
    const code=await provider.getCode(entry.address,block);
    if(keccak256(code)!==entry.codeHash)throw Error(`Unexpected deployed bytecode for ${name}; review before deployment.`);
    console.log(`${name}: verified at block ${block}`);
  }
} finally { provider.destroy(); }
