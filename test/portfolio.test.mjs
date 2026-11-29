import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { JsonRpcProvider, Contract, ContractFactory, AbiCoder, MaxUint256, ZeroAddress, id } from "ethers";
import { compile } from "../scripts/compile.mjs";
import { startAnvil } from "./helpers/anvil.mjs";

let compiled;
let anvil;
before(async () => {
  compiled = compile({ includeTests: true });
  anvil = await startAnvil();
});
after(() => anvil?.stop());

function artifact(name) {
  for (const contracts of Object.values(compiled)) if (contracts[name]) return contracts[name];
  throw new Error(`Missing ${name}`);
}

async function deploy(name, signer, args = []) {
  const a = artifact(name);
  const contract = await new ContractFactory(a.abi, a.evm.bytecode.object, signer).deploy(...args);
  await contract.waitForDeployment();
  return contract;
}

async function tx(promise) { return (await promise).wait(); }
const encodeAmount = (amount) => AbiCoder.defaultAbiCoder().encode(["uint256"], [amount]);

async function fixture(t) {
  const provider = new JsonRpcProvider(anvil.url, undefined, { cacheTimeout: -1, batchMaxCount: 1 });
  t.after(() => provider.destroy());
  await provider.send("anvil_reset", []);
  provider.pollingInterval = 10;
  const admin = await provider.getSigner(0);
  const owner = await provider.getSigner(1);
  const outsider = await provider.getSigner(2);
  const usdc = await deploy("MockERC20", admin, ["USDC"]);
  const registry = await deploy("ZynethAssetRegistry", admin, [admin.address, usdc.target]);
  const asset = [];
  for (let i = 0; i < 9; i++) {
    const token = await deploy("MockERC20", admin, [`ASSET${i}`]);
    // 0..2 established crypto, 3..4 established stock; 5 speculative crypto,
    // 6 speculative stock, 7 established crypto, 8 established stock.
    const kind = [0, 0, 0, 1, 1, 0, 1, 0, 1][i];
    const risk = i === 5 || i === 6 ? 1 : 0;
    await tx(registry.registerAsset(token.target, kind, risk));
    asset.push(token);
  }
  const tokens = asset.slice(0, 5).map((a) => a.target);
  const factory = await deploy("ZynethVaultFactory", admin, [registry.target, outsider.address]);
  await tx(factory.connect(owner).createVault(tokens, 0));
  const vault = new Contract(await factory.vaultAt(owner.address, 0), artifact("ZynethPortfolioVault").abi, owner);
  const adapter = await deploy("MockSwapAdapter", admin);
  await tx(registry.setAdapterEnabled(adapter.target, true));
  for (const token of [...asset, usdc]) await tx(token.mint(adapter.target, 10n ** 24n));
  await tx(usdc.mint(owner.address, 10n ** 12n));
  await tx(usdc.connect(owner).approve(vault.target, MaxUint256));
  const deadline = BigInt((await provider.getBlock("latest")).timestamp) + 86400n;
  const f = { provider, admin, owner, outsider, usdc, registry, asset, tokens, factory, vault, adapter, deadline };
  f.trade = (tokenIn, tokenOut, amountIn = 100n, output = 100n, minAmountOut = output, target = adapter.target) => ({
    adapter: target, tokenIn, tokenOut, amountIn, minAmountOut, data: encodeAmount(output),
  });
  f.buys = (basket = tokens, amount = 100n) => basket.map((token) => f.trade(usdc.target, token, amount, amount));
  f.execute = (basket = tokens, style = 0, deposit = 500n, trades = f.buys(basket), nonce = 0n, expiry = deadline) =>
    vault.execute(basket, style, deposit, trades, nonce, expiry);
  return f;
}

function revertData(error) {
  return error.data ?? error.info?.error?.data ?? error.error?.data;
}

async function reverts(action, name, interfaces) {
  await assert.rejects(async () => {
    const result = await action();
    if (typeof result?.wait === "function") await result.wait();
  }, (error) => {
    if (!name) return true;
    const raw = revertData(error);
    const data = typeof raw === "string" ? raw : raw?.data ?? raw?.result;
    for (const iface of interfaces) {
      try { if (iface.parseError(data)?.name === name) return true; } catch {}
    }
    assert.fail(`Expected ${name}; received ${error.shortMessage ?? error.message}; data=${data}`);
  });
}

