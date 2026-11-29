import {Interface, Transaction, getBytes, keccak256} from "ethers";
import {ExecutionError, requireExecution} from "./errors.mjs";
import {adapterInterface, classicHops, factoryInterface, poolIds, quoteInterfaces, registryInterface, sameAddress, slipstreamPath, tokenInterface, vaultInterface} from "./routes.mjs";
import {TRADE_FEE_BPS} from "./trading-fees.mjs";

const gasOracle = "0x420000000000000000000000000000000000000F";
const feeInterface = new Interface(["function getL1FeeUpperBound(uint256) view returns(uint256)", "function getOperatorFee(uint256) view returns(uint256)"]);
const routerBindings = new Interface(["function defaultFactory() view returns(address)", "function factory() view returns(address)", "function poolManager() view returns(address)"]);
const styleNumber = style => style === "safe" ? 0 : 1;

/// Read-only JSON-RPC boundary. This module never creates a signer or broadcasts a transaction.
export class BaseRpcChain {
  constructor(provider, config, catalog) { this.provider = provider; this.config = config; this.catalog = catalog; }

  async snapshot() {
    requireExecution(BigInt(await this.provider.send("eth_chainId", [])) === 8453n, "WRONG_CHAIN", "RPC must target Base Mainnet", 503);
    const block = await this.provider.send("eth_getBlockByNumber", ["latest", false]);
    requireExecution(block?.hash && block.baseFeePerGas !== undefined, "RPC_UNAVAILABLE", "Block data is unavailable", 503);
    const tip = BigInt(await this.provider.send("eth_maxPriorityFeePerGas", []));
    requireExecution(tip >= 0n, "RPC_UNAVAILABLE", "Fee data is invalid", 503);
    return {number: Number(BigInt(block.number)), hash: block.hash, timestamp: Number(BigInt(block.timestamp)),
      tag: block.number, baseFeePerGas: BigInt(block.baseFeePerGas), maxPriorityFeePerGas: tip,
      maxFeePerGas: BigInt(block.baseFeePerGas) * 2n + tip, verified: new Set(), boundAdapters: new Set()};
  }

  async read(address, iface, method, args, context, from) {
    const transaction = {to: address, data: iface.encodeFunctionData(method, args)};
    if (from) transaction.from = from;
    const raw = await this.provider.send("eth_call", [transaction, context.tag]);
    return iface.decodeFunctionResult(method, raw);
  }

  async verifyDeployment(deployment, context) {
    const key = `${deployment.address.toLowerCase()}:${deployment.codeHash}`;
    if (context.verified.has(key)) return;
    const code = await this.provider.send("eth_getCode", [deployment.address, context.tag]);
    requireExecution(code !== "0x" && keccak256(code).toLowerCase() === deployment.codeHash.toLowerCase(), "DEPLOYMENT_MISMATCH", "Configured deployed bytecode does not match", 503);
    context.verified.add(key);
  }

  async validateVault(intent, targetTokens, context) {
    const config = this.config;
    await this.verifyDeployment(config.factory, context); await this.verifyDeployment(config.registry, context);
    requireExecution(sameAddress((await this.read(config.factory.address, factoryInterface, "registry", [], context))[0], config.registry.address), "DEPLOYMENT_MISMATCH", "Factory registry mismatch", 503);
    await this.verifyTradingFees(context, intent.vault);
    requireExecution((await this.read(config.factory.address, factoryInterface, "isVault", [intent.vault], context))[0], "UNKNOWN_VAULT", "Vault is not registered with the configured factory");
    requireExecution(sameAddress((await this.read(intent.vault, vaultInterface, "owner", [], context))[0], intent.owner), "WRONG_OWNER", "Wallet does not own this vault", 403);
    requireExecution(sameAddress((await this.read(intent.vault, vaultInterface, "registry", [], context))[0], config.registry.address)
      && sameAddress((await this.read(config.registry.address, registryInterface, "usdc", [], context))[0], config.usdc), "DEPLOYMENT_MISMATCH", "Vault settlement configuration mismatch", 503);
    requireExecution(!(await this.read(intent.vault, vaultInterface, "closed", [], context))[0], "VAULT_CLOSED", "Vault trading is closed", 409);
    requireExecution(!(await this.read(config.registry.address, registryInterface, "executionPaused", [], context))[0], "EXECUTION_PAUSED", "Execution is paused", 409);
    const ownerCode = await this.provider.send("eth_getCode", [intent.owner, context.tag]);
    requireExecution(ownerCode === "0x", "UNSUPPORTED_ACCOUNT", "This transaction mode requires an undelegated EOA wallet");
    const currentTokens = [...(await this.read(intent.vault, vaultInterface, "tokens", [], context))[0]];
    if(intent.action==="liquidate")requireExecution(currentTokens.every((token,i)=>sameAddress(token,targetTokens[i])),"INVALID_BASKET","Liquidation must use this vault's existing constituents");
    else try { await this.read(config.registry.address, registryInterface, "validateBasket", [targetTokens, styleNumber(intent.style)], context); }
    catch (error) { if (error instanceof ExecutionError) throw error; throw new ExecutionError("INVALID_BASKET", "Basket does not satisfy current registry composition, eligibility, or style rules"); }
    const nonce = (await this.read(intent.vault, vaultInterface, "nonce", [], context))[0];
    const balances = new Map();
    for (const token of new Set([...currentTokens, ...targetTokens, config.usdc].map(token => token.toLowerCase()))) {
      balances.set(token, (await this.read(token, tokenInterface, "balanceOf", [intent.vault], context))[0]);
    }
    const ownerCash = (await this.read(config.usdc, tokenInterface, "balanceOf", [intent.owner], context))[0];
    requireExecution(ownerCash >= BigInt(intent.depositUsdc), "INSUFFICIENT_USDC", "Wallet USDC balance is below the requested deposit");
    const allowance = (await this.read(config.usdc, tokenInterface, "allowance", [intent.owner, intent.vault], context))[0];
    return {currentTokens, nonce, balances, approvalRequired: allowance < BigInt(intent.depositUsdc)};
  }

