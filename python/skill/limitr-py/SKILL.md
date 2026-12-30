---
name: limitr-py
description: >
  Use Limitr from Python with the limitr package (pip install limitr): create the engine, load policies and
  customers, gate calls with allow/check, feature flags and rollouts, give or take a customer's features, reserve
  and settle LLM calls, predict output tokens before a call, handle events, persist customer state, connect to
  Limitr Cloud, load the Limitr Network module (limitr.network(), see the limitr-network skill), route model calls
  through the policy with Limitr Router (limitr.router(): router.http_client() for a provider's SDK, router.chat
  and router.stream, router.run for agents, router.listen), and govern calls made with the Anthropic Python SDK. Use for code that imports limitr or calls Limitr(...) / Limitr.cloud, and for
  integrating usage limits, credits, or pricing into a Python app (FastAPI, Flask, Django, workers, agents). Load the
  limitr skill for policy semantics and the stof skill for Stof syntax.
---

# Limitr for Python

`limitr` embeds the Limitr engine (the Stof spec compiled to BSTF) in a Stof document (`pystof`, from the `stof`
package) and wraps the policy's functions (at `root.policy`) as methods. It runs in-process; no network calls happen in
any hot path, and Cloud mode syncs over a background WebSocket.

This skill covers the Python API. What a policy means and how a call is decided is in the **limitr** skill; read it
before designing a policy or explaining a result. The API is the TypeScript SDK's (the **limitr-ts** skill) in
snake_case, with options as keyword arguments and no `await`.

## Install

```bash
pip install limitr
```

Python 3.9+. It depends on `stof` (0.14.1 or later) and `websockets` (for Cloud). A tutorial with runnable programs is
in the repo's `python/tutorial` (and `python/tutorial/network`).

## Create the engine

```python
from limitr import Limitr

limitr = Limitr("""
policy: {
    credits: {
        request: { label: 'Request' }
        ai_token: { price: { amount: 0.00002 }, overhead_cost: 0.000003 }
    }
    plans: {
        free: {
            default: true
            entitlements: {
                export_pdf: {}
                api: { limit: { credit: 'request', value: 1000, resets: true, reset_inc: 1day } }
                chat: { limit: { credit: 'ai_token', mode: 'soft', value: 50_000, resets: true } }
            }
        }
    }
}""")
```

- `Limitr(policy, format='stof', validate=True)` (or `Limitr.new(...)`) loads the engine and the policy, and raises
  `ValueError` with the validation message if the policy is invalid. `policy` can be text (Stof, or JSON, YAML, TOML
  with `format`), a dict, or BSTF bytes.
- `limitr.valid()` returns `(ok, message)`. `limitr.version()` is the engine version.
- Create one engine per process (or per policy) and keep it. It holds all customer state in memory.
- Thread-safe: every method is one engine call behind the instance's lock, and a running call lets other threads go
  on (the GIL is released while the engine runs). Two calls in a row are not atomic: see "Gate calls".

## Customers

```python
limitr.ensure_customer(user_id, 'pro', 'user', 'Ada', refs=[org_id], alts=[auth_id])  # creates if missing, True if created
limitr.create_customer(org_id, 'pro', 'org', 'Acme')                     # returns the customer record
limitr.set_customer_plan(user_id, 'team')                                # plan change (resets meters by default)
limitr.set_customer_period(org_id, sub.current_period_start * 1000, sub.current_period_end * 1000)  # billing period, ms
limitr.set_customer_expires(trial_id, time.time() * 1000 + 14 * 86_400_000)  # access ends (None: never)
limitr.customer(user_id)                                                 # dict, or None
```

Arguments are `(id, plan='', type='user', label='User', refs=None, alts=None, metadata=None)`. An empty plan inherits
from refs, then the policy's default plan. Use refs for user to team to org, and alts for other IDs (auth subject,
Stripe customer) that should resolve to the same customer. A customer's plan, gives, rules, and shared caps come
through refs only when the customers they lead to are loaded: without Cloud, load (or ensure) the org and team before
the user; with Cloud, they're loaded with it.

