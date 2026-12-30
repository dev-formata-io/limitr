# Events and notifications

The engine reports every state change as an event. Each event is delivered, in order, to:

1. **Policy notifications** (meter and cap events only): every object in `policy.notifications` whose
   `matches(type, event)` returns true. Its `fire` runs (`fire(event)`, `fire(name, event)`, or `fire()`; async is
   fine). With no `fire`, the event is sent again under the notification's name. With `apply: '<rule>'`, it also
   puts the event's customer on that rule for the rule's `duration`.
2. **Stof functions whose attributes include the event name**, anywhere in the document:
   `#[meter-overage] fn bill(event: obj) { ... }` (one parameter, or none).
3. **The host app**, through the `App` library's `event_handler(name, json)` when the SDK registers it. Objects
   arrive as JSON, and the SDKs give handlers them parsed: `limitr.addHandler(...)` in TypeScript (a plain object)
   and `add_handler(...)` in Python (a dict).

Numbers in event payloads are rounded to 1e-9. Event objects are temporary: the engine drops them after delivery,
so a handler that keeps data must copy what it needs (Ex. `copy(event.meter)` moved somewhere, or plain values).

## Meter events (from allow, increment, decrement, settle)

`allow` fires at most one of `meter-changed`, `meter-overage`, `meter-limit`, or `meter-governed` per call, plus
`meter-reset` when the call started a new period. A call denied by a cap fires `cap-limit` instead (caps are
checked before anything is metered). Calls with `event = false` fire nothing, and neither do calls on unknown
customers or entitlements.

