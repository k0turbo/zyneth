import {keccak256} from "ethers";
import {configSchema, planRequestSchema, basketRequestSchema, basketProposalSchema, splitBudget} from "./schema.mjs";
import {ExecutionError, requireExecution} from "./errors.mjs";
import {buildCatalog, encodeRoute, sameAddress, tokenInterface, vaultInterface, coder} from "./routes.mjs";

const valueString = value => value.toString();
const styleNumber = style => style === "safe" ? 0 : 1;

export class ExecutionPlanner {
  constructor(rawConfig, chain) {
    this.config = configSchema.parse(rawConfig);
    this.catalog = buildCatalog(this.config);
    this.chain = chain;
  }

  async prepareBasket(raw) {
    const request = basketRequestSchema.parse(raw);
    const proposal = basketProposalSchema.parse({style: request.style, allocations: request.allocations});
    let spending;
    try { spending = splitBudget(BigInt(request.budgetUsdc), proposal.allocations); }
    catch { throw new ExecutionError("INVALID_ALLOCATION", "Five unique allocations must sum to 10000 basis points and receive nonzero amounts"); }
    return this.prepare({owner: request.owner, vault: request.vault, style: request.style, slippageBps: request.slippageBps,
      ttlSeconds: request.ttlSeconds, targetAssets: spending.map(value => value.assetId), depositUsdc: request.budgetUsdc,
      orders: spending.map(value => ({tokenIn: this.catalog.cash.id, tokenOut: value.assetId, amountIn: value.amount}))});
  }

