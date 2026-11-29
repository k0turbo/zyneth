import {z} from "zod";
import {getAddress, ZeroAddress} from "ethers";
import {createHash, createHmac} from "node:crypto";
import {verifyJwtHmac} from "eve/channels/auth";
import {ExecutionError, requireExecution} from "../errors.mjs";

export const CLAUDE_MODEL = "anthropic/claude-opus-5.5";
export const GRANT_ISSUER = "zyneth-application";
export const GRANT_AUDIENCE = "zyneth-thesis-agent";
const id = z.string().regex(/^[A-Za-z0-9._-]{1,40}$/);
const address = z.string().transform((value, ctx) => {
  try {const result = getAddress(value); if (result === ZeroAddress) throw Error(); return result;}
  catch {ctx.addIssue({code:"custom", message:"Invalid address"}); return z.NEVER;}
});
const amount = z.string().regex(/^(0|[1-9][0-9]{0,38})$/).refine(value => BigInt(value) < (1n << 128n));
export const grantInputSchema = z.object({
  intentId: z.string().uuid(), chainId: z.literal(8453), owner: address, vault: address.nullable(),
  style: z.enum(["safe", "volatile"]), mode: z.enum(["discuss", "deposit", "rebalance", "liquidate"]), budgetUsdc: amount,
  slippageBps: z.number().int().min(1).max(1000).optional(),
}).strict().refine(value => (value.mode === "deposit" ? BigInt(value.budgetUsdc) > 0n : value.budgetUsdc === "0")
  && (!["rebalance","liquidate"].includes(value.mode) || value.vault !== null));
export const agreementSchema=z.object({id:z.string().uuid(),proposalId:z.string().regex(/^0x[0-9a-f]{64}$/),
  termsHash:z.string().regex(/^0x[0-9a-f]{64}$/),nonce:z.string().regex(/^(0|[1-9][0-9]*)$/).nullable(),expiresAt:z.number().int().positive()}).strict();
export const grantSchema = z.object({
  iss: z.literal(GRANT_ISSUER), aud: z.literal(GRANT_AUDIENCE), sub: z.string(),
  iat: z.number().int().nonnegative(), exp: z.number().int().positive(), context: grantInputSchema,
  sessionId: z.string().regex(/^wrun_[A-Za-z0-9_-]{1,160}$/).nullable(),
  agreement: agreementSchema.nullable().optional(),
}).strict();
const trade=z.object({tokenIn:id,tokenOut:id,amountIn:amount.refine(value=>BigInt(value)>0n)}).strict();
export const proposalInputSchema = z.object({
  action:z.enum(["create_vault","deposit","rebalance","liquidate"]),
  thesis: z.string().trim().min(1).max(2000),
  executionExplanation:z.string().trim().min(1).max(2000),
  allocations: z.array(z.object({assetId:id, weightBps:z.number().int().min(1).max(9996),
    rationale:z.string().trim().min(1).max(1000), evidenceIds:z.array(id).min(1).max(4)}).strict()).max(5),
  execution:z.object({slippageBps:z.number().int().min(1).max(1000),orders:z.array(trade.extend({minAmountOut:amount.refine(value=>BigInt(value)>0n)})).max(20).nullable()}).strict().nullable(),
}).strict().refine(value=>value.action==="liquidate"?value.allocations.length===0&&value.execution!==null&&value.execution.orders!==null:
  value.allocations.length===5&&(value.action==="create_vault"?value.execution===null:
    value.execution!==null&&(value.action==="rebalance"?!!value.execution.orders?.length:value.execution.orders===null)));
export const prepareInputSchema = z.object({proposalId:z.string().regex(/^0x[0-9a-f]{64}$/)}).strict();
export const assetListSchema = z.union([z.object({assetIds:z.array(id).min(1).max(8)}).strict(),z.object({orders:z.array(trade).min(1).max(20)}).strict()]);
export const fingerprint = value => `0x${createHash("sha256").update(JSON.stringify(value)).digest("hex")}`;
export const grantFingerprint = grant => fingerprint(grant.context);
export const proposalTerms=proposal=>({id:proposal.id,authorization:proposal.authorization,researchId:proposal.researchId,expiresAt:proposal.expiresAt,
  action:proposal.action,thesis:proposal.thesis,executionExplanation:proposal.executionExplanation,allocations:proposal.allocations,execution:proposal.execution,tradingFees:proposal.tradingFees});