test("factory creates a user-owned empty vault with five unique constituents", async (t) => {
  const f = await fixture(t);
  assert.equal(await f.vault.owner(), f.owner.address);
  assert.deepEqual([...(await f.vault.tokens())], f.tokens);
  assert.equal(await f.factory.vaultCount(f.owner.address), 1n);
  assert.equal(await f.factory.isVault(f.vault.target), true);
  assert.equal(await f.vault.invested(), false);
  assert.equal(await f.vault.style(), 0n);
});

test("rejects duplicate assets, wrong 3/2 composition, cash, and unknown assets", async (t) => {
  const f = await fixture(t);
  const bad = [
    [[f.tokens[0], f.tokens[0], ...f.tokens.slice(2)], "DuplicateAsset"],
    [[...f.tokens.slice(0, 4), f.asset[7].target], "InvalidComposition"],
    [[f.usdc.target, ...f.tokens.slice(1)], "InvalidAsset"],
    [[f.outsider.address, ...f.tokens.slice(1)], "InvalidAsset"],
  ];
  for (const [basket, error] of bad) {
    await reverts(() => f.factory.connect(f.owner).createVault(basket, 0), error, [f.registry.interface]);
  }
  await reverts(() => f.factory.connect(f.owner).createVault(f.tokens.slice(1), 0));
  await reverts(() => f.factory.connect(f.owner).createVault([...f.tokens, f.asset[7].target], 0));
  assert.equal(await f.factory.vaultCount(f.owner.address), 1n);
});

test("safe requires established assets; volatile requires at least one speculative asset", async (t) => {
  const f = await fixture(t);
  const speculative = [...f.tokens];
  speculative[0] = f.asset[5].target;
  await reverts(() => f.factory.createVault(speculative, 0), "StyleMismatch", [f.registry.interface]);
  await reverts(() => f.factory.createVault(f.tokens, 1), "StyleMismatch", [f.registry.interface]);
  await tx(f.factory.connect(f.owner).createVault(speculative, 1));
  const volatile = new Contract(await f.factory.vaultAt(f.owner.address, 1), artifact("ZynethPortfolioVault").abi, f.owner);
  assert.equal(await volatile.style(), 1n);
});

test("category counts are independent of constituent ordering", async (t) => {
  const f = await fixture(t);
  const shuffled = [f.tokens[4], f.tokens[0], f.tokens[3], f.tokens[2], f.tokens[1]];
  await tx(f.factory.createVault(shuffled, 0));
  assert.equal(await f.factory.vaultCount(f.admin.address), 1n);
});

test("registry restricts administration and prevents token reclassification", async (t) => {
  const f = await fixture(t);
  await reverts(() => f.registry.connect(f.outsider).setExecutionPaused(true), "OwnableUnauthorizedAccount", [f.registry.interface]);
  await reverts(() => f.registry.connect(f.outsider).setAdapterEnabled(f.outsider.address, false), "OwnableUnauthorizedAccount", [f.registry.interface]);
  await reverts(() => f.registry.registerAsset(f.tokens[0], 1, 1), "AlreadyRegistered", [f.registry.interface]);
  await reverts(() => f.registry.setAdapterEnabled(f.outsider.address, true), "InvalidContract", [f.registry.interface]);
  await reverts(() => f.registry.registerAsset(f.usdc.target, 0, 0), "InvalidAsset", [f.registry.interface]);
  await reverts(() => f.registry.registerAsset(ZeroAddress, 0, 0), "InvalidAsset", [f.registry.interface]);
  await reverts(() => f.registry.setAssetEnabled(f.outsider.address, true), "InvalidAsset", [f.registry.interface]);
  await reverts(() => f.registry.renounceOwnership(), "RenunciationDisabled", [f.registry.interface]);
});

test("registry ownership transfer requires acceptance by the designated owner", async (t) => {
  const f = await fixture(t);
  await tx(f.registry.transferOwnership(f.outsider.address));
  assert.equal(await f.registry.owner(), f.admin.address);
  await reverts(() => f.registry.connect(f.owner).acceptOwnership(), "OwnableUnauthorizedAccount", [f.registry.interface]);
  await tx(f.registry.connect(f.outsider).acceptOwnership());
  assert.equal(await f.registry.owner(), f.outsider.address);
  await reverts(() => f.registry.setExecutionPaused(true), "OwnableUnauthorizedAccount", [f.registry.interface]);
});

