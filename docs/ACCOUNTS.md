# Social accounts and portfolio profiles

The backend and contracts live in `k0turbo/zyneth`. All frontend source belongs in the separate planned `k0turbo/zyneth-fronted` repository. This repository contains no frontend bundle or UI source.

## Implemented boundary

The application API verifies Privy access tokens, fetches the authoritative Privy user record, and binds one Zyneth profile to the primary automatically created Ethereum embedded wallet. Only accounts linked to Google or Apple are accepted. External, imported, delegated, or server-only wallets cannot establish a profile. Requests cannot supply an owner or wallet address.

Profiles start public with a random username and matching display name. Google/Apple names, emails and provider identifiers never enter public responses. Users can edit their username, display name, bio, color and visibility. Public responses have an explicit field allowlist. Private profiles return 404 at their current and historical usernames and disappear from the directory immediately. Previous usernames remain reserved against impersonation. Public responses use `Cache-Control: no-store`; clients must recheck visibility rather than retain public snapshots indefinitely.

The SQLite database stores profile ownership and hashed application sessions. Optional [portfolio integration](PORTFOLIO_API.md) also stores private session mappings, validated proposals, transaction reviews and receipt tracking. Full research transcripts remain in the private agent runtime. The service never signs, broadcasts or exposes wallet keys. Without the explicitly configured integration, trading capabilities remain disabled; funding remains disabled in this release.

## Runtime

Requires Node.js >=24.15.0, npm and persistent local storage. Install with `npm ci --ignore-scripts`, verify with `npm run check`, then start with `npm run start:app`.

Required production environment:

| Variable | Purpose |
| --- | --- |
| `APP_ORIGIN` | Public HTTPS frontend origin, without a trailing slash |
| `PRIVY_APP_ID` | Privy application ID; safe for the frontend |
| `PRIVY_APP_SECRET` | Server secret, application service only |
| `PRIVY_APP_CLIENT_ID` | Expected access-token client claim; defaults to `root` |
| `ZYNETH_GEO_SECRET` | At least 32 random bytes shared with the trusted website edge |
| `ZYNETH_APP_DB` | Persistent database path; defaults to `data/zyneth.sqlite` |
| `APP_PORT` | Loopback listening port, default 3000 |

Run this service behind the frontend's same-origin `/api/*` reverse proxy. A separate source repository does not require a separate browser origin. Preserve the public Origin header. The API has no cross-origin credential allowance and refuses mutations from another origin. Keep the agent service separate; do not give it the Privy application secret.

SQLite uses WAL, foreign keys and bounded lock waits. Deploy one application instance with a persistent volume; back up the database using SQLite's online backup facilities. Stateless or multi-replica hosting requires a reviewed shared database adapter first. Database files, secrets and build outputs are ignored by Git.

For local API development only, `node backend/app/start.mjs --preview` permits loopback requests and uses an in-memory database. Missing Privy credentials leave authentication unavailable. There are no seeded users or simulated login endpoints. Preview cannot run with `NODE_ENV=production`.

## Google/Apple and embedded wallet setup

Create a Privy project, enable only Google and Apple login in its dashboard, register the exact frontend origins/callbacks, and configure the Google OAuth and Apple Sign in service credentials there. Keep provider secrets in Privy/deployment secret storage.

The future React frontend should use Privy's login modal with:

```js
{
  loginMethods: ["google", "apple"],
  embeddedWallets: {ethereum: {createOnLogin: "all-users"}},
  defaultChain: base,
  supportedChains: [base]
}
```

Automatic creation applies to the modal flow; direct whitelabel OAuth hooks require explicit wallet creation instead. Wait for the embedded wallet to finish provisioning, then obtain a fresh Privy access token and POST an empty JSON object to `/api/auth/session` with `Authorization: Bearer <token>`. Never send a client-selected wallet address. Refresh the application session before 15 minutes have elapsed. On logout call both the application logout endpoint and Privy's logout API.

The application cookie is HttpOnly, Secure and SameSite=Strict in HTTPS deployments, with a 15-minute maximum lifetime capped by the provider token expiration. Only its hash is stored. Send the current provider bearer token when logging out as well, so the backend can revoke the provider session even if its application cookie has already expired. Logout revokes all application sessions for the same provider session and prevents re-exchanging its old token. Reauthentication requires a new provider session. Wallet changes require recovery review because vault ownership is immutable.

Provider configuration and credentialed Google/Apple account creation have not yet been tested live. Offline tests exercise the actual Privy SDK's ES256 token verification with generated test keys and an isolated user-API transport.

References: [automatic wallet creation](https://docs.privy.io/basics/react/advanced/automatic-wallet-creation), [access tokens](https://docs.privy.io/authentication/user-authentication/access-tokens), [frontend CSP](https://docs.privy.io/security/implementation-guide/content-security-policy).

## API

All responses are JSON. All writes require the exact configured Origin and JSON request bodies. Errors expose a safe code/message rather than provider details.

| Method and path | Authorization / result |
| --- | --- |
| `GET /health` | Process health only |
| `GET /api/config` | Public app ID/client ID and capability flags |
| `POST /api/auth/session` | Provider bearer token + `{}`; sets opaque cookie and returns own profile |
| `GET /api/session` | Own profile or null |
| `POST /api/auth/logout` | `{}`; revokes cookie's provider session and clears cookie |
| `GET /api/me` | Application cookie; private profile including own wallet address |
| `PATCH /api/me` | Application cookie; complete profile fields below |
| `GET /api/profiles` | Latest 24 public profiles, projected fields only |
| `GET /api/profiles/:handle` | Public profile or 404 |

Profile update shape:

```json
{"handle":"your_view","displayName":"Your View","bio":"What you believe in.","theme":"mint","isPublic":true}
```

Themes: violet, blue, mint, rose, amber. Usernames are 3–24 lowercase letters, numbers or underscores; administrative names are reserved. Display names have at most 40 characters, bios 160. Unknown fields, ownership changes and control characters are rejected.

## Website edge restriction

`edge/geofence-worker.mjs` is an undeployed Cloudflare Worker entrypoint. It uses the platform's country metadata to reject US and unknown locations before proxying. Configure its HTTPS `ZYNETH_ORIGIN` upstream and the same secret as the application service. Bind it to the actual public website hostname before release, including public pages, not just API paths.

The Worker strips supplied Zyneth trust headers, adds country/client IP/timestamp/request ID, and signs the HTTP method and exact path/query with HMAC-SHA256. The origin rejects missing, forged, stale or US assertions. Country headers supplied directly by a browser or an unrelated proxy are not trusted. The 60-second assertion is a transport proof, not a transaction authorization. Isolate the upstream network to the trusted edge as an additional deployment control.

This enforces website access by IP location, not residency. It changes no contract rules. No geofenced production website has been deployed.

## Next integration

The [portfolio API](PORTFOLIO_API.md) connects verified accounts to factory-indexed vault ownership, private agent conversations, exact USDC approvals, freshly simulated transaction reviews, receipt/reorg tracking and visibility-controlled live holdings. Next, implement embedded-wallet signing and the review experience in `zyneth-fronted`, and complete credentialed provider/model verification and release hardening.

The agent remains Claude Opus 5.5 for every prompt and summary, with no signing authority. Initial signing uses the user's embedded EOA; sponsorship and smart accounts require a separate reviewed execution path. Current execution preparation checks that ETH gas is funded. Public profiles do not imply public research chats or pending plans.