Times are ms since the epoch (`time.time() * 1000`) or a `datetime`. `set_customer_plan(id, plan,
overwrite_meters=False)` keeps usage across the plan change. IDs and alt IDs can't contain a period (the customer isn't
created): replace an email's periods, or keep it in metadata.

## Gate calls

```python
if not limitr.allow(user_id, 'export_pdf'):        # feature flag
    raise Forbidden()
if not limitr.allow(user_id, 'api', 1):            # meter one request
    raise TooManyRequests()
limitr.allow(user_id, 'storage', '250MB')          # units in a string
limitr.increment(org_id, 'seats')                  # the limit's increment
ok = limitr.check(user_id, 'api', 50)              # dry run, changes nothing
```

`allow(customer, entitlement, value=0, event=True, overhead=None, force=False, detail=False)` and
`check(customer, entitlement, value=0, context=None, overhead=None, detail=False)`:

- `event`: True, False (no events), or event data (a dict or string). Event data is sent with the events as
  `event_data` and is the context for the credit's `overhead()` cost function (Ex. `{'model': m, 'input': i, 'output': o}`).
- `overhead`: the call's real provider cost in runes (USD by default), when you have it. It overrides the cost function.
- `force`: record usage that already happened, even past a hard limit or cap.
- `detail`: return the decision (a dict: `allowed`, `reason`, `used`, `limit`, `remaining`, `allowance`, `held`,
  `resets`, `access`, `limit_source`) instead of a bool. Tell a user or an agent why:

```python
d = limitr.check(user_id, 'api', 50, detail=True)
if not d['allowed']:
    return deny(f"Monthly limit reached, resets {d['resets']}" if d['reason'] == 'limit' else d['reason'])
```

Reads: `value`, `remaining`, `limit`, `allowance`, `cost`, `resets`, `rate`, `acceleration`, `projected_exhaustion`,
`remaining_credit`, `meter_object`, `limit_object`, `entitlement`, `plan`, `credit`, `credit_exchange`. Exchange rates
change at runtime with `set_exchange_pair(name, value, currency='rune')`, `exchange_pair(name)`, and
`remove_exchange_pair(name)`.

Each method call is atomic, but two calls are not: another request can run between a `check` and the following
`allow`. When concurrent requests must not overspend, use `reserve`. For one action with several entitlements, go
gates (`check`), then holds (`reserve`), then counts (`allow`), and `release` the holds if a count is refused.

## Feature flags and custom deals

Rollouts, kill switches, and per-call rules live in the policy (an entitlement's `enabled`, see the limitr skill), so
the app code stays the same `check`/`allow`:

```python
if not limitr.check(user_id, 'ai_assistant'):                                  # rollout decided by the policy
    raise NotFound()
show = limitr.check(user_id, 'new_checkout', 0, {'country': request.country})  # rule reads event data
features = limitr.features(user_id, {'country': request.country})             # everything usable now, for the UI

limitr.give_entitlement(org_id, 'sso')                                         # from the closest plan that has it
limitr.give_entitlement(org_id, 'api', 'enterprise', time.time() * 1000 + 14 * 86_400_000)  # that plan's limit, 14 days
limitr.take_entitlement(org_id, 'exports')                                     # pause one feature
limitr.restore_entitlement(org_id, 'exports')

limitr.set_customer_rules(org_id, ['acme_2027'])                               # the policy's rules, by name
limitr.apply_customer_rule(user_id, 'restricted', time.time() * 1000 + 86_400_000, 'Under review')  # one rule, for a day
limitr.remove_customer_rule(user_id, 'restricted')                             # or end it early
limitr.entitlement_source(user_id, 'api')       # {'access': 'ref:org_1', 'limit': 'plan', 'customer': user_id}
```

- `features(customer, context=None)` returns entitlement names (None for an unknown customer). It's access, not
  capacity: a used-up metered entitlement is listed, so still `allow` usage.
- Gives and takes are stored on the customer (`given`, `taken`), so persisting customers persists them. An org's
  apply to the users on its plan. Per-customer targeting (a beta list) is customer metadata, read by a rule as
  `customer.metadata`.
- Entitlements with `track: True` send `feature-checked` on every check: forward it to your analytics.

## LLM calls: reserve, then settle

The policy's `chat` entitlement declares `estimate_basis: 'input'` and `estimate_segment: 'model'` (see the limitr
skill), so the event data alone sizes each prediction:

