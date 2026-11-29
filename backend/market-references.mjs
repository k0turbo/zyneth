import fs from "node:fs/promises";
import {z} from "zod";
import {Interface,getAddress,ZeroAddress,formatUnits} from "ethers";
import {requireExecution} from "./errors.mjs";
import {sameAddress} from "./routes.mjs";
import {fingerprint} from "./thesis/policy.mjs";

const address=z.string().transform((value,ctx)=>{try{const result=getAddress(value);if(result===ZeroAddress)throw Error();return result;}catch{ctx.addIssue({code:"custom",message:"Invalid address"});return z.NEVER;}});
const id=z.string().regex(/^[A-Za-z0-9._-]{1,40}$/),hash=z.string().regex(/^0x[0-9a-fA-F]{64}$/);
const deployed=z.object({address,codeHash:hash}).strict();
export const referenceConfigSchema=z.object({version:z.literal(1),chainId:z.literal(8453),
  chainlink:z.array(z.object({assetId:id,tokenAddress:address,proxy:deployed,aggregator:deployed,
    expectedDescription:z.string().min(1).max(160),expectedDecimals:z.number().int().min(0).max(36),
    priceBasis:z.literal("usd_per_token"),marketCoverage:z.enum(["24_7","24_5","provider_specific"]),
    includesB20Multiplier:z.boolean()}).strict()).max(64),
  coingecko:z.object({enabled:z.boolean()}).strict(),
}).strict().refine(value=>value.chainlink.length>0||value.coingecko.enabled);
export const chainlinkReferenceInterface=new Interface(["function aggregator() view returns(address)","function decimals() view returns(uint8)",
  "function description() view returns(string)","function latestRoundData() view returns(uint80 roundId,int256 answer,uint256 startedAt,uint256 updatedAt,uint80 answeredInRound)"]);
const registryMetadata=new Interface(["function assets(address) view returns(uint8 kind,uint8 risk,bool registered,bool enabled)"]);
const positiveDecimal=value=>typeof value==="string"&&/^(?:0|[1-9][0-9]{0,39})(?:\.[0-9]{1,38})?$/.test(value)&&BigInt(value.replace(".",""))>0n;
const nonnegativeDecimal=value=>typeof value==="string"&&/^(?:0|[1-9][0-9]{0,39})(?:\.[0-9]{1,38})?$/.test(value);
const missing=(source,reason)=>({source,status:"unavailable",reason});
const baseResult=()=>({chainId:8453,availabilityPolicy:"24_7",executionProtection:"not_evaluated",automaticFallback:false});
export const unconfiguredReferences=()=>({...baseResult(),status:"not_configured",assets:[]});

async function boundedJson(response){
  if(!response.ok)await response.body?.cancel().catch(()=>{});
  requireExecution(response.ok&&response.body,"REFERENCE_PROVIDER_UNAVAILABLE","Market reference provider is unavailable",503);
  const reader=response.body.getReader();let size=0;const chunks=[];
  try{for(;;){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;
    requireExecution(size<=262144,"INVALID_REFERENCE_RESPONSE","Market reference response exceeds the size limit",503);chunks.push(Buffer.from(value));}
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  }finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
}

