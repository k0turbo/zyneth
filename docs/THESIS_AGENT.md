# Claude thesis agent

The agent uses **Claude Opus 5.5 for every prompt**, follow-up, basket revision and compaction summary. Gateway ID: `anthropic/claude-opus-5.5`. Eve reports a model-instance identity of `gateway/anthropic/claude-opus-5.5`; these identify the same configured model. The server defines no alternative model, model chooser or model fallback. Request JSON and environment variables cannot select a different model.

The agent runs on Eve 1.6.0 and AI SDK 7.0.184. It proposes thesis-driven percentages and explained creation, deposit or explicit rebalance orders for the user's agreement. It cannot sign, submit, confirm receipts or autonomously spend. The backend has no preset investment weights or rebalance method. See [exact user agreement](USER_AGREEMENT.md) for the current protocol.

## Runtime setup

```sh
npm ci --ignore-scripts
npm run check
npm run build:agent
npm run test:agent:http
npm run start:agent
```

Configure secrets through server-side secret storage or explicitly loaded, uncommitted environment files. Plain Node does not automatically load `.env` files. Do not paste secrets into chat or public source control.

| Variable | Purpose |
| --- | --- |
| `AI_GATEWAY_API_KEY` | Model credential for local/self-hosted operation. A valid `VERCEL_OIDC_TOKEN` is another supported Gateway authentication path. A Claude chat subscription alone is not this API credential. |
| `ZYNETH_AGENT_AUTH_SECRET` | At least 32 cryptographically random bytes, shared only with the trusted application server that signs scoped agent grants. It must differ from the execution API service token. |
| `BASE_RPC_URL` | HTTPS Base Mainnet RPC, or loopback HTTP for tests. Read-only use. |
| `ZYNETH_EXECUTION_CONFIG` | Absolute path to the reviewed deployment/route JSON described in [execution setup](EXECUTION_BACKEND.md). Production settlement is canonical Base USDC. |
| `ZYNETH_RESEARCH_FILE` | Absolute path to a private, reviewed research snapshot matching `researchSchema`. No fabricated production research is supplied. |
| `ZYNETH_AGENT_PORT` | Defaults to 3002; the start command binds loopback unless `HOST` is explicitly set. |

The start command checks required model/auth configuration and the reviewed files before serving compiled output. It does not test the model credential by spending credits. Build output under `.eve/` and `.output/` is ignored by Git. The build skips sandbox preparation because all sandbox access is explicitly denied. The five authored tools do not require Docker or a sandbox. The start command serves the compiled Nitro server with schedules and CLI telemetry disabled.

Build for the deployment OS/architecture. The default self-hosted Workflow World stores active conversations under `.eve/.workflow-data`; use persistent storage for one process, or a reviewed shared Workflow World for replicas. Forward `/eve/` and `/.well-known/workflow/` without rewriting when operating behind a reverse proxy. A model key, route authentication, storage, TLS and per-user abuse limits must be reviewed before public exposure.

## Session authorization

There is no anonymous or `localDev()` authentication path. The service expects short-lived HS256 JWTs issued by the trusted application server using `issueAgentGrant` in `backend/thesis/policy.mjs`. The helper is not an HTTP endpoint. Wallet-login verification and the application's ownership database are separate integration work.

1. Authenticate the user's wallet in the application. Validate the user's chosen vault, style, mode, budget and slippage. A discussion grant has budget `"0"`; a deposit grant has a positive USDC base-unit amount. Bind an application-generated `intentId` to those choices.
2. Issue a creation grant with `sessionId: null`, issuer `zyneth-application`, audience `zyneth-thesis-agent`, subject equal to the normalized owner address, and lifetime at most 15 minutes. This grant only authorizes `POST /eve/v1/session`.
3. Call that endpoint from the application server and record the returned `sessionId` against the authenticated wallet/vault in trusted application storage. A bodyless create parks a conversation without invoking the model. A text `message` can create and start the first turn instead.
4. Only after authorizing that stored ownership association, issue a new grant with that exact `sessionId`. Never accept an arbitrary client-supplied session ID for token issuance. The agent verifies the signed binding on every message, stream, cancel, compact, clear and end route.
5. Continue with `POST /eve/v1/session/<id>` and read the reconnectable event stream at `GET /eve/v1/session/<id>/stream`. Follow-ups need a bound grant even if the creation token remains unexpired. Refresh expiring grants only after checking the wallet session and conversation ownership again.

The owner remains fixed. A pre-vault session may bind to its resulting verified owned vault; a session that began with an existing vault remains bound to it. User-authorized style, budget or intent revisions produce new signed context and require a new proposal/agreement within the same chat. Grants are rechecked before model calls, tools and prepared plans. The channel replaces incoming context/history with server-controlled intent and agreement. Text is capped at 12000 UTF-8 bytes; attachments, tool stubs, forwarded identities and standalone tool endpoints remain disabled.

A scoped grant authorizes private discussion and preparation, not onchain execution. Expiry prevents further authorized preparation; it cannot revoke an already exported owner-signed transaction. Contract deadlines, nonces and owner signatures independently govern execution. Token revocation, wallet login, rate limits, token issuance endpoints and durable application session ownership records are application release gates.

## Tools and proposal lifecycle

