# Changelog

The Limitr spec (`src/spec`) defines the engine: policy types, metering, pricing, and events. Every SDK embeds the
same compiled spec, so this changelog covers the spec and the SDKs together. The version is `Limitr.version` in
`src/spec/limitr.stof`, and `pkg.stof` and each SDK package (Ex. `typescript/package.json`) use the same version.

## 0.9.5

On Stof 0.14.10: the TypeScript SDK depends on `@formata/stof` `^0.14.10` and the Python SDK on `stof>=0.14.10,<0.15`,
and the engine is compiled with the stof CLI 0.17.10.

### Added

- **Rules that last a set time:** a rule's `duration` (Ex. `1day`, `90days`) ends it for each customer that long after it
  starts for them, whoever applied it. For a coupon, a promotion, or a temporary restriction.
- **Rules that give or take credits:** `on_start` and `on_end` are named credits, `{ credit, value }`, applied when the
  rule starts and ends for a customer. A positive value is a grant with a topup's options (Ex. `expires_after`), given
  once per customer however often the rule is applied; in `on_start` it can reset, and then refills while the customer
  has the rule. A negative value takes that much of the customer's balance in the credit, never below zero.
- **Notifications that apply a rule:** a notification's `apply: 'restricted'` puts the event's customer on that rule for
  its `duration`. Matching again doesn't make it longer, and a rule someone removes early isn't applied again until it
  would have ended.
- `apply_customer_rule(id, rule, expires?, reason?)` and `remove_customer_rule(id, rule)` (`applyCustomerRule` and
  `removeCustomerRule` in TypeScript) change one rule and leave the customer's others. `Customer.rule_state` has when
  each started and ends, and why. New events: `customer-rule-started` and `customer-rule-ended` (`why`: `expired` or
  `removed`).
- A customer who already had a rule before 0.9.5 (or came with one on its list) has no start time for it: that rule
  starts, with its end time and credits, when it's next set or applied. A `duration` or credits added to a rule later
  are for customers who start it from then on.

### Fixed

- **One-time included credits granted twice:** when a customer used up a plan's included topup that doesn't reset and
  still had other credits, the next overage granted the included topup again. A used-up included grant now stays on the
  customer at 0.

### Stof 0.14.10

What it brings to policy code: a memory limit for a sealed plugin that lasts from call to call
(`seal(plugin, reads = [], memory = 10MB)`), a warning when a for loop's own `index`, `length`, `first`, `last`, or
`iterable` hides a variable, and a merge of two BSTF copies that keeps what both added. The bundled Stof skill covers
them.

## 0.9.4

On the same Stof (0.14.9) and stof CLI (0.17.9) as 0.9.3.

### Added

- Router `off`: models and providers turned off (`['openai']`, `['anthropic/claude-opus-5-5']`), a kill switch that
  changes live with the policy. A call asking for one runs on the next model in its `models` that's on, else it's
  refused; a provider's failure never falls back to one.
- `router-call` events (and `RouterCall`) carry `fell_back_because` next to `fell_back_from`: `off`, `unpriced`, the
  refusal of the first tier that didn't fit (Ex. its budget), or `limit`.
- Catalog: Claude Opus 5.6 and Sonnet 5.6 (Anthropic's pricing and models pages, checked 2026-12-28).

## 0.9.3

On Stof 0.14.9 (0.14.8's `Time.start_of_period` fix for `monthly:last` and `monthly:29` to `31`, and 0.14.9's
post-quantum `Age` keys and `Keyring` library): the TypeScript SDK depends on `@formata/stof` `^0.14.9` and the Python
SDK on `stof>=0.14.9,<0.15`, and the engine is compiled with the stof CLI 0.17.9.

### Added

- **Keyrings: one secret for every provider key** ([KEYRING.md](KEYRING.md)). `limitr.keyring(keyring, unlock)`
  (Python `limitr.keyring(keyring, unlock)`) opens a keyring sealed with `stof keyring seal` (Stof 0.14.9's
  post-quantum `Keyring`) and gives the engine its keys: the router uses a key named for a catalog provider as that
  provider's (a router's own `keys` still win), and policy code uses any as `Keyring::secret(name)`. Each key goes only
  to the hosts sealed with it, and neither the app's code nor the policy reads one. With Limitr Cloud,
  `Limitr.cloud({ token, keyring })` (Python `keyring=`) asks Cloud for its unlock keys (`keyring` in hello's
  `accepts`), Cloud sends them in `keyring-unlock` records, and the engine opens the keyring again on each one, so
  revoking an unlock key in Cloud removes its keys. Events `keyring-opened` and `keyring-locked`; a router call that
  needs a locked key fails with a `LimitrRouterError` of kind `auth` that says so. Also `keyringNames()`,
  `keyringLocked(name)`, `hasKeyring()`, and `removeKeyring()` (snake_case in Python).
