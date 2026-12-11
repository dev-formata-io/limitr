# 10. Agents

`router.run` is the tool loop of the last chapter, done for you: it calls the model, runs the tools it asks for, sends
the results back, and repeats until the model is done. It offers the policy's tools to the customer as their
entitlements allow, and takes your own as plain functions, so one run can use both. Each of the run's model calls is
under the policy, as any other call is:

```ts
import { Limitr } from '@formata/limitr';

// paste your Anthropic API key here (from console.anthropic.com)
const ANTHROPIC_API_KEY = 'sk-ant-...';

const policy = await Limitr.new(`
policy: {
    plans: {
        free: {
            default: true
            entitlements: { spend: { limit: { credit: 'usd', value: 0.05, resets: true, reset_inc: 1min } } }
        }
    }
    router: { budget: 'spend' }
    tools: {
        #[tool({'description': 'What to wear for a temperature', 'params': {'celsius': 'degrees Celsius'}})]
        fn what_to_wear(celsius: float) -> str {
            if (celsius < 10) return 'a warm coat';
            if (celsius < 20) return 'a light jacket';
            'a t-shirt'
        }
    }
}`);
await policy.ensureCustomer('acme');
policy.addHandler('report', (name, event) => {
    if (name === 'router-call') console.log(`  (${event.customer}: $${event.cost.toFixed(6)})`);
});
const router = await policy.router({ keys: { anthropic: ANTHROPIC_API_KEY } });

const run = await router.run({
    model: 'anthropic/claude-sonnet-5-5',
    max_tokens: 300,
    messages: [{ role: 'user', content: 'What should I wear in Boston today? One sentence.' }],
    tools: {
        // a tool in your app: here a stand-in for a weather service
        weather: {
            description: 'The weather in a city right now',
            schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
            run: async ({ city }) => `Sunny and 21°C in ${city}`,
        },
    },
}, { customer: 'acme' });

console.log(run.text);
console.log(`${run.turns} turns, ${run.tool_calls} tool calls, stopped: ${run.stop}`);
```

It prints something like:

```text
  (acme: $0.002046)
  (acme: $0.001932)
It's sunny and 21°C in Boston, so a t-shirt is all you need.
2 turns, 1 tool calls, stopped: end
```

The model sees `weather` and `what_to_wear` side by side, and may call both. A tool's `run` in your app gets the
model's arguments as an object, and can be async: a database query, a call to another service, anything. What it
returns goes back to the model (a string as it is, anything else as JSON). When it throws, the model sees the error
and the run goes on. Give it an `entitlement` and it's gated like the policy's tools. A tool of yours with the same
name as one of the policy's wins. `policy_tools: false` on the request offers none of the policy's, and a list of names
offers only those.

The run is the whole conversation (`messages`), its `usage` over every call, how many `turns` and `tool_calls` it
made, and why it stopped:

| `stop` | Why |
|---|---|
| `'end'` | the model is done |
| `'denied'` | the policy refused a call (Ex. out of budget): `run.error` says why |
| `'turns'`, `'tool_calls'`, `'time'` | a limit was reached: 10 turns and 50 tool calls by default |
| `'max_tokens'` | the last answer was cut |
| `'error'` | the provider or the network failed (`run.error`) |

A refusal ends the run instead of throwing, with everything so far in it: to go on later, call `run` again with
`messages: run.messages`. Set a run's own limits on the request, Ex. `limits: { turns: 5, tool_calls: 10, time: 60_000 }`
(milliseconds). A run's calls take the router's defaults and the request meta of chapter 6, as `chat`'s do.

The next chapter runs the Claude Agent SDK under the policy: [the Claude Agent SDK](11-claude-agent-sdk.md).
