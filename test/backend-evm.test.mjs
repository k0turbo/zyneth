import {test,before,after} from "node:test";
import assert from "node:assert/strict";
import {JsonRpcProvider,ContractFactory,Contract,keccak256} from "ethers";
import {compile} from "../scripts/compile.mjs";
import {startAnvil} from "./helpers/anvil.mjs";
import {configSchema} from "../backend/schema.mjs";
import {BaseRpcChain} from "../backend/chain.mjs";
import {ExecutionPlanner} from "../backend/planner.mjs";
import {buildCatalog} from "../backend/routes.mjs";
import {buildServer} from "../backend/server.mjs";
import {ThesisService} from "../backend/thesis/service.mjs";
import {parseResearch} from "../backend/thesis/research.mjs";
import {issueAgentGrant} from "../backend/thesis/policy.mjs";
import {verifyPortfolioApplication} from "./helpers/portfolio-app.mjs";
import {agreedGrant} from "./helpers/agreement.mjs";
import {checkDeployment} from "../backend/deployment-check.mjs";
import {MarketReferences} from "../backend/market-references.mjs";

let compiled,anvil;
const weth="0x4200000000000000000000000000000000000006";
const oracle="0x420000000000000000000000000000000000000F";
before(async()=>{compiled=compile({includeTests:true});anvil=await startAnvil();});
after(()=>anvil?.stop());
function artifact(name){for(const group of Object.values(compiled))if(group[name])return group[name];throw Error(name);}
async function deploy(name,signer,args=[]){const a=artifact(name),c=await new ContractFactory(a.abi,a.evm.bytecode.object,signer).deploy(...args);await c.waitForDeployment();return c;}
async function tx(p){return(await p).wait();}

