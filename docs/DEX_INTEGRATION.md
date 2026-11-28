# DEX execution integration

This package executes owner-approved exact-input trades on Base through three constrained adapters. It does not yet discover routes, choose investment assets, compare quotes, price gas in output-token units, or operate a production trading backend.

## Execution contracts

| Adapter | Execution target | Supported paths |
| --- | --- | --- |
| `AerodromeV2Adapter` | Aerodrome classic Router | One to three approved stable/volatile pool hops, within one immutable factory. |
| `AerodromeSlipstreamAdapter` | Slipstream SwapRouter | One to three approved concentrated-liquidity hops, within one immutable factory. |
| `UniswapV4Adapter` | Universal Router 2.1.2, v4 command only | One approved ERC20 pool with an exact PoolKey, including its hooks address. |

Each adapter has an immutable router. Aerodrome adapters also bind the router to an immutable factory. The v4 adapter binds its router to the configured PoolManager. Constructor configuration must use the reviewed Permit2 deployment; Permit2 is an internal router immutable with no public getter. `config/base-mainnet.json` pins deployment addresses and runtime bytecode hashes checked against block 63516563. A different Slipstream factory/router generation requires a separate adapter deployment and validation; its addresses cannot be substituted into routes at runtime.

Adapters are administered with two-step ownership transfer. Administrators enable and disable specific pool routes; they cannot move vault funds. Production administrators should be reviewed multisigs. Pool registration is a security-sensitive operation: review actual initialization, liquidity, price behavior, hook code and upgrade controls before enabling it. For v4 the PoolKey identifies a pool inside a singleton, so there is no separate pool contract to check with `code.length`. Registering a key alone does not establish that it is initialized or liquid. No pools are pre-approved at deployment.

## Invariants

- Only the caller can receive outputs. A vault therefore receives its own outputs. Calls spend only the caller's fresh token transfer, never preexisting adapter balances.
- The adapter must receive the entire requested input and consume it exactly. Partial fills or retained input revert the entire operation. Preexisting input donations must remain unchanged.
- Output is measured as a fresh balance increase. Only that increase is returned to the caller, whose **net** received amount must meet the minimum. Preexisting output donations cannot satisfy a quote.
- Aerodrome token approvals are exact and cleared after execution. v4's ERC20 allowance to Permit2 and Permit2's allowance to the router are exact and cleared. Permit2 normalizes an approval expiration of zero to the current timestamp; the resulting **amount is zero**, with an expiration no later than the current block.
- Every route has an owner-supplied absolute deadline. The vault also enforces its plan deadline and expected nonce. The adapter never substitutes the current timestamp as a quote's deadline.
- The v4 adapter constructs exactly command `0x10` (`V4_SWAP`) with actions `0x060c0f` (`SWAP_EXACT_IN_SINGLE`, `SETTLE_ALL`, `TAKE_ALL`). No allow-revert flag, arbitrary commands, external target, delegated execution, or arbitrary recipient can be supplied.
- Each v4 route must match its approved full PoolKey. Unknown hooks cannot be substituted. Hook data is bounded to 2048 bytes, and must be empty for hookless pools. Approval of a hook's address is **not** a security audit of that hook or a guarantee about future hook behavior.
- Reentrancy is blocked while tokens move, approvals exist, or the router executes.

Native ETH pools, automatic wrapping, exact-output orders, cross-chain trades, and arbitrary aggregator calldata are outside this version. Use ERC20/WETH routes where supported. No unrestricted aggregator forwarding contract is included.

## Vault trade encoding

The vault's `Trade` remains `(adapter, tokenIn, tokenOut, amountIn, minAmountOut, data)`. Amounts use each token's base units. `recipient` is supplied by the vault, not by the route data.

| Adapter | `data` ABI |
| --- | --- |
| Classic | `abi.encode(uint256 deadline, Route[] routes)`, where `Route = (address from, address to, bool stable, address factory)`. |
| Slipstream | `abi.encode(uint256 deadline, Hop[] hops)`, where `Hop = (address tokenOut, int24 tickSpacing)`; the first input token comes from `Trade.tokenIn`. |
| v4 | `abi.encode(PoolKey key, uint256 deadline, uint256 minHopPriceX36, bytes hookData)`, where `PoolKey = (address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks)`. |