| Event | When |
|---|---|
| `meter-changed` | The meter moved (or overhead was recorded with no units), with no uncovered overage. |
| `meter-overage` | A soft limit (or `force`) went past the limit and grants didn't cover all of it. Bill `overage`. |
| `meter-limit` | The call was denied by the limit (hard limit, no grant coverage). |
| `meter-governed` | The call was denied by the governor (rate). |
| `meter-reset` | The call started a new period (fires with the call's own event). |

Payload of `meter-changed` and `meter-overage`:

```stof
{
    meter: {
        old: 120            // value before the call (before the reset, on a reset)
        value: 170          // value after the call
        limit: 1000         // the limit (credit units)
        diff: 50            // this call's value
        overhead: 0.0021    // provider overhead this period (runes)
        overhead_diff: 0.0004 // this call's overhead (runes)
        price_diff: 0.001   // this call's worth at list price (runes): billable units past the limit, priced
                            // from the customer's tier position, before grants (null: the credit has no price)
    }
    customer: { ... }       // the customer whose meter moved (the scope owner for scoped entitlements)
    entitlement: 'chat'
    plan: 'pro'
    credit: { ... }         // the Credit
    remaining: 830          // limit - value
    event_data: { ... }     // what the caller passed as `event`, or null
    overage: 20             // meter-overage: units past the limit not covered by grants (credit units)
    grant_value_applied: 30 // when grants covered some or all of the overage (credit units)
    overage_price: 0.0004 // meter-overage: what to bill for `overage` (runes), priced after the grant coverage
}
```

`price_diff` minus `overhead_diff` is the call's margin. Sum `price_diff` for a period's billable worth. A
decrement has a negative `price_diff` (refunded from where the customer was on the tiers). Prices are only
computed when a call sends events.

`meter-limit` payload: `meter: { value, limit, invalid, diff, overhead, overhead_diff, price_diff }` (value is unchanged,
`invalid` is what it would have been), `customer`, `entitlement`, `plan`, `credit`, `invalid_value`, `overage`,
`event_data`.

`meter-governed` payload: `meter: { value, limit, overhead }`, `customer`, `entitlement`, `plan`, `credit`,
`event_data`, and `governor: { tokens, capacity, requested }`.

## Cap events

| Event | Payload |
|---|---|
| `cap-limit` | `customer` (cap holder; the caller for call-scoped caps), `caller`, `entitlement`, `plan`, `credit`, `cap`, `event_data`, `meter: { value, limit, diff, overhead, overhead_diff, price_diff }`. A cap denied the call; nothing changed. |
| `cap-threshold-crossed` | `customer` (cap holder), `caller`, `entitlement`, `cap`. Fires once when `meter_value` reaches `value`. |
| `customer-cap-added` | `customer`, `cap` |
| `customer-cap-reset` | `customer`, `cap` |
| `customer-cap-removed` | `customer`, `id` |

When a call moves a cap held by another customer (a shared cap up the refs chain, or the caller's own cap on a
scoped entitlement), that holder also gets a `customer-set`.

## Customer and plan events

| Event | Payload | From |
|---|---|---|
| `customer-set` | the Customer | create, set, plan change, refs, overrides, gives and takes, rules, alt IDs, caps, included topups |
| `customer-removed` | the Customer | `delete_customer` |
| `customer-plan-changed` | `previous_plan`, `new_plan`, `customer` | `set_customer_plan` |
| `customer-topup-granted` | `customer`, `topup_name`, `plan_name`, `topup` | `apply_customer_topup` |
| `customer-entitlement-given` | `customer`, `entitlement`, `plan` (whose definition), `expires_on` | `give_entitlement` |
| `customer-entitlement-taken` | `customer`, `entitlement`, `expires_on` | `take_entitlement` |
| `customer-entitlement-restored` | `customer`, `entitlement` | `restore_entitlement` |
| `customer-rules-set` | `customer`, `rules` (now), `previous` | any change to which rules the customer has |
| `customer-rule-started` | `customer`, `rule`, `ends` (ms, or null), `reason` | a rule starts for the customer |
| `customer-rule-ended` | `customer`, `rule`, `why` (`expired` or `removed`), `reason` (it was applied with) | a rule ends. An expired one ends at the customer's next call or read (it stops applying on time either way) |
| `plan-set` | the Plan | `set_plan` |
| `plan-removed` | the Plan | `delete_plan` |
| `exchange-pair-set` | `name`, `value`, `currency`, `previous_value`, `previous_currency` (null for a new pair) | `set_exchange_pair` |
| `exchange-pair-removed` | `name`, `value`, `currency` (the rate it had) | `remove_exchange_pair` |

## Feature events

| Event | Payload | From |
|---|---|---|
| `feature-checked` | `customer` (the one the entitlement belongs to for the call), `caller`, `entitlement`, `enabled` (bool), `plan` (the caller's), `event_data` | `check`, `allow`, and `features`, for entitlements with `track: true`. Also reaches policy notifications. |

`internal-*` events (`internal-self-updated`, `internal-customer-updated`, `internal-customer-invoices-updated`)
come from the Cloud sync helpers. `internal-customer-updated` carries the customer (as JSON) each time Cloud sends one
the engine holds (loaded, or changed in Cloud), after the engine has the new copy: an app re-renders a customer's plan
or usage from it.

## Router events

| Event | Payload | From |
|---|---|---|
| `router-call` | `customer`, `vendor`, `feature`, `provider`, `model`, `input` (counted), `exact`, `usage` (tokens by kind), `cost` (USD), `outcome` (`ok`, `refused`, `error`, `cancelled`), `ms`, `error` (`kind`, `message`) when it failed, and the bill: `bills` (each entitlement it metered: `customer`, `entitlement`, `credit`, `mode`, `value`, `cost`, `price`, `overage`, `billed`), `billed` (what it bills in all: overage past what's included, after grants), and `margin` (`billed` less `cost`). `run` when it's part of a `router.run` (or its meta names one). `fell_back_from` and `fell_back_because` (`off`, `unpriced`, the first tier's refusal, or `limit`) when `models` moved it, and `tags` from its meta. Prompt and answer text (`messages`, `system`, `text`) only with `router.content: true`. | Limitr Router, once per model call when it's over (`references/router.md`). |

## Keyring events

Sent by the SDK (not the policy) when the engine's keyring changes: `keyring-opened` (`names`, the keys now open) and
`keyring-locked` (`names`, `reason`) when keys that were open are locked (Ex. Limitr Cloud revoked the unlock keys).

## Which event to use

- **Bill usage:** `meter-overage` (`overage_price` is what to charge in runes, after grants), or read meters at
  period end for in-plan usage priced by the plan.
- **Sync customer state to your database:** `customer-set`, plus the meter events (their `customer` carries meters).
  Meter events do not also send `customer-set` for the meter owner.
- **Upsell or warn:** a notification on `meter-changed` with a `remaining` threshold, or an `observe_only` cap
  (its `value` is the threshold) and `cap-threshold-crossed`.
- **Rate-limit telemetry:** `meter-governed`, `meter-limit`, and `cap-limit`.
- **Measure a rollout or experiment:** `feature-checked` (who was checked, and whether the feature was on), joined
  with the meter events for what they did next.
- **Audit custom deals:** `customer-entitlement-given`, `-taken`, and `-restored`.
- **Cost and margin per call:** `meter.overhead_diff` and `meter.price_diff` on every meter event.
- **Model calls (cost, tokens, latency, outcome):** `router-call`.