test("atomic USDC purchase funds all five constituents and clears every allowance", async (t) => {
  const f = await fixture(t);
  const before = await f.usdc.balanceOf(f.owner.address);
  const receipt = await tx(f.execute());
  assert.equal(await f.usdc.balanceOf(f.owner.address), before - 500n);
  assert.equal(await f.usdc.balanceOf(f.vault.target), 0n);
  for (const token of f.asset.slice(0, 5)) assert.equal(await token.balanceOf(f.vault.target), 100n);
  assert.equal(await f.usdc.allowance(f.vault.target, f.adapter.target), 0n);
  assert.equal(await f.vault.invested(), true);
  assert.equal(await f.vault.nonce(), 1n);
  assert.equal(receipt.logs.filter((log) => log.topics[0] === id("SwapExecuted(address,address,address,uint256,uint256)")).length, 5);
  assert.equal(await f.usdc.balanceOf(f.outsider.address),2n);
});

test("100 USDC inclusive buy spends exactly 100, routes 99.50 and pays 0.50 to the immutable recipient",async t=>{
  const f=await fixture(t),amounts=[33333333n,22222222n,22222222n,11111111n,11111112n];
  let gross=0n;
  const trades=f.tokens.map((token,i)=>{
    const fee=(gross+amounts[i])/200n-gross/200n;gross+=amounts[i];
    return f.trade(f.usdc.target,token,amounts[i],amounts[i]-fee);
  });
  const ownerBefore=await f.usdc.balanceOf(f.owner.address),adapterBefore=await f.usdc.balanceOf(f.adapter.target);
  await tx(f.execute(f.tokens,0,100000000n,trades));
  assert.equal(await f.vault.TRADE_FEE_BPS(),50n);
  assert.equal(await f.factory.feeRecipient(),f.outsider.address);assert.equal(await f.vault.feeRecipient(),f.outsider.address);
  assert.equal(ownerBefore-await f.usdc.balanceOf(f.owner.address),100000000n);
  assert.equal(await f.usdc.balanceOf(f.adapter.target)-adapterBefore,99500000n);
  assert.equal(await f.usdc.balanceOf(f.outsider.address),500000n);
  assert.equal(await f.usdc.balanceOf(f.vault.target),0n);
  assert.equal(await f.usdc.allowance(f.vault.target,f.adapter.target),0n);
});

test("a rebalance charges actual gross sale proceeds and then the inclusive replacement buy",async t=>{
  const f=await fixture(t);await tx(f.execute());
  const next=[...f.tokens];next[0]=f.asset[7].target;
  const before=await f.usdc.balanceOf(f.outsider.address),ownerBefore=await f.usdc.balanceOf(f.owner.address);
  await tx(f.execute(next,0,0n,[f.trade(f.tokens[0],f.usdc.target,100n,100000000n,99500000n),
    f.trade(f.usdc.target,next[0],99500000n,99002500n)],1n));
  assert.equal(await f.usdc.balanceOf(f.outsider.address)-before,500000n+497500n);
  assert.equal(await f.asset[7].balanceOf(f.vault.target),99002500n);
  assert.equal(await f.usdc.balanceOf(f.vault.target),0n);
  assert.equal(await f.usdc.balanceOf(f.owner.address),ownerBefore);
});

test("sell output floors are net of fees, donations do not count, and failed execution rolls back paid fees",async t=>{
  const f=await fixture(t);await tx(f.execute());
  await tx(f.usdc.mint(f.vault.target,100000000n));
  const before=await f.usdc.balanceOf(f.outsider.address);
  await reverts(()=>f.execute(f.tokens,0,0n,[f.trade(f.tokens[0],f.usdc.target,1n,100000000n,100000000n)],1n),"InsufficientOutput",[f.vault.interface]);
  assert.equal(await f.usdc.balanceOf(f.outsider.address),before);
  const failing=f.buys();failing[4]=f.trade(f.usdc.target,f.tokens[4],100n,1n,100n);
  await reverts(()=>f.execute(f.tokens,0,500n,failing,1n),"InsufficientOutput",[f.vault.interface]);
  assert.equal(await f.usdc.balanceOf(f.outsider.address),before);assert.equal(await f.vault.nonce(),1n);
  assert.equal(await f.usdc.balanceOf(f.vault.target),100000000n);
});

