# Benchmarks

Small programs behind the numbers on [limitr.dev](https://limitr.dev). Run them yourself:

```bash
npm i @formata/limitr
node overspend.mjs
node latency.mjs

pip install limitr
python latency.py
```

The router's benchmark is a recipe of its own: `npm run bench` in
[`typescript/recipes/router`](../typescript/recipes/router).

Budgets under concurrency, Limitr against LiteLLM's budgets (and streaming through both): [`litellm/`](litellm).

## Concurrent agents and a hard allowance (`overspend.mjs`)

60 agent tasks start at once against a customer's 1,000,000-token monthly allowance. Each uses 25,000 to 45,000
tokens, known only when it finishes (2,107,107 tokens of demand in all). The same tasks run two ways:

- **Check, then record:** each task asks whether anything is left, runs, then records what it used. This is how a
  usage counter works, wherever it lives: every task starts before any of them has finished, so every check passes.
- **Reserve, then settle:** each task holds the most it can use (`reserve`), runs, then records what it really used
  and frees the rest (`settle`). Holds count against each other, so a task that doesn't fit waits for room.

| | Tasks run | Tokens used | vs the allowance |
|---|---|---|---|
| Check, then record | 60 | 2,107,107 | 2.1× (111% over) |
| Reserve, then settle | 27 | 953,334 | inside |

With Limitr 0.9.2 (and 0.8.7 before it: the same numbers). The task sizes come from a fixed seed, so every run gives the same numbers.

## How long a decision takes (`latency.mjs`, `latency.py`)

20,000 calls each, after a warm-up, on one customer, in one process. `allow` meters and sends events; `check` only
decides. There's no network call in either.

| | p50 | p99 |
|---|---|---|
| TypeScript `allow` | 0.7 ms | 2.4 ms |
| TypeScript `check` | 0.3 ms | 1.4 ms |

With Limitr 0.9.2 (Stof 0.14.6), Node 24, on a laptop (Intel Core Ultra 7 155U, Windows 11).

Python, with engine 0.8.7 on a 2-core 2.3 GHz Xeon cloud VM and Python 3.13 (not rerun yet): `allow` 1.0 ms p50 and
1.9 ms p99, `check` 0.4 ms p50 and 0.8 ms p99.

## Streams through the router (`typescript/recipes/router/bench.mjs`)

Streams sent at once through one router (one engine) to a stand-in Anthropic API on the same machine, 200 chunks each,
10 ms apart, compared with the same streams sent straight to the API:

| | 10 streams: first token | 10 streams: whole stream | 100 streams: first token | 100 streams: whole stream |
|---|---|---|---|---|
| Straight to the API | 36 ms | 3.35 s | 86 ms | 3.40 s |
| `router.fetch` under the Anthropic SDK | 80 ms | 3.39 s | 508 ms | 5.72 s |
| `router.fetch`, with budget hooks | 71 ms | 3.43 s | 604 ms | 5.78 s |
| `router.stream` | 57 ms | 3.38 s | 398 ms | 4.19 s |

(First token and whole stream are medians.) At 10 streams the router adds a few tens of milliseconds to the first token
and about 1% to the stream. At 100 at once the engine is the bottleneck: run more processes or workers past that. With
Limitr 0.9.2 (Stof 0.14.6), on the same laptop.