```python
import anthropic

client = anthropic.Anthropic()
hold = limitr.reserve(user_id, 'chat', context={'model': model, 'input': input_tokens})
if not hold:
    raise PaymentRequired()
try:
    res = client.messages.create(model=model, max_tokens=1024, messages=messages)
    used = res.usage.input_tokens + res.usage.output_tokens
    limitr.settle(user_id, 'chat', hold, used,
                  {'model': model, 'input': res.usage.input_tokens, 'output': res.usage.output_tokens})
except Exception:
    limitr.release(user_id, 'chat', hold)
    raise
```

- `reserve(customer, entitlement, value=None, context=None, basis=None, segment=None, ttl=None, quantile=0.9,
  overhead=None)` returns a hold ID, or None (not allowed now). Without `value`, it holds the predicted amount, or the
  standard increment until something has been learned.
- `settle(customer, entitlement, hold, value, event=True, overhead=None, basis=None, segment=None)` records the real
  usage and learns from it. Pass the provider's reported cost as `overhead` when you have it.
- `release` drops a hold; `held` is the room held now. Unsettled holds expire after the policy's `hold_ttl` (10 min).
- `estimate(customer, entitlement, context=None, quantile=0.9)` returns `{'value', 'overhead', 'samples', 'source',
  'scope'}` or None. `observe(customer, entitlement, value, context=None, overhead=None)` records a call without a
  hold.
- Keep the segment field's values low-cardinality (a model name, a feature), never a user or request ID.

Per-model billing without estimates: a credit and an entitlement per model and direction (`sonnet_input`,
`sonnet_output`), recorded after the call with `allow(user_id, f'{model}_input', res.usage.input_tokens)`.

### Predict output tokens before a call

Add an entitlement with no limit next to `chat` (never metered, so it only learns):
`chat_output: { estimate_basis: 'input', estimate_segment: 'model' }`. Record each call's output, then ask before the
next one:

```python
limitr.observe(user_id, 'chat_output', res.usage.output_tokens,
               context={'model': model, 'input': res.usage.input_tokens})          # after the call
p = limitr.estimate(user_id, 'chat_output', context={'model': model, 'input': input_tokens}, quantile=0.5)
expected_output = p['value'] if p else None   # None until something has been learned for this model
```

### Tools for Claude

Capabilities in the policy (and Limitr Network routes) are tools: `limitr.claude_tools(customer)` lists the ones the
customer can use, ready for `tools=` in `client.messages.create`; for each `tool_use` block,
`limitr.claude_tool_use(block.model_dump(), customer)` returns the `tool_result` to send back (or
`limitr.run_capability(block.name, block.input, customer)` for the raw result).

## Spend caps

```python
limitr.add_customer_cap(org_id, 500, cap_id='org_monthly', shared=True, resets=True, reset_sch='monthly:1')
limitr.add_customer_cap(user_id, 15, credit='euro', overage_only=True)
limitr.customer_cap(org_id, 'org_monthly')       # dict (meter_value is spend so far)
limitr.reset_customer_cap(org_id, 'org_monthly')
limitr.remove_customer_cap(org_id, 'org_monthly')
```

Keyword options: `cap_id`, `credit` (default `'rune'`), `exchangeable`, `ignore_grants`, `overage_only`,
`observe_only`, `overhead_cost`, `follow_decrements`, `hard_trailing`, `shared`, `shared_with`, `scope`, `resets`,
`reset_inc` (ms), `reset_sch`, `expires_on`, `send_events`. Returns None if the cap ID already exists.

Margins for a pipeline or session: `start_margin_measurement(customer, cap_id)` adds two observe-only caps;
`capture_margin_measurement(customer, cap_id)` returns `{'charged', 'costs', 'margin', 'raw_margin'}` and removes
them. `customer_margin_snapshot(customer)` is the customer's margin this period.

## Grants and topups

