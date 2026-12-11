# 2. A provider's SDK

An app that already calls Claude with the Anthropic SDK changes one line: the SDK's HTTP client. Its requests then go
through the router, and it keeps its own types, streaming, and errors. Each call says who it's for with a header, so
one client serves every customer:

```python
import anthropic
from limitr import Limitr

# paste your Anthropic API key here (from console.anthropic.com)
ANTHROPIC_API_KEY = 'sk-ant-...'

policy = Limitr('''
policy: {
    plans: { free: { default: true } }
}''')
policy.ensure_customer('acme')
policy.ensure_customer('globex')

def report(name, event):
    if name == 'router-call':
        print(f"  ({event['customer']}: ${event['cost']:.6f})")

policy.add_handler('report', report)

# the one changed line: the SDK sends its requests through the router (with its own key)
router = policy.router()
client = anthropic.Anthropic(api_key=ANTHROPIC_API_KEY, http_client=router.http_client())

for customer in ['acme', 'globex']:
    message = client.messages.create(
        model='claude-sonnet-5-5',
        max_tokens=100,
        messages=[{'role': 'user', 'content': 'In one sentence: what is a quota?'}],
        extra_headers={'x-limitr-customer': customer},   # who this call is for
    )
    print(f'[{customer}] {message.content[0].text}')
```

It prints something like:

```text
  (acme: $0.000294)
[acme] A quota is a fixed limit on how much of something you can use in a given period.
  (globex: $0.000284)
[globex] A quota is a set limit on how much of something can be used or produced.
```

The router prices a request as the provider at the host it goes to, so the OpenAI SDK pointed at Groq is priced as
Groq. `anthropic.AsyncAnthropic(http_client=router.async_http_client())` is the same for async code, and
`x-limitr-feature` says which feature a call is for.