/// Fixed provider host, read-only requests and a private server key. Never sends wallet identity or chat.
export class CoinGeckoReferences{
  constructor({apiKey,fetchImpl=fetch,now=()=>Date.now()}){
    requireExecution(typeof apiKey==="string"&&apiKey.length>0&&apiKey.length<=4096,"INVALID_REFERENCE_CONFIG","A server CoinGecko API key is required",503);
    this.apiKey=apiKey;this.fetch=fetchImpl;this.now=now;
  }
  async prices(assets,{signal}={}){
    try{
      const addresses=assets.map(asset=>getAddress(asset.address).toLowerCase()).join(",");
      const url=new URL("https://pro-api.coingecko.com/api/v3/onchain/simple/networks/base/token_price/"+addresses);
      url.searchParams.set("include_24hr_vol","true");url.searchParams.set("include_total_reserve_in_usd","true");
      // No inactive-source expansion: an old last trade must not silently substitute for current coverage.
      const response=await this.fetch(url,{method:"GET",headers:{accept:"application/json","x-cg-pro-api-key":this.apiKey},redirect:"error",
        signal:AbortSignal.any([...(signal?[signal]:[]),AbortSignal.timeout(12000)])});
      const raw=await boundedJson(response),attributes=raw?.data?.type==="simple_token_price"?raw.data.attributes:null;
      requireExecution(attributes&&attributes.token_prices&&typeof attributes.token_prices==="object"&&!Array.isArray(attributes.token_prices),"INVALID_REFERENCE_RESPONSE","Invalid provider price response",503);
      const normalized=new Map();
      for(const key of Object.keys(attributes.token_prices)){
        let canonical;try{canonical=getAddress(key).toLowerCase();}catch{continue;}
        requireExecution(!normalized.has(canonical),"INVALID_REFERENCE_RESPONSE","Provider returned ambiguous token keys",503);
        normalized.set(canonical,key);
      }
      const fetchedAt=new Date(this.now()).toISOString(),result=new Map();
      for(const asset of assets){
        const key=asset.address.toLowerCase(),providerKey=normalized.get(key),price=providerKey?attributes.token_prices[providerKey]:undefined;
        if(!positiveDecimal(price)){result.set(key,missing("coingecko_onchain",price===undefined?"NOT_COVERED":"INVALID_PRICE"));continue;}
        const timestamp=attributes.last_trade_timestamp?.[providerKey],number=typeof timestamp==="string"&&/^[0-9]{1,12}$/.test(timestamp)?Number(timestamp):timestamp;
        const lastTradeAt=Number.isSafeInteger(number)&&number>0&&number<=Math.floor(this.now()/1000)?new Date(number*1000).toISOString():null;
        const reserve=attributes.total_reserve_in_usd?.[providerKey],volume=attributes.h24_volume_usd?.[providerKey];
        result.set(key,{source:"coingecko_onchain",status:"observed",sourceCategory:"dex_market_data",priceUsd:price,priceBasis:"usd_per_token",
          fetchedAt,priceUpdatedAt:null,lastTradeAt,independence:"not_established",poolAddress:null,
          totalReserveUsd:nonnegativeDecimal(reserve)?reserve:null,volume24hUsd:nonnegativeDecimal(volume)?volume:null,
          notice:"Provider-selected DEX pool data. Pool identity and independence are not established; fetch and trade times do not prove price freshness."});
      }
      return result;
    }catch{return new Map(assets.map(asset=>[asset.address.toLowerCase(),missing("coingecko_onchain","PROVIDER_UNAVAILABLE")]));}
  }
}

