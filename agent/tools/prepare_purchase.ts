import {defineTool} from "eve/tools";
import {z} from "zod";
import {prepareInputSchema} from "../../backend/thesis/policy.mjs";
import {invoke} from "../lib/invoke.js";
import {proposal} from "../lib/state.js";

export default defineTool({description:"Only after a current signed user agreement, prepare the exact saved creation, deposit or rebalance proposal. Rebalance uses explicitly agreed order quantities, never a fixed strategy. Returns a creation-review marker, exact USDC approval or simulated owner call. Cannot sign, broadcast, infer consent from prose or change the agreed terms.",
  inputSchema:prepareInputSchema,endsTurn:true,
  execute:(input,ctx)=>invoke(ctx,(service,grant)=>service.prepare(input,grant,proposal.get())),
  toModelOutput:output=>{const result=z.object({status:z.string(),proposalId:z.string()}).parse(output);return {type:"json",value:{...result,
    notice:"The application must present the complete authoritative tool result for wallet review. Nothing was signed or submitted."}};},
});
