import {ExecutionError,requireExecution} from "../errors.mjs";
import {authorizedContext,conversationSchema,cursorSchema,emptySchema,hash,messageSchema,reviewSchema,transactionSchema,uuid,vaultSelectionSchema} from "./schema.mjs";
import {projectEvent} from "./events.mjs";
import {WorkPool} from "./work-pool.mjs";
import {internalGrant} from "./portfolio.mjs";

const conversationView=row=>({id:row.id,context:row.context,status:row.status,createdAt:row.created_at});
const reviewView=row=>({id:row.id,kind:row.kind,expiresAt:row.expires_at,validatedAt:row.validated_at,payload:row.payload});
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
  const savePurchase=async(profile,conversation,proposalId,signal)=>{
    store.limit("purchase-review:"+profile.id,10);
    requireExecution(await portfolio.nonce(profile.wallet,conversation.context.vault)===conversation.initial_nonce,"INTENT_STALE","Vault changed since this deposit intent was authorized; start a new conversation",409);
    const proposal=store.proposal(conversation.id,proposalId);
    const result=await portfolio.purchase(conversation.context,proposal);
    requireExecution(await portfolio.nonce(profile.wallet,conversation.context.vault)===conversation.initial_nonce
      &&(result.kind!=="execute"||result.payload.expectedVaultNonce===conversation.initial_nonce),"INTENT_STALE","Vault changed during preparation; authorize a new deposit intent",409);
    signal.throwIfAborted();
    return store.saveReview({profileId:profile.id,conversationId:conversation.id,context:conversation.context,proposalId,...result});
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
    emptySchema.parse(req.body);store.limit("create-vault:"+profile.id,6);
    const result=await portfolio.createVault(profile.wallet);signal.throwIfAborted();
    return {review:reviewView(store.saveReview({profileId:profile.id,...result}))};
  }));
  app.get("/api/conversations",async req=>{const profile=current(req);return {conversations:store.conversations(profile.id).map(conversationView)};});
  app.post("/api/conversations",async req=>{
    agentAvailable();return owned(req,async(profile,signal)=>{
      const input=conversationSchema.parse(req.body),context=authorizedContext(profile.wallet,input);
      const initialNonce=await portfolio.nonce(profile.wallet,context.vault);
      const claim=store.beginConversation(input.id,profile.id,context,initialNonce);
      if(!claim.created){requireExecution(claim.row.status==="ready","CONVERSATION_UNCERTAIN","Setup is pending or uncertain; do not repeat this request",409);return {conversation:conversationView(claim.row)};}
      try{
        const sessionId=await agent.create(context,signal);signal.throwIfAborted();
        store.bindConversation(input.id,sessionId);return {conversation:conversationView(store.conversation(input.id,profile.id))};
      }catch{store.uncertainConversation(input.id);throw new ExecutionError("CONVERSATION_UNCERTAIN","Setup outcome is uncertain. Start a new conversation; no model message was sent",503);}
    });
  });
  app.post("/api/conversations/:id/messages",async req=>{
    agentAvailable();return owned(req,async(profile,signal)=>{
      const conversation=readyConversation(req.params.id,profile.id),input=messageSchema.parse(req.body);
      await portfolio.requireOwner(profile.wallet,conversation.context.vault);
      const claim=store.claimMessage(conversation.id,input.id,input.text);
      if(!claim.created){requireExecution(claim.status==="accepted"&&claim.receipt,"DELIVERY_UNCERTAIN","Message delivery is pending or uncertain. Read the conversation before sending again",409);return claim.receipt;}
      try{
        store.limit("message:"+profile.id,10);store.modelQuota(profile.id);
        const receipt=await agent.send(conversation,input.text,signal);
        store.settleMessage(conversation.id,input.id,"accepted",receipt);return receipt;
      }catch(error){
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
        signal.throwIfAborted();current(req);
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
  app.post("/api/conversations/:id/cancel",async req=>{
    agentAvailable();return owned(req,async(profile,signal)=>{
      emptySchema.parse(req.body);const conversation=readyConversation(req.params.id,profile.id);
      return agent.cancel(conversation,signal);
    });
  });
  app.post("/api/conversations/:id/reviews",async req=>owned(req,async(profile,signal)=>{
    const conversation=readyConversation(req.params.id,profile.id),{proposalId}=reviewSchema.parse(req.body);
    return {review:reviewView(await savePurchase(profile,conversation,proposalId,signal))};
  }));
  app.get("/api/reviews",async req=>{const profile=current(req);return {reviews:store.reviews(profile.id).map(row=>({id:row.id,kind:row.kind,expiresAt:row.expires_at,validatedAt:row.validated_at,createdAt:row.created_at}))};});
  app.get("/api/reviews/:id",async req=>{const profile=current(req);return {review:reviewView(store.review(uuid.parse(req.params.id),profile.id))};});
  app.post("/api/reviews/:id/refresh",async req=>owned(req,async(profile,signal)=>{
    emptySchema.parse(req.body);const review=store.review(uuid.parse(req.params.id),profile.id);
    if(review.kind==="create_vault"){
      store.limit("create-vault:"+profile.id,6);
      const result=await portfolio.createVault(profile.wallet);signal.throwIfAborted();return {review:reviewView(store.saveReview({profileId:profile.id,...result}))};
    }
    const conversation=readyConversation(review.conversation_id,profile.id);
    return {review:reviewView(await savePurchase(profile,conversation,review.proposal_id,signal))};
  }));
  app.post("/api/reviews/:id/validate",async req=>owned(req,async(profile,signal)=>{
    emptySchema.parse(req.body);const review=store.review(uuid.parse(req.params.id),profile.id),result=await portfolio.validate(profile,review);
    signal.throwIfAborted();store.validateReview(review.id);return result;
  }));
  app.get("/api/transactions",async req=>{const profile=current(req);return {transactions:store.transactions(profile.id).map(transactionView)};});
  app.post("/api/transactions",async req=>owned(req,async(profile,signal)=>{
    const input=transactionSchema.parse(req.body),review=store.review(input.reviewId,profile.id);
    requireExecution(review.validated_at!==null&&review.validated_at/1000<=review.expires_at,"REVIEW_REQUIRED","Validate the exact review before signing",409);
    const previous=store.findTransaction(input.hash,profile.id);
    requireExecution(!previous||previous.review_id===review.id,"TRANSACTION_MISMATCH","Transaction belongs to another review",409);
    const state=await portfolio.inspect(profile,review,input.hash,previous);signal.throwIfAborted();
    const row=store.track(input.hash,profile.id,review.id,state);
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
    if(review.kind==="create_vault"&&["reorged","reverted","rejected"].includes(state.status))store.clearCreation(transactionHash);
    if(state.vault&&!store.portfolio(profile.id))store.selectVault(profile.id,state.vault,transactionHash);
    return {transaction:transactionView(store.transaction(transactionHash,profile.id)),...state};
  }));
}
