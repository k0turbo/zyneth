import {defineTool} from "eve/tools";
import {proposalInputSchema} from "../../backend/thesis/policy.mjs";
import {invoke} from "../lib/invoke.js";
import {proposal} from "../lib/state.js";

export default defineTool({description:"Propose and explain the user's requested creation, deposit or rebalance for agreement. Choose thesis-driven percentages and, for rebalances, explicit ordered quantities and a slippage limit. No preset strategy. Exactly five assets, three crypto and two stocks, weights 10000 bps; fresh per-asset evidence and rationale. Cannot agree for the user or move funds.",
  inputSchema:proposalInputSchema,execute:(input,ctx)=>invoke(ctx,async(service,grant)=>{
    const saved=await service.propose(input,grant);proposal.update(()=>saved);return saved;
  })});