| Tool | Capability |
| --- | --- |
| `get_investment_universe` | Reviewed asset IDs/names and dated evidence, with category, risk, registration and enabled state read from the live registry. Safe filters speculative assets; proposals recheck composition. |
| `get_portfolio` | Authorized vault positions, base-unit balances, decimals, nonce and closed state. No NAV computation. |
| `get_market_snapshot` | Reviewed-route quotes plus separately configured exact-token Chainlink/CoinGecko observations. Source timestamps and DEX provenance are explicit; no execution-policy pass is inferred. |
| `propose_basket` | Explained creation/deposit/rebalance action, five thesis-driven allocations and evidence, explicit slippage and ordered rebalance quantities/output floors. Returns a digest for user agreement. |
| `prepare_purchase` | Legacy tool name for preparing the exact saved action after signed user agreement. Cannot record agreement itself. Returns a creation marker, exact approval or simulated call, then ends the turn. |

The same five tools support [full liquidation](LIQUIDATION.md) when explicitly requested: empty replacement allocations, full-balance sales, net USDC floors, return to the owner wallet and permanent closure. Investment research freshness and asset eligibility are not prerequisites for explaining an exit from existing holdings. Current onchain balances, reviewed routes, agreement, full-call simulation and the owner signature still are.

[Market references](MARKET_REFERENCES.md) preserve 24/7 DEX availability without a stock-market-hours cutoff. Provider coverage labels are metadata, not schedules. The observation layer is distinct from the numeric execution safeguards that still need product approval and implementation.

Proposal records expire within five minutes or earlier when their cited evidence/authorization expires. Changed evidence, disabled assets, changed scope or expired authorization invalidate preparation. Integer allocation checks reject a budget too small to fund all five orders. Quantitative investment quality and whether a rationale is truly supported require separate evaluations; citation membership alone does not establish truth.

The model receives only a short preparation status without calldata. The application revalidates the saved proposal and recorded user agreement to prepare its authoritative review; it never forwards upstream tool calldata directly. Render quantities, addresses, output floors, fees and expiry from that review, then obtain the embedded wallet's owner signature. Chat prose is not a receipt. The portfolio API implements receipt/reorg tracking separately.

## Research contract

`backend/thesis/research.mjs` defines `researchSchema`. Supply `{version:1, assets:[...]}` where each asset contains `assetId`, reviewed `name`, `symbol`, and `evidence`. Each evidence item contains a globally unique `id`, `title`, `summary`, HTTPS `sourceUrl`, UTC `asOf`, and UTC `expiresAt`. Asset IDs must resolve to the execution catalog and cannot be USDC. Source windows must be positive and at most seven days; operators should use much shorter windows for fast-changing facts. Future-dated and expired evidence is excluded. Every proposed asset needs at least one valid source reference.

The source file is capped at 512 KiB and the returned universe at 96 KiB to bound model context. Snapshots should contain concise reviewed summaries, not full third-party articles. Research source URLs are references, not arbitrary fetch destinations. The agent has no generic web-fetch tool, and news/fundamental-data collection is not automated by this milestone. An operator/integration must refresh and review the snapshot. The service hashes its contents so changes invalidate old proposals.

Registry classifications always come from the reviewed onchain registry, rather than the research file or model output. The RPC head must be within 90 seconds of the service clock for research/portfolio operations. Price quotes describe token base units; they do not establish issuer share conversion, fair value, market-open eligibility, target allocation weights, or full-budget liquidity. Full purchase size still needs the complete execution simulation and independent production economic safeguards.

## Limits, privacy and verification

The model adapter caps each call at 4096 output tokens and 60 seconds. Hooks permit up to eight model requests and ten authored tool calls per turn, with a two-minute limit checked between calls. A long in-flight tool/RPC can outlive that turn window; underlying RPC requests have 12-second timeouts. The former lifetime session token/$2 cap is disabled so it cannot permanently strand a renewing [included allowance](AI_ALLOWANCE.md).

The application atomically reserves one included message per new prompt. Profiles receive 100 daily at midnight UTC, with unused messages carrying forward. The server's Gateway account remains the API payer; there are no purchased credits, subscriptions or automatic wallet charges. Provider-reported token/cost events remain diagnostic and are not a message balance. Configure provider/Gateway funding, spend controls and alerts separately before real use; message/turn limits are not guaranteed dollar ceilings.

Default shell/file/web tools, agent delegation and schedules are disabled. The sandbox selector throws if requested. Do not enable development extensions for customer conversations. If using `eve dev` on synthetic data, explicitly pass `--no-default-extensions`; the recommended production path is build/start above.

Conversations and tool events are private runtime data, excluded from source control. Supporting Workflow Worlds are asked to delete completed run payloads; active sessions still need durable storage. Local traces, exported telemetry, infrastructure logs and model-provider records have separate retention rules. Review those policies and access controls before customer use. No credential, user conversation or generated runtime history belongs in the public repository.

Verification covers fixed model identity, output/cancellation bounds, JWT tampering and expiry, per-session HTTP authorization, proposal scope, Safe/Volatile behavior, stale/mismatched evidence, registry changes, a mocked SDK tool loop, and proposal-to-real-vault execution on a local EVM. Build verification checks that only the five intended tools and Opus model are exposed. None of these tests makes paid inference calls or demonstrates actual Opus investment/research quality. A credentialed model smoke test and narrative-quality evaluation remain pending, along with production deployment and audit.
