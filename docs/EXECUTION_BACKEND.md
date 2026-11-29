# Execution preparation service

Node.js 24, Fastify, Zod and ethers. Stateless, private, read-only Base RPC integration. No mainnet deployment is included. The service prepares transactions for owner-controlled, undelegated EOA wallets; it never signs or sends them.

## Running

```sh
npm ci --ignore-scripts
npm run check
npm run start:execution
```

Supply `BASE_RPC_URL`, `ZYNETH_EXECUTION_CONFIG` (absolute path to reviewed JSON configuration), and `ZYNETH_SERVICE_TOKEN` (cryptographically random, at least 32 bytes). `PORT` defaults to 3001. The service binds to `127.0.0.1`. Its application-server caller sends `Authorization: Bearer <service token>`. Keep both RPC credentials and service tokens in server-side secret storage. Never ship the service token to browsers or the agent model. No model credential is needed by this service.

Place an authenticated application backend in front of it. That backend must verify wallet sessions, vault ownership context, request budgets, and per-user abuse limits. The service credential is not user authentication. Public hosting, TLS termination, durable jobs, model calls, database storage, transaction submission, and receipt tracking are not implemented here.

`GET /healthz` is a credential-free process liveness check; it does not attest to RPC or deployment health. Both preparation endpoints are authenticated, accept only strict JSON schemas, reject bodies above 32 KiB, and return `Cache-Control: no-store`. At most two preparations run concurrently. A 45-second response timeout retains capacity until its underlying work settles. RPC requests have a 12-second timeout in the production entry point. Logs and public errors do not expose raw provider errors or request bodies.

## Runtime configuration

`backend/schema.mjs` defines the authoritative schema and `backend/routes.mjs` validates cross-field relationships. No fake deployment addresses are provided as a runnable production configuration. Zyneth contracts have not been deployed; populate their reviewed addresses and runtime bytecode hashes after deployment and verification.

| Field | Meaning |
| --- | --- |
| `chainId` | Must be 8453. The RPC chain ID is checked on each preparation. |
| `registry`, `factory` | `{address, codeHash}` of the reviewed Zyneth deployments. Vaults must be indexed by this factory. |
| `usdc` | Reviewed Base USDC settlement address. |
| `feeRecipient` | Required immutable USDC fee recipient; production must use `0x82b623C918c198CCea1CB2648d6167b7ae4101D8`. Factory/vault bindings are checked onchain. |
| `assets` | Unique `{id,address}` entries, including USDC and all route intermediates. Token amounts are base-unit decimal strings; reviewed metadata/decimals for display belong in the application catalog. |
| `adapters` | Unique `id`, `kind`, and `{address,codeHash}` for `deployment` and `router`. Classic requires `factory`; Slipstream requires `factory` and `quoter`; v4 requires `poolManager`, `permit2`, and `quoter`. |
| `routes` | Unique `id`, `adapterId`, two to four token IDs. Classic adds one `stable` flag per hop; Slipstream adds `tickSpacing` per hop; v4 requires two tokens and full `poolKey` (`currency0`, `currency1`, `fee`, `tickSpacing`, `hooks`), with optional bounded `hookData`. |
| `gasRouteId` | Approved route from canonical WETH (`0x4200000000000000000000000000000000000006`) to settlement USDC. |
| `policy` | Optional limits; defaults: slippage 100 bps, maximum block lag 20, minimum remaining signing time 15 seconds, three candidate routes per pair, 21 complete-plan evaluations, 130% gas buffer, 8 million maximum gas. |

The external DEX manifest in `config/base-mainnet.json` pins reviewed targets and quoters at a recorded fork block. Its format differs from the deployment-specific execution configuration. Verify current code and protocol bindings before selecting live deployments. A code hash on an upgradeable proxy does not pin its implementation or storage; pinning reviewed addresses is one check, not a complete upgrade-risk assessment. Native B20 sentinel bytecode likewise does not encode the native implementation; Base upgrade monitoring remains necessary.

Routes are operator curated. They must also pass the registry adapter permission and each adapter's pool allowlist. v4's full key includes the hook; hooks require an independent compatibility and economic review. Tokens with fees, rebases, or transfer restrictions require individual compatibility review. The backend does not bypass issuer restrictions.

## Preparing a new deposit

`POST /v1/baskets/prepare` body:

```json
{
  "owner": "<wallet address>",
  "vault": "<factory-indexed vault address>",
  "style": "safe",
  "budgetUsdc": "100000000",
  "slippageBps": 50,
  "ttlSeconds": 90,
  "allocations": [
    {"assetId": "<crypto ID 1>", "weightBps": 2000},
    {"assetId": "<crypto ID 2>", "weightBps": 2000},
    {"assetId": "<crypto ID 3>", "weightBps": 2000},
    {"assetId": "<stock ID 1>", "weightBps": 2000},
    {"assetId": "<stock ID 2>", "weightBps": 2000}
  ]
}
```

Placeholders deliberately require substitution from the deployment catalog. Weight sum must be 10000 and IDs unique. Largest-remainder rounding allocates every USDC unit with deterministic ties; every order must remain nonzero. This splits the new deposit, not the market value of the entire vault.

The budget includes the [0.5% trading fee](TRADING_FEES.md). A 100-USDC deposit authorizes exactly 100 USDC, with 99.50 invested before DEX costs. `amountIn` is gross for buys; `minAmountOut` is after-fee USDC for sales. Quotes use actual net DEX inputs and downstream buys use net sale minimums. `tradingFees` discloses protocol fees separately from network `fees`. Both rebalance sides incur the fee.

