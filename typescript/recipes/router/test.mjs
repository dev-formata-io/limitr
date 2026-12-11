// Limitr Router through each provider SDK, end to end. The router's logic (pricing, hooks, routing, the catalog) is
// tested in the engine (src/router/tests); these test the handoff with each SDK: requests in each provider format, keys,
// streams, refusals, and events. A stand-in provider API runs on this machine, and the provider walk covers every
// provider in the catalog, so a new provider file is tested here without a new test. The Python SDK has the same
// tests (python/tests/test_router.py). Run: npm test
import assert from 'node:assert/strict';
import http from 'node:http';
import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { Limitr } from '@formata/limitr';

/**
 * A stand-in provider API: Anthropic Messages, OpenAI Responses and Chat Completions (whole or streamed), and Gemini
 * generateContent, each answering `text` with the usage given. Records each request (path, key, and body).
 */
function fakeAPI({ input = 1000, output = 100, text = 'Hello there', fail = null } = {}) {
    const requests = [];
    const words = text.split(/(?<= )/);
    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (chunk) => body += chunk);
        req.on('end', () => {
            const params = JSON.parse(body || '{}');
            const key = req.headers['x-api-key'] ?? req.headers['x-goog-api-key'] ?? req.headers['authorization']?.replace(/^Bearer /, '');
            requests.push({ path: req.url, key, params });
            const json = (value, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
            if (fail) return json({ type: 'error', error: { type: 'rate_limit_error', message: fail } }, 429);
            const sse = () => res.writeHead(200, { 'content-type': 'text/event-stream' });
            const send = (event, data) => res.write(`${event ? `event: ${event}\n` : ''}data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`);

            if (req.url.endsWith('/v1/messages')) {
                const usage = { input_tokens: input, output_tokens: output, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
                const message = { id: 'msg_1', type: 'message', role: 'assistant', model: params.model, content: [{ type: 'text', text }],
                    stop_reason: 'end_turn', stop_sequence: null, usage };
                if (!params.stream) return json(message);
                sse();
                send('message_start', { type: 'message_start', message: { ...message, content: [], stop_reason: null, usage: { ...usage, output_tokens: 0 } } });
                send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
                for (const word of words) send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: word } });
                send('content_block_stop', { type: 'content_block_stop', index: 0 });
                send('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: output } });
                send('message_stop', { type: 'message_stop' });
                return res.end();
            }
            if (req.url.endsWith('/responses')) {
                const item = { id: 'msg_1', type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] };
                const usage = { input_tokens: input, input_tokens_details: { cached_tokens: 0 }, output_tokens: output,
                    output_tokens_details: { reasoning_tokens: 0 }, total_tokens: input + output };
                const response = { id: 'resp_1', object: 'response', created_at: 1796400000, status: 'completed', model: params.model,
                    output: [item], usage, error: null, incomplete_details: null };
                if (!params.stream) return json(response);
                sse();
                let n = 0;
                const event = (type, data) => send(type, { type, ...data, sequence_number: n++ });
                event('response.created', { response: { ...response, status: 'in_progress', output: [], usage: null } });
                event('response.output_item.added', { output_index: 0, item: { ...item, status: 'in_progress', content: [] } });
                event('response.content_part.added', { item_id: 'msg_1', output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
                for (const word of words) event('response.output_text.delta', { item_id: 'msg_1', output_index: 0, content_index: 0, delta: word, logprobs: [] });
                event('response.output_text.done', { item_id: 'msg_1', output_index: 0, content_index: 0, text, logprobs: [] });
                event('response.output_item.done', { output_index: 0, item });
                event('response.completed', { response });
                return res.end();
            }
            if (req.url.endsWith('/chat/completions')) {
                const usage = { prompt_tokens: input, completion_tokens: output, total_tokens: input + output, prompt_tokens_details: { cached_tokens: 0 } };
                const base = { id: 'chatcmpl_1', created: 1796400000, model: params.model };
                if (!params.stream) {
                    return json({ ...base, object: 'chat.completion', usage,
                        choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }] });
                }
                sse();
                const chunk = (choices, more = {}) => send(null, { ...base, object: 'chat.completion.chunk', choices, ...more });
                for (const word of words) chunk([{ index: 0, delta: { role: 'assistant', content: word }, finish_reason: null }]);
                chunk([{ index: 0, delta: {}, finish_reason: 'stop' }]);
                chunk([], { usage });
                send(null, '[DONE]');
                return res.end();
            }
            if (/\/models\/[^/]+:generateContent$/.test(req.url.split('?')[0])) {
                return json({ candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP', index: 0 }],
                    usageMetadata: { promptTokenCount: input, candidatesTokenCount: output, totalTokenCount: input + output } });
            }
            res.writeHead(404).end();
        });
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
        const host = `127.0.0.1:${server.address().port}`;
        resolve({ requests, host, url: `http://${host}`, close: () => server.close() });
    }));
}

