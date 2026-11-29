import {defineTool} from "eve/tools";
import {proposalInputSchema} from "../../backend/thesis/policy.mjs";
import {invoke} from "../lib/invoke.js";
import {proposal} from "../lib/state.js";

export default defineTool({description:"Validate and save a five-asset proposal: three crypto and two stocks, weights totaling 10000 bps, current risk policy, and fresh evidence IDs belonging to each asset. Rationale must explain narrative fit and material risks. Owner, budget, style and vault are fixed by application authorization.",
  inputSchema:proposalInputSchema,execute:(input,ctx)=>invoke(ctx,async(service,grant)=>{
    const saved=await service.propose(input,grant);proposal.update(()=>saved);return saved;
  })});
