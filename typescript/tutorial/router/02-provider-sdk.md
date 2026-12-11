# 2. A provider's SDK

An app that already calls Claude with the Anthropic SDK changes one line: the SDK's `fetch`. Its requests then go
through the router, and it keeps its own types, streaming, and errors. Each call says who it's for with a header, so
one client serves every customer:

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
await policy.ensureCustomer('globex');

policy.addHandler('report', (name, event) => {
    if (name !== 'router-call') return;
    console.log(`  (${event.customer}: $${event.cost.toFixed(6)})`);
});

// the one changed line: the SDK sends its requests through the router (with its own key)
const router = await policy.router();
const client = new Anthropic({ apiKey: ANTHROPIC_API_KEY, fetch: router.fetch });

for (const customer of ['acme', 'globex']) {
    const message = await client.messages.create({
        model: 'claude-sonnet-5-5',
        max_tokens: 100,
        messages: [{ role: 'user', content: 'In one sentence: what is a quota?' }],
    }, { headers: { 'x-limitr-customer': customer } });   // who this call is for
    console.log(`[${customer}] ${message.content[0].type === 'text' ? message.content[0].text : ''}`);
}
```

It prints something like:

```text
  (acme: $0.000294)
[acme] A quota is a fixed limit on how much of something you can use in a given period.
  (globex: $0.000284)
[globex] A quota is a set limit on how much of something can be used or produced.
```

The router prices a request as the provider at the host it goes to, so the OpenAI SDK pointed at Groq is priced as
Groq. `x-limitr-feature` says which feature a call is for.