export const proposalDigest=proposal=>fingerprint(proposalTerms(proposal));

function requireSecret(secret) {
  requireExecution(typeof secret === "string" && Buffer.byteLength(secret) >= 32,
    "AGENT_AUTH_UNAVAILABLE", "Agent authentication is not configured", 503);
}

/// Trusted application-server helper. Call only after verifying the user's wallet session and choices.
export function issueAgentGrant(context, secret, {now = Math.floor(Date.now()/1000), ttlSeconds = 900, sessionId = null, agreement=null} = {}) {
  requireSecret(secret);
  requireExecution(Number.isInteger(ttlSeconds) && ttlSeconds >= 30 && ttlSeconds <= 900, "INVALID_GRANT", "Invalid grant lifetime");
  const parsed = grantInputSchema.parse(context);
  const payload = grantSchema.parse({iss:GRANT_ISSUER, aud:GRANT_AUDIENCE, sub:parsed.owner.toLowerCase(), iat:now, exp:now+ttlSeconds, sessionId, context:parsed,agreement});
  const header = Buffer.from(JSON.stringify({alg:"HS256",typ:"JWT"})).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.${createHmac("sha256",secret).update(`${header}.${body}`).digest("base64url")}`;
}

export function validateGrant(raw, now = Math.floor(Date.now()/1000)) {
  const grant = grantSchema.parse(raw);
  requireExecution(grant.sub === grant.context.owner.toLowerCase() && grant.iat <= now + 5
    && grant.exp > now && grant.exp > grant.iat && grant.exp - grant.iat <= 900,
  "INVALID_GRANT", "Authorization is invalid or expired", 401);
  return grant;
}

export async function authenticateAgentRequest(request, secret) {
  requireSecret(secret);
  const header = request.headers.get("authorization");
  if (!header?.startsWith("Bearer ") || header.length > 8192) return null;
  const token = header.slice(7);
  const verified = await verifyJwtHmac(token, {algorithm:"HS256",issuer:GRANT_ISSUER,
    audiences:[GRANT_AUDIENCE],secret,clockSkewSeconds:0});
  if (!verified.ok) return null;
  try {
    const grant = validateGrant(JSON.parse(Buffer.from(token.split(".")[1],"base64url").toString("utf8")));
    const path = new URL(request.url).pathname;
    if (path === "/eve/v1/session") {
      if (request.method !== "POST" || grant.sessionId !== null) return null;
    } else {
      const route = path.match(/^\/eve\/v1\/session\/(wrun_[A-Za-z0-9_-]{1,160})(?:\/(stream|cancel|compact|clear|end))?$/);
      if (!route || route[1] !== grant.sessionId || (route[2] === "stream" ? request.method !== "GET" : request.method !== "POST")) return null;
    }
    return {authenticator:"zyneth-application", principalType:"user", principalId:grant.sub,
      issuer:GRANT_ISSUER,subject:grant.sub,attributes:{grant:JSON.stringify(grant)}};
  } catch {return null;}
}

export function sessionGrant(session, now) {
  requireExecution(session?.auth?.current?.authenticator === "zyneth-application"
    && session?.auth?.initiator?.authenticator === "zyneth-application", "UNAUTHORIZED", "Authenticated wallet context is required", 401);
  const current = validateGrant(JSON.parse(session.auth.current.attributes?.grant), now);
  // The initial token may have expired during a long conversation; its identity binding remains fixed.
  const initial = grantSchema.parse(JSON.parse(session.auth.initiator.attributes?.grant));
  requireExecution(current.sub === initial.sub && (initial.context.vault===null || current.context.vault === initial.context.vault)
    && session.auth.current.principalId === current.sub && session.auth.initiator.principalId === initial.sub,
  "SESSION_SCOPE_MISMATCH", "This session belongs to a different wallet or vault", 403);
  requireExecution(current.sessionId === session.id || (current.sessionId === null && session.turn?.sequence === 0),
    "SESSION_SCOPE_MISMATCH", "Authorization is not bound to this conversation", 403);
  return current;
}

export function publicFailure(error) {
  if (error instanceof ExecutionError) return new Error(`${error.code}: ${error.message}`);
  return new Error("THESIS_UNAVAILABLE: Research or execution preparation is unavailable; refresh before proceeding");
}
