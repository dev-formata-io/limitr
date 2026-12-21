<h1 align="center">
    <a href="https://limitr.dev">
        <picture>
            <source height="120" media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/dev-formata-io/limitr/main/content/White-Transparent-Limitr-ComboMark.svg">
            <source height="120" media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/dev-formata-io/limitr/main/content/Green-Transparent-Limitr-ComboMark.svg">
            <img height="120" alt="Limitr" src="https://raw.githubusercontent.com/dev-formata-io/limitr/main/content/Green-Transparent-Limitr-ComboMark.svg">
        </picture>
    </a>
    <br>
    <a href="https://www.npmjs.com/package/@formata/limitr"><img alt="npm" src="https://img.shields.io/npm/v/@formata/limitr?color=d8b4d0"></a>
    <a href="https://pypi.org/project/limitr/"><img alt="PyPI" src="https://img.shields.io/pypi/v/limitr?color=3e8368"></a>
    <a href="https://www.npmjs.com/package/@formata/limitr"><img alt="downloads" src="https://img.shields.io/npm/dt/%40formata%2Flimitr?label=downloads&color=6e3f6b"></a>
    <a href="https://github.com/dev-formata-io/limitr/blob/main/LICENSE"><img alt="license" src="https://img.shields.io/badge/license-Apache%202.0-585b52"></a>
    <a href="https://limitr.dev/docs/introduction"><img alt="docs" src="https://img.shields.io/badge/docs-limitr.dev-e8a33d"></a>
    <a href="https://discord.gg/AUyAUnxAZJ"><img alt="discord" src="https://img.shields.io/badge/chat-discord-4fa07f"></a>
</h1>

<h3 align="center">Connect, control, and monetize AI in your app.</h3>

<p align="center">
    An open-source AI router that knows your customers: budgets, rate limits, usage-based pricing, model tiers, and fallback for every
    model call, per customer, from one policy. It runs inside your app, under the SDK you already use.
</p>

<p align="center">
    <a href="https://limitr.dev/docs/introduction">Docs</a> · <a href="https://limitr.dev">Limitr Cloud</a> · <a href="https://discord.gg/AUyAUnxAZJ">Discord</a> · <a href="https://x.com/cjcbuilds">@cjcbuilds</a>
</p>

Limitr is in production at AI companies. For example, one with over $7M in revenue rolled it out to a Fortune 500
customer's 100,000+ users. It's downloaded more than 2,000 times a week.

## Pricing, budgets, and model tiers per customer

```bash
npm i @formata/limitr @anthropic-ai/sdk     # or: pip install limitr anthropic
```

Each customer pays what their tokens cost you plus 20%. You spend at most $10 a month on each customer's calls, and
each gets 30 calls a minute. A call asking for Opus runs on Opus while the budget can afford it, then steps down to Sonnet, then Haiku,
instead of failing. If a model's provider is down, the call moves to the next one.

```ts
import Anthropic from '@anthropic-ai/sdk';
import { Limitr } from '@formata/limitr';

const policy = await Limitr.new(`
policy:
  credits:
    call: { label: Call }
    token: { label: Token, catalog: tokens, price: { overhead_mul: 1.2 } }
  plans:
    free:
      default: true
      entitlements:
        spend: { limit: { credit: usd, value: 10, resets: true, reset_sch: monthly } }
        calls: { limit: { credit: call, value: 30, resets: true, reset_inc: 1min } }
        tokens: { limit: { credit: token, mode: soft, value: 0 } }
  router:
    cost: spend
    requests: calls
    tokens: tokens
    models: [anthropic/claude-opus-5-5, anthropic/claude-sonnet-5-5, anthropic/claude-haiku-5-5]
`, 'yaml');
await policy.ensureCustomer('acme');
policy.addHandler('bill', (name, call) => {
    if (name === 'router-call') console.log(`${call.model}: billed $${call.billed}, cost $${call.cost}`);
});

// the one changed line: your Anthropic client, under the policy
const anthropic = new Anthropic({ fetch: (await policy.router()).fetch });

const message = await anthropic.messages.create(
    { model: 'claude-opus-5-5', max_tokens: 1024, messages: [{ role: 'user', content: 'Hello!' }] },
    { headers: { 'x-limitr-customer': 'acme' } },
);
// claude-opus-5-5: billed $0.0003312, cost $0.000276
```

