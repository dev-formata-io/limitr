// Limitr Router under load: many streams at once on one router (one engine), against a stand-in Anthropic API on this
// machine that sends each answer as `CHUNKS` deltas, `GAP` ms apart. Each mode runs `STREAMS` streams at once and is
// compared with the same streams sent to the API directly (no router), so what's left is the router's own cost.
// Run: npm run bench    (STREAMS=100 CHUNKS=200 GAP=10 by default; GAP=0 sends every chunk at once)
import http from 'node:http';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import Anthropic from '@anthropic-ai/sdk';
import { Limitr } from '@formata/limitr';

const STREAMS = Number(process.env.STREAMS ?? 100);
const CHUNKS = Number(process.env.CHUNKS ?? 200);
const GAP = Number(process.env.GAP ?? 10);
const MODEL = 'claude-sonnet-5-5';

/** A stand-in Anthropic Messages API: each streamed answer is CHUNKS one-token deltas, GAP ms apart. */
function fakeAnthropic() {
    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (chunk) => body += chunk);
        req.on('end', async () => {
            const params = JSON.parse(body || '{}');
            const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
            const usage = { input_tokens: 1000, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            send('message_start', { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant',
                model: params.model, content: [], stop_reason: null, stop_sequence: null, usage } });
            send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
            for (let i = 0; i < CHUNKS; i++) {
                if (GAP > 0) await new Promise((resolve) => setTimeout(resolve, GAP));
                send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'tok ' } });
            }
            send('content_block_stop', { type: 'content_block_stop', index: 0 });
            send('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: CHUNKS } });
            send('message_stop', { type: 'message_stop' });
            res.end();
        });
    });
    server.maxConnections = STREAMS * 4;
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
        resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() });
    }));
}

/** No hooks: every call allowed, priced, and reported. */
const OPEN = `policy: { plans: { free: { default: true, entitlements: {} } } router: {} }`;

/** A dollar budget per customer: cap the output, hold the worst case, settle the cost (the usual production shape). */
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

async function router(source, init = {}) {
    init = { hosts: { anthropic: [new URL(api.url).host] }, ...init };   // the stand-in API is priced as Anthropic
    const policy = await Limitr.new(source);
    policy.doc.allowPrivateNetwork(); // the stand-in API is on this machine
    let events = 0;
    policy.addHandler('bench', (name) => { if (name === 'router-call') events++; });
    for (let i = 0; i < STREAMS; i++) await policy.ensureCustomer(`c${i}`);
    return { policy, router: await policy.router(init), events: () => events };
}

/** One stream through the Anthropic SDK (through `fetch` when given): time to first token, and when it ended. */
async function sdkStream(url, i, fetch) {
    const client = new Anthropic({ apiKey: 'sk-bench', baseURL: url, maxRetries: 0, ...(fetch ? { fetch } : {}),
        defaultHeaders: { 'x-limitr-customer': `c${i}` } });
    const start = performance.now();
    let first = null;
    let chunks = 0;
    const stream = await client.messages.create({ model: MODEL, max_tokens: 4096, stream: true, messages: [{ role: 'user', content: 'Hi' }] });
    for await (const event of stream) {
        if (event.type !== 'content_block_delta') continue;
        if (first == null) first = performance.now() - start;
        chunks++;
    }
    return { first, total: performance.now() - start, chunks };
}

/** One stream with router.stream (no SDK: Limitr calls the API itself). */
async function routerStream(router, url, i) {
    const start = performance.now();
    let first = null;
    let chunks = 0;
    for await (const event of router.stream({ model: `anthropic/${MODEL}`, max_tokens: 4096,
        messages: [{ role: 'user', content: 'Hi' }], meta: { customer: `c${i}` } })) {
        if (event.type !== 'text') continue;
        if (first == null) first = performance.now() - start;
        chunks++;
    }
    return { first, total: performance.now() - start, chunks };
}

const pct = (values, p) => {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
};
const ms = (value) => `${value.toFixed(0)} ms`;

/** Run `STREAMS` of `one(i)` at once: wall time, chunk rate, time to first token, stream time, event loop lag. */
async function run(name, one, after) {
    const lag = monitorEventLoopDelay({ resolution: 10 });
    lag.enable();
    const start = performance.now();
    const results = await Promise.all(Array.from({ length: STREAMS }, (_, i) => one(i)));
    const wall = performance.now() - start;
    lag.disable();
    const chunks = results.reduce((sum, r) => sum + r.chunks, 0);
    const complete = results.filter((r) => r.chunks === CHUNKS).length;
    const row = {
        mode: name,
        complete: `${complete}/${STREAMS}`,
        wall: ms(wall),
        'chunks/s': Math.round(chunks / (wall / 1000)),
        'first p50': ms(pct(results.map((r) => r.first), 50)),
        'first p95': ms(pct(results.map((r) => r.first), 95)),
        'stream p50': ms(pct(results.map((r) => r.total), 50)),
        'stream p95': ms(pct(results.map((r) => r.total), 95)),
        'loop lag p99': ms(lag.percentile(99) / 1e6),
        ...(after ? after() : {}),
    };
    console.log(`${name}: ${row.complete} streams, ${row.wall}, ${row['chunks/s']} chunks/s`);
    return row;
}

const api = await fakeAnthropic();
console.log(`${STREAMS} streams at once, ${CHUNKS} chunks each, ${GAP} ms apart (${(STREAMS * CHUNKS).toLocaleString()} chunks)\n`);
const rows = [];

// warm up: load the engine and modules, open connections
{
    const { router: warm } = await router(OPEN);
    await Promise.all([0, 1].map((i) => sdkStream(api.url, i, warm.fetch)));
}

rows.push(await run('direct (no router)', (i) => sdkStream(api.url, i)));

{
    const { router: open, events } = await router(OPEN);
    rows.push(await run('router.fetch, no hooks', (i) => sdkStream(api.url, i, open.fetch), () => ({ events: events() })));
}
{
    const { policy, router: budget, events } = await router(BUDGET);
    rows.push(await run('router.fetch, budget hooks', (i) => sdkStream(api.url, i, budget.fetch), () => ({ events: events() })));
    const spent = await policy.value('c0', 'spend');
    console.log(`  c0 spent $${Number(spent).toFixed(6)} (1,000 input at $2 and ${CHUNKS} output at $10 per million: $${((1000 * 2 + CHUNKS * 10) / 1e6).toFixed(6)})`);
}
{
    const { router: open, events } = await router(OPEN, { keys: { anthropic: 'sk-bench' }, providers: { anthropic: { url: api.url } } });
    rows.push(await run('router.stream, no hooks', (i) => routerStream(open, api.url, i), () => ({ events: events() })));
}

console.log('');
console.table(rows);
api.close();
process.exit(0);