`apply_customer_topup(customer, topup)` after a purchase, `ensure_customer_included_topups(customer)` for included
topups, `remaining_credit(customer, credit)` for the balance, and `ensure_customer_plan_quantity(customer)` to charge
the plan's subscription entitlement once. On Limitr Cloud, `apply_customer_topup` asks Cloud to buy the topup: Cloud
charges first, then the grant arrives; it returns False if the charge failed or Cloud didn't answer in 30 seconds.

## Events

```python
def billing(name, event):
    if name == 'meter-overage':
        charge(event['customer']['id'], event['entitlement'], event['overage_price'])
    elif name == 'customer-set':
        db.customers.put(event['id'], event)

limitr.add_handler('billing', billing)
```

- Handlers receive `(name, value)`; objects arrive as dicts (as TypeScript's arrive as plain objects). All handlers get every
  event. `remove_handler(name)` and `clear_handlers()` manage them.
- Handlers run before the engine call that sent the event returns, on that thread, while the call waits for them:
  keep them quick. A handler can call the same Limitr instance (Ex. read usage, or upgrade a customer, when a limit
  is reached). A coroutine handler is scheduled on the running event loop.
- A handler that raises is logged (the `limitr` logger) and skipped; the call that sent the event isn't affected.
- Event names and payloads are in the limitr skill (`references/events.md`). Meter events carry the call's cost
  (`meter.overhead_diff`) and list price (`meter.price_diff`) in runes.

## Persist customer state

Without Cloud, save customers and load them back: save on `customer-set` and meter events (their `customer` carries
its meters), or periodically from `limitr.customers()` (a dict by ID); load on startup with `load_customers(records)`
(a list or a dict by ID), or `set_customer(record)` one at a time (`ensure_set_customer` only sets a missing one).

## Change the policy at runtime

`set_plan(id, plan_stof)`, `delete_plan(id)`, `set_notifications(stof)`, `set_capabilities(stof)`, and
`difference(other)`. For anything else, call the engine directly: `limitr.doc_call('policy.some_function', *args)`.
`limitr.doc` is the underlying `pystof.Doc`, for host functions the policy can call
(`limitr.doc.lib('App', 'name', fn)`) or HTTP from the policy (`limitr.doc.allow_http_hosts(['api.example.com'])`). A
local policy is sandboxed: no network, files, or environment unless you add them. Every policy call has a time limit
(5 seconds by default; `limitr.set_max_execution_time(ms)`).

## Limitr Cloud

```python
limitr = Limitr.cloud(os.environ['LIMITR_TOKEN'])   # None if Cloud refuses the token (the limitr logger says why)
```

- Cloud sends the active policy (and updates to it, live), and customers on demand. Everything else is the same API.
- Keyword options: `policy` (an ID, or `'active'`), `connect_timeout` (ms, 5000), `deny_unconnected` (default True:
  refuse calls while disconnected, with the reason `unconnected`), `validate`, `http_hosts` (True: any public host),
  `max_execution_time` (ms), `batch_ms` (250; 0 sends each update right away), `keyring` (the app's provider keys as
  one keyring, opened with the unlock keys Cloud sends; see the router's keys).
- A customer not loaded locally is fetched from Cloud on first use (`add_cloud_customer`), with the customers its refs
  lead to, and `ensure_customer` creates it only when Cloud doesn't have it. `connected` says whether it's connected;
  it reconnects on its own.
- Call `limitr.close()` on shutdown to send pending updates.
- **Never put a key where users can read it** (a desktop app, a script you hand out, a browser). The server mints a
  client token for the signed-in customer: `POST https://api.limitr.dev/v1/server/client-tokens` with
  `Authorization: Bearer <key>` and `{ customer, ttl_seconds? }` returns `{ token, customer, expires }` (an hour by
  default, 60 to 86,400 seconds; the customer must exist, or 404). The client connects with `Limitr.cloud(token)`.
  A token reaches only that customer and the customers its refs lead to, meters usage but can't create or change
  customers, and stops when it expires or its key is deleted. A Python server mints them for its web clients the same
  way (Ex. with `urllib.request` or `httpx`).
- A Cloud engine's handlers get `internal-customer-updated` (the customer, as JSON) each time Cloud sends a customer
  it holds (loaded, or changed in Cloud), after it has the new copy: a desktop app redraws from there.

## Limitr Router

`limitr.router(...)` puts the model calls your app makes under the policy's `router` section (its hooks allow,
reserve, cap, and settle each call; see `references/router.md` in the limitr skill). It loads the AI package and the
Router module the first time, and each router has its own defaults over the same policy.

```python
import anthropic

router = limitr.router(customer='acme', feature='chat')
client = anthropic.Anthropic(http_client=router.http_client())   # every call now goes through the policy

client.messages.create(model='claude-sonnet-5-5', max_tokens=1024, messages=messages,
                       extra_headers={'x-limitr-customer': user.id, 'x-limitr-feature': 'summarize'})
```

- **`router.http_client()`** / **`router.async_http_client()`** go in a provider SDK's `http_client`. Model API
  requests go through the policy and come back in the provider's format; anything else goes out unchanged. A refusal
  is the provider's 403 (Ex. `anthropic.PermissionDeniedError`, with the policy's reason). The client is made with
  the SDK's HTTP library: `library='auto'` (the default) uses `httpx2` when it's installed (Anthropic's SDK 2.x and
  OpenAI's 3.x use it), else `httpx`; pass `library='httpx'` for an SDK that still uses httpx. Other keyword arguments
  go to the client.
- **`router.chat(request, customer=None, feature=None, meta=None)`** and **`router.stream(...)`** call the provider
  with no SDK installed, in Stof's common format (`{'model': 'anthropic/claude-sonnet-5-5', 'messages': [...]}`).
  `chat` returns `{text, message, tool_calls, stop, usage}`; `stream` is a generator of events, and leaving it early
  closes the call (the hold is released). Errors raise `LimitrRouterError` (a `ValueError`, from `limitr`): `kind`
  (`'denied'` for a refusal), its message, `status`, `retry`, `retry_after` (seconds, when it says), and a refusal's
  `reason`.
- **Tools** come from three places: the policy's `tools` section (`#[tool]` functions, at any depth), its
  capabilities (each a tool unless `tool: false`), and the app. Any of them can name an `entitlement`, a feature
  gate (nothing is counted): a customer without it isn't offered the tool, and a call after it's gone is refused with
  why. See the limitr skill's `references/router.md` ("Tools and agents").
- **A provider SDK's tools:** `router.tools(customer='acme', format='anthropic')` gives the policy's tools the
  customer may use in the SDK's format (`'anthropic'`, `'openai'` for Responses, `'openai_chat'`, `'gemini'`,
  `'common'`); add them to the request beside your own. `router.run_tools(answer, customer=..., format=...)` runs the
  policy's calls in the SDK's answer (its object as it is, or a dict) and returns the results in that format; calls
  to your own tools are left for you. Each call sends a `router-tool` event.
