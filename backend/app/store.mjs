import {DatabaseSync} from "node:sqlite";
import {randomBytes,randomUUID,createHash} from "node:crypto";
import {requireExecution} from "../errors.mjs";
import {proposalDigest} from "../thesis/policy.mjs";

export const digest=value=>createHash("sha256").update(value).digest("hex");

export class AppStore {
  constructor(filename) {
    this.db=new DatabaseSync(filename);
    this.db.exec(`PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS app_profiles(id TEXT PRIMARY KEY,privy_id TEXT NOT NULL UNIQUE,wallet TEXT NOT NULL UNIQUE,wallet_id TEXT NOT NULL,
        handle TEXT NOT NULL UNIQUE COLLATE NOCASE,display_name TEXT NOT NULL,bio TEXT NOT NULL DEFAULT '',theme TEXT NOT NULL DEFAULT 'violet',
        is_public INTEGER NOT NULL DEFAULT 1,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS app_handles(handle TEXT PRIMARY KEY COLLATE NOCASE,profile_id TEXT NOT NULL REFERENCES app_profiles(id));
      CREATE TABLE IF NOT EXISTS app_sessions(token_hash TEXT PRIMARY KEY,profile_id TEXT NOT NULL REFERENCES app_profiles(id),sid_hash TEXT NOT NULL,
        expires_at INTEGER NOT NULL,provider_expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS app_revoked_sessions(sid_hash TEXT PRIMARY KEY,expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS app_limits(key TEXT PRIMARY KEY,window INTEGER NOT NULL,hits INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS app_portfolios(profile_id TEXT PRIMARY KEY REFERENCES app_profiles(id),vault TEXT NOT NULL,creation_hash TEXT);
      CREATE TABLE IF NOT EXISTS app_conversations(id TEXT PRIMARY KEY,profile_id TEXT NOT NULL REFERENCES app_profiles(id),context TEXT NOT NULL,
        initial_nonce TEXT NOT NULL,session_id TEXT UNIQUE,status TEXT NOT NULL DEFAULT 'preparing',created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS app_messages(conversation_id TEXT NOT NULL REFERENCES app_conversations(id),id TEXT NOT NULL,content_hash TEXT NOT NULL,
        status TEXT NOT NULL,receipt TEXT,PRIMARY KEY(conversation_id,id));
      CREATE TABLE IF NOT EXISTS app_calls(conversation_id TEXT NOT NULL REFERENCES app_conversations(id),id TEXT NOT NULL,name TEXT NOT NULL,PRIMARY KEY(conversation_id,id));
      CREATE TABLE IF NOT EXISTS app_proposals(conversation_id TEXT NOT NULL REFERENCES app_conversations(id),id TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(conversation_id,id));
      CREATE TABLE IF NOT EXISTS app_proposal_heads(conversation_id TEXT PRIMARY KEY REFERENCES app_conversations(id),line INTEGER NOT NULL,position INTEGER NOT NULL,proposal_id TEXT NOT NULL,terms_hash TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS app_agreements(id TEXT PRIMARY KEY,profile_id TEXT NOT NULL REFERENCES app_profiles(id),conversation_id TEXT NOT NULL REFERENCES app_conversations(id),
        proposal_id TEXT NOT NULL,terms_hash TEXT NOT NULL,nonce TEXT,expires_at INTEGER NOT NULL,approved_at INTEGER NOT NULL,revoked_at INTEGER);
      CREATE TABLE IF NOT EXISTS app_reviews(id TEXT PRIMARY KEY,profile_id TEXT NOT NULL REFERENCES app_profiles(id),conversation_id TEXT REFERENCES app_conversations(id),
        kind TEXT NOT NULL,context TEXT NOT NULL,proposal_id TEXT,payload TEXT NOT NULL,expires_at INTEGER NOT NULL,validated_at INTEGER,created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS app_transactions(hash TEXT PRIMARY KEY,profile_id TEXT NOT NULL REFERENCES app_profiles(id),review_id TEXT NOT NULL REFERENCES app_reviews(id),
        status TEXT NOT NULL,nonce TEXT,block_number INTEGER,block_hash TEXT,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS app_model_usage(profile_id TEXT NOT NULL REFERENCES app_profiles(id),day INTEGER NOT NULL,hits INTEGER NOT NULL,PRIMARY KEY(profile_id,day));
      CREATE TABLE IF NOT EXISTS app_ai_allowances(profile_id TEXT PRIMARY KEY REFERENCES app_profiles(id),balance INTEGER NOT NULL CHECK(balance>=0),accrued_day INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS app_ai_message_debits(conversation_id TEXT NOT NULL,id TEXT NOT NULL,profile_id TEXT NOT NULL REFERENCES app_profiles(id),
        PRIMARY KEY(conversation_id,id),FOREIGN KEY(conversation_id,id) REFERENCES app_messages(conversation_id,id));
      CREATE INDEX IF NOT EXISTS app_conversations_owner ON app_conversations(profile_id,created_at DESC);
      CREATE INDEX IF NOT EXISTS app_reviews_owner ON app_reviews(profile_id,created_at DESC);
      CREATE INDEX IF NOT EXISTS app_transactions_owner ON app_transactions(profile_id,created_at DESC);
    `);
    if(!this.db.prepare("PRAGMA table_info(app_reviews)").all().some(row=>row.name==="agreement_id"))
      this.db.exec("ALTER TABLE app_reviews ADD COLUMN agreement_id TEXT REFERENCES app_agreements(id)");
    // Activate the included allowance for existing accounts without double-granting today's legacy usage.
    const day=Math.floor(Date.now()/86400000);
    this.db.prepare(`INSERT INTO app_ai_allowances SELECT p.id,MAX(0,100-COALESCE(u.hits,0)),? FROM app_profiles p
      LEFT JOIN app_model_usage u ON u.profile_id=p.id AND u.day=? WHERE 1
      ON CONFLICT(profile_id) DO NOTHING`).run(day,day);
  }
  close(){this.db.close();}
  atomic(fn){this.db.exec("BEGIN IMMEDIATE");try{const result=fn();this.db.exec("COMMIT");return result;}catch(error){this.db.exec("ROLLBACK");throw error;}}
  profile(id){return this.db.prepare("SELECT * FROM app_profiles WHERE id=?").get(id);}
  ensureProfile(identity,now=Date.now()) {
    return this.atomic(()=>{
      const existing=this.db.prepare("SELECT * FROM app_profiles WHERE privy_id=?").get(identity.userId);
      if(existing){requireExecution(existing.wallet===identity.address && existing.wallet_id===identity.walletId,"WALLET_RECOVERY_REQUIRED","This account's portfolio wallet changed; recovery review is required",409);return existing;}
      const id=randomUUID(),handle="zyneth_"+randomBytes(5).toString("hex");
      this.db.prepare("INSERT INTO app_profiles(id,privy_id,wallet,wallet_id,handle,display_name,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)")
        .run(id,identity.userId,identity.address,identity.walletId,handle,handle,now,now);
      this.db.prepare("INSERT INTO app_ai_allowances VALUES(?,100,?)").run(id,Math.floor(now/86400000));
      this.db.prepare("INSERT INTO app_handles(handle,profile_id) VALUES(?,?)").run(handle,id);return this.profile(id);
    });
  }
  createSession(profileId,sid,providerExpiresAt,oldToken,now=Date.now()) {
    const sidHash=digest(sid);
    requireExecution(!this.db.prepare("SELECT 1 FROM app_revoked_sessions WHERE sid_hash=? AND expires_at>?").get(sidHash,now),"SESSION_REVOKED","Sign in again to continue",401);
    const token=randomBytes(32).toString("base64url"),expiresAt=Math.min(providerExpiresAt,now+15*60000);
    requireExecution(expiresAt>now,"TOKEN_EXPIRED","Sign in again to continue",401);
    this.atomic(()=>{
      if(oldToken)this.db.prepare("DELETE FROM app_sessions WHERE token_hash=?").run(digest(oldToken));
      this.db.prepare("INSERT INTO app_sessions VALUES(?,?,?,?,?)").run(digest(token),profileId,sidHash,expiresAt,providerExpiresAt);
    });return {token,expiresAt};
  }
  session(token,now=Date.now()) {
    if(!token)return null;
    return this.db.prepare(`SELECT p.*,s.expires_at AS session_expires_at FROM app_sessions s JOIN app_profiles p ON p.id=s.profile_id
      WHERE s.token_hash=? AND s.expires_at>? AND NOT EXISTS(SELECT 1 FROM app_revoked_sessions r WHERE r.sid_hash=s.sid_hash AND r.expires_at>?)`).get(digest(token),now,now)??null;
  }
  logout(token) {
    if(!token)return;this.atomic(()=>{
      const session=this.db.prepare("SELECT * FROM app_sessions WHERE token_hash=?").get(digest(token));
      if(session){this.db.prepare("INSERT INTO app_revoked_sessions VALUES(?,?) ON CONFLICT(sid_hash) DO UPDATE SET expires_at=MAX(expires_at,excluded.expires_at)").run(session.sid_hash,session.provider_expires_at);
        this.db.prepare("DELETE FROM app_sessions WHERE sid_hash=?").run(session.sid_hash);}
    });
  }
  revokeSid(sid,expiresAt) {
    const sidHash=digest(sid);
    this.atomic(()=>{
      this.db.prepare("INSERT INTO app_revoked_sessions VALUES(?,?) ON CONFLICT(sid_hash) DO UPDATE SET expires_at=MAX(expires_at,excluded.expires_at)").run(sidHash,expiresAt);
      this.db.prepare("DELETE FROM app_sessions WHERE sid_hash=?").run(sidHash);
    });
  }
  updateProfile(id,fields,now=Date.now()) {
    return this.atomic(()=>{
      const claimed=this.db.prepare("SELECT profile_id FROM app_handles WHERE handle=?").get(fields.handle);
      requireExecution(!claimed || claimed.profile_id===id,"HANDLE_TAKEN","That username is unavailable",409);
      this.db.prepare("INSERT INTO app_handles VALUES(?,?) ON CONFLICT(handle) DO NOTHING").run(fields.handle,id);
      this.db.prepare("UPDATE app_profiles SET handle=?,display_name=?,bio=?,theme=?,is_public=?,updated_at=? WHERE id=?")
        .run(fields.handle,fields.displayName,fields.bio,fields.theme,fields.isPublic?1:0,now,id);return this.profile(id);
    });
  }
  publicProfile(handle){return this.db.prepare("SELECT p.* FROM app_handles h JOIN app_profiles p ON p.id=h.profile_id WHERE h.handle=? AND p.is_public=1").get(handle);}
  publicProfiles(){return this.db.prepare("SELECT * FROM app_profiles WHERE is_public=1 ORDER BY created_at DESC LIMIT 24").all();}
  portfolio(profileId){return this.db.prepare("SELECT vault,creation_hash FROM app_portfolios WHERE profile_id=?").get(profileId)??null;}
  selectVault(profileId,vault,creationHash=null){this.db.prepare("INSERT INTO app_portfolios VALUES(?,?,?) ON CONFLICT(profile_id) DO UPDATE SET creation_hash=CASE WHEN app_portfolios.vault=excluded.vault THEN COALESCE(excluded.creation_hash,app_portfolios.creation_hash) ELSE excluded.creation_hash END,vault=excluded.vault").run(profileId,vault,creationHash);}
  clearCreation(hash){this.db.prepare("DELETE FROM app_portfolios WHERE creation_hash=?").run(hash);}
  conversation(id,profileId){
    const row=this.db.prepare("SELECT * FROM app_conversations WHERE id=? AND profile_id=?").get(id,profileId);
    requireExecution(row,"NOT_FOUND","Conversation not found",404);return {...row,context:JSON.parse(row.context)};
  }
  conversations(profileId){return this.db.prepare("SELECT id,context,status,created_at FROM app_conversations WHERE profile_id=? ORDER BY created_at DESC LIMIT 50").all(profileId).map(row=>({...row,context:JSON.parse(row.context)}));}
  beginConversation(id,profileId,context,initialNonce) {
    return this.atomic(()=>{
      const existing=this.db.prepare("SELECT 1 FROM app_conversations WHERE id=?").get(id);
      if(existing){const row=this.conversation(id,profileId);requireExecution(JSON.stringify(row.context)===JSON.stringify(context),"IDEMPOTENCY_CONFLICT","Conversation choices changed; use a new conversation",409);return {created:false,row};}
      this.limit("conversation:"+profileId,5);
      this.db.prepare("INSERT INTO app_conversations(id,profile_id,context,initial_nonce,created_at) VALUES(?,?,?,?,?)").run(id,profileId,JSON.stringify(context),initialNonce,Date.now());
      return {created:true,row:this.conversation(id,profileId)};
    });
  }
  bindConversation(id,sessionId){this.db.prepare("UPDATE app_conversations SET session_id=?,status='ready' WHERE id=? AND status='preparing'").run(sessionId,id);}
  uncertainConversation(id){this.db.prepare("UPDATE app_conversations SET status='uncertain' WHERE id=? AND status='preparing'").run(id);}
  reviseIntent(id,profileId,context,nonce){
    this.atomic(()=>{this.conversation(id,profileId);this.revokeAgreements(id);
      this.db.prepare("UPDATE app_conversations SET context=?,initial_nonce=? WHERE id=?").run(JSON.stringify(context),nonce,id);});
    return this.conversation(id,profileId);
  }
  claimMessage(conversationId,id,text){
    return this.atomic(()=>{
      const row=this.db.prepare("SELECT * FROM app_messages WHERE conversation_id=? AND id=?").get(conversationId,id),contentHash=digest(text);
      if(row){requireExecution(row.content_hash===contentHash,"IDEMPOTENCY_CONFLICT","Message ID was reused for different text",409);return {created:false,...row,receipt:row.receipt?JSON.parse(row.receipt):null};}
      this.db.prepare("INSERT INTO app_messages VALUES(?,?,?,'sending',NULL)").run(conversationId,id,contentHash);return {created:true};
    });
  }
  existingMessage(conversationId,id,text){
    const row=this.db.prepare("SELECT * FROM app_messages WHERE conversation_id=? AND id=?").get(conversationId,id);
    requireExecution(!row||row.content_hash===digest(text),"IDEMPOTENCY_CONFLICT","Message ID was reused for different text",409);
    return row?{...row,receipt:row.receipt?JSON.parse(row.receipt):null}:null;
  }
  releaseUnsentMessage(conversationId,id){
    this.atomic(()=>{
      const message=this.db.prepare("SELECT status FROM app_messages WHERE conversation_id=? AND id=?").get(conversationId,id);
      if(message?.status!=="sending")return;
      const debit=this.db.prepare("SELECT profile_id FROM app_ai_message_debits WHERE conversation_id=? AND id=?").get(conversationId,id);
      if(debit){this.db.prepare("UPDATE app_ai_allowances SET balance=balance+1 WHERE profile_id=?").run(debit.profile_id);
        this.db.prepare("DELETE FROM app_ai_message_debits WHERE conversation_id=? AND id=?").run(conversationId,id);}
      this.db.prepare("DELETE FROM app_messages WHERE conversation_id=? AND id=?").run(conversationId,id);
    });
  }
  settleMessage(conversationId,id,status,receipt=null){this.db.prepare("UPDATE app_messages SET status=?,receipt=? WHERE conversation_id=? AND id=?").run(status,receipt?JSON.stringify(receipt):null,conversationId,id);}
  rememberCall(conversationId,id,name){this.db.prepare("INSERT INTO app_calls VALUES(?,?,?) ON CONFLICT DO NOTHING").run(conversationId,id,name);}
  callName(conversationId,id){return this.db.prepare("SELECT name FROM app_calls WHERE conversation_id=? AND id=?").get(conversationId,id)?.name;}
  saveProposal(conversationId,value,position=null){
    this.atomic(()=>{
      const head=this.db.prepare("SELECT * FROM app_proposal_heads WHERE conversation_id=?").get(conversationId);
      const line=position?.line??((head?.line??-1)+1),index=position?.index??0;
      if(head&&(line<head.line||(line===head.line&&index<=head.position)))return;
      const termsHash=proposalDigest(value);
      if(!head||head.terms_hash!==termsHash)this.revokeAgreements(conversationId);
      this.db.prepare("INSERT INTO app_proposals VALUES(?,?,?) ON CONFLICT(conversation_id,id) DO UPDATE SET payload=excluded.payload").run(conversationId,value.id,JSON.stringify(value));
      this.db.prepare("INSERT INTO app_proposal_heads VALUES(?,?,?,?,?) ON CONFLICT(conversation_id) DO UPDATE SET line=excluded.line,position=excluded.position,proposal_id=excluded.proposal_id,terms_hash=excluded.terms_hash")
        .run(conversationId,line,index,value.id,termsHash);
    });
  }
  proposal(conversationId,id){const row=this.db.prepare("SELECT payload FROM app_proposals WHERE conversation_id=? AND id=?").get(conversationId,id);requireExecution(row,"NOT_FOUND","Validated proposal not found",404);return JSON.parse(row.payload);}
  requireCurrentProposal(conversationId,proposalId,termsHash){
    const head=this.db.prepare("SELECT * FROM app_proposal_heads WHERE conversation_id=?").get(conversationId);
    requireExecution(head?.proposal_id===proposalId&&head.terms_hash===termsHash,"PROPOSAL_SUPERSEDED","Review and agree to the current proposal",409);
  }
  revokeAgreements(conversationId){this.db.prepare("UPDATE app_agreements SET revoked_at=? WHERE conversation_id=? AND revoked_at IS NULL").run(Date.now(),conversationId);}
  revokeAgreement(id,profileId,conversationId){
    requireExecution(this.db.prepare("SELECT 1 FROM app_agreements WHERE id=? AND profile_id=? AND conversation_id=?").get(id,profileId,conversationId),"NOT_FOUND","User agreement not found",404);
    this.db.prepare("UPDATE app_agreements SET revoked_at=COALESCE(revoked_at,?) WHERE id=?").run(Date.now(),id);
  }
  agree(profileId,conversationId,proposal,nonce){
    this.requireCurrentProposal(conversationId,proposal.id,proposalDigest(proposal));
    const id=randomUUID(),termsHash=proposalDigest(proposal);
    this.db.prepare("INSERT INTO app_agreements VALUES(?,?,?,?,?,?,?,?,NULL)").run(id,profileId,conversationId,proposal.id,termsHash,nonce,proposal.expiresAt,Date.now());
    return this.agreement(id,profileId,conversationId);
  }
  agreement(id,profileId,conversationId){
    const row=this.db.prepare("SELECT * FROM app_agreements WHERE id=? AND profile_id=? AND conversation_id=?").get(id,profileId,conversationId);
    requireExecution(row,"NOT_FOUND","User agreement not found",404);
    requireExecution(row.revoked_at===null&&row.expires_at>Math.floor(Date.now()/1000),"AGREEMENT_EXPIRED","Agree to the current proposal again",409);
    this.requireCurrentProposal(conversationId,row.proposal_id,row.terms_hash);
    return {id:row.id,proposalId:row.proposal_id,termsHash:row.terms_hash,nonce:row.nonce,expiresAt:row.expires_at};
  }
  saveReview({profileId,conversationId=null,agreementId=null,kind,context,proposalId=null,payload,expiresAt}){
    const id=randomUUID();this.db.prepare("INSERT INTO app_reviews(id,profile_id,conversation_id,kind,context,proposal_id,payload,expires_at,validated_at,created_at,agreement_id) VALUES(?,?,?,?,?,?,?,?,NULL,?,?)")
      .run(id,profileId,conversationId,kind,JSON.stringify(context),proposalId,JSON.stringify(payload),expiresAt,Date.now(),agreementId);
    return this.review(id,profileId);
  }
  review(id,profileId){const row=this.db.prepare("SELECT * FROM app_reviews WHERE id=? AND profile_id=?").get(id,profileId);requireExecution(row,"NOT_FOUND","Review not found",404);return {...row,context:JSON.parse(row.context),payload:JSON.parse(row.payload)};}
  reviews(profileId){return this.db.prepare("SELECT id,kind,expires_at,validated_at,created_at FROM app_reviews WHERE profile_id=? ORDER BY created_at DESC LIMIT 30").all(profileId);}
  validateReview(id){this.db.prepare("UPDATE app_reviews SET validated_at=? WHERE id=?").run(Date.now(),id);}
  track(hash,profileId,reviewId,state){
    const existing=this.db.prepare("SELECT * FROM app_transactions WHERE hash=?").get(hash);
    requireExecution(!existing||(existing.profile_id===profileId&&existing.review_id===reviewId),"TRANSACTION_MISMATCH","Transaction belongs to another review",409);
    this.db.prepare("INSERT INTO app_transactions(hash,profile_id,review_id,status,created_at,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(hash) DO NOTHING").run(hash,profileId,reviewId,state.status,Date.now(),Date.now());
    this.updateTransaction(hash,state);return this.transaction(hash,profileId);
  }
  findTransaction(hash,profileId){return this.db.prepare("SELECT * FROM app_transactions WHERE hash=? AND profile_id=?").get(hash,profileId)??null;}
  transaction(hash,profileId){const row=this.findTransaction(hash,profileId);requireExecution(row,"NOT_FOUND","Transaction not found",404);return row;}
  transactions(profileId){return this.db.prepare("SELECT hash,review_id,status,block_number,created_at,updated_at FROM app_transactions WHERE profile_id=? ORDER BY created_at DESC LIMIT 30").all(profileId);}
  updateTransaction(hash,{status,nonce=null,blockNumber=null,blockHash=null}){this.db.prepare("UPDATE app_transactions SET status=?,nonce=COALESCE(?,nonce),block_number=?,block_hash=?,updated_at=? WHERE hash=?").run(status,nonce,blockNumber,blockHash,Date.now(),hash);}
  accrueAiAllowance(profileId,now){
    const row=this.db.prepare("SELECT * FROM app_ai_allowances WHERE profile_id=?").get(profileId);
    requireExecution(row,"NOT_FOUND","Account not found",404);
    const day=Math.max(row.accrued_day,Math.floor(now/86400000)),balance=row.balance+(day-row.accrued_day)*100;
    requireExecution(Number.isSafeInteger(balance),"ALLOWANCE_UNAVAILABLE","AI allowance could not be verified",503);
    this.db.prepare("UPDATE app_ai_allowances SET balance=?,accrued_day=? WHERE profile_id=?").run(balance,day,profileId);
    return {included:true,unit:"user_messages",dailyGrant:100,remainingMessages:balance,carryover:true,
      renewalTimezone:"UTC",nextGrantAt:new Date((day+1)*86400000).toISOString(),asOf:new Date(now).toISOString()};
  }
  aiAllowance(profileId,now=Date.now()){
    return this.atomic(()=>this.accrueAiAllowance(profileId,now));
  }
  chargeMessage(profileId,conversationId,id,now=Date.now()){
    return this.atomic(()=>{
      const row=this.db.prepare(`SELECT m.status,c.profile_id FROM app_messages m JOIN app_conversations c ON c.id=m.conversation_id
        WHERE m.conversation_id=? AND m.id=?`).get(conversationId,id);
      requireExecution(row?.profile_id===profileId&&row.status==="sending","INVALID_MESSAGE","Message is not reserved by this account",409);
      const allowance=this.accrueAiAllowance(profileId,now);
      if(this.db.prepare("SELECT 1 FROM app_ai_message_debits WHERE conversation_id=? AND id=?").get(conversationId,id))return allowance;
      requireExecution(allowance.remainingMessages>0,"AI_ALLOWANCE_EXHAUSTED","Your included AI messages are used. More are added at "+allowance.nextGrantAt,429);
      this.db.prepare("UPDATE app_ai_allowances SET balance=balance-1 WHERE profile_id=?").run(profileId);
      this.db.prepare("INSERT INTO app_ai_message_debits VALUES(?,?,?)").run(conversationId,id,profileId);
      return {...allowance,remainingMessages:allowance.remainingMessages-1};
    });
  }
  prune(now=Date.now()){
    this.db.prepare("DELETE FROM app_sessions WHERE expires_at<=?").run(now);
    this.db.prepare("DELETE FROM app_revoked_sessions WHERE expires_at<=?").run(now);
    this.db.prepare("DELETE FROM app_limits WHERE window<?").run(Math.floor(now/60000)-60);
    this.db.prepare("DELETE FROM app_model_usage WHERE day<?").run(Math.floor(now/86400000)-30);
  }
  limit(key,max,now=Date.now()) {
    const window=Math.floor(now/60000),row=this.db.prepare(`INSERT INTO app_limits VALUES(?,?,1) ON CONFLICT(key) DO UPDATE SET
      hits=CASE WHEN window=excluded.window THEN hits+1 ELSE 1 END,window=excluded.window RETURNING hits`).get(digest(key),window);
    requireExecution(row.hits<=max,"RATE_LIMITED","Please wait before trying again",429);
  }
}

