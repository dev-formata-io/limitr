# 4. Rate limits

`requests` counts each call against an entitlement, and `parallel` holds one of an entitlement's slots while a call
runs. Past a limit that resets within a minute, a call is refused as a rate limit that says when to try again.
Through `router.chat` that's a `LimitrRouterError`:

```python
from limitr import Limitr, LimitrRouterError

# paste your Anthropic API key here (from console.anthropic.com)
ANTHROPIC_API_KEY = 'sk-ant-...'

policy = Limitr('''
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
}''')
policy.ensure_customer('acme')

router = policy.router(keys={'anthropic': ANTHROPIC_API_KEY}, customer='acme')
request = {
    'model': 'anthropic/claude-sonnet-5-5',
    'max_tokens': 50,
    'messages': [{'role': 'user', 'content': 'In five words: what is a rate limit?'}],
}

# A stream holds its slot until it ends: a second call while it's open is refused.
stream = router.stream(request)
next(stream)
try:
    router.chat(request)
except LimitrRouterError as error:
    print(f'while a stream is open: {error} (try again in {error.retry_after}s)')
stream.close()   # stopping early gives the slot back

print(router.chat(request)['text'])
try:
    router.chat(request)
except LimitrRouterError as error:
    print(f'the third call this minute: {error} (try again in {error.retry_after}s)')
```

It prints something like:

```text
while a stream is open: too many calls at once (try again in 1s)
Limits how often requests happen.
the third call this minute: too many requests (try again in 57s)
```

A refused call never reaches the provider and isn't counted. `error.kind` is `'denied'` for every refusal; one that
resets later (Ex. hourly) is refused with `out of requests` and still says `retry_after`. `tokens` (or
`input_tokens` and `output_tokens`) does the same for a call's tokens, capping its output at what's left. Through a
provider's SDK, these are the SDK's own rate limit error (a 429 with `retry-after`), which it waits out and retries.