/** No hooks: every call is allowed and priced (and a model the catalog doesn't have, at a stand-in price). */
const OPEN = `policy: { plans: { free: { default: true, entitlements: {} } }
    router: { unknown: 'price', unknown_prices: { input: 1, output: 1 } } }`;

/** Keeps each customer to $0.01: caps output at what's left, holds the worst case, settles the cost. */
const BUDGET = `
policy: {
    credits: { dollar: { label: 'Dollar' } }
    plans: { starter: { default: true, entitlements: { spend: { limit: { credit: 'dollar', value: 0.01 } } } } }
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

/** Two calls a minute; a refusal says when the next one can go (`retry_after`, in seconds), from the meter's next reset. */
const LIMITED = `
policy: {
    credits: { request: { label: 'Request' } }
    plans: { free: { default: true, entitlements: { chat: { limit: { credit: 'request', value: 2, resets: true, reset_inc: 1min } } } } }
    router: {
        fn before(call: obj) -> unknown {
            if (call.policy.allow(call.customer, 'chat', 1)) return null;
            const wait = call.policy.resets(call.customer, 'chat') - Time::now();
            {'message': 'two calls a minute', 'retry_after': Num::ceil(wait as s) as int}
        }
    }
}`;

/** The same limit refused as a rate limit (`kind: 'rate_limit'`): the SDK gets the provider's 429, not a 403. */
const RATE_LIMITED = LIMITED.replace("as int}", "as int, 'kind': 'rate_limit'}");

/** One call a second, refused as a rate limit: an SDK that retries waits out `retry-after` and the call goes through. */
const EVERY_SECOND = RATE_LIMITED.replace('value: 2', 'value: 1').replace('reset_inc: 1min', 'reset_inc: 1s');

/** The default hooks, declared: two requests a minute and a cent of spend, with no hook written. */
const DECLARED = `
policy: {
    credits: { request: { label: 'Request' } }
    plans: { free: { default: true, entitlements: {
        calls: { limit: { credit: 'request', value: 2, resets: true, reset_inc: 1min } }
        spend: { limit: { credit: 'usd', value: 0.01 } }
    } } }
    router: { requests: 'calls', budget: 'spend' }
}`;

/** A policy, its customers, and a router (with `init`); the policy's router-call events land in `events`. */
async function setup(source, customers, init = {}) {
    const policy = await Limitr.new(source);
    policy.doc.allowPrivateNetwork(); // the stand-in API is on this machine
    for (const id of customers) await policy.ensureCustomer(id);
    const events = [];
    policy.addHandler('test', (name, value) => {
        if (name === 'router-call') events.push(typeof value === 'string' ? JSON.parse(value) : value);
    });
    const router = await policy.router(init);
    return { policy, router, events };
}

/**
 * One call through the SDK for a provider format, to the stand-in API at `url` with the SDK's own key: the answer's
 * text. Streamed when `stream`.
 */
async function call(adapter, url, router, model, { stream = false, key = 'sk-request', customer = 'acme', ...params } = {}) {
    const headers = { 'x-limitr-customer': customer };
    if (adapter === 'anthropic') {
        const client = new Anthropic({ apiKey: key, baseURL: url, fetch: router.fetch, defaultHeaders: headers, maxRetries: 0 });
        const request = { model, max_tokens: 200, messages: [{ role: 'user', content: 'Hi' }], ...params };
        if (!stream) return (await client.messages.create(request)).content[0].text;
        let text = '';
        for await (const event of await client.messages.create({ ...request, stream: true })) if (event.type === 'content_block_delta') text += event.delta.text;
        return text;
    }
    const client = new OpenAI({ apiKey: key, baseURL: url, fetch: router.fetch, defaultHeaders: headers, maxRetries: 0 });
    if (adapter === 'openai') {
        const request = { model, input: 'Hi', ...params };
        if (!stream) return (await client.responses.create(request)).output_text;
        let text = '';
        for await (const event of await client.responses.create({ ...request, stream: true })) if (event.type === 'response.output_text.delta') text += event.delta;
        return text;
    }
    if (adapter === 'openai_chat') {
        const request = { model, messages: [{ role: 'user', content: 'Hi' }], ...params };
        if (!stream) return (await client.chat.completions.create(request)).choices[0].message.content;
        let text = '';
        for await (const chunk of await client.chat.completions.create({ ...request, stream: true })) text += chunk.choices[0]?.delta?.content ?? '';
        return text;
    }
    if (adapter === 'gemini') {
        // no Gemini SDK here: its REST request, through router.fetch the way an SDK's would go
        const response = await router.fetch(`${url}/models/${model}:generateContent`, {
            method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': key, ...headers },
            body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'Hi' }] }] }),
        });
        assert.equal(response.status, 200, await response.clone().text());
        return (await response.json()).candidates[0].content.parts[0].text;
    }
    throw new Error(`no SDK for the '${adapter}' format`);
}

/** The base URL an SDK for `adapter` uses for a stand-in API at `url`. */
const base = (adapter, url) => adapter === 'anthropic' ? url : adapter === 'gemini' ? `${url}/v1beta` : `${url}/v1`;

/** A model's prices today (its last change whose date has come). */
function pricesToday(model) {
    const today = new Date().toISOString().slice(0, 10);
    let current = model;
    for (const change of model.changes ?? []) if (change.from <= today) current = change;
    return current.prices;
}

const round = (n) => Math.round(n * 1e9) / 1e9;
let passed = 0;
async function test(name, fn) { await fn(); passed++; console.log('ok', name); }


await test("standalone: chat and stream call the provider with the router's key; stopping early releases the hold", async () => {
    const api = await fakeAPI();
    const { policy, router } = await setup(BUDGET, ['acme'], {
        keys: { anthropic: 'sk-router' }, customer: 'acme',
        providers: { anthropic: { url: api.url } }, hosts: { anthropic: [api.host] },
    });
    const request = { model: 'anthropic/claude-sonnet-5-5', messages: [{ role: 'user', content: 'Hi' }] };
    assert.equal((await router.chat(request)).text, 'Hello there');
    assert.equal(api.requests[0].key, 'sk-router', 'the key went to the provider (and only there)');
    assert.equal(round(await policy.value('acme', 'spend')), 0.003, '1,000 input at $2 and 100 output at $10 per million');
    let text = '';
    for await (const event of router.stream(request)) if (event.type === 'text') text += event.text;
    assert.equal(text, 'Hello there');
    assert.equal(round(await policy.value('acme', 'spend')), 0.006);
    for await (const event of router.stream(request)) if (event.type === 'start') break;
    assert.equal(round(await policy.value('acme', 'spend')), 0.006, 'the call stopped early spent nothing');
    assert.equal(round(await policy.allowance('acme', 'spend')), 0.004, 'and holds nothing');
    api.close();
});

await test('every catalog provider through its SDK: routed by host, whole and streamed, priced from the catalog', async () => {
    const { router: reader } = await setup(OPEN, []);
    const catalog = await reader.catalog();
    let providers = 0;
    for (const [name, provider] of Object.entries(catalog)) {
        const ids = Object.keys(provider.models);
        if (ids.length === 0 && !provider.free) continue; // priced by the policy (the engine's tests cover it)
        const id = ids[0] ?? 'any-model';
        const api = await fakeAPI();
        const { router, events } = await setup(OPEN, ['acme'], { hosts: { [name]: [api.host] } });
        const url = base(provider.adapter, api.url);
        const streams = provider.adapter !== 'gemini';
        for (const stream of streams ? [false, true] : [false]) {
            assert.equal(await call(provider.adapter, url, router, id, { stream }), 'Hello there', `${name} (${stream ? 'streamed' : 'whole'})`);
        }
        assert.ok(api.requests.every((request) => request.key === 'sk-request'), `${name}: the SDK's key went to its host`);
        const prices = ids.length > 0 ? pricesToday(provider.models[id]) : { input: 0, output: 0 };
        const cost = round((1000 * prices.input + 100 * prices.output) / 1e6);
        assert.equal(events.length, streams ? 2 : 1, `${name}: an event per call, to the app`);
        for (const event of events) {
            assert.equal(event.provider, name);
            assert.equal(event.model, id);
            assert.equal(round(event.cost), cost, `${name}/${id}`);
        }
        api.close();
        providers++;
    }
    assert.ok(providers >= 8, `every provider with models, and the local ones (${providers})`);
});

