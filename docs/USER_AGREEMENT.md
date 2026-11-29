# Agent proposals and user agreement

Investment decisions come from the user's chat and the agent's explained proposal. The application has no default asset weights, starter basket, sell-all routine, selective-rebalance routine, or investment schedule. The agent proposes percentages from the user's thesis and explains the creation, deposit or rebalance for agreement.

The previously agreed product boundaries remain: exactly five constituents, three crypto/two tokenized stocks, and the selected Safe/Volatile eligibility rules. Authentication, arithmetic validation, vetted asset/route identifiers, ownership, consent, expiry, nonce checks, simulation and signatures enforce the user's decisions. They do not select an investment strategy.

## Conversation and action lifecycle

A conversation can start with `vault:null`. The agent reads the reviewed universe and proposes the initial basket. Creation requires that proposal's user agreement; the operator-configured starter basket and `ZYNETH_BOOTSTRAP_ASSETS` setting have been removed. The creation transaction only deploys an empty vault. After its canonical receipt confirms, the backend binds the resulting owned vault to the same chat, invalidates the creation agreement and refreshes the intent identity.

The authenticated user may authorize a revised style, mode, budget or explicit slippage ceiling through `POST /api/conversations/:id/intent`. The body uses the conversation's style/mode/budget fields, with optional `slippageBps`; owner and vault cannot be supplied. The backend records a fresh intent ID and current vault nonce, revokes earlier agreements, and retains the same private agent session. The frontend presents this as a user-confirmed chat action. Model prose cannot update authorization.

The agent calls `propose_basket` with these required fields:

| Field | Meaning |
| --- | --- |
| `action` | `create_vault`, `deposit`, `rebalance` or `liquidate` |
| `thesis` | User's narrative as understood by the agent |
| `executionExplanation` | Agent's explanation of the proposed action, changes, funding and risks |
| `allocations` | Five investment asset IDs, weights, rationale and evidence; empty for full liquidation |
| `execution` | Null for creation; explicit slippage and orders field for a financial action |

For a deposit, `execution.orders` is explicitly null. Deterministic integer arithmetic converts the user-agreed percentages and authorized USDC budget into input amounts. It does not choose the percentages.

For [full liquidation](LIQUIDATION.md), the user authorizes mode `liquidate` with zero wallet funding. The agent supplies `allocations:[]` and exact full-balance sales with net USDC floors. The signed action returns all net USDC and existing cash to the owner wallet and permanently closes the vault; it is never inferred as a rebalance strategy. Exit proposal identity uses current holdings instead of fresh investment research.

For a rebalance, `execution.orders` explicitly lists every `tokenIn`, `tokenOut`, `amountIn` and `minAmountOut`, all in token base units. The agent uses current holdings and exact-size approved-route quotes, describes its chosen method and obtains the user's agreement. The backend submits those ordered quantities rather than generating a sale/rebuild algorithm. Wallet deposit is zero; a further wallet-funded deposit is a separate user-authorized action. Removed constituents must be fully sold and all five target positions must end positive, as the existing vault requires.

`get_market_snapshot` accepts either its existing `assetIds` query or an `orders` array of `tokenIn/tokenOut/amountIn` to research exact-size buys and sells. These are indicative DEX quotes, not an independent price oracle. Target rebalance percentages remain the agent's proposed targets; this release does not certify final whole-portfolio market-value weights, NAV or P&L. Actual input quantities and enforceable output floors are shown in the wallet review.

The proposal's slippage is explicit and must fit any user-authorized ceiling and the existing configured platform maximum. The application injects no new financial slippage default. Rebalance output floors are immutable agreed terms: the preparer uses the stricter of the agreed floor and the fresh quote's slippage minimum. If a quote cannot satisfy the agreed floor, preparation fails rather than silently lowering it. New price/closure/liquidity policy thresholds are not chosen by the backend or introduced by this change.

## Recording actual user agreement

