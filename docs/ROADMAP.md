# Delivery roadmap

| Stage | Deliverable | Status / completion gate |
| --- | --- | --- |
| 1. Portfolio contracts | Individual owner vaults, 3 crypto + 2 stocks, Safe/Volatile registry policy, atomic swaps/rebalances and withdrawals | Implemented and tested; deployment and independent audit remain pending. |
| 2. Execution preparation | Curated DEX quotes, exact approvals, complete-plan simulation, fees, minimum outputs, nonce and expiry | Implemented private service; production catalog, economic protections, and operational review remain pending. |
| 3. Thesis agent | Grounded market/catalog tools, structured five-asset proposals, persistent conversations and evaluation suite | Next implementation stage. Proposed primary model: GPT-6.2 Sol; no signing authority. |
| 4. Application and wallet flow | Wallet authentication, transaction review, approval/execution UX, portfolio accounting, receipts/reorg handling and website access controls | Integrate after the agent proposal and execution boundaries pass evaluation. |
| 5. Release hardening | Independent contract/backend review, deeper fuzzing, price/liquidity safeguards, multisig administration, monitoring, secrets, incident procedures | Required before a limited Base Mainnet rollout with reviewed assets and pools. |

Mainnet deployment and real-fund transactions are separate release actions. Ordinary wallet signatures authorize each execution in the first release. Account abstraction, sponsorship, and explicitly scoped autonomous session keys are later extensions requiring their own implementation and review.