await test("the router's own key goes only to its provider's hosts", async () => {
    const [mine, elsewhere] = [await fakeAPI(), await fakeAPI()];
    const { router, events } = await setup(OPEN, ['acme'], { keys: { openai: 'sk-router' }, hosts: { openai: [mine.host] } });
    await call('openai', `${mine.url}/v1`, router, 'gpt-6.2-sol');
    await call('openai', `${elsewhere.url}/v1`, router, 'gpt-6.2-sol');
    assert.equal(mine.requests[0].key, 'sk-router', "its provider's host gets the router's key");
    assert.equal(elsewhere.requests[0].key, 'sk-request', "another host gets the request's own");
    assert.equal(events[0].provider, 'openai');
    assert.notEqual(events[1].provider, 'openai', 'and is priced as a model the catalog does not have');
    mine.close();
    elsewhere.close();
});

await test("a refusal is each SDK's permission error, and the provider is never called", async () => {
    for (const [adapter, provider, model, limit] of [
        ['anthropic', 'anthropic', 'claude-sonnet-5-5', 'max_tokens'],
        ['openai', 'openai', 'gpt-6.2-sol', 'max_output_tokens'],
        ['openai_chat', 'openai', 'gpt-6.2-sol', 'max_completion_tokens'],
    ]) {
        const api = await fakeAPI({ input: 10, output: 900 });
        const { router } = await setup(BUDGET, ['acme'], { hosts: { [provider]: [api.host] } });
        const url = base(adapter, api.url);
        await call(adapter, url, router, model, { [limit]: 1000 }); // $0.00002 + $0.009: about $0.001 left
        await call(adapter, url, router, model, { [limit]: 1000 }); // capped to what's left
        assert.ok(JSON.stringify(api.requests[1].params).match(/"max_(output_|completion_)?tokens":(\d+)/)[2] < 100, `${adapter}: capped`);
        await assert.rejects(call(adapter, url, router, model, { [limit]: 1000 }), (error) => {
            const sdk = adapter === 'anthropic' ? Anthropic : OpenAI;
            assert.ok(error instanceof sdk.PermissionDeniedError, `${adapter}: a ${error?.constructor?.name}`);
            assert.match(error.message, /over budget/);
            return true;
        });
        assert.equal(api.requests.length, 2, `${adapter}: the refused call never reached the provider`);
        api.close();
    }
});

