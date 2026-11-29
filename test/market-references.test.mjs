import test from "node:test";
import assert from "node:assert/strict";
import {getAddress} from "ethers";
import {mkdtemp,writeFile,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {MarketReferences,CoinGeckoReferences,referenceConfigSchema,loadMarketReferences} from "../backend/market-references.mjs";

const address=n=>getAddress("0x"+n.toString(16).padStart(40,"0")),hash="0x"+"a".repeat(64),dep=n=>({address:address(n),codeHash:hash});
function fixture({stock=true}={}){
  // Sunday UTC deliberately demonstrates that the source coverage label is not a trading schedule.
  const now=Date.parse("2026-11-29T12:00:00Z"),seconds=Math.floor(now/1000),asset={id:stock?"STOCK":"CRYPTO",address:address(0xabcdef)},cash={id:"USDC",address:address(1)};
  const feed={assetId:asset.id,tokenAddress:asset.address,proxy:dep(20),aggregator:dep(21),expectedDescription:"Synthetic token / USD",expectedDecimals:8,
    priceBasis:"usd_per_token",marketCoverage:"24_5",includesB20Multiplier:stock};
  const config={version:1,chainId:8453,chainlink:[feed],coingecko:{enabled:false}},context={number:100,hash,tag:"0x64",timestamp:seconds,verified:new Set()};
  const state={binding:feed.aggregator.address,description:feed.expectedDescription,decimals:8n,answer:12345678901n,startedAt:BigInt(seconds-3600),updatedAt:BigInt(seconds-3600),canonical:hash};
  const verified=[],reads=[];
  const chain={config:{registry:dep(99)},verifyDeployment:async deployment=>verified.push(deployment.address),
    read:async(target,iface,method,args,ctx)=>{assert.equal(ctx,context);reads.push(method);
      if(method==="aggregator")return [state.binding];if(method==="decimals")return [state.decimals];if(method==="description")return [state.description];
      if(method==="assets")return [stock?1n:0n,0n,true,true];
      if(method==="latestRoundData")return [1n,state.answer,state.startedAt,state.updatedAt,0n]; // answeredInRound is deprecated.
      throw Error("Unexpected RPC read");},
    provider:{send:async(method,args)=>{assert.equal(method,"eth_getBlockByNumber");assert.equal(args[0],context.tag);return {hash:state.canonical};}}};
  const catalog={assets:new Map([asset,cash].map(row=>[row.id,row])),cash};
  const service=new MarketReferences({config,chain,catalog,now:()=>now});
  return {now,seconds,asset,cash,feed,config,context,state,chain,catalog,service,verified,reads};
}

test("exact token observations preserve precision, token-value basis and age without a market-hours or invented freshness policy",async()=>{
  const f=fixture(),result=await f.service.snapshot([f.asset.id],f.context),value=result.assets[0].observations[0];
  assert.equal(value.status,"observed");assert.equal(value.priceUsd,"123.45678901");assert.equal(value.includesB20Multiplier,true);
  assert.equal(value.priceAgeSeconds,3600);assert.equal(value.marketCoverage,"24_5");assert.equal(value.freshnessPolicyApplied,false);
  assert.equal(result.executionProtection,"not_evaluated");assert.equal(result.availabilityPolicy,"24_7");assert.equal(result.automaticFallback,false);
  assert.deepEqual(f.verified,[f.feed.proxy.address,f.feed.aggregator.address]);assert.equal(value.roundId,"1");
});

test("invalid mappings, duplicate tokens and unapproved configuration fields are rejected",async()=>{
  const f=fixture();
  assert.throws(()=>new MarketReferences({config:{...f.config,chainlink:[{...f.feed,tokenAddress:address(2)}]},chain:f.chain,catalog:f.catalog}),{code:"INVALID_REFERENCE_CONFIG"});
  assert.throws(()=>new MarketReferences({config:{...f.config,chainlink:[f.feed,f.feed]},chain:f.chain,catalog:f.catalog}),{code:"INVALID_REFERENCE_CONFIG"});
  assert.throws(()=>referenceConfigSchema.parse({...f.config,maxDeviationBps:200}));
  assert.throws(()=>referenceConfigSchema.parse({...f.config,chainlink:[{...f.feed,priceBasis:"usd_per_share"}]}));
  await assert.rejects(f.service.snapshot([f.asset.id,f.asset.id],f.context),{code:"INVALID_ASSETS"});
  await assert.rejects(f.service.snapshot(["UNKNOWN"],f.context),{code:"UNKNOWN_ASSET"});
});

test("changed feed bindings, invalid values and missing B20 adjustments become unavailable without forwarding raw errors",async()=>{
  for(const [field,value,reason] of [["binding",address(22),"REFERENCE_BINDING_CHANGED"],["description","Wrong feed","REFERENCE_BINDING_CHANGED"],
    ["decimals",18n,"REFERENCE_BINDING_CHANGED"],["answer",0n,"INVALID_REFERENCE_PRICE"],["answer",-1n,"INVALID_REFERENCE_PRICE"],
    ["updatedAt",0n,"INVALID_REFERENCE_PRICE"]]){
    const f=fixture();f.state[field]=value;
    assert.equal((await f.service.snapshot([f.asset.id],f.context)).assets[0].observations[0].reason,reason);
  }
  const future=fixture();future.state.updatedAt=BigInt(future.seconds+1);assert.equal((await future.service.snapshot([future.asset.id],future.context)).assets[0].observations[0].reason,"INVALID_REFERENCE_PRICE");
  const wrongBasis=fixture();wrongBasis.feed.includesB20Multiplier=false;
  const service=new MarketReferences({config:wrongBasis.config,chain:wrongBasis.chain,catalog:wrongBasis.catalog});
  assert.equal((await service.snapshot([wrongBasis.asset.id],wrongBasis.context)).assets[0].observations[0].reason,"INVALID_REFERENCE_BASIS");
  const failed=fixture();failed.chain.read=async()=>{throw Error("PRIVATE_PROVIDER_KEY");};
  const output=await failed.service.snapshot([failed.asset.id],failed.context);assert.equal(output.assets[0].observations[0].status,"unavailable");assert.ok(!JSON.stringify(output).includes("PRIVATE_PROVIDER"));
});

test("a reorg invalidates onchain observations and missing mapping never silently borrows another asset's feed",async()=>{
  const f=fixture();f.state.canonical="0x"+"b".repeat(64);
  const result=await f.service.snapshot([f.asset.id,f.cash.id],f.context);
  assert.ok(result.assets.every(row=>row.observations[0].reason==="BLOCK_UNVERIFIED"));
  f.state.canonical=hash;
  assert.equal((await f.service.snapshot([f.cash.id],f.context)).assets[0].observations[0].reason,"NOT_CONFIGURED");
});

function responseFor(f,attributes){return {data:{type:"simple_token_price",id:"PRIVATE_REQUEST_ID",attributes:{token_prices:{[f.asset.address]:"123.456789012345678901"},...attributes}}};}
test("CoinGecko uses exact Base contracts and a fixed host; unknown timestamps and source independence stay explicit",async()=>{
  const f=fixture();let calls=0;
  const client=new CoinGeckoReferences({apiKey:"PRIVATE_TEST_KEY",now:()=>f.now,fetchImpl:async(url,options)=>{
    calls++;assert.equal(url.hostname,"pro-api.coingecko.com");assert.ok(url.pathname.includes("/networks/base/token_price/"));
    assert.ok(url.pathname.endsWith(f.asset.address.toLowerCase()+","+f.cash.address.toLowerCase()));
    assert.equal(url.searchParams.has("include_inactive_source"),false);assert.equal(options.redirect,"error");assert.equal(options.method,"GET");
    assert.equal(options.headers["x-cg-pro-api-key"],"PRIVATE_TEST_KEY");assert.ok(options.signal instanceof AbortSignal);
    return Response.json(responseFor(f,{last_trade_timestamp:{[f.asset.address]:String(f.seconds-10000)},total_reserve_in_usd:{[f.asset.address]:"20000.123"}}));
  }});
  const result=await client.prices([f.asset,f.cash]),value=result.get(f.asset.address.toLowerCase());
  assert.equal(calls,1);assert.equal(value.priceUsd,"123.456789012345678901");assert.equal(value.independence,"not_established");assert.equal(value.priceUpdatedAt,null);
  assert.equal(value.lastTradeAt,new Date((f.seconds-10000)*1000).toISOString());assert.equal(value.totalReserveUsd,"20000.123");
  assert.equal(value.volume24hUsd,null);assert.equal(value.poolAddress,null);assert.equal(result.get(f.cash.address.toLowerCase()).reason,"NOT_COVERED");
  assert.ok(!JSON.stringify([...result.values()]).includes("PRIVATE"));
});

test("provider errors, malformed or excessive responses, invalid prices and future trades cannot fabricate usable observations",async()=>{
  const f=fixture();
  for(const fetchImpl of [async()=>{throw Error("PRIVATE_AUTH_URL");},async()=>new Response("PRIVATE_ERROR_BODY",{status:429}),
    async()=>new Response("x".repeat(262145)),async()=>Response.json({data:{type:"wrong",attributes:{}}})]){
    const client=new CoinGeckoReferences({apiKey:"key",fetchImpl});
    const result=await client.prices([f.asset]);assert.equal(result.get(f.asset.address.toLowerCase()).reason,"PROVIDER_UNAVAILABLE");assert.ok(!JSON.stringify([...result.values()]).includes("PRIVATE"));
  }
  for(const price of ["0","-1","NaN",1.2,"1e100"]){
    const client=new CoinGeckoReferences({apiKey:"key",fetchImpl:async()=>Response.json(responseFor(f,{token_prices:{[f.asset.address]:price}}))});
    assert.equal((await client.prices([f.asset])).get(f.asset.address.toLowerCase()).reason,"INVALID_PRICE");
  }
  const future=new CoinGeckoReferences({apiKey:"key",now:()=>f.now,fetchImpl:async()=>Response.json(responseFor(f,{last_trade_timestamp:{[f.asset.address]:String(f.seconds+1)}}))});
  assert.equal((await future.prices([f.asset])).get(f.asset.address.toLowerCase()).lastTradeAt,null);
});

test("sources remain separate when one fails, and cancellation is not a successful market read",async()=>{
  const f=fixture();f.chain.read=async()=>{throw Error("Oracle down");};
  const client=new CoinGeckoReferences({apiKey:"key",now:()=>f.now,fetchImpl:async()=>Response.json(responseFor(f,{}))});
  const service=new MarketReferences({config:{...f.config,coingecko:{enabled:true}},chain:f.chain,catalog:f.catalog,coingecko:client,now:()=>f.now});
  const result=await service.snapshot([f.asset.id],f.context);
  assert.equal(result.assets[0].observations[0].status,"unavailable");assert.equal(result.assets[0].observations[1].status,"observed");
  assert.equal(result.automaticFallback,false);assert.equal(result.executionProtection,"not_evaluated");
  const controller=new AbortController();controller.abort();
  await assert.rejects(service.snapshot([f.asset.id],f.context,{signal:controller.signal}),error=>error.name==="AbortError");
});

test("reference configuration loads privately with bounded size and no embedded provider credentials",async t=>{
  const f=fixture(),directory=await mkdtemp(join(tmpdir(),"zyneth-reference-config-")),filename=join(directory,"references.json");
  t.after(()=>rm(directory,{recursive:true,force:true}));
  await writeFile(filename,JSON.stringify(f.config));
  const service=await loadMarketReferences(filename,{chain:f.chain,catalog:f.catalog,now:()=>f.now});
  assert.equal((await service.snapshot([f.asset.id],f.context)).assets[0].observations[0].status,"observed");
  await writeFile(filename," ".repeat(65537));await assert.rejects(loadMarketReferences(filename,{chain:f.chain,catalog:f.catalog}),{code:"INVALID_REFERENCE_CONFIG"});
  await writeFile(filename,JSON.stringify({...f.config,apiKey:"DO_NOT_SAVE_KEYS_HERE"}));
  await assert.rejects(loadMarketReferences(filename,{chain:f.chain,catalog:f.catalog}));
});

test("ambiguous provider address casing cannot replace one exact token's price",async()=>{
  const f=fixture();assert.notEqual(f.asset.address,f.asset.address.toLowerCase());
  const client=new CoinGeckoReferences({apiKey:"key",fetchImpl:async()=>Response.json(responseFor(f,{token_prices:{[f.asset.address]:"123",[f.asset.address.toLowerCase()]:"456"}}))});
  assert.equal((await client.prices([f.asset])).get(f.asset.address.toLowerCase()).reason,"PROVIDER_UNAVAILABLE");
});