test("split sales carry rounding and direct asset-to-asset swaps cannot bypass USDC fees",async t=>{
  const f=await fixture(t);await tx(f.execute());
  const before=await f.usdc.balanceOf(f.outsider.address);
  await tx(f.execute(f.tokens,0,0n,[f.trade(f.tokens[0],f.usdc.target,1n,100n,100n),
    f.trade(f.tokens[1],f.usdc.target,1n,100n,99n)],1n));
  assert.equal(await f.usdc.balanceOf(f.outsider.address)-before,1n);
  assert.equal(await f.usdc.balanceOf(f.vault.target),199n);
  await reverts(()=>f.execute(f.tokens,0,0n,[f.trade(f.tokens[0],f.tokens[1],1n,1n)],2n),"InvalidTrade",[f.vault.interface]);
  await tx(f.vault.withdrawToken(f.usdc.target,199n));
  assert.equal(await f.usdc.balanceOf(f.outsider.address)-before,1n,"direct withdrawal is not another trade");
});

test("full liquidation pays sale fees, returns existing cash and net proceeds to the owner, and closes permanently",async t=>{
  const f=await fixture(t);await tx(f.execute());await tx(f.usdc.mint(f.vault.target,123n));
  await tx(f.registry.setAssetEnabled(f.tokens[0],false));
  const before=await f.usdc.balanceOf(f.owner.address),treasury=await f.usdc.balanceOf(f.outsider.address);
  const trades=f.tokens.map(token=>f.trade(token,f.usdc.target,100n,20000000n,19900000n));
  const receipt=await tx(f.vault.liquidate(trades,1n,f.deadline));
  assert.equal(await f.usdc.balanceOf(f.owner.address)-before,99500000n+123n);
  assert.equal(await f.usdc.balanceOf(f.outsider.address)-treasury,500000n);
  assert.equal(await f.usdc.balanceOf(f.vault.target),0n);assert.equal(await f.vault.closed(),true);assert.equal(await f.vault.nonce(),2n);
  for(const token of f.asset.slice(0,5)){assert.equal(await token.balanceOf(f.vault.target),0n);assert.equal(await token.allowance(f.vault.target,f.adapter.target),0n);}
  const result=receipt.logs.map(log=>{try{return f.vault.interface.parseLog(log);}catch{return null;}}).find(log=>log?.name==="Liquidated");
  assert.equal(result.args.recipient,f.owner.address);assert.equal(result.args.usdcReturned,99500123n);
  await reverts(()=>f.vault.liquidate([],2n,f.deadline),"VaultClosed",[f.vault.interface]);
});

test("liquidation rejects incomplete sales, purchases, foreign assets and unauthorized calls atomically",async t=>{
  const f=await fixture(t);await tx(f.execute());
  const trades=f.tokens.map(token=>f.trade(token,f.usdc.target,100n,20000000n,19900000n));
  const owner=await f.usdc.balanceOf(f.owner.address),treasury=await f.usdc.balanceOf(f.outsider.address);
  await reverts(()=>f.vault.connect(f.outsider).liquidate(trades,1n,f.deadline),"Unauthorized",[f.vault.interface]);
  await reverts(()=>f.vault.liquidate(trades,0n,f.deadline),"InvalidNonce",[f.vault.interface]);
  await reverts(()=>f.vault.liquidate(trades,1n,1n),"Expired",[f.vault.interface]);
  await reverts(()=>f.vault.liquidate(trades.slice(0,4),1n,f.deadline),"UnsoldConstituent",[f.vault.interface]);
  await reverts(()=>f.vault.liquidate([...trades,f.trade(f.usdc.target,f.tokens[0])],1n,f.deadline),"InvalidTrade",[f.vault.interface]);
  await reverts(()=>f.vault.liquidate([f.trade(f.asset[7].target,f.usdc.target)],1n,f.deadline),"InvalidTrade",[f.vault.interface]);
  const failed=[...trades];failed[4]={...failed[4],minAmountOut:20000000n};
  await reverts(()=>f.vault.liquidate(failed,1n,f.deadline),"InsufficientOutput",[f.vault.interface]);
  assert.equal(await f.usdc.balanceOf(f.owner.address),owner);assert.equal(await f.usdc.balanceOf(f.outsider.address),treasury);
  assert.equal(await f.vault.nonce(),1n);assert.equal(await f.vault.closed(),false);
  for(const token of f.asset.slice(0,5))assert.equal(await token.balanceOf(f.vault.target),100n);
});