  async verifyTradingFees(context,vault=null){
    requireExecution(sameAddress((await this.read(this.config.factory.address,factoryInterface,"feeRecipient",[],context))[0],this.config.feeRecipient),
      "DEPLOYMENT_MISMATCH","Factory trading fee recipient mismatch",503);
    if(vault!==null)requireExecution(sameAddress((await this.read(vault,vaultInterface,"feeRecipient",[],context))[0],this.config.feeRecipient)
      &&(await this.read(vault,vaultInterface,"TRADE_FEE_BPS",[],context))[0]===BigInt(TRADE_FEE_BPS),
      "DEPLOYMENT_MISMATCH","Vault trading fee configuration mismatch",503);
  }

  async checkRoute(route, context) {
    const adapter = route.adapter;
    if (!context.boundAdapters.has(adapter.id)) {
      for (const entry of [adapter.deployment, adapter.router, adapter.factory, adapter.quoter, adapter.poolManager, adapter.permit2].filter(Boolean)) await this.verifyDeployment(entry, context);
      const address = adapter.deployment.address;
      requireExecution((await this.read(this.config.registry.address, registryInterface, "adapters", [address], context))[0], "ADAPTER_DISABLED", "Adapter is disabled", 409);
      requireExecution(sameAddress((await this.read(address, adapterInterface, "router", [], context))[0], adapter.router.address), "DEPLOYMENT_MISMATCH", "Adapter router mismatch", 503);
      if (adapter.kind !== "v4") {
        requireExecution(sameAddress((await this.read(address, adapterInterface, "factory", [], context))[0], adapter.factory.address)
          && sameAddress((await this.read(adapter.router.address, routerBindings, adapter.kind === "classic" ? "defaultFactory" : "factory", [], context))[0], adapter.factory.address), "DEPLOYMENT_MISMATCH", "Router factory mismatch", 503);
        if (adapter.kind === "slipstream") requireExecution(sameAddress((await this.read(adapter.quoter.address, quoteInterfaces.slipstream, "factory", [], context))[0], adapter.factory.address), "DEPLOYMENT_MISMATCH", "Quoter factory mismatch", 503);
      } else {
        requireExecution(sameAddress((await this.read(address, adapterInterface, "permit2", [], context))[0], adapter.permit2.address)
          && sameAddress((await this.read(address, adapterInterface, "poolManager", [], context))[0], adapter.poolManager.address)
          && sameAddress((await this.read(adapter.router.address, routerBindings, "poolManager", [], context))[0], adapter.poolManager.address)
          && sameAddress((await this.read(adapter.quoter.address, quoteInterfaces.v4, "poolManager", [], context))[0], adapter.poolManager.address), "DEPLOYMENT_MISMATCH", "v4 deployment binding mismatch", 503);
      }
      context.boundAdapters.add(adapter.id);
    }
    for (const id of poolIds(route)) requireExecution((await this.read(adapter.deployment.address, adapterInterface, "allowedPools", [id], context))[0], "POOL_DISABLED", "Pool route is not approved", 409);
  }