Every validated proposal returns an `agreementDigest`. It hashes its identity, scope, research, expiry, action, explanation, percentages, evidence, order quantities, execution limits and server-supplied `tradingFees` policy/recipient. See [USDC trading fees](TRADING_FEES.md) for inclusive buy inputs and net sale floors. Fee terms must be displayed before agreement; changing them requires renewed agreement.

The frontend must display the agent's proposal and provide a user-operated agreement action in the chat. On that action, send:

```js
await api.post("/api/conversations/" + conversation.id + "/agreements", {
  proposalId: displayedProposal.id,
  agreementDigest: displayedProposal.agreementDigest
});
```

Only the authenticated user's session can create this record. The agent has no agreement tool. Assistant text, a claimed agreement, an arbitrary tool result, a generic free-text yes, ERC20 allowance or an earlier wallet signature cannot create agreement. The UI must never auto-submit agreement because a model says the user agreed.

The response contains `agreement:{id,proposalId,termsHash,nonce,expiresAt}`. It is owner/conversation scoped and expires no later than the displayed proposal. A user confirmation message may explicitly include this `agreementId` with its message ID and text. The backend then embeds the verified agreement into its private signed agent grant so the agent may call `prepare_purchase`.

Only attach `agreementId` to that explicit confirmation action. Ordinary free-text messages revoke earlier agreements; never automatically attach an earlier agreement to subsequent messages. This prevents a revised instruction from silently retaining permission for an old strategy.

To decline/revoke, POST an empty JSON object to `/api/conversations/:id/agreements/:agreementId/revoke`. Revocation is ownership checked and idempotent. It prevents subsequent preparation/validation; it cannot cancel a transaction already signed or broadcast.

## Review preparation and refresh

POST to `/api/conversations/:id/reviews` with both `proposalId` and `agreementId`. For creation the equivalent `/api/vaults/prepare` body additionally includes `conversationId`. The previous empty-body starter-vault endpoint is intentionally unsupported.

The backend revalidates proposal identity, current research, agreement, context, initial/current nonce and exact action. Creation yields a factory call for the agreed five assets and style. Deposit yields exact USDC approval or execution. Rebalance yields the exact agreed sell/buy orders through the reviewed execution planner. No server or agent signs or broadcasts.

A review records its agreement ID. `POST /api/reviews/:id/validate` requires that agreement to remain current, then resimulates the unchanged transaction. Approval/quote refresh creates a new review while preserving the agreed investment terms. A changed asset, percentage, order, output floor, slippage, funding scope, explanation, evidence or proposal expiry needs a newly explained proposal and renewed user agreement.

Superseded proposals, revoked/expired agreements and changed intent/state fail closed. Durable event replay cannot restore an older proposal over a newer one or revoke a newer agreement. Events from an earlier intent are ignored as actionable artifacts; the frontend should reset its cursor after an intent update and visually retire the prior proposal. Legacy proposal facts without the new action schema are historical only.

The user still reviews and signs the exact embedded-wallet transaction. Receipt tracking remains authoritative for completion. A proposal, agreement, allowance or successful simulation is not a fill.

## Migration and verification

Existing account/session tables remain valid. Startup adds agreement/head tables and an optional `agreement_id` column to reviews. Existing review history stays readable; legacy reviews without agreement cannot authorize new validation or preparation. Re-propose through the agent instead of synthesizing agreement records during migration. Runtime data and chat history remain outside Git.

Tests cover missing/forged/stale agreement, changed terms, revision and ordinary-message revocation, same-chat intent updates, event replay, explicit unequal weights/orders, output-floor preservation and read-only pre-vault conversations. The isolated EVM flow covers user-agreed creation, deposit and an explicit rebalance that preserves unrequested positions. Compiled-agent checks retain Opus 5.5 and exactly five non-signing tools.

Live Google/Apple verification, credentialed model evaluation, a reviewed production catalog/research feed, independent economic data safeguards, audits and Mainnet rollout remain release gates. Frontend implementation stays in the planned separate `zyneth-fronted` repository.
