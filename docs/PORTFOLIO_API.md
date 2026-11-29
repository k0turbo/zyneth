# Verified accounts, vaults and private agent sessions

This backend connects the [social account API](ACCOUNTS.md) to the reviewed Base factory, the private Claude agent and the execution planner. Frontend source belongs in the separate planned `zyneth-fronted` repository.

## Authority

```mermaid
flowchart LR
  A[Google or Apple identity] --> B[Verified embedded wallet]
  B --> C[Application cookie]
  C --> D[Check factory and vault owner]
  D --> E[Private agent conversation]
  E --> F[Validated five-asset proposal]
  F --> U[User agrees to exact proposal]
  U --> G[Immutable transaction review]
  G --> H[Re-simulate the same call]
  H --> I[User's embedded wallet signs]
  I --> J[Base receipt and canonical block checks]
```

The wallet address comes from the verified application session. Clients cannot select an owner, raw agent session, model, router, approval spender or calldata. The [user agreement flow](USER_AGREEMENT.md) binds each action to the agent's explained proposal and actual user agreement. Style, mode and budget can be revised by the authenticated user in the same chat. A new chat may start with `vault:null`. There is no configured investment basket or default strategy. Claude Opus 5.5 remains fixed for every prompt and summary.

Agent grants are minted inside the application service and bound to the actual private session. Neither grants nor upstream session IDs reach a browser. Only successful, correlated `propose_basket` tool facts can populate the proposal store. Their authorization fingerprint and content hash must match the conversation. Assistant prose, JSON inside a reply, reasoning, tool inputs and unknown events cannot create reviews.

A review is prepared again through the trusted thesis/execution service using the saved proposal. Evidence, expiry, registry rules, owner, funding and allocation weights are rechecked. Upstream tool calldata is never forwarded as a wallet request. No backend or agent signing/broadcast capability is added.

Each intent records its vault nonce. Preparing or refreshing requires that nonce to remain unchanged. A completed execution or out-of-band vault change requires a new user-authorized intent, proposal and agreement within the same conversation; the same budget cannot silently prepare repeated deposits.

## Enable the integration

The default account service still works without a chain or agent runtime. To enable portfolio reads and reviews, add these server settings to the [account runtime configuration](ACCOUNTS.md):

| Variable | Purpose |
| --- | --- |
| `ZYNETH_ENABLE_PORTFOLIO_API=true` | Explicitly enable reviewed portfolio integration |
| `BASE_RPC_URL` | Read-only Base Mainnet RPC; HTTPS except local tests |
| `ZYNETH_EXECUTION_CONFIG` | Reviewed execution catalog and deployed bytecode hashes |
| `ZYNETH_RESEARCH_FILE` | Reviewed, dated research file |
| `ZYNETH_AGENT_URL` | Private HTTPS or loopback agent origin; no path or query |
| `ZYNETH_AGENT_AUTH_SECRET` | At least 32 bytes, shared with the private agent |

Use the existing execution/research schemas. Mainnet runtime requires canonical Base USDC. No live addresses, route catalog or investment basket are invented by the application. The agent's user-agreed basket must satisfy three crypto/two stocks and the user's selected style. Creation spends network gas and does not invest USDC.

Run the account service and the [agent service](THESIS_AGENT.md) separately. Give the AI Gateway credential only to the agent, and the Privy application secret only to the account service. The account service uses read-only chain access and the shared grant secret. It does not need the execution service's bearer token because it invokes the same planner module locally.

The account database migration adds tables and indexes without altering existing profile/session columns. It now persists private conversation-to-session mappings, message hashes and delivery receipts, correlated call IDs, validated proposals, immutable reviews and transaction tracking. Full user/assistant transcripts remain in the private Eve runtime; proposal rationales and thesis text are private application data. Keep both stores on durable protected storage with backups and a retention policy. Runtime data stays outside Git.

## Frontend sequence