The v4 adapter derives swap direction from the sorted currencies. This implementation uses the 2.1.1+ exact-input parameter layout, including `minHopPriceX36`; it is **not** compatible with older Universal Router encodings. A zero per-hop price disables that additional ratio constraint, but the signed absolute minimum output still applies. v4 amounts must fit `uint128`.

The owner signs the full vault plan. Route discovery should quote approved pools, simulate the complete plan from the actual vault address, apply gas headroom, and present amounts, fees, minimum outputs, and expiration before signing. A nominal venue or pool TVL does not prove best execution. The fork tests use explicit gas headroom because a Slipstream fork transaction exhausted the exact gas estimate; production transaction preparation must estimate and apply a documented buffer.

## Native B20 tokenized stocks

Coinbase's NVDAc and AAPLc are Base-native B20 precompiles exposing ERC20 behavior. Their onchain logic is implemented in Base's node rather than ordinary EVM bytecode. A stock Anvil fork cannot execute these tokens correctly. Do not replace deployed B20 addresses with mock ERC20 bytecode and report that as stock integration coverage.

`config/base-anvil.json` pins Base Anvil **v1.5.1**, Base implementation commit `990694fce8f1358b71cf0854e871f74e2a3e2cb9`, and Windows/Linux release SHA256 digests. The fork harness explicitly enables the **Denim** Base precompile dispatch. The native fork test reads the actual B20 metadata and buys and sells both reference stocks through their deployed Aerodrome classic pools, preserving issuer policy behavior. These references are compatibility fixtures; they do not automatically classify assets as safe or register them in a production registry.

## Verification

```sh
npm ci --ignore-scripts
npm run check
npm run setup:base-anvil
```

Set `BASE_RPC_URL` to an archive-capable Base RPC provider and `BASE_ANVIL_BIN` to the executable printed by setup. Then run:

```sh
npm run verify:base
npm run test:fork
```

On Windows, for example, `BASE_ANVIL_BIN` points to `cache\base-anvil\anvil.exe`; on Linux it points to `cache/base-anvil/anvil`. All execution transactions are sent to an isolated loopback node. The remote endpoint is used only for reads. No real funds, production wallets, or private keys are used.

The pinned fork suite checks deployed bytecode/factory bindings, real WETH/USDC swaps in both directions on Aerodrome classic and Slipstream, the real Universal Router/PoolManager/Permit2 combination in both directions using newly seeded test-token liquidity, and native B20 stock buy/sell routes. The v4 fixture validates deployed protocol integration; its seeded liquidity is not evidence of real stock liquidity on Uniswap. Unit tests cover all adapters inside a five-asset vault and adversarial execution failures.

CI runs unit tests and dependency auditing on Windows and Linux. Its separate Linux fork job uses `BASE_RPC_URL` when configured as a repository secret and otherwise the public Base endpoint. Public RPC rate limits or archive availability can affect fork CI; use a reliable provider for release gates. Re-pin the block, node build, and deployment hashes together when the Base protocol or supported deployments change. An independent audit and deployment review remain required before mainnet use.

## Primary protocol references

- Aerodrome [classic deployments](https://github.com/aerodrome-finance/contracts/blob/main/README.md) and [router ABI](https://github.com/aerodrome-finance/contracts/blob/main/contracts/interfaces/IRouter.sol).
- Aerodrome [Slipstream deployments](https://github.com/aerodrome-finance/slipstream/blob/main/README.md) and [router ABI](https://github.com/aerodrome-finance/slipstream/blob/main/contracts/periphery/interfaces/ISwapRouter.sol).
- Uniswap [v4 deployments](https://developers.uniswap.org/docs/protocols/v4/deployments), [exact-input parameters](https://github.com/Uniswap/v4-periphery/blob/main/src/interfaces/IV4Router.sol), and [action definitions](https://github.com/Uniswap/v4-periphery/blob/main/src/libraries/Actions.sol).
- Base [verified assets](https://www.base.org/assets), [native B20 implementation](https://www.base.org/blog/introducing-base-beryl), and [Base Anvil documentation](https://github.com/base/base-anvil/blob/base-anvil-fork/docs/base.md).
