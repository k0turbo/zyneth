import {defineTool} from "eve/tools";
import {z} from "zod";
import {invoke} from "../lib/invoke.js";

export default defineTool({description:"Read the authorized vault's current positions, base-unit balances, decimals, nonce, and closed state. This does not compute NAV or whole-portfolio allocation weights.",
  inputSchema:z.object({}).strict(),execute:(_input,ctx)=>invoke(ctx,(service,grant)=>service.portfolio(grant))});