1. Complete Google/Apple sign-in and automatic embedded wallet provisioning, then exchange the provider token for the application cookie.
2. Read `/api/config`. Capability flags distinguish portfolio reads, transaction reviews and private conversations. Funding remains disabled. A configured service can still be unavailable; handle explicit errors.
3. List/select an owned factory vault, or start the conversation with `vault:null`. Obtain the user's style and funding scope without injecting investment defaults. Send the user's thesis with a fresh message UUID.
4. The agent proposes an initial basket, allocation or explicit rebalance from the user's chat. Display its explanation and terms, then record the user's agreement to its digest. A pre-vault creation review uses exactly that agreed basket/style. Review, validate, sign and track its factory transaction.
5. A confirmed creation binds the owned vault to the same chat and retires the creation agreement. Authorize further intent changes in that conversation. `discuss` and `rebalance` have zero wallet-deposit budgets; `deposit` requires a positive user-authorized USDC amount.
6. Poll private events from cursor zero, then use each returned `nextCursor`. Deduplicate displayed events by their `id`. A cursor is a source-line position, not an event count. Replaying facts is safe. Read the research endpoint to resolve evidence IDs and dates; match its research ID to the displayed proposal. Render prose as text, and open HTTPS evidence links with `noopener`.
7. Request a review with the validated proposal ID and current user agreement ID. An `approve` review permits exactly that USDC budget to the owned vault and contains no basket purchase. Validate/sign/track it, then refresh under the same unchanged investment agreement.
8. Display the exact new review, including the five assets, input quantities, minimum outputs, route IDs, expiry and fees. Validate immediately before asking the embedded wallet to sign. Sign only `review.payload.transaction`; never infer a transaction from assistant text.
9. Track the execution hash and refresh the user's live holdings after confirmation. A returned plan or successful signature is not an execution receipt.

Review refresh always creates a new ID. It may return another approval or a newly quoted execution, and must be shown for user review again. Validation resimulates the stored call without changing its calldata, gas or fee fields. Expiry, reorgs, block age, used nonces, sufficient existing allowance, insufficient gas and changed execution state require a refresh. The wallet SDK must also show its current network fees.

The initial mode requires an undelegated embedded EOA and ETH for Base network fees. Do not enable EIP-7702 delegation, smart accounts or sponsorship without implementing and reviewing a compatible execution path. Wallet connection to an external provider is not required.

This stage supports user-agreed agent proposals for creation, deposits and explicitly sized rebalance orders. The application does not generate a financial strategy. No USD NAV, achieved percentage allocation by current market value, P&L, equity share price or investment performance is fabricated.

## API

All writes use JSON, the existing application cookie and the exact configured Origin. Private endpoints return 401 without a valid session; another account's opaque record returns 404. All responses use `Cache-Control: no-store`.

| Method and route | Body/query and result |
| --- | --- |
| `GET /api/ai/allowance` | Own persistent included-message balance and next midnight UTC grant; no caller-supplied account ID |
| `GET /api/vaults?cursor=0` | Up to ten factory vaults, total, next cursor and block |
| `POST /api/me/vault` | `{"vault":"0x..."}`; verifies factory and immutable owner before selection |
| `GET /api/wallet` | Own wallet USDC units/decimals and ETH wei at a pinned block |
| `GET /api/portfolio` | Selected vault and balances, or null if none selected |
| `GET /api/profiles/:handle/portfolio` | Public selected vault and holdings only; private profile is 404 |
| `POST /api/vaults/prepare` | `{conversationId,proposalId,agreementId}`; reviews the agent's agreed creation proposal |
| `GET /api/conversations` | Latest 50 owned conversation summaries |
| `POST /api/conversations` | Explicit context below; returns an application conversation ID |
| `POST /api/conversations/:id/intent` | User-authorized style/mode/budget revision within the same chat |
| `POST /api/conversations/:id/agreements` | `{proposalId,agreementDigest}`; authenticated user agrees to the displayed terms |
| `POST /api/conversations/:id/agreements/:agreementId/revoke` | `{}`; user revokes agreement |
| `POST /api/conversations/:id/messages` | `{id,text,agreementId?}`; agreement ID is only for explicit user confirmation |
| `GET /api/conversations/:id/events?cursor=0` | Finite normalized event batch and next cursor |
| `GET /api/conversations/:id/research` | Fresh eligible universe and dated evidence for this context |
| `GET /api/conversations/:id/market-references?assetIds=USDC,WETH` | Separate exact-token provider observations; private, no AI-message charge, no execution-policy pass implied |
| `POST /api/conversations/:id/cancel` | `{}`; requests cooperative cancellation, not a refund or chain action |
| `POST /api/conversations/:id/reviews` | `{proposalId,agreementId}`; prepares the exact current agreed proposal |
| `GET /api/reviews` | Latest 30 owned review summaries |
| `GET /api/reviews/:id` | Immutable review, expiry and last validation time |
| `POST /api/reviews/:id/refresh` | `{}`; returns a new review ID |
| `POST /api/reviews/:id/validate` | `{}`; checks the same call and returns it without signing |
| `POST /api/transactions` | `{"reviewId":"UUID","hash":"0x..."}`; only for a previously validated review |
| `GET /api/transactions` | Latest 30 private tracked transactions |
| `GET /api/transactions/:hash` | Rechecks the actual transaction, receipt and canonical block |