await test("a refusal can say when to try again, and the SDK's error carries retry-after", async () => {
    for (const [adapter, provider, model] of [
        ['anthropic', 'anthropic', 'claude-sonnet-5-5'],
        ['openai', 'openai', 'gpt-6.2-sol'],
        ['openai_chat', 'openai', 'gpt-6.2-sol'],
    ]) {
        const api = await fakeAPI();
        const { router } = await setup(LIMITED, ['acme'], { hosts: { [provider]: [api.host] } });
        const url = base(adapter, api.url);
        await call(adapter, url, router, model);
        await call(adapter, url, router, model);
        await assert.rejects(call(adapter, url, router, model), (error) => {
            const sdk = adapter === 'anthropic' ? Anthropic : OpenAI;
            assert.ok(error instanceof sdk.PermissionDeniedError, `${adapter}: a ${error?.constructor?.name}`);
            assert.match(error.message, /two calls a minute/);
            const wait = Number(error.headers?.get?.('retry-after') ?? error.headers?.['retry-after']);
            assert.ok(wait > 0 && wait <= 60, `${adapter}: retry-after within the minute (${wait})`);
            return true;
        });
        assert.equal(api.requests.length, 2, `${adapter}: the refused call never reached the provider`);
        api.close();
    }
});

await test("a rate limit refusal is the SDK's rate limit error, with retry-after", async () => {
    for (const [adapter, provider, model] of [
        ['anthropic', 'anthropic', 'claude-sonnet-5-5'],
        ['openai', 'openai', 'gpt-6.2-sol'],
        ['openai_chat', 'openai', 'gpt-6.2-sol'],
    ]) {
        const api = await fakeAPI();
        const { router } = await setup(RATE_LIMITED, ['acme'], { hosts: { [provider]: [api.host] } });
        const url = base(adapter, api.url);
        await call(adapter, url, router, model);
        await call(adapter, url, router, model);
        await assert.rejects(call(adapter, url, router, model), (error) => {
            const sdk = adapter === 'anthropic' ? Anthropic : OpenAI;
            assert.ok(error instanceof sdk.RateLimitError, `${adapter}: a ${error?.constructor?.name}`);
            assert.match(error.message, /two calls a minute/);
            const wait = Number(error.headers?.get?.('retry-after') ?? error.headers?.['retry-after']);
            assert.ok(wait > 0 && wait <= 60, `${adapter}: retry-after within the minute (${wait})`);
            return true;
        });
        assert.equal(api.requests.length, 2, `${adapter}: the refused call never reached the provider`);
        api.close();
    }
});

