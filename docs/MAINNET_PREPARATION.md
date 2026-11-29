# Base Mainnet foundation preparation

The deployment tools prepare five unsigned contract creations and a separate administrator pause call. They never load a private key or submit a Mainnet transaction. Preparation is distinct from deploying the contracts, and foundation verification is distinct from enabling trading.

## Reviewable outputs

- A strict request supplies Base chain ID 8453, an EOA deployer and the chosen administrator. No administrator or deployer is inferred from the fee recipient. EIP-7702 delegated deployers are rejected by this CREATE-based workflow.
- Five consecutive EOA nonces predict the registry, Aerodrome classic adapter, Slipstream adapter, Uniswap v4 adapter and vault factory addresses. Constructor arguments, creation calldata and expected deployed runtime hashes are included. The runtime calculation patches every compiler-declared immutable using its AST identity; it does not mask immutable bytes during verification.
- The immutable settlement token is native Base USDC and the factory uses the approved 0.5% USDC fee recipient. Source code determines the fixed fee; the deployment request cannot override it.
- A complete Solidity Standard JSON input includes imported sources for explorer verification. The compiler version, input digest, dependency-lock SHA-256 and committed Git revision identify the build. Compiler optimizer/target remain 200 runs and Cancun. Tests reproduce bytecode and metadata from the exported input.
- Preflight verifies a recent canonical Base head, empty predicted addresses, an EOA deployer without pending transactions, external deployment code pins, router bindings and USDC decimals. A changed nonce invalidates address predictions. Never reuse a plan after the deployer sends another transaction.

The compiler and dependency manifest are the reviewed repository versions. A supplied report is not trusted as its own authority: post-deployment verification reconstructs the plan from the current build and fixed manifest. A plan digest identifies content; it is not a user signature or an audit.

## Commands

Install locked development dependencies and complete CI first. Use a reviewed, dedicated Base RPC read endpoint and a clean committed checkout. Store requests, plans, reports and transaction hashes privately, outside Git or in ignored `outputs/`. Files are exclusively created; an existing reviewed output is never overwritten.

Create a private request using actual addresses:

```json
{"version":1,"chainId":8453,"deployer":"<EOA paying deployment gas>","administrator":"<chosen administrator>"}
```

```sh
npm run prepare:mainnet -- /private/request.json /private/unsigned-foundation.json
npm run setup:base-anvil
npm run rehearse:mainnet -- /private/unsigned-foundation.json /private/rehearsal.json
```

`BASE_RPC_URL` is required. Rehearsal also requires `BASE_ANVIL_BIN` from the pinned installer. That command spawns its own loopback Base Anvil process, forks the preparation block, impersonates accounts and supplies artificial ETH locally. All transaction submissions go to that process. Mainnet is only the fork read source. The report labels the environment, Mainnet transactions sent (zero), fork block, contract gas used and paused-state verification. Historical rehearsal is not current Mainnet liveness, a gas funding quote or a release approval. Never use its local transaction hashes as Mainnet receipts. Multisig account behavior/signing policy is not rehearsed by impersonation; verify it separately.

Review the five exact constructor argument lists, expected addresses, deployment nonces, build provenance and the separate pause call. The administrator is the initial owner directly, so no temporary deployer ownership or pending transfer is needed. The deployer pays for creations; a different administrator signs its own pause call. Gas limits, transaction fee caps and ETH funding are reviewed in the actual signing wallet. The tools do not guess a funding amount or reserve nonces.

The registry constructor initially has `executionPaused == false`, with no registered assets or enabled adapters. Execute the five creation transactions in order, then have the administrator execute `setExecutionPaused(true)` before any registration or enabling. The package includes no registrations, pool permissions, adapter enabling, allocation choices, user vault creation or unpause call. The foundation cannot trade using its empty configuration. A successful foundation check requires an explicitly paused registry.

After an explicitly reviewed Mainnet deployment, privately save the five real creation transaction hashes in plan order as a JSON array:

```sh
npm run verify:foundation -- /private/unsigned-foundation.json /private/foundation-report.json /private/creation-hashes.json
```

The verifier checks Base chain ID, canonical successful creation receipts, exact sender/nonce/calldata/value, expected addresses, full constructor-patched runtime code, finalized administration, registry pause and immutable settlement/fee bindings. It also rechecks external dependencies. A paused foundation report always has `releaseApproved:false`. Explorer verification uses each contract's `source`, name, constructor arguments, exported Standard JSON input and exact compiler version. Review and complete explorer verification before activation; the tooling does not claim to have published verified source.

## Launch requirements

Before any trading activation, complete these separately:

1. Independently review contracts and backend, resolve findings, record the exact audited build and deployment. Confirm administrator control/recovery and actual multisig signer policy where used.
2. Review the live eligible token catalog, immutable category/risk classifications, issuer permissions and exact pool/hook routes. Provide buy and sell coverage for both product styles without choosing user allocations. Rehearse token compatibility and owner exits.
3. Approve numeric execution safeguards and source-selection rules. Implement hard blocking, live Chainlink coverage including off-hours data, token/share multiplier and issuer pause verification, sequencer handling, source age/provenance and trade-size liquidity checks. The current reference reader is observation-only. No market-hours cutoff or automatic CoinGecko fallback is authorized by these tools.
4. Verify credentialed Google/Apple/Privy onboarding, embedded-wallet signing and recovery, Opus 5.5 agent quality, provider funding, allowances and live receipts through the separate frontend. Keep prompts/model keys and signing authority out of public source and agent tools.
5. Establish durable storage/backups and restore checks, scoped secrets, access controls, monitoring/alerts, RPC/provider failure handling, fee accounting and incident/pause procedures. Test production origins and edge access controls.
6. Run `verify:deployment` against the final reviewed execution configuration, complete explorer verification and record an explicit launch review before unpausing. Routes and provider observations do not establish economic safety or an approved release.

There is no automatic Mainnet broadcaster, activation command, release-approval toggle or assumed completion of these requirements. Frontend code remains in the separate frontend repository.

References: [Base transactions](https://docs.base.org/get-started/make-a-transaction), [Solidity Standard JSON](https://docs.soliditylang.org/en/latest/using-the-compiler.html#input-description), [Chainlink B20 feed methodology](https://docs.chain.link/data-feeds/tokenized-equity-feeds/coinbase).
