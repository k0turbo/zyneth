import {Interface} from "ethers";
import {requireExecution,ExecutionError} from "../errors.mjs";
import {factoryInterface,registryInterface,vaultInterface,tokenInterface,sameAddress} from "../routes.mjs";
import {grantInputSchema,GRANT_ISSUER,GRANT_AUDIENCE} from "../thesis/policy.mjs";
import {tradingFeePolicy} from "../trading-fees.mjs";

const factory=new Interface(["function vaultCount(address) view returns(uint256)","function vaultAt(address,uint256) view returns(address)",
  "function createVault(address[5],uint8) returns(address)","event VaultCreated(address indexed owner,address indexed vault,uint8 style,address[5] tokens)"]);
const metadata=new Interface(["function decimals() view returns(uint8)","function assets(address) view returns(uint8 kind,uint8 risk,bool registered,bool enabled)"]);
const vaultState=new Interface(["function style() view returns(uint8)","function invested() view returns(bool)"]);
const hex=value=>"0x"+BigInt(value).toString(16);
const sameTokens=(a,b)=>a.length===b.length&&a.every((value,i)=>sameAddress(value,b[i]));
export function internalGrant(context,agreement=null){
  const now=Math.floor(Date.now()/1000),parsed=grantInputSchema.parse(context);
  return {iss:GRANT_ISSUER,aud:GRANT_AUDIENCE,sub:parsed.owner.toLowerCase(),iat:now,exp:now+900,context:parsed,sessionId:null,agreement};
}
function readContext(owner,vault){return {intentId:"00000000-0000-4000-8000-000000000001",chainId:8453,owner,vault,mode:"discuss",budgetUsdc:"0",style:"safe",slippageBps:50};}