await test("an SDK that retries waits out a rate limit refusal, and the call goes through", async () => {
    const api = await fakeAPI();
    const { router, events } = await setup(EVERY_SECOND, ['acme'], { hosts: { anthropic: [api.host] } });
    const client = new Anthropic({ apiKey: 'sk-request', baseURL: api.url, fetch: router.fetch, defaultHeaders: { 'x-limitr-customer': 'acme' }, maxRetries: 2 });
    const ask = () => client.messages.create({ model: 'claude-sonnet-5-5', max_tokens: 100, messages: [{ role: 'user', content: 'Hi' }] });
    await ask();
    const started = Date.now();
    const answer = await ask();
    assert.ok(answer.content.length > 0, JSON.stringify(answer));
    assert.ok(Date.now() - started < 5000, `retried within the wait (${Date.now() - started} ms)`);
    assert.equal(api.requests.length, 2, 'the refused try never reached the provider');
    assert.deepEqual(events.map((event) => event.outcome), ['ok', 'refused', 'ok']);
    api.close();
});

await test("with no policy and no customer, a call through the SDK is for the 'default' customer", async () => {
    const api = await fakeAPI();
    const { router, events } = await setup(undefined, [], { hosts: { anthropic: [api.host] } });
    const client = new Anthropic({ apiKey: 'sk-request', baseURL: api.url, fetch: router.fetch, maxRetries: 0 });
    const message = await client.messages.create({ model: 'claude-sonnet-5-5', max_tokens: 100, messages: [{ role: 'user', content: 'Hi' }] });
    assert.ok(message.content.length > 0, JSON.stringify(message));
    assert.deepEqual(events.map((event) => [event.customer, event.outcome]), [['default', 'ok']]);
    assert.ok(events[0].cost > 0, 'priced from the catalog');
    api.close();
});

await test("declared requests: each SDK gets its rate limit error past the limit, with retry-after", async () => {
    for (const [adapter, provider, model] of [
        ['anthropic', 'anthropic', 'claude-sonnet-5-5'],
        ['openai', 'openai', 'gpt-6.2-sol'],
        ['openai_chat', 'openai', 'gpt-6.2-sol'],
    ]) {
        const sdk = adapter === 'anthropic' ? Anthropic : OpenAI;
        const api = await fakeAPI({ input: 10, output: 5 });
        const { policy, router } = await setup(DECLARED, ['acme'], { hosts: { [provider]: [api.host] } });
        const url = base(adapter, api.url);
        await call(adapter, url, router, model);
        await call(adapter, url, router, model);
        await assert.rejects(call(adapter, url, router, model), (error) => {
            assert.ok(error instanceof sdk.RateLimitError, `${adapter}: a ${error?.constructor?.name}`);
            assert.match(error.message, /too many requests/);
            const wait = Number(error.headers?.get?.('retry-after') ?? error.headers?.['retry-after']);
            assert.ok(wait > 0 && wait <= 60, `${adapter}: retry-after within the minute (${wait})`);
            return true;
        });
        assert.equal(api.requests.length, 2, `${adapter}: the refused call never reached the provider`);
        assert.equal(await policy.value('acme', 'calls'), 2, `${adapter}: the refused call wasn't counted`);
        api.close();
    }
});

