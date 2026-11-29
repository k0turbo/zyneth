import {randomUUID} from "node:crypto";
import {proposalDigest} from "../../backend/thesis/policy.mjs";
export function agreedGrant(grant,proposal,{nonce="0"}={}){
  return {...grant,agreement:{id:randomUUID(),proposalId:proposal.id,termsHash:proposalDigest(proposal),
    nonce:grant.context.vault===null?null:nonce,expiresAt:proposal.expiresAt}};
}
