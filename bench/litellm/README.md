# Budgets under concurrency: Limitr vs LiteLLM

One customer has a budget, and 60 agent calls hit it at once. How much gets spent?

A budget only learns what a call cost after the call finishes, so it can't see calls that are still in flight. A
burst of calls can slip past it, and this test measures how much does.

## Results

60 calls at once, each using 25k to 45k output tokens (`max_tokens` 50,000), priced at $10 per million output tokens.
Median of 3 runs, with the range in brackets.

| Budget | LiteLLM, default | LiteLLM, strict (fail-closed) | Limitr |
|---|---|---|---|
| $0.50 | $0.77 ($0.74-0.82), 53% over | $0.00: nothing ran | $0.50 |
| $1 | $1.13 ($1.11-1.17), 13% over | $0.75 ($0.66-0.80) | $1.00 |
| $2 | $2.40 ($2.39-2.58), 20% over | $1.85 ($1.60-1.85) | $2.00 |
| $5 | $5.34 ($5.17-5.42), 7% over | $4.67 ($4.61-4.78) | $5.00 |
| $10 | $10.31 ($10.06-10.34), 3% over | $9.76 ($9.67-9.81) | $10.00 |

- **LiteLLM, default:** holds an estimate of each call's cost while it runs (budget reservation, on by default since
  v1.84), so it catches most of the burst. The last calls let in can still land over: its docs say reservation "does
  not make a budget a hard ceiling".
- **LiteLLM, strict:** `fail_closed_budget_enforcement: true` (since v1.90, off by default) holds each call's full
  `max_tokens`, so it never goes over. A call is refused unless that whole cap fits, so some of the budget goes
  unused. At $0.50 no 50k-token call fits, and nothing ran.
- **Limitr:** holds each call's worst case. When the next call doesn't fit, it caps that call's `max_tokens` to what's
  left, then settles the real cost. In each run, that last call's answer stops early at its capped `max_tokens`. With
  `TRIM=0` the policy refuses instead, like strict mode: at $1 it spent $0.74 to $0.82 and never went over.

LiteLLM's customer (end-user) budgets behaved like its key budgets: 2.5% to 6.8% over at $10.

These are large agent calls against small budgets, which is the worst case for overshoot. Smaller calls overshoot less.

## Setup

| | Limitr | LiteLLM with key or customer budgets |
|---|---|---|
| Runs as | a library in your app (`npm i @formata/limitr`, about 10 MB) | a proxy server |
| Also needs | nothing | Postgres |
| Tested | 0.9.2 | 1.110.4, official image `litellm/litellm-database:main-stable` (uvloop, 1 worker) |

Everything ran on one 4-core Ubuntu 24.04 VM: Node 22, Postgres 16, and a stand-in Anthropic API (`standin.mjs`) on
the same machine for both. Both used the same client: the Anthropic SDK, 60 tasks started at once. A refused task
waits for a running one to finish and tries again, and gives up when nothing is running. Task sizes come from a fixed
seed (the same as `../overspend.mjs`).

## Streaming (where Limitr doesn't win)

The same stand-in streams 200 chunks, 10 ms apart, through the Anthropic SDK (`part1.mjs`). Medians, 3 runs:

| | 10 streams: first token | 10 streams: whole stream | 100 streams: first token | 100 streams: whole stream |
|---|---|---|---|---|
| Straight to the API | 24-26 ms | 2.05-2.07 s | 68-95 ms | 2.11-2.15 s |
| Limitr `router.fetch`, budget hooks | 114-122 ms | 2.16-2.21 s | 0.98-1.11 s | 5.07-5.61 s |
| Limitr `router.stream` | 69-93 ms | 2.09-2.11 s | 0.72-0.76 s | 6.21-6.59 s |
| LiteLLM proxy (key auth, Postgres) | 123-159 ms | 2.26-2.32 s | 0.95-1.06 s | 4.48-4.69 s |

At 10 streams they're close. At 100 streams LiteLLM finished streams faster. Limitr shares one Node process with the
app, so past that point, run more processes or workers.

## Run it

```bash
npm i
node standin.mjs 8787 &

# Limitr
BUDGET_USD=1 node part2.mjs limitr            # TRIM=0 to refuse instead of capping

# LiteLLM: Postgres with a `litellm` database, then
docker run -d --network host -v $PWD/litellm:/cfg -e LITELLM_MASTER_KEY=sk-master \
  -e DATABASE_URL=postgresql://user:pass@127.0.0.1:5432/litellm \
  litellm/litellm-database:main-stable --config /cfg/config-db.yaml --port 4000   # or config-db-strict.yaml
KEY=$(curl -s localhost:4000/key/generate -H 'Authorization: Bearer sk-master' \
  -H 'content-type: application/json' -d '{"max_budget":1}' | node -pe 'JSON.parse(require("fs").readFileSync(0)).key')
BUDGET_USD=1 LITELLM_KEY=$KEY LITELLM_MASTER_KEY=sk-master LITELLM_SPEND=key node part2.mjs litellm

# Streaming: direct | limitr-fetch-budget | limitr-stream | litellm, at 10 or 100 streams
LITELLM_KEY=sk-master node part1.mjs litellm 100
```

Raw results are in `results/`. If you maintain LiteLLM and we've set something up wrong, open an issue and we'll rerun
and correct this page.