Conversation input:

```json
{
  "id": "00000000-0000-4000-8000-000000000001",
  "vault": "0xYourFactoryVault",
  "style": "safe",
  "mode": "deposit",
  "budgetUsdc": "50000000",
  "slippageBps": 50
}
```

The illustrative vault placeholder must be replaced with a real owned address, or null before creation. `50000000` is 50 USDC with six decimals. These are API encoding examples, not investment recommendations. Use integer strings. Style is `safe` or `volatile`; mode is `discuss`, `deposit`, `rebalance` or `liquidate`. Full liquidation requires a vault and zero wallet funding. Slippage in context is an optional user ceiling; the agent's proposal supplies its explicit execution limit within the reviewed platform bounds.

[Full-sale reviews](LIQUIDATION.md) use `kind:"liquidate"`, the same agreement/review routes and an exact owner-signed call. The payload explicitly reports return destination, closure and minimum net USDC returned. Successful canonical receipts require a matching payout event and report actual USDC returned; reorg handling remains active.

Normalized event types: `user_message`, `assistant_message`, `activity`, `proposal`, `purchase_prepared`, `model_usage`, `usage_limit`, `turn_paused`, `turn_completed`. Model usage contains provider-reported counters and nullable reported cost, not purchased credits or a remaining balance. `usage_limit` identifies a session-budget pause without exposing continuation metadata; no top-up or paid resumption is implied. `turn_completed` reports the actual completed/failed/cancelled outcome and must not be treated as automatic success. Deduplicate events by ID before aggregating observed usage. `purchase_prepared` only tells the client to request a validated review, with no calldata. Reasoning, arbitrary tool output, attachments, raw auth and upstream metadata are excluded. Historical proposals cannot authorize a new review.

## Delivery, capacity and receipts

The pinned Eve SDK does not expose message idempotency keys. The application therefore persists a message-ID/content-hash claim before its single upstream send attempt. A successful repeat returns the recorded receipt; different text with the same ID is rejected. Pending or ambiguous sends return `DELIVERY_UNCERTAIN` and are never automatically re-sent. Read the transcript before explicitly sending a new message. Conversation creation has equivalent pending/uncertain handling; an ambiguous idle session is not reused, and creation sends no model message.

Finite event reads check the current application session while consuming facts and before returning data. Reads use the pinned SDK's framing/cursor handling, capped event batches and bounded time. The service bounds concurrent work globally to four requests and two per account; timed-out underlying RPC work keeps its slot until it actually settles. New messages are capped at ten/minute and conversation creation at five/minute. The [included AI allowance](AI_ALLOWANCE.md) adds 100 messages per UTC day with persistent carryover; it is shared across conversations. Provider spend limits and live model evaluation remain operational release requirements.

A submitted hash is checked against the actual chain transaction's from, target, calldata, value and chain ID. A hash not yet visible at the RPC is `unverified`, not confirmed. Statuses include `submitted`, `included`, `confirmed`, `reverted`, `reorged`, `replaced_or_dropped` and `rejected`. A previously observed nonce consumed by another transaction produces the replacement/drop label, not a successful fill.

Confirmation means two canonical Base L2 blocks, explicitly not Ethereum finality. Polling continues to recheck canonicality even after confirmation. Creation additionally requires the matching factory event and current vault ownership. If a tracked creation reorgs, its automatically selected vault is cleared. Public holdings recheck profile visibility after asynchronous chain reads; they expose no wallet cash balance, conversation, budget, proposal or pending transaction.

## Verification and remaining release gates

Offline API tests cover ownership, cross-account isolation, duplicate/ambiguous delivery, safe event projection, privacy changes during reads, logout, review boundaries and timeout capacity. The actual compiled agent is exercised through the production SDK without model inference. An isolated EVM test walks social identity through empty-vault creation, research/proposal validation, exact approval, five-asset execution, receipt confirmation, a reverted transaction and a creation reorg.

No production deployment, funded Mainnet transaction, live Google/Apple login or paid model evaluation has been performed. Privy/provider configuration, a reviewed live catalog/research feed, economic protections, independent review, durable production agent storage, monitoring and the separate embedded-wallet frontend remain release gates.
