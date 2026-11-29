import {defineTool} from "eve/tools";
import {assetListSchema} from "../../backend/thesis/policy.mjs";
import {invoke} from "../lib/invoke.js";

export default defineTool({description:"Read approved-route quotes for assetIds (one USDC each) or explicit orders in raw units. Includes separately configured exact-token Chainlink/CoinGecko observations with source and timestamps. No market-hours cutoff, automatic fallback or unapproved numeric safety policy. DEX-derived data is not independent fair value. Use exact-size quotes for agreed quantities and floors; no guaranteed execution.",
  inputSchema:assetListSchema,execute:(input,ctx)=>invoke(ctx,(service,grant)=>service.market(input,grant))});
