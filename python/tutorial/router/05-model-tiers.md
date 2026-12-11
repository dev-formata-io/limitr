# 5. Model tiers

`models` lists models best first. A call to one of them runs on the first, from its own model down, that its
entitlements can afford whole, so the limits a policy already has become the routing. Here each customer has a little
Opus budget and a bigger one for everything else:

```python
from limitr import Limitr

# paste your Anthropic API key here (from console.anthropic.com)
ANTHROPIC_API_KEY = 'sk-ant-...'

policy = Limitr('''
policy: {
    plans: {
        free: {
            default: true
            entitlements: {
                opus_spend: { limit: { credit: 'usd', value: 0.0025, resets: true, reset_inc: 1min } }
                spend: { limit: { credit: 'usd', value: 0.05, resets: true, reset_inc: 1min } }
            }
        }
    }
    router: {
        models: ['anthropic/claude-opus-5-5', 'anthropic/claude-sonnet-5-5', 'anthropic/claude-haiku-5-5']
        budget: { 'anthropic/claude-opus*': 'opus_spend', '*': 'spend' }
    }
}''')
policy.ensure_customer('acme')

def report(name, event):
    if name == 'router-call':
        moved = f" (asked for {event['fell_back_from']})" if event.get('fell_back_from') else ''
        print(f"{event['model']}{moved}")

policy.add_handler('report', report)

router = policy.router(keys={'anthropic': ANTHROPIC_API_KEY}, customer='acme')
for _ in range(3):
    router.chat({
        'model': 'anthropic/claude-opus-5-5',
        'max_tokens': 100,
        'messages': [{'role': 'user', 'content': 'In one sentence: why tier models?'}],
    })
```

It prints something like:

```text
claude-opus-5-5
claude-sonnet-5-5 (asked for anthropic/claude-opus-5-5)
claude-sonnet-5-5 (asked for anthropic/claude-opus-5-5)
```

The first call fit Opus's budget. After it, what's left of Opus's minute can't give a call its whole 100 tokens, so
the next calls run whole on Sonnet, priced and settled there, instead of being refused or cut short. Only when no
tier fits whole does a call run trimmed on the first that fits at all. A model not in the list is left alone, the
models after a call's are also its fallback when its provider keeps failing, and `models` can be a function of the
call (`(call: obj): list => ...`) to route by input size, feature, or anything the call knows.
