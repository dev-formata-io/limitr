# 1. Chat and stream

The router calls a model for you, under your policy. With no policy at all it allows every call, prices it from its
model catalog, and reports it, so this is the smallest program:

```python
from limitr import Limitr

# paste your Anthropic API key here (from console.anthropic.com)
ANTHROPIC_API_KEY = 'sk-ant-...'

policy = Limitr()

# Each call ends with a 'router-call' event: who it was for, its tokens, and what it cost.
def report(name, event):
    if name == 'router-call':
        print(f"  ({event['customer']}: {event['usage']['input']} in, {event['usage']['output']} out, ${event['cost']:.6f})")

policy.add_handler('report', report)

router = policy.router(keys={'anthropic': ANTHROPIC_API_KEY})
request = {
    'model': 'anthropic/claude-sonnet-5-5',
    'max_tokens': 100,
    'messages': [{'role': 'user', 'content': 'In one sentence: what is a token?'}],
}

answer = router.chat(request)
print(answer['text'])

# The same call, streamed: the text as it arrives (put together here, to print it once).
text = ''.join(event['text'] for event in router.stream(request) if event['type'] == 'text')
print(text)
```

It prints something like:

```text
  (default: 17 in, 24 out, $0.000274)
A token is a small chunk of text, often part of a word, that a language model reads and writes.
  (default: 17 in, 22 out, $0.000254)
A token is a small piece of text that a model processes as one unit.
```

Each event comes before its answer is printed: a call is over (priced and reported) when `chat` returns, or when its
stream ends.
Calls are for the `default` customer here, made the first time a call needs it. The key goes only to Anthropic's
hosts, and the policy can use it but never read it.
