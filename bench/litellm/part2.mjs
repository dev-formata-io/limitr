// Part 2: budget enforcement under concurrency, through each router's own budget feature.
//
// 60 agent tasks start at once for one customer with a $10 budget. The model is priced at $10 per million output
// tokens (input $2 per million; the stand-in reports 0 input tokens), so $10 is exactly 1,000,000 tokens. Task sizes
// come from bench/overspend.mjs's fixed seed (25k to 45k tokens, 2,107,107 in all). Each task is one Anthropic
// Messages call with max_tokens 50,000 whose last message is "TASK <n>": the stand-in (standin.mjs) sleeps
// 50 + n/1000 ms and reports n output tokens.
//
// The client loop is the same for every router and is overspend.mjs's: a task the router refuses waits until a
// running task finishes, then tries again; it gives up when no task is running.
//
//   node part2.mjs limitr     (router.fetch under the Anthropic SDK, with the BUDGET hooks: reserve, then settle;
//                              TRIM=0 refuses a call that doesn't fit instead of capping its max_tokens)
//   node part2.mjs litellm    (the Anthropic SDK against the LiteLLM proxy; budget set in its config)
//   env: API (stand-in, default http://127.0.0.1:8787), PROXY (default http://127.0.0.1:4000),
//        LITELLM_KEY (the key the client sends to LiteLLM), LITELLM_USER (sent as metadata.user_id)
import Anthropic from '@anthropic-ai/sdk';
import { Limitr } from '@formata/limitr';

const WHICH = process.argv[2];
const API = process.env.API ?? 'http://127.0.0.1:8787';
const PROXY = process.env.PROXY ?? 'http://127.0.0.1:4000';
const MODEL = 'claude-sonnet-5-5';
const BUDGET_USD = Number(process.env.BUDGET_USD ?? 10);   // env BUDGET_USD: the customer's budget in USD

let seed = 7; const rand = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
const N = 60;
const tasks = Array.from({ length: N }, () => Math.round(25_000 + rand() * 20_000));
const total = tasks.reduce((a, b) => a + b, 0);

const POLICY = `
policy: {
    credits: { dollar: { label: 'Dollar' } }
    plans: { starter: { default: true, entitlements: { spend: { limit: { credit: 'dollar', mode: 'hard', value: ${BUDGET_USD} } } } } }
    router: {
        fn before(call: obj) -> unknown {
            ${process.env.TRIM === '0' ? '' : "call.cap(call.tokens_for(call.policy.allowance(call.customer, 'spend')));"}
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

let client;
let spent = async () => null;
if (WHICH === 'limitr') {
    const policy = await Limitr.new(POLICY);
    policy.doc.allowPrivateNetwork();
    await policy.ensureCustomer('acme');
    const router = await policy.router({ hosts: { anthropic: [new URL(API).host] } });
    client = new Anthropic({ apiKey: 'sk-bench', baseURL: API, maxRetries: 0, fetch: router.fetch,
        defaultHeaders: { 'x-limitr-customer': 'acme' } });
    spent = async () => Number(await policy.value('acme', 'spend'));
} else if (WHICH === 'litellm') {
    client = new Anthropic({ apiKey: process.env.LITELLM_KEY ?? 'sk-bench', baseURL: PROXY, maxRetries: 0 });
    if (process.env.LITELLM_SPEND === 'key' || process.env.LITELLM_SPEND === 'customer') spent = async () => {
        await new Promise((resolve) => setTimeout(resolve, 15000));   // spend is written to the database in batches
        const master = { authorization: `Bearer ${process.env.LITELLM_MASTER_KEY}` };
        const url = process.env.LITELLM_SPEND === 'key'
            ? `${PROXY}/key/info?key=${process.env.LITELLM_KEY}` : `${PROXY}/customer/info?end_user_id=${process.env.LITELLM_USER}`;
        const body = await (await fetch(url, { headers: master })).json();
        return body?.info?.spend ?? body?.spend ?? null;
    };
    else spent = async () => {   // LiteLLM's own record of the provider budget's spend
        await new Promise((resolve) => setTimeout(resolve, 2000));   // spend is recorded after the response
        const res = await fetch(`${PROXY}/provider/budgets`, { headers: { authorization: `Bearer ${process.env.LITELLM_KEY}` } });
        const body = await res.json();
        return body?.providers?.anthropic?.spend ?? null;
    };
} else {
    console.error('usage: node part2.mjs limitr|litellm');
    process.exit(2);
}

await fetch(`${API}/reset`, { method: 'POST' });

const metadata = process.env.LITELLM_USER ? { user_id: process.env.LITELLM_USER } : undefined;
let ran = 0, refused = 0, inFlight = 0;
const errors = new Set();
const waiting = [];
await Promise.all(tasks.map(async (used) => {
    for (;;) {
        inFlight++;
        try {
            await client.messages.create({ model: MODEL, max_tokens: 50_000, messages: [{ role: 'user', content: `TASK ${used}` }],
                ...(metadata ? { metadata } : {}) }, { timeout: 120_000 });
            ran++;
            inFlight--;
            waiting.splice(0).forEach((wake) => wake());
            return;
        } catch (error) {
            inFlight--;
            refused++;
            errors.add(`${error?.status ?? ''} ${String(error?.message ?? error).slice(0, 160)}`);
            if (inFlight === 0) {                               // nothing will free room: give up
                waiting.splice(0).forEach((wake) => wake());    // (the waiting tasks find the same and give up)
                return;
            }
            await new Promise((wake) => waiting.push(wake));
        }
    }
}));

const stats = await (await fetch(`${API}/stats`)).json();
const tokens = stats.task_tokens;
console.log(JSON.stringify({
    router: WHICH, label: process.env.LABEL ?? WHICH, tasks: N, demand: total, allowance: BUDGET_USD * 100_000, budget_usd: BUDGET_USD,
    ran, tasks_reached_api: stats.tasks, tasks_cut_short_by_max_tokens: stats.capped, tokens_used: tokens, vs_allowance_pct: (tokens / (BUDGET_USD * 100_000) - 1) * 100,
    router_recorded_usd: await spent(), refusals: refused, errors: [...errors],
}));
process.exit(0);