test("private HTTP preparation, real approval, full vault simulation and owner execution agree on an isolated EVM",async t=>{
  const provider=new JsonRpcProvider(anvil.url,undefined,{cacheTimeout:-1,batchMaxCount:1});provider.pollingInterval=10;t.after(()=>provider.destroy());
  const admin=await provider.getSigner(0),owner=await provider.getSigner(1);
  const cash=await deploy("MockUSDC",admin);
  // Only this isolated mock-chain fixture installs test code at protocol predeploy addresses.
  const wethTemplate=await deploy("MockERC20",admin,["WETH"]);
  await provider.send("anvil_setCode",[weth,await provider.getCode(wethTemplate.target)]);
  const gasOracle=await deploy("MockGasPriceOracle",admin);
  await provider.send("anvil_setCode",[oracle,await provider.getCode(gasOracle.target)]);
  const constituents=[new Contract(weth,artifact("MockERC20").abi,admin)];
  for(let i=1;i<5;i++)constituents.push(await deploy("MockERC20",admin,[`ASSET${i}`]));
  const registry=await deploy("ZynethAssetRegistry",admin,[admin.address,cash.target]);
  for(let i=0;i<5;i++)await tx(registry.registerAsset(constituents[i].target,i<3?0:1,0));
  const factory=await deploy("ZynethVaultFactory",admin,[registry.target,admin.address]);
  await tx(factory.connect(owner).createVault(constituents.map(a=>a.target),0));
  const vaultAddress=await factory.vaultAt(owner.address,0),vault=new Contract(vaultAddress,artifact("ZynethPortfolioVault").abi,owner);
  const poolFactory=await deploy("MockDexFactory",admin),permit2=await deploy("MockPermit2",admin);
  const router=await deploy("MockDexRouter",admin,[poolFactory.target,permit2.target]);
  const adapter=await deploy("AerodromeV2Adapter",admin,[admin.address,router.target,poolFactory.target]);
  await tx(registry.setAdapterEnabled(adapter.target,true));
  for(const token of constituents){
    await tx(poolFactory.setPool(cash.target,token.target,0,true));await tx(adapter.setPoolAllowed(cash.target,token.target,false,true));
    await tx(token.mint(router.target,10n**22n));
  }
  await tx(cash.mint(router.target,10n**22n));await tx(cash.mint(owner.address,1000n));
  const deployment=async c=>({address:c.target,codeHash:keccak256(await provider.getCode(c.target))});
  const config=configSchema.parse({chainId:8453,registry:await deployment(registry),factory:await deployment(factory),usdc:cash.target,feeRecipient:admin.address,
    assets:[{id:"USDC",address:cash.target},...constituents.map((a,i)=>({id:`asset${i}`,address:a.target}))],
    adapters:[{id:"classic",kind:"classic",deployment:await deployment(adapter),router:await deployment(router),factory:await deployment(poolFactory)}],
    routes:[...constituents.map((a,i)=>({id:`buy${i}`,adapterId:"classic",tokens:["USDC",`asset${i}`],stable:[false]})),
      ...constituents.map((a,i)=>({id:`sell${i}`,adapterId:"classic",tokens:[`asset${i}`,"USDC"],stable:[false]})),
      {id:"gas",adapterId:"classic",tokens:["asset0","USDC"],stable:[false]}],gasRouteId:"gas"});
  const planner=new ExecutionPlanner(config,new BaseRpcChain(provider,config,buildCatalog(config)));
  const deploymentReport=await checkDeployment(planner);
  assert.equal(deploymentReport.status,"configuration_verified");assert.equal(deploymentReport.releaseApproved,false);
  assert.equal(deploymentReport.verifiedRouteCount,11);assert.equal(deploymentReport.styleAvailability.volatile,false);
  const serviceToken="isolated-test-service-credential-32-plus";
  const app=buildServer({planner,serviceToken});t.after(()=>app.close());
  const body={owner:owner.address,vault:vaultAddress,style:"safe",budgetUsdc:"1000",allocations:constituents.map((a,i)=>({assetId:`asset${i}`,weightBps:2000}))};
  const prepare=async()=>{const response=await app.inject({method:"POST",url:"/v1/baskets/prepare",headers:{authorization:`Bearer ${serviceToken}`},payload:body});assert.equal(response.statusCode,200,response.body);return response.json();};
  const now=Date.now(),research=parseResearch({version:1,assets:constituents.map((a,i)=>({assetId:`asset${i}`,name:`Test asset ${i}`,symbol:`T${i}`,evidence:[{
    id:`e${i}`,title:"Isolated EVM fixture",summary:"Synthetic test evidence, not investment research",sourceUrl:"https://example.invalid/test",
    asOf:new Date(now-1000).toISOString(),expiresAt:new Date(now+3600000).toISOString()}]}))},planner.catalog);
  const thesis=new ThesisService({planner,research:async()=>research});
  const grant=JSON.parse(Buffer.from(issueAgentGrant({intentId:"00000000-0000-4000-8000-000000000001",chainId:8453,owner:owner.address,vault:vaultAddress,
    mode:"deposit",style:"safe",budgetUsdc:"1000",slippageBps:50},"isolated-agent-grant-secret-with-32-bytes").split(".")[1],"base64url").toString("utf8"));
  const proxy=await deploy("MockReferenceFeed",admin),aggregator=await deploy("MockReferenceFeed",admin);
  await tx(proxy.setAggregator(aggregator.target));
  await tx(proxy.setPrice(12345678901n,Math.min((await provider.getBlock("latest")).timestamp,Math.floor(Date.now()/1000))-1));
  thesis.references=new MarketReferences({chain:planner.chain,catalog:planner.catalog,config:{version:1,chainId:8453,coingecko:{enabled:false},chainlink:[{
    assetId:"asset3",tokenAddress:constituents[3].target,proxy:await deployment(proxy),aggregator:await deployment(aggregator),expectedDecimals:8,
    expectedDescription:"Synthetic token / USD",priceBasis:"usd_per_token",marketCoverage:"24_5",includesB20Multiplier:true}]}});
  const observed=await thesis.referencePrices({assetIds:["asset3"]},grant);
  assert.equal(observed.assets[0].observations[0].priceUsd,"123.45678901");assert.equal(observed.executionProtection,"not_evaluated");
  await tx(proxy.setAggregator(router.target));
  assert.equal((await thesis.referencePrices({assetIds:["asset3"]},grant)).assets[0].observations[0].reason,"REFERENCE_BINDING_CHANGED");
  await tx(proxy.setAggregator(aggregator.target));
  const proposed=await thesis.propose({action:"deposit",executionExplanation:"Synthetic agreed deposit",execution:{slippageBps:50,orders:null},thesis:"Synthetic test of the agent-to-vault boundary",allocations:constituents.map((a,i)=>({assetId:`asset${i}`,weightBps:2000,
    rationale:"Synthetic fixture classification",evidenceIds:[`e${i}`]}))},grant);
  const agentApproval=await thesis.prepare({proposalId:proposed.id},agreedGrant(grant,proposed),proposed);assert.equal(agentApproval.status,"approval_required");
  const approval=await prepare();assert.equal(approval.status,"approval_required");assert.equal(await vault.nonce(),0n);
  assert.equal(agentApproval.approval.data,approval.approval.data);
  await tx(owner.sendTransaction(approval.approval));assert.equal(await cash.allowance(owner.address,vaultAddress),1000n);
  const plan=await prepare();assert.equal(plan.status,"ready");assert.equal(plan.orders.length,5);assert.equal(await vault.nonce(),0n,"simulation must not mutate state");
  assert.equal(plan.tradingFees.buyFeeUsdc,"5");assert.equal(plan.tradingFees.investedUsdc,"995");
  const wrongConfig={...config,feeRecipient:owner.address};
  await assert.rejects(new ExecutionPlanner(wrongConfig,new BaseRpcChain(provider,wrongConfig,buildCatalog(wrongConfig))).prepareBasket(body),{code:"DEPLOYMENT_MISMATCH"});
  const agentPlan=await thesis.prepare({proposalId:proposed.id},agreedGrant(grant,proposed),proposed);assert.equal(agentPlan.transaction.data,plan.transaction.data);
  assert.equal(await cash.balanceOf(owner.address),1000n);assert.ok(BigInt(plan.fees.l1DataFeeUpperBoundWei)>0n);assert.ok(BigInt(plan.fees.operatorFeeWei)>0n);
  const treasuryBefore=await cash.balanceOf(admin.address),routerBefore=await cash.balanceOf(router.target);
  const {gas,...call}=plan.transaction;await tx(owner.sendTransaction({...call,gasLimit:gas}));
  assert.equal(await vault.nonce(),1n);assert.equal(await cash.balanceOf(owner.address),0n);
  assert.equal(await cash.balanceOf(admin.address)-treasuryBefore,5n);assert.equal(await cash.balanceOf(router.target)-routerBefore,995n);
  for(const constituent of constituents)assert.equal(await constituent.balanceOf(vaultAddress),100n);
  assert.equal(await cash.allowance(vaultAddress,adapter.target),0n);assert.equal(await cash.allowance(adapter.target,router.target),0n);
  await t.test("social account to purchase, full-sale payout, vault closure and canonical receipt reorgs",async subtest=>{
    await verifyPortfolioApplication(subtest,{provider,thesis,cash,registry,oldOwner:owner,bootstrapAssets:constituents.map((a,i)=>`asset${i}`)});
  });
  await tx(vault.close());
  const closed=await app.inject({method:"POST",url:"/v1/baskets/prepare",headers:{authorization:`Bearer ${serviceToken}`},payload:body});
  assert.equal(closed.statusCode,409);assert.equal(closed.json().error.code,"VAULT_CLOSED");
});