/// Uses only the reviewed, read-only execution provider. No signer or broadcast API.
export class PortfolioService {
  constructor(thesis) {
    this.thesis=thesis;this.planner=thesis.planner;this.chain=thesis.chain;this.config=thesis.planner.config;this.catalog=thesis.catalog;
  }
  async snapshot(){
    const ctx=await this.chain.snapshot();
    requireExecution(ctx.timestamp<=Date.now()/1000+5&&Date.now()/1000-ctx.timestamp<=90,"STALE_CHAIN_DATA","RPC head is too old for a current review",503);
    await this.chain.verifyDeployment(this.config.factory,ctx);await this.chain.verifyDeployment(this.config.registry,ctx);
    requireExecution(sameAddress((await this.chain.read(this.config.factory.address,factoryInterface,"registry",[],ctx))[0],this.config.registry.address)
      &&sameAddress((await this.chain.read(this.config.registry.address,registryInterface,"usdc",[],ctx))[0],this.config.usdc),"DEPLOYMENT_MISMATCH","Deployment binding changed",503);
    await this.chain.verifyTradingFees(ctx);
    return ctx;
  }
  async requireOwner(owner,vault){return this.thesis.scope(internalGrant(readContext(owner,vault)));}
  async nonce(owner,vault){const ctx=await this.requireOwner(owner,vault);return vault===null?null:(await this.chain.read(vault,vaultInterface,"nonce",[],ctx))[0].toString();}
  async listVaults(owner,cursor=0){
    const ctx=await this.snapshot(),count=(await this.chain.read(this.config.factory.address,factory,"vaultCount",[owner],ctx))[0];
    requireExecution(count<=BigInt(Number.MAX_SAFE_INTEGER),"RPC_UNAVAILABLE","Vault count is unsupported",503);
    const total=Number(count),vaults=[];
    for(let i=cursor;i<Math.min(total,cursor+10);i++)vaults.push((await this.chain.read(this.config.factory.address,factory,"vaultAt",[owner,i],ctx))[0]);
    return {vaults,total,nextCursor:cursor+10<total?cursor+10:null,block:{number:ctx.number,hash:ctx.hash}};
  }
  async assetDetails(addresses,ctx,{includeResearch=true}={}){
    const research=includeResearch?await this.thesis.research():{assets:[]};
    return Promise.all(addresses.map(async address=>{
      const known=this.catalog.byAddress.get(address.toLowerCase()),record=research.assets.find(row=>row.assetId===known?.id);
      const decimals=Number((await this.chain.read(address,metadata,"decimals",[],ctx))[0]);
      let kind="cash",risk=null,enabled=true;
      if(!sameAddress(address,this.config.usdc)){
        const state=await this.chain.read(this.config.registry.address,metadata,"assets",[address],ctx);
        kind=state[0]===0n?"crypto":"stock";risk=state[1]===0n?"established":"speculative";enabled=state[2]&&state[3];
      }
      return {assetId:known?.id??null,address,decimals,name:record?.name??known?.id??"Uncatalogued asset",symbol:record?.symbol??known?.id??null,kind,risk,enabled};
    }));
  }
  async portfolio(owner,vault){
    const ctx=await this.requireOwner(owner,vault),tokens=[...(await this.chain.read(vault,vaultInterface,"tokens",[],ctx))[0],this.config.usdc];
    const [details,balances,style,invested,nonce,closed]=await Promise.all([this.assetDetails(tokens,ctx),
      Promise.all(tokens.map(address=>this.chain.read(address,tokenInterface,"balanceOf",[vault],ctx))),
      this.chain.read(vault,vaultState,"style",[],ctx),this.chain.read(vault,vaultState,"invested",[],ctx),
      this.chain.read(vault,vaultInterface,"nonce",[],ctx),this.chain.read(vault,vaultInterface,"closed",[],ctx)]);
    return {block:{number:ctx.number,hash:ctx.hash},vault,nonce:nonce[0].toString(),closed:closed[0],valuation:"not_computed",style:style[0]===0n?"safe":"volatile",invested:invested[0],
      positions:details.map((row,i)=>({...row,amount:balances[i][0].toString(),settlementCash:sameAddress(row.address,this.config.usdc)})),
      notice:"Balances are token units at the reported block. No USD valuation or performance is computed."};
  }
  async wallet(owner){
    const ctx=await this.snapshot(),amount=(await this.chain.read(this.config.usdc,tokenInterface,"balanceOf",[owner],ctx))[0];
    const decimals=Number((await this.chain.read(this.config.usdc,metadata,"decimals",[],ctx))[0]);
    const eth=await this.chain.provider.send("eth_getBalance",[owner,ctx.tag]);
    return {chainId:8453,usdc:{address:this.config.usdc,amount:amount.toString(),decimals},ethWei:BigInt(eth).toString(),block:{number:ctx.number,hash:ctx.hash}};
  }
  async costedCall(owner,to,data,ctx){
    requireExecution(await this.chain.provider.send("eth_getCode",[owner,ctx.tag])==="0x","UNSUPPORTED_ACCOUNT","An undelegated embedded EOA is required");
    const fee=await this.chain.simulate({owner,vault:to},data,ctx);
    requireExecution(BigInt(await this.chain.provider.send("eth_getBalance",[owner,ctx.tag]))>=fee.totalFee,"INSUFFICIENT_GAS_BALANCE","Wallet ETH does not cover network fees");
    return {transaction:{chainId:"0x2105",from:owner,to,data,value:"0x0",gas:hex(fee.gasLimit),maxFeePerGas:hex(ctx.maxFeePerGas),maxPriorityFeePerGas:hex(ctx.maxPriorityFeePerGas)},
      fees:{gasLimit:fee.gasLimit.toString(),l1DataFeeUpperBoundWei:fee.l1Fee.toString(),operatorFeeWei:fee.operatorFee.toString(),feeCeilingAtQuoteBlockWei:fee.totalFee.toString()},
      block:{number:ctx.number,hash:ctx.hash},expiresAt:Math.min(ctx.timestamp+90,Math.floor(Date.now()/1000)+90)};
  }
  async createVault(context,proposal,agreement){
    await this.thesis.prepare({proposalId:proposal.id},internalGrant(context,agreement),proposal);
    const {owner,style}=context,ctx=await this.snapshot(),tokens=proposal.allocations.map(row=>this.catalog.assets.get(row.assetId)?.address),styleNumber=style==="safe"?0:1;
    await this.chain.read(this.config.registry.address,registryInterface,"validateBasket",[tokens,styleNumber],ctx);
    const count=(await this.chain.read(this.config.factory.address,factory,"vaultCount",[owner],ctx))[0];
    const call=await this.costedCall(owner,this.config.factory.address,factory.encodeFunctionData("createVault",[tokens,styleNumber]),ctx);
    return {kind:"create_vault",context,payload:{...call,tradingFees:{policy:tradingFeePolicy(this.config),chargedUsdc:"0"},creation:{tokens,count:count.toString()},style,assets:await this.assetDetails(tokens,ctx),
      notice:"Creates an empty vault using the agent's exact user-agreed basket and style. Spends network gas only; no USDC is invested."},expiresAt:Math.min(call.expiresAt,agreement.expiresAt)};
  }
  async purchase(context,proposal,agreement){
    if(proposal.action==="create_vault")return this.createVault(context,proposal,agreement);
    const plan=await this.thesis.prepare({proposalId:proposal.id},internalGrant(context,agreement),proposal);
    if(plan.status==="approval_required"){
      const ctx=await this.requireOwner(context.owner,context.vault),call=await this.costedCall(context.owner,this.config.usdc,plan.approval.data,ctx);
      const {approval,...details}=plan;
      return {kind:"approve",payload:{...details,...call,assets:await this.assetDetails(proposal.allocations.map(row=>this.catalog.assets.get(row.assetId).address),ctx)},
        expiresAt:Math.min(call.expiresAt,proposal.expiresAt)};
    }
    requireExecution(plan.status==="ready","INVALID_PLAN","Execution plan unavailable",503);
    const ctx=await this.requireOwner(context.owner,context.vault);
    return {kind:plan.action==="liquidate"?"liquidate":"execute",payload:{...plan,assets:await this.assetDetails(plan.targetAssets.map(id=>this.catalog.assets.get(id).address),ctx,{includeResearch:plan.action!=="liquidate"})},expiresAt:Math.min(plan.expiresAt,proposal.expiresAt)};
  }
  async validate(profile,review){
    const now=Math.floor(Date.now()/1000),{payload,context}=review,call=payload.transaction;
    requireExecution(review.expires_at>=now+this.config.policy.minSigningSeconds,"REVIEW_EXPIRED","Refresh this review before signing",409);
    requireExecution(sameAddress(context.owner,profile.wallet)&&sameAddress(call.from,profile.wallet)&&call.chainId==="0x2105"&&BigInt(call.value)===0n,"INVALID_REVIEW","Review identity does not match",409);
    const ctx=await this.snapshot(),quoted=await this.chain.provider.send("eth_getBlockByNumber",[hex(payload.block.number),false]);
    requireExecution(quoted?.hash===payload.block.hash&&ctx.number-payload.block.number<=this.config.policy.maxBlockLag,"REVIEW_STALE","Quoted block changed or became stale; refresh the review",409);
    if(review.kind==="create_vault"){
      const decoded=factory.decodeFunctionData("createVault",call.data);
      requireExecution(sameAddress(call.to,this.config.factory.address)&&sameTokens([...decoded[0]],payload.creation.tokens)&&decoded[1]===BigInt(context.style==="safe"?0:1),"INVALID_REVIEW","Invalid vault creation call",409);
      requireExecution((await this.chain.read(this.config.factory.address,factory,"vaultCount",[context.owner],ctx))[0]===BigInt(payload.creation.count),"REVIEW_STALE","Vault list changed; refresh the review",409);
    }else{
      await this.requireOwner(context.owner,context.vault);
      if(review.kind==="approve"){
        const decoded=tokenInterface.decodeFunctionData("approve",call.data);
        requireExecution(sameAddress(call.to,this.config.usdc)&&sameAddress(decoded[0],context.vault)&&decoded[1]===BigInt(context.budgetUsdc),"INVALID_REVIEW","Approval does not match deposit authorization",409);
        requireExecution((await this.chain.read(this.config.usdc,tokenInterface,"allowance",[context.owner,context.vault],ctx))[0]<BigInt(context.budgetUsdc),"REVIEW_STALE","Allowance is sufficient; request a fresh execution review",409);
        await this.chain.validateVault({owner:context.owner,vault:context.vault,style:context.style,depositUsdc:context.budgetUsdc},payload.assets.map(row=>row.address),ctx);
      }else{
        requireExecution(["execute","liquidate"].includes(review.kind)&&sameAddress(call.to,context.vault),"INVALID_REVIEW","Invalid execution target",409);
        if(review.kind==="liquidate"){
          const decoded=vaultInterface.decodeFunctionData("liquidate",call.data);
          requireExecution(context.mode==="liquidate"&&context.budgetUsdc==="0"&&payload.liquidation.closesVault===true
            &&sameAddress(payload.liquidation.recipient,profile.wallet)&&decoded[1]===BigInt(payload.expectedVaultNonce)
            &&decoded[2]>=BigInt(now+this.config.policy.minSigningSeconds),"INVALID_REVIEW","Liquidation authorization changed or expired",409);
        }else{
          const decoded=vaultInterface.decodeFunctionData("execute",call.data);
          requireExecution(decoded[1]===BigInt(context.style==="safe"?0:1)&&decoded[2]===BigInt(context.budgetUsdc)&&decoded[5]>=BigInt(now+this.config.policy.minSigningSeconds),"INVALID_REVIEW","Execution authorization changed or expired",409);
          requireExecution(sameTokens([...decoded[0]],payload.targetAssets.map(id=>this.catalog.assets.get(id)?.address))
            &&decoded[4]===BigInt(payload.expectedVaultNonce),"INVALID_REVIEW","Execution basket or nonce differs from the review",409);
        }
        for(const order of payload.orders){const route=this.catalog.routes.get(order.routeId);requireExecution(route,"INVALID_REVIEW","Unknown route",409);await this.chain.checkRoute(route,ctx);}
      }
    }
    let fees;
    try{fees=await this.chain.simulate({owner:context.owner,vault:call.to},call.data,ctx,{gasLimit:BigInt(call.gas),maxFeePerGas:BigInt(call.maxFeePerGas),maxPriorityFeePerGas:BigInt(call.maxPriorityFeePerGas)});}
    catch(error){if(error instanceof ExecutionError&&error.code!=="GAS_LIMIT_EXCEEDED")throw error;throw new ExecutionError("REVIEW_STALE","The reviewed call no longer simulates; refresh before signing",409);}
    requireExecution(BigInt(call.gas)>=fees.estimate&&BigInt(call.maxFeePerGas)>=ctx.baseFeePerGas+BigInt(call.maxPriorityFeePerGas),"REVIEW_STALE","Network fees changed; refresh the review",409);
    requireExecution(BigInt(await this.chain.provider.send("eth_getBalance",[context.owner,ctx.tag]))>=fees.totalFee,"INSUFFICIENT_GAS_BALANCE","Wallet ETH does not cover the reviewed fee ceiling");
    return {valid:true,reviewId:review.id,transaction:call,expiresAt:review.expires_at,checkedBlock:{number:ctx.number,hash:ctx.hash}};
  }
  async inspect(profile,review,hash,previous=null){
    const ctx=await this.snapshot(),provider=this.chain.provider,call=review.payload.transaction;
    requireExecution(sameAddress(profile.wallet,review.context.owner),"WRONG_OWNER","Wallet does not own this review",403);
    const [transaction,receipt]=await Promise.all([provider.send("eth_getTransactionByHash",[hash]),provider.send("eth_getTransactionReceipt",[hash])]);
    const previousCanonical=async()=>previous?.block_hash?(await provider.send("eth_getBlockByNumber",[hex(previous.block_number),false]))?.hash===previous.block_hash:null;
    if(!transaction){
      const canonical=await previousCanonical();
      if(canonical===false)return {status:"reorged"};
      if(canonical===true)return {status:"unverified"};
      const latestNonce=previous?.nonce!==null&&previous?.nonce!==undefined?BigInt(await provider.send("eth_getTransactionCount",[profile.wallet,ctx.tag])):null;
      return {status:latestNonce!==null&&latestNonce>BigInt(previous.nonce)?"replaced_or_dropped":"unverified"};
    }
    requireExecution(typeof transaction.from==="string"&&typeof transaction.to==="string"&&typeof(transaction.input??transaction.data)==="string"
      &&transaction.hash?.toLowerCase()===hash.toLowerCase()&&(!receipt||receipt.transactionHash?.toLowerCase()===hash.toLowerCase())
      &&sameAddress(transaction.from,profile.wallet)&&sameAddress(transaction.to,call.to)&&(transaction.input??transaction.data).toLowerCase()===call.data.toLowerCase()
      &&BigInt(transaction.value)===0n&&BigInt(transaction.chainId)===8453n,"TRANSACTION_MISMATCH","Transaction differs from the reviewed call",409);
    const nonce=BigInt(transaction.nonce).toString();
    if(!receipt){const canonical=await previousCanonical(),latestNonce=BigInt(await provider.send("eth_getTransactionCount",[profile.wallet,ctx.tag]));
      return {status:canonical===false?"reorged":canonical===true?"unverified":latestNonce>BigInt(nonce)?"replaced_or_dropped":"submitted",nonce};}
    const canonical=await provider.send("eth_getBlockByNumber",[receipt.blockNumber,false]);
    if(canonical?.hash!==receipt.blockHash)return {status:"reorged",nonce};
    const blockNumber=Number(BigInt(receipt.blockNumber)),blockHash=receipt.blockHash;
    if(BigInt(receipt.status)===0n)return {status:"reverted",nonce,blockNumber,blockHash};
    const confirmations=Math.max(0,ctx.number-blockNumber+1),status=confirmations>=2?"confirmed":"included";
    let vault;
    if(status==="confirmed"&&review.kind==="create_vault"){
      for(const log of receipt.logs){if(!sameAddress(log.address,this.config.factory.address))continue;
        let parsed;try{parsed=factory.parseLog(log);}catch{continue;}
        if(parsed?.name==="VaultCreated"&&sameAddress(parsed.args.owner,profile.wallet)&&parsed.args.style===BigInt(review.context.style==="safe"?0:1)&&sameTokens([...parsed.args.tokens],review.payload.creation.tokens))vault=parsed.args.vault;
      }
      requireExecution(vault,"INVALID_RECEIPT","Vault creation event does not match the review",409);
      await this.requireOwner(profile.wallet,vault);
    }
    let liquidation;
    if(review.kind==="liquidate"){
      for(const log of receipt.logs){if(!sameAddress(log.address,review.context.vault))continue;
        let parsed;try{parsed=vaultInterface.parseLog(log);}catch{continue;}
        if(parsed?.name==="Liquidated"&&sameAddress(parsed.args.recipient,profile.wallet)&&parsed.args.nonce===BigInt(review.payload.expectedVaultNonce))
          liquidation={recipient:parsed.args.recipient,usdcReturned:parsed.args.usdcReturned.toString(),closesVault:true};
      }
      requireExecution(liquidation&&BigInt(liquidation.usdcReturned)>=BigInt(review.payload.liquidation.minimumUsdcReturned),"INVALID_RECEIPT","Liquidation receipt does not match the review",409);
    }
    return {status,nonce,blockNumber,blockHash,confirmations,confirmationPolicy:"two_Base_L2_blocks_not_Ethereum_finality",...(vault?{vault}:{}),...(liquidation?{liquidation}:{})};
  }
}
