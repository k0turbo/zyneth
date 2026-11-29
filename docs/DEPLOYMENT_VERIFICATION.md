# Read-only deployment verification

Run `npm run verify:deployment` with private `BASE_RPC_URL` and `ZYNETH_EXECUTION_CONFIG` settings. Optionally supply `ZYNETH_RESEARCH_FILE` to evaluate current evidence coverage as well. The script only reads RPC state and local reviewed configuration; it does not deploy contracts, create wallets, send transactions, approve tokens or call a paid model. Reports are runtime data and should remain outside this repository.

This command checks the deployment-specific configuration, unlike `verify:base`, which checks the separate external DEX manifest. Production verification requires native Base USDC and the approved USDC fee recipient. Its output is JSON, with no RPC URL, credentials, private file paths or research contents. An invalid or unavailable runtime produces a generic failed report and nonzero exit status.

## Checks and report scope

- Base chain ID, recent head, canonical verification block and bounded block lag.
- Registry/factory bytecode pins, factory-to-registry and registry-to-USDC bindings, immutable fee recipient and six-decimal settlement.
- Catalog token code, decimals and registered category/risk/enabled state. Unregistered route intermediates are identified separately.
- Configured adapter/router/factory/quoter/manager/Permit2 bytecode pins; active route bindings and approved pool IDs/keys through the execution boundary.
- Buy and sell route coverage for enabled registered assets, and whether available classifications can express both agreed product styles. These checks do not select a user's basket.
- Fresh evidence coverage by product style when a research snapshot is supplied.
- Current pause status and registry owner/pending owner. Reporting an address does not verify multisig ownership or signer policy.

`status:"configuration_verified"` means the configuration reads and bindings passed at the reported block. `tradingConfigurationAvailable` is false when execution is paused, an enabled asset lacks a buy/sell route, either product style cannot be expressed, or supplied research cannot support those styles with fresh evidence. The CLI exits nonzero in those cases. If no research snapshot is supplied, its status is explicitly `not_checked`.

The report always contains `releaseApproved:false`. It does not establish independent fair value, economic safety, full-size liquidity, hook compatibility, audit completion, live identity/model readiness, Gateway funding or production operational readiness. Routing coverage is not a quote or fill guarantee. Existing per-transaction simulation and output checks remain mandatory. Disabled existing holdings and individual issuer transfer restrictions still need transaction-specific exit verification.

Run this command during deployment review and after configuration changes, retain the report privately, and investigate any failure before enabling trading. Its timestamp and configuration digest bind the report to one configuration and observed chain state; it is not a permanent health certificate. Runtime services retain their existing per-request checks. No live Zyneth deployment configuration is included in the repository, and no production verification pass is claimed without one.
