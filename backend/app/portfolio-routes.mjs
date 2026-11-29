import {ExecutionError,requireExecution} from "../errors.mjs";
import {authorizedContext,conversationSchema,cursorSchema,emptySchema,hash,messageSchema,reviewSchema,transactionSchema,uuid,vaultSelectionSchema,agreementRequestSchema,intentSchema,referenceQuerySchema} from "./schema.mjs";
import {randomUUID} from "node:crypto";
import {proposalDigest,fingerprint} from "../thesis/policy.mjs";
import {projectEvent} from "./events.mjs";
import {WorkPool} from "./work-pool.mjs";
import {internalGrant} from "./portfolio.mjs";

const conversationView=row=>({id:row.id,context:row.context,status:row.status,createdAt:row.created_at});
const reviewView=row=>({id:row.id,kind:row.kind,agreementId:row.agreement_id,expiresAt:row.expires_at,validatedAt:row.validated_at,payload:row.payload});
const transactionView=row=>({hash:row.hash,reviewId:row.review_id,status:row.status,blockNumber:row.block_number,createdAt:row.created_at,updatedAt:row.updated_at});

export function registerPortfolioRoutes(app,{store,current,portfolio,agent,pool=new WorkPool()}){
  const available=()=>requireExecution(portfolio,"PORTFOLIO_UNAVAILABLE","Portfolio integration is not configured",503);
  const agentAvailable=()=>{available();requireExecution(agent,"AGENT_UNAVAILABLE","Private agent integration is not configured",503);};
  const owned=async(req,work)=>{
    const profile=current(req);available();
    return pool.run(profile.id,async signal=>{
      const result=await work(profile,signal);
      signal.throwIfAborted();requireExecution(current(req).id===profile.id,"UNAUTHORIZED","Sign in to continue",401);
      return result;
    });
  };
  const readyConversation=(id,profileId)=>{
    const row=store.conversation(uuid.parse(id),profileId);
    requireExecution(row.status==="ready"&&row.session_id,"CONVERSATION_UNCERTAIN","Conversation setup is incomplete; start a new conversation",409);
    return row;
  };
  const currentIntent=(conversation,profileId)=>requireExecution(fingerprint(store.conversation(conversation.id,profileId).context)===fingerprint(conversation.context),
    "INTENT_STALE","Intent changed while this request was running; refresh the conversation",409);
  const savePurchase=async(profile,conversation,proposalId,agreementId,signal)=>{
    store.limit("purchase-review:"+profile.id,10);
    requireExecution((await portfolio.nonce(profile.wallet,conversation.context.vault)??"uncreated")===conversation.initial_nonce,"INTENT_STALE","Vault changed; authorize the next intent in this conversation",409);
    const proposal=store.proposal(conversation.id,proposalId);
    const agreement=store.agreement(agreementId,profile.id,conversation.id);
    requireExecution(agreement.proposalId===proposalId&&agreement.termsHash===proposalDigest(proposal),"AGREEMENT_REQUIRED","Agreement does not match these proposal terms",409);
    const result=await portfolio.purchase(conversation.context,proposal,agreement);
    requireExecution((await portfolio.nonce(profile.wallet,conversation.context.vault)??"uncreated")===conversation.initial_nonce
      &&(!["execute","liquidate"].includes(result.kind)||result.payload.expectedVaultNonce===conversation.initial_nonce),"INTENT_STALE","Vault changed during preparation; authorize a new intent",409);
    signal.throwIfAborted();
    currentIntent(conversation,profile.id);
    store.agreement(agreementId,profile.id,conversation.id);
    return store.saveReview({profileId:profile.id,conversationId:conversation.id,agreementId,context:conversation.context,proposalId,...result});
  };
  const validateAgreement=(profile,review)=>{
    requireExecution(review.agreement_id&&review.conversation_id,"AGREEMENT_REQUIRED","This review requires a current user agreement",409);
    const agreement=store.agreement(review.agreement_id,profile.id,review.conversation_id),proposal=store.proposal(review.conversation_id,review.proposal_id);
    requireExecution(agreement.termsHash===proposalDigest(proposal),"AGREEMENT_REQUIRED","Proposal terms changed",409);
  };
  const bindCreation=async(profile,review,state,signal)=>{
    if(!state.vault||!review.conversation_id)return;
    const conversation=store.conversation(review.conversation_id,profile.id);
    if(conversation.context.vault!==null)return;
    const nonce=await portfolio.nonce(profile.wallet,state.vault);signal.throwIfAborted();
    store.reviseIntent(conversation.id,profile.id,{...conversation.context,intentId:randomUUID(),vault:state.vault},nonce);
  };
  app.get("/api/vaults",async req=>owned(req,async profile=>portfolio.listVaults(profile.wallet,cursorSchema.parse(req.query).cursor)));
  app.get("/api/wallet",async req=>owned(req,async profile=>portfolio.wallet(profile.wallet)));
  app.get("/api/portfolio",async req=>owned(req,async profile=>{
    const selected=store.portfolio(profile.id);return {selectedVault:selected?.vault??null,portfolio:selected?await portfolio.portfolio(profile.wallet,selected.vault):null};
  }));
  app.post("/api/me/vault",async req=>owned(req,async(profile,signal)=>{
    const {vault}=vaultSelectionSchema.parse(req.body);await portfolio.requireOwner(profile.wallet,vault);signal.throwIfAborted();
    store.selectVault(profile.id,vault);return {selectedVault:vault};
  }));
  app.get("/api/profiles/:handle/portfolio",async req=>{
    const row=store.publicProfile(req.params.handle);requireExecution(row,"NOT_FOUND","Profile not found",404);available();
    return pool.run("public:"+row.id,async signal=>{
      const selected=store.portfolio(row.id),data=selected?await portfolio.portfolio(row.wallet,selected.vault):null;
      signal.throwIfAborted();requireExecution(store.profile(row.id)?.is_public===1,"NOT_FOUND","Profile not found",404);
      return {handle:store.profile(row.id).handle,selectedVault:selected?.vault??null,portfolio:data};
    });
  });
  app.post("/api/vaults/prepare",async req=>owned(req,async(profile,signal)=>{
    const {conversationId,...body}=req.body??{},input=reviewSchema.parse(body),conversation=readyConversation(uuid.parse(conversationId),profile.id);
    requireExecution(store.proposal(conversation.id,input.proposalId).action==="create_vault","INVALID_ACTION","A user-agreed agent creation proposal is required",409);
    return {review:reviewView(await savePurchase(profile,conversation,input.proposalId,input.agreementId,signal))};
  }));
  app.get("/api/conversations",async req=>{const profile=current(req);return {conversations:store.conversations(profile.id).map(conversationView)};});
  app.post("/api/conversations",async req=>{
    agentAvailable();return owned(req,async(profile,signal)=>{
      const input=conversationSchema.parse(req.body),context=authorizedContext(profile.wallet,input);
      const initialNonce=await portfolio.nonce(profile.wallet,context.vault)??"uncreated";
      const claim=store.beginConversation(input.id,profile.id,context,initialNonce);
      if(!claim.created){requireExecution(claim.row.status==="ready","CONVERSATION_UNCERTAIN","Setup is pending or uncertain; do not repeat this request",409);return {conversation:conversationView(claim.row)};}
      try{
        const sessionId=await agent.create(context,signal);signal.throwIfAborted();
        store.bindConversation(input.id,sessionId);return {conversation:conversationView(store.conversation(input.id,profile.id))};
      }catch{store.uncertainConversation(input.id);throw new ExecutionError("CONVERSATION_UNCERTAIN","Setup outcome is uncertain. Start a new conversation; no model message was sent",503);}
    });
  });
  app.post("/api/conversations/:id/intent",async req=>owned(req,async(profile,signal)=>{
    const conversation=readyConversation(req.params.id,profile.id),input=intentSchema.parse(req.body);
    const context=authorizedContext(profile.wallet,{...input,id:randomUUID(),vault:conversation.context.vault});
    const nonce=await portfolio.nonce(profile.wallet,context.vault)??"uncreated";signal.throwIfAborted();
    return {conversation:conversationView(store.reviseIntent(conversation.id,profile.id,context,nonce))};
  }));
  app.post("/api/conversations/:id/agreements",async req=>owned(req,async(profile,signal)=>{
    const conversation=readyConversation(req.params.id,profile.id),input=agreementRequestSchema.parse(req.body),proposal=store.proposal(conversation.id,input.proposalId);
    requireExecution(input.agreementDigest===proposalDigest(proposal),"AGREEMENT_TERMS_CHANGED","Agree to the exact displayed proposal",409);
    await portfolio.thesis.checkProposal({proposalId:proposal.id},internalGrant(conversation.context),proposal);
    const nonce=await portfolio.nonce(profile.wallet,conversation.context.vault);
    requireExecution((nonce??"uncreated")===conversation.initial_nonce,"INTENT_STALE","Authorize the current vault state first",409);
    signal.throwIfAborted();current(req);currentIntent(conversation,profile.id);
    return {agreement:store.agree(profile.id,conversation.id,proposal,nonce)};
  }));
  app.post("/api/conversations/:id/agreements/:agreementId/revoke",async req=>{
    const profile=current(req);emptySchema.parse(req.body);const conversation=readyConversation(req.params.id,profile.id);
    store.revokeAgreement(uuid.parse(req.params.agreementId),profile.id,conversation.id);return {revoked:true};
  });
  app.post("/api/conversations/:id/messages",async req=>{
    agentAvailable();return owned(req,async(profile,signal)=>{
      const conversation=readyConversation(req.params.id,profile.id),input=messageSchema.parse(req.body);
      await portfolio.requireOwner(profile.wallet,conversation.context.vault);currentIntent(conversation,profile.id);
      const previous=store.existingMessage(conversation.id,input.id,input.text);
      if(previous){requireExecution(previous.status==="accepted"&&previous.receipt,"DELIVERY_UNCERTAIN","Message delivery is pending or uncertain; read the conversation before resending",409);return previous.receipt;}
      const agreement=input.agreementId?store.agreement(input.agreementId,profile.id,conversation.id):null;
      const claim=store.claimMessage(conversation.id,input.id,input.text);
      if(!claim.created){requireExecution(claim.status==="accepted"&&claim.receipt,"DELIVERY_UNCERTAIN","Message delivery is pending or uncertain. Read the conversation before sending again",409);return claim.receipt;}
      let attempted=false;
      try{
        if(!agreement)store.revokeAgreements(conversation.id);
        store.limit("message:"+profile.id,10);store.chargeMessage(profile.id,conversation.id,input.id);attempted=true;
        const receipt=await agent.send({...conversation,agreement},input.text,signal);
        store.settleMessage(conversation.id,input.id,"accepted",receipt);return receipt;
      }catch(error){
        if(!attempted){store.releaseUnsentMessage(conversation.id,input.id);throw error;}
        store.settleMessage(conversation.id,input.id,"uncertain");
        if(error instanceof ExecutionError&&error.statusCode===429)throw error;
        throw new ExecutionError("DELIVERY_UNCERTAIN","Message may have been accepted. Read the conversation before sending again",503);
      }
    });
  });
  app.get("/api/conversations/:id/events",async req=>{
    agentAvailable();return owned(req,async(profile,signal)=>{
      const conversation=readyConversation(req.params.id,profile.id),{cursor}=cursorSchema.parse(req.query),events=[];
      const nextCursor=await agent.read(conversation,cursor,event=>{
        signal.throwIfAborted();current(req);currentIntent(conversation,profile.id);
        let projected;
        try{projected=projectEvent(store,conversation,event);}
        catch(error){if(error.name==="ZodError")throw new ExecutionError("INVALID_AGENT_RESPONSE","Agent output did not match the reviewed schema",503);throw error;}
        if(projected)events.push(projected);
      },signal);
      return {events,nextCursor};
    });
  });
  app.get("/api/conversations/:id/research",async req=>owned(req,async profile=>{
    const conversation=readyConversation(req.params.id,profile.id);
    return {universe:await portfolio.thesis.universe(internalGrant(conversation.context))};
  }));
  app.get("/api/conversations/:id/market-references",async req=>owned(req,async(profile,signal)=>{
    const conversation=readyConversation(req.params.id,profile.id),query=referenceQuerySchema.parse(req.query);
    store.limit("references:"+profile.id,20);
    const references=await portfolio.thesis.referencePrices({assetIds:query.assetIds.split(",")},internalGrant(conversation.context),{signal});
    currentIntent(conversation,profile.id);return {references};
  }));
  app.post("/api/conversations/:id/cancel",async req=>{
    agentAvailable();return owned(req,async(profile,signal)=>{
      emptySchema.parse(req.body);const conversation=readyConversation(req.params.id,profile.id);
      return agent.cancel(conversation,signal);
    });
  });
  app.post("/api/conversations/:id/reviews",async req=>owned(req,async(profile,signal)=>{
    const conversation=readyConversation(req.params.id,profile.id),{proposalId,agreementId}=reviewSchema.parse(req.body);
    return {review:reviewView(await savePurchase(profile,conversation,proposalId,agreementId,signal))};
  }));
  app.get("/api/reviews",async req=>{const profile=current(req);return {reviews:store.reviews(profile.id).map(row=>({id:row.id,kind:row.kind,expiresAt:row.expires_at,validatedAt:row.validated_at,createdAt:row.created_at}))};});
  app.get("/api/reviews/:id",async req=>{const profile=current(req);return {review:reviewView(store.review(uuid.parse(req.params.id),profile.id))};});
  app.post("/api/reviews/:id/refresh",async req=>owned(req,async(profile,signal)=>{
    emptySchema.parse(req.body);const review=store.review(uuid.parse(req.params.id),profile.id);
    validateAgreement(profile,review);
    const conversation=readyConversation(review.conversation_id,profile.id);
    return {review:reviewView(await savePurchase(profile,conversation,review.proposal_id,review.agreement_id,signal))};
  }));
  app.post("/api/reviews/:id/validate",async req=>owned(req,async(profile,signal)=>{
    emptySchema.parse(req.body);const review=store.review(uuid.parse(req.params.id),profile.id);validateAgreement(profile,review);
    const result=await portfolio.validate(profile,review);
    signal.throwIfAborted();validateAgreement(profile,review);store.validateReview(review.id);return result;
  }));
  app.get("/api/transactions",async req=>{const profile=current(req);return {transactions:store.transactions(profile.id).map(transactionView)};});
  app.post("/api/transactions",async req=>owned(req,async(profile,signal)=>{
    const input=transactionSchema.parse(req.body),review=store.review(input.reviewId,profile.id);
    requireExecution(review.validated_at!==null&&review.validated_at/1000<=review.expires_at,"REVIEW_REQUIRED","Validate the exact review before signing",409);
    const previous=store.findTransaction(input.hash,profile.id);
    requireExecution(!previous||previous.review_id===review.id,"TRANSACTION_MISMATCH","Transaction belongs to another review",409);
    const state=await portfolio.inspect(profile,review,input.hash,previous);signal.throwIfAborted();
    const row=store.track(input.hash,profile.id,review.id,state);
    await bindCreation(profile,review,state,signal);
    if(state.vault&&!store.portfolio(profile.id))store.selectVault(profile.id,state.vault,input.hash);
    return {transaction:transactionView(row),...state};
  }));
  app.get("/api/transactions/:hash",async req=>owned(req,async(profile,signal)=>{
    const transactionHash=hash.parse(req.params.hash),row=store.transaction(transactionHash,profile.id),review=store.review(row.review_id,profile.id);
    let state;
    try{state=await portfolio.inspect(profile,review,transactionHash,row);}catch(error){
      if(error.code!=="TRANSACTION_MISMATCH")throw error;
      state={status:"rejected"};
    }
    signal.throwIfAborted();store.updateTransaction(transactionHash,state);
    await bindCreation(profile,review,state,signal);
    if(review.kind==="create_vault"&&["reorged","reverted","rejected"].includes(state.status))store.clearCreation(transactionHash);
    if(state.vault&&!store.portfolio(profile.id))store.selectVault(profile.id,state.vault,transactionHash);
    return {transaction:transactionView(store.transaction(transactionHash,profile.id)),...state};
  }));
}