- **Plans for customer types:** a plan's `types` (Ex. `['agent', 'vendor']`) lists the customer types it's for. A
  customer of another type can't be created on it or moved to it (`create_customer` returns null, `set_customer_plan`
  false, and the reason is logged), and a default plan with `types` is the default for those types only, so internal
  budgets and the plans you sell can each have their own default. `default_plan(type = 'user')` takes the type (the
  SDKs' `defaultPlan(type)` / `default_plan(type)`). A plan without `types` takes every type, as before.
- **Model fallbacks per entitlement:** an entitlement's `models` ('provider/model' names, in order) are the Router
  model fallbacks for calls whose feature is that entitlement, in place of the router's `models`. A call asking for
  a model in the list starts there, and any other model starts at its first (Ex. a free plan's chat stays on Sonnet
  and Haiku while pro uses the router's list, no lambda needed). The error fallback follows the same list.

### Fixed

- **Resets at the end of a month:** `next_period_start` (when a meter resets next) steps from the current period's
  start instead of from now, so `monthly:last` on Jan 30 resets on Jan 31 (not Feb 28), a period that started today
  isn't given again, and a day clamped to a short month (Ex. `monthly:last` in February, `monthly:31`) is found in it.
  Weekly, quarterly, yearly, semiannual, and nth-weekday schedules are checked every day of 2027 and 2028.
- **A router or network from Limitr Cloud is kept until its module loads:** a policy update (Ex. a version published
  in Limitr Cloud) handed `policy.router` and `policy.network` only to a loaded module, so an engine that called
  `limitr.router()` after Cloud's policy arrived ran with no router section (no metering hooks or tiers). The engine
  now keeps a module's part as the update has it while no loaded module takes it, and a whole policy without it
  removes it. Each module names its part on its hook: `#[limitr_policy_updated('router')]`.

## 0.9.2

Limitr on Stof 0.14.7: the same engine and APIs, with a faster router. The engine is compiled with the stof CLI 0.17.7,
and every existing test passes as before.

### Changed

- **Stof 0.14.7:** the TypeScript SDK depends on `@formata/stof` `^0.14.7` and the Python SDK on `stof>=0.14.7,<0.15`,
  and the engine is compiled with the stof CLI 0.17.7 (0.14.6 is skipped: with the engine sealed, as the SDKs seal it,
  a customer couldn't be removed). What the SDKs get from Stof:
  - **A faster router:** 100 streams at once through the router (200 chunks each, 10 ms apart, TypeScript) went from
    10.9 s to 6.4 s through `router.fetch`, 12.3 s to 7.5 s with budget hooks, and 9.1 s to 5.8 s through
    `router.stream`.
  - **Untrusted code stays out of reach until it's sealed:** a provider's toolbox parsed as untrusted can't be found
    by `funcs()` or run for the host before its seal is on, so the `network-receipt` listener failure 0.9.1 guarded
    against no longer happens (the guard stays: a listener that fails still can't undo a receipt).

## 0.9.1

Limitr controls, bills, or both, and the router now follows that at every step. Four things decide it: the router's
fields say what a call is metered in (`requests`, `tokens`, `cost`, `time`, `parallel`); each limit's `mode` says what
happens at the limit (hard caps and refuses, soft bills what's past the included amount, observe only meters); each
credit's `price` says what the customer pays (an `amount`, or `overhead_mul`); and the section or the `vendor` block
says whose limit it is.

### Fixed

- **The router follows each limit's mode.** 0.9.0's `tokens` and `budget` steps treated every limit as hard: a soft
  limit trimmed a call's output to what it included and refused the call once nothing was left, so overage was never
  billed. Now a soft limit never caps or refuses a call, and what it uses past the limit is billed as overage (after
  grants); an observe limit only meters. Hard limits are unchanged, and caps and the governor apply in every mode.
- **A currency costs its value.** `$1` metered on a `usd` entitlement reported no cost (`overhead_diff` 0); a currency
  (an exchange pair that ends in runes: `usd`, or Ex. a coin of 0.001 usd) now costs its value, unless its
  `overhead_cost` or `overhead()` says otherwise.
- **A credit's own price wins when it bills.** A currency with a declared `price` was billed at its exchange rate,
  ignoring the price. Conversions for caps and grants still use the exchange.
- **A refused call bills nothing.** A call's requests are held before it's sent and counted (and billed) once it is,
  like its tokens and cost; before, a call refused at a later step had already billed its request.
- **Every limit is checked on the tier the call runs on.** Requests, time, and parallel calls are checked with tokens
  and cost for each tier of `models`, so a by-model request limit and the `vendor` block's limits apply to the model
  and provider the call actually runs on.
- **Time is metered for a call that was sent and failed** (or was stopped), not only for one that worked.
- **Limitr Network: a failing `network-receipt` listener no longer fails the receipt.** (Stof 0.14.5's `funcs()` can
  briefly find a dropped toolbox's untrusted `#[network-receipt]` function, unsealed; the fix goes in the next Stof.)

### Added

- **`price: { overhead_mul }`:** a price that follows the cost, everywhere a price applies: each unit bills its cost
  times the multiple (Ex. 1.2: cost plus 20%). With a `catalog` credit the margin is the same on every model. Flat,
  tiered, and volume pricing take it; a price is an `amount` or an `overhead_mul`, never both; a stairstep band's
  price is a flat fee, so it can't.
- **Lists:** every router metering field takes a list of entitlements, each metered by its own mode (Ex. `tokens:
  ['tpm', 'tph', 'monthly']`: hard rates that trim, and a soft monthly allowance that bills). A refusal gives back what
  the ones before it took.
- **`cost`:** the field a call's cost (USD) goes on, by a clearer name. `budget` still works as the same field; set
  one.
- **`time`:** meters how long a call took on its entitlements, after it, in the credit's `stof_units` (Ex. 's',
  'min', 'hr'). A hard limit refuses once nothing is left; the call that ran is always metered.
- **The `vendor` block:** `vendor: { plan, requests, tokens, cost, time, parallel, ... }` meters on each provider's
  vendor customer, across every customer (Ex. your monthly spend with Anthropic). The section's fields meter on the
  call's customer only, and the block's on the vendor only: nothing is matched by name, and every name is checked
  against its plan when the policy loads. `vendor_plan` is shorthand for `vendor: { plan }`.
- **`overage: 'first' | 'last'`:** with `models`, a soft limit's included amount picks the tier while it covers one
  whole call; past it, the call runs on the model it asked for (`'first'`, the default) or the cheapest (`'last'`).
- **The bill on `router-call`:** `bills` (each entitlement the call metered: `customer`, `entitlement`, `credit`,
  `mode`, `value`, `cost`, `price`, `overage`, `billed`), `billed` (its overage past what's included, after grants),
  and `margin` (billed less cost). `router.run` returns its totals (`calls`, `cost`, `billed`, `margin`) and a `run`
  id on every call's event; a meta `run` names a workflow across requests.
- **A call's bill from the engine:** `allow` and `settle` add each entitlement's line to an event object's `bills`
  list, when it has one (with `customer_type`: a vendor's lines are in `bills` but not in the call's `billed`).
- **A vendor's refusal says so:** its reason has `vendor` (Ex. 'vendor:anthropic'), so an app can tell its customer
  the limit isn't theirs.
- **Checks:** a price with `overhead_mul` needs a cost to follow (a `catalog`, an `overhead_cost`, or a currency), and
  a router field naming an entitlement only the vendor plan has is refused (it belongs in the `vendor` block).

### Docs

- Two new Router tutorial chapters, in TypeScript and Python: **12. Charging for it** (soft limits, `overhead_mul`,
  each call's bill, and the common ways to charge) and **13. Provider limits** (the `vendor` block: caps across every
  customer, and stepping down a tier when they're crossed).
- The README's first example charges what tokens cost plus 20%, and every doc and skill uses `cost` and the one rule.

### Upgrading

- **Step overrides:** `call.data`'s `requests`, `parallel`, and `budget` are now lists of `[customer, entitlement,
  hold]`, and requests are held until the call is sent (`settle_requests`). Overrides that keep the old shapes (one
  name) still work, but read the new ones if you replace one step and keep the defaults for the others.
- **Requests are counted when the call is sent:** while a stream runs, its request is held, not counted.
- **Margins and invoices can change:** a currency now costs its value (a `usd` entitlement's meter records cost), and
  a credit with both an exchange pair and its own `price` bills at its price.
- **Control-only limits:** give a rate limit a credit with no cost when another entitlement meters the same usage,
  so the cost is counted once.

### Tests

- Every router step under hard, soft, and observe limits, near and past them (`src/router/tests/modes.stof`), plus
  organizations sharing a pool, an org's shared cap, grants before billing, and prepaid credits with top-ups.
- `overhead_mul`, currency costs, and a currency's own price (`src/tests/pricing.stof`).
- `.github/check-versions.sh` runs the release's version checks in CI on every push.

## 0.9.0

### Added

- **Limitr Router:** the model calls your app makes, under your policy. Each call is identified (who it's for and
  which feature), priced from a model catalog, counted, and run through the policy's own hooks, which can allow,
  reserve, cap, or refuse it before it's sent and settle it after. It runs in your app with your provider keys, and
  Limitr is the only dependency. Two ways in, in both SDKs:
  - **Under a provider's SDK, in one line:** `new Anthropic({ fetch: router.fetch })` (or `new OpenAI(...)`) in
    TypeScript, or `anthropic.Anthropic(http_client=router.http_client())` in Python (`async_http_client()` for the
    async client; the client is made with the HTTP library the SDK uses: `httpx2` for Anthropic's 2.x and OpenAI's
    3.x, or `httpx`). The SDK keeps its key and its types, and a refusal reaches it as the provider's own error (a
    403). A request goes where the SDK sends it (its `baseURL`), and is priced as the catalog provider at that host:
    the OpenAI SDK pointed at Groq, xAI, DeepSeek, or a local Ollama is priced as that provider. Requests to anything
    but a model endpoint pass through unchanged. `x-limitr-customer` and `x-limitr-feature` headers say who a request
    is for.
  - **Standalone:** `router.chat(request)` and `router.stream(request)` take Stof's common request format (`model` is
    `'anthropic/claude-sonnet-5-5'`) and call the provider directly. Breaking out of a stream closes the call, so what
    the policy held is released.

  `limitr.router({ keys, customer, feature, providers, hosts, requestKeys, timeout })` (snake_case in Python) loads
  the AI package and the Router module the first time. Keys stay Stof secrets: the policy uses them but never reads
  them. A key given here goes only to its provider's hosts (the catalog's, or `hosts`), and wins over the one an SDK's
  request carries there; anywhere else, the request's own key is used, for that host only. `router.catalog()` gives
  the catalog as plain data (providers, models, and prices), the policy's entries over the bundled ones.
- **Calls through a provider's SDK are retried by the SDK, not the router as well:** a forwarded request gets
  `retries: 0` (`router.forward_options`, which a policy can override), so a rate limit or an outage is retried once
  by the SDK (honouring `retry-after`) instead of up to three times by the router for each of the SDK's tries.
  `router.chat` and `router.stream` keep the AI package's retries and `fallback` models.
- **Model tiers (`router.models`):** models listed best first ('provider/model'); a call to one of them runs on the
  first, from its own model down, that its tokens and budget entitlements can give the whole `max_tokens` it asked
  for, each tier priced at its own prices, and trimmed on the first that fits at all when none fits whole. Per tier
  entitlements (`budget: { 'anthropic/claude-opus*': 'opus_spend', '*': 'spend' }`) make the limits and caps a policy
  already has into the routing. The models after the call's are also its `fallback` when its provider keeps failing.
  Models not in the list are left alone, a lambda can give the list for each call, and a request's meta
  `fallback: false` keeps a call on its model. The event's `fell_back_from` says what a moved call asked for. The
  steps (`choose_model`, `tiers_for`, `use_model`, `hold_spend`) are router functions a policy can override.
- **Refusals that no wait fixes say so:** a call whose input alone is more than a resetting token or budget limit's
  whole amount is refused as a 403 that names the limit (before, a 429 that an SDK retried forever), and a call that a
  customer's cap or the governor held back while the entitlement had room says so (`held back by a cap or the
  governor`), without the entitlement's reset time as `retry_after`.
- **TypeScript event handlers get objects (breaking, with a bridge):** `addHandler`'s handlers now get each event as a
  plain object (`value.customer`, `value.cost`), as Python's handlers get dicts, instead of JSON text. Code written
  for 0.8 keeps working: an event's hidden `toString()` gives its JSON, so `JSON.parse(value as string)` (and the
  `typeof value === 'string'` check) still read it, and `value` is typed `any`, so `value as string` still compiles.
  That bridge is deprecated and goes at 1.0; drop the `JSON.parse` when you upgrade.
- **Request copies keep their functions where they are:** the router copied a request (with meta, or a fallback)
  deeply, which copied the functions in its tools onto the router, so it offered them on every later call. It copies
  only the request's own fields now.
- **Router errors you can act on:** `router.chat` and `router.stream` throw a `LimitrRouterError` (TypeScript and
  Python; in Python it's a `ValueError`) with the AI package's error whole: `kind` (`'denied'` for a refusal),
  `message`, `status`, `retry`, `retryAfter` / `retry_after`, and a refusal's `reason`. Before, the error was a string
  with the engine's call chain in it.
- **Agents under the policy: `router.run`** (TypeScript and Python) runs a request as an agent: it calls the model,
  runs the tools it asks for, sends the results back, and repeats until the model is done, with each turn a call under
  the policy. The tools are written in the app's own language (`tools: { weather: { description, schema, run } }`),
  and the run comes back with its text, conversation, usage over every call, turns, tool calls, and why it stopped
  (`'denied'` when the policy refused a turn, which ends the run instead of throwing). A tool can call the policy
  that's running it (in Python too: the package now needs Stof 0.14.5).
- **Python event handlers can call the policy:** a handler runs while the engine call that sent the event waits for
  it (still before that call returns), so it can read or change the policy, Ex. upgrade a customer when a limit is
  reached. Before, a call back into the engine from a handler raised.
- **Tools from the policy, the app, or a request, in every way in:** a policy's `tools` section holds `#[tool]`
  functions (at any depth, so tools can be parsed into it), and a capability is a tool too unless it says
  `tool: false`. Any tool can name an `entitlement`: a feature gate (nothing is counted) that decides who's offered it
  and refuses a call once it's gone. `router.run` offers the policy's tools beside the app's own (`policy_tools` to
  narrow or turn them off), `router.chat` and `router.stream` offer them when asked, and `router.tools` /
  `router.runTools` (`run_tools`) put them in a request made with any provider's SDK: the tools in its format
  (Anthropic, OpenAI Responses and Chat, Gemini), and the results of the calls the model makes. Each tool call sends
  a `router-tool` event. Tool names must be unique, and a tool naming an unknown entitlement is refused when the
  router loads. A capability's `entitlement` gates the app's `run_capability` for a customer too. The Claude Agent
  SDK recipe's `policyTools` / `policy_tools` give an agent the policy's tools as an in-process MCP server.
- **`router.listen`** (TypeScript on Node, and Python) starts a server on the app's machine for clients that can't
  take `router.fetch`, Ex. the Claude Agent SDK, which runs Claude Code as a process of its own: point its
  `ANTHROPIC_BASE_URL` at the server and name the customer in `ANTHROPIC_CUSTOM_HEADERS`, and each of the agent's model
  calls goes through the router. The Claude Agent SDK recipe's `governed` takes `tokens: null` to leave model calls to
  the router, and `live-router.mjs` checks the pair live.
- **A Router tutorial** in both SDKs (`tutorial/router`): eleven short chapters, from a first call to your own models,
  tools, agents, and the Claude Agent SDK, each with a spot to paste a key, and run in CI against a stand-in API (the
  Agent SDK chapter, which needs Claude Code, has a live check instead).
- **A live catalog from Limitr Cloud:** a `router-catalog` record over the Cloud connection (the SDKs now accept it)
  gives the router a catalog read between the policy's `router.catalog` and the bundled one, so prices and models
  change without a release (`LimitrRouter.set_catalog`). It's checked first (one that doesn't is logged, and the one
  before stays), kept across policy updates, and given to a router made after it came.
- **Your own models and providers:** a router's `providers` can take a model of your own: a function that takes
  the call and gives its events (an async generator in TypeScript, a generator in Python), or settings with it as
  `run`, priced in the policy's `router.catalog` and under the policy's hooks, limits and tiers like any provider. A
  model the catalog doesn't have is refused saying where its price goes, a catalog price with an unknown name (a
  typo) is refused when the policy loads, and `src/router/catalog/README.md` is a guide (and template) for adding a
  provider to the bundled catalog.
- **A reset schedule named alone** (`reset_sch: 'monthly'`, `'weekly'`, `'quarterly'`, `'yearly'`, `'semiannual'`)
  starts at the beginning (the 1st, Monday, Jan 1). Validation already took them, but the first call that needed the
  period failed.
- **Refusals that reset:** the router's requests, tokens and budget steps refuse a used-up limit as a rate limit (a
  429 with `retry-after`, which SDKs retry on their own) only when it resets within a minute; one that resets later
  (Ex. monthly) is a 403 that carries `retry_after`, so an SDK doesn't retry it for nothing. A budget by the minute
  is now `'spending too fast'` as a rate limit, like requests and tokens.
- **Request meta (`x-limitr-meta`):** through a provider's SDK, the `x-limitr-meta` header (a JSON object) is the
  call's meta, as `router.chat`'s `meta` is. It only tightens: `max_cost` (USD) caps the output so the call costs no
  more (refusing one whose input alone does, and with `models` passing over tiers that can't fit it whole),
  `fallback: false` keeps the call on its own model, and `tags` go on the call's event. Meta that isn't valid is
  refused, saying why.
- **`fit(id, entitlement, value, context)`:** the most of `value` that `check()` allows right now, counting holds,
  caps and the governor (which `allowance()` doesn't count): for sizing a call that doesn't fit whole.
- **`catalog` credits:** a credit with `catalog: 'tokens'` (or one kind: `'input'`, `'output'`, `'cache_read'`,
  `'cache_write'`) takes its overhead from the call's prices instead of a fixed rate: the call's context carries
  `prices` (USD per million tokens by kind) and its token counts, and each unit costs the call's rate for its kind.
  Limitr Router passes them from its model catalog (`self.call_context(call)` in a hook), so one token credit costs
  what each model's tokens do, and margin follows. The customer's price stays the credit's own.
- **Default router hooks:** `router: { requests: 'calls', parallel: 'concurrent', tokens: 'tpm', budget: 'spend' }`
  limits requests, calls at once, tokens, and spend with no hooks written. `requests` counts one per call (a 429 with
  `retry-after` past a limit that resets, a 403 past one that doesn't); `parallel` holds a slot per call while it
  runs (a 429 when none is free); `tokens` (or `input_tokens` and `output_tokens`, each kind apart) caps the output
  at the tokens left, holds them, and settles at the tokens used; `budget` caps each call's output at what's left, holds room for it, settles at what it cost, and gives
  the room back when it fails (any entitlement whose credit converts from USD). `hold: 0.95` holds the predicted
  cost instead of the most a call can cost. Each names an entitlement, an object of them by model, or a lambda of the
  call. When a cap or the governor leaves less than the entitlement, the tokens and budget steps trim the call to
  fit instead of refusing it. The steps are functions on the router (`limit_requests`, `hold_parallel`,
  `hold_tokens`, `hold_budget`, ...): a policy replaces one by
  defining it in its router section, or a whole hook by defining `before`, `after` or `error`, as before.
- **Input estimates learn from the provider:** where a model's input count is an estimate (Ex. Claude's), the router
  corrects it by what the provider reported for earlier calls to the model, with an `Estimate` per model (the same
  one entitlements use): a fixed part (its framing) plus a share of the estimate, kept across policy updates. So
  `call.input`, `call.cap(...)` and `call.worst_case()` are right after a model's first call for prompts of that size,
  and within a few percent for any size after calls of two sizes, and a budget that caps and holds stays within it.
- **`Estimate.fit_after`:** the calls an estimate needs before it uses its learned line, over `FIT_SAMPLES` (5), for
  an amount that follows its basis closely (the router's input counts use 2). `count: 'api'` on a provider still counts
  exactly from the first call.
- **Currencies are credits:** a limit or topup can use a currency from the exchange table (`usd` is always there, or
  a pair the policy adds, Ex. `euro`) as its credit without declaring it: `spend: { limit: { credit: 'usd', value: 5
  } }`. The credit is made when the policy is checked or an override uses it (label `USD`, `from_exchange: true`),
  and a cap in it still counts every credit that converts into it, as before.
- **The `default` customer:** a call that names no customer (no header, option, request metadata, or
  `router.customer`) is for `default`, made on the policy's default plan the first time a call needs it. So
  `Limitr.new()` and `limitr.router()`, with no policy and no customers, report every call through a provider's SDK
  (its `router-call` event: tokens, cost, and outcome). A customer a call names is never made for it.
- **`policy.router`:** the router's section of a policy. Settings: a default `customer` and `feature`, what to do with
  a model the catalog doesn't have (`unknown: 'refuse'`, the default, `'price'` at `unknown_prices`, or `'reported'`
  at the cost its provider reports), a
  `vendor_plan` that gives each provider a vendor customer (`vendor:anthropic`) for limits and analytics across every
  customer, `catalog` entries over the bundled ones (Ex. a negotiated rate), and `content` (off by default). Hooks:
  `before(call)` returns a reason to refuse (or `{message, retry_after}`, so the caller learns when to try again: a
  `retry-after` header on the 403 a provider's SDK gets; add `kind: 'rate_limit'` and it's the provider's 429
  instead, which SDKs retry on their own after that wait), `after(call)` settles, and `error(call)` releases what
  `before` held;
  `before` is always followed by one of the other two, even across a policy update: a call that's open when one
  arrives (Ex. a stream) finishes under the hooks it started with. Each hook gets the call: `customer`, `vendor`, `feature`,
  `provider`, `model`, its counted `input`, the catalog `entry`, and after it, `usage` and `cost` in USD, with helpers
  to cap its output (`cap`, `tokens_for`, `max_tokens`) and price it (`price`, `worst_case`). A policy with no hooks
  allows every call. Limitr Cloud loads, checks, and updates the section like any other part of the policy, and keeps
  each policy's providers across an update.
- **The `router-call` event:** one per call when it's over, with who, what, tokens, cost in USD, time, and how it
  ended (`ok`, `refused`, `error`, `cancelled`), and how its cost was found (`priced_by`: `catalog`, `reported`, or
  `unknown_prices`). It carries no prompt or answer text unless the policy sets
  `router.content: true`.
- **The model catalog (`src/router/catalog`):** one file per provider with everything about it: its adapter, URL,
  hosts, key name, and models with prices in USD per million tokens (cache reads and writes, long-prompt `tiers`, and
  announced `changes` that apply from their date), with the source and the date they were checked. A price can be a
  Stof function of the call, for one that changes (Ex. by the time of day), in the bundled catalog or a policy's. Adding a provider
  is a file and an import line; the SDKs read it all from the module and keep no provider details of their own:
  - **Anthropic:** Claude Fable 5.2, Opus 5.5, Sonnet 5.5, and Haiku 5.5 (with its long-prompt tier), with 5-minute
    and 1-hour cache writes.
  - **OpenAI:** GPT-6.2 Astra and Sol, GPT-6 Astra, GPT-6.1 Sol and Terra, and GPT-6 Luna, at Standard processing,
    with 30-minute and 12-hour cache writes (the 12-hour ones priced apart once Stof reports them, after 0.14.2) and
    the long-context prices for a prompt over 272K tokens. OpenAI hasn't published
    GPT-6's tokenizer, so their input counts before a call are estimates.
  - **Google Gemini (AI Studio):** Gemini 3.8 Flash (its introductory price until 2027, then the standard one), 3.5
    Flash-Lite, and 3.1 Pro (with its long-prompt tier).
  - **xAI:** Grok 4.7. xAI doesn't publish its prices over 200K tokens, so they're priced at the standard rate.
  - **DeepSeek:** V4.1 Flash and V4 Pro, at half price outside its peak hours (a price that's a function of the
    time). Its Anthropic-format API is priced as DeepSeek too.
  - **Groq:** GPT OSS 120B and 20B.
  - **Mistral:** Mistral Large 4 and Small 4, found by their aliases too (Ex. `mistral-large-latest`).
  - **Cerebras:** GPT OSS 120B and Qwen 3.8 27B, at its Developer tier prices.
  - **Together AI and Fireworks AI:** their most used serverless models (GLM 5.3 and 5.3 Flash, DeepSeek V4.1 Flash,
    Kimi K3 and K3.1 Pro, and Qwen3.6 Plus on Together, MiniMax M3 on Fireworks), with cache reads. Their other
    models follow the policy's unknown-model setting, or its own catalog entries.
  - **OpenRouter:** priced by the cost it reports with each call (`reports_cost`), so every model it has works with
    `unknown: 'reported'` and no catalog entries (with your own provider key on OpenRouter, the figure is only its
    fee).
  - **Model aliases:** a model can list `aliases`, other names it's found by (a dated ID, a '-latest').
  - **Ollama, vLLM, and LM Studio** on this machine: no key, and every model free.

  The catalog has a version, and a policy whose catalog is another major version than the router reads is refused.
- **Tests that walk the catalog:** the engine's (`src/router/tests/catalog.stof`) check every provider's file and price
  a call to every model; each SDK's (`typescript/recipes/router`, `python/tests/test_router.py`, the same tests by the
  same names) send a call through every provider's SDK to a stand-in API, whole and streamed. A new provider file is
  tested without a new test. AGENTS.md has the plan for where each kind of test goes.

### Changed

- **Events whose value is a map reach the app as JSON text**, like events whose value is an object (they arrived as
  a JavaScript `Map` or a Python `dict`). The engine's own events are objects, so they're unchanged.
- **Stof 0.14:** the TypeScript SDK depends on `@formata/stof` `^0.14.5` and the Python SDK on `stof>=0.14.5,<0.15`,
  and the engine is compiled with the stof CLI 0.17.5. The engine and the SDK APIs are unchanged, and every existing
  test passes as before. What the SDKs get from Stof:
  - **Faster decisions:** Stof 0.13's runtime is 2 to 3 times faster on most benchmarks, with collections in about half
    the memory; 2,000 Limitr decisions went from 2.5 s to 1.3 s.
  - **Freed documents (0.14.1):** a policy or customer document you stop using is freed in JavaScript and Python, even
    when its library functions refer back to it, and JavaScript's `dispose()` is safe to call twice.
  - **Calls side by side (0.14.3):** a Python call lets go of the engine while it waits on the network, so one
    `Limitr` serves model calls from many threads at once (a router's streams don't wait for each other), and calls on
    one engine in either SDK are whole between their waits.
  - **Waits that wake on events (0.14.4):** a call waiting on the network or a timer sleeps until it's ready, with
    nothing polling, and JavaScript hands the engine straight to the next waiting call while still giving the event
    loop a turn at least every 10 ms. 100 streams at once through `router.fetch` (200 chunks each, 10 ms apart) went
    from 111 s to about 15 s.
  - **Rate limit refusals (0.14.4):** a `before` refusal with `kind: 'rate_limit'` reaches a provider's SDK as its
    429, which the SDK retries on its own.
  - **Forwarded options, thrown values, and Python callbacks (0.14.5):** `ai.forward` takes the router's request
    options (its retries and fallback), a failed call carries what the engine threw, and a Python tool can call back
    into the policy that's running it.
- **Two Stof changes can affect a policy's own Stof code** (its functions, not its fields), as of Stof 0.13; the
  engine itself needed no change:
  - **Indexing is by key:** `m[k]` is `m.get(k)` and `m[k] = v` is `m.set(k, v)`, so `m[0]` on a map or an object is
    the key `0`, not its first entry. Use `m.at(0)` for an entry by position (a list's `l[0]` is still by position).
  - **Assignment gives a variable a new value:** after `let a = [1]; const b = a; a = [9];`, `b` stays `[1]` (it was
    `[9]`), and assigning a list parameter no longer changes the caller's list. Changes in place (`push_back`, `+=`)
    still show wherever the list is held.
- **The TypeScript SDK imports in about 16 ms instead of about 120 ms:** the compiled engine and modules are in the
  package as base64 text instead of a number array, and each is decoded the first time it's needed: the engine when a
  `Limitr` is made, and a module only when a policy uses it (`limitr.network()`, `limitr.router()`), so an app that
  doesn't use one never decodes it.
- **The compiled engine and modules are about a tenth the size:** they're compressed (Stof's `bstz`), so
  `typescript/limitr.ts` is 260 KB instead of 2.1 MB, and the Python SDK's engine is 98 KB instead of 900 KB and its
  Network module 84 KB instead of 684 KB. The Python files keep their names (`engine.bstf`, `network.bstf`, and the
  new `router.bstf`); Stof reads the compressed format under the `bstf` name.
- **The Stof package (`limitr.pkg`, `stof add`) includes the Router module.**
- **The Python skill says Python 3.9+,** as the package requires (it said 3.8+).

### Fixed

Found in a review of all of Limitr's Stof, each with a test that fails without its fix.

- **Limitr Network:**
  - A revoked or cancelled voucher stays ended: an update with a higher `seq` can't bring it back, at the provider or
    at its state operator.
  - An ended or expired voucher is refused on every route, including routes nothing meters.
  - The replay window is by request number: a number that came early can't be accepted again once later numbers
    pass it.
  - With a strict state operator, the adjust a refused claim carried (what earlier requests spent beyond what they
    held) is settled with the refusal, not sent again and counted twice, and the refusal's receipt is current.
  - A refused `connect()` (Ex. a reconnect) or `update()` leaves the connection as it was. A granted reconnect
    cancels the old voucher at the provider.
  - A URL with user info (`http://localhost:x@elsewhere.example`) isn't taken as this machine.
  - A namespaced operator role (`acme.com/audit`) stays one name in the signed terms.
  - A provider's logic that's only checked (by `valid()`, and by a consumer before it signs a voucher) is sealed with
    nothing it can reach right after it's parsed (`<Network>.confine`). Unsealed, its functions were found by
    attribute while it was checked, so Ex. a `#[limitr_valid]` or `#[network-receipt]` function in a provider's logic
    could run for the consumer, with the consumer's access.
  - A request whose `max` isn't a number, or a message with no `issued` time, is refused rather than failing.
- **The engine:**
  - A call the hard limit refuses takes none of the governor's tokens.
  - `create_customer_override` copies every field of the current limit it doesn't set (its governor, `minimum`,
    `grants_apply`, and `hard_trailing` were dropped), and `increment` defaults to 1.
  - A notification with a type of its own keeps it: its `matches` and `fire` (its own or its type's) are called, and
    it isn't cast to `Notification`.
  - A negative price makes `valid()` return false with a message, not throw.
  - Pricing tiers must each cover their own range: `valid()` refuses more than one open-ended tier (`up_to` null) or
    two tiers with the same `up_to`, instead of quietly dropping or keeping one. A policy that had them needs them
    fixed.
  - A spend cap's ceiling is in its own credit's units: it was read in the units of the entitlement's credit, so Ex. a
    $2.50 cap on a credit counted in whole units (`stof_units: 'int'`) stopped calls at $2. `Cap.ceiling(policy)` gives
    it, and `Cap.remaining(policy)` takes the policy in place of the units.
  - Grants in a credit with no price follow `expires_first`.
  - A call the governor refuses isn't added to the meter's history: the history is usage, so `rate()`, the EWMA, and
    `projected_exhaustion` don't count demand that never ran (a client retrying in a loop made the limit look closer
    than it was). The refused amount is still in the governor event (`governor.requested`).
  - Margin revenue prices overage through an exchange pair, as events do.
  - `value(id, entitlement, percent = true)` is null for an entitlement with no limit (Ex. a flag), not an error.
  - `create_customer` on an existing ID drops its old metadata, and changes its plan the way `set_customer_plan`
    does. `set_customer_refs` sends `customer-set`.
  - `acceleration()` compares the two most recent intervals.
  - An event's object is dropped even when a handler throws, and an event skips a handler whose object was dropped
    while it was on its way.
- **The Router:**
  - A policy update that doesn't check out changes nothing: the router keeps its hooks.
  - A hook that sends a call to another model has it priced and reported as that model.
  - `unknown_prices`, and a policy catalog's models, need an input and an output price, and `vendor_plan` must be a
    plan in the policy.
  - Hosts the app gave (`set_hosts`) stay through a policy update.

## 0.8.10

### Changed

- **Stof 0.12:** the TypeScript SDK depends on `@formata/stof` `^0.12.0` and the Python SDK on `stof>=0.12.0,<0.13`,
  and the engine is compiled with the stof CLI 0.15.0. Policy logic gets Stof's expression bodies
  (`fn margin(x: float) -> float x * 0.8`), `"""` strings with `${..}`, and the full semver `ver` library
  (`matches('^1.2')`, `compatible`, `is_prerelease`, `bump_major`/`minor`/`patch`). One behavior change in Stof: `ver`
  values now compare by semver precedence, so a pre-release is lower than its release (`1.0.0-rc.1 < 1.0.0`) and build
  metadata no longer counts for `<` and `>`. The engine doesn't compare pre-releases or builds, so this only changes a
  policy that does. No change to policies or the SDK APIs otherwise.

### Added

- **The engine as Stof package files on each GitHub release:** `limitr.pkg` (its files, for `stof add` and
  `import '@..'`) and `limitr.bstf` (the engine and the Network module parsed into one document, for hosts and
  embedding), both made by `stof pkg` from `pkg.stof`, which now lists what goes in (`include`: the engine and
  `pkg.stof`, not the SDKs). The release workflow checks that both load, never replaces one already on the release
  (they're pinned by sha256), and prints each file's sha256 in the run's summary.

## 0.8.9

### Fixed

- **A meter that had a reservation broke after its customer was loaded again.** A meter's `holds` (its reservations)
  is a map, and JSON has no maps, so a customer that went through JSON came back with `holds` as an object: reading
  that meter (`value`, `allow`) or settling a hold that was open failed with "cannot cast obj to map". It happened on
  every reload from Limitr Cloud (an app restarting, or another instance loading the customer) and when an app saved
  a customer (`customer()`) and set it again (`setCustomer` / `set_customer`). `set_customer` and
  `update_customer_internals` now turn the holds back into maps, so open holds still take room and settle. Two new
  tests in `src/tests/reservations.stof` (397 pass).

## 0.8.8

### Changed

- **Stof 0.11.6:** the TypeScript SDK depends on `@formata/stof` `^0.11.6` and the Python SDK on `stof>=0.11.6`, and
  the engine is compiled with the stof CLI 0.14.5. Policy logic gets Stof's function signature types
  (`fn(str) -> str`), `!` (not null) inside tuples and on union members, and by-character string functions
  (`char_len`, `chars`, `char_at`, `char_index_of`, `char_substring`). Also fixed in Stof: a name in policy logic that
  starts with `null`, `true`, or `false` (Ex. `nullable`) failed to parse, and a document made with no source crashed
  on its first `get` or `set`. No change to policies or the SDK APIs.

### Added

- **Python recipes** (`python/recipes/`, the same as the TypeScript ones): `claude-agent-sdk` (govern agents built on
  the Claude Agent SDK: hide tools by plan, decide and count every tool call, meter every model response, stop a run
  when its tokens run out) and `claude-messages` (govern Anthropic SDK calls: offer only the tools a customer can use,
  cap `max_tokens` at what's left, hold room while a call runs, record the real usage). Each has tests against the
  real engine with fakes for the API (no key needed); CI runs them on Python 3.10 and later.
- **Benchmarks** (`bench/`): `overspend.mjs` runs 60 agent tasks against one 1M-token allowance, checking then
  recording (2.1M tokens used) and with Limitr's reserve and settle (about 0.95M, 27 tasks run, the rest held back);
  `latency.mjs` and `latency.py` time `allow()`.

### Docs

- **README** (GitHub, npm, and PyPI): leads with what Limitr is, a "How it runs" diagram of the engine in each service
  and Limitr Cloud, and why it's flexible, with the benchmark.
- Tutorial chapter 8: the expected output matches what the program prints (one line).

## 0.8.7

### Added

- **Limitr Cloud in Python:** `Limitr.cloud(token)`, the same protocol and behavior as the TypeScript SDK. The policy
  comes from Cloud and follows what you publish, live; a customer the engine hasn't seen is loaded from Cloud the
  first time a call needs it (with the customers its refs lead to); usage and customer changes go back through
  Cloud's handlers over a WebSocket, batched (`batch_ms`) and numbered, so a copy Cloud sends back never sets a meter
  back; topups are charged by Cloud before they're granted. Calls are refused while disconnected
  (`deny_unconnected=True`, the default, with the decision's reason `unconnected`), it reconnects on its own and
  says which customers it holds, and `close()` sends what's still batched. Options match the TypeScript SDK in
  snake_case (`policy`, `ws_address`, `ticket_address`, `connect_timeout`, `validate`, `http_hosts`,
  `max_execution_time`). Also `connected`, `add_cloud_customer`, and `flush_cloud_batch`. A reader thread receives
  (and reconnects), a worker thread handles what it receives in order, and a keeper thread pings; every engine call
  still runs in-process behind the lock. New dependency: `websockets>=13` (pure Python). 13 tests against a fake
  Cloud (`python/tests/test_cloud.py`), `python/tests/live_cloud.py` for a check against the real one, and checked
  against the Limitr Cloud server itself (customers, usage, live policy updates, topups, and a TypeScript engine
  sharing the same customers).
- **Limitr Network in Python:** `limitr.network()`, the same API as the TypeScript SDK's in snake_case (`connect`,
  `update`, `trust`, `cancel`, `budget`, `identify`, `list`, `discover`, `handle`, `operate`, ...). The Network module
  is compiled next to the engine (`python/limitr/network.bstf`, from `project.stof`) and loaded the first time a
  policy uses it. In place of web-standard requests and responses it has `Request` and `Response` (from `limitr`),
  `network.wsgi(work)` (handle() as a WSGI app, for gunicorn, waitress, Flask, or Django), and `network.serve()`
  (the standard library's threaded WSGI server, for demos, tests, and local tools); the work gets a `NetworkCall`.
  On a `Limitr.cloud()` engine, Limitr Cloud is an operator over the engine's connection, as in TypeScript. Python
  and TypeScript speak the same protocol, so either side can be either language. 11 tests
  (`python/tests/test_network.py`), including Cloud as an operator over a fake connection; also checked against the
  Limitr Cloud server (identity and a budget at its operator).
- **The Python Network tutorial** (`python/tutorial/network`): the 7 chapters of the TypeScript track, with Python
  programs run by the tests like the main tutorial's, and a two-process demo (`python/demos/network`).
- **The Python SDK needs stof 0.11.5,** where a document call lets other Python threads run while it runs. Before, a
  call whose request reached a server in the same process (a Network provider and consumer in one program, or a test
  server) waited out its timeout, and a slow call held up every other thread (a web server's other requests, the Cloud
  connection's reader).
- **The Python tutorial** (`python/tutorial`): the 15 chapters of the TypeScript tutorial, with Python programs.
  Every program runs in the tests and must print what its chapter says (`python/tests/test_tutorial.py`).

### Changed

- **`Limitr.cloud` says why Cloud refused it:** when Cloud turns the token down (Ex. a revoked key, or a
  workspace plan without connected engines), both SDKs still return nothing, and now log Cloud's reason with the status
  (`console.warn` in TypeScript, a `limitr` logger warning in Python) instead of failing silently.
- **CI on every push and pull request to main** (`.github/workflows/ci.yml`, separate from the release workflow): the
  engine's Stof tests with leak checks, the TypeScript build and recipe tests, and the Python tests (tutorials
  included) on Python 3.9 and 3.13.
- **The release workflow compiles the engine** from `src/spec` (`stof run project.stof`, on a pinned stof CLI) before
  it builds, tests, and publishes each SDK, so a published package always matches the spec. Its version check also
  covers each SDK's own version constant (`LIMITR_SDK_VERSION`, `SDK_VERSION`), and the Python tests check the
  compiled engine's version against the package's.
- **The `limitr-py` skill:** the Python SDK for coding agents, like `limitr-ts` for TypeScript: the engine,
  customers, gating, flags and deals, reserve and settle, estimates, caps, events, state, Cloud, and Network. In
  `python/skill/limitr-py`, the Claude Code plugin (`npm run plugin` copies it), and `content/limitr-py.zip`.
- **Stof 0.11.5:** the Python SDK needs it (`stof>=0.11.5`), and the TypeScript package depends on `^0.11.5`. The
  stof skill in the plugin is synced.
- **The limitr-network skill covers Python** (`limitr.network()` in snake_case, `Request`/`Response`, WSGI, channels),
  and points to the Python tutorial track and demo.
- **README, rewritten in plain language** (GitHub, npm, and a matching one for PyPI): what Limitr does, a quick start
  with the policy in YAML and the same calls in TypeScript and Python, why teams use it, how it's different, the engine
  and Limitr Cloud, skills for coding agents, and Limitr Network.

### Fixed

- **TypeScript: a Cloud engine stopped reconnecting** after a failed reconnect, and could crash the process. When the
  connection dropped, one reconnect was tried: a network error there was an unhandled promise rejection (which ends a
  Node process by default) and stopped the ping loop that would have tried again. Reconnecting now retries with
  backoff (1 second, doubling to 30) until it's back or `close()` is called, one attempt at a time, and never throws.
  Checked against the Limitr Cloud server: stopped for a few seconds and restarted, the engine reconnects and its calls
  go on.
- **TypeScript: `LIMITR_SDK_VERSION` said 0.8.4.** It's the version the SDK tells Limitr Cloud in hello, and it hadn't
  moved with the package since 0.8.4. It's 0.8.7 now, and the release workflow checks it.
- **Tutorial chapter 13** said a Cloud policy can only reach api.limitr.dev by default; it's any public host
  (`httpHosts`), as the SDK has done since 0.7.

## 0.8.6

### Added

- **`limitr` for Python** (`python/`): the engine in-process, on the `stof` Python package. Same API as the TypeScript
  SDK in snake_case, with options as keyword arguments (`allow(customer, entitlement, value, detail=True)`): policies
  from Stof, YAML, JSON, TOML, a dict, or bstf; customers, plans, credits and exchange pairs, metering with decision
  details, reserve / settle / release, estimates, gives and takes, rules, spend caps and margins, features, events
  (handlers get dicts), capabilities and Claude tools, and state save / load. Sync calls, one at a time behind a lock,
  so a single `allow` is safe across threads, and events reach the right policy from any thread. A dropped policy is
  freed (its event handler holds it weakly). `project.stof` writes the engine to `python/limitr/engine.bstf` (`stof
  run`). 21 tests (`python -m pytest`). Limitr Cloud and the Network module come next.
- **Decision details on `allow()` and `check()`.** A new last parameter, `detail = false`: with it, both return a map
  instead of a bool, saying what was decided and why. `reason` is null when allowed, else one of `no_customer`,
  `expired`, `not_entitled`, `taken`, `no_scope`, `disabled`, `cap`, `governor`, `limit`, or `held`, so every way a
  call can be refused is told apart. The map also has whose meter it is, the call's value, and where the customer
  stands (after the call for `allow()`, as things are for `check()`): `used`, `limit`, `remaining`, `allowance`,
  `held`, `resets`, `access`, and `limit_source`, plus `cap` and `cap_customer` for a cap, and `available` for a
  governor. Without `detail` nothing changes: both still return a bool, and the hot path only adds a branch.
  16 tests in `src/tests/decisions.stof`.
- **A release workflow** (`.github/workflows/release.yml`), run only by hand, with a switch for npm and for PyPI. It
  checks the versions match (spec, `pkg.stof`, both SDKs, the plugin, and this changelog), runs the engine tests
  (`stof test`, with and without `--leaks`, on the released stof CLI), builds the TypeScript SDK and runs the recipe
  tests, builds the Python package and tests the built wheel, then publishes with trusted publishing (no tokens).
- **TypeScript:** `allow(..., force, detail)` and `check(..., overhead, detail)` overloads return a typed
  `LimitrDecision` (with `LimitrDecisionReason`) when `detail` is true. A call the Cloud connection check refuses
  reports `unconnected` or `no_customer`.

### Changed

- **Stof 0.11.4** (from 0.11.3), in both SDKs. Engine calls do about 13% less work (`allow`, with or without events),
  and in Python up to a fifth faster again with the wheels' faster allocator. Python host functions belong to each
  document and work from any thread, which the Python SDK relied on a workaround for. Arrow functions are now real
  closures (each keeps its own variables, ahead of its caller's); the engine and its tests don't depend on the old
  behavior (every suite passes), but a policy's own arrows that read a variable from where they're called should be
  checked.
- **Holds spend the governor.** `reserve()` lets a call in, so it now spends a governor's tokens for the amount it
  holds, like `allow()`. `settle()` trues them up to the real usage (below zero when the call used more, since it
  already happened, so the next calls wait for the refill), and `release()` gives them back. Before, a hold only
  checked the governor and `settle()` skipped it, so a rate limit metered only through `reserve()` / `settle()` never
  limited anything. A settle without a known hold (unknown or expired) spends nothing, a hold made when the period
  has ended but the meter hasn't reset spends nothing, and only hard limits are governed, as with `allow()`. 11 tests
  in `src/tests/stacking.stof`.

### Docs

- **Limitr with the Claude Agent SDK** (`typescript/skill/limitr-ts/references/claude-agent-sdk.md`): a recipe that
  governs agents with plain hooks and options, so `query()` stays as it is: tools a customer can't use are hidden
  (`features` into `disallowedTools`), each tool call is decided and counted in `PreToolUse` (denied with the
  decision's reason), each model response is metered from the stream (once per response ID, subagents included),
  and a run stops in `PostToolBatch` when its tokens run out. Typechecked against `@anthropic-ai/claude-agent-sdk`
  0.3.323, tested against the engine with the hooks' real input shapes, and checked live (a denied tool call's
  reason reaches the model; a run out of tokens stops before its next model request). The tested copy, its tests,
  and the live check are in `typescript/recipes/claude-agent-sdk/`.
- **Limitr with the Claude Messages API** (`typescript/skill/limitr-ts/references/claude-messages.md`): a recipe
  around each `client.messages.create` call and each tool use in the app's own loop: only the tools a customer can
  use are offered, the input is counted, a hard token limit caps `max_tokens` at what's left (less what calls in
  flight hold), room for the whole call is held while it runs and the real usage settled after (an API error
  releases it), and refused tool uses are answered with a `tool_result` carrying the reason. Typechecked against
  `@anthropic-ai/sdk` 1.8.0, tested against the engine, and checked live (a refused tool use's reason reaches the
  model; `max_tokens` keeps a call within the tokens left, and the next call is refused before the API). The tested
  copy, its tests, and the live check are in `typescript/recipes/claude-messages/`.
- **Skills:** the limitr skill points Python apps at the `limitr` package, the plugin's Stof skill is 0.11.4's, and the
  skill zips in `content/` match the skills (`limitr-ts.zip` now has the Claude recipes).
- **Stacking entitlements, in an order that never half-counts:** gates (`check`), then holds (`reserve`), then counts
  (`allow`), releasing the holds when a count is refused, then `settle`. Tutorial chapter 8 is rewritten around it,
  with the limitr skill's patterns and reservation notes, the limitr-ts skill, and 2 tests in
  `src/tests/stacking.stof`.

## 0.8.5

### Added

- **Limitr Network 0.1: the Limitr Network Protocol (LNP).** `src/network/` (see `src/network/SPEC.md`): one policy
  uses another's services and pays for them, peer to peer, with signed messages and no shared secrets. A provider
  publishes its terms from its policy; a consumer signs a voucher (a plan, a spend in runes, an expiry); the provider
  meters a voucher customer with the spend as a cap and grants the routes (and tools) its plan reaches; every request
  is signed, checked for replay, metered, and answered with a signed receipt. It's a module compiled next to the
  engine (`typescript/limitr.ts` exports `limitrNetwork`) and loaded only by policies that use it. Every shape is a
  Stof type with schemas (`src/network/spec/`), so the policy's `network` is checked like the rest of it (the
  policy's `valid()` runs it), and the whole protocol, HTTP included (`Http::fetch`, at most
  `network.request_timeout` and `network.max_response`), runs in the policy: an SDK in any language only holds the
  key, allows the hosts, and converts requests. Digests are plain SHA-256 of text (the terms travel as JSON text, so
  a voucher agrees to their exact bytes). URLs must be https (http only to localhost); peers check versions; every
  wire name derives from one constant (`limitr-network`). 75 tests in `src/network/tests/`, run by `stof test` with
  the engine's.
- **Routes and tools.** A provider declares **routes** (`network.provider.routes`: what a request may do; every
  request is checked and metered by its policy, whoever's code made it), and each is a tool on the consumer's side
  as-is (no Stof needed). A provider can also ship **tools** of its own (`network.provider.tools`, functions in
  `network.provider.logic`, Stof source that's part of the terms). They run on the consumer's side only when it
  trusts the provider's logic (`trust: 'logic'`; `'declarations'` is the default): parsed as untrusted source, sealed
  and confined (nothing of the consumer's policy, no hosts, only `<Network>.TOOL_LIBS`, `network.tool_time` per run),
  reaching the provider only through a gate, `self.api.call(route, args)`, which signs requests for that voucher only.
  With `may_call`, a trusted provider's tools can call the consumer's other connections' routes. A refused request is
  the tool's result (`{ "refused": { ... } }`, and a `network-refused` event); a failed tool is
  `{ "failed": { ... } }`.
- **Metering: a cap for each request, receipts after the work.** A request's work meters the voucher's customer like
  any Limitr customer (`allow()`, `reserve()`/`settle()`), and a cap the module puts on it for the request
  (`network_request`) measures what it spent. A route's declared `entitlement` is optional (metered before the work);
  without one the work meters, and a request nothing meters is free. With a state operator the request first holds
  what it may spend (the route's quote, its `hold`, or the voucher's spend times `config.hold`), and the cap enforces it.
  The consumer can cap each request (`connect(..., max)`, signed into it). Receipts are made after the work
  (`{ voucher, n, allowed, cost, body, spent, remaining, budget_remaining }`, `body` the response body's SHA-256),
  and the consumer refuses a 2xx response without a matching one. Hosts call `done(customer, n, body)` after the work
  (`serve(request, work)` does it all for a Stof function; TypeScript `handle` does it, one request at a time per
  voucher).
- **Terms in runes.** A provider's terms state its rune (`rune: { value, currency }`, from its exchange) and price
  each credit (and its tiers) through the exchange, the way the policy charges it.
- **Operators.** Optional parties both sides trust with roles (`network.operators`, at most one per role): `state`
  (voucher and budget state across any number of provider instances, `strict` by default or `bounded` with leases,
  fail-closed by default when offline; **budgets**: one spend across many providers), `identity`, and `discovery`
  are built; `revoke` and `payment` are contracts (in the spec) for the Cloud operator; extension roles are
  namespaced. Any policy can be an operator (`network.service`, the reference operator, serving state, identity,
  and discovery). An operator is named by its first key and can rotate it (`rotation(newKey)`, published in its
  manifest; policies follow the chain, and a chain that skips a key already followed is refused). An operator with
  `channel: true` is reached through the host instead of HTTP (TypeScript `limitr.network({ channels })`, a
  web-standard function; never a fallback to HTTP).
- **Limitr Cloud as an operator.** On a `Limitr.cloud()` engine whose workspace has Limitr Network, `limitr.network()`
  adds Cloud as `network.operators.limitr`, for each role it serves (state, identity, discovery) that no operator in
  the policy does, and carries its messages over the engine's WebSocket. A policy that names Cloud's operator itself
  keeps its entry and gets the channel. `limitr.network({ cloud: false })` opts out. (`Network.host_operator()` does
  this for any host-carried operator.)
- **Policy updates bring a module's part.** `update_policy_internals` runs every loaded module's
  `#[limitr_policy_updated]` (the policy, the update's policy). The Network module takes a new `policy.network` in
  place and keeps the policy's own state (key, identity, connections, budgets, a provider's leases, an operator's
  vouchers, budgets, and listings), so a policy published on Limitr Cloud changes running engines' networks without
  dropping a connection. The TypeScript SDK runs each module's setup again after an update. Each operator has its
  `name` (its key in `network.operators`, set on load): channels go by it.
- **Identity.** An identity operator signs "this key is <subject>" (`identify()`). A consumer sends its statement with
  every voucher; a provider requires one by default when it has an identity operator (`network.provider.identity:
  'auto'`, `'required'`, or `'optional'`, per plan with `identity_plans`; the terms say which), never lets a voucher
  outlast it, and its work sees who the consumer is (`metadata.network.subject`; TypeScript `call.subject`). A
  provider's statement goes in its manifest, and a consumer with `network.require_identity` connects only to
  providers its identity operator vouches for. An operator can require identity of providers, consumers, or both
  (`service.requires`, in its manifest).
- **Discovery.** A provider lists itself at a discovery operator (`list('public' | 'private', members, subjects)`,
  `unlist()`), and anyone searches it (`discover(query)`). Searches are signed, so private listings show only to their
  members (by key, or by who the operator identified), and results are the providers' own signed manifests, checked
  on the searcher's side, so an index can't forge one.
- **TypeScript: `limitr.network()` and `limitr.module()`.** `await limitr.network({ secretKey, name, channels })`
  loads the Network module (sealed) and gives this policy an identity; the secret key stays in the process, and the
  policy signs through a host function that signs only Network messages. Providers serve
  `network.handle(request, work)`, a web-standard handler (`Request` in, `Response` out, for Deno, Bun, Workers,
  Hono, Next.js, or Node with a small adapter), running `work` only for allowed requests (`{ route, customer,
  subject, query, body }`). Consumers `connect(url, plan, spend, expires, { budget, trust, mayCall, max })`, run the
  provider's tools as capabilities (`runCapability`, `claudeTools`), and `trust`, `update`, `cancel`, or read a
  `connection(name)`. Also `budget()`, `identify()`, `list()`, `unlist()`, `discover()`, `rotation()`,
  `refusal(result)`, `failure(result)`, `checkOperators()`, and `operate(request)` (a policy that is an operator);
  `LimitrNetwork.generateKey()` makes an identity up front.
  Every call sends a `network-receipt` event. `limitr.module(name, bytes)` is the general way to add a sealed module
  to a policy (Cloud documents get the same modules).
- **Demo, docs, and a tutorial track:** `typescript/demos/network/` (a weather service and an agent that buys
  forecasts from it, two processes); `src/network/README.md`; `src/network/PROTOCOL.md`, the wire format with test
  vectors (checked by `src/network/tests/vectors.stof`); `typescript/tutorial/network/`, seven chapters; and a
  `limitr-network` skill.
- **Customer expiry.** `Customer.expires` (ms), set with `set_customer_expires(id, expires)` (TypeScript
  `setCustomerExpires`): from then on the customer has no entitlements, so `allow()` and `check()` refuse. Its
  meters, grants, and caps are kept, and a later time (or null, never) gives its access back. For trials, temporary
  access, and Limitr Network vouchers.

### Changed

- **Stof 0.11.3** (`@formata/stof ^0.11.3`). The engine is compiled with it (`typescript/limitr.ts`); policies,
  customers, and their exports are unchanged. It has what Limitr Network's provider tools build on: parsing source
  from somewhere else as declarations only (the `untrusted` profile), confined seals that limit the libraries a part
  calls (`libs`), how long it runs (`time`), and the functions outside it that it may call (gates, `calls`), and
  (0.11.3) confined code that can't end its caller (`exit`), reach the host's environment, parse files or graphs,
  or keep running after it returns.
- The skills say Limitr needs Stof 0.11.3 or later, and the limitr-ts skill covers Limitr Cloud as an engine's
  operator. The `limitr-network` skill ships with the package (`skill/limitr-network`) and the Claude plugin.

### Removed

- **The old vouchers.** `Customer.ensure_voucher`, the `limitr_voucher*` metadata checks in `allow()` and
  `update_customer_internals`, and the TypeScript SDK's `addVoucher` and `limitr_v1_` customer IDs. They were left
  from an early Cloud proof of concept and never used; Limitr Network replaces them (`src/network/SPEC.md`).

## 0.8.4

### Changed

- **Stof 0.11.0** (`@formata/stof ^0.11.0`). For the engine:
  - **The sealed engine is sealed more tightly.** Code parsed into the document later (a policy, a Cloud
    function) can no longer change the engine's fields in place through a shared list or map, and assigning to a
    sealed field is refused before anything is written.
  - **Destructuring respects `#[private]`:** `const { field } = obj` from outside the object is `null`, like
    `obj.field`.
  - The engine is compiled with Stof 0.11 (`typescript/limitr.ts`). Policies, customers, and their exports are
    unchanged.
  - Stof 0.11 also adds keys and signatures (the `Key` library) and confined seals (`reads`, `hosts`) for code from
    somewhere else, which Limitr Network will build on.
- The skills say Limitr needs Stof 0.11.0 or later. The Stof skill (from `@formata/stof`) covers seals, keys, and
  confinement.

## 0.8.3

### Security

- **The engine is sealed.** The TypeScript SDK seals the engine's types (`LimitrTypes`) right after loading them,
  with Stof 0.10.10's sealing. A policy, a Cloud function, or anything else parsed into the document later can't
  change, remove, or replace the engine's functions, or declare a type with an engine type's name (Ex.
  `#[type] Limitr`); it fails with a "sealed" error and the engine is unchanged. Fields still change as the engine
  runs, and policies customize behavior the same ways as before: functions on their own typed objects (Ex. a
  credit's `overhead`), their own types (including subtypes that override engine functions, Ex. `Limitr MyLimitr`),
  and `#[init]` functions. The engine Limitr Cloud sends on first connect is sealed the same way.
- **Cloud policies stay off your private network.** `httpHosts: true` (the default) now means any public host:
  `localhost`, private network addresses, and the cloud metadata service are refused unless you list them in
  `httpHosts`. (`limitr.doc.allowHttp()` on a `Limitr.new` engine works the same way.)

### Changed

- **Stof 0.10.11** (`@formata/stof ^0.10.11`), for sealing. It also brings a memory limit on every policy call (256
  MB of growth, `limitr.doc.setMaxMemory(bytes)` to change it), private network addresses blocked for `Http`, and
  stricter HTML export.
- The skills say which version they describe (0.8.3) and the Stof version Limitr needs (0.10.11 or later).
- **The stof skill comes from Stof.** `@formata/stof` now ships its skill (`node_modules/@formata/stof/skill/stof`),
  so this package no longer copies it into `skill/stof`; it ships the `limitr` and `limitr-ts` skills. The skills
  say where to find it. `npm run plugin` (part of `prepublishOnly`) refreshes the Claude plugin's skills from
  `skill/limitr`, `typescript/skill/limitr-ts`, and the installed Stof package.

## 0.8.2

### Changed

- **Stof 0.10.9** (`@formata/stof ^0.10.9`). For the engine, that means:
  - **Memory stays flat.** Every `allow()` left about 14 KB in memory for the life of the engine, because Stof kept
    each object a call created and dropped. A long-running engine (Ex. a `Limitr.cloud` instance in a server) now
    stays flat however many calls it checks.
  - **Errors from policy functions say what went wrong.** When an entitlement's `enabled` rule or a credit's
    `overhead` function fails, the engine logs the error's message (Ex. "cannot multiply null: the right value is
    null or missing"), where it logged only an error code. The entitlement is still off, and the call still falls back
    to `overhead_cost`.
  - Policies can use what's new in Stof: messages on asserts (`assert_eq(total, 42, 'total after refunds')`), the
    message of a caught error (`catch (e, message)`), and `Infinity` and `NaN`. The Stof skill in the package covers
    them.
- The skills say which version they describe (0.8.2) and the Stof version Limitr needs (0.10.9 or later).

## 0.8.1

### Fixed

- **A meter kept across a plan change follows the new plan's credit.** `set_customer_plan` keeps a customer's meters
  (without `overwrite_meters`), but a kept meter stayed on the old plan's credit when the new plan prices the same
  entitlement on another one (Ex. a `subscription` on `pro_month`, then on `business_month`), so it was priced and
  limited as the old plan. The meter now takes the new plan's credit, and keeps its value.

## 0.8.0

### Added

- **Rules: one set of changes for many customers.** `policy.rules` holds named rules, each a set of the changes a
  customer can have of its own, in the same shapes: `given` (entitlement -> `{ plan? }`), `taken` (entitlement ->
  `{}`), `overrides` (entitlement -> `Limit`), and `caps` (name -> `Cap`), plus `prices` for Limitr Cloud's invoices
  (the engine doesn't read them), a `label`, and a `priority`. A rule has no customers or dates of its own.
- **`Customer.rules`** lists the rules that apply to a customer, set with `set_customer_rules(id, rules, event =
  true)` (TypeScript: `setCustomerRules(id, rules)`), which sends `customer-rules-set` (`customer`, `rules`,
  `previous`) and `customer-set`. Names the policy doesn't have are kept and skipped. Limitr Cloud sets them from
  contracts.
- **One order everywhere:** for access and for limits, the customer's own change comes first, then its rules
  (highest `priority` first, ties in the order the policy writes them), then its plan. A rule's gives and takes
  reach customers on its plan through refs (users on their org's plan), as the customer's own do; a rule's limit
  applies to the meter of the customer that has the rule, as an override does.
- **Rule caps keep usage per customer:** a customer's copy of a rule's cap is `caps['rule:<rule>:<cap>']`, made
  the first time it's needed, following the rule's definition (usage kept) when the policy changes it, and removed
  when the customer no longer has the rule. A `shared` rule cap on an org covers everyone who refs it.
- **`entitlement_source(id, entitlement)`** (TypeScript: `entitlementSource`) says where a customer's entitlement
  comes from: `access` (`given`, `taken`, `rule:<name>`, `plan`, `ref:<customer id>`, or `default`), `limit`
  (`override`, `rule:<name>`, `plan`, or null), and `customer` (whose meter it is). `rule(name)` returns a rule.
- **Validation:** a rule can't invent entitlements (a give or take needs a plan that defines it, and a named plan
  must define it), its limits and caps are checked like a customer's, its credits must exist, it can't carry dates
  (`expires_on`, `override_expires_on`), and its name can't contain a colon.
- **A semi-annual reset schedule:** `reset_sch: 'semiannual:M-D'` resets twice a year, on month M day D and six
  months later (Ex. `'semiannual:1-1'` is Jan 1 and Jul 1; a day past a month's end is its last day), for limits,
  credit packs, grants, and caps. `Limitr.reset_period_start(now, reset_sch)` gives any schedule's current period
  start. Limitr Cloud bills contract fees on it (a fee invoiced twice a year).

### Changed

- `update_policy_internals` with a whole policy (plans included) replaces the rules too (none when it has none).
  Customers keep their rule names.
- Cap IDs starting with `rule:` are reserved for rule caps: a customer cap with such an ID that no rule of the
  customer's defines is removed the next time the customer's caps are checked. Policies can't use `rules` at the top
  of `policy` for anything else.

### Fixed

- **A meter that resets and is metered back to the same value reports it.** A call that starts a new period (a reset)
  and leaves the meter at the value it had last period (Ex. a fee of 1 a period, or a subscription incremented by 1
  each cycle) sent no `meter-overage`, `meter-changed`, or `meter-reset`, because it compared against last period's
  value. A reset is always a change now, so hosts and Limitr Cloud see each period's usage.
- **A customer Limitr Cloud sends no longer sets back meters this engine changed since** (TypeScript SDK). Cloud reads
  a customer when it sends it; a call metered after that read used to be lost from this engine's meter until Cloud
  sent the customer again. The SDK now has an instance ID (in `hello`) and numbers each message that changes a meter
  (`seq`); Cloud says with each customer the last one it has (`cloud_seq`), and the SDK adds back the rest before
  loading it. Needs a Cloud server with `meter-seq`; with an older server, nothing changes.
- **A customer loaded from Limitr Cloud comes with the customers its refs lead to** (TypeScript SDK). An app that
  asked Cloud for a user got only the user, so a user on its org's plan was on the default plan (and without the
  org's gives, rules, and shared caps) until the app loaded the org itself. The SDK now loads a customer's refs with
  it, at any depth (up to 64), when they change, and before `ensureCustomer` creates a customer with refs.

## 0.7.5

### Added

- **Resets each billing period: `reset_sch: 'period'`.** A limit, topup (and its grants), or cap with this schedule
  resets when the customer's billing period starts again, not on the calendar or a fixed interval from first use.
  The period is the customer's new `period_start` and `period_end` fields: Limitr Cloud keeps them in step with the
  customer's ledger, and without Cloud you set them from your subscription with `set_customer_period`
  (TypeScript: `setCustomerPeriod(id, start, end?)`). `end` is optional (one plan period after the start). Past the
  end, the next period starts at the end and each after it runs the plan's `period`, the same boundary Cloud moves
  to, so a period is never reset twice. A customer with no dates follows the plan's calendar period (the 1st of the
  month, Jan 1, Monday, or midnight UTC). `resets()` gives the period's end. `Customer.billing_period(now, every)` and
  `Limitr.billing_period(customer)` return the period as `[start, end]`.
- **`<LimitrValidation>.valid_reset_sch`**: one check for every `reset_sch`, which now accepts `'period'`.
- **Exchange pair events.** `set_exchange_pair` sends `exchange-pair-set` (`name`, `value`, `currency`, and the
  `previous_value` and `previous_currency`, null for a new pair), and `remove_exchange_pair` sends
  `exchange-pair-removed` (with the rate it had), so a host or Limitr Cloud can record revaluations. Both take
  `event = true` (TypeScript: `setExchangePair(name, value, currency, event)`, `removeExchangePair(name, event)`).

## 0.7.4

### Added

- **TypeScript: the SDK tells Limitr Cloud its version.** `Limitr.cloud` sends a `hello` message with
  `LIMITR_SDK_VERSION` (now exported) before it asks for the policy, and Cloud replies with the features it supports.
  An SDK older than the server supports gets a clear `sdk-unsupported` message (logged with `console.error` and sent
  to handlers as `sdk-unsupported`) instead of a policy it can't load.
- **TypeScript: the SDK keeps its own engine on Limitr Cloud.** The SDK says in `hello` that it can take a
  policy-only push (`policy-source`). Cloud then sends the policy, its functions as Stof source (rollout rules, cost
  functions, capabilities, notifications, and the Cloud handlers), and the customers, and the SDK loads them into the
  engine it ships with, parsing the functions with its own Stof runtime. Before, Cloud's first push replaced the whole
  engine with the server's, so every SDK had to be able to read the server's engine version.
  A policy Cloud keeps as a Stof document is sent as the document itself (`source`, with its functions and
  capabilities in it), and the SDK loads it with `update_policy_internals(source, 'stof')`.
- **TypeScript: batched Cloud messages.** When the server supports it (its `hello` reply lists `batch`), the SDK
  collects usage and customer updates for `batchMs` (250 by default, `0` to turn it off) and sends them together.
  Cloud records each customer's batch at once. Batches are sent on `close()` too.
- **TypeScript: topups are paid before they're granted on Limitr Cloud.** When the server supports it (`topup-purchase`
  in its `hello` reply), `applyCustomerTopup` asks Cloud to buy the topup. Cloud charges for it, then sends the
  customer with the new grant, and the call resolves `true` once the grant is here, or `false` if the charge failed.
  A call that hears nothing back within 30 seconds resolves `false`; if Cloud did complete the purchase, the grant
  still arrives with the customer's next update. Before, the SDK granted the topup itself and Cloud charged after.
- **Policy updates carry `estimate_min_samples` and `hold_ttl`** (`update_policy_internals`), so a Cloud policy can
  set them.

### Changed

- **Requires Stof 0.10.8** (`@formata/stof` ^0.10.8). The engine is built with it, and Cloud policies can use what
  0.10.7 and 0.10.8 add: `List.map`, `List.filter`, and `List.any` with a function, async `#[run]` steps that are
  awaited, functions in definition order, the html and xml formats, and `Obj.set` / `Obj.unset`. With 0.10.8, an
  engine holds about half the memory it did.

- **TypeScript: Cloud policies can reach any host over HTTP by default.** `httpHosts` now defaults to `true` (it was
  `['api.limitr.dev']`), so policy capabilities can call the services they list. Pass a list of hosts to allow only
  those, or `false` for no network access. `Limitr.new()` policies still have no network access unless you call
  `limitr.doc.allowHttp(...)`.

### Fixed

- **Meter events carry the call's cap consumption.** `meter-changed`, `meter-overage`, `meter-reset`, and
  `meter-limit` are now sent after the call's caps are updated, so the customer in the event shows what the call
  added to each cap's `meter_value`. Before, they were sent first, and a host or Cloud that keeps the customer from
  the event kept every cap a call behind (Cloud's copies stayed at 0, so a cap never held across an engine restart or
  a Cloud edit).
- **TypeScript: a reconnected Cloud client stayed out of date.** After a dropped connection, the new connection had
  no subscriptions on the Cloud side, so published policy changes and customer updates stopped arriving. On
  reconnect the SDK now sends `hello` with the customers it holds, and asks for the current policy.
- **A plan with a trial and no subscription said nothing.** A `trial_period` delays the plan's subscription, so a
  plan without one is refused; `valid()` now says why (Ex. `Plan "team" has a trial period but no "subscription"
  entitlement for it to delay`) instead of failing with an empty message. Any credit or plan that fails validation
  without its own message now names itself.

## 0.7.3

### Fixed

- **TypeScript: a throwing event handler no longer fails the call.** An error thrown (or a promise rejected) in a
  handler reached the caller of `allow`, after the usage was already recorded, so a bug in analytics code looked
  like a failed call that had in fact been metered. Handler errors are now logged with `console.error`, the other
  handlers still run, and the call returns normally.
- **A reset schedule means it resets.** A limit, cap, or topup with `reset_sch` and no `resets: true` never reset.
  `reset_sch` now turns `resets` on: in validation, in `create_customer_override` and `add_customer_cap`, and when
  the engine reads limits, caps, and grants (so unvalidated policies, like plans from `set_plan`, reset too).
- **TypeScript: `runCapability` returns objects as records.** An object result came back as an internal node ID; it's
  plain data now (through the new `run_capability_json`). Text, numbers, and lists are unchanged.

### Added

- **Exchange pairs at runtime:** `set_exchange_pair(name, value, currency)` and `remove_exchange_pair(name)` in the
  engine, and `setExchangePair`, `exchangePair`, and `removeExchangePair` in TypeScript. A pair that doesn't reach
  runes (an unknown currency or a cycle) is refused, and the old rate stays.
- **The stof skill ships in the npm package** (`skill/stof`, copied from `skill/stof` in this repo at publish), next
  to the limitr and limitr-ts skills, so agents have the language reference for writing and overriding policies.
- Tests for capabilities, exchange pairs, reset schedules, and overriding engine functions.

### Docs

- **Overriding engine functions:** extend `Limitr` with a type (or put the function on the policy) and call the
  engine's version with `self.allow<Limitr>(...)`. Overrides keep the engine function's signature, since SDKs pass
  arguments by position.
- **Capabilities:** `#[run]` steps are plain functions that `await` async work inside (an `async fn` step is started
  without waiting for it).
- The TypeScript SDK comment on the call time limit says "in-process" instead of a timing figure.
- **AI pricing per model.** The skills and tutorial present a credit per model and direction (`sonnet_input`,
  `sonnet_output`) as the default for AI usage, with patterns for gating it (gate before and bill after, control in
  your own count next to per-model billing, one budget across models), and selling them as one abstract AI credit
  through the exchange. A cost function is for metering one unit across models.
- **The exchange** is documented as converting any credit into any other: abstract credits over discrete ones, prices
  set through the exchange, currencies, and live rates (`get_pair`).
- **Control and monetize** can share one entitlement; the docs say when to split them.
- **Capabilities** are described as general functions for the host app, services, and AI tools, including loading
  data from an API.
- Tutorial code samples are shorter per line and easier to read; chapter 4 no longer prints a date that changes
  every month.

## 0.7.2

### Fixed

- **Customer and alt IDs with a period are refused.** The policy finds customers by '.' paths, so before, an ID with
  a period (Ex. an email) created nothing usable, silently. `create_customer` and `set_customer` now return null,
  `set_alt_customer_id` returns false, and loading a customer or policy skips the ID, each with an error logged
  (`<Customer>.valid_id`). To use an email, replace its periods with your own placeholder, or keep it in metadata.
- **Calendar grants start in the current period.** A grant on a `reset_sch` schedule was reset on its first read,
  so a new `reset_mode: 'add'` grant doubled. Grants now record the current period when they're created.
- **Tool results are text.** `claude_tool_use` returned a number as a number when a capability's result came from a
  typed function; it's always a string now, as the Claude API expects.
- **Capabilities written in a policy** are named after their field in `claude_tools()` (before, their name was
  empty unless they were added with `set_capabilities`).
- **TypeScript:** `ensureCustomer` returns false when the customer couldn't be created (no plan resolves, or the ID
  has a period), and `loadCustomers` uses each record's own `id` when it has one.

### Changed

- **Included topups follow plan changes.** `set_customer_plan` now moves a customer's included topup balances to the
  new plan (no separate `ensure_included_topups` call). A balance carries into the new plan's included topup in the
  same credit, by that topup's new `plan_change` field:
  - `'top_up'` (default): raise the balance to the new topup's value, never lower it. Downgrades keep the larger
    balance, and moving between plans can't add more than the larger plan's amount.
  - `'replace'`: start over at the new topup's value.
  - `'keep'`: leave the balance as it is until the next reset.

  The grant then follows the new topup's definition (resets, expiry, rollover). Purchased topups stay with the
  customer and keep following the plan they were bought on. An included balance the new plan has nothing for, in
  that credit and for that customer type, is removed. Grants record the plan their topup came from (`Grant.plan`);
  grants from before 0.7.2 are treated as coming from the plan being left.
- **Docs:** the limitr skill corrects the shared cost function note (a shared `overhead` function's `self` is not
  the credit), the `internal-self-updated` event name, and removes a plan reuse example that didn't validate. The
  README and tutorial say "in-process" instead of timing figures, and the tutorial and skills no longer use an email
  as an alt ID.

## 0.7.1

### Changed

- **The npm package's README is the repository's README.** `npm run readme` (part of `prepublishOnly`) copies
  `README.md` and `LICENSE` from the repository root into the package, so the two can't drift apart. The README was
  rewritten, and the package now ships its license file.
- **npm package details:** a description, author, issue tracker, the `typescript` directory in `repository`, and
  more keywords.

## 0.7.0

Dynamic provider costs, reservations with usage prediction, feature flags with per-customer access, and memory-safe
API calls. Requires Stof 0.10.6.

### Added

- **Per-call overhead cost functions.** `Credit.overhead(units, context?) -> float` prices one call's provider
  overhead in runes. The default is `units * overhead_cost`. A credit in a policy can override it when the cost
  differs per call (Ex. per-model input and output token rates) or changes over time (Ex. a rate table that Cloud
  updates). `context` is the call's event data. If the function throws or returns a non-number, the fixed
  `overhead_cost` is used and the error is logged.
- **Actual cost on `allow()`.** `allow(..., overhead?)` takes the call's real cost (Ex. from the provider's
  response) and skips the cost function.
- **Overhead recorded per period.** `Meter.overhead` is the overhead actually spent this period, the sum of each
  call's overhead. It resets with the meter. Margin breakdowns read it, so a price change mid-period never re-prices
  earlier usage. Meters from before 0.7.0 (`overhead: null`) fall back to `value * overhead_cost`.
- **Overhead in events.** `meter-changed`, `meter-overage`, and `meter-limit` events carry `meter.overhead` (period
  total) and `meter.overhead_diff` (this call). `meter-governed` carries `meter.overhead`.
- **Price in events.** Meter events carry `meter.price_diff`: what the call is worth at list price, in runes (the
  billable units it adds past the limit, priced from the customer's tier position, before grants). Next to
  `overhead_diff`, every event has the call's margin. `meter-overage` adds `overage_price`: the overage grants
  didn't cover, in runes (what to bill). Null for credits with no price. Only computed when the call sends events.
- **`cap-limit` event.** A call denied by a spend cap now sends `cap-limit` with the cap, the customer holding it,
  the caller, and the call's meter values (`diff`, `overhead_diff`, `price_diff`). Before, cap denials were silent.
- **Overhead with no units.** `allow(id, ent, 0, event, null, overhead)` records a cost with no usage (Ex. a failed
  call that still cost you): it sends a `meter-changed` event and moves plain overhead caps.
- **`check(..., context?, overhead?)`** prices the call the same way `allow()` does, so a dry run agrees with the
  real call for overhead caps.
- **`allow(..., force)`** records usage that already happened: it is metered past a hard limit (like a soft one)
  and moves caps past their ceiling. Caps, grant coverage, the governor, and vouchers can't stop it.
- **Reservations.** Hold room for a call before it runs, so concurrent calls can't overspend together:
  - `reserve(id, ent, value?, context?, basis?, segment?, ttl?, quantile = 0.9, overhead?)` returns a hold ID, or
    null when the call wouldn't be allowed right now (the same check as `check()`, counting every other hold).
    Leave `value` null to hold the predicted amount, falling back to the entitlement's standard increment.
  - `settle(id, ent, hold, value, event?, overhead?, basis?, segment?)` drops the hold, records the actual usage
    with `allow(force = true)`, and learns from it. An unknown or expired hold still records the usage.
  - `release(id, ent, hold)` drops a hold without recording anything. `held(id, ent)` is the room held right now.
  - Holds live on `Meter.holds`, count against the meter's limit and the caps checked on calls to it, and are never
    metered or billed. They expire after `Limitr.hold_ttl` (default 10 minutes). Holds must be positive.
  - Another call's hold can deny a call but never turns an in-limit call into overage.
- **Usage estimates.** New `Estimate` type: a recency-weighted mean and variance of a call's value and overhead
  (constant memory, a plain average until 1/alpha samples).
  - **Per-basis estimates are declared on the entitlement:** `estimate_basis: 'input'` names the event data field
    the call's size depends on (Ex. input tokens). Estimates then learn a line from it: a fixed amount per call
    plus an amount per unit, so a short question with a long answer predicts a long answer, and a summary still
    grows with its text. Until there are 5 calls with bases that differ (`Estimate.fitted()`), the average call
    is scaled by the basis. `estimate_segment: 'model'` names the field that picks the segment. `reserve`, `settle`,
    `estimate`, and `observe` read both from the call's event data, so hosts only pass what they already have.
    `basis` and `segment` arguments override them. A per-basis call without its basis is logged, and isn't
    learned from (it is still metered). Changing `estimate_basis` starts an estimate over.
  - `estimate(id, ent, basis?, segment?, quantile = 0.9, context?)` predicts one call: `value`, `overhead`,
    `samples`, `source` ('local' or 'cloud'), and `scope` ('customer' or 'policy').
  - `observe(id, ent, value, overhead?, basis?, segment?, context?)` records a call without a reservation.
    `settle()` calls it for you. An entitlement with no limit is never metered, so it can learn part of a call
    on its own (Ex. output tokens from input tokens, to predict an answer's length before the call).
  - Policy-wide estimates are at `Limitr.estimates.<entitlement>.<segment>`, each customer's at
    `Meter.estimates.<segment>`. A customer's own estimate is used once it has `Limitr.estimate_min_samples`
    (default 5) observations. Segments must stay low-cardinality: a model or a feature, never a user or request ID.
  - Estimates are plain policy data, so Cloud can seed them or replace them with pooled numbers (`source: 'cloud'`).
- **Feature flag rules.** An entitlement's optional `enabled` decides whether it's on for a call, after the
  customer's plan, gives, and takes: absent (on), a bool (`false` is a kill switch for everyone), or a function
  `(customer, entitlement, context?) -> bool`, written inline or as a field pointing at a shared one (Ex.
  `enabled: <Rollouts>.beta_or_quarter`). It only narrows, gates new usage only (`check`, `allow`, `reserve`; never
  `settle` or a decrement), and a rule that fails is off (logged).
- **Stable rollout buckets.** `customer.bucket(key)` is a number from 0 to 99 that never changes for a customer and
  key, and each key splits customers independently. It's `<Customer>.hash('<key>:<customer id>') % 100`, where
  `hash` is FNV-1a (32-bit, UTF-8) then MurmurHash3's fmix32, so a server computes the same number.
- **`features(id, context?)`** lists the entitlements a customer can use right now.
- **`track: true`** on an entitlement sends `feature-checked` (`customer`, `caller`, `entitlement`, `enabled`,
  `plan`, `event_data`) each time it's checked, for measuring rollouts and experiments.
- **Give and take entitlements per customer.** `give_entitlement(id, entitlement, plan?, expires?)` gives a customer
  an entitlement whatever its plan says, using the definition from `plan` or the closest plan that has it (no plan
  defines it: false). `take_entitlement(id, entitlement, expires?)` denies one the plan has, keeping its meter and
  overrides. `restore_entitlement` undoes either. Both are stored on the customer (`given`, `taken`), last through
  plan changes, and are inherited the way plans are (users on their org's plan get the org's). Events:
  `customer-entitlement-given`, `-taken`, and `-restored`.
- **Shared cost functions.** A credit's `overhead` can be a field pointing at a shared function (Ex.
  `overhead: <Costs>.per_model`).
- **TypeScript:** `allow(..., overhead?, force?)`, `check(..., context?, overhead?)`, and new `reserve(customer,
  entitlement, options)`, `settle`, `release`, `held`, `estimate(customer, entitlement, options)`,
  `observe(customer, entitlement, value, options)`, `features(customer, context?)`, `giveEntitlement`,
  `takeEntitlement`, and `restoreEntitlement` methods, with the `LimitrEstimate`, `LimitrReserveOptions`,
  `LimitrEstimateOptions`, and `LimitrObserveOptions` types. `LimitrCustomer` has `given` and `taken`.

### Changed

- **Breaking: the policy lives at `root.policy`, and `<Limitr>.api` is gone.** Call the policy's functions
  directly (`root.policy.allow(...)`, or `'policy.allow'` from an SDK's document). `<Limitr>.load()` gives
  `root.policy` its `Limitr` type (a policy parsed from JSON, YAML, or TOML has none) and returns it; SDKs call it
  once after loading or replacing a policy. A policy elsewhere in the document, or marked `#[limitr]`, is no longer
  found. The former `api`-only functions are policy functions now: `policy_bstf`, `difference_bstf`,
  `update_policy_internals`, `update_customer_internals`, `update_customer_invoices`, `set_notifications`,
  `set_capabilities`, and `claude_tools(customer_id?)` / `claude_tool_use(json, customer_id?)`, which take and
  return JSON (they replace the policy's object-based versions of the same names).
- **`limitr.stof` reads top to bottom:** public functions first, grouped by area (the policy, metering,
  reservations and estimates, reads, customers, spend caps, plans and credits, margins, notifications and
  capabilities, sync), then one marked Internal section. Helpers that belong to a type moved to it:
  `Entitlement.estimate_inputs`, `Meter.estimate`, `Customer.ensure_meter`, and `<Estimate>.key`.
- **Requires Stof 0.10.6.** The spec uses `using` declarations, `Lib::func` library calls (Ex. `Time::now()`,
  `Num::round()`), and unary `typeof` (0.10.3). 0.10.4 keeps calls fast as customers are added (dropping a call's
  temporary objects no longer searches the whole document) and fixes the policy diff below. With 0.10.6, a
  capability's `#[run]` steps run in the order they're written (before, functions ran in no set order), and
  `err(..)` lines from the engine (Ex. a cost function that fails) reach the console in JavaScript. The TypeScript
  package depends on `@formata/stof` 0.10.6 or later.
- **TypeScript: a time limit on policy calls.** A policy call that runs longer than 5 seconds fails instead of
  blocking every call after it (Ex. a custom cost function stuck in a loop). Engine calls take a few milliseconds.
  Change it with `limitr.setMaxExecutionTime(ms | null)` or `Limitr.cloud({ maxExecutionTime })`. Before, the limit
  was Stof's default of 2 minutes.
- **No document growth per call.** `allow()` and `check()` keep each call's temporary objects (event objects,
  call-scoped caps, event data parsed from a string) in a scratch object that is dropped on every return path.
  `Customer.caps_from_arg(arg, arena?)` creates temporary caps on that arena. The API helpers
  (`update_policy_internals`, `difference_bstf`, `set_notifications`, `set_capabilities`, `claude_tools`,
  `claude_tool_use`) drop their temporaries on every path too. The document only grows with customers, meters,
  holds, and estimate segments.
- **Event data passed as an empty string** (`allow(..., event = '')`) gives a cost function a null context. Before,
  it was an empty object.
- **TypeScript:** HTTP requests from the policy use Stof's `allowHttp()` instead of a custom fetch library. A Cloud
  policy can only reach Limitr Cloud (`api.limitr.dev`); `Limitr.cloud({ httpHosts })` changes the list (`true` for
  any host, `false` for none). A `Limitr.new` policy has no network access unless you allow it
  (`limitr.doc.allowHttp([...])`).
- **TypeScript:** the compiled engine export is `limitrEngine` (was `limitrApi`), and the npm package ships the
  `limitr` and `limitr-ts` skills in `skill/`. `typescript/tutorial` is a step-by-step tutorial with runnable
  examples, and `content/limitr.zip` and `content/limitr-ts.zip` are the skills packaged for upload.

### Fixed

- A Claude `tool_use` with input left an object in the document on every call (`Capability.claude_tool_use`).
- `create_customer_override` on an entitlement with no limit (a feature flag) failed. It now creates a limit
  (given a `credit`).
- `customer_local_margin_breakdown` only counted the customer's plan's entitlements. It now uses the entitlements
  the customer has (given ones included, taken ones left out).
- Entitlement lookups for a customer took several engine calls per `allow`/`check`. Resolving gives, takes, and the
  plan in one pass makes them slightly faster than before.
- A call denied right after a period boundary left last period's usage on the meter, so the next call added to it.
  The new period now starts from zero even when the first call in it is denied.
- `set_customer_plan(..., overwrite_meters = true)` left each replaced meter in the document, unreferenced. It is
  now dropped.
- API helpers left temporary objects in the document on error and early-return paths.
- `difference_bstf` (and TypeScript `difference`) always reported lists of objects as changed (Ex. a credit's price
  tiers), since it compared the objects by ID. They now match by value (Stof 0.10.4).
- `difference_bstf` with an export of the same policy (or one loaded from the same BSTF) overwrote the policy's
  objects while diffing, leaving it empty. The export is now parsed as a copy (Stof 0.10.4).
- `update_policy_internals(bstf, 'bstf')` with an update holding the same objects as the running policy (Ex. Cloud
  resending a policy this engine loaded from Cloud) emptied the policy's plans and credits. It now replaces them
  (Stof 0.10.4).

## 0.6.21

Billing-correctness release for tier-priced credits, periods, and caps. Flat and exchange-pair credits produce the
same results and events as 0.6.20.

### Added

- **Tier position.** Tiered, volume, and stairstep credits are priced from where the customer already is this period
  (meter minus limit before the call), not as if every call were the first units. Applies to caps, grant coverage
  and draw-down, `limit()`, `remaining()`, `projected_exhaustion()`, and the voucher guard. New pricing functions:
  `Credit.priced`, `total_price`, `band`, `price_of`, `quantity_for`, and `Exchange.resolve` / `from_runes`.
- **Shared caps.** `Cap.shared` applies a cap to every customer whose refs lead to the holder (Ex. an org budget
  shared by its teams and users), optionally filtered by caller type with `shared_with`. A `customer-set` event
  fires for each other customer whose cap moved on a call.
- **Cap `hard_trailing`**, like `Limit.hard_trailing`: a call is allowed while the cap is under its ceiling before
  the call, and every call after the crossing is denied until it resets.
- **Entitlement scope through ref chains.** A scoped entitlement resolves to the nearest customer of that type
  through refs (user, then team, then org). A caller with no such customer is denied (before, it was metered on the
  caller).

### Changed

- **1e-9 decision precision.** Limit, cap, threshold, grant-coverage, voucher, and governor decisions compare at
  1e-9, so float drift can't flip them (Ex. a $2.40 cap now allows 6 x $0.40). Storage keeps full precision, and
  event numbers and read results are rounded to 1e-9.
- **Reads show the current period.** After a period boundary, `value()`, `remaining()`, `allowance()`, `rate()`,
  `acceleration()`, and projections show the new period right away instead of waiting for the next `allow()`.
  Reads roll resetting grants forward too.
- Resets no longer depend on `valid()`: limits, caps, and topup grants that reset without an interval default to
  30 days wherever they are used (before, `set_plan`, Cloud updates, and unvalidated policies never reset).
- Caps on a call are the caller's own caps, shared caps up its refs, and call-scoped caps. The meter owner's
  unshared caps no longer apply to other callers.
- `allowance()` includes governor refill since the last call. The customer margin breakdown uses the current period.

### Fixed

- `check()` ignored the governor, so `check()` and `allow()` could disagree.
- After a period reset, grant-backed hard limits were priced from last period's meter, which made calls free up to
  last period's total.
- `resets()` advanced the meter's period without zeroing its value, so last period's usage carried over.
- Grant-covered hard-limit calls weren't recorded in rate history.
- Volume band crossings could add balance to grants and vouchers. Their negative marginal price is now clamped at
  zero for grants and vouchers, and applied to caps (it is real consumption).
- A stairstep top band couldn't be bought with grants (its inverse is now `Credit.UNBOUNDED_QUANTITY`).
- Soft overage with a resetting grant drained to exactly 0 looped forever in `allow()`.
- An exchangeable cap in a stairstep-priced credit blocked every call. It is now rejected at creation and ignored
  if loaded another way.
- Topup grants are removed correctly when their topup is removed from the plan.

## 0.6.20

- Margin measurement helpers on caps (`startMarginMeasurement` / `captureMarginMeasurement` in TypeScript), with
  multi-currency support.
- `usd` is in the exchange table by default (1 usd = 1 rune).

## 0.6.19

- **Overhead caps** (`Cap.overhead_cost`): cap provider overhead instead of customer spend.
- **`Limit.hard_trailing`**: deny on the meter before the call, so one call may cross the limit.
- Event data on `allow()`: an object or string carried on the call's events as `event_data`.

## 0.6.18

- `Cap.overage_only`: only usage past the plan's included amount counts against the cap.

## 0.6.17

- **Customer spend caps**: standing caps (`add_customer_cap`) and call-scoped caps on `allow()`, `observe_only`
  caps, cap reset schedules, and the `cap-threshold-crossed` event.

## 0.6.16

- Yearly and quarterly calendar reset schedules (`yearly:M-D`, `quarterly:D`).

## 0.6.15

- **Limit governors**: a token-bucket rate ceiling below a hard limit (`governor_enabled`, `governor_capacity`,
  `governor_refill_rate`), with the `meter-governed` event and EWMA rate tracking.
- Calendar reset schedules (`reset_sch`) for limits, topups, and grants.

## 0.6.14

- `meter_obj`, `limit_obj`, and `resets` reads.

## 0.6.12

- Credit grant burndown for hard limits, `credit_exchange`, `credit_remaining`, `ensure_included_topups`, and
  `ensure_plan_subscription`. `limit()`, `remaining()`, and `value()` can include grants.

## 0.6.0 - 0.6.10

- Plan periods, trial periods, and plan subscription entitlements (0.6.0).
- Topup grants linked to their topup, and topups included with a plan by customer type (0.6.5).
- An `event` flag on `increment()`, `decrement()`, and `allow()` to turn events off for a call (0.6.6).
- Percent results for `remaining()` and `value()` (0.6.8).

## Before 0.6.0

The 0.5 series added policy validation (`valid()`, 0.5.20), tiered credit pricing (0.5.25), credit overhead costs
(0.5.28), capabilities and Claude tool use (0.5.37), margin snapshots and notifications (0.5.42), and policy
diffs. See the git history for details.
