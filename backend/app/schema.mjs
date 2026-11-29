import {z} from "zod";
const reserved=new Set(["admin","zyneth","support","help","settings","privacy","terms","api","login","signup","portfolio","null","undefined"]);
export const profileSchema=z.object({
  handle:z.string().trim().toLowerCase().regex(/^[a-z0-9_]{3,24}$/).refine(value=>!reserved.has(value)),
  displayName:z.string().trim().min(1).max(40).regex(/^[^\u0000-\u001f\u007f]+$/),
  bio:z.string().trim().max(160).regex(/^[^\u0000-\u001f\u007f]*$/),
  theme:z.enum(["violet","blue","mint","rose","amber"]),isPublic:z.boolean()
}).strict();
export const emptySchema=z.object({}).strict();
export function publicProfile(row){return {handle:row.handle,displayName:row.display_name,bio:row.bio,theme:row.theme,isPublic:row.is_public===1,joinedAt:row.created_at};}
export function privateProfile(row){return {...publicProfile(row),id:row.id,walletAddress:row.wallet,sessionExpiresAt:row.session_expires_at??null};}

