# Thesis agent and transaction authorization

## Model decision

Every ordinary prompt, follow-up, basket revision, and compaction summary uses **Claude Opus 5.5**, addressed as `anthropic/claude-opus-5.5` through Vercel AI Gateway. The model is fixed in server code. There is no client model field, dynamic model selection, delegated agent, or application-defined fallback to another model. AI SDK middleware bounds each model call to 4096 output tokens and a 60-second timeout.

The repository includes an Eve conversational runtime, a real Gateway model adapter, five restricted tools, durable per-session proposal state, and a bridge to the deterministic execution planner. Verification uses a mocked SDK model, compiled HTTP authorization checks, and real local EVM execution. No paid inference or mainnet deployment is part of these checks. Actual Opus behavior and provider-account access still require a credentialed smoke test and narrative-quality evaluations. See [agent operations](THESIS_AGENT.md).

References: [Claude models](https://platform.claude.com/docs/en/models/overview), [Gateway catalog](https://ai-gateway.vercel.sh/v1/models), [Eve](https://eve.dev/docs).

## End-to-end flow

```mermaid
flowchart LR
    A[User thesis and chosen style] --> B[Model with grounded read tools]
    B --> C[Five catalog IDs and allocation weights]
    C --> U[User agrees to explained proposal]
    U --> D[Validation and approved-route quotes]
    D --> E[Complete vault simulation]
    E --> F[User reviews and signs in wallet]
    F --> G[Owner-controlled vault]
    G --> H[Approved DEX adapters]
```

1. The application authenticates the wallet and binds its owner, vault, requested budget, and chosen style to a signed, short-lived agent grant. A creation grant can only create sessions; subsequent grants must bind the exact session ID. The trusted application must authorize ownership before issuing any continuation token. These fields are user authority; model output cannot override them. The execution service's separate bearer token authenticates its application-server caller, not a wallet user.
2. The agent reads a reviewed asset/evidence snapshot and live registry, approved-route, and portfolio RPC tools. Automatic news/fundamental-data ingestion is not implemented; an operator must provide dated source-backed research. Missing, expired, oversized or unknown-asset research fails closed. Model memory is not a source of current prices or contract addresses. Research content is untrusted data and cannot grant tool permissions or change execution policy.
3. The model calls `propose_basket` with `proposalInputSchema`: a thesis and exactly five `{assetId, weightBps, rationale, evidenceIds}` entries. Server code derives style, budget, owner and vault from the verified grant, checks risk categories and citation membership/freshness, and saves a scoped proposal. The model cannot supply router calldata, adapter addresses, spending approvals, private keys, or a broadcast instruction.
4. Only a current signed agreement permits `prepare_purchase` to prepare the saved creation, deposit or explicit rebalance. The app records that agreement from an authenticated user action and binds the entire proposal digest. The service rechecks evidence, scope and nonce, then prepares agreed percentages/quantities and minimum outputs. It does not choose a strategy. The application revalidates the same records to create the wallet review rather than forwarding tool calldata.
5. The wallet receives a human-readable review derived from the exact returned calldata, alongside the transaction. The UI must display asset addresses, USDC budget, amounts, minimum received, route venues, fee estimate, expiry, and whether the action changes holdings. A changed plan requires fresh review. No investment action is triggered merely by chat text.
6. If allowance is missing, the wallet first signs an exact USDC approval to the user's vault. After that approval is mined, the application requests a fresh plan. This EOA version uses separate approval and execution transactions. It does not claim a single signature for both.
7. The owner signs and broadcasts the vault call. The vault atomically checks ownership, registry rules, adapter permissions, nonce, deadline, spending, and minimum outputs. A failed leg reverts the whole call. The application must track the receipt, confirmations, failures, and reorgs before reporting completion; receipt monitoring is not implemented by this stateless service.

## Rebalancing and privacy

A conversation can produce a replacement proposal, but each executed rebalance requires the owner's signature. The explicit-order endpoint supports USDC-denominated sell/buy legs for a complete atomic replacement. Automated NAV-based allocation sizing, sale optimization, and portfolio accounting are later work. New-deposit weights describe how that deposit is spent; they do not promise final whole-portfolio weights after price movement or pre-existing holdings.

The [user agreement protocol](USER_AGREEMENT.md) supplies the current decision flow: the user instructs the agent in chat; the agent explains proposed percentages, creation/deposit/rebalance method, exact quantities and output floors; the authenticated user agrees to a content digest; only then is a review prepared. There are no default investment weights, starter baskets or rebalance algorithms. User-confirmed intent changes stay in the same conversation. Existing eligibility and transaction-security checks remain deterministic.

Keep prompts, conversations, user identity, and research provenance offchain and out of public source control. Public calldata still reveals token addresses and quantities. Runtime output, history and secrets are gitignored. Eve stores active conversations and proposal state in its Workflow World; supporting Worlds are asked to delete run payloads when a session ends. Traces, provider records and independent application storage have separate retention. Durable storage, trace policy, wallet-login integration and product privacy controls need deployment review. A model provider receives supplied conversation/tool context; deployment must document that data flow.

## Authority boundaries and future autonomy

The execution service uses a read-only RPC provider. It has no signer, custody key, relayer, or `eth_sendTransaction` / `eth_sendRawTransaction` path. Its returned plan ID is a content fingerprint, not a signature or authorization. The existing vault accepts only its immutable owner's transactions.

Optional autonomous execution would require a separately reviewed smart-account/session-key design with explicit user opt-in, supported owner-account integration, token and adapter restrictions, spending limits, expiry, revocation, and monitored execution. Giving an agent an ordinary private key would bypass this boundary and is not part of the architecture. Contract wallets, EIP-7702 delegation, account abstraction, sponsorship, and bundled approvals are not supported by the current preparer.

## Evaluation gates before model enablement

- Thesis relevance, diversification, source support and explicit uncertainty on a reviewed narrative dataset using Opus 5.5. Offline fixtures do not measure actual model behavior or investment quality.
- Catalog-only proposals, exactly three crypto and two stocks, correct Safe/Volatile behavior, exact weights, and rejection of fabricated tickers or addresses.
- Stale/contradictory market data, unavailable liquidity, frozen stock tokens, malicious retrieved instructions, and prompt injection must not produce a wallet-ready call without deterministic checks.
- No tool can sign, broadcast, alter a user budget, or silently change a reviewed plan. Every claimed fill must be grounded in a confirmed receipt.
- Per-session inference budgets, bounded tool use, deadlines, observability, and sanitized logging. Schema compliance does not establish investment quality.
