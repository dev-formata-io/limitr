# 4. Rate limits

`requests` counts each call against an entitlement, and `parallel` holds one of an entitlement's slots while a call
runs. Past a limit that resets within a minute, a call is refused as a rate limit that says when to try again.
Through `router.chat` that's a `LimitrRouterError`:

```ts
import { Limitr, LimitrRouterError } from '@formata/limitr';

// paste your Anthropic API key here (from console.anthropic.com)
const ANTHROPIC_API_KEY = 'sk-ant-...';

const policy = await Limitr.new(`
policy: {
    credits: { request: { label: 'Request' }, call: { label: 'Call' } }
    plans: {
        free: {
            default: true
            entitlements: {
                rpm: { limit: { credit: 'request', value: 2, resets: true, reset_inc: 1min } }
                at_once: { limit: { credit: 'call', value: 1 } }
            }
        }
    }
    router: { requests: 'rpm', parallel: 'at_once' }
}`);
await policy.ensureCustomer('acme');

const router = await policy.router({ keys: { anthropic: ANTHROPIC_API_KEY }, customer: 'acme' });
const request = {
    model: 'anthropic/claude-sonnet-5-5',
    max_tokens: 50,
    messages: [{ role: 'user', content: 'In five words: what is a rate limit?' }],
};

// A stream holds its slot until it ends: a second call while it's open is refused.
const stream = router.stream(request);
await stream.next();
try {
    await router.chat(request);
} catch (error) {
    if (!(error instanceof LimitrRouterError)) throw error;
    console.log(`while a stream is open: ${error.message} (try again in ${error.retryAfter}s)`);
}
await stream.return();   // stopping early gives the slot back

console.log((await router.chat(request)).text);
try {
    await router.chat(request);
} catch (error) {
    if (!(error instanceof LimitrRouterError)) throw error;
    console.log(`the third call this minute: ${error.message} (try again in ${error.retryAfter}s)`);
}
```

It prints something like:

```text
while a stream is open: too many calls at once (try again in 1s)
Limits how often requests happen.
the third call this minute: too many requests (try again in 57s)
```

A refused call never reaches the provider and isn't counted. `error.kind` is `'denied'` for every refusal; one that
resets later (Ex. hourly) is refused with `out of requests` and still says `retryAfter`. `tokens` (or `input_tokens`
and `output_tokens`) does the same for a call's tokens, capping its output at what's left. Through a provider's SDK,
these are the SDK's own rate limit error (a 429 with `retry-after`), which it waits out and retries.
