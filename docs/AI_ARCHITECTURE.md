# Thesis agent and transaction authorization

## Model decision

The proposed primary model is OpenAI GPT-6.2 Sol, using `openai/gpt-6.2-sol` through Vercel AI Gateway. Its function calling and structured output support fit a catalog-constrained proposal workflow. GPT-6.2 Astra is an optional research candidate, subject to measured improvement in our evaluations, latency, and cost. It is not an automatic fallback or a second authority that can approve transactions. Provider account availability must be checked during integration.

This milestone implements the deterministic execution service and proposal schema. It does **not** contain a live model client, conversational agent, market-research ingestion, or paid inference calls. The model choice remains a recommendation until Zyneth-specific evaluations pass. The conversational runtime is a subsequent implementation milestone; an Eve durable agent with AI SDK/Gateway is the planned integration, separate from this read-only RPC service.

References: [Sol model](https://developers.openai.com/api/docs/models/gpt-6.2-sol), [Astra model](https://developers.openai.com/api/docs/models/gpt-6.2-astra), [Gateway catalog](https://ai-gateway.vercel.sh/v1/models).

## End-to-end flow

```mermaid
flowchart LR
    A[User thesis and chosen style] --> B[Model with grounded read tools]
    B --> C[Five catalog IDs and allocation weights]
    C --> D[Deterministic validation and route quotes]
    D --> E[Complete vault simulation]
    E --> F[User reviews and signs in wallet]
    F --> G[Owner-controlled vault]
    G --> H[Approved DEX adapters]
```

1. The application authenticates the wallet and binds its owner, vault, requested budget, and chosen style to the user session. These fields are user authority; model output must not override them. The execution service's bearer token authenticates the calling application server, not a wallet user.
2. The agent receives the user's thesis and current, timestamped evidence from reviewed asset-catalog, market-data, news, liquidity, and portfolio read tools. Model memory is not a source of prices or contract addresses. Research sources and retrieved content are untrusted data and cannot grant tool permissions or change execution policy.
3. The model returns a `basketProposalSchema` value: style and exactly five `{assetId, weightBps}` allocations. It may explain its thesis separately. The application checks that the proposal style equals the user's selected style, then combines allocations with the user-controlled funding fields. The model cannot supply router calldata, adapter addresses, spending approvals, private keys, or a broadcast instruction.
4. The execution backend resolves IDs from an operator-reviewed catalog. The onchain registry must accept three crypto and two stock constituents, including the selected risk policy. Integer allocation arithmetic preserves every USDC unit. The backend quotes approved routes, checks deployment bindings, simulates complete calls, and returns minimum outputs, fees, deadline, nonce, and exact calldata.
5. The wallet receives a human-readable review derived from the exact returned calldata, alongside the transaction. The UI must display asset addresses, USDC budget, amounts, minimum received, route venues, fee estimate, expiry, and whether the action changes holdings. A changed plan requires fresh review. No investment action is triggered merely by chat text.
6. If allowance is missing, the wallet first signs an exact USDC approval to the user's vault. After that approval is mined, the application requests a fresh plan. This EOA version uses separate approval and execution transactions. It does not claim a single signature for both.
7. The owner signs and broadcasts the vault call. The vault atomically checks ownership, registry rules, adapter permissions, nonce, deadline, spending, and minimum outputs. A failed leg reverts the whole call. The application must track the receipt, confirmations, failures, and reorgs before reporting completion; receipt monitoring is not implemented by this stateless service.

## Rebalancing and privacy

A conversation can produce a replacement proposal, but each executed rebalance requires the owner's signature. The explicit-order endpoint supports USDC-denominated sell/buy legs for a complete atomic replacement. Automated NAV-based allocation sizing, sale optimization, and portfolio accounting are later work. New-deposit weights describe how that deposit is spent; they do not promise final whole-portfolio weights after price movement or pre-existing holdings.

Keep prompts, conversations, user identity, and research provenance offchain and out of public source control. Public calldata still reveals token addresses and quantities. Conversation storage, retention, access controls, wallet authentication, and product privacy controls remain application-layer work. A model provider receives only the context explicitly supplied to it; deployment must document that data flow.

## Authority boundaries and future autonomy

The execution service uses a read-only RPC provider. It has no signer, custody key, relayer, or `eth_sendTransaction` / `eth_sendRawTransaction` path. Its returned plan ID is a content fingerprint, not a signature or authorization. The existing vault accepts only its immutable owner's transactions.

Optional autonomous execution would require a separately reviewed smart-account/session-key design with explicit user opt-in, supported owner-account integration, token and adapter restrictions, spending limits, expiry, revocation, and monitored execution. Giving an agent an ordinary private key would bypass this boundary and is not part of the architecture. Contract wallets, EIP-7702 delegation, account abstraction, sponsorship, and bundled approvals are not supported by the current preparer.

## Evaluation gates before model enablement

- Thesis relevance, diversification, and explicit uncertainty on a reviewed narrative dataset; benchmark Sol against Astra rather than selecting by marketing claims.
- Catalog-only proposals, exactly three crypto and two stocks, correct Safe/Volatile behavior, exact weights, and rejection of fabricated tickers or addresses.
- Stale/contradictory market data, unavailable liquidity, frozen stock tokens, malicious retrieved instructions, and prompt injection must not produce a wallet-ready call without deterministic checks.
- No tool can sign, broadcast, alter a user budget, or silently change a reviewed plan. Every claimed fill must be grounded in a confirmed receipt.
- Per-session inference budgets, bounded tool use, deadlines, observability, and sanitized logging. Schema compliance does not establish investment quality.