`POST /v1/liquidations/prepare` prepares a [full sale](LIQUIDATION.md) with explicit orders, zero deposit, full existing balances and net output floors. It returns all net USDC to the owner and closes the vault. It does not require a new eligible investment basket. `npm run verify:deployment` provides separate read-only [configuration verification](DEPLOYMENT_VERIFICATION.md); its result is not an audit or permission to launch.

`POST /v1/plans/prepare` accepts the same `owner`, `vault`, `style`, optional `slippageBps` and `ttlSeconds`, plus `targetAssets` (five IDs), `depositUsdc` (can be `"0"`), and one to twenty `orders` of `{tokenIn,tokenOut,amountIn}`. Each order buys from USDC or sells into USDC. Input tokens must belong to the current or proposed basket, or be USDC; outputs must be proposed constituents or USDC. The caller specifies order quantities and sequence. Spendability is checked against existing balances plus deposit and **minimum** preceding proceeds. The contract simulation also enforces nonzero final positions and zero removed positions.

## Responses and execution

- `approval_required`: returns an exact `approval` call for USDC to the vault, with no vault execution transaction. After the owner approves and the receipt confirms, prepare again. State overrides never fabricate balances or approvals.
- `ready`: returns `transaction` (chain ID, from, to, data, value, gas and fee fields), expected vault nonce, quote block/hash, expiry, chosen route IDs, quoted/minimum outputs, fee breakdown, and route-search disclosure. `gas` is the wallet JSON-RPC field; ethers callers map it to `gasLimit`. The wallet must be on Base and review the exact call. A ready response is an as-of-state simulation, not a guarantee of future execution.
- Structured errors include invalid schema/basket, missing balance, no route, failed simulation, closed vault, paused execution, deployment mismatch, reorg, stale nonce/quote, fee change, unsupported account, busy service, and timeout. Unexpected provider failures return a generic 503. Approval and simulation are not inferred from an indicative quote.

The ID fingerprints the chain, owner, vault, block hash, deadline, and calldata. It grants no signing or execution authority. Avoid blind retries after submission: check the receipt and nonce first. Refresh after expiry, a changed nonce, approval, changed holdings, or failed execution.

## Quote search and economic limits

Quotes use Aerodrome classic `getAmountsOut`, Slipstream QuoterV2 `quoteExactInput`, and Uniswap v4 Quoter `quoteExactInputSingle`, pinned to one block. Protocol bindings and deployed bytecode hashes are checked, and unavailable routes are excluded. Up to three configured routes per order are evaluated; this does not discover every available pool or route.

The planner starts with each order's highest gross quote, then tries one-leg alternatives using complete vault `eth_call` and `eth_estimateGas`, bounded by `maxSimulations`. It may choose lower gross output with a lower simulated fee. This coordinate search is not exhaustive and may miss plans requiring simultaneous route changes, including a feasible plan. `globallyOptimal` is always false; `budgetExhausted` exposes the configured evaluation cap.

For sells, the output is already USDC. For a buy with fixed input budget B, best gross quote Y, and candidate output Q, its comparison value is B*Q/Y. Sum these quote-relative values and subtract converted fees. This is a routing score, **not portfolio NAV, an oracle price, expected performance, or guaranteed best execution**. Repeated legs and shared-pool price impact are ultimately checked by whole-plan simulation, not independently estimated outputs.

The fee ceiling at the quote block includes buffered execution gas at twice the block base fee plus priority fee, `GasPriceOracle.getL1FeeUpperBound` of the unsigned transaction byte length, and `getOperatorFee` of the buffered gas limit. ETH-to-USDC conversion uses a 0.001 WETH DEX reference quote on the same block. Fees and the conversion can change; the wallet must recheck them before signing. DEX quotes and slippage bounds do not establish fair value and can be manipulated. Independent price/depeg/price-impact limits and liquidity controls remain launch gates.

Before returning a ready call, the service checks the original block is canonical, block lag, signing time, live nonce, pause/closed state, latest base fee, and owner ETH balance. It repeats the complete `eth_call` at the newest observed block. State can still change before mining; contract checks are the final enforcement.

## Verification and remaining gates

Default tests cover deterministic allocation, strict model boundary, exact approval gating, complete-plan fee selection, failed routes/simulations, conservative rebalance balances, freshness/reorg checks, private API error handling, timeout capacity, and an HTTP-to-vault local EVM execution. The native Base fork suite additionally exercises real quoters, real protocol fee predeploys, all three DEX integrations, native NVDAc/AAPLc, and a complete five-position plan. Two crypto constituents in that backend fork fixture are locally seeded test tokens; it is a compatibility test, not proof of production liquidity for a selected investment universe.

Remaining production gates include real deployment and configuration review, independent contract/backend audit, wallet authentication and user-facing transaction review, market-data ingestion and investment evaluations, independent economic checks, simulation-provider reliability, operations/secrets/rate limits, broader fuzzing, receipt/reorg handling, and staged rollout. No mainnet funds or live inference are used by these tests.

Protocol references: [Slipstream QuoterV2](https://github.com/aerodrome-finance/slipstream/blob/main/contracts/periphery/interfaces/IQuoterV2.sol), [v4 Quoter](https://github.com/Uniswap/v4-periphery/blob/main/src/interfaces/IV4Quoter.sol), [Fjord fee upper bound](https://specs.optimism.io/protocol/fjord/predeploys.html), [Isthmus operator fee](https://specs.optimism.io/protocol/isthmus/predeploys.html).
