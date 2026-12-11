# 6. Request meta

A call can bound itself further, never loosen the policy. Through a provider's SDK that's the `x-limitr-meta` header,
a JSON object; through `router.chat`, its `meta`. `max_cost` (USD) caps the call's output so it costs no more, and
`tags` go on its event for grouping calls:

```ts
import Anthropic from '@anthropic-ai/sdk';
import { Limitr } from '@formata/limitr';

// paste your Anthropic API key here (from console.anthropic.com)
const ANTHROPIC_API_KEY = 'sk-ant-...';

const policy = await Limitr.new(`
policy: {
    plans: { free: { default: true } }
}`);
await policy.ensureCustomer('acme');

policy.addHandler('report', (name, event) => {
    if (name !== 'router-call') return;
    if (event.outcome === 'ok') console.log(`  (${event.usage.output} tokens out, $${event.cost.toFixed(6)}, tags ${JSON.stringify(event.tags)})`);
});

const router = await policy.router();
const client = new Anthropic({ apiKey: ANTHROPIC_API_KEY, fetch: router.fetch });

const message = await client.messages.create({
    model: 'claude-sonnet-5-5',
    max_tokens: 1000,
    messages: [{ role: 'user', content: 'Explain token budgets in detail.' }],
}, { headers: { 'x-limitr-customer': 'acme', 'x-limitr-meta': JSON.stringify({ max_cost: 0.001, tags: ['docs', 'beta'] }) } });
console.log(`stopped: ${message.stop_reason}`);

try {
    await client.messages.create({
        model: 'claude-sonnet-5-5',
        max_tokens: 100,
        messages: [{ role: 'user', content: 'Hi' }],
    }, { headers: { 'x-limitr-customer': 'acme', 'x-limitr-meta': JSON.stringify({ max_cost: 0.0000001 }) } });
} catch (error) {
    if (!(error instanceof Anthropic.PermissionDeniedError)) throw error;
    console.log(`refused: ${error.error?.error?.message}`);
}
```

It prints something like:

```text
  (98 tokens out, $0.000998, tags ["docs","beta"])
stopped: max_tokens
refused: the call costs more than its max_cost ($0.0000001)
```

The first call asked for up to 1,000 tokens, but its max_cost capped it at what $0.001 buys, so the answer stopped
there. The second call's input alone cost more than its max_cost, so it was refused before it was sent. With
`models` (chapter 5), a tier that can't give a call its whole `max_tokens` within its max_cost is passed over for a
cheaper one. `fallback: false` keeps a call on its own model, and meta that isn't valid is refused, saying why.
