import {defineTool} from "eve/tools";
import {z} from "zod";
import {prepareInputSchema} from "../../backend/thesis/policy.mjs";
import {invoke} from "../lib/invoke.js";
import {proposal} from "../lib/state.js";

export default defineTool({description:"Prepare the saved proposal using the application-authorized USDC deposit. Returns an exact approval request or fully simulated owner transaction. Discussion-only contexts cannot prepare purchases. No signing, broadcasting, or asset transfer occurs. The wallet must review the actual tool result, not assistant text.",
  inputSchema:prepareInputSchema,endsTurn:true,
  execute:(input,ctx)=>invoke(ctx,(service,grant)=>service.prepare(input,grant,proposal.get())),
  toModelOutput:output=>{const result=z.object({status:z.string(),proposalId:z.string()}).parse(output);return {type:"json",value:{...result,
    notice:"The application must present the complete authoritative tool result for wallet review. Nothing was signed or submitted."}};},
});
