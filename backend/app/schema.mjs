import {z} from "zod";
import {getAddress,ZeroAddress} from "ethers";
import {grantInputSchema} from "../thesis/policy.mjs";
const reserved=new Set(["admin","zyneth","support","help","settings","privacy","terms","api","login","signup","portfolio","null","undefined"]);
export const profileSchema=z.object({
  handle:z.string().trim().toLowerCase().regex(/^[a-z0-9_]{3,24}$/).refine(value=>!reserved.has(value)),
  displayName:z.string().trim().min(1).max(40).regex(/^[^\u0000-\u001f\u007f]+$/),
  bio:z.string().trim().max(160).regex(/^[^\u0000-\u001f\u007f]*$/),
  theme:z.enum(["violet","blue","mint","rose","amber"]),isPublic:z.boolean()
}).strict();
export const emptySchema=z.object({}).strict();
export const address=z.string().transform((value,ctx)=>{try{const result=getAddress(value);if(result===ZeroAddress)throw Error();return result;}catch{ctx.addIssue({code:"custom",message:"Invalid address"});return z.NEVER;}});
export const uuid=z.string().uuid();
export const hash=z.string().regex(/^0x[0-9a-f]{64}$/);
export const vaultSelectionSchema=z.object({vault:address}).strict();
export const conversationSchema=z.object({id:uuid,vault:address.nullable(),style:z.enum(["safe","volatile"]),mode:z.enum(["discuss","deposit","rebalance","liquidate"]),
  budgetUsdc:z.string().regex(/^(0|[1-9][0-9]{0,38})$/),slippageBps:z.number().int().min(1).max(1000).optional()}).strict();
export const intentSchema=conversationSchema.omit({id:true,vault:true});
export const messageSchema=z.object({id:uuid,text:z.string().trim().min(1).max(12000).refine(value=>Buffer.byteLength(value)<=12000),agreementId:uuid.optional()}).strict();
export const agreementRequestSchema=z.object({proposalId:hash,agreementDigest:hash}).strict();
export const reviewSchema=z.object({proposalId:hash,agreementId:uuid}).strict();
export const transactionSchema=z.object({reviewId:uuid,hash}).strict();
export const cursorSchema=z.object({cursor:z.coerce.number().int().min(0).max(100000000).default(0)}).strict();
export const referenceQuerySchema=z.object({assetIds:z.string().min(1).max(327).regex(/^[A-Za-z0-9._-]{1,40}(?:,[A-Za-z0-9._-]{1,40}){0,7}$/)}).strict();
export function authorizedContext(owner,input){return grantInputSchema.parse({intentId:input.id,chainId:8453,owner,vault:input.vault,style:input.style,mode:input.mode,budgetUsdc:input.budgetUsdc,slippageBps:input.slippageBps});}
export function publicProfile(row){return {handle:row.handle,displayName:row.display_name,bio:row.bio,theme:row.theme,isPublic:row.is_public===1,joinedAt:row.created_at};}
export function privateProfile(row){return {...publicProfile(row),id:row.id,walletAddress:row.wallet,sessionExpiresAt:row.session_expires_at??null};}

