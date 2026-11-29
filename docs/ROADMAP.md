# Delivery roadmap

| Stage | Deliverable | Status / completion gate |
| --- | --- | --- |
| 1. Portfolio contracts | Individual owner vaults, 3 crypto + 2 stocks, Safe/Volatile registry policy, atomic swaps/rebalances and withdrawals | Implemented and tested; deployment and independent audit remain pending. |
| 2. Execution preparation | Curated DEX quotes, exact approvals, complete-plan simulation, fees, minimum outputs, nonce and expiry | Implemented private service; production catalog, economic protections, and operational review remain pending. |
| 3. Thesis agent | Claude Opus 5.5 for every prompt, scoped private sessions, reviewed evidence and live RPC tools, validated proposals and execution bridge | Implemented and tested offline; credentialed model evaluation, reviewed research feed and operational storage remain release gates. No signing authority. |
| 4a. Social accounts and profiles | Google/Apple identity verification, automatically created embedded wallet binding, customizable public profiles with private toggle, opaque sessions and website edge verification | Backend implemented and tested offline; Privy configuration and live OAuth verification remain pending. Frontend belongs in the planned separate `zyneth-fronted` repo. |
| 4b. Portfolio application integration | Verified account to vault/session ownership, empty-vault creation reviews, exact approval/execution reviews, live holdings and receipts/reorg handling | Backend implemented with isolated EVM and compiled-agent transport tests; separate frontend signing UX, live provider/model verification and operational rollout remain pending. |
| 4c. User-directed actions | Pre-vault chat, agent-proposed percentages and explicit rebalance orders, exact user agreement, same-chat intent revisions and output floors | Implemented and tested offline; no preset investment strategy. Live agent quality evaluation and independent economic data safeguards remain pending. |
| 5. Release hardening | Independent contract/backend review, deeper fuzzing, price/liquidity safeguards, multisig administration, monitoring, secrets, incident procedures | Required before a limited Base Mainnet rollout with reviewed assets and pools. |

Mainnet deployment and real-fund transactions are separate release actions. Ordinary wallet signatures authorize each execution in the first release. Account abstraction, sponsorship, and explicitly scoped autonomous session keys are later extensions requiring their own implementation and review.
