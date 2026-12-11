# 8. Your own models

The router can call a model your own code runs: a local model, a vendor's SDK, a company gateway. Give it as a
function in `providers` that takes the call and yields its events, and price its models in the policy's
`router.catalog`, which is also where a negotiated rate for a catalog model goes. Calls to it go through the policy
like any other, so this one needs no key:

```python
from limitr import Limitr, LimitrRouterError

policy = Limitr('''
policy: {
    plans: {
        free: {
            default: true
            entitlements: { spend: { limit: { credit: 'usd', value: 1 } } }
        }
    }
    router: {
        budget: 'spend'
        catalog: {
            providers: {
                house: { models: { echo: { label: 'Echo', context: 8000, prices: { input: 0.1, output: 0.4 } } } }
            }
        }
    }
}''')
policy.ensure_customer('acme')

def report(name, event):
    if name == 'router-call':
        print(f"  ({event['provider']}/{event['model']}: {event['outcome']}, ${event['cost']:.8f})")

policy.add_handler('report', report)

# A model of your own: it gets the call (model, stream, and the request in the common format) and yields events.
def house(call):
    words = call['request']['messages'][-1]['content'].split()
    yield {'type': 'text', 'text': ' '.join(reversed(words))}
    yield {'type': 'usage', 'usage': {'input': len(words), 'output': len(words)}}
    yield {'type': 'stop', 'stop': 'end'}

router = policy.router(providers={'house': house}, customer='acme')
answer = router.chat({'model': 'house/echo', 'messages': [{'role': 'user', 'content': 'models of your own'}]})
print(answer['text'])

try:
    router.chat({'model': 'house/other', 'messages': [{'role': 'user', 'content': 'Hi'}]})
except LimitrRouterError as error:
    print(f'refused: {error}')
```

It prints:

```text
  (house/echo: ok, $0.00000200)
own your of models
  (house/other: refused, $0.00000000)
refused: the model 'other' on 'house' isn't in the catalog (price it in the policy's router.catalog, at providers.house.models.other.prices, or set router.unknown)
```

An error is an event too (`{'type': 'error', 'error': {'kind': 'overloaded', 'message': ..., 'retry': True}}`), so
retries, fallback and `models` tiers work with your model as with any other. A provider the catalog doesn't have but
whose API speaks a format the router knows (OpenAI's Chat Completions, Ex.) needs no code: its entry in
`router.catalog` (`adapter`, `hosts`, `key`, `models`), its `url` in `providers`, and its key in `keys`. To add a
provider to the bundled catalog for everyone, see `src/router/catalog/README.md` in the repository.