<details>
<summary>The same in Python</summary>

```python
import anthropic
from limitr import Limitr

policy = Limitr("""
policy:
  credits:
    call: { label: Call }
    token: { label: Token, catalog: tokens, price: { overhead_mul: 1.2 } }
  plans:
    free:
      default: true
      entitlements:
        spend: { limit: { credit: usd, value: 10, resets: true, reset_sch: monthly } }
        calls: { limit: { credit: call, value: 30, resets: true, reset_inc: 1min } }
        tokens: { limit: { credit: token, mode: soft, value: 0 } }
  router:
    cost: spend
    requests: calls
    tokens: tokens
    models: [anthropic/claude-opus-5-5, anthropic/claude-sonnet-5-5, anthropic/claude-haiku-5-5]
""", format='yaml')
policy.ensure_customer('acme')
def bill(name, call):
    if name == 'router-call':
        print(f"{call['model']}: billed ${call['billed']}, cost ${call['cost']}")
policy.add_handler('bill', bill)

# the one changed line: your Anthropic client, under the policy
client = anthropic.Anthropic(http_client=policy.router().http_client())

message = client.messages.create(
    model='claude-opus-5-5', max_tokens=1024, messages=[{'role': 'user', 'content': 'Hello!'}],
    extra_headers={'x-limitr-customer': 'acme'},
)
# claude-opus-5-5: billed $0.0003312, cost $0.000276
```

</details>

