# 11. The Claude Agent SDK

The Claude Agent SDK runs Claude Code as a process of its own, so there's no HTTP client to give it. `router.listen`
gives it a server on this machine instead: point Claude Code's base URL at it, and each of the agent's model calls
goes through the router as an SDK's do, then on to Anthropic. Who the calls are for goes in a header that Claude Code
adds to each:

```bash
pip install limitr claude-agent-sdk
```

```python
import asyncio
from claude_agent_sdk import ClaudeAgentOptions, ResultMessage, query
from limitr import Limitr

# paste your Anthropic API key here (from console.anthropic.com)
ANTHROPIC_API_KEY = 'sk-ant-...'

policy = Limitr("""
policy: {
    plans: {
        free: {
            default: true
            entitlements: { spend: { limit: { credit: 'usd', value: 1, resets: true, reset_sch: 'daily' } } }
        }
    }
    router: { budget: 'spend' }
}""")
policy.ensure_customer('acme')

def report(name, event):
    if name == 'router-call':
        print(f"  ({event['customer']}, {event['provider']}/{event['model']}: ${event['cost']:.6f})")

policy.add_handler('report', report)
router = policy.router()

async def main():
    with router.listen() as server:
        options = ClaudeAgentOptions(env={
            'ANTHROPIC_API_KEY': ANTHROPIC_API_KEY,
            'ANTHROPIC_BASE_URL': server.url,
            'ANTHROPIC_CUSTOM_HEADERS': 'x-limitr-customer: acme',
        })
        async for message in query(prompt='How many files are in this folder? Answer in one sentence.', options=options):
            if isinstance(message, ResultMessage):
                print(message.result if message.subtype == 'success' else message.subtype)

asyncio.run(main())
print(f"acme spent ${policy.value('acme', 'spend'):.4f} of $1 today")
```

Each model call the agent makes is reported, priced, and taken out of acme's daily dollar, the same as any other
call: tiers, rate limits, and request meta all apply. The key is the agent's own, passed on to Anthropic as it is.
When acme is out of budget, the next call is refused before it reaches Anthropic, and Claude Code gets the refusal as
it would get Anthropic's own: a permission error (`out of budget`) ends the run, and a short rate limit (a limit
that resets within a minute) is one it waits out and tries again.

The server listens on this machine only, on a free port, on a thread of its own (`listen(port=..., host=...)` to
choose; `close()` it, or use it in a `with`). It also works for Claude Code itself: start it with
`ANTHROPIC_BASE_URL` set to the server's address. For a client that calls OpenAI or another provider, give `listen`
its `upstream` (Ex. `listen(upstream='https://api.groq.com/openai')`); by default a request goes where its path says
(`/v1/messages` to Anthropic, `/v1/chat/completions` and `/v1/responses` to OpenAI).

## Its tools

The router decides the agent's model calls. Its tools come in two kinds, and the `claude-agent-sdk` recipe in the
Limitr repo (`python/recipes/claude-agent-sdk/limitr_agent.py`) covers both. Copy the file into your app.

**The policy's tools** (chapter 9) go to the agent as an in-process MCP server: `policy_tools(router, customer)` gives
it the tools the customer may use, and each call runs in the policy, gated and reported like any router tool call.
The model sees them as `mcp__limitr__<name>`.

**Claude Code's own tools** (Bash, file edits, web search) are decided by the Agent SDK's hooks: `governed` hides the
ones a customer's plan lacks and counts each call against its limit. Set its `TOOLS` to your policy's entitlements.

```python
from limitr_agent import governed, policy_tools

options = governed(policy, 'acme', ClaudeAgentOptions(
    env={...},   # ANTHROPIC_BASE_URL and ANTHROPIC_CUSTOM_HEADERS, as above
    mcp_servers={'limitr': policy_tools(router, 'acme')},
), tokens=None)   # None: no token entitlement for the hooks to check, since the router decides the model calls
```

With all three, a policy decides everything the agent does: each model call through the router, the policy's tools
through the router too, and Claude Code's own tools through the hooks. Without the router, the recipe meters the
agent's tokens from its messages instead (`metered`, and a token entitlement for `governed` to check).
