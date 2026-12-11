# 7. Your own hooks

The router's steps are functions on it, like a type's: define one of the same name in the policy's `router` section
and it runs instead, while the others still run. `before` replaces the whole first hook (a returned reason refuses the
call), and the steps are there for it to call:

```python
from limitr import Limitr, LimitrRouterError

# paste your Anthropic API key here (from console.anthropic.com)
ANTHROPIC_API_KEY = 'sk-ant-...'

policy = Limitr('''
policy: {
    credits: { request: { label: 'Request' } }
    plans: {
        free: {
            default: true
            entitlements: { rpm: { limit: { credit: 'request', value: 10, resets: true, reset_inc: 1min } } }
        }
    }
    router: {
        requests: 'rpm'

        // every call says which feature it's for, and the 'internal' feature isn't counted
        fn before(call: obj) -> unknown {
            if (call.feature == null) return 'say which feature this call is for';
            if (call.feature == 'internal') return null;
            self.limit_requests(call)
        }
    }
}''')
policy.ensure_customer('acme')

router = policy.router(keys={'anthropic': ANTHROPIC_API_KEY}, customer='acme')
request = {
    'model': 'anthropic/claude-sonnet-5-5',
    'max_tokens': 50,
    'messages': [{'role': 'user', 'content': 'In five words: what is a hook?'}],
}

try:
    router.chat(request)
except LimitrRouterError as error:
    print(f'refused: {error}')
router.chat(request, feature='summarize')
router.chat(request, feature='internal')
print(f"requests counted: {policy.value('acme', 'rpm'):.0f}")
```

It prints something like:

```text
refused: say which feature this call is for
requests counted: 1
```

A step returns null or a reason. The steps are `limit_requests`, `hold_parallel`, `hold_tokens`, `hold_budget`,
`choose_model` (with `models`) and `limit_cost`, and their partners after the call (`settle_budget`,
`release_parallel`, ...); `after` and `error` run once the call is over, with its `usage` and `cost`. A hook can call
the engine for anything else (`call.policy.allow(call.customer, 'chat', 1)`), and `self.call_context(call)` gives the
call's tokens and prices to meter a credit with `catalog: 'tokens'`.