- **`router.chat`'s tools:** `'policy_tools': True` (or a list of names) offers the policy's; your own go in
  `'tools'`. `run_tools(answer)` runs the policy's calls in `chat`'s answer; append the answer's `message` and
  `{'role': 'tool', 'content': [...]}` with every result, and call again.
- **`router.run(request, customer=None, feature=None, meta=None)`** is that loop done for you (an agent): it offers
  the policy's tools (by default; `'policy_tools': False` or a list of names), and `'tools'` adds a dict of tools
  written in Python, `{'weather': {'description', 'schema', 'entitlement'?, 'run': lambda args: ...}}`. Each turn is a
  call under the policy. It returns `{text, messages, usage, turns, tool_calls, stop, error, model}`, with `stop` as
  in TypeScript (`'end'`, `'denied'` when the policy refused a turn, a limit, ...); a refusal ends the run instead of
  raising. A tool that raises gives the model the error. A tool runs while the run waits for it, so it can
  call the same policy (Ex. read a customer's usage). The request's `'limits': {'turns', 'tool_calls', 'time'}` (time in ms).
- **`router.listen(port=0, host='127.0.0.1', upstream=None)`** starts a server on this machine, on a thread of its
  own, for clients you can't give `http_client()`, such as the Claude Agent SDK (Claude Code runs as a process of its
  own): `ClaudeAgentOptions(env={'ANTHROPIC_BASE_URL': server.url, 'ANTHROPIC_CUSTOM_HEADERS': 'x-limitr-customer:
  acme', ...})`. Each request goes through the router as an SDK's do, then to `upstream` (by default by its path, as
  in TypeScript). `close()` stops it, or use it in a `with`. For the agent's tool calls, the
  `python/recipes/claude-agent-sdk` recipe's `governed(policy, customer, options, tokens=None)` for Claude Code's
  own tools, and `policy_tools(router, customer)` for the policy's (an in-process MCP server).