  async prepare(raw) {
    const intent = planRequestSchema.parse(raw), {config, catalog, chain} = this;
    requireExecution(intent.slippageBps <= config.policy.maxSlippageBps, "SLIPPAGE_POLICY", "Requested slippage exceeds configured policy");
    requireExecution(new Set(intent.targetAssets).size === 5, "INVALID_BASKET", "Five unique target assets are required");
    const targets = intent.targetAssets.map(id => catalog.assets.get(id)?.address);
    requireExecution(targets.every(Boolean) && !targets.some(token => sameAddress(token, config.usdc)), "UNKNOWN_ASSET", "Target assets must be configured noncash assets");
    const context = await chain.snapshot();
    const state = await chain.validateVault(intent, targets, context);
    const allowedInputs = new Set([...state.currentTokens, ...targets, config.usdc].map(value => value.toLowerCase()));
    const allowedOutputs = new Set([...targets, config.usdc].map(value => value.toLowerCase()));
    const orders = intent.orders.map(order => {
      const input = catalog.assets.get(order.tokenIn), output = catalog.assets.get(order.tokenOut);
      requireExecution(input && output && input !== output && allowedInputs.has(input.address.toLowerCase()) && allowedOutputs.has(output.address.toLowerCase()), "INVALID_ORDER", "Order does not match this vault and target basket");
      requireExecution(sameAddress(input.address, config.usdc) || sameAddress(output.address, config.usdc), "INVALID_ORDER", "Orders must buy from USDC or sell into USDC");
      return {...order, input, output, amount: BigInt(order.amountIn)};
    });
    if (state.approvalRequired) {
      return {status: "approval_required", chainId: 8453, owner: intent.owner, vault: intent.vault, depositUsdc: intent.depositUsdc,
        approval: {chainId: "0x2105", from: intent.owner, to: config.usdc, data: tokenInterface.encodeFunctionData("approve", [intent.vault, BigInt(intent.depositUsdc)]), value: "0x0"},
        nextAction: "Approve the exact USDC deposit, then request a fresh plan. No executable vault call has been issued."};
    }
    const deadline = BigInt(context.timestamp + intent.ttlSeconds);
    const options = [];
    for (const order of orders) {
      const candidates = [...catalog.routes.values()].filter(route => route.tokens[0] === order.tokenIn && route.tokens.at(-1) === order.tokenOut);
      requireExecution(candidates.length <= config.policy.maxCandidatesPerOrder, "ROUTE_POLICY", "Too many configured routes for this asset pair", 503);
      const quoted = [];
      for (const route of candidates) {
        try {
          const amountOut = await chain.quote(route, order.amount, context, intent.vault);
          const quoteMinimum = amountOut * BigInt(10000 - intent.slippageBps) / 10000n;
          const agreedMinimum=BigInt(order.minAmountOut??"0"),minimum=quoteMinimum>agreedMinimum?quoteMinimum:agreedMinimum;
          if (minimum > 0n && minimum<=amountOut && amountOut <= (1n << 128n) - 1n) quoted.push({route, amountOut, minimum});
        } catch (error) {
          if (error instanceof ExecutionError && ["DEPLOYMENT_MISMATCH", "RPC_UNAVAILABLE", "WRONG_CHAIN"].includes(error.code)) throw error;
          // A failed indicative route quote cannot produce an executable route.
        }
      }
      quoted.sort((a,b) => a.amountOut === b.amountOut ? a.route.id.localeCompare(b.route.id, "en") : a.amountOut > b.amountOut ? -1 : 1);
      requireExecution(quoted.length > 0, "NO_ROUTE", "No approved route returned a usable quote");
      options.push(quoted);
    }
    const gasReferenceInput = 10n ** 15n;
    const gasReferenceOutput = await chain.quote(catalog.gasRoute, gasReferenceInput, context, intent.vault);
    requireExecution(gasReferenceOutput > 0n, "FEE_REFERENCE_UNAVAILABLE", "Gas conversion quote is unavailable", 503);
    let selected = options.map(candidates => candidates[0]), best = null, simulationCount = 0;
    const evaluate = async choices => {
      if (simulationCount >= config.policy.maxSimulations) return null;
      simulationCount++;
      const balances = new Map(state.balances);
      balances.set(config.usdc.toLowerCase(), (balances.get(config.usdc.toLowerCase()) ?? 0n) + BigInt(intent.depositUsdc));
      const trades = orders.map((order,i) => {
        const quote = choices[i], inputKey = order.input.address.toLowerCase(), outputKey = order.output.address.toLowerCase();
        requireExecution((balances.get(inputKey) ?? 0n) >= order.amount, "INSUFFICIENT_PLAN_BALANCE", "An order depends on more than available balances and minimum proceeds");
        balances.set(inputKey, balances.get(inputKey) - order.amount);
        balances.set(outputKey, (balances.get(outputKey) ?? 0n) + quote.minimum);
        return {adapter: quote.route.adapter.deployment.address, tokenIn: order.input.address, tokenOut: order.output.address,
          amountIn: order.amount, minAmountOut: quote.minimum, data: encodeRoute(quote.route, deadline)};
      });
      const data = vaultInterface.encodeFunctionData("execute", [targets, styleNumber(intent.style), BigInt(intent.depositUsdc), trades, state.nonce, deadline]);
      const fees = await chain.simulate(intent, data, context);
      const feeUsdc = (fees.totalFee * gasReferenceOutput + gasReferenceInput - 1n) / gasReferenceInput;
      // This is a quote-relative execution score, not NAV or an investment return forecast.
      const referenceValue = choices.reduce((sum, quote,i) => sum + (sameAddress(orders[i].output.address, config.usdc)
        ? quote.amountOut : orders[i].amount * quote.amountOut / options[i][0].amountOut), 0n);
      return {choices: [...choices], trades, data, fees, feeUsdc, score: referenceValue - feeUsdc};
    };
    const attempt = async choices => {
      try { return await evaluate(choices); }
      catch (error) {
        if (error instanceof ExecutionError && ["DEPLOYMENT_MISMATCH", "RPC_UNAVAILABLE", "WRONG_CHAIN"].includes(error.code)) throw error;
        return null;
      }
    };
    best = await attempt(selected);
    // Bounded coordinate search: evaluate complete plans, not standalone adapter gas guesses.
    for (let i = 0; i < options.length && simulationCount < config.policy.maxSimulations; i++) {
      for (const candidate of options[i]) {
        if (candidate === selected[i]) continue;
        const trial = [...selected]; trial[i] = candidate;
        const result = await attempt(trial);
        if (result && (!best || result.score > best.score || (result.score === best.score && result.fees.totalFee < best.fees.totalFee))) {
          best = result; selected = [...result.choices];
        }
      }
    }
    requireExecution(best, "SIMULATION_FAILED", "No evaluated complete plan passed simulation and balance checks");
    const nativeBalance = await chain.assertFresh(context, deadline, intent, state.nonce, best.data);
    requireExecution(nativeBalance >= best.fees.totalFee, "INSUFFICIENT_GAS_BALANCE", "Wallet ETH balance is below the quoted fee ceiling");
    const id = keccak256(coder.encode(["uint256", "address", "address", "bytes32", "uint256", "bytes"], [8453, intent.owner, intent.vault, context.hash, deadline, best.data]));
    return {status: "ready", id, chainId: 8453, owner: intent.owner, vault: intent.vault, style: intent.style,
      block: {number: context.number, hash: context.hash}, expiresAt: Number(deadline), expectedVaultNonce: valueString(state.nonce),
      depositUsdc: intent.depositUsdc, targetAssets: intent.targetAssets,
      orders: orders.map((order,i) => ({tokenIn: order.tokenIn, tokenOut: order.tokenOut, amountIn: order.amountIn,
        quotedAmountOut: valueString(best.choices[i].amountOut), minAmountOut: valueString(best.choices[i].minimum), routeId: best.choices[i].route.id})),
      transaction: {chainId: "0x2105", from: intent.owner, to: intent.vault, data: best.data, value: "0x0", gas: `0x${best.fees.gasLimit.toString(16)}`,
        maxFeePerGas: `0x${context.maxFeePerGas.toString(16)}`, maxPriorityFeePerGas: `0x${context.maxPriorityFeePerGas.toString(16)}`},
      fees: {gasEstimate: valueString(best.fees.estimate), gasLimit: valueString(best.fees.gasLimit), l1DataFeeUpperBoundWei: valueString(best.fees.l1Fee),
        operatorFeeWei: valueString(best.fees.operatorFee), feeCeilingAtQuoteBlockWei: valueString(best.fees.totalFee), referenceFeeUsdc: valueString(best.feeUsdc)},
      routeSearch: {method: "bounded_coordinate_search", simulations: simulationCount, simulationLimit: config.policy.maxSimulations, budgetExhausted: simulationCount >= config.policy.maxSimulations,
        feeConversion: "WETH_USDC_DEX_QUOTE", scoreBasis: "quote_relative_usdc", globallyOptimal: false},
      nextAction: "Review this exact call and current wallet fees before signing. Refresh after expiry or any vault change."};
  }
}
