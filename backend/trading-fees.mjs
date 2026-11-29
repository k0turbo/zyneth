import {z} from "zod";
import {getAddress,ZeroAddress} from "ethers";

export const TRADE_FEE_BPS=50;
export const PRODUCTION_FEE_RECIPIENT="0x82b623C918c198CCea1CB2648d6167b7ae4101D8";
export function requireProductionFeeRecipient(config){
  if(getAddress(config.feeRecipient)!==PRODUCTION_FEE_RECIPIENT)throw Error("Production trading fee recipient does not match the approved treasury");
}
const denominator=200n;
const recipient=z.string().refine(value=>{try{return getAddress(value)!==ZeroAddress;}catch{return false;}});
export const tradingFeeSchema=z.object({rateBps:z.literal(TRADE_FEE_BPS),settlementToken:recipient,recipient,
  buyBasis:z.literal("inclusive_usdc_input"),sellBasis:z.literal("gross_usdc_output"),
  rebalance:z.literal("each_buy_and_sell"),rounding:z.literal("floor_per_side_per_execution")}).strict();
export const tradingFeePolicy=config=>tradingFeeSchema.parse({rateBps:TRADE_FEE_BPS,settlementToken:config.usdc,recipient:config.feeRecipient,
  buyBasis:"inclusive_usdc_input",sellBasis:"gross_usdc_output",rebalance:"each_buy_and_sell",rounding:"floor_per_side_per_execution"});

// Integer base units, matching the vault's cumulative per-side rounding exactly.
export function tradingFee(gross,previousGross=0n){return (previousGross+gross)/denominator-previousGross/denominator;}
export const netUsdc=(gross,previousGross=0n)=>gross-tradingFee(gross,previousGross);
export function minimumGrossUsdc(net,previousGross=0n){
  if(net<=0n)throw new RangeError("Net USDC minimum must be positive");
  return net+(net-1n+previousGross%denominator)/(denominator-1n);
}
