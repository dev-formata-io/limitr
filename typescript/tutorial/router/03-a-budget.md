# 3. A budget

A budget is an entitlement in `usd` that the router's `budget` names: no hooks to write. Before each call the router
caps its output at what's left and holds the most it can cost; after, it settles at what the call cost. Here each
customer gets a tenth of a cent a minute:

```ts
import Anthropic from '@anthropic-ai/sdk';
import { Limitr } from '@formata/limitr';

// paste your Anthropic API key here (from console.anthropic.com)
const ANTHROPIC_API_KEY = 'sk-ant-...';

const policy = await Limitr.new(`
policy: {
    plans: {
        free: {
            default: true
            entitlements: { spend: { limit: { credit: 'usd', value: 0.001, resets: true, reset_inc: 1min } } }
        }
    }
    router: { budget: 'spend' }
}`);
await policy.ensureCustomer('acme');
await policy.ensureCustomer('globex');

const router = await policy.router();
// maxRetries: 0 shows the refusal: by default the SDK waits out a rate limit and tries again on its own
const client = new Anthropic({ apiKey: ANTHROPIC_API_KEY, fetch: router.fetch, maxRetries: 0 });

const ask = (customer: string, question: string) => client.messages.create({
    model: 'claude-sonnet-5-5',
    max_tokens: 100,
    messages: [{ role: 'user', content: `In one sentence: ${question}` }],
}, { headers: { 'x-limitr-customer': customer } });

let answered = 0;
try {
    for (let i = 0; i < 3; i++) {
        for (const question of ['What is a rate limit?', 'What is a quota?', 'What is a budget?', 'What is a credit?']) {
            await ask('acme', question);
            answered++;
        }
    }
} catch (error) {
    if (!(error instanceof Anthropic.RateLimitError)) throw error;
    console.log(`acme: ${answered} answered, then refused: ${error.error?.error?.message} (try again in ${error.headers?.get('retry-after')}s)`);
}
console.log(`acme spent $${(await policy.value('acme', 'spend'))?.toFixed(6)} of $0.001 this minute`);

await ask('globex', 'What is a budget?');
console.log(`globex spent $${(await policy.value('globex', 'spend'))?.toFixed(6)}: a minute of its own`);
```

It prints something like:

```text
acme: 3 answered, then refused: spending too fast (try again in 52s)
acme spent $0.000862 of $0.001 this minute
globex spent $0.000294: a minute of its own
```

The last call that fit got a shorter answer (its output capped at what was left), and the next was refused before it
reached Anthropic, as the SDK's own rate limit error with `retry-after`. The cap uses the call's input tokens counted
before it's sent, an estimate the router corrects as calls report their real counts, so a budget can end a few
millionths of a dollar over on the first calls (the router reference shows how to count exactly). A budget that
resets later than a minute (Ex. `reset_sch: 'monthly'`) is refused as a permission error instead
(`Anthropic.PermissionDeniedError`, `out of budget`), which still carries `retry-after`, since an SDK shouldn't wait a
month on its own.
