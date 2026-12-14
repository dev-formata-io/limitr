# 13. Provider limits

Everything so far is per customer. The `vendor` block sets limits across every customer of a provider: your own
spend with Anthropic, say, so a busy day can't run up a bill you didn't plan for. Each provider gets a vendor
customer ('vendor:anthropic') on the block's `plan`, and its fields meter on it, for every customer's calls. Here
Opus gets its own cap across everyone, and with `models`, calls step down a tier once that cap can't fit them:

```ts
import { Limitr } from '@formata/limitr';

// paste your Anthropic API key here (from console.anthropic.com)
const ANTHROPIC_API_KEY = 'sk-ant-...';

const policy = await Limitr.new(`
policy: {
    plans: {
        free: { default: true, entitlements: { chat: {} } }
        anthropic: {
            entitlements: {
                opus_spend: { limit: { credit: 'usd', value: 0.0025, resets: true, reset_inc: 1min } }
                spend: { limit: { credit: 'usd', value: 0.05, resets: true, reset_inc: 1min } }
            }
        }
    }
    router: {
        models: ['anthropic/claude-opus-5-5', 'anthropic/claude-sonnet-5-5', 'anthropic/claude-haiku-5-5']
        vendor: { plan: 'anthropic', cost: { 'anthropic/claude-opus*': 'opus_spend', '*': 'spend' } }
    }
}`);
await policy.ensureCustomer('acme');
await policy.ensureCustomer('globex');

policy.addHandler('report', (name, event) => {
    if (name !== 'router-call') return;
    console.log(`${event.customer}: ${event.model}${event.fell_back_from ? ` (asked for ${event.fell_back_from})` : ''}`);
});

const router = await policy.router({ keys: { anthropic: ANTHROPIC_API_KEY } });
for (const customer of ['acme', 'globex', 'acme']) {
    await router.chat({
        model: 'anthropic/claude-opus-5-5',
        max_tokens: 100,
        messages: [{ role: 'user', content: 'In one sentence: why cap provider spend?' }],
    }, { customer });
}
```

It prints something like:

```text
acme: claude-opus-5-5
globex: claude-sonnet-5-5 (asked for anthropic/claude-opus-5-5)
acme: claude-sonnet-5-5 (asked for anthropic/claude-opus-5-5)
```

Acme's first call fit the Opus cap. What was left of it couldn't fit another whole call, so the next calls ran on
Sonnet, for Globex as well as Acme: the cap is shared by everyone. When the minute resets, calls go back to Opus.

The section's fields meter on the call's customer, and the `vendor` block's on the vendor only. Nothing is matched by
name, and each name is checked against its plan when the policy loads. Both can apply to the same call: a customer's
own cost limit and your provider cap, Ex. `cost: 'spend'` beside `vendor: { plan: 'anthropic', cost: 'provider_spend'
}`. The block takes the same fields as the section (`requests`, `tokens`, `cost`, `time`, `parallel`), so a provider
rate limit is `vendor: { plan: 'anthropic', tokens: 'provider_tpm' }`. In each `router-call` event, `vendor` names the
vendor customer, and its meters are your usage with that provider.
