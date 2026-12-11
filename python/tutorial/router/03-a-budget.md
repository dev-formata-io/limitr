# 3. A budget

A budget is an entitlement in `usd` that the router's `budget` names: no hooks to write. Before each call the router
caps its output at what's left and holds the most it can cost; after, it settles at what the call cost. Here each
customer gets a tenth of a cent a minute:

```python
import anthropic
from limitr import Limitr

# paste your Anthropic API key here (from console.anthropic.com)
ANTHROPIC_API_KEY = 'sk-ant-...'

policy = Limitr('''
policy: {
    plans: {
        free: {
            default: true
            entitlements: { spend: { limit: { credit: 'usd', value: 0.001, resets: true, reset_inc: 1min } } }
        }
    }
    router: { budget: 'spend' }
}''')
policy.ensure_customer('acme')
policy.ensure_customer('globex')

router = policy.router()
# max_retries=0 shows the refusal: by default the SDK waits out a rate limit and tries again on its own
client = anthropic.Anthropic(api_key=ANTHROPIC_API_KEY, http_client=router.http_client(), max_retries=0)

def ask(customer, question):
    return client.messages.create(
        model='claude-sonnet-5-5',
        max_tokens=100,
        messages=[{'role': 'user', 'content': f'In one sentence: {question}'}],
        extra_headers={'x-limitr-customer': customer},
    )

answered = 0
try:
    for question in ['What is a rate limit?', 'What is a quota?', 'What is a budget?', 'What is a credit?'] * 3:
        ask('acme', question)
        answered += 1
except anthropic.RateLimitError as error:
    reason = error.body['error']['message']
    print(f"acme: {answered} answered, then refused: {reason} (try again in {error.response.headers['retry-after']}s)")
print(f"acme spent ${policy.value('acme', 'spend'):.6f} of $0.001 this minute")

ask('globex', 'What is a budget?')
print(f"globex spent ${policy.value('globex', 'spend'):.6f}: a minute of its own")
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
(`anthropic.PermissionDeniedError`, `out of budget`), which still carries `retry-after`, since an SDK shouldn't wait a
month on its own.
