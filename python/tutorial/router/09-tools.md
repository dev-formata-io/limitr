# 9. Tools

A model can ask your code to do something: look up an order, check the weather, issue a refund. You offer it tools,
each a name, a description, and a JSON schema for its arguments. It answers with the calls it wants, they run, and
the results go back to it in the next call. Every one of those model calls goes through the router, so each is under
the policy. Tools come from three places:

| Where it's written | What it is | Use it for |
|---|---|---|
| The policy's `tools` section | A Stof function with `#[tool]`: its signature is the schema | Tools that travel with the policy: one place to change them, for every app that loads it |
| The policy's `capabilities` | A capability (a function the app can run too), a tool unless it says `tool: false` | A function both your app and a model use |
| Your app | A plain function in your own language | Anything that needs your app: its database, its services |

A tool can name an `entitlement`: a feature gate. A customer whose plan doesn't have it never sees the tool, and a
call made after it's gone (Ex. the plan changed) is refused, with why, for the model to read. Nothing is counted: a
tool that should meter or charge does that itself.

Here the policy has two tools, one of them for `pro` customers only, and the Anthropic SDK of chapter 2 offers them.
`router.tools` gives the tools a customer may use in the SDK's own format, and `router.run_tools` runs the ones the
model asks for and gives back the results to send:

```python
import anthropic
from limitr import Limitr

# paste your Anthropic API key here (from console.anthropic.com)
ANTHROPIC_API_KEY = 'sk-ant-...'

policy = Limitr("""
policy: {
    plans: {
        free: { default: true }
        pro: { entitlements: { forecasts: {} } }
    }
    tools: {
        #[tool({'description': 'The weather in a city right now', 'params': {'city': 'the city'}})]
        fn weather(city: str) -> str { `Sunny and 21°C in ${city}` }

        #[tool({'description': "The week's forecast for a city", 'entitlement': 'forecasts'})]
        fn forecast(city: str) -> str { `Sunny all week in ${city}` }
    }
}""")
policy.ensure_customer('acme')
policy.ensure_customer('globex', 'pro')

def report(name, event):
    if name == 'router-tool':
        print(f"  ({event['customer']} ran {event['tool']}: {event['outcome']})")

policy.add_handler('report', report)
router = policy.router()
client = anthropic.Anthropic(api_key=ANTHROPIC_API_KEY, http_client=router.http_client())

def ask(customer, question):
    tools = router.tools(customer=customer, format='anthropic')
    print(f"{customer} gets: {', '.join(tool['name'] for tool in tools)}")
    messages = [{'role': 'user', 'content': question}]
    while True:
        message = client.messages.create(model='claude-sonnet-5-5', max_tokens=300, messages=messages, tools=tools,
                                         extra_headers={'x-limitr-customer': customer})
        if message.stop_reason != 'tool_use':
            return next(block.text for block in message.content if block.type == 'text')
        messages.append({'role': 'assistant', 'content': message.content})
        messages.append({'role': 'user', 'content': router.run_tools(message, customer=customer, format='anthropic')})

print(ask('acme', 'What should I wear in Boston today? One sentence.'))
print(ask('globex', 'What should I pack for a week in Boston? One sentence.'))
```

It prints something like:

```text
acme gets: weather
  (acme ran weather: ok)
It's sunny and 21°C in Boston, so a t-shirt with a light jacket for later.
globex gets: weather, forecast
  (globex ran forecast: ok)
Sunny all week in Boston: pack light layers and sunglasses.
```

Each `router-tool` event says who ran which tool, where it came from (`source`: `policy`, `capability`, or `host`),
and how it went (`ok`, `error`, or `refused`). The formats are `'anthropic'`, `'openai'` (Responses),
`'openai_chat'`, `'gemini'`, and `'common'` (the router's own). Your own tools mix in freely: put them in `tools`
beside the policy's, and `run_tools` leaves their calls to you. It takes the SDK's answer object as it is, or a dict.

## A capability as a tool

A capability in the policy is a tool too, with no extra code, unless it says `tool: false` (one only your app runs).
It can name an `entitlement` the same way:

```stof norun
capabilities: {
    lookup: {
        description: 'Look up an order'
        parameters: [{ name: 'id', description: 'The order number', schema_type: 'integer' }]
        entitlement: 'support'
        #[run]
        fn find() { self.set_result(`order ${self.input.id}: shipped`); }
    }
}
```

## In the router's own format

With `router.chat`, ask for the policy's tools with `'policy_tools': True` (or a list of names), and add your own as
`'tools': [{'name', 'description', 'schema'}]`. Its answer's `tool_calls` are what the model asked for:
`run_tools(answer)` runs the policy's, and you run your own, then append the answer's `message` and a
`{'role': 'tool', 'content': [...]}` message with every result, and call again.

The next chapter hands the whole loop to the router: [agents](10-agents.md).
