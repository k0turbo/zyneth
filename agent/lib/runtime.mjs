import fs from "node:fs/promises";
import {FetchRequest,JsonRpcProvider} from "ethers";
import {configSchema} from "../../backend/schema.mjs";
import {buildCatalog} from "../../backend/routes.mjs";
import {BaseRpcChain} from "../../backend/chain.mjs";
import {ExecutionPlanner} from "../../backend/planner.mjs";
import {ThesisService} from "../../backend/thesis/service.mjs";
import {loadResearch} from "../../backend/thesis/research.mjs";
import {requireProductionFeeRecipient} from "../../backend/trading-fees.mjs";
import {loadMarketReferences} from "../../backend/market-references.mjs";

let pending;
export function thesisRuntime() {
  if (!pending)pending=initialize().catch(error=>{pending=undefined;throw error;});
  return pending;
}
async function initialize() {
  const {BASE_RPC_URL,ZYNETH_EXECUTION_CONFIG,ZYNETH_RESEARCH_FILE}=process.env;
  if(!BASE_RPC_URL || !ZYNETH_EXECUTION_CONFIG || !ZYNETH_RESEARCH_FILE)throw Error("Private thesis runtime configuration is missing");
  const url=new URL(BASE_RPC_URL);
  if(url.protocol!=="https:" && !(url.protocol==="http:" && ["localhost","127.0.0.1","[::1]"].includes(url.hostname)))throw Error("Invalid RPC transport");
  const config=configSchema.parse(JSON.parse(await fs.readFile(ZYNETH_EXECUTION_CONFIG,"utf8")));
  if(config.usdc.toLowerCase()!=="0x833589fcd6edb6e08f4c7c32d4f71b54bda02913")throw Error("Settlement must be Base USDC");
  requireProductionFeeRecipient(config);
  const catalog=buildCatalog(config),request=new FetchRequest(BASE_RPC_URL);request.timeout=12000;
  const provider=new JsonRpcProvider(request,undefined,{cacheTimeout:-1,batchMaxCount:1});
  const chain=new BaseRpcChain(provider,config,catalog),planner=new ExecutionPlanner(config,chain);
  try{
    const references=process.env.ZYNETH_MARKET_REFERENCES_FILE?await loadMarketReferences(process.env.ZYNETH_MARKET_REFERENCES_FILE,
      {chain,catalog,coingeckoApiKey:process.env.COINGECKO_API_KEY}):null;
    return new ThesisService({planner,references,research:()=>loadResearch(ZYNETH_RESEARCH_FILE,catalog)});
  }catch(error){provider.destroy();throw error;}
}
