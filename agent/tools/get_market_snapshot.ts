import {defineTool} from "eve/tools";
import {assetListSchema} from "../../backend/thesis/policy.mjs";
import {invoke} from "../lib/invoke.js";

export default defineTool({description:"Read indicative quotes for 1 USDC into up to eight reviewed assets through approved DEX routes. Includes block and token decimals. Quotes do not establish fair value, share price, full-order liquidity, or guaranteed execution.",
  inputSchema:assetListSchema,execute:(input,ctx)=>invoke(ctx,(service,grant)=>service.market(input,grant))});
