import {DatabaseSync} from "node:sqlite";
import {randomBytes,randomUUID,createHash} from "node:crypto";
import {requireExecution} from "../errors.mjs";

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
    `);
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
  prune(now=Date.now()){
    this.db.prepare("DELETE FROM app_sessions WHERE expires_at<=?").run(now);
    this.db.prepare("DELETE FROM app_revoked_sessions WHERE expires_at<=?").run(now);
    this.db.prepare("DELETE FROM app_limits WHERE window<?").run(Math.floor(now/60000)-60);
  }
  limit(key,max,now=Date.now()) {
    const window=Math.floor(now/60000),row=this.db.prepare(`INSERT INTO app_limits VALUES(?,?,1) ON CONFLICT(key) DO UPDATE SET
      hits=CASE WHEN window=excluded.window THEN hits+1 ELSE 1 END,window=excluded.window RETURNING hits`).get(digest(key),window);
    requireExecution(row.hits<=max,"RATE_LIMITED","Please wait before trying again",429);
  }
}

