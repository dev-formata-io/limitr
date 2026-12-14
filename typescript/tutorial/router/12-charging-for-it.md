# 12. Charging for it

The same router bills. A limit's `mode` decides what happens at it: a **hard** limit controls (a call is capped at
what's left, then refused), a **soft** limit bills (what's past it is overage, never refused), and **observe** only
meters. A credit's `price` is what the customer pays: an `amount` per unit, or `overhead_mul`, the unit's cost times
it. Here each customer gets 100 tokens a month included, then pays what their tokens cost you plus 20%:

```ts
import { Limitr } from '@formata/limitr';

// paste your Anthropic API key here (from console.anthropic.com)
const ANTHROPIC_API_KEY = 'sk-ant-...';

const policy = await Limitr.new(`
policy: {
    credits: { token: { label: 'Token', catalog: 'tokens', price: { overhead_mul: 1.2 } } }
    plans: {
        free: {
            default: true
            entitlements: {
                tokens: { limit: { credit: 'token', mode: 'soft', value: 100, resets: true, reset_sch: 'monthly' } }
            }
        }
    }
    router: { tokens: 'tokens' }
}`);
await policy.ensureCustomer('acme');

policy.addHandler('bill', (name, call) => {
    if (name !== 'router-call') return;
    console.log(`${call.model}: ${call.usage.input + call.usage.output} tokens, cost $${call.cost}, billed $${call.billed}`);
});

const router = await policy.router({ keys: { anthropic: ANTHROPIC_API_KEY }, customer: 'acme' });
for (let i = 0; i < 3; i++) {
    await router.chat({
        model: 'anthropic/claude-sonnet-5-5',
        max_tokens: 100,
        messages: [{ role: 'user', content: 'In one sentence: why bill by usage?' }],
    });
}
```

It prints something like:

```text
claude-sonnet-5-5: 50 tokens, cost $0.00034, billed $0
claude-sonnet-5-5: 50 tokens, cost $0.00034, billed $0
claude-sonnet-5-5: 50 tokens, cost $0.00034, billed $0.000408
```

The first 100 tokens were included, so those calls billed nothing. The third went past them, and its 50 tokens billed
their cost plus 20%. `catalog: 'tokens'` makes a token's cost follow the model it ran on, so the margin is the same on
Opus or Haiku. Each `router-call` event carries the call's bill: `billed`, `margin` (billed less cost), and `bills`,
one line per entitlement it metered. Send them to your billing, or connect [Limitr Cloud](https://limitr.dev), which
invoices them.

The same pieces make the other common ways to charge:

- **Pay as you go:** a soft limit of 0, so every token bills.
- **Prepaid credits:** a hard limit of 0, with a plan's `topups` as the credits: calls draw them down and are refused
  when they're gone, and `applyCustomerTopup` adds a pack. Included top-ups come with the plan.
- **Credits that cover usage first:** grants and top-ups on a soft limit are used before anything is billed.
- **Control and billing together:** a field can name a list, each by its own mode, Ex. `tokens: ['tpm', 'tokens']`:
  a hard per-minute rate that trims, and a soft monthly allowance that bills. Give the rate limit a credit with no
  cost (Ex. `tok: { label: 'Token' }`), so the call's cost is counted once, on the allowance that bills it.
- **Per call or per minute:** `requests` meters one per call, and `time` how long a call took, priced the same way.