test("a frozen constituent or execution pause blocks liquidation without blocking direct recovery of other assets",async t=>{
  const f=await fixture(t);await tx(f.execute());
  const trades=f.tokens.map(token=>f.trade(token,f.usdc.target,100n,20000000n,19900000n));
  const treasury=await f.usdc.balanceOf(f.outsider.address);
  await tx(f.registry.setExecutionPaused(true));
  await reverts(()=>f.vault.liquidate(trades,1n,f.deadline),"ExecutionPaused",[f.vault.interface]);
  await tx(f.registry.setExecutionPaused(false));await tx(f.asset[4].setFrozen(true));
  await reverts(()=>f.vault.liquidate(trades,1n,f.deadline),"Frozen",[f.asset[4].interface]);
  assert.equal(await f.usdc.balanceOf(f.outsider.address),treasury);assert.equal(await f.vault.nonce(),1n);
  await tx(f.vault.withdrawToken(f.tokens[0],100n));assert.equal(await f.asset[0].balanceOf(f.owner.address),100n);
});

test("a cash-only empty vault can return USDC and close without charging a sale fee",async t=>{
  const f=await fixture(t);await tx(f.usdc.mint(f.vault.target,100000000n));const before=await f.usdc.balanceOf(f.owner.address);
  await tx(f.vault.liquidate([],0n,f.deadline));
  assert.equal(await f.usdc.balanceOf(f.owner.address)-before,100000000n);assert.equal(await f.usdc.balanceOf(f.outsider.address),0n);
  assert.equal(await f.vault.closed(),true);
});

test("a blocked owner payout or fee recipient rolls back the entire liquidation",async t=>{
  const f=await fixture(t);await tx(f.execute());
  const before=await f.usdc.balanceOf(f.owner.address),treasury=await f.usdc.balanceOf(f.outsider.address);
  const trades=f.tokens.map(token=>f.trade(token,f.usdc.target,100n,20000000n,19900000n));
  for(const recipient of [f.owner.address,f.outsider.address]){
    await tx(f.usdc.setRecipientBlocked(recipient,true));
    await reverts(()=>f.vault.liquidate(trades,1n,f.deadline),"BlockedRecipient",[f.usdc.interface]);
    await tx(f.usdc.setRecipientBlocked(recipient,false));
    assert.equal(await f.usdc.balanceOf(f.owner.address),before);assert.equal(await f.usdc.balanceOf(f.outsider.address),treasury);
    assert.equal(await f.vault.closed(),false);assert.equal(await f.vault.nonce(),1n);
    assert.equal(await f.usdc.balanceOf(f.vault.target),0n);
    for(const token of f.asset.slice(0,5))assert.equal(await token.balanceOf(f.vault.target),100n);
  }
});

test("only the owner can execute, withdraw tokens, close, or recover native currency", async (t) => {
  const f = await fixture(t);
  const other = f.vault.connect(f.outsider);
  for (const action of [
    () => other.execute(f.tokens, 0, 500, f.buys(), 0, f.deadline),
    () => other.withdrawToken(f.usdc.target, 1),
    () => other.close(),
    () => other.withdrawNative(),
  ]) await reverts(action, "Unauthorized", [f.vault.interface]);
});

test("deadlines, expected nonces, invalid enums, and trade-count limits are enforced", async (t) => {
  const f = await fixture(t);
  await reverts(() => f.execute(f.tokens, 0, 500n, f.buys(), 1n), "InvalidNonce", [f.vault.interface]);
  await reverts(() => f.execute(f.tokens, 0, 500n, f.buys(), 0n, 1n), "Expired", [f.vault.interface]);
  await reverts(() => f.execute(f.tokens, 2), null);
  await reverts(() => f.execute(f.tokens, 0, 500n, []), "InvalidTrade", [f.vault.interface]);
  await reverts(() => f.execute(f.tokens, 0, 500n, Array(21).fill(f.buys()[0])), "InvalidTrade", [f.vault.interface]);
  await tx(f.execute());
  await reverts(() => f.execute(), "InvalidNonce", [f.vault.interface]);
});

