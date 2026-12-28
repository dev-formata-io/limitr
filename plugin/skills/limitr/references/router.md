# Limitr Router: `policy.router`

Limitr Router puts the model calls an app makes under its policy. The SDK's router (`limitr.router()`, see the SDK
skill) sends every call through the Router module, which finds who the call is for, prices it from the model catalog,
counts its input, and runs the hooks in the policy's `router` section. The module is in `src/router`.

## The section

```stof
Limitr policy: {
    credits: { dollar: { label: 'Dollar' } }
    plans: { starter: { default: true, entitlements: { spend: { limit: { credit: 'dollar', value: 5 } } } } }

    router: {
        customer: null          // who a call is for when nothing names anyone
        feature: null           // the feature, likewise
        unknown: 'refuse'       // a model the catalog doesn't have: 'refuse' it, 'price' it at unknown_prices, or
                                // 'reported': price it at what its provider says it cost (Ex. OpenRouter)
        unknown_prices: null    // USD per million tokens: { input, output, cache_read?, cache_write? }
        content: false          // put the request and answer text on router-call events
        off: null               // models and providers turned off: ['openai', 'anthropic/claude-opus-5-5']
        catalog: null           // catalog entries over the bundled ones (same shape, below)

        // what a call is metered in, and on which entitlements (each: a name, a list, by model, or a function)
        requests: null          // 1 per call
        tokens: null            // its tokens (input_tokens, output_tokens: each kind apart)
        cost: null              // its cost in USD (`budget` is the same field)
        time: null              // how long it took
        parallel: null          // a slot while it runs
        vendor: null            // { plan, and the same fields }: limits across every customer of a provider
        vendor_plan: null       // shorthand for vendor: { plan }

        hold: null              // what a cost entitlement holds: null (the most a call can cost) or a quantile (Ex. 0.95)
        models: null            // model tiers, best first: a call runs on the first it can afford (Model tiers, below)
        overage: 'first'        // with models and a soft limit past what it includes: 'first' or 'last' tier

        fn before(call: obj) -> unknown { ... }   // replaces the default before: a reason (str or {message, retry_after}) refuses the call; null lets it go
        fn after(call: obj) { ... }               // replaces the default after, for a call that worked
        fn error(call: obj) { ... }               // replaces the default error, for a call that failed, was refused, or was stopped
    }
}
```

Every field is optional, and so is the section: with none, every call (of a model the catalog has) is allowed,
priced, and reported.

## Control, billing, or both: one rule

Limitr controls, bills, or both, and four things decide it. Nothing else needs combining:

| Question | Where it's set | Values |
| --- | --- | --- |
| What a call is metered in | The router's fields | `requests` (1 a call), `tokens` (`input_tokens`, `output_tokens`), `cost` (USD), `time` (its duration), `parallel` (slots) |
| What happens at the limit | The limit's `mode` | hard: caps and refuses · soft: never does, bills what's past the included amount · observe: meters only |
| What the customer pays | The credit's `price` | `amount` per unit, or `overhead_mul` (the unit's cost times it: Ex. 1.2) |
| Whose limit | The section's fields, or the `vendor` block | the call's customer (their plan; a `scope: 'org'` entitlement meters on their org) · `vendor.plan`'s vendor customer, across every customer of a provider |

Caps (a customer's spend cap, an org's shared cap) and the governor apply in every mode. Grants and top-ups cover
usage first: past a soft limit, only what they don't cover is billed; on a hard limit of 0, they're prepaid credits.

Limits that only control (rate limits) take a credit with no cost and no price, so a call's cost is counted once, on
the entitlement that bills it: two costed credits on the same tokens would each record the call's cost, and a margin
report would count it twice. A soft limit in `usd` (or any currency) with no `price` of its own bills at exactly what
it cost you; give it a price (`overhead_mul`) to charge more.

```stof
credits: {
    call: { label: 'Call' }
    tok: { label: 'Token' }                                                       // control only: no cost
    token: { label: 'Token', catalog: 'tokens', price: { overhead_mul: 1.2 } }   // they pay your cost plus 20%
}
plans: {
    pro: { default: true, entitlements: {
        rpm: { limit: { credit: 'call', value: 30, resets: true, reset_inc: 1min } }               // hard: control
        tpm: { limit: { credit: 'tok', value: 100000, resets: true, reset_inc: 1min } }            // hard: control
        tokens: { limit: { credit: 'token', mode: 'soft', value: 1000000, resets: true, reset_sch: 'monthly' } }  // soft: 1M included, then billed
    } }
    anthropic: { entitlements: {
        provider_spend: { limit: { credit: 'usd', value: 5000, resets: true, reset_sch: 'monthly' } }   // your provider cost, capped
    } }
}
router: {
    requests: 'rpm'
    tokens: ['tpm', 'tokens']
    vendor: { plan: 'anthropic', cost: 'provider_spend' }
}
```