await test("a declared budget: capped to what's left, then each SDK's permission error, with no hook written", async () => {
    for (const [adapter, provider, model, limit] of [
        ['anthropic', 'anthropic', 'claude-sonnet-5-5', 'max_tokens'],
        ['openai', 'openai', 'gpt-6.2-sol', 'max_output_tokens'],
        ['openai_chat', 'openai', 'gpt-6.2-sol', 'max_completion_tokens'],
    ]) {
        const sdk = adapter === 'anthropic' ? Anthropic : OpenAI;
        const api = await fakeAPI({ input: 10, output: 900 });
        const { router } = await setup(DECLARED.replace("requests: 'calls', ", ''), ['acme'], { hosts: { [provider]: [api.host] } });
        const url = base(adapter, api.url);
        await call(adapter, url, router, model, { [limit]: 1000 }); // $0.00002 + $0.009: about $0.001 left
        await call(adapter, url, router, model, { [limit]: 1000 }); // capped to what's left
        assert.ok(JSON.stringify(api.requests[1].params).match(/"max_(output_|completion_)?tokens":(\d+)/)[2] < 100, `${adapter}: capped`);
        await assert.rejects(call(adapter, url, router, model, { [limit]: 1000 }), (error) => {
            assert.ok(error instanceof sdk.PermissionDeniedError, `${adapter}: a ${error?.constructor?.name}`);
            assert.match(error.message, /out of budget/);
            return true;
        });
        assert.equal(api.requests.length, 2, `${adapter}: the refused call never reached the provider`);
        api.close();
    }
});

await test("declared parallel calls: an open stream holds the slot, so a second call is each SDK's rate limit error until it ends", async () => {
    const PARALLEL = `policy: {
        credits: { call: { label: 'Call' } }
        plans: { free: { default: true, entitlements: { concurrent: { limit: { credit: 'call', value: 1 } } } } }
        router: { parallel: 'concurrent' }
    }`;
    for (const [adapter, provider, model] of [
        ['anthropic', 'anthropic', 'claude-sonnet-5-5'],
        ['openai', 'openai', 'gpt-6.2-sol'],
        ['openai_chat', 'openai', 'gpt-6.2-sol'],
    ]) {
        const sdk = adapter === 'anthropic' ? Anthropic : OpenAI;
        const api = await fakeAPI({ input: 10, output: 5 });
        const { policy, router } = await setup(PARALLEL, ['acme'], { hosts: { [provider]: [api.host] } });
        const url = base(adapter, api.url);
        const headers = { 'x-limitr-customer': 'acme' };
        const client = adapter === 'anthropic'
            ? new Anthropic({ apiKey: 'sk-request', baseURL: url, fetch: router.fetch, defaultHeaders: headers, maxRetries: 0 })
            : new OpenAI({ apiKey: 'sk-request', baseURL: url, fetch: router.fetch, defaultHeaders: headers, maxRetries: 0 });
        const open = adapter === 'anthropic'
            ? await client.messages.create({ model, max_tokens: 50, messages: [{ role: 'user', content: 'Hi' }], stream: true })
            : adapter === 'openai'
                ? await client.responses.create({ model, input: 'Hi', stream: true })
                : await client.chat.completions.create({ model, messages: [{ role: 'user', content: 'Hi' }], stream: true });
        assert.equal(await policy.held('acme', 'concurrent'), 1, `${adapter}: the open stream holds the slot`);
        await assert.rejects(call(adapter, url, router, model), (error) => {
            assert.ok(error instanceof sdk.RateLimitError, `${adapter}: a ${error?.constructor?.name}`);
            assert.match(error.message, /too many calls at once/);
            return true;
        });
        for await (const _ of open) { /* read to the end */ }
        assert.equal(await policy.held('acme', 'concurrent'), 0, `${adapter}: the slot is free once the stream ends`);
        await call(adapter, url, router, model);
        api.close();
    }
});