  async quote(route, amountIn, context, caller) {
    await this.checkRoute(route, context);
    let result;
    if (route.adapter.kind === "classic") {
      result = await this.read(route.adapter.router.address, quoteInterfaces.classic, "getAmountsOut", [amountIn, classicHops(route)], context, caller);
      const amounts = result[0];
      requireExecution(amounts.length === route.addresses.length && amounts[0] === amountIn, "INVALID_QUOTE", "Router returned an inconsistent quote");
      return amounts.at(-1);
    }
    if (route.adapter.kind === "slipstream") result = await this.read(route.adapter.quoter.address, quoteInterfaces.slipstream, "quoteExactInput", [slipstreamPath(route), amountIn], context, caller);
    else result = await this.read(route.adapter.quoter.address, quoteInterfaces.v4, "quoteExactInputSingle", [{poolKey: route.poolKey,
      zeroForOne: sameAddress(route.addresses[0], route.poolKey.currency0), exactAmount: amountIn, hookData: route.hookData}], context, caller);
    return result[0];
  }

  async simulate(intent, data, context, reviewedFees = {}) {
    const transaction = {from: intent.owner, to: intent.vault, data, value: "0x0"};
    await this.provider.send("eth_call", [transaction, context.tag]);
    const estimate = BigInt(await this.provider.send("eth_estimateGas", [transaction, context.tag]));
    const gasLimit = reviewedFees.gasLimit ?? (estimate * BigInt(this.config.policy.gasBufferBps) + 9999n) / 10000n;
    const maxFeePerGas=reviewedFees.maxFeePerGas??context.maxFeePerGas,maxPriorityFeePerGas=reviewedFees.maxPriorityFeePerGas??context.maxPriorityFeePerGas;
    requireExecution(estimate > 0n && gasLimit >= estimate && gasLimit <= BigInt(this.config.policy.maxGas), "GAS_LIMIT_EXCEEDED", "Plan exceeds configured gas policy");
    // Estimate the L1 component using the protocol's unsigned-transaction-size upper-bound API.
    const nonce = BigInt(await this.provider.send("eth_getTransactionCount", [intent.owner, context.tag]));
    requireExecution(nonce <= BigInt(Number.MAX_SAFE_INTEGER), "RPC_UNAVAILABLE", "Unsupported account nonce", 503);
    const unsigned = Transaction.from({type: 2, chainId: 8453, to: intent.vault, data, value: 0n, nonce: Number(nonce), gasLimit,
      maxFeePerGas, maxPriorityFeePerGas}).unsignedSerialized;
    const l1Fee = (await this.read(gasOracle, feeInterface, "getL1FeeUpperBound", [getBytes(unsigned).length], context))[0];
    const operatorFee = (await this.read(gasOracle, feeInterface, "getOperatorFee", [gasLimit], context))[0];
    const totalFee = gasLimit * maxFeePerGas + l1Fee + operatorFee;
    return {estimate, gasLimit, l1Fee, operatorFee, totalFee};
  }

  async assertFresh(context, deadline, intent, expectedNonce, data) {
    const latest = await this.provider.send("eth_getBlockByNumber", ["latest", false]);
    const original = await this.provider.send("eth_getBlockByNumber", [context.tag, false]);
    requireExecution(original?.hash === context.hash, "CHAIN_REORG", "The quoted block is no longer canonical", 409);
    requireExecution(Number(BigInt(latest.number)) - context.number <= this.config.policy.maxBlockLag
      && BigInt(latest.timestamp) + BigInt(this.config.policy.minSigningSeconds) <= deadline, "QUOTE_EXPIRED", "Refresh the quote before signing", 409);
    requireExecution(!(await this.read(this.config.registry.address, registryInterface, "executionPaused", [], {tag: latest.number}))[0]
      && !(await this.read(intent.vault, vaultInterface, "closed", [], {tag: latest.number}))[0], "EXECUTION_UNAVAILABLE", "Execution availability changed; refresh the plan", 409);
    const nonce = (await this.read(intent.vault, vaultInterface, "nonce", [], {tag: latest.number}))[0];
    requireExecution(nonce === expectedNonce, "STALE_NONCE", "Vault changed during preparation; refresh the plan", 409);
    requireExecution(BigInt(latest.baseFeePerGas) + context.maxPriorityFeePerGas <= context.maxFeePerGas,
      "FEE_CHANGED", "Base fee changed; refresh the plan", 409);
    // Recheck the complete call at the newest observed head, without fabricated balances or approvals.
    try { await this.provider.send("eth_call", [{from: intent.owner, to: intent.vault, data, value: "0x0"}, latest.number]); }
    catch { throw new ExecutionError("STATE_CHANGED", "The complete call no longer simulates; refresh the plan", 409); }
    const nativeBalance = BigInt(await this.provider.send("eth_getBalance", [intent.owner, latest.number]));
    return nativeBalance;
  }
}