test("disabled assets and adapters reject execution before spending", async (t) => {
  const f = await fixture(t);
  await tx(f.registry.setAssetEnabled(f.tokens[0], false));
  await reverts(() => f.execute(), "InvalidAsset", [f.registry.interface]);
  await tx(f.registry.setAssetEnabled(f.tokens[0], true));
  await tx(f.registry.setAdapterEnabled(f.adapter.target, false));
  await reverts(() => f.execute(), "AdapterDisabled", [f.vault.interface]);
  assert.equal(await f.usdc.balanceOf(f.vault.target), 0n);
});

test("a failed last leg rolls back funding, previous swaps, nonce, and metadata", async (t) => {
  const f = await fixture(t);
  const badTrades = f.buys();
  badTrades[4] = f.trade(f.usdc.target, f.tokens[4], 100n, 99n, 100n);
  const cash = await f.usdc.balanceOf(f.owner.address);
  await reverts(() => f.execute(f.tokens, 0, 500n, badTrades), "InsufficientOutput", [f.vault.interface]);
  assert.equal(await f.usdc.balanceOf(f.owner.address), cash);
  assert.equal(await f.vault.nonce(), 0n);
  assert.equal(await f.vault.invested(), false);
  for (const token of f.asset.slice(0, 5)) assert.equal(await token.balanceOf(f.vault.target), 0n);
});

test("preexisting donated output cannot disguise underdelivery", async (t) => {
  const f = await fixture(t);
  await tx(f.asset[4].mint(f.vault.target, 1000000n));
  const trades = f.buys();
  trades[4] = f.trade(f.usdc.target, f.tokens[4], 100n, 0n, 1n);
  await reverts(() => f.execute(f.tokens, 0, 500n, trades), "InsufficientOutput", [f.vault.interface]);
});

test("rejects wrong recipients, partial input spend, and spending over the allowance", async (t) => {
  const f = await fixture(t);
  for (const [mode, error] of [[1, "UnexpectedInputAmount"], [2, "ERC20InsufficientAllowance"], [5, "InsufficientOutput"]]) {
    await tx(f.adapter.configure(mode, "0x", f.outsider.address));
    await reverts(() => f.execute(), error, [f.vault.interface, f.usdc.interface]);
    assert.equal(await f.vault.nonce(), 0n);
  }
});

test("zero inputs, zero minimum outputs, same-token swaps, and unrelated assets are rejected", async (t) => {
  const f = await fixture(t);
  for (const [trade, error] of [
    [f.trade(f.usdc.target, f.tokens[0], 0n, 1n), "InvalidTrade"],
    [f.trade(f.usdc.target, f.tokens[0], 100n, 100n, 0n), "InvalidTrade"],
    [f.trade(f.tokens[0], f.tokens[0]), "InvalidTrade"],
    [f.trade(f.asset[7].target, f.tokens[0]), "InvalidToken"],
    [f.trade(f.usdc.target, f.asset[7].target), "InvalidToken"],
  ]) await reverts(() => f.execute(f.tokens, 0, 500n, [trade]), error, [f.vault.interface]);
});

test("missing constituent outputs revert even when every executed swap succeeds", async (t) => {
  const f = await fixture(t);
  await reverts(() => f.execute(f.tokens, 0, 400n, f.buys().slice(0, 4)), "EmptyConstituent", [f.vault.interface]);
});

test("fee-charging USDC deposits are rejected atomically", async (t) => {
  const f = await fixture(t);
  await tx(f.usdc.setFee(100));
  const balance = await f.usdc.balanceOf(f.owner.address);
  await reverts(() => f.execute(), "UnexpectedInputAmount", [f.vault.interface]);
  assert.equal(await f.usdc.balanceOf(f.owner.address), balance);
});

test("output transfer fees cannot bypass the signed minimum output", async (t) => {
  const f = await fixture(t);
  await tx(f.asset[4].setFee(100));
  await reverts(() => f.execute(), "InsufficientOutput", [f.vault.interface]);
});

