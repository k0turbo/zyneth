# Exact-token market references

Zyneth supports 24/7 trading through reviewed Aerodrome and Uniswap routes, without an exchange-hours or weekday cutoff. Actual fills still depend on liquidity, token/pool permissions, simulation, user agreement and owner signature.

This layer adds read-only provider observations to market snapshots and a private API. It does **not** implement an execution-price guard or approve a trade. Numeric deviation, freshness, route-impact and sequencer-recovery limits remain unconfigured pending product approval.

## Sources

| Source | Behavior |
| --- | --- |
| Chainlink Data Feeds | Pins proxy/aggregator bytecode and binding at the scoped Base block; checks exact description, decimals, positive answer and valid publication timestamps. Reports precise price, round ID, publication age and source coverage. |
| CoinGecko Onchain API | Queries exact Base token addresses through a fixed provider host. Reports available token prices, selected-pool reserve/volume data and explicitly missing metrics. |

Identity is chain ID plus contract address and its reviewed catalog ID. There is no ticker search, automatic symbol matching or automatic substitution between sources. A failed source stays failed even when another observation exists.

Mappings require `priceBasis:"usd_per_token"`. Registered stock mappings must declare `includesB20Multiplier:true`; an underlying share-price feed is not an equivalent token-value feed. A Coinbase token-price feed already includes the multiplier, which must not be applied twice. This declaration requires operator review: the reader does not independently recalculate the issuer multiplier, verify issuer pause, or prove the economic mapping from metadata alone.

Source coverage is explicit (`24_7`, `24_5`, `provider_specific`). A `24_5` feed can be read on Sunday; its age is reported without inventing freshness or imposing a Zyneth schedule. Chainlink `updatedAt` is the onchain publication time, not proof of underlying-input freshness. `freshnessPolicyApplied` is false. Unverifiable/reorged blocks invalidate onchain observations; invalid values or changed bindings produce unavailable results.

CoinGecko selects a pricing pool based on liquidity/activity. That endpoint does not identify the selected pool, so output has `poolAddress:null` and `independence:"not_established"`. It may reflect the execution pool. `fetchedAt` is retrieval time and `lastTradeAt` is a reported trade time, when available. Neither is renamed as a verified price-update time; `priceUpdatedAt` stays null. Reserve/volume data does not prove a particular order can fill safely.

## Private runtime configuration

Set `ZYNETH_MARKET_REFERENCES_FILE` to a reviewed JSON file, loaded at startup and bounded to 64 KiB. Restart after configuration changes. A digest identifies the loaded settings. Unset returns `status:"not_configured"`; a configured invalid file fails initialization. The schema permits no API keys, arbitrary endpoints or numeric financial policy fields.

Illustrative shape; placeholders deliberately require reviewed deployment values:

```json
{
  "version": 1,
  "chainId": 8453,
  "chainlink": [{
    "assetId": "<catalog ID>",
    "tokenAddress": "<exact Base token>",
    "proxy": {"address": "<proxy>", "codeHash": "<reviewed runtime hash>"},
    "aggregator": {"address": "<aggregator>", "codeHash": "<reviewed runtime hash>"},
    "expectedDescription": "<exact description>",
    "expectedDecimals": 8,
    "priceBasis": "usd_per_token",
    "marketCoverage": "24_5",
    "includesB20Multiplier": true
  }],
  "coingecko": {"enabled": false}
}
```

Example decimals/coverage are not prescribed settings; match the actual source. Up to 64 unique feed mappings are allowed, each matching the catalog's exact token address. Aggregator changes require renewed configuration review.

When explicitly enabling CoinGecko, set `COINGECKO_API_KEY` through server secret storage. This uses the Pro Onchain endpoint; entitlement must be verified separately. No subscription is provisioned or purchased. Queries send token addresses only, without user wallets, identities or chat. Keys never enter model context, frontend output, configuration JSON or Git.

HTTP requests reject redirects, time out after 12 seconds and limit response bytes to 256 KiB. Inactive-source expansion is not requested. Raw provider errors/metadata are excluded. There is no cross-request observation cache, automatic retry or fallback. These are transport bounds, not financial freshness settings.

## Agent and application API

`get_market_snapshot` retains its DEX quotes and adds separate `references` observations, deduplicating token IDs and including settlement USDC. These observations cannot establish a policy pass when `executionProtection:"not_evaluated"`.

`GET /api/conversations/:id/market-references?assetIds=USDC,WETH` requires the login cookie and an owned ready conversation. It accepts one to eight exact catalog IDs, returns private `no-store` responses, and rechecks session/intent after asynchronous work. Other accounts get 404; unauthenticated callers get 401. Existing work-pool bounds apply, plus twenty reads per minute per profile. Reads do not consume an included AI message or submit a model prompt.

Public `capabilities.marketReferences` reports configuration presence, not provider health. Presentation belongs in `zyneth-fronted`; no frontend source is added here.

## Remaining execution protection

Hard blocking is the intended response to unacceptable execution prices, but numeric policy and source-selection rules remain pending approval. This phase does not activate the draft limits, infer CoinGecko fallback, compare execution prices against references, or change signed calldata. Existing fee, amount, nonce, expiry, simulation and signature checks remain.

Chainlink Data Streams acquisition/verification, verified 24/7 coverage for each supported equity, issuer multiplier/pause verification, source independence and execution-policy enforcement remain work before declaring price protection active. No live credentials, feed mappings, token coverage or Mainnet deployment are validated by offline fixtures.

Tests cover exact mapping, precision, metadata/binding changes, old/invalid/future data, source failure separation, reorgs, response bounds, private API ownership, no AI-message charge and actual mock-feed RPC reads on an isolated EVM. Compiled-agent checks retain Opus 5.5 and exactly five tools.

Sources: [Chainlink B20 methodology](https://docs.chain.link/data-feeds/tokenized-equity-feeds/coinbase), [Data Feeds API](https://docs.chain.link/data-feeds/price-feeds/api-reference), [CoinGecko Onchain prices](https://docs.coingecko.com/reference/onchain-simple-price).
