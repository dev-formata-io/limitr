# 1. Chat and stream

The router calls a model for you, under your policy. With no policy at all it allows every call, prices it from its
model catalog, and reports it, so this is the smallest program:

```ts
import { Limitr } from '@formata/limitr';

// paste your Anthropic API key here (from console.anthropic.com)
const ANTHROPIC_API_KEY = 'sk-ant-...';

const policy = await Limitr.new();

// Each call ends with a 'router-call' event: who it was for, its tokens, and what it cost.
policy.addHandler('report', (name, event) => {
    if (name !== 'router-call') return;
    console.log(`  (${event.customer}: ${event.usage.input} in, ${event.usage.output} out, $${event.cost.toFixed(6)})`);
});

const router = await policy.router({ keys: { anthropic: ANTHROPIC_API_KEY } });
const request = {
    model: 'anthropic/claude-sonnet-5-5',
    max_tokens: 100,
    messages: [{ role: 'user', content: 'In one sentence: what is a token?' }],
};

const answer = await router.chat(request);
console.log(answer.text);

// The same call, streamed: the text as it arrives (put together here, to print it once).
let text = '';
for await (const event of router.stream(request)) if (event.type === 'text') text += event.text;
console.log(text);
```

It prints something like:

```text
  (default: 17 in, 24 out, $0.000274)
A token is a small chunk of text, often part of a word, that a language model reads and writes.
  (default: 17 in, 22 out, $0.000254)
A token is a small piece of text that a model processes as one unit.
```

Each event comes before its answer is printed: a call is over (priced and reported) when `chat` resolves, or when
its stream ends. Calls are for the `default` customer here, made the first time a call needs it. The key goes only to
Anthropic's hosts, and the policy can use it but never read it.
