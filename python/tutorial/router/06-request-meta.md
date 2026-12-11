# 6. Request meta

A call can bound itself further, never loosen the policy. Through a provider's SDK that's the `x-limitr-meta` header,
a JSON object; through `router.chat`, its `meta`. `max_cost` (USD) caps the call's output so it costs no more, and
`tags` go on its event for grouping calls:

```python
import json

import anthropic
from limitr import Limitr

# paste your Anthropic API key here (from console.anthropic.com)
ANTHROPIC_API_KEY = 'sk-ant-...'

policy = Limitr('''
policy: {
    plans: { free: { default: true } }
}''')
policy.ensure_customer('acme')

def report(name, event):
    if name == 'router-call' and event['outcome'] == 'ok':
        print(f"  ({event['usage']['output']} tokens out, ${event['cost']:.6f}, tags {event.get('tags')})")

policy.add_handler('report', report)

router = policy.router()
client = anthropic.Anthropic(api_key=ANTHROPIC_API_KEY, http_client=router.http_client())

message = client.messages.create(
    model='claude-sonnet-5-5',
    max_tokens=1000,
    messages=[{'role': 'user', 'content': 'Explain token budgets in detail.'}],
    extra_headers={
        'x-limitr-customer': 'acme',
        'x-limitr-meta': json.dumps({'max_cost': 0.001, 'tags': ['docs', 'beta']}),
    },
)
print(f'stopped: {message.stop_reason}')

try:
    client.messages.create(
        model='claude-sonnet-5-5',
        max_tokens=100,
        messages=[{'role': 'user', 'content': 'Hi'}],
        extra_headers={'x-limitr-customer': 'acme', 'x-limitr-meta': json.dumps({'max_cost': 0.0000001})},
    )
except anthropic.PermissionDeniedError as error:
    print(f"refused: {error.body['error']['message']}")
```

It prints something like:

```text
  (98 tokens out, $0.000998, tags ['docs', 'beta'])
stopped: max_tokens
refused: the call costs more than its max_cost ($0.0000001)
```

The first call asked for up to 1,000 tokens, but its max_cost capped it at what $0.001 buys, so the answer stopped
there. The second call's input alone cost more than its max_cost, so it was refused before it was sent. With
`models` (chapter 5), a tier that can't give a call its whole `max_tokens` within its max_cost is passed over for a
cheaper one. `fallback: false` keeps a call on its own model, and meta that isn't valid is refused, saying why.