Every call is priced from an open model catalog, capped to what's left of the budget, and settled at what it really
cost. The tokens limit is soft with nothing included, so every token is billed at its model's cost plus 20%, the same
margin on Opus or Haiku (a hard limit would cap them instead). Each call's event carries its bill (what it cost you,
what it billed, and the margin), for your billing or [Limitr Cloud](#limitr-cloud).

When a customer is over a hard limit, the call is refused before it reaches Anthropic, as the SDK's own error: a 429
with `retry-after` for the per-minute limit (which the SDK retries on its own), or a 403 when the month's budget is
gone. Your keys stay in your app, and prompts go only to the provider.

Policies are [Stof](https://stof.dev), a superset of JSON that can also hold code (see [your rules](#what-it-controls)).
YAML, JSON, and TOML load too, as above.

**Let your coding agent wire it up:** `npx skills add dev-formata-io/limitr` gives Claude Code, Cursor, Codex, and
others the Limitr skills. Then ask it to put your model calls under Limitr.

## Or try it in 2 minutes

No policy, no customers. Put the router under your client, and every call is priced and reported:

```ts
import Anthropic from '@anthropic-ai/sdk';
import { Limitr } from '@formata/limitr';

const limitr = await Limitr.new();
limitr.addHandler('log', (name, call) => {
    if (name === 'router-call') console.log(`${call.model}: ${call.usage.input} in, ${call.usage.output} out, $${call.cost}`);
});

const anthropic = new Anthropic({ fetch: (await limitr.router()).fetch });
await anthropic.messages.create({ model: 'claude-sonnet-5-5', max_tokens: 256, messages: [{ role: 'user', content: 'Hi!' }] });
// claude-sonnet-5-5: 9 in, 12 out, $0.000138
```

It works the same with the OpenAI SDK (`new OpenAI({ fetch: router.fetch })`), and with no SDK at all
(`router.chat`, `router.stream`). In Python, it's `anthropic.Anthropic(http_client=router.http_client())`. Add a
policy when you want limits.

## Why not a gateway?

Gateways like LiteLLM, Portkey, and Bifrost are proxy servers your model calls go through. Limitr is a library your
app runs.

| | Limitr | A gateway |
| --- | --- | --- |
| Where it runs | In your app's process | A separate server in front of your providers |
| Per-call network hop | None | One more, to the gateway |
| Who a call is for | Your customers, plans, and entitlements | API keys you issue (virtual keys) |
| Budgets and limits per customer | From the same policy as the rest of your product | Per key, kept in the gateway's database |
| Pricing, credits, and billing | In the same policy: what each call costs you and what you charge | Cost tracking; billing is a separate system |
| Changing how it routes | Replace any step of the router in the policy | Configuration and plugins |
| From any language | TypeScript and Python in process; any client through `router.listen` | Any language over HTTP |

A gateway is a good fit when many apps in many languages share one set of provider keys. Limitr is built for the
other case: your product's model calls, decided by who your customer is and what they pay for.

## What it controls

**Model calls.** Anthropic, OpenAI, Google Gemini, xAI, DeepSeek, Groq, Mistral, Cerebras, Together AI, Fireworks AI,
OpenRouter, and local models (Ollama, vLLM, LM Studio), each priced from the open catalog. Your own model, a vendor's
SDK, or a company gateway can be a provider too.

**Tools and agents.** Tools from the policy or your app, offered only to customers whose plan includes them.
`router.run` runs an agent's tool loop with every turn under the policy, and `router.listen` puts Claude Code and the
Claude Agent SDK under it too.

**Credits your customers see.** Define the credits your product runs on (tokens, requests, dollars, or your own
units), price them, include them in plans, and sell top-ups. Limitr keeps every customer's balance and spends it on
anything you meter, model calls included, so "500 credits a month, then buy more" is a few lines of policy.

**The rest of your product.** The same policy holds plans, seats, feature flags, and rollouts, and prices everything
you meter at what you charge and what it costs you, so margin per customer, feature, and model is just there:

```ts
// with export_pdf and api_calls in the customer's plan
await policy.allow('acme', 'export_pdf');        // a feature flag: true or false
await policy.allow('acme', 'api_calls', 1);      // metered, priced, and limited like any model call
```

**Your rules.** Every step of the router is a function the policy can replace: route by plan, by margin, or by your
own model's pick. Policy code runs sandboxed, with no network, files, or environment unless your app allows them.

## How it runs

```
  ┌─ your app, one process ──────────────┐                ┌─ Limitr Cloud, optional ──┐
  │                                      │                │                           │
  │  your code                           │                │  publish prices live      │
  │     │  a model call, via your SDK    │ policy, prices │  billing and invoices     │
  │     v                                │<───────────────│  contracts and forecasts  │
  │  Limitr router <──> Limitr engine    │                │  Limitr Analyst           │
  │     │               your policy and  │───────────────>│  every customer's usage   │
  │     │               your customers   │ usage, events  │                           │
  │     │                                │                │                           │
  └─────┼────────────────────────────────┘                └───────────────────────────┘
        │  straight to the provider, with your keys
        v
  your model providers
```

Limitr isn't a proxy or a service your app calls. The router and the engine run inside your app, like any library:
each call is decided right there, against your policy and your customers, and goes straight to the provider with your
own keys. Nothing else is in the path of a call.

The engine is free and open source, and runs on its own. You keep the policy in your repo and customer data in your
own database ([how](https://github.com/dev-formata-io/limitr/blob/main/typescript/tutorial/11-running-it-in-your-app.md)).

## Your keys and prompts stay yours

- **Prompts and answers** go from your app straight to the provider, with no proxy in between. Limitr Cloud never
  gets their text (it's on `router-call` events only when your policy sets `router.content: true`).
- **Provider keys** are used by the engine but never read by its code or your policy, and each goes only to its own
  provider's hosts.
- **One secret for all of them:** a [keyring](KEYRING.md) seals every provider key into one string, opened by an
  unlock key kept somewhere else. With Limitr Cloud, Cloud holds the unlock keys (never the provider keys) and can
  revoke them on every server in about a second.

```ts
const limitr = await Limitr.cloud({ token: process.env.LIMITR_TOKEN!, keyring: process.env.LIMITR_KEYRING });
```

## Limitr Cloud

**The engine decides every call. [Limitr Cloud](https://limitr.dev) runs the business around it.** It's fully managed
and turn-key: connect with one changed line (`Limitr.cloud({ token })`) and get the billing, contracts, forecasting,
and change management you'd otherwise build and run yourself. It works from the side, over one background connection,
so it's never in the path of a call.

|  | The open-source engine | With Limitr Cloud |
|---|---|---|
| **Prices and rules** | A file in your repo, changed with a deploy | Edited live, tested on real traffic, published to every server, rolled back in a click |
| **Billing** | Yours to build | A ledger of every call, invoices through your own Stripe (or Maxio, Chargebee, ACH), revenue recognition |
| **Custom deals** | Code per customer | Custom contracts, commitments, and renewals, with live usage rules and prices per account |
| **Forecasting** | Yours to build | Forecasts of usage, revenue, and commitments, from real usage |
| **Margin** | Your own queries | Limitr Analyst simulates a change across accounts, features, and vendors before you make it |
| **Change management** | Pull requests | Every change versioned and rolled out across all your codebases, accounts, vendors, and users |

Start on the free plan, and Limitr never takes a share of your revenue. If you leave, the same policy keeps running on
the open-source engine. [Start free](https://cloud.limitr.dev/?signup) or see [pricing](https://limitr.dev/pricing).

## Learn it

- **Router tutorial:** eleven short programs, from a first call to agents and the Claude Agent SDK, in
  [TypeScript](https://github.com/dev-formata-io/limitr/tree/main/typescript/tutorial/router) and
  [Python](https://github.com/dev-formata-io/limitr/tree/main/python/tutorial/router).
- **Main tutorial:** policies, plans, pricing, and running it in your app, in
  [TypeScript](https://github.com/dev-formata-io/limitr/tree/main/typescript/tutorial) and
  [Python](https://github.com/dev-formata-io/limitr/tree/main/python/tutorial).
- **[Docs](https://limitr.dev/docs/introduction)**, and the [changelog](https://github.com/dev-formata-io/limitr/blob/main/CHANGELOG.md).
- **For coding agents:** `npx skills add dev-formata-io/limitr` gives Claude Code, Cursor, Codex, and others the
  Limitr skills (policies, the router, both SDKs), so your agent writes Limitr right.

[Limitr Network](https://github.com/dev-formata-io/limitr/tree/main/src/network) lets your services sell to agents,
paid with signed vouchers instead of API keys. The engine can also be used
from [Stof](https://stof.dev) directly.

## Get involved

- **Add a provider or a model.** A provider is one file and one import line, and the tests check it with no test to
  write: see the [catalog guide](https://github.com/dev-formata-io/limitr/blob/main/src/router/catalog/README.md).
  Prices go stale fast, so corrections are always welcome.
- **Tell us what you need.** [Open an issue](https://github.com/dev-formata-io/limitr/issues), or come talk on
  [Discord](https://discord.gg/AUyAUnxAZJ).
- **Contribute.** Bugs, tests, recipes, docs, and skills are all welcome: the
  [contributing guide](https://github.com/dev-formata-io/limitr/blob/main/CONTRIBUTING.md) covers setup and what a
  pull request needs.
- **Using Limitr in your product?** We'd like to hear about it, and help:
  [book a call with the founders](https://calendly.com/d/ctjd-5gm-qqc/limitr-demo-with-founders).

## License

Apache 2.0. See [LICENSE](https://github.com/dev-formata-io/limitr/blob/main/LICENSE).

<br/><br/><br/>

<h3 align="center">
    <a href="https://limitr.dev">
        <picture>
            <source width="100%" media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/dev-formata-io/limitr/main/content/White-Transparent-Limitr-ComboMark.svg">
            <source width="100%" media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/dev-formata-io/limitr/main/content/Green-Transparent-Limitr-ComboMark.svg">
            <img width="100%" alt="Limitr" src="https://raw.githubusercontent.com/dev-formata-io/limitr/main/content/Green-Transparent-Limitr-ComboMark.svg">
        </picture>
    </a>
</h3>
