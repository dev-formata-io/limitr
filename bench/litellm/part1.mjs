// Part 1: overhead under streaming load. One run of one case: STREAMS streams at once through the Anthropic SDK (or
// router.stream), against the stand-in API (standin.mjs, its own process). Prints one JSON line with the results.
//
//   node part1.mjs <case> <streams>
//   cases: direct | limitr-fetch | limitr-fetch-budget | limitr-stream | litellm (Anthropic SDK -> LiteLLM proxy)
//   env: API (stand-in URL, default http://127.0.0.1:8787), PROXY (LiteLLM URL, default http://127.0.0.1:4000),
//        LITELLM_KEY (the proxy's master key), LABEL (the name the result is reported under), CHUNKS
//
// Timing code is the same as limitr/typescript/recipes/router/bench.mjs; the policies are copied from it.
import { performance } from 'node:perf_hooks';
import Anthropic from '@anthropic-ai/sdk';
import { Limitr } from '@formata/limitr';

const [CASE, STREAMS_ARG] = process.argv.slice(2);
const STREAMS = Number(STREAMS_ARG ?? 10);
const CHUNKS = Number(process.env.CHUNKS ?? 200);
const API = process.env.API ?? 'http://127.0.0.1:8787';
const PROXY = process.env.PROXY ?? 'http://127.0.0.1:4000';
const MODEL = 'claude-sonnet-5-5';

const OPEN = `policy: { plans: { free: { default: true, entitlements: {} } } router: {} }`;
const BUDGET = `
policy: {
    credits: { dollar: { label: 'Dollar' } }
    plans: { starter: { default: true, entitlements: { spend: { limit: { credit: 'dollar', value: 1000 } } } } }
    router: {
        fn before(call: obj) -> unknown {
            call.cap(call.tokens_for(call.policy.allowance(call.customer, 'spend')));
            const hold = call.policy.reserve(call.customer, 'spend', call.worst_case());
            if (hold == null) return 'over budget';
            call.data.insert('hold', hold);
            null
        }
        fn after(call: obj) { call.policy.settle(call.customer, 'spend', call.data.get('hold'), call.cost); }
        fn error(call: obj) {
            const hold = call.data.get('hold');
            if (hold != null) call.policy.release(call.customer, 'spend', hold);
        }
    }
}`;

async function limitrRouter(source, init = {}) {
    const policy = await Limitr.new(source);
    policy.doc.allowPrivateNetwork(); // the stand-in API is on this machine
    for (let i = 0; i < STREAMS; i++) await policy.ensureCustomer(`c${i}`);
    return { policy, router: await policy.router({ hosts: { anthropic: [new URL(API).host] }, ...init }) };
}

async function sdkStream(url, i, fetch, apiKey = 'sk-bench') {
    const client = new Anthropic({ apiKey, baseURL: url, maxRetries: 0, ...(fetch ? { fetch } : {}),
        defaultHeaders: { 'x-limitr-customer': `c${i}` } });
    const start = performance.now();
    let first = null;
    let chunks = 0;
    try {
        const stream = await client.messages.create({ model: MODEL, max_tokens: 4096, stream: true, messages: [{ role: 'user', content: 'Hi' }] });
        for await (const event of stream) {
            if (event.type !== 'content_block_delta') continue;
            if (first == null) first = performance.now() - start;
            chunks++;
        }
    } catch (error) {
        return { first, total: performance.now() - start, chunks, error: String(error?.message ?? error).slice(0, 200) };
    }
    return { first, total: performance.now() - start, chunks };
}

async function routerStream(router, i) {
    const start = performance.now();
    let first = null;
    let chunks = 0;
    try {
        for await (const event of router.stream({ model: `anthropic/${MODEL}`, max_tokens: 4096,
            messages: [{ role: 'user', content: 'Hi' }], meta: { customer: `c${i}` } })) {
            if (event.type !== 'text') continue;
            if (first == null) first = performance.now() - start;
            chunks++;
        }
    } catch (error) {
        return { first, total: performance.now() - start, chunks, error: String(error?.message ?? error).slice(0, 200) };
    }
    return { first, total: performance.now() - start, chunks };
}

let one;
let where;
if (CASE === 'direct') {
    one = (i) => sdkStream(API, i);
    where = 'no router';
} else if (CASE === 'limitr-fetch') {
    const { router } = await limitrRouter(OPEN);
    one = (i) => sdkStream(API, i, router.fetch);
    where = 'in-process (the client process)';
} else if (CASE === 'limitr-fetch-budget') {
    const { router } = await limitrRouter(BUDGET);
    one = (i) => sdkStream(API, i, router.fetch);
    where = 'in-process (the client process)';
} else if (CASE === 'limitr-stream') {
    const { router } = await limitrRouter(OPEN, { keys: { anthropic: 'sk-bench' }, providers: { anthropic: { url: API } } });
    one = (i) => routerStream(router, i);
    where = 'in-process (the client process)';
} else if (CASE === 'litellm') {
    one = (i) => sdkStream(PROXY, i, undefined, process.env.LITELLM_KEY);
    where = 'separate proxy process';
} else {
    console.error(`unknown case ${CASE}`);
    process.exit(2);
}

// Warm-up, as bench.mjs does: two streams before measuring (loads the engine, opens connections).
await Promise.all([0, 1].map((i) => one(i)));

const pct = (values, p) => {
    const sorted = values.filter((v) => v != null).sort((a, b) => a - b);
    if (!sorted.length) return null;
    return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
};
const start = performance.now();
const results = await Promise.all(Array.from({ length: STREAMS }, (_, i) => one(i)));
const wall = performance.now() - start;
const complete = results.filter((r) => r.chunks === CHUNKS && !r.error).length;
const errors = [...new Set(results.filter((r) => r.error).map((r) => r.error))];
console.log(JSON.stringify({
    case: CASE, label: process.env.LABEL ?? CASE, streams: STREAMS, where, complete, failed: STREAMS - complete, wall_ms: wall,
    first_p50: pct(results.map((r) => r.first), 50), first_p95: pct(results.map((r) => r.first), 95),
    stream_p50: pct(results.map((r) => r.total), 50), stream_p95: pct(results.map((r) => r.total), 95),
    errors,
}));
process.exit(0);
