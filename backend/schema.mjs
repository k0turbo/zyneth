import {z} from "zod";
import {getAddress, ZeroAddress} from "ethers";

const address = z.string().transform((value, ctx) => {
  try { const result = getAddress(value); if (result === ZeroAddress) throw Error(); return result; }
  catch { ctx.addIssue({code: "custom", message: "Expected a nonzero EVM address"}); return z.NEVER; }
});
const hash = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
const id = z.string().regex(/^[A-Za-z0-9._-]{1,40}$/);
const amount = z.string().regex(/^(0|[1-9][0-9]{0,38})$/).refine(value => BigInt(value) <= (1n << 128n) - 1n);
const positiveAmount = amount.refine(value => BigInt(value) > 0n);
const style = z.enum(["safe", "volatile"]);
const deployed = z.object({address, codeHash: hash}).strict();
const key = z.object({currency0: address, currency1: address, fee: z.number().int().min(0).max(0x800000), tickSpacing: z.number().int().min(1).max(32767), hooks: z.string().refine(value => {try {getAddress(value); return true;} catch {return false;}})}).strict();
const adapter = z.object({
  id, kind: z.enum(["classic", "slipstream", "v4"]), deployment: deployed, router: deployed,
  factory: deployed.optional(), poolManager: deployed.optional(), permit2: deployed.optional(), quoter: deployed.optional(),
}).strict().superRefine((value, ctx) => {
  if ((value.kind !== "v4" && !value.factory) || (value.kind !== "classic" && !value.quoter)
      || (value.kind === "v4" && (!value.poolManager || !value.permit2))) {
    ctx.addIssue({code: "custom", message: "Missing protocol deployment binding"});
  }
});
const route = z.object({
  id, adapterId: id, tokens: z.array(id).min(2).max(4),
  stable: z.array(z.boolean()).min(1).max(3).optional(),
  tickSpacing: z.array(z.number().int().min(1).max(32767)).min(1).max(3).optional(),
  poolKey: key.optional(), hookData: z.string().regex(/^0x(?:[0-9a-fA-F]{2}){0,2048}$/).default("0x"),
}).strict();

export const configSchema = z.object({
  chainId: z.literal(8453), registry: deployed, factory: deployed, usdc: address, feeRecipient: address,
  assets: z.array(z.object({id, address}).strict()).min(6).max(256),
  adapters: z.array(adapter).min(1).max(16), routes: z.array(route).min(1).max(128), gasRouteId: id,
  policy: z.object({
    maxSlippageBps: z.number().int().min(1).max(1000).default(100),
    maxBlockLag: z.number().int().min(1).max(100).default(20),
    minSigningSeconds: z.number().int().min(5).max(60).default(15),
    maxCandidatesPerOrder: z.number().int().min(1).max(3).default(3),
    maxSimulations: z.number().int().min(1).max(41).default(21),
    gasBufferBps: z.number().int().min(11000).max(20000).default(13000),
    maxGas: z.number().int().min(100000).max(16000000).default(8000000),
  }).strict().prefault({}),
}).strict();

const requestBase = {
  owner: address, vault: address, style,
  slippageBps: z.number().int().min(1).max(1000).default(50),
  ttlSeconds: z.number().int().min(30).max(300).default(90),
};

export const planRequestSchema = z.object({
  action:z.enum(["execute","liquidate"]).default("execute"),
  ...requestBase, targetAssets: z.array(id).length(5), depositUsdc: amount,
  orders: z.array(z.object({tokenIn: id, tokenOut: id, amountIn: positiveAmount,minAmountOut:positiveAmount.optional()}).strict()).max(20),
}).strict().refine(value=>value.action==="liquidate"?value.depositUsdc==="0":value.orders.length>0);
export const liquidationRequestSchema=z.object({...requestBase,orders:planRequestSchema.shape.orders}).strict();

/// This is also the boundary for an LLM-generated proposal. Funding/owner values come from the user.
export const basketRequestSchema = z.object({
  ...requestBase, budgetUsdc: positiveAmount,
  allocations: z.array(z.object({assetId: id, weightBps: z.number().int().min(1).max(9996)}).strict()).length(5),
}).strict();

export const basketProposalSchema = z.object({
  style,
  allocations: z.array(z.object({assetId: id, weightBps: z.number().int().min(1).max(9996)}).strict()).length(5),
}).strict();

export function splitBudget(budget, allocations) {
  if (allocations.length !== 5 || new Set(allocations.map(x => x.assetId)).size !== 5
      || allocations.reduce((sum, x) => sum + x.weightBps, 0) !== 10000) throw new Error("Invalid allocation weights");
  const rows = allocations.map((allocation, index) => ({...allocation, index,
    amount: budget * BigInt(allocation.weightBps) / 10000n,
    remainder: budget * BigInt(allocation.weightBps) % 10000n}));
  let remaining = budget - rows.reduce((sum, x) => sum + x.amount, 0n);
  const ranking = [...rows].sort((a, b) => a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1);
  for (const row of ranking) { if (remaining === 0n) break; row.amount++; remaining--; }
  if (rows.some(row => row.amount === 0n)) throw new Error("Budget is too small for five nonzero orders");
  return rows.map(row => ({assetId: row.assetId, amount: row.amount.toString()}));
}
