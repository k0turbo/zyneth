import {defineTool} from "eve/tools";
import {assetListSchema} from "../../backend/thesis/policy.mjs";
import {invoke} from "../lib/invoke.js";

export default defineTool({description:"Read approved-route quotes either for assetIds (one USDC each) or explicit orders with tokenIn, tokenOut and amountIn in raw units. Use exact-size sell/buy quotes before proposing rebalance quantities and minimum output floors. Quotes are indicative, not independent fair value or guaranteed execution.",
  inputSchema:assetListSchema,execute:(input,ctx)=>invoke(ctx,(service,grant)=>service.market(input,grant))});
