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
        vendor_plan: null       // a plan for vendor customers ('vendor:<provider>'), made on a provider's first call
        content: false          // put the request and answer text on router-call events
        catalog: null           // catalog entries over the bundled ones (same shape, below)

        requests: null          // the default hooks (below): an entitlement each call counts one of
        budget: null            // an entitlement a call's cost goes on, capped and held before the call
        hold: null              // what a budget holds: null (the most a call can cost) or a quantile (Ex. 0.95)

        fn before(call: obj) -> unknown { ... }   // replaces the default before: a reason (str or {message, retry_after}) refuses the call; null lets it go
        fn after(call: obj) { ... }               // replaces the default after, for a call that worked
        fn error(call: obj) { ... }               // replaces the default error, for a call that failed, was refused, or was stopped
    }
}
```

Every field is optional, and so is the section: with none, every call (of a model the catalog has) is allowed,
priced, and reported.

## The default hooks

Most policies need a request limit, a budget, or both, so the router has them built in: name the entitlements and
write no hooks.

```stof
plans: { free: { default: true, entitlements: {
    calls: { limit: { credit: 'request', value: 60, resets: true, reset_inc: 1min } }
    spend: { limit: { credit: 'usd', value: 5, resets: true, reset_sch: 'monthly' } }
} } }
router: { requests: 'calls', budget: 'spend' }
```

- **`requests`:** each call counts one before it's sent. Past a limit that resets, the call is refused as a rate
  limit (`{message: 'too many requests', retry_after, kind: 'rate_limit'}`: a 429 with `retry-after`, which SDKs
  retry); past one that doesn't, as a permission error (`'out of requests'`, a 403).
- **`budget`:** any entitlement whose credit converts from USD through the exchange (`usd`, or a credit with an
  exchange pair). Before the call, its output is capped at what's left (`call.cap(call.tokens_for(...))`) and room
  is held (`reserve`); `'out of budget'` (a 403) when none fits. After, the hold settles at what the call cost
  (`settle`, which also teaches the entitlement's estimate); a call that fails gives the room back. An entitlement
  with no limit is a gate only (nothing capped, held, or metered).
- **`hold`:** null holds the most a call can cost, so even calls running at once never go over. A quantile (Ex.
  `0.95`) holds the entitlement's predicted cost for the call (`estimate`) once it has learned one: less is held,
  and the cap still keeps each call within what's left, but calls running at once can go past it. Set
  `estimate_basis: 'input'` on the entitlement to predict by the call's input tokens, and `estimate_segment: 'model'`
  for each model apart.
- **Order:** requests, then the budget (cheap refusals first). A refusal from the budget gives back the request it
  counted, so only calls that were sent are counted.
- **Which entitlement:** a name; an object of names by model (`{ 'anthropic/claude-opus*': 'opus_spend', '*':
  'spend' }`: 'provider/model' or 'model', a trailing `*` matches a prefix, `*` anything else); or a function of the
  call as a lambda (`(call: obj): str => call.feature == 'pro' ? 'pro_spend' : 'spend'`). Not a `fn` named like the
  field: the field's default would hide it. Named entitlements must be in one of the policy's plans; a customer whose
  plan lacks one is refused, saying so (`the customer has no 'spend'`).

**Overriding:** the defaults are functions on the router, like a `#[type]`'s. Define one of the same name in the
section and it runs instead, while the rest still run: `limit_requests(call)` and `hold_budget(call)` (each returns
null or a refusal), `give_back_requests(call)`, `settle_budget(call)`, `release_budget(call)`. Define `before`,
`after` or `error` to replace a whole hook (its steps then don't run unless it calls them, Ex.
`self.hold_budget(call)`). The steps keep what they took in `call.data` (`requests`, `budget`, `budget_hold`).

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

## The call (RouterCall)

Each hook gets the call:

| Field | Set | What |
| --- | --- | --- |
| `customer`, `feature` | before | Who and what it's for (above). |
| `vendor` | before | The provider's vendor customer (`vendor:anthropic`) with a `vendor_plan`, else null. |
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

Functions:

- `max_tokens()`: the output the call may make, the request's `max_tokens` or the model's largest.
- `cap(tokens)`: lower the call's `max_tokens` (never raises it, never below 1).
- `tokens_for(usd)`: how many output tokens `usd` pays for after the call's input, at the model's prices.
- `worst_case()`: the most the call can cost, its input and all of `max_tokens()`, in USD.
- `price(usage)`: what `usage` costs in USD at the model's prices (its tier when the prompt is long).

Prices are the provider's, in USD. What the customer pays is the policy's: convert with credits and the exchange as
for anything else (Ex. a `dollar` credit, or a credit per model with its own price).

## Patterns

Control separate from billing: a request credit decides before the call, the provider's tokens bill after it (soft
limits, so a call is never refused after it ran).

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

A dollar budget by hand (what `budget: 'spend'` does): cap the call at what's left (`allowance`), hold its worst case,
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

Vendor limits across every customer: a vendor customer per provider, on its own plan. Controls stack: check the
vendor and the user in `before` (gates, then holds), and release every hold made so far when one refuses.

```stof
plans: {
    starter: { default: true, entitlements: { ... } }
    vendor: { entitlements: { calls: { limit: { credit: 'request', value: 1000 } } } }
}
router: {
    vendor_plan: 'vendor'
    fn before(call: obj) -> unknown {
        if (!call.policy.allow(call.vendor, 'calls', 1)) return 'the vendor is at its limit';
        null
    }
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
million tokens (`input`, `output`, `cache_read`, `cache_write`, `cache_write_1h`), optional `tiers` (`{ above, prices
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

## Where a call goes

A call through `chat` or `stream` names its provider (`'groq/openai/gpt-oss-120b'` is Groq's `openai/gpt-oss-120b`),
and goes to that provider's `url` with its key. A provider SDK's request goes where the SDK sent it, and is priced as
the catalog provider whose `hosts` include that host (the app's `hosts` first): the OpenAI SDK pointed at
`https://api.groq.com/openai/v1` is priced as Groq. A host no provider has is priced as a model the catalog doesn't
have (`unknown`). The router's own key for a provider goes only to that provider's hosts; elsewhere the request's own
key is used, for that host only.

## The router-call event

Sent when each call is over (after `after` or `error`), as `router-call`:

```json
{ "customer": "acme", "vendor": null, "feature": "chat", "provider": "anthropic", "model": "claude-sonnet-5-5",
  "input": 12, "exact": false, "usage": { "input": 12, "output": 40 }, "cost": 0.000424, "priced_by": "catalog",
  "outcome": "ok", "ms": 812 }
```

A failed or refused call adds `error` (`kind`, `message`). With `router.content: true`, it also carries `messages`,
`system`, and the answer's `text`; it never does otherwise. Handle it like any event (`#[router-call]` in the policy,
or the SDK's handler). The hooks' own engine calls send their usual meter events.

## Mistakes

1. **Refusing in `after`.** The call already ran and the provider billed it: meter with `force = true` (or soft
   limits) after a call, and decide in `before`.
2. **A hold without an `error` hook.** A failed or stopped call leaves the hold open until it expires.
3. **Pricing the customer in provider USD.** `cost` is what the provider charges; what the customer pays comes from
   the policy's credits.
4. **Growing the document per call.** Keep values in `call.data` (dropped with the call), not on the policy.
