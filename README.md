# Zyneth

Individually owned, non-upgradeable portfolio vaults for Base. Each configured basket contains exactly five distinct assets: three crypto tokens and two tokenized stocks. USDC is settlement cash outside the basket.

**Status:** contract foundation, constrained Aerodrome/Uniswap v4 adapters, a private quote/simulation backend, a Claude Opus 5.5 conversational agent, and a social account/profile API. Verification includes offline identity/model fixtures, HTTP session isolation, local EVM execution, and pinned Base fork tests. Not audited or deployed. Credentialed Google/Apple and model evaluation, a reviewed research feed, embedded-wallet execution integration, economic safeguards and operational review remain release gates.

The [execution backend](docs/EXECUTION_BACKEND.md) prepares exact approval requests and owner-signed vault transactions after whole-plan simulation. The [AI architecture](docs/AI_ARCHITECTURE.md) fixes every prompt and conversation summary to Claude Opus 5.5. The [agent guide](docs/THESIS_AGENT.md) covers private session grants, research input, tools and runtime setup. The agent has no signing or broadcasting tool.

See the [delivery roadmap](docs/ROADMAP.md) for implementation stages and launch gates.

The [account API](docs/ACCOUNTS.md) supports Google/Apple identities bound to automatically created user-controlled embedded wallets. Profiles are public by default with a private toggle. This repository is backend and contracts only; frontend source belongs in the planned separate `zyneth-fronted` repository.

The [portfolio API](docs/PORTFOLIO_API.md) connects those accounts to verified vault ownership, private agent conversations, empty-vault creation, immutable approval/execution reviews, live holdings and canonical receipt tracking. These integrations are disabled until a reviewed runtime is configured. Wallet signing belongs in the separate frontend; neither backend nor agent can sign or broadcast.

Investment actions follow the [user agreement protocol](docs/USER_AGREEMENT.md): the agent proposes thesis-driven percentages and creation/deposit/rebalance terms, the user agrees in chat, and the backend prepares exactly those terms. There is no configured starter basket or preset rebalance strategy.

[Trading fees](docs/TRADING_FEES.md) are 0.5% in USDC on every buy and sell, including both rebalance sides. Buy fees are included in the authorized budget. [AI access](docs/AI_ALLOWANCE.md) includes 100 messages added daily at midnight UTC, with unused messages carrying forward across conversations and restarts.

An explicitly requested [full sale](docs/LIQUIDATION.md) returns net USDC to the embedded owner wallet and permanently closes the vault. [Deployment verification](docs/DEPLOYMENT_VERIFICATION.md) checks configuration and routing without moving funds; it is not a release approval.

[Market references](docs/MARKET_REFERENCES.md) add exact-token Chainlink and CoinGecko observations to private market reads. Zyneth has no stock-market-hours cutoff. Source timestamps and DEX provenance remain explicit; numeric execution-price protection is not activated by this observation layer.

[Mainnet preparation](docs/MAINNET_PREPARATION.md) produces an unsigned five-contract foundation package, complete compiler input, an isolated Base fork rehearsal and a post-deployment receipt/runtime verifier. It includes a separate administrator pause call and no trading activation.

## Contracts

- `ZynethAssetRegistry`: curated token categories, risk tiers, execution-adapter permissions, and an execution pause. Administration uses two-step ownership transfer. It cannot transfer vault assets.
- `ZynethPortfolioVault`: one immutable owner; owner-submitted purchase and rebalance plans; measured input/output balance checks; expiring plans with expected nonces; direct in-kind withdrawals.
- `ZynethVaultFactory`: deploys independent vaults and indexes them by owner. It cannot execute trades or withdraw for a user.
- `IZynethSwapAdapter`: boundary for separately reviewed DEX adapters. The production contracts do not forward arbitrary router calldata directly.
- `AerodromeV2Adapter`, `AerodromeSlipstreamAdapter`, `UniswapV4Adapter`: exact-input swaps over approved pool routes, with immutable protocol targets and temporary approvals. See [DEX integration](docs/DEX_INTEGRATION.md) for supported routes, ABI encodings, deployment pins, and native B20 testing.

## Styles

| Style | Registry policy |
| --- | --- |
| Safe | All five constituents must be classified `Established`. |
| Volatile | Both tiers are allowed; at least one constituent must be classified `Speculative`. |

Risk tiers are human-curated eligibility labels, not quantitative risk measurements or guarantees. The agent selects assets and quantities offchain; it has no signing authority. Classifications are immutable after registration; administrators may disable assets. New classifications require a new registry version. Existing holdings do not automatically change when an asset is disabled. Baskets are revalidated on each execution. There are no residency or KYC checks in these contracts.

