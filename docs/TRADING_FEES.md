# USDC trading fees

Zyneth charges 50 basis points (0.5%) on buys and sells. Production USDC fees go to `0x82b623C918c198CCea1CB2648d6167b7ae4101D8` on Base. The factory constructor requires this recipient and passes it into every vault as an immutable value. The vault rate is a constant; there is no administrator setter for the rate or recipient.

| Action | USDC treatment |
| --- | --- |
| Buy with a 100 USDC budget | The wallet supplies exactly 100 USDC: 99.50 goes to the DEX and 0.50 to the fee recipient. |
| Sell yielding 100 USDC gross | 0.50 goes to the recipient; 99.50 remains in the vault. |
| Reinvest those sale proceeds | A 99.50 USDC inclusive buy pays 0.4975 USDC and routes 99.0025 USDC. Both sides incur fees. |
| Creation, approval, direct in-kind withdrawal | No Zyneth trading fee. Network gas can still apply. |

DEX pool fees, price impact, slippage and network gas are separate. A fee-inclusive USDC budget does not sponsor ETH gas. A route's intermediate hops do not add Zyneth fees: one signed logical buy or sale has one fee calculation.

## Contract arithmetic and execution

All amounts are integer token base units. `Trade.amountIn` for a buy is gross USDC including the fee. Only its net amount is approved and sent to the adapter. `Trade.minAmountOut` for a sale is net USDC after the fee. The vault converts this to the adapter's gross minimum, measures actual received USDC and charges the fee on that actual amount, including positive execution differences.

Each atomic execution tracks cumulative gross buys and cumulative gross sales separately. Total fees on each side are `floor(grossUSDC / 200)`. Each leg pays the increase in that side's cumulative fee, carrying fractions across legs instead of losing rounding on every constituent. Amounts below one micro-USDC cannot be transferred; rounding does not carry between separate executions. There is no additional minimum fee.

For a net sale minimum `n > 0` and preceding gross sales `p`, the smallest gross adapter minimum is `n + floor((n - 1 + p % 200) / 199)`. The contract uses actual preceding receipts for this conversion. Approved DEX routes still must satisfy all existing exact-spend, recipient, allowance and basket checks. Direct constituent-to-constituent swaps are rejected; settlement is through USDC.

Fee transfers occur inside the same transaction as funding and swaps. A failed fee transfer, insufficient after-fee output or failed later leg reverts the complete execution, including earlier fees, swaps and nonce changes. Fees are not charged on a reverted execution, although network gas may be spent. `TradeFeePaid` records side, gross USDC and fee; `SwapExecuted` reports gross buy input and after-fee sale output.

## Backend and user agreement

Execution configuration must include an explicit nonzero `feeRecipient`. Production entry points require the approved address above. Pinned deployment checks bind factory and vault recipients to configuration and verify the vault's 50-bps rate. Missing fee getters or old incompatible deployments fail closed.

The planner splits deposit percentages over the gross inclusive budget, quotes the net buy amount, and uses after-fee minimum sale proceeds for downstream funding checks. Order responses expose `amountIn`, `swapAmountIn`, `grossQuotedAmountOut`, `quotedAmountOut`, `minAmountOut` and `tradingFeeUsdc`. For sales, quoted fees depend on quoted proceeds; actual fees are finalized by the contract from actual received USDC.

The separate `tradingFees` response contains policy, recipient and aggregate protocol-fee estimates. Existing `fees` fields remain network-gas estimates. Approval reviews disclose policy but grant only the exact gross USDC deposit allowance; an approval does not transfer a trading fee. Creation reviews disclose the future policy and a zero current trading fee.

Every agent proposal includes server-supplied `tradingFees` terms in its identity and agreement digest. The agent explains the fee before agreement; it cannot override the fee or recipient. Changes require a fresh proposal and agreement. Historical proposals without fee disclosure cannot become actionable new reviews. Wallet review and signature remain mandatory.

These contracts have not been deployed. Their immutable configuration requires new reviewed deployments rather than upgrades to previous contract code. Independent review, live configuration verification and operational checks remain release gates.