test("rebalances into a volatile basket and back, liquidating removed constituents", async (t) => {
  const f = await fixture(t);
  await tx(f.execute());
  const volatile = [...f.tokens];
  volatile[0] = f.asset[5].target;
  const trades = [f.trade(f.tokens[0], f.usdc.target), f.trade(f.usdc.target, volatile[0])];
  await tx(f.execute(volatile, 1, 0n, trades, 1n));
  assert.equal(await f.vault.style(), 1n);
  assert.equal(await f.asset[0].balanceOf(f.vault.target), 0n);
  assert.equal(await f.asset[5].balanceOf(f.vault.target), 100n);
  assert.equal(await f.asset[0].allowance(f.vault.target, f.adapter.target), 0n);
  await tx(f.execute(f.tokens, 0, 0n, [f.trade(volatile[0], f.usdc.target), f.trade(f.usdc.target, f.tokens[0])], 2n));
  assert.equal(await f.vault.style(), 0n);
  assert.equal(await f.asset[5].balanceOf(f.vault.target), 0n);
});

test("removed constituents cannot be left behind as hidden portfolio positions", async (t) => {
  const f = await fixture(t);
  await tx(f.execute());
  const next = [...f.tokens];
  next[0] = f.asset[7].target;
  const trades = [f.trade(f.tokens[0], f.usdc.target, 99n, 99n), f.trade(f.usdc.target, next[0], 99n, 99n)];
  await reverts(() => f.execute(next, 0, 0n, trades, 1n), "UnsoldConstituent", [f.vault.interface]);
  assert.deepEqual([...(await f.vault.tokens())], f.tokens);
  assert.equal(await f.asset[0].balanceOf(f.vault.target), 100n);
});

test("disabled existing assets can be sold when replacing them with enabled assets", async (t) => {
  const f = await fixture(t);
  await tx(f.execute());
  await tx(f.registry.setAssetEnabled(f.tokens[0], false));
  const next = [...f.tokens];
  next[0] = f.asset[7].target;
  await tx(f.execute(next, 0, 0n, [f.trade(f.tokens[0], f.usdc.target), f.trade(f.usdc.target, next[0])], 1n));
  assert.equal(await f.asset[0].balanceOf(f.vault.target), 0n);
});

test("emergency pause blocks investing and rebalancing but preserves direct withdrawal", async (t) => {
  const f = await fixture(t);
  await tx(f.execute());
  await tx(f.registry.setExecutionPaused(true));
  await reverts(() => f.execute(f.tokens, 0, 500n, f.buys(), 1n), "ExecutionPaused", [f.vault.interface]);
  await tx(f.vault.withdrawToken(f.tokens[0], 100n));
  assert.equal(await f.asset[0].balanceOf(f.owner.address), 100n);
  assert.equal(await f.vault.closed(), true);
  await tx(f.registry.setExecutionPaused(false));
  await reverts(() => f.execute(f.tokens, 0, 500n, f.buys(), 1n), "VaultClosed", [f.vault.interface]);
});

test("a frozen constituent cannot prevent withdrawal of the other constituents", async (t) => {
  const f = await fixture(t);
  await tx(f.execute());
  await tx(f.asset[0].setFrozen(true));
  await tx(f.vault.close());
  await reverts(() => f.vault.withdrawToken(f.tokens[0], 100n), "Frozen", [f.asset[0].interface]);
  for (let i = 1; i < 5; i++) {
    await tx(f.vault.withdrawToken(f.tokens[i], 100n));
    assert.equal(await f.asset[i].balanceOf(f.owner.address), 100n);
  }
});

test("unsolicited tokens can be recovered without closing a live portfolio", async (t) => {
  const f = await fixture(t);
  await tx(f.execute());
  await tx(f.asset[7].mint(f.vault.target, 9n));
  await tx(f.vault.withdrawToken(f.asset[7].target, 9n));
  assert.equal(await f.vault.closed(), false);
  assert.equal(await f.asset[7].balanceOf(f.owner.address), 9n);
});

test("cash residue is recoverable; withdrawal closes trading", async (t) => {
  const f = await fixture(t);
  await tx(f.execute(f.tokens, 0, 507n));
  assert.equal(await f.usdc.balanceOf(f.vault.target), 7n);
  await tx(f.vault.withdrawToken(f.usdc.target, 7n));
  assert.equal(await f.vault.closed(), true);
});

test("malicious adapter callbacks cannot close or withdraw from the vault", async (t) => {
  const f = await fixture(t);
  for (const callback of [f.vault.interface.encodeFunctionData("close"), f.vault.interface.encodeFunctionData("withdrawToken", [f.usdc.target, 1n])]) {
    await tx(f.adapter.configure(4, callback, ZeroAddress));
    const nonce = await f.vault.nonce();
    await tx(f.execute(f.tokens, 0, 500n, f.buys(), nonce));
    assert.equal(await f.adapter.reentrySucceeded(), false);
    assert.equal(await f.vault.closed(), false);
  }
});