## Lifecycle

1. Deploy the registry with the intended administrator and the verified Base USDC address, then the factory with that registry and the reviewed immutable fee recipient. Review and register actual token contracts and production adapters. No tokens or adapters are preconfigured by this repository.
2. The user calls `factory.createVault(tokens, style)`. The new vault has five configured constituents and no initial investment. Funding is separate from creation in this version.
3. The user approves the exact deposit amount of USDC to their vault, then calls `execute(nextTokens, nextStyle, depositAmount, trades, expectedNonce, deadline)`.
4. Each trade specifies an approved adapter, input/output token, exact input amount, minimum output amount, and adapter-specific data. Every trade buys from USDC or sells into USDC. Buy input includes the protocol fee; sale minimum output is after the protocol fee.
5. All proposed constituents must have nonzero balances at completion. Removed constituents must have zero remaining balance. Funding, swaps, metadata, and the vault nonce roll back together if any check fails. Adapter allowances are reset to zero after every successful trade.
6. The user can rebalance or change style using another complete, owner-authorized plan. Top-ups use the same entry point.
7. `withdrawToken(token, amount)` transfers directly to the immutable owner. Withdrawing a configured constituent or USDC permanently closes trading; assets can then be withdrawn individually. Other tokens accidentally sent to the vault can be recovered without closing it. `close()` closes trading without touching any tokens.
8. For a user-agreed full exit, `liquidate(trades,expectedNonce,deadline)` sells every configured holding into USDC, pays sale fees, returns all net USDC and existing cash to the owner, and closes permanently. Incomplete sales revert atomically.

An execution pause, disabled asset, or disabled adapter never disables direct withdrawals. A token issuer can still freeze its own token; separate withdrawals allow other positions to be recovered. Withdrawals cannot override a token's transfer restrictions. Direct native-currency transfers are rejected, but forced native currency can be recovered by the owner.

## Security boundaries

- Exactly five **configured** constituents is not a guarantee that the vault address can hold only five token contracts. Anyone can transfer unsolicited assets to an address. USDC may remain as cash.
- The contract checks composition, risk labels, exact input spending, signed minimum outputs, and nonzero final balances. It does not enforce NAV-based allocation weights, minimum liquidity, or oracle-based fair value. The owner must review trade quantities and minimum outputs; a dust allocation satisfies the nonzero-balance check.
- Only standard, reviewed ERC20 assets are supported. Rebasing, malicious, fee-charging, ERC-7674 temporary-allowance, or otherwise unusual token behavior requires a separate compatibility assessment. Settlement deposits must arrive in full.
- Adapter registration is a security-sensitive administration operation. Adapters must constrain router targets, selectors, pool keys/hooks, approval spenders, and output recipients, and must not delegatecall untrusted contracts. Passing the vault's balance checks does not prove an adapter or quote is economically safe.
- Registry ownership should be a reviewed multisig in production. Disabling an existing asset prevents keeping it in a new plan but still allows its sale during replacement. A global execution pause blocks trades while preserving owner withdrawals.
- Vault ownership, fee recipient and the 50-bps trading rate are immutable. Wallet recovery, smart-account batching, relayed EIP-712 authorizations, pooled shares, and share-token issuance are outside this version. Transaction authorization uses the owner's normal signed transaction, and the vault nonce rejects stale plans.
- A website access restriction does not restrict direct contract calls. Issuer token rules and pool restrictions apply independently.

## Development

Requires Node.js 24 and npm. Dependencies and compiler are locked. The compiler uses the Cancun EVM target and optimizer with 200 runs; it rejects compiler diagnostics and oversize bytecode.

```sh
npm ci --ignore-scripts
npm run check
npm run build:agent
npm run test:agent:http
npm audit --audit-level=moderate
```

The default tests run on an isolated local Anvil instance with Base's chain ID (8453). Test adapters and mintable test tokens are confined to `test/mocks/`. A deterministic randomized lifecycle checks balances, basket membership, nonce advancement, and cleared allowances through 32 replacements. The additional `test:fork` suite runs against pinned Base Mainnet state using Base Anvil's native B20 implementation; setup is documented in [DEX integration](docs/DEX_INTEGRATION.md).

CI runs compilation, unit tests, and dependency auditing on Linux and Windows, plus Base fork integration checks on Linux. Production deployment still requires reviewed live asset/pool configuration, economic protections, broader invariant and fuzz campaigns, independent security review, wallet/application integration, and operational deployment procedures.
