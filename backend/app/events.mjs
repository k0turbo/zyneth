import {z} from "zod";
import {fingerprint,grantFingerprint,proposalInputSchema,proposalDigest} from "../thesis/policy.mjs";
import {internalGrant} from "./portfolio.mjs";
import {requireExecution} from "../errors.mjs";
import {tradingFeeSchema} from "../trading-fees.mjs";

const hash=z.string().regex(/^0x[0-9a-f]{64}$/);
const outputSchema=z.object({id:hash,authorization:hash,researchId:hash,expiresAt:z.number().int().positive(),
  style:z.enum(["safe","volatile"]),mode:z.enum(["discuss","deposit","rebalance","liquidate"]),budgetUsdc:z.string(),status:z.literal("proposal"),
  action:z.enum(["create_vault","deposit","rebalance","liquidate"]),executionExplanation:z.string(),execution:z.unknown(),thesis:z.string(),allocations:z.array(z.unknown()),tradingFees:tradingFeeSchema});
const tools=new Set(["get_investment_universe","get_portfolio","get_market_snapshot","propose_basket","prepare_purchase"]);
const usageSchema=z.object({inputTokens:z.number().int().nonnegative(),outputTokens:z.number().int().nonnegative(),
  cacheReadTokens:z.number().int().nonnegative(),cacheWriteTokens:z.number().int().nonnegative(),costUsd:z.number().nonnegative().optional()});

/// Project durable SDK facts, never assistant JSON or reasoning, into the private application API.
export function projectEvent(store,conversation,event){
  const data=event.data??{},position=event.meta?.position;
  const id=position?position.line+":"+position.index:null;
  if(event.type==="usage.recorded"&&data.kind==="model"){
    const parsed=usageSchema.safeParse(data.usage);if(!parsed.success)return null;
    return {id,type:"model_usage",usage:{...parsed.data,costUsd:parsed.data.costUsd??null},source:"provider_reported",billingCreditBalance:false};
  }
  if(event.type==="interaction.opened"&&data.request?.kind==="budget")
    return {id,type:"usage_limit",state:"paused",reason:"session_usage_guard",message:"AI usage limit reached; this conversation is paused."};
  if(event.type==="turn.paused")return {id,type:"turn_paused",reason:"awaiting_interaction"};
  if(event.type==="call.requested"&&data.capability?.kind==="tool"&&tools.has(data.capability.name)&&typeof data.callId==="string"){
    store.rememberCall(conversation.id,data.callId,data.capability.name);
    return {id,type:"activity",callId:data.callId,tool:data.capability.name,status:"started"};
  }
  if(event.type==="call.settled"){
    const name=store.callName(conversation.id,data.callId);
    if(!name)return null;
    if(data.outcome!=="completed")return {id,type:"activity",callId:data.callId,tool:name,status:"failed"};
    if(name==="propose_basket"){
      if(data.output?.action===undefined||data.output?.tradingFees===undefined)return null; // Legacy artifacts require a fresh fee-disclosed proposal.
      const value=outputSchema.parse(data.output),proposal=proposalInputSchema.parse({action:value.action,thesis:value.thesis,executionExplanation:value.executionExplanation,allocations:value.allocations,execution:value.execution}),authorization=grantFingerprint(internalGrant(conversation.context));
      if(value.authorization!==authorization)return null; // Historical intent: never restore it as the current actionable proposal.
      requireExecution(value.style===conversation.context.style&&value.mode===conversation.context.mode
        &&value.budgetUsdc===conversation.context.budgetUsdc&&value.id===fingerprint({authorization,researchId:value.researchId,proposal,tradingFees:value.tradingFees}),
        "INVALID_AGENT_RESPONSE","Proposal does not match the authorized conversation",503);
      const saved={...value,...proposal};saved.agreementDigest=proposalDigest(saved);store.saveProposal(conversation.id,saved,position);
      return {id,type:"proposal",proposal:saved};
    }
    if(name==="prepare_purchase"){
      const proposalId=data.output?.proposalId;
      if(typeof proposalId!=="string")return null;
      store.proposal(conversation.id,proposalId);
      // Do not forward upstream calldata. A separate owned review request revalidates the proposal.
      return {id,type:"purchase_prepared",proposalId,status:"review_required"};
    }
    return {id,type:"activity",callId:data.callId,tool:name,status:"completed"};
  }
  if(event.type==="content.completed"&&data.kind==="text"&&data.phase==="reply"&&typeof data.value==="string"){
    return {id,type:"assistant_message",partId:data.partId,text:data.value.slice(0,48000)};
  }
  if(event.type==="delivery.consumed"){
    const text=(data.parts??[]).filter(part=>part.kind==="text"&&typeof part.text==="string").map(part=>part.text).join("\n");
    return text?{id,type:"user_message",deliveryId:data.deliveryId,text:text.slice(0,12000)}:null;
  }
  if(event.type==="turn.settled")return {id,type:"turn_completed",outcome:["completed","failed","cancelled"].includes(data.outcome)?data.outcome:"unknown"};
  return null;
}