test("reentrancy is blocked even when the adapter is also a smart-contract owner", async (t) => {
  const f = await fixture(t);
  const smartOwner = await deploy("ContractOwner", f.admin);
  const vault = await deploy("ZynethPortfolioVault", f.admin, [smartOwner.target, f.registry.target, f.tokens, 0, f.outsider.address]);
  await tx(f.registry.setAdapterEnabled(smartOwner.target, true));
  await tx(f.usdc.mint(vault.target, 500n));
  for (const token of f.asset.slice(0, 5)) await tx(token.mint(smartOwner.target, 1000n));
  await tx(smartOwner.setCallback(vault.interface.encodeFunctionData("withdrawToken", [f.usdc.target, 1n])));
  const trades = f.tokens.map((token) => f.trade(f.usdc.target, token, 100n, 100n, 100n, smartOwner.target));
  await tx(smartOwner.callTarget(vault.target, vault.interface.encodeFunctionData("execute", [f.tokens, 0, 0n, trades, 0n, f.deadline])));
  assert.equal(await smartOwner.reentrySucceeded(), false);
  assert.equal(await vault.closed(), false);
});

test("constructor inputs reject zero owners, invalid registries, and invalid settlement tokens", async (t) => {
  const f = await fixture(t);
  await reverts(() => deploy("ZynethPortfolioVault", f.admin, [ZeroAddress, f.registry.target, f.tokens, 0, f.outsider.address]));
  await reverts(() => deploy("ZynethPortfolioVault", f.admin, [f.owner.address, f.outsider.address, f.tokens, 0, f.outsider.address]));
  await reverts(() => deploy("ZynethVaultFactory", f.admin, [ZeroAddress, f.outsider.address]));
  await reverts(() => deploy("ZynethVaultFactory", f.admin, [f.registry.target, ZeroAddress]));
  await reverts(() => deploy("ZynethPortfolioVault", f.admin, [f.owner.address, f.registry.target, f.tokens, 0, ZeroAddress]));
  await reverts(() => deploy("ZynethAssetRegistry", f.admin, [f.admin.address, f.outsider.address]));
});

test("deterministic randomized lifecycle preserves composition, balances, and cleared allowances", async (t) => {
  const f = await fixture(t);
  let seed = 0x7a796e65;
  const random = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return seed >>> 0; };
  const holdings = new Map(f.tokens.map((token) => [token, 0n]));
  await tx(f.execute());
  for (const token of f.tokens) holdings.set(token, 100n);
  let current = [...f.tokens];
  for (let step = 0; step < 32; step++) {
    const next = [...current];
    const index = random() % 5;
    const candidates = index < 3 ? [f.asset[0].target, f.asset[1].target, f.asset[2].target, f.asset[5].target, f.asset[7].target]
      : [f.asset[3].target, f.asset[4].target, f.asset[6].target, f.asset[8].target];
    const available = candidates.filter((token) => !current.includes(token));
    next[index] = available[random() % available.length];
    const amount = holdings.get(current[index]);
    const output = BigInt(1 + random() % 10000);
    const cash = BigInt(1 + random() % 10000);
    const style = next.includes(f.asset[5].target) || next.includes(f.asset[6].target) ? 1 : 0;
    const netCash=cash-cash/200n;
    const trades = [f.trade(current[index], f.usdc.target, amount, cash, netCash), f.trade(f.usdc.target, next[index], netCash, output)];
    await tx(f.execute(next, style, 0n, trades, BigInt(step + 1)));
    holdings.set(current[index], 0n);
    holdings.set(next[index], output);
    current = next;
    assert.equal(new Set(current).size, 5);
    for (const token of f.asset) {
      assert.equal(await token.balanceOf(f.vault.target), holdings.get(token.target) ?? 0n);
      assert.equal(await token.allowance(f.vault.target, f.adapter.target), 0n);
    }
    assert.equal(await f.usdc.allowance(f.vault.target, f.adapter.target), 0n);
    assert.equal(await f.usdc.balanceOf(f.vault.target), 0n);
    assert.deepEqual([...(await f.vault.tokens())], current);
    assert.equal(await f.vault.nonce(), BigInt(step + 2));
  }
});
