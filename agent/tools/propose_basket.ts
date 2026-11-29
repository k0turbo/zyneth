import {defineTool} from "eve/tools";
import {proposalInputSchema} from "../../backend/thesis/policy.mjs";
import {invoke} from "../lib/invoke.js";
import {proposal} from "../lib/state.js";

export default defineTool({description:"Propose the user's requested creation, deposit, rebalance or full liquidation for agreement. Investments use five thesis-driven assets, three crypto/two stocks, weights 10000 bps and fresh evidence. Rebalances specify ordered quantities and output floors. Full liquidation uses allocations:[], exact full-balance sales, net USDC floors, return to the owner wallet and permanent closure. No preset strategy, signing or inferred consent.",
  inputSchema:proposalInputSchema,execute:(input,ctx)=>invoke(ctx,async(service,grant)=>{
    const saved=await service.propose(input,grant);proposal.update(()=>saved);return saved;
  })});
