# Full portfolio sale

An explicitly requested full sale sells all five configured holdings into USDC, deducts the existing 0.5% sale fee, returns all net USDC and existing settlement cash to the embedded owner wallet, and permanently closes that vault. A later investment requires a new vault. The backend never chooses a full sale as a rebalance strategy.

## Proposal and agreement

The authenticated user authorizes `mode:"liquidate"` with `budgetUsdc:"0"` and a non-null owned vault through the existing conversation/intent API. The agent reads current balances and exact-size sale quotes, then proposes:

- `action:"liquidate"`, with the user's thesis and an explanation of fees, return destination and permanent closure.
- `allocations:[]`; a full exit has no replacement allocations or proposed investment percentages.
- `execution:{slippageBps,orders}` containing explicit full-balance sales and positive **net USDC** `minAmountOut` floors. Orders can be empty only when all configured holdings are already empty.

The proposal must sell every configured holding in full. Purchases, outside assets, alternate recipients and additional wallet funding are rejected. The agent does not record consent. Existing user-operated agreement, immutable review, validation and embedded-wallet signature requirements apply. Model prose alone cannot authorize an exit.

Liquidation proposal identity binds the exact onchain holdings, settlement cash, nonce and fee terms. The existing `researchId` field contains a digest labeled `onchain_liquidation_holdings` for this action, rather than an investment-research digest. Changed balances, nonce, quantities, floors, explanation or fee terms require a fresh proposal and renewed agreement. Refresh never reduces agreed output floors.

Fresh investment research, an enabled investment classification, or a Safe/Volatile basket recommendation is not required to exit existing holdings. Reviewed catalog entries, actual asset balances, approved routes, ownership, registry settlement bindings, fee configuration and complete-call simulation are still required. Issuer transfer restrictions, unavailable liquidity, revoked adapters/pools, an execution pause or insufficient ETH can prevent execution. Existing direct token withdrawals remain available independently of the swap path, subject to token transfer restrictions.

## Contract and preparation

`ZynethPortfolioVault.liquidate(trades,expectedNonce,deadline)` is owner-only and non-reentrant. It permits only configured constituent sales into USDC, requires every configured token balance to end at zero, transfers all remaining USDC only to the immutable owner, and closes permanently. Initial cash is returned without an extra trading fee. A cash-only empty vault may close and return its cash without any sale orders.

Cash-only preparation does not require a DEX quote just to convert gas to USDC. It still simulates and estimates ETH network fees; `referenceFeeUsdc` is explicitly null when no conversion is quoted.

Sale fees are calculated from actual measured receipts with the same cumulative rounding as rebalances. A failed later sale, unsold residual, fee transfer, owner payout or minimum-output check reverts all prior swaps, fees, funding effects, nonce changes and closure. No success or fee collection survives a reverted execution. Other unsolicited ERC20s are outside the configured basket and remain recoverable through direct withdrawals.

`POST /v1/liquidations/prepare` is a private service endpoint accepting owner, vault, style, optional TTL/slippage and explicit orders. It prepares no deposit or approval. The application uses the same agreed proposal/review routes as other actions and returns review `kind:"liquidate"`. Its payload includes:

| Field | Meaning |
| --- | --- |
| `action` | `liquidate` |
| `depositUsdc` | `"0"` |
| `orders`, `tradingFees` | Agreed gross inputs, net output floors and separate protocol-fee estimates |
| `liquidation.recipient` | Immutable embedded owner wallet |
| `liquidation.closesVault` | `true` |
| `liquidation.minimumUsdcReturned` | Existing cash plus all signed after-fee sale minima |
| `transaction` | Exact owner-signed `liquidate` call with nonce, deadline and network fee estimates |

The review's asset labels can fall back to reviewed catalog IDs so an unavailable research file does not block the exit review. The currently selected vault remains visible as closed with zero configured holdings; the backend does not open or fund another vault automatically.

## Receipts and verification

`Liquidated(nonce,recipient,usdcReturned)` records the actual owner payout. Receipt tracking checks the reviewed calldata and canonical successful inclusion, then requires a matching vault event, owner, expected nonce and at least the reviewed minimum payout. The private transaction response exposes `liquidation:{recipient,usdcReturned,closesVault:true}`. The existing two-Base-L2-block confirmation and reorg checks apply; this is not Ethereum finality.

Tests cover exact full sales, existing cash, fee accounting, closure, nonce/deadline/ownership, forbidden purchases, partial sales, frozen tokens, atomic rollback, user agreement, research-independent exit reviews, canonical payout receipts and reorgs. Base fork coverage purchases then sells the mixed native-stock/crypto basket through reviewed Aerodrome and Uniswap v4 routes. No funded Mainnet execution or live model inference is part of these tests.
