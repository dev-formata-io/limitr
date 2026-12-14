# Limitr Router tutorial

A short track on Limitr Router: the model calls your app makes, under your policy. Each chapter is one small
program that calls Claude, so each needs your Anthropic API key: paste it where the program says
(`const ANTHROPIC_API_KEY = '...'`). It assumes the main [tutorial](../README.md) up to chapter 6 (policies, plans,
limits, and prices).

```bash
npm i @formata/limitr @anthropic-ai/sdk
```

The examples are TypeScript for Node 22.18 or later (it runs TypeScript directly; with an older Node, use `npx tsx`).

1. [Chat and stream](01-chat.md): a call under the policy, with Limitr the only dependency
2. [A provider's SDK](02-provider-sdk.md): the Anthropic SDK through the router, and who each call is for
3. [A budget](03-a-budget.md): spend per customer per minute, and the refusal the SDK gets
4. [Rate limits](04-rate-limits.md): requests and calls at once
5. [Model tiers](05-model-tiers.md): the best model a customer can afford
6. [Request meta](06-request-meta.md): a call that bounds itself, and tags
7. [Your own hooks](07-your-own-hooks.md): replacing a step of the router
8. [Your own models](08-your-own-models.md): a model in your code, and prices the catalog doesn't have
9. [Tools](09-tools.md): the policy's tools and your own, gated by entitlement, through a provider's SDK
10. [Agents](10-agents.md): `router.run`, the tool loop done for you, with the policy's tools and yours
11. [The Claude Agent SDK](11-claude-agent-sdk.md): `router.listen`, for clients that can't take a fetch, and the hooks for tools
12. [Charging for it](12-charging-for-it.md): soft limits, prices that follow the cost, and each call's bill
13. [Provider limits](13-provider-limits.md): caps across every customer, and stepping down a tier when they're crossed

Model answers differ run to run, so each chapter shows what its program prints "something like". The router's full
reference is the limitr skill's `references/router.md`.