/// Observation layer only. No market-hours gate, numeric risk defaults, source substitution or trade permission.
export class MarketReferences{
  constructor({config,chain,catalog,coingecko=null,now=()=>Date.now()}){
    this.config=referenceConfigSchema.parse(config);this.chain=chain;this.catalog=catalog;this.now=now;
    this.feeds=new Map();this.coingecko=coingecko;
    requireExecution(!this.config.coingecko.enabled||coingecko,"INVALID_REFERENCE_CONFIG","Configured CoinGecko transport is required",503);
    for(const feed of this.config.chainlink){
      const asset=catalog.assets.get(feed.assetId);
      requireExecution(asset&&sameAddress(asset.address,feed.tokenAddress)&&!this.feeds.has(feed.assetId),"INVALID_REFERENCE_CONFIG","Reference mapping must identify a unique exact catalog token",503);
      this.feeds.set(feed.assetId,feed);
    }
    this.configurationDigest=fingerprint(this.config);
  }
  async chainlinkPrice(asset,context){
    const feed=this.feeds.get(asset.id);if(!feed)return missing("chainlink_data_feed","NOT_CONFIGURED");
    try{
      await this.chain.verifyDeployment(feed.proxy,context);await this.chain.verifyDeployment(feed.aggregator,context);
      const binding=(await this.chain.read(feed.proxy.address,chainlinkReferenceInterface,"aggregator",[],context))[0];
      requireExecution(sameAddress(binding,feed.aggregator.address),"REFERENCE_BINDING_CHANGED","Feed aggregator changed",503);
      const decimals=(await this.chain.read(feed.proxy.address,chainlinkReferenceInterface,"decimals",[],context))[0];
      const description=(await this.chain.read(feed.proxy.address,chainlinkReferenceInterface,"description",[],context))[0];
      requireExecution(decimals===BigInt(feed.expectedDecimals)&&description===feed.expectedDescription,"REFERENCE_BINDING_CHANGED","Feed metadata changed",503);
      if(!sameAddress(asset.address,this.catalog.cash.address)){
        const [kind,,registered]=await this.chain.read(this.chain.config.registry.address,registryMetadata,"assets",[asset.address],context);
        requireExecution(!registered||kind!==1n||feed.includesB20Multiplier,"INVALID_REFERENCE_BASIS","Stock references must include the B20 multiplier",503);
      }
      const [roundId,answer,startedAt,updatedAt]=await this.chain.read(feed.proxy.address,chainlinkReferenceInterface,"latestRoundData",[],context);
      requireExecution(roundId>0n&&answer>0n&&startedAt>0n&&updatedAt>=startedAt&&updatedAt<=BigInt(context.timestamp)
        &&updatedAt<=BigInt(Math.floor(this.now()/1000)),"INVALID_REFERENCE_PRICE","Reference price or timestamps are invalid",503);
      return {source:"chainlink_data_feed",status:"observed",sourceCategory:"oracle_reference",priceUsd:formatUnits(answer,feed.expectedDecimals),
        priceBasis:feed.priceBasis,includesB20Multiplier:feed.includesB20Multiplier,marketCoverage:feed.marketCoverage,
        feedAddress:feed.proxy.address,aggregatorAddress:feed.aggregator.address,description,roundId:roundId.toString(),
        priceUpdatedAt:new Date(Number(updatedAt)*1000).toISOString(),priceAgeSeconds:Math.floor(this.now()/1000)-Number(updatedAt),
        fetchedAt:new Date(this.now()).toISOString(),block:{number:context.number,hash:context.hash},freshnessPolicyApplied:false,
        notice:"Onchain feed observation. UpdatedAt is the onchain publication time; underlying-input freshness, market status and issuer pause are not established here."};
    }catch(error){const reason=["DEPLOYMENT_MISMATCH","REFERENCE_BINDING_CHANGED","INVALID_REFERENCE_BASIS","INVALID_REFERENCE_PRICE"].includes(error.code)?error.code:"PROVIDER_UNAVAILABLE";
      return missing("chainlink_data_feed",reason);}
  }
  async snapshot(assetIds,context,{signal}={}){
    requireExecution(Array.isArray(assetIds)&&assetIds.length>0&&assetIds.length<=32&&new Set(assetIds).size===assetIds.length,"INVALID_ASSETS","Select up to thirty-two unique reference assets");
    const assets=assetIds.map(assetId=>this.catalog.assets.get(assetId));
    requireExecution(assets.every(Boolean),"UNKNOWN_ASSET","Reference assets must be in the reviewed catalog");
    const gecko=this.config.coingecko.enabled?await this.coingecko.prices(assets,{signal}):new Map();
    const rows=[];
    for(let offset=0;offset<assets.length;offset+=4){
      signal?.throwIfAborted();
      const group=await Promise.all(assets.slice(offset,offset+4).map(async asset=>({assetId:asset.id,address:asset.address,
        observations:[await this.chainlinkPrice(asset,context),...(this.config.coingecko.enabled?[gecko.get(asset.address.toLowerCase())??missing("coingecko_onchain","NOT_COVERED")]:[])]})));
      rows.push(...group);
    }
    signal?.throwIfAborted();
    let canonical=false;
    try{canonical=(await this.chain.provider.send("eth_getBlockByNumber",[context.tag,false]))?.hash===context.hash;}catch{}
    if(!canonical)for(const row of rows)row.observations=row.observations.map(observation=>observation.source==="chainlink_data_feed"?missing("chainlink_data_feed","BLOCK_UNVERIFIED"):observation);
    return {...baseResult(),status:"observations",configurationDigest:this.configurationDigest,assets:rows,
      notice:"References are separate observations, not an execution guard, guaranteed fair value, NAV or permission to trade. No approved price-age, deviation or liquidity policy has been applied."};
  }
}

export async function loadMarketReferences(filename,{chain,catalog,coingeckoApiKey,fetchImpl,now}={}){
  const file=await fs.open(filename,"r");let raw;
  try{requireExecution((await file.stat()).size<=65536,"INVALID_REFERENCE_CONFIG","Reference configuration exceeds the size limit",503);
    const buffer=Buffer.alloc(65537),{bytesRead}=await file.read(buffer,0,buffer.length,0);
    requireExecution(bytesRead<=65536,"INVALID_REFERENCE_CONFIG","Reference configuration exceeds the size limit",503);raw=JSON.parse(buffer.subarray(0,bytesRead).toString("utf8"));
  }finally{await file.close();}
  const config=referenceConfigSchema.parse(raw);
  return new MarketReferences({config,chain,catalog,now,coingecko:config.coingecko.enabled?new CoinGeckoReferences({apiKey:coingeckoApiKey,fetchImpl,now}):null});
}