await test("declared tokens: the output is capped at what's left, then each SDK's rate limit error past the limit", async () => {
    const TOKENS = `policy: {
        credits: { token: { label: 'Token', catalog: 'tokens' } }
        plans: { free: { default: true, entitlements: { tpm: { limit: { credit: 'token', value: 1000, resets: true, reset_inc: 1min } } } } }
        router: { tokens: 'tpm' }
    }`;
    for (const [adapter, provider, model, limit] of [
        ['anthropic', 'anthropic', 'claude-sonnet-5-5', 'max_tokens'],
        ['openai', 'openai', 'gpt-6.2-sol', 'max_output_tokens'],
        ['openai_chat', 'openai', 'gpt-6.2-sol', 'max_completion_tokens'],
    ]) {
        const sdk = adapter === 'anthropic' ? Anthropic : OpenAI;
        const api = await fakeAPI({ input: 100, output: 800 });
        const { policy, router } = await setup(TOKENS, ['acme'], { hosts: { [provider]: [api.host] } });
        const url = base(adapter, api.url);
        await call(adapter, url, router, model, { [limit]: 5000 });
        const first = Number(JSON.stringify(api.requests[0].params).match(/"max_(output_|completion_)?tokens":(\d+)/)[2]);
        assert.ok(first < 1000, `${adapter}: capped under the 1,000 tokens a minute (${first})`);
        assert.equal(await policy.value('acme', 'tpm'), 900, `${adapter}: settled at 100 in and 800 out`);
        await assert.rejects(call(adapter, url, router, model, { [limit]: 5000 }), (error) => {
            assert.ok(error instanceof sdk.RateLimitError, `${adapter}: a ${error?.constructor?.name}`);
            assert.match(error.message, /too many tokens/);
            return true;
        });
        assert.equal(api.requests.length, 1, `${adapter}: the refused call never reached the provider`);
        api.close();
    }
});

await test("token counting through the SDK is answered by the router, and the provider isn't called", async () => {
    const api = await fakeAPI();
    const { policy, router } = await setup(BUDGET, ['acme'], { hosts: { anthropic: [api.host] } });
    const client = new Anthropic({ apiKey: 'sk-request', baseURL: api.url, fetch: router.fetch, defaultHeaders: { 'x-limitr-customer': 'acme' } });
    const counted = await client.messages.countTokens({ model: 'claude-sonnet-5-5', messages: [{ role: 'user', content: 'How many tokens is this?' }] });
    assert.ok(counted.input_tokens > 0, JSON.stringify(counted));
    assert.equal(api.requests.length, 0);
    assert.equal(round(await policy.value('acme', 'spend')), 0, 'nothing billed');
    api.close();
});

await test("a provider's error reaches the SDK as its own error, once (the SDK retries, not the router), and what the policy held is released", async () => {
    const api = await fakeAPI({ fail: 'slow down' });
    const { policy, router, events } = await setup(BUDGET, ['acme'], { hosts: { anthropic: [api.host] } });
    await assert.rejects(call('anthropic', api.url, router, 'claude-sonnet-5-5'), (error) => {
        assert.ok(error instanceof Anthropic.RateLimitError, `a ${error?.constructor?.name}`);
        return true;
    });
    assert.equal(api.requests.length, 1, 'the router sent it once: retrying is the SDK\'s');
    assert.equal(events.length, 1);
    assert.equal(events[0].outcome, 'error');
    assert.equal(round(await policy.value('acme', 'spend')), 0, 'nothing billed');
    assert.equal(round(await policy.allowance('acme', 'spend')), 0.01, 'and nothing held');
    api.close();
});

await test("declared models: a call the asked tier can't afford whole runs on the next tier that can, whole and streamed", async () => {
    const TIERS = `policy: {
        plans: { free: { default: true, entitlements: {
            opus_spend: { limit: { credit: 'usd', value: 0.001 } }
            spend: { limit: { credit: 'usd', value: 0.01 } }
        } } }
        router: {
            models: ['anthropic/claude-opus-5-5', 'anthropic/claude-sonnet-5-5', 'anthropic/claude-haiku-5-5']
            budget: { 'anthropic/claude-opus*': 'opus_spend', '*': 'spend' }
        }
    }`;
    for (const stream of [false, true]) {
        const api = await fakeAPI({ input: 10, output: 5 });
        const { router, events } = await setup(TIERS, ['acme'], { hosts: { anthropic: [api.host] } });
        await call('anthropic', api.url, router, 'claude-opus-5-5', { stream, max_tokens: 30 });  // fits Opus whole
        await call('anthropic', api.url, router, 'claude-opus-5-5', { stream, max_tokens: 600 }); // Opus can't: Sonnet
        assert.deepEqual(api.requests.map((request) => request.params.model), ['claude-opus-5-5', 'claude-sonnet-5-5']);
        assert.equal(api.requests[1].params.max_tokens, 600, 'whole on Sonnet');
        assert.deepEqual(events.map((event) => event.model), ['claude-opus-5-5', 'claude-sonnet-5-5']);
        assert.equal(events[0].fell_back_from, undefined);
        assert.equal(events[1].fell_back_from, 'anthropic/claude-opus-5-5');
        api.close();
    }
});

