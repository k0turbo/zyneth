import fs from "node:fs/promises";
import {fileURLToPath} from "node:url";
import {resolve} from "node:path";
import {FetchRequest,JsonRpcProvider} from "ethers";
import {configSchema} from "../backend/schema.mjs";
import {buildCatalog} from "../backend/routes.mjs";
import {BaseRpcChain} from "../backend/chain.mjs";
import {ExecutionPlanner} from "../backend/planner.mjs";
import {requireProductionFeeRecipient} from "../backend/trading-fees.mjs";
import {loadResearch} from "../backend/thesis/research.mjs";
import {checkDeployment} from "../backend/deployment-check.mjs";

export async function deploymentReport(env=process.env){
  let provider;
  try{
    if(!env.BASE_RPC_URL||!env.ZYNETH_EXECUTION_CONFIG)throw Error("Missing configuration");
    const url=new URL(env.BASE_RPC_URL);
    if(url.protocol!=="https:"&&!(url.protocol==="http:"&&["127.0.0.1","localhost","[::1]"].includes(url.hostname)))throw Error("Invalid transport");
    const config=configSchema.parse(JSON.parse(await fs.readFile(env.ZYNETH_EXECUTION_CONFIG,"utf8")));
    if(config.usdc.toLowerCase()!=="0x833589fcd6edb6e08f4c7c32d4f71b54bda02913")throw Error("Invalid settlement");
    requireProductionFeeRecipient(config);
    const request=new FetchRequest(env.BASE_RPC_URL);request.timeout=12000;
    // Avoid background network-detection output; BaseRpcChain explicitly verifies eth_chainId.
    provider=new JsonRpcProvider(request,8453,{staticNetwork:true,cacheTimeout:-1,batchMaxCount:1});
    const catalog=buildCatalog(config),planner=new ExecutionPlanner(config,new BaseRpcChain(provider,config,catalog));
    const research=env.ZYNETH_RESEARCH_FILE?await loadResearch(env.ZYNETH_RESEARCH_FILE,catalog):null;
    return await checkDeployment(planner,{research});
  }catch{
    return {status:"failed",releaseApproved:false,message:"Deployment verification failed. Check private runtime configuration, RPC availability and reviewed deployment bindings."};
  }finally{provider?.destroy();}
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const report=await deploymentReport();process.stdout.write(JSON.stringify(report,null,2)+"\n");
  if(report.status!=="configuration_verified"||!report.tradingConfigurationAvailable)process.exitCode=1;
}
