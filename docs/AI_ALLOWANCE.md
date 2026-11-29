# Included AI message allowance

AI access is included: each profile receives 100 messages on account creation and another 100 at each midnight UTC. Unused messages remain available without a carryover cap or expiry. Inactive days accrue too. For example, using 20 of 100 leaves 80; the next daily grant makes 180 available. A carried balance can be used above 100 messages on a later day, subject to short-term request and turn bounds.

The allowance belongs to the authenticated profile across all its conversations. It is a message allowance, not Claude tokens, USDC, purchased credits or a separate subscription. No wallet payment, top-up or token purchase is required to renew it. Zyneth's configured Gateway account pays for provider usage.

## Admission and persistence

The application reserves one message before its single upstream prompt submission. Assistant replies, model tool steps, usage reporting, read-only API requests, creation of an empty conversation and transaction reviews do not reserve extra messages. Multiple model steps and compaction remain provider usage paid by Zyneth, rather than separate customer messages.

SQLite persists the available balance, last accrued UTC day and unique message reservation. Renewal is calculated atomically on access, including missed days; it needs no daily cron job. Duplicate message IDs do not consume allowance twice. Clock rollback cannot add a second grant. New conversations, logout and process restart do not reset the balance. The old lifetime message/conversation record ceilings have been removed; bounded list responses and short-term rate limits remain.

A request rejected before dispatch does not consume a message. A definitively unsent reservation can be released once. An ambiguous upstream timeout retains its one reservation and is never automatically retried, because the prompt may already be running. A response failure or later cancellation does not prove the prompt was unsent. Operators must reconcile uncertain delivery without silently dispatching it again.

At zero balance, a new prompt receives HTTP 429 with `AI_ALLOWANCE_EXHAUSTED` and the next UTC grant time. Existing holdings, user signatures, pending review access and withdrawals are unaffected. After renewal, another prompt can be submitted without purchasing credits. User agreement and onchain signature checks continue to apply independently.

## Frontend API

`GET /api/ai/allowance` requires the application's existing login cookie and returns only that profile's allowance:

```json
{
  "allowance": {
    "included": true,
    "unit": "user_messages",
    "dailyGrant": 100,
    "remainingMessages": 180,
    "carryover": true,
    "renewalTimezone": "UTC",
    "nextGrantAt": "2026-12-01T00:00:00.000Z",
    "asOf": "2026-11-30T12:00:00.000Z"
  }
}
```

Values above are an encoding example. Read the endpoint after message submission, exhaustion and renewal; provider `model_usage` events cannot be converted into a remaining message balance. Public `/api/config` supplies the fixed policy without anyone's private balance. Frontend implementation belongs in `zyneth-fronted`.

## Engineering bounds and migration

The previous lifetime session token/$2 pause is disabled so accumulated usage does not permanently strand a renewing message allowance. Each model call still has a 4096-output-token cap and 60-second timeout; hooks bound each turn to eight model requests, ten tools and a two-minute window checked between calls. New messages are limited to ten per minute; conversation creation to five per minute. These bounds are not a guaranteed dollar ceiling. Provider/Gateway funding, account budgets, alerts and credentialed cost evaluation remain production setup requirements. No live provider spend is performed by the offline tests.

Existing profiles receive an opening grant reduced by their recorded legacy usage for the activation UTC day. Earlier unused allowances are not reconstructed because the previous implementation did not bank them. Startup migration is idempotent and does not refill existing banks. Future grants and unused balances persist normally. Financial credit purchases and subscriptions are absent.