await test("x-limitr-meta through each SDK: max_cost caps the output, tags reach the event, and bad meta is the SDK's permission error", async () => {
    const OPEN_PLAN = `policy: { plans: { free: { default: true } } }`;
    for (const [adapter, provider, model, limit] of [
        ['anthropic', 'anthropic', 'claude-sonnet-5-5', 'max_tokens'],
        ['openai', 'openai', 'gpt-6.2-sol', 'max_output_tokens'],
        ['openai_chat', 'openai', 'gpt-6.2-sol', 'max_completion_tokens'],
    ]) {
        const sdk = adapter === 'anthropic' ? Anthropic : OpenAI;
        const api = await fakeAPI({ input: 10, output: 5 });
        const { router, events } = await setup(OPEN_PLAN, ['acme'], { hosts: { [provider]: [api.host] } });
        const client = (meta) => {
            const headers = { 'x-limitr-customer': 'acme', 'x-limitr-meta': meta };
            const options = { apiKey: 'sk-request', baseURL: base(adapter, api.url), fetch: router.fetch, defaultHeaders: headers, maxRetries: 0 };
            return adapter === 'anthropic' ? new Anthropic(options) : new OpenAI(options);
        };
        const send = (meta) => {
            const c = client(meta);
            if (adapter === 'anthropic') return c.messages.create({ model, max_tokens: 5000, messages: [{ role: 'user', content: 'Hi' }] });
            if (adapter === 'openai') return c.responses.create({ model, input: 'Hi', max_output_tokens: 5000 });
            return c.chat.completions.create({ model, messages: [{ role: 'user', content: 'Hi' }], max_completion_tokens: 5000 });
        };
        await send(JSON.stringify({ max_cost: 0.001, tags: ['search', 'beta'] }));
        assert.ok(api.requests[0].params[limit] < 5000, `${adapter}: capped (${api.requests[0].params[limit]})`);
        assert.deepEqual(events[0].tags, ['search', 'beta'], `${adapter}: tags on the event`);
        await assert.rejects(send('not json'), (error) => {
            assert.ok(error instanceof sdk.PermissionDeniedError, `${adapter}: a ${error?.constructor?.name}`);
            assert.match(error.message, /x-limitr-meta isn't a JSON object/);
            return true;
        });
        await assert.rejects(send(JSON.stringify({ max_cost: 0.0000000001 })), (error) => {
            assert.ok(error instanceof sdk.PermissionDeniedError, `${adapter}: a ${error?.constructor?.name}`);
            assert.match(error.message, /costs more than its max_cost/);
            return true;
        });
        assert.equal(api.requests.length, 1, `${adapter}: refused calls never reached the provider`);
        api.close();
    }
});

await test('two routers on one policy keep their own defaults', async () => {
    const api = await fakeAPI();
    const policy = await Limitr.new(OPEN);
    policy.doc.allowPrivateNetwork();
    for (const id of ['acme', 'beta']) await policy.ensureCustomer(id);
    const customers = [];
    policy.addHandler('test', (name, value) => { if (name === 'router-call') customers.push(JSON.parse(value).customer); });
    const config = { keys: { anthropic: 'sk-router' }, providers: { anthropic: { url: api.url } }, hosts: { anthropic: [api.host] } };
    const [first, second] = [await policy.router({ ...config, customer: 'acme' }), await policy.router({ ...config, customer: 'beta' })];
    const request = { model: 'anthropic/claude-sonnet-5-5', messages: [{ role: 'user', content: 'Hi' }] };
    await first.chat(request);
    await second.chat(request);
    await first.chat(request);
    assert.deepEqual(customers, ['acme', 'beta', 'acme']);
    api.close();
});

console.log(`${passed} passed`);
process.exit(0);