Each call's `router-call` event carries its bill: `bills` (each entitlement's line: `customer`, `entitlement`,
`credit`, `mode`, `value`, `cost`, `price`, `overage`, `billed`), `billed` (what it bills in all: overage past what's
included, after grants), and `margin` (billed less the call's cost). A call within what's included bills 0.

## The default hooks

Most policies need a request limit, a cap on calls at once, a cost limit, or some of them, so the router has them
built in: name the entitlements and write no hooks.

```stof
plans: { free: { default: true, entitlements: {
    calls: { limit: { credit: 'request', value: 60, resets: true, reset_inc: 1min } }
    concurrent: { limit: { credit: 'call', value: 5 } }
    spend: { limit: { credit: 'usd', value: 5, resets: true, reset_sch: 'monthly' } }
} } }
router: { requests: 'calls', parallel: 'concurrent', cost: 'spend' }
```

Each step follows its entitlement's limit mode, as the engine does:

- **Hard** (the default) controls: a call is capped at what's left and refused past it (as below).
- **Soft** bills: the limit is what's included, and a call is never capped or refused by it. What it uses past
  the limit is overage, priced by the credit (`meter-overage`'s `overage_price`, after grants), and its cost follows
  the model with a `catalog` credit. With `models`, the included amount picks the tier while it covers one (see
  Model tiers). Ex. pay as you go: a soft limit of 0.
- **Observe** meters: a call is never capped or refused, and what it uses is recorded.
- **Caps** (a customer's spend cap, an overhead cap, an org's shared cap) and the governor still apply in every mode:
  a call is trimmed to what they allow, or refused when nothing fits (`'out of tokens: held back by a cap or the
  governor'`).
- **Lists:** a field naming several entitlements meters on each, each by its own mode (Ex. `tokens: ['tpm',
  'monthly']`: a hard per-minute rate trims, a soft monthly allowance bills). A refusal gives back what the ones
  before it took.
- **`time`:** after a call that was sent (it worked, failed, or was stopped), how long it took goes on each entitlement, in its credit's `stof_units` (Ex.
  's', 'min', 'hr'; seconds without). It can't size a call before it runs, so a hard limit refuses only once nothing
  is left (`'out of time'`); the call that ran is always metered in full.
- **`vendor`:** `{ plan, requests, tokens, input_tokens, output_tokens, cost, time, parallel }`. Each provider gets a
  vendor customer on `plan` ('vendor:<provider>'), and the block's fields meter on it, for every customer's call:
  limits across everyone (Ex. your monthly spend with Anthropic). The section's fields meter on the call's customer
  only, and the block's on the vendor only: nothing is matched by name. Every name is checked against its plan when
  the policy loads.

- **`requests`:** each call holds one before it's sent, counted (and billed) once it's sent: a refused call counts and
  bills nothing; one that was sent and failed still counts. Past the limit: `'too many requests'` (see Refusals that
  reset, below), else `'out of requests'`.
- **`parallel`:** each call holds one slot of the entitlement while it runs (a stream until it ends or closes) and
  gives it back after, worked or not; nothing is metered. With none free, the call is refused as a rate limit
  (`{message: 'too many calls at once', retry_after: 1, kind: 'rate_limit'}`, a 429 the SDK retries). A governor on
  the entitlement spends a token per slot and gets it back with the slot. A slot is a hold, so it expires after the
  policy's `hold_ttl` (10 minutes by default) if a call never ends; raise it for longer calls.
- **`tokens`, `input_tokens`, `output_tokens`:** an entitlement in tokens (any credit; one with `catalog: 'tokens'`
  makes its overhead follow each model's prices). Before the call, the output is capped at what's left (after the
  input, for `tokens`) and room is held; after, the hold settles at the tokens used (cache reads and writes count as
  input). An input bigger than what's left is refused. Past the limit: `'too many tokens'` (see Refusals that reset),
  else `'out of tokens'`.
- **`cost`** (or `budget`, the same field): any entitlement whose credit converts from USD through the exchange (`usd`, or a credit with an
  exchange pair). Before the call, its output is capped at what's left (`call.cap(call.tokens_for(...))`) and room
  is held (`reserve`); when none fits, `'spending too fast'` (see Refusals that reset), else `'out of budget'`. After, the hold settles at what the call cost
  (`settle`, which also teaches the entitlement's estimate); a call that fails gives the room back. An entitlement
  with no limit is a gate only (nothing capped, held, or metered).
- **`hold`:** null holds the most a call can cost, so even calls running at once never go over. A quantile (Ex.
  `0.95`) holds the entitlement's predicted cost for the call (`estimate`) once it has learned one: less is held,
  and the cap still keeps each call within what's left, but calls running at once can go past it. Set
  `estimate_basis: 'input'` on the entitlement to predict by the call's input tokens, and `estimate_segment: 'model'`
  for each model apart.
- **Refusals that reset:** a used-up limit that resets within a minute (`<Router>.RETRY_WINDOW`) is refused as a rate
  limit (`{message, retry_after, kind: 'rate_limit'}`: a 429 with `retry-after`, which a provider's SDK waits out and
  retries on its own). One that resets later (Ex. hourly, monthly) is a permission error (a 403) with its quota
  message (`'out of requests'`, `'out of tokens'`, `'out of budget'`) and `retry_after`, so the app decides whether to
  wait; one that never resets is that 403 without `retry_after`. (`<Router>.period_refusal(call, entitlement,
  message, quota)` gives these.) Two 403s never carry `retry_after`, since waiting for the entitlement's reset
  wouldn't help: a call whose input alone is more than a resetting limit's whole amount (`the call's input (N tokens)
  is more than the 'tpm' limit allows`, or `the call's input costs more than the 'spend' limit allows`), and a call
  the entitlement had room for that a customer's cap or the governor held back (`out of tokens: held back by a cap or
  the governor`, `out of budget: ...`).
- **Order:** every step runs on the model (and provider) the call will run on, so with `models` each tier is checked
  whole (below): requests, time, parallel calls, the meta's `max_cost`, tokens, then cost (cheap refusals first). A
  later refusal gives back what earlier steps took (the request, the slot, the tokens), so only calls that were sent
  are counted. A by-model field names its entitlement for the tier being checked, and the `vendor` block's meter on
  that tier's provider.
- **Trimmed to fit:** when something tighter than the entitlement leaves less room (a customer's cap, a shared or
  overhead cap, the governor), the tokens and cost steps cap the call's output at what fits instead of refusing it,
  using the engine's `fit` (the most of a value that `check` allows); a call whose input alone doesn't fit is refused.
- **Which entitlement:** a name; an object of names by model (`{ 'anthropic/claude-opus*': 'opus_spend', '*':
  'spend' }`: 'provider/model' or 'model', a trailing `*` matches a prefix, `*` anything else); or a function of the
  call as a lambda (`(call: obj): str => call.feature == 'pro' ? 'pro_spend' : 'spend'`). Not a `fn` named like the
  field: the field's default would hide it. Named entitlements must be in one of the policy's plans; a customer whose
  plan lacks one is refused, saying so (`the customer has no 'spend'`).

**Overriding:** the defaults are functions on the router, like a `#[type]`'s. Define one of the same name in the
section and it runs instead, while the rest still run: `limit_requests(call)`, `limit_time(call)`,
`hold_parallel(call)`, `hold_tokens(call)` and `hold_budget(call)` (the cost step; each returns null or a refusal),
`choose_model(call)`, `tiers_for(call)`, `use_model(call, model, max_tokens)`, `hold_spend(call)` and `limit_cost(call)`
(see Model tiers and Request meta), `give_back_requests(call)`, `settle_requests(call)`, `release_parallel(call)`, `meter_time(call)`,
`settle_tokens(call)`, `release_tokens(call)`, `settle_budget(call)`, `release_budget(call)`. Define `before`, `after`
or `error` to replace a whole hook (its steps then don't run unless it calls them, Ex. `self.hold_budget(call)`).
`self.targets(call, field)` is who a field meters on, and which entitlements (`[[customer, entitlement], ...]`, the
vendor's after the customer's). The steps keep what they took in `call.data`, one entry per entitlement:
`requests`, `parallel` and `budget` (`[customer, entitlement, hold]`), `token_holds`
(`[field, entitlement, hold, customer]`).

**Metering tokens by hand:** `self.call_context(call)` is what the steps give the engine with a call's usage: its
token counts, model, provider, feature, and the model's `prices` from the catalog. Pass it to `allow` or `settle` and
a credit with `catalog` takes its overhead from those prices (see the policy reference), so margin follows the model:

```stof
credits: { token: { label: 'Token', catalog: 'tokens' } }
router: {
    fn after(call: obj) {
        const usage = call.usage;
        call.policy.allow(call.customer, 'tokens', usage.get('input') + usage.get('output'), self.call_context(call));
    }
}
``` `before` is always followed by `after` or `error`, so a hold made in `before` can always be
settled or released. A refusal from `before` reaches the caller as the AI package's `denied` error (through a
provider's SDK, the provider's 403). A refusal can say when to try again: return `{message, retry_after}` (seconds),
and `retry_after` is on the `denied` error and a `retry-after` header on the 403 (the SDK's error carries it). SDKs
don't retry a 403 on their own, so the app decides whether to wait (Ex. a budget that resets next month). Add
`kind: 'rate_limit'` and the SDK gets the provider's rate limit error instead (a 429 with `retry-after`), which SDKs
retry on their own once the wait is over (Ex. a per-minute limit). The error is `denied` either way.

**Who a call is for:** the call's meta `customer` (from the SDK: a call's own options or the `x-limitr-customer`
header), then the request's own metadata (Anthropic's `metadata.user_id`, OpenAI's `user`), then `router.customer`,
then the `default` customer. The feature is the meta `feature` (the `x-limitr-feature` header), then
`router.feature`. The `default` customer is made on the policy's default plan the first time a call needs it (with no
plans it isn't made, and calls are still reported for `default`), so an empty policy reports every call with no setup.
Any other customer must exist, as for any engine call; hooks that call the engine on an unknown customer get its usual
denial.

The engine loads and checks the section with the module (`#[limitr_valid]`, `#[limitr_policy_updated]`), so a policy
published by Limitr Cloud with a changed `router` takes effect on the next call, and keeps the providers the SDK set.
A call already open (Ex. a stream) finishes under the hooks it started with.

## Model tiers (`models`)

`models` lists models best first, as 'provider/model'. A call to one of them runs on the first, from its own model
down, that its entitlements can afford, so the tokens and cost limits and caps a policy already has become the
routing: a customer runs on the best model they have room for, and moves down a tier instead of being refused.

```stof
plans: { free: { default: true, entitlements: {
    opus_spend: { limit: { credit: 'usd', value: 1, resets: true, reset_sch: 'monthly' } }
    spend: { limit: { credit: 'usd', value: 5, resets: true, reset_sch: 'monthly' } }
} } }
router: {
    models: ['anthropic/claude-opus-5-5', 'anthropic/claude-sonnet-5-5', 'anthropic/claude-haiku-5-5']
    cost: { 'anthropic/claude-opus*': 'opus_spend', '*': 'spend' }
}
```

- **First fit, whole first:** each tier from the call's model down is priced at its own catalog prices, its input
  counted for its own vocabulary, and checked with the tokens and cost steps. A tier fits when it can give the call
  the whole `max_tokens` it asked for. When no tier can, the call runs trimmed on the first tier that fits at all
  (the output capped at what's left, as without tiers). A call with no `max_tokens` fits wherever it fits at all, so
  it stays on its own model, trimmed. When nothing fits, it's refused as the first tier, with the first tier's reason.
- **Soft limits:** a tier fits a soft `tokens` or `cost` limit only while what's left of its included amount covers
  the whole call (never trimmed to it). When it covers no tier, the call runs past it, billed as overage, on the first
  tier the hard limits allow (`overage: 'first'`, the default: the model it asked for, when they allow it) or the last
  (`overage: 'last'`, usually the cheapest). Ex. a soft $10: Opus while the $10 covers it, Sonnet once only Sonnet fits
  what's left, then Opus again, billed.
- **Which calls:** a call whose model isn't in the list is left alone (Ex. a model only some customers may ask for).
  The tiers start at the call's own model, so a call asking for Sonnet never moves up to Opus. `models` can also be
  a lambda returning the list for a call (`(call: obj): list => call.input < 2000 ? [...] : [...]`): its list applies
  from the call's model when it's in it, else from its start (so a function routes every call).
- **Per entitlement (model fallbacks):** an entitlement can carry its own `models`; a call whose feature (meta
  `feature`, else the router's `feature`) is that entitlement, for a customer who has it, runs on that list instead
  of the router's. A call asking for a model it lists starts there; any other model starts at its first, so a free
  plan's chat stays on cheaper models whatever it asks for (Ex. `chat: { models: ['anthropic/claude-sonnet-5-5',
  'anthropic/claude-haiku-5-5'] }` on free, none on pro). Its error fallback follows the same list.
- **Per tier limits:** the tokens and cost fields take entitlements by model (above), so each tier can have its own
  budget, rate, or cap. A tier the catalog can't price (with `unknown: 'refuse'`) is skipped.
- **Error fallback:** the models after the call's are also its `fallback` when its provider keeps failing (after its
  retries; see Provider errors), for `router.chat`, `router.stream`, and calls through a provider's SDK (through
  `forward_options`). A request's own `fallback` wins.
- **Opting out:** a request's meta `fallback: false` keeps the call on its own model (trimmed to fit, or refused),
  and gives it no error fallback.
- **Through a provider's SDK:** a tier on the provider the SDK sent the call to runs there (the same host and key: a
  proxy stays the proxy); a tier on another provider is sent to that provider with the router's key for it, and the
  answer comes back in the SDK's format.
- **Reported:** the call is priced, held, settled, and reported as the model it ran on; `call.fell_back_from` (and the
  event's `fell_back_from`) is the 'provider/model' it asked for, when it moved, and `fell_back_because` says why:
  `off` (turned off, below), `unpriced` (the catalog can't price it), or the first refusal of a tier before it (Ex.
  its budget), else `limit`.
- **Turned off (`off`):** a kill switch for an outage or a bad model. `off: ['openai']` turns off a whole provider,
  `off: ['anthropic/claude-opus-5-5']` one model. A call asking for one runs on the next model in its `models` that's
  on (`fell_back_because: 'off'`), and is refused when there's none (or it isn't in a `models` list). An error never
  falls back to a model that's off. It's a policy field, so it changes live with the policy (Limitr Cloud pushes it).
- **Building on it:** `choose_model(call)` runs the passes; it calls `tiers_for(call)` (the list for the call, or
  null when it isn't routed), `use_model(call, model, max_tokens)` (moves the call to a model: the request's model and
  `max_tokens`, the catalog entry, the vendor, the input count) and `hold_spend(call)` (tokens then budget, giving the
  tokens back when the budget refuses). `call.data.whole` is true during the whole pass, and `trim(call, tokens)`
  refuses to trim then. Override any of them in the section (Ex. `tiers_for` to read the tiers from a customer's
  plan, or `choose_model` to pick by latency), and the rest still run. `fallback_after(model, came)` and
  `on_provider(came, tier)` give the error fallback and where a tier runs.

## Request meta

A request can bound itself further, never loosen the policy: `router.chat(request, { meta })` (`meta=` in Python),
or through a provider's SDK the `x-limitr-meta` header, a JSON object (per client with `defaultHeaders` /
`default_headers`, or per request with the SDK's own header option).

```ts
const client = new Anthropic({ fetch: router.fetch, defaultHeaders: {
    'x-limitr-customer': 'acme',
    'x-limitr-meta': JSON.stringify({ max_cost: 0.02, tags: ['search'] }),
} });
```

- **`max_cost`** (USD): the most this call may cost. Its output is capped so it costs no more on the model it runs on;
  a call whose input alone costs more is refused (`the call costs more than its max_cost ($0.02)`, a 403). With
  `models`, a tier that can't give the call its whole `max_tokens` within it is passed over, so a max_cost can move a
  call to a cheaper tier. It's checked first on each tier (`limit_cost(call)`, in `hold_spend`), and applies with no
  other limits in the policy.
- **`fallback: false`:** the call stays on its own model (no tiers, no error fallback).
- **`tags`** (strings): put on the call (`call.tags`) and its `router-call` event as they are, for grouping calls.
- **`customer`, `feature`:** who and what it's for (the `x-limitr-customer` and `x-limitr-feature` headers win).
- **Anything else** is left for the policy's hooks (`call.request.meta`).

Meta that isn't what it should be is refused before anything runs, saying why (Ex. `meta max_cost must be a positive
number (USD)`, or `x-limitr-meta isn't a JSON object`), as a 403 through an SDK (`<Router>.check_meta(meta)`). A
policy that replaces `before` without calling `hold_spend` (or `limit_cost`) doesn't apply `max_cost`.

## Provider errors

The AI package retries and falls back; the router's hooks run on every try.

- **Retries:** an error that says trying again can help (a rate limit, an overload, a server or network error) is
  tried again up to `retries` times (the request's, or the Ai's: 2), after a wait that doubles from `retry_delay`
  (500 ms) up to `max_delay`, or what the provider asked for in `retry-after`. A bad request, a refusal, or a
  cancel isn't tried again; neither is a stream once its events have reached a hook.
- **Fallback:** after its retries, a request's `fallback` models are tried in order (a model that refused the key or
  the size moves on at once). The call is priced, held, and reported as the model that answered.
- **Each try is a whole call:** its `before`, then its `after` or `error`, so what a try held is settled or given
  back, and each failed try sends its own `router-call` event (`outcome: 'error'`).
- **Through a provider's SDK, the SDK retries, not the router:** `forward_options(format, body, provider, meta)` gives the forwarded
  request `retries: 0`, so the provider's 429 or 529 goes straight back to the SDK, which retries it on its own
  (honouring `retry-after`), instead of being retried in both. `router.chat` and `router.stream` keep the Ai's
  retries, with no SDK to do it. With `models`, it also gives the models after the call's as its `fallback`.
  `forward_options` is a function on the router: a policy can override it (Ex. to keep retries for an SDK set to
  `maxRetries: 0`).
- The options reach the request through `ai.forward`'s `options` (Stof 0.14.5 and later).

## The call (RouterCall)

Each hook gets the call:

| Field | Set | What |
| --- | --- | --- |
| `customer`, `feature` | before | Who and what it's for (above). |
| `vendor` | before | The provider's vendor customer (`vendor:anthropic`) with a `vendor` plan (or `vendor_plan`), else null. Set again when the call moves to a tier on another provider. |
| `provider`, `model` | before | The catalog's provider and the model ID (Ex. `'anthropic'`, `'claude-sonnet-5-5'`). |
| `entry` | before | The catalog's model (`prices`, `context`, `max_output`, `tiers`), or a stand-in for an unknown model. |
| `input`, `exact` | before | The counted input tokens, and whether the count is exact (Claude's is an estimate, corrected by what earlier calls to the model reported). |
| `request` | before | The request in the common format (`messages`, `system`, `max_tokens`, `meta`, ...). |
| `policy` | before | The policy, for engine calls: `call.policy.allow(call.customer, 'chat', 1)`. |
| `data` | before | A map for the hooks' own values (Ex. a hold from `reserve`). |
| `usage`, `cost` | after | Tokens by kind (`input`, `output`, `cache_read`, `cache_write`, ...) and their price in USD. |
| `priced_by` | after | How `cost` was found: `catalog`, `reported` (the provider's own figure, for a model the catalog doesn't have), or `unknown_prices`. |
| `error` | error | The AI package's error (`kind`, `message`, ...). |
| `outcome` | after/error | `ok`, `refused`, `error`, or `cancelled` (a stream stopped early). |
| `tags` | before | The request's meta `tags`, else null. |
| `fell_back_from` | before | The 'provider/model' the call asked for, when `models` moved it to another (else null). |
| `fell_back_because` | before | Why it moved: `off`, `unpriced`, the first tier's refusal, or `limit` (else null). |

Functions:

- `max_tokens()`: the output the call may make, the request's `max_tokens` or the model's largest.
- `cap(tokens)`: lower the call's `max_tokens` (never raises it, never below 1).
- `tokens_for(usd)`: how many output tokens `usd` pays for after the call's input, at the model's prices.
- `worst_case()`: the most the call can cost, its input and all of `max_tokens()`, in USD.
- `price(usage)`: what `usage` costs in USD at the model's prices (its tier when the prompt is long).

Prices are the provider's, in USD. What the customer pays is the policy's: convert with credits and the exchange as
for anything else (Ex. a `dollar` credit, or a credit per model with its own price).

## Patterns

Control, billing, or both: a soft limit on the default steps bills (above). To meter by hand instead, Ex. a request
credit that decides before the call and the provider's tokens billed after it (soft limits, so a call is never refused
after it ran):

```stof
router: {
    fn before(call: obj) -> unknown {
        if (!call.policy.allow(call.customer, 'chat', 1)) return 'out of requests';
        null
    }
    fn after(call: obj) {
        call.policy.allow(call.customer, 'sonnet_input', call.usage.get('input'), force = true);
        call.policy.allow(call.customer, 'sonnet_output', call.usage.get('output'), force = true);
    }
}
```

A dollar budget by hand (what `cost: 'spend'` does): cap the call at what's left (`allowance`), hold its worst case,
settle what it cost, release on an error. The cap and the hold use the input count made before the call, an estimate unless the model's vocabulary is
loaded. The router corrects estimates by what the provider reported on earlier calls to the same model: an
`Estimate` per model (its basis the estimate, its value what was reported, `fit_after: 2`) learns a fixed part (the
provider's framing) plus a share of the estimate (text that tokenizes denser or lighter than estimated), kept across
policy updates. After a model's first call, a prompt of the same size is right; after calls of two sizes, any size is
within a few percent. Until then, spend can end slightly over. A provider's `count: 'api'` (Ex. `providers: {
anthropic: { count: 'api' } }` on the router) counts exactly from the first call, for one more request per call.

```stof
router: {
    fn before(call: obj) -> unknown {
        call.cap(call.tokens_for(call.policy.allowance(call.customer, 'spend')));
        const hold = call.policy.reserve(call.customer, 'spend', call.worst_case());
        if (hold == null) return 'over budget';
        call.data.insert('hold', hold);
        null
    }
    fn after(call: obj) { call.policy.settle(call.customer, 'spend', call.data.get('hold'), call.cost); }
    fn error(call: obj) {
        const hold = call.data.get('hold');
        if (hold != null) call.policy.release(call.customer, 'spend', hold);
    }
}
```

Vendor limits across every customer: the `vendor` block, no hooks. They stack with the customer's own: a call runs
only when both fit, and a refusal from a vendor limit names it (`reason.vendor`), so an app can tell its customer
the limit isn't theirs.

```stof
plans: {
    starter: { default: true, entitlements: { calls: { limit: { credit: 'request', value: 100 } } } }
    vendor: { entitlements: { provider_calls: { limit: { credit: 'request', value: 1000 } } } }
}
router: {
    requests: 'calls'
    vendor: { plan: 'vendor', requests: 'provider_calls' }
}
```

A rate limit that says when to try again: a request credit that resets every minute, and a refusal with the time
until its next reset (`resets`, in ms). `kind: 'rate_limit'` makes it the provider's 429, so an SDK waits and retries.

```stof
plans: {
    free: {
        default: true
        entitlements: { chat: { limit: { credit: 'request', value: 60, resets: true, reset_inc: 1min } } }
    }
}
router: {
    fn before(call: obj) -> unknown {
        if (call.policy.allow(call.customer, 'chat', 1)) return null;
        const wait = call.policy.resets(call.customer, 'chat') - Time::now();
        {'message': 'too many requests', 'retry_after': Num::ceil(wait as s) as int, 'kind': 'rate_limit'}
    }
}
```

More designs (stacking, a credit per model) are in `patterns.md`; in a router they go in these hooks.

## The catalog

The bundled catalog (`src/router/catalog`, one file per provider; its `mod.stof` shows the shape) lists each provider:
`adapter` (the AI package adapter for its API), `url`, `hosts` (where its key may go, and which requests are priced as
it), `key` (the key's name), `free` (every model costs nothing, Ex. a local server), `reports_cost` (its usage says
what each call cost, in USD: OpenRouter's does), `source` and `checked` (where and when its prices were checked), and
`models`. Each model has `label`, `aliases` (optional), `context`, `max_output` (optional), `prices` in USD per
million tokens (`input`, `output`, `cache_read`, `cache_write`, `cache_write_1h`, `cache_write_12h`; another name is
refused when the policy loads, so a typo doesn't go unpriced), optional `tiers` (`{ above, prices
}`: higher prices for a prompt over `above` tokens), and optional `changes` (`{ from: 'YYYY-MM-DD', prices, tiers }`:
announced prices that apply from their date, UTC). A price can be a function of the call instead of a number (`fn
input(call: obj) -> float { ... }`), for one that changes: DeepSeek's are, by its peak hours. `router.catalog()` in
the SDKs shows a function's value now, and lists it in the model's `dynamic`.

It has Anthropic, OpenAI, Google Gemini, xAI, DeepSeek, Groq, Mistral, Cerebras, Together AI, and Fireworks AI with
models and prices (for Together and Fireworks, their most used models); OpenRouter, priced by the cost it reports; and
Ollama, vLLM, and LM Studio on the local machine, free. A model can list `aliases`, other names it's found by (Ex.
Mistral's 'mistral-large-latest'). A model the catalog doesn't have follows `unknown`. With `unknown: 'reported'`, a
provider that reports each call's cost (`reports_cost`) has its unlisted models priced at that figure: every
OpenRouter model works with no catalog entry (with your own provider key on OpenRouter, BYOK, the figure is only
OpenRouter's fee). Other providers' unlisted models are then refused, unless `unknown_prices` are set. Either way, a
reported cost goes over `unknown_prices`; a model in the catalog keeps the catalog's price. Known gaps: GPT-6's input
counts are estimates (its tokenizer isn't public), DeepSeek's off-peak price doesn't know Chinese public holidays, and
xAI's prices over 200K tokens aren't published.

A policy's `router.catalog` has the same shape and comes first, field by field (Ex. a negotiated price, a private
model, or a provider of your own with its `adapter`, `url`, and `hosts`):

```stof
router: {
    catalog: {
        providers: {
            anthropic: { models: { 'claude-sonnet-5-5': { label: 'Sonnet (our rate)', context: 1000000, prices: { input: 1.5, output: 8 } } } }
            mistral: { models: { 'mistral-large-latest': { label: 'Mistral Large', context: 128000, prices: { input: 0.7, output: 2.1 } } } }
        }
    }
}
```

A `version` in `router.catalog` must have the router's catalog major version (1), or the policy is refused.

**A live catalog:** with Limitr Cloud, the catalog can change without a release. Cloud sends a `router-catalog`
record (`{ type: 'router-catalog', catalog }`, the catalog in this shape as plain data or Stof text; `null` clears it)
and the SDK gives it to the router (`LimitrRouter.set_catalog(catalog)`), which reads it between the policy's
`router.catalog` and the bundled catalog, from the next call on. It's checked like a policy's catalog: one that
doesn't check out is logged and the one before stays. A policy update keeps it, a router made after it came gets it,
and a provider already set up keeps its URL, adapter and key name. A model
the catalog doesn't have is refused saying where its price goes (`price it in the policy's router.catalog, at
providers.mine.models.v2.prices, or set router.unknown`).

## Your own models and providers

Three ways in, from the policy and the router's setup, with no release:

- **A model or a price:** the policy's `router.catalog` (above).
- **A provider the catalog doesn't have**, whose API speaks a format an adapter knows (`openai_chat`, `openai`,
  `anthropic`, `gemini`, ...): its entry in `router.catalog` and its URL and key in the router's setup. A provider SDK
  pointed at one of its hosts is priced as it.

  ```stof
  router: { catalog: { providers: { acme: {
      adapter: 'openai_chat', hosts: ['llm.acme.dev'], key: 'acme'
      models: { 'acme-1': { label: 'Acme 1', context: 32000, prices: { input: 3, output: 6 } } }
  } } } }
  ```

  ```ts
  const router = await policy.router({ providers: { acme: { url: 'https://llm.acme.dev/v1' } }, keys: { acme: '...' } });
  await router.chat({ model: 'acme/acme-1', messages: [...] }, { customer: 'acme-co' });
  ```

- **A model of your own** (a local model, a vendor's SDK, a company gateway): a function in the router's `providers`
  that takes the call (`model`, `stream`, and `request` in the common format: `messages`, `system`, `max_tokens`,
  `tools`, ...) and gives its events as they arrive (an async generator in TypeScript, a generator in Python), or
  settings with it as `run`. Its models are priced in `router.catalog` like any other (an entry with only `models`);
  give `usage` so the call is priced and settled. Calls to it go through the policy's hooks, limits, tiers and events
  like any other, through `chat` and `stream` (an SDK's requests go to hosts, so they can't reach it).

  ```ts
  const router = await policy.router({ providers: {
      mine: async function* (call) {
          const answer = await myModel(call.request.messages, call.request.max_tokens);
          yield { type: 'text', text: answer.text };
          yield { type: 'usage', usage: { input: answer.inputTokens, output: answer.outputTokens } };
          yield { type: 'stop', stop: 'end' };
      },
  } });
  await router.chat({ model: 'mine/v1', messages: [{ role: 'user', content: 'Hi' }] });
  ```

  ```python
  def mine(call):
      answer = my_model(call['request']['messages'], call['request'].get('max_tokens'))
      yield {'type': 'text', 'text': answer.text}
      yield {'type': 'usage', 'usage': {'input': answer.input_tokens, 'output': answer.output_tokens}}
      yield {'type': 'stop', 'stop': 'end'}

  router = policy.router(providers={'mine': mine})
  ```

  An error is an event too: `{type: 'error', error: {kind, message, retry}}` (`retry: true` for one worth trying
  again, so retries and fallback apply); an exception is the kind `server`.

To add a provider or a model to the bundled catalog for everyone, see `src/router/catalog/README.md`: one file, one
import line, and the tests walk it with no test to write.

## Tools and agents

Each model call is a call under the policy, so each turn of a tool loop is too. Tools come from three places:

| Source | Written as | Use it for |
|---|---|---|
| The policy's `tools` section | `#[tool]` functions, at any depth (`tools: { orders: { billing: { ... } } }`) | Tools that travel with the policy |
| The policy's `capabilities` | A capability; a tool unless `tool: false` | A function the app runs and a model calls |
| The app (host) | A function in the SDK's language (`router.run`), or JSON tools in a request | Anything that needs the app |

```stof
Limitr policy: {
    plans: { free: { default: true }, pro: { entitlements: { refunds: {} } } }
    tools: {
        #[tool({'description': 'Look up an order', 'params': {'id': 'the order number'}})]
        fn order(id: int) -> str { `order ${id}: shipped` }

        billing: {
            #[tool({'description': 'Refund an order', 'entitlement': 'refunds'})]
            fn refund(id: int) -> str { ... }   // a tool that should meter or charge calls the engine itself
        }
    }
    capabilities: {
        lookup: { description: '...', parameters: [...], entitlement: 'support', #[run] fn find() { ... } }
        reprice: { description: '...', tool: false, #[run] fn go() { ... } }   // for the app only
    }
}
```

- **Entitlements are feature gates.** A tool (any source) with an `entitlement` is offered only to customers who
  have it, and checked again when it's called (`allow(customer, entitlement, 0, false)`: nothing is counted, no
  meter event): a call after it's gone (Ex. a plan changed mid-run) is refused, and the model gets why as an error
  result. A capability's `entitlement` gates the app's `run_capability(name, args, customer)` the same way.
- **Names are unique** across the `tools` section and capabilities: the router refuses to load a policy with two
  tools of one name, or a tool naming an entitlement no plan has. A request's or the app's tool with a policy tool's
  name wins (it's offered instead).
- **`router.run(request, ...)`** offers the policy's tools by default (`policy_tools: false` turns them off; a list
  of names offers only those), plus the request's and the app's (`tools: { name: { description, schema, run,
  entitlement? } }`). It's the AI package's `agent` with each turn through the policy, and returns the run: `text`,
  `messages`, `usage` over every call, `turns`, `tool_calls`, `stop`, `error`, `model`. `stop` is `'end'`,
  `'denied'` (the policy refused a turn: `error` says why), `'turns'` / `'tool_calls'` / `'time'` (the request's
  `limits`: 10 turns and 50 tool calls by default, time in ms), `'max_tokens'`, or `'error'`. A refusal ends the run
  instead of throwing; a refused turn counts in `turns`. A tool that fails gives the model the error.
- **`router.chat` / `stream`** offer the policy's tools only when the request asks (`policy_tools: true`, or a list),
  since the caller runs the calls: `runTools(answer)` runs the policy's, the caller its own.
- **A provider's SDK:** `router.tools({ customer, format })` (Python: `tools(customer=, format=)`) gives the policy's
  tools the customer may use in the SDK's format, and `router.runTools(answer, { customer, format })`
  (`run_tools`) runs the policy's calls in an SDK answer and returns the results in that format: `'anthropic'`
  (`tool_result` blocks, for the next user message beside the app's own), `'openai'` (Responses
  `function_call_output` items), `'openai_chat'` (`tool` messages), `'gemini'` (`functionResponse` parts), or
  `'common'`. Calls to tools the policy doesn't have are left for the app; a policy tool the customer can't use is
  refused, with why. The customer defaults to the router's (or the default one).
- **The Claude Agent SDK:** the limitr-ts skill's `references/claude-agent-sdk.md` recipe gives the policy's tools to
  an agent as an in-process MCP server (`policyTools(router, customer)`), each call through `runTools`.
- **`router.listen(...)`** is a server on the app's machine for a client that can't take `router.fetch` (Ex. the
  Claude Agent SDK, which runs Claude Code as a process of its own: `ANTHROPIC_BASE_URL` at the server, and
  `ANTHROPIC_CUSTOM_HEADERS: 'x-limitr-customer: acme'`). Each request goes through the router as `router.fetch`'s
  do, then on to `upstream`, by default by its path (Anthropic for `/v1/messages`, OpenAI for `/v1/chat/completions`
  and `/v1/responses`, Gemini for `/v1beta/`). It listens on `127.0.0.1` by default.
- **Trust:** policy tools run in the Stof sandbox, and reach only what the host allows (its libraries, and
  `Http::fetch` to the hosts it permits), which matters once Limitr Cloud can change a policy's tools.
- In the module: `Router.offer_tools`, `policy_tools(customer)`, `tools_for(customer, format)`,
  `run_tools(answer, customer, format)`, and the `#[ai-approve]` (gate) and `#[ai-result]` (event) hooks; the host's
  tools are run through the SDK's `LimitrTools.run(id, name, args)`.

## Where a call goes

A call through `chat` or `stream` names its provider (`'groq/openai/gpt-oss-120b'` is Groq's `openai/gpt-oss-120b`),
and goes to that provider's `url` with its key. A provider SDK's request goes where the SDK sent it, and is priced as
the catalog provider whose `hosts` include that host (the app's `hosts` first): the OpenAI SDK pointed at
`https://api.groq.com/openai/v1` is priced as Groq. A host no provider has is priced as a model the catalog doesn't
have (`unknown`). The router's own key for a provider goes only to that provider's hosts; elsewhere the request's own
key is used, for that host only.

Provider keys can also come from the engine's keyring (`limitr.keyring(keyring, unlock)`, or `Limitr.cloud`'s
`keyring` with Limitr Cloud's unlock keys): a key named for a catalog provider is that provider's key, on the hosts it
was sealed with, and the router's own `keys` win over it. Policy code uses any keyring key as `Keyring::secret(name)`
(the same placeholder as `Http::secret(name)`); it never reads one.

## The router-call event

Sent when each call is over (after `after` or `error`), as `router-call`:

```json
{ "customer": "acme", "vendor": null, "feature": "chat", "provider": "anthropic", "model": "claude-sonnet-5-5",
  "input": 12, "exact": false, "usage": { "input": 12, "output": 40 }, "cost": 0.000424, "priced_by": "catalog",
  "outcome": "ok", "ms": 812,
  "bills": [{ "customer": "acme", "customer_type": "user", "entitlement": "tokens", "credit": "token", "mode": "soft",
              "value": 52, "cost": 0.000424, "price": 0.000509, "overage": 52, "billed": 0.000509 }],
  "billed": 0.000509, "margin": 0.000085 }
```

A refused call bills nothing (its requests are held, not counted, until it's sent). A vendor's lines (`customer_type:
'vendor'`) are in `bills` but not in `billed`: they're your usage with the provider. A call in a `router.run` (or with
a meta `run`) adds `run`. A failed or refused call adds `error` (`kind`, `message`); a call `models` moved adds `fell_back_from` and `fell_back_because`; a call with meta `tags` adds `tags`. With `router.content: true`, it also carries `messages`,
`system`, and the answer's `text`; it never does otherwise. Handle it like any event (`#[router-call]` in the policy,
or the SDK's handler). The hooks' own engine calls send their usual meter events.

## The router-tool event

Sent after each tool call through the router (`run`'s, and `runTools`'), as `router-tool`:

```json
{ "customer": "acme", "tool": "refund", "source": "policy", "entitlement": "refunds", "outcome": "refused",
  "ms": 3, "error": "the tool 'refund' needs 'refunds', which this customer doesn't have" }
```

`source` is `'policy'`, `'capability'`, `'host'`, `'request'`, or null (a tool the model wasn't offered); `outcome`
is `'ok'`, `'error'`, or `'refused'`, and `error` says why when it isn't `'ok'`.

## Mistakes

1. **Refusing in `after`.** The call already ran and the provider billed it: meter with `force = true` (or soft
   limits) after a call, and decide in `before`.
2. **A hold without an `error` hook.** A failed or stopped call leaves the hold open until it expires.
3. **Pricing the customer in provider USD.** `cost` is what the provider charges; what the customer pays comes from
   the policy's credits.
4. **Growing the document per call.** Keep values in `call.data` (dropped with the call), not on the policy.