- **Request meta:** `x-limitr-meta` (a JSON object, Ex. `json.dumps({'max_cost': 0.02, 'tags': ['search']})` in the
  SDK's `default_headers`), or `meta=` in `chat`/`stream`, only tightens what the policy allows: `max_cost` (USD)
  caps the output so the call costs no more, `fallback: False` keeps it on its own model, `tags` go on its event.
  Invalid meta is refused.
- **Who a call is for, keys, hosts, and where a request goes** work as in TypeScript: a request goes where the SDK
  sends it (its `base_url`), priced as the catalog provider at that host; `keys={'anthropic': ...}` go only to their
  provider's hosts, else the SDK's own key is used (`request_keys=False` turns that off); `hosts`, `providers`, and
  `timeout` (seconds, 600 by default). `router.catalog()` returns the catalog; local servers (Ollama, vLLM, LM Studio)
  need `limitr.doc.allow_private_network()`. A model of your own is a generator function in `providers` (`{'mine':
  mine}`, yielding text, usage and stop events), priced in the policy's `router.catalog`.
- **Keyring (one secret for every key):** `limitr.keyring(os.environ['LIMITR_KEYRING'], os.environ['LIMITR_UNLOCK'])`
  opens a keyring (`stof-keyring-1:...`, sealed with `stof keyring seal`) and returns its key names; then leave out
  `keys`. A key named for a catalog provider is that provider's, only on the hosts sealed with it; policy code uses any
  as `Keyring::secret(name)`. A wrong unlock key raises ValueError. With Limitr Cloud, `Limitr.cloud(token,
  keyring=...)`: Cloud sends the unlock keys, and revoking them locks the keys (`keyring-locked` event;
  `LimitrRouterError` of kind `auth`). `keyring_names()`, `keyring_locked(name)`, `remove_keyring()`.
- **Calls side by side:** a call lets go of the engine while it waits on the provider, so one `Limitr` serves model
  calls from many threads at once, and a stream doesn't hold up the others. The async client runs engine calls on a
  worker thread, so the event loop keeps going.
- Handle the `router-call` event (`add_handler`) for each call's tokens, cost in USD, bill (`billed`, `margin`, and
  `bills`, each entitlement's line), latency, and outcome. It carries
  no prompt or answer text unless the policy sets `router.content: true`.

## Limitr Network

`limitr.network(secret_key=..., name=..., channels=...)` loads the Network module: sell routes with
`network.handle(request, work)` (or `network.wsgi(work)` for gunicorn, Flask, Django), or buy them with
`network.connect(url, plan, spend, expires)` and run them as tools. On a `Limitr.cloud()` engine, Limitr Cloud is its
operator over the engine's connection. The **limitr-network** skill covers it.

## Common mistakes

1. **Re-creating the engine per request.** All state lives in the instance. Create it once.
2. **`check` then `allow` under concurrency.** Not atomic across requests; use `reserve` / `settle`.
3. **Calling the instance from an event handler.** It runs during that instance's call; queue the work.
4. **Seconds instead of ms.** Times are ms since the epoch (`time.time() * 1000`), or pass a `datetime`.
5. **Missing the basis.** On an entitlement with `estimate_basis`, every `reserve` and `settle` needs that field in
   its event data, or the call is metered but not learned from.
6. **High-cardinality `segment` values.** Each one keeps an estimate in memory forever.
7. **Losing state on restart** without Cloud. Persist customers from events and load them on boot.
8. **Forgetting `overhead` when the provider reports cost.**
9. **Hard-coding rollouts in the app.** Put the rule in the entitlement's `enabled`.
10. **Treating `features` as permission to use.** It lists access; metered usage still goes through `allow`.
