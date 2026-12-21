// Limitr Router through each provider SDK, end to end. The router's logic (pricing, hooks, routing, the catalog) is
// tested in the engine (src/router/tests); these test the handoff with each SDK: requests in each provider format, keys,
// streams, refusals, and events. A stand-in provider API runs on this machine, and the provider walk covers every
// provider in the catalog, so a new provider file is tested here without a new test. The Python SDK has the same
// tests (python/tests/test_router.py). Run: npm test
import assert from 'node:assert/strict';
import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { Limitr, LimitrRouterError } from '@formata/limitr';
import { StofDoc } from '@formata/stof';
import { fakeAPI } from './fake-api.mjs';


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
    router: { requests: 'calls', cost: 'spend' }
}`;

/** A policy, its customers, and a router (with `init`); the policy's router-call events land in `events`. */
async function setup(source, customers, init = {}) {
    const policy = await Limitr.new(source);
    policy.doc.allowPrivateNetwork(); // the stand-in API is on this machine
    for (const id of customers) await policy.ensureCustomer(id);
    const events = [];
    policy.addHandler('test', (name, value) => {
        if (name === 'router-call') events.push(value);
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
            cost: { 'anthropic/claude-opus*': 'opus_spend', '*': 'spend' }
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

await test("a budget by the minute is each SDK's rate limit error with retry-after; one by the month, its permission error with retry-after", async () => {
    for (const [reset, sdkError, message, longest] of [
        ['reset_inc: 1min', 'RateLimitError', /spending too fast/, 60],
        ["reset_sch: 'monthly'", 'PermissionDeniedError', /out of budget/, 31 * 86400],
    ]) {
        const BY = `policy: {
            plans: { free: { default: true, entitlements: { spend: { limit: { credit: 'usd', value: 0.0001, resets: true, ${reset} } } } } }
            router: { cost: 'spend' }
        }`;
        for (const [adapter, provider, model] of [
            ['anthropic', 'anthropic', 'claude-sonnet-5-5'],
            ['openai', 'openai', 'gpt-6.2-sol'],
            ['openai_chat', 'openai', 'gpt-6.2-sol'],
        ]) {
            const sdk = adapter === 'anthropic' ? Anthropic : OpenAI;
            const api = await fakeAPI({ input: 10, output: 5 });
            const { policy, router } = await setup(BY, ['acme'], { hosts: { [provider]: [api.host] } });
            await policy.allow('acme', 'spend', 0.0001);
            await assert.rejects(call(adapter, base(adapter, api.url), router, model), (error) => {
                assert.ok(error instanceof sdk[sdkError], `${adapter}: a ${error?.constructor?.name}`);
                assert.match(error.message, message);
                const wait = Number(error.headers?.get?.('retry-after') ?? error.headers?.['retry-after']);
                assert.ok(wait > 0 && wait <= longest, `${adapter}: retry-after (${wait})`);
                return true;
            });
            assert.equal(api.requests.length, 0, `${adapter}: never sent`);
            api.close();
        }
    }
});

await test('a model of your own: a function is a provider, priced from the policy\'s catalog and held to its budget, whole and streamed', async () => {
    const OWN = `policy: {
        plans: { free: { default: true, entitlements: { spend: { limit: { credit: 'usd', value: 1 } } } } }
        router: {
            cost: 'spend'
            catalog: { providers: { mine: { models: { v1: { label: 'Mine v1', context: 8000, prices: { input: 1, output: 2 } } } } } }
        }
    }`;
    const calls = [];
    async function* mine(call) {
        calls.push(call);
        yield { type: 'text', text: 'Hello from ' };
        yield { type: 'text', text: call.model };
        yield { type: 'usage', usage: { input: 10, output: 5 } };
        yield { type: 'stop', stop: 'end' };
    }
    const { policy, router, events } = await setup(OWN, ['acme'], { providers: { mine }, customer: 'acme' });
    const request = { model: 'mine/v1', max_tokens: 50, messages: [{ role: 'user', content: 'Hi' }] };
    assert.equal((await router.chat(request)).text, 'Hello from v1');
    assert.equal(calls[0].model, 'v1');
    assert.equal(calls[0].request.max_tokens, 50, 'the call as the hooks left it');
    assert.equal(calls[0].request.messages[0].content[0]?.text ?? calls[0].request.messages[0].content, 'Hi');
    assert.equal(round(events[0].cost), round((10 * 1 + 5 * 2) / 1e6), 'priced from the policy\'s catalog');
    assert.equal(round(await policy.value('acme', 'spend')), round(events[0].cost), 'and settled on the budget');
    let text = '';
    for await (const event of router.stream(request)) if (event.type === 'text') text += event.text;
    assert.equal(text, 'Hello from v1');
    assert.equal(calls[1].stream, true);
    assert.equal(events.length, 2);

    // the settings form, and a model with no price
    const other = await policy.router({ providers: { mine: { run: mine } }, customer: 'acme' });
    assert.equal((await other.chat(request)).text, 'Hello from v1');
    await assert.rejects(other.chat({ ...request, model: 'mine/v2' }), (error) => {
        assert.match(String(error?.message ?? error), /price it in the policy's router\.catalog, at providers\.mine\.models\.v2\.prices/);
        return true;
    });
    assert.equal(calls.length, 3, 'the unpriced call never ran');

    // an error event worth trying again is retried, like any provider's
    let tries = 0;
    async function* flaky() {
        tries++;
        if (tries === 1) { yield { type: 'error', error: { kind: 'overloaded', message: 'busy', retry: true } }; return; }
        yield { type: 'text', text: 'ok' };
        yield { type: 'usage', usage: { input: 1, output: 1 } };
        yield { type: 'stop', stop: 'end' };
    }
    const retried = await policy.router({ providers: { mine: flaky }, customer: 'acme' });
    const before = events.length;
    assert.equal((await retried.chat(request)).text, 'ok');
    assert.equal(tries, 2);
    assert.deepEqual(events.slice(before).map((event) => event.outcome), ['error', 'ok']);
});

await test("a provider the catalog doesn't have, in a format it knows: its settings and catalog entry, for chat and its SDK", async () => {
    const api = await fakeAPI({ input: 10, output: 5 });
    const ACME = `policy: {
        plans: { free: { default: true, entitlements: { spend: { limit: { credit: 'usd', value: 1 } } } } }
        router: {
            cost: 'spend'
            catalog: { providers: { acme: { adapter: 'openai_chat', hosts: ['${api.host}'], key: 'acme',
                models: { 'acme-1': { label: 'Acme 1', context: 32000, prices: { input: 3, output: 6 } } } } } }
        }
    }`;
    const { router, events } = await setup(ACME, ['acme'], {
        providers: { acme: { url: base('openai_chat', api.url) } }, keys: { acme: 'sk-acme' }, customer: 'acme',
    });
    assert.equal((await router.chat({ model: 'acme/acme-1', max_tokens: 50, messages: [{ role: 'user', content: 'Hi' }] })).text, 'Hello there');
    assert.equal(api.requests[0].key, 'sk-acme', "the router's key for it went to its host");
    assert.equal(round(events[0].cost), round((10 * 3 + 5 * 6) / 1e6), 'priced from its catalog entry');

    // its SDK (OpenAI's, at its host) is priced as it too
    await call('openai_chat', base('openai_chat', api.url), router, 'acme-1');
    assert.equal(events[1].provider, 'acme');
    assert.equal(round(events[1].cost), round((10 * 3 + 5 * 6) / 1e6));
    api.close();
});

await test("a keyring's keys are the router's, opened with the app's unlock key, each only for its sealed hosts", async () => {
    const api = await fakeAPI();
    const { policy, router } = await setup(OPEN, ['acme'], {
        customer: 'acme', providers: { anthropic: { url: api.url } }, hosts: { anthropic: [api.host], openai: [api.host] },
    });
    const unlock = StofDoc.unlockKey();
    const keyring = StofDoc.sealKeyring([StofDoc.unlockPublic(unlock)], {
        anthropic: { key: 'sk-keyring', hosts: [api.host] },
        openai: { key: 'sk-elsewhere', hosts: ['api.openai.com'] },
    });
    assert.deepEqual((await policy.keyring(keyring, unlock)).sort(), ['anthropic', 'openai']);
    const request = { model: 'anthropic/claude-sonnet-5-5', messages: [{ role: 'user', content: 'Hi' }] };
    assert.equal((await router.chat(request)).text, 'Hello there');
    assert.equal(api.requests[0].key, 'sk-keyring', "the keyring's key went to its provider");
    await call('anthropic', api.url, router, 'claude-sonnet-5-5');
    assert.equal(api.requests[1].key, 'sk-keyring', "and through the SDK, over the request's own");
    await call('openai', `${api.url}/v1`, router, 'gpt-6.2-sol');
    assert.notEqual(api.requests[2].key, 'sk-elsewhere', 'a key never goes to a host it was not sealed for');
    const warn = console.warn;
    console.warn = () => {};
    await assert.rejects(policy.keyring(keyring, StofDoc.unlockKey()), /keyring/, 'an unlock key it was not sealed to');
    console.warn = warn;
    assert.deepEqual(policy.keyringNames(), [], 'and nothing is left open');
    await assert.rejects(router.chat({ model: 'anthropic/claude-sonnet-5-5', messages: [{ role: 'user', content: 'Hi' }] }),
        (error) => error instanceof LimitrRouterError && error.kind === 'auth', 'a call says the key is locked');
    api.close();
});

await test("a keyring with Limitr Cloud: Cloud's unlock keys open it, and revoking them locks its keys", async () => {
    const api = await fakeAPI();
    const { policy, router } = await setup(OPEN, ['acme'], {
        customer: 'acme', providers: { anthropic: { url: api.url } }, hosts: { anthropic: [api.host] },
    });
    const [unlock, spare] = [StofDoc.unlockKey(), StofDoc.unlockKey()];
    const keyring = StofDoc.sealKeyring([StofDoc.unlockPublic(unlock), StofDoc.unlockPublic(spare)], {
        anthropic: { key: 'sk-keyring', hosts: [api.host] },
    });
    const seen = [];
    policy.addHandler('keyring', (name, value) => { if (name.startsWith('keyring')) seen.push([name, value.names]); });
    const unlocked = (keys) => ({ data: JSON.stringify({ type: 'keyring-unlock', keys }) });
    policy.ws = { readyState: 0, send() {} };   // as if connecting to Limitr Cloud (Limitr.cloud({ token, keyring }))
    assert.deepEqual(await policy.keyring(keyring), [], 'nothing opens it until Cloud sends unlock keys');
    await policy.cloudMessageReceived(unlocked([unlock, spare]));
    assert.deepEqual(policy.keyringNames(), ['anthropic']);
    const request = { model: 'anthropic/claude-sonnet-5-5', messages: [{ role: 'user', content: 'Hi' }] };
    await router.chat(request);
    assert.equal(api.requests[0].key, 'sk-keyring');

    await policy.cloudMessageReceived(unlocked([spare]));   // one revoked: the spare still opens it
    assert.deepEqual(policy.keyringNames(), ['anthropic']);
    const warn = console.warn;
    console.warn = () => {};
    await policy.cloudMessageReceived(unlocked([]));   // all revoked
    console.warn = warn;
    assert.deepEqual(policy.keyringNames(), []);
    assert.deepEqual(seen, [['keyring-opened', ['anthropic']], ['keyring-locked', ['anthropic']]]);
    await call('anthropic', api.url, router, 'claude-sonnet-5-5');
    assert.equal(api.requests[1].key, 'sk-request', "the keyring's key is gone: only the request's own goes");
    await assert.rejects(router.chat(request), (error) => error instanceof LimitrRouterError && error.kind === 'auth'
        && /keyring's 'anthropic' key is locked/.test(error.message), 'a call without it says why');
    await policy.cloudMessageReceived(unlocked([spare]));   // a working unlock key again
    await router.chat(request);
    assert.equal(api.requests.at(-1).key, 'sk-keyring');
    delete policy.ws;
    api.close();
});

await test("a keyring that drops a key locks just that one, and removing the keyring removes them all", async () => {
    const api = await fakeAPI();
    const { policy, router } = await setup(OPEN, ['acme'], {
        customer: 'acme', providers: { anthropic: { url: api.url }, openai: { url: `${api.url}/v1` } },
        hosts: { anthropic: [api.host], openai: [api.host] },
    });
    const unlock = StofDoc.unlockKey();
    const seal = (keys) => StofDoc.sealKeyring([StofDoc.unlockPublic(unlock)], keys);
    const both = { anthropic: { key: 'sk-a', hosts: [api.host] }, openai: { key: 'sk-o', hosts: [api.host] } };
    const seen = [];
    policy.addHandler('keyring', (name, value) => { if (name.startsWith('keyring')) seen.push([name, value.names]); });
    const warn = console.warn;
    console.warn = () => {};
    try {
        await policy.keyring(seal(both), unlock);
        assert.deepEqual(await policy.keyring(seal({ anthropic: both.anthropic }), unlock), ['anthropic']);
        assert.deepEqual(seen.at(-1), ['keyring-locked', ['openai']], 'the key it no longer gives is locked');
        assert.match(policy.keyringLocked('openai'), /no longer gives/);
        await assert.rejects(router.chat({ model: 'openai/gpt-6.2-sol', messages: [{ role: 'user', content: 'Hi' }] }),
            (error) => error instanceof LimitrRouterError && error.kind === 'auth');
        await router.chat({ model: 'anthropic/claude-sonnet-5-5', messages: [{ role: 'user', content: 'Hi' }] });
        assert.equal(api.requests.at(-1).key, 'sk-a', 'the one it still gives works');
        await policy.removeKeyring();
        assert.deepEqual([policy.keyringNames(), policy.hasKeyring(), policy.keyringLocked('openai')], [[], false, undefined]);
        assert.deepEqual(seen.at(-1), ['keyring-locked', ['anthropic']]);
        await assert.rejects(router.chat({ model: 'anthropic/claude-sonnet-5-5', messages: [{ role: 'user', content: 'Hi' }] }));
    } finally {
        console.warn = warn;
        api.close();
    }
});

await test("a keyring's keys outlast a policy update from Limitr Cloud", async () => {
    const api = await fakeAPI();
    const { policy, router } = await setup(OPEN, ['acme'], {
        customer: 'acme', providers: { anthropic: { url: api.url } }, hosts: { anthropic: [api.host] },
    });
    const unlock = StofDoc.unlockKey();
    const keyring = StofDoc.sealKeyring([StofDoc.unlockPublic(unlock)], { anthropic: { key: 'sk-keyring', hosts: [api.host] } });
    policy.ws = { readyState: 0, send() {} };   // as if connected to Limitr Cloud
    await policy.keyring(keyring);
    await policy.cloudMessageReceived({ data: JSON.stringify({ type: 'keyring-unlock', keys: [unlock] }) });
    const request = { model: 'anthropic/claude-sonnet-5-5', messages: [{ role: 'user', content: 'Hi' }] };
    await router.chat(request);
    assert.equal(api.requests.at(-1).key, 'sk-keyring');

    // a published policy version
    await policy.cloudMessageReceived({ data: JSON.stringify({ type: 'policy-source', source: OPEN }) });
    await router.chat(request);
    assert.equal(api.requests.at(-1).key, 'sk-keyring', 'and keeps them through a policy update');
    assert.deepEqual(policy.keyringNames(), ['anthropic']);
    delete policy.ws;
    api.close();
});

await test("policy code uses a keyring key in its own requests as Keyring::secret, only on the key's hosts", async () => {
    const api = await fakeAPI();
    const policy = await Limitr.new(`${OPEN.slice(0, -1)}
        async fn search(url: str) -> int { (await Http::fetch(url, bearer = Keyring::secret('search'))).get('status') }
    }`);
    policy.doc.allowPrivateNetwork();
    policy.doc.allowHttp([api.host]);
    const unlock = StofDoc.unlockKey();
    await policy.keyring(StofDoc.sealKeyring([StofDoc.unlockPublic(unlock)], { search: { key: 'sk-search', hosts: [api.host] } }), unlock);
    await policy.docCall('policy.search', `${api.url}/search`);
    assert.equal(api.requests.at(-1).key, 'sk-search');
    const other = await fakeAPI();
    policy.doc.allowHttp([api.host, other.host]);
    await assert.rejects(policy.docCall('policy.search', `${other.url}/search`), 'a request carrying it to another host fails');
    assert.equal(other.requests.length, 0, 'and is never sent');
    other.close();
    api.close();
});

await test("a router's own key wins over the keyring's key with the same name", async () => {
    const api = await fakeAPI();
    const { policy, router } = await setup(OPEN, ['acme'], {
        customer: 'acme', keys: { anthropic: 'sk-router' }, providers: { anthropic: { url: api.url } }, hosts: { anthropic: [api.host] },
    });
    const unlock = StofDoc.unlockKey();
    const keyring = StofDoc.sealKeyring([StofDoc.unlockPublic(unlock)], { anthropic: { key: 'sk-keyring', hosts: [api.host] } });
    await policy.keyring(keyring, unlock);
    await router.chat({ model: 'anthropic/claude-sonnet-5-5', messages: [{ role: 'user', content: 'Hi' }] });
    assert.equal(api.requests[0].key, 'sk-router');
    api.close();
});

await test('a router catalog from Limitr Cloud prices models without a release, and one that came first applies when the router is made', async () => {
    const record = (catalog) => ({ data: JSON.stringify({ type: 'router-catalog', catalog }) });
    const catalog = { version: '1.0.0', providers: { anthropic: { models: {
        'claude-next': { label: 'Next', context: 1000000, prices: { input: 4, output: 20 } } } } } };
    const { policy, router } = await setup(BUDGET, ['acme']);
    assert.equal((await router.catalog()).anthropic.models['claude-next'], undefined);
    await policy.cloudMessageReceived(record(catalog));   // as it comes over the Cloud connection
    assert.deepEqual((await router.catalog()).anthropic.models['claude-next'].prices, { input: 4, output: 20 });
    const logged = console.error;
    console.error = () => {};
    await policy.cloudMessageReceived(record({ version: '2.0.0', providers: {} }));   // doesn't check out
    console.error = logged;
    assert.ok((await router.catalog()).anthropic.models['claude-next'], 'the catalog before it stays');
    await policy.cloudMessageReceived(record(null));
    assert.equal((await router.catalog()).anthropic.models['claude-next'], undefined, 'cleared');

    const first = await Limitr.new(BUDGET);
    await first.cloudMessageReceived(record(catalog));
    assert.ok((await (await first.router()).catalog()).anthropic.models['claude-next'], 'applied when the router is made');
});

await test("chat and stream throw a LimitrRouterError: a refusal's kind, message and retryAfter, and a model's error", async () => {
    const PER_MINUTE = `policy: {
        plans: { free: { default: true, entitlements: { calls: { limit: { credit: 'request', value: 1, resets: true, reset_inc: 1min } } } } }
        credits: { request: { label: 'Request' } }
        router: { requests: 'calls', catalog: { providers: { mine: { models: { v1: { label: 'V1', context: 8000, prices: { input: 1, output: 2 } } } } } } }
    }`;
    async function* mine(call) {
        if (call.request.messages[0].content[0]?.text === 'fail' || call.request.messages[0].content === 'fail') {
            yield { type: 'error', error: { kind: 'bad_request', message: 'no thanks', retry: false } };
            return;
        }
        yield { type: 'text', text: 'ok' };
        yield { type: 'usage', usage: { input: 1, output: 1 } };
        yield { type: 'stop', stop: 'end' };
    }
    const { router } = await setup(PER_MINUTE, ['acme'], { providers: { mine }, customer: 'acme' });
    const request = (content) => ({ model: 'mine/v1', messages: [{ role: 'user', content }] });
    await assert.rejects(router.chat(request('fail')), (error) => {
        assert.ok(error instanceof LimitrRouterError, `a ${error?.constructor?.name}`);
        assert.equal(error.kind, 'bad_request');
        assert.equal(error.message, 'no thanks');
        return true;
    });
    await assert.rejects(router.chat(request('Hi')), (error) => {
        assert.ok(error instanceof LimitrRouterError, `a ${error?.constructor?.name}`);
        assert.equal(error.kind, 'denied');
        assert.equal(error.message, 'too many requests');
        assert.ok(error.retryAfter > 0 && error.retryAfter <= 60, `retryAfter ${error.retryAfter}`);
        return true;
    });
    await assert.rejects((async () => { for await (const _ of router.stream(request('Hi'))) { /* refused */ } })(), (error) => {
        assert.ok(error instanceof LimitrRouterError);
        assert.equal(error.kind, 'denied');
        return true;
    });
});

await test("event handlers get plain objects, and code written for JSON text still works (deprecated)", async () => {
    const policy = await Limitr.new(`policy: {
        credits: { request: { label: 'Request' } }
        plans: { free: { default: true, entitlements: { calls: { limit: { credit: 'request', value: 1, mode: 'soft' } } } } }
    }`);
    await policy.ensureCustomer('acme');
    const seen = [];
    policy.addHandler('objects', (name, value) => { if (name === 'meter-overage') seen.push(value); });
    policy.addHandler('legacy', (name, value) => { if (name === 'meter-overage') seen.push(JSON.parse(value)); });
    await policy.allow('acme', 'calls', 2);
    assert.equal(seen.length, 2);
    const [event, parsed] = seen;
    assert.equal(Object.getPrototypeOf(event), Object.prototype, 'a plain object');
    assert.equal(event.customer.id, 'acme');
    assert.equal(event.entitlement, 'calls');
    assert.deepEqual(parsed, JSON.parse(JSON.stringify(event)), 'JSON.parse(value) gives the same fields');
    assert.ok(!Object.keys(event).includes('toString'), 'toString is hidden: spreading or JSON.stringify are unaffected');
    assert.ok(!JSON.stringify(event).includes('toString'), 'and not in its JSON');
});

await test('router.run: an agent loop where every turn is under the policy, with tools written in JavaScript', async () => {
    const AGENT = `policy: {
        credits: { request: { label: 'Request' } }
        plans: { free: { default: true, entitlements: { calls: { limit: { credit: 'request', value: 10, resets: true, reset_inc: 1min } } } } }
        router: { requests: 'calls', catalog: { providers: { mine: { models: { v1: { label: 'V1', context: 8000, prices: { input: 1, output: 2 } } } } } } }
    }`;
    // the model: asks for the weather tool, then answers with what it gave back
    async function* mine(call) {
        const results = call.request.messages.flatMap((m) => Array.isArray(m.content) ? m.content : []).filter((p) => p.type === 'tool_result');
        if (results.length === 0) {
            yield { type: 'tool_call', id: 't1', name: 'weather', args: { city: 'Boston' } };
            yield { type: 'usage', usage: { input: 10, output: 5 } };
            yield { type: 'stop', stop: 'tool_use' };
            return;
        }
        yield { type: 'text', text: `The weather: ${results[0].content}` };
        yield { type: 'usage', usage: { input: 30, output: 8 } };
        yield { type: 'stop', stop: 'end' };
    }
    const { policy, router, events } = await setup(AGENT, ['acme'], { providers: { mine }, customer: 'acme' });
    const asked = [];
    const request = (run) => ({
        model: 'mine/v1',
        messages: [{ role: 'user', content: 'What is the weather in Boston?' }],
        tools: {
            weather: {
                description: 'The weather in a city',
                schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
                run,
            },
        },
    });
    const run = await router.run(request(async ({ city }) => { asked.push(city); return `Sunny in ${city}`; }));
    assert.equal(run.text, 'The weather: Sunny in Boston');
    assert.deepEqual(asked, ['Boston'], 'the tool ran with the arguments the model gave');
    assert.equal(run.stop, 'end');
    assert.equal(run.turns, 2);
    assert.equal(run.tool_calls, 1);
    assert.ok(run.messages.length >= 3, 'the whole conversation, to store or continue');
    assert.equal(await policy.value('acme', 'calls'), 2, 'each turn counted');
    assert.deepEqual(events.map((event) => event.outcome), ['ok', 'ok'], 'and reported');

    // a tool that throws: the model gets the error to act on, and the run goes on (on the same router)
    const failed = await router.run(request(() => { throw new Error('the weather service is down'); }));
    assert.match(failed.text, /the weather service is down/);
    assert.equal(failed.stop, 'end');
});

const TOOLED = `policy: {
    credits: { request: { label: 'Request' } }
    plans: {
        free: { default: true, entitlements: { calls: {} } }
        pro: { entitlements: { calls: {}, refunds: {} } }
    }
    router: { requests: 'calls', catalog: { providers: { mine: { models: { v1: { label: 'V1', context: 8000, prices: { input: 1, output: 2 } } } } } } }
    tools: {
        orders: {
            #[tool({'description': 'Look up an order'})]
            fn order(id: int) -> str { \`order \${id}: shipped\` }
        }
    }
    capabilities: {
        lookup: {
            description: 'Look up a word'
            parameters: [{ name: 'word', description: 'The word' }]
            #[run]
            fn find() { self.set_result(\`a definition of \${self.input.word}\`); }
        }
    }
}`;

await test('router.run: the policy\'s tools, a request\'s, and JavaScript ones in one run, each gated by its entitlement', async () => {
    const seen = [];
    // the model: asks for one tool from each source (and a gated one it wasn't offered), then answers with the results
    async function* mine(call) {
        seen.push(call.request.tools.map((tool) => tool.name));
        const results = call.request.messages.flatMap((m) => Array.isArray(m.content) ? m.content : []).filter((p) => p.type === 'tool_result');
        if (results.length === 0) {
            yield { type: 'tool_call', id: 't1', name: 'order', args: { id: 7 } };
            yield { type: 'tool_call', id: 't2', name: 'lookup', args: { word: 'stof' } };
            yield { type: 'tool_call', id: 't3', name: 'weather', args: { city: 'Boston' } };
            yield { type: 'tool_call', id: 't4', name: 'refund', args: { id: 7 } };
            yield { type: 'stop', stop: 'tool_use' };
            return;
        }
        yield { type: 'text', text: results.map((r) => r.content).join(' | ') };
        yield { type: 'stop', stop: 'end' };
    }
    const { policy, router } = await setup(TOOLED, ['acme'], { providers: { mine }, customer: 'acme' });
    const tools = [];
    policy.addHandler('tools', (name, event) => { if (name === 'router-tool') tools.push(`${event.tool} ${event.source} ${event.outcome}`); });
    const run = await router.run({
        model: 'mine/v1',
        messages: [{ role: 'user', content: 'Order 7, the word stof, the weather, and a refund' }],
        tools: {
            weather: { description: 'The weather', schema: { type: 'object', properties: { city: { type: 'string' } } }, run: ({ city }) => `Sunny in ${city}` },
            refund: { description: 'Refund an order', entitlement: 'refunds', run: () => 'refunded' },
        },
    });
    assert.deepEqual(seen[0].sort(), ['lookup', 'order', 'weather'], 'refund is gated by an entitlement acme lacks');
    assert.equal(run.text, `order 7: shipped | a definition of stof | Sunny in Boston | there's no tool named 'refund'`);
    assert.deepEqual(tools.sort(), ['lookup capability ok', 'order policy ok', 'refund null error', 'weather host ok'],
        'a router-tool event for each call (they run at once, in any order), the one not offered included');

    await policy.setCustomerPlan('acme', 'pro');
    seen.length = 0;
    const offered = await router.run({ model: 'mine/v1', messages: [{ role: 'user', content: 'Hi' }], policy_tools: ['order'],
        tools: { refund: { description: 'Refund an order', entitlement: 'refunds', run: () => 'refunded' } } });
    assert.deepEqual(seen[0].sort(), ['order', 'refund'], 'pro has refunds; policy_tools narrows the policy\'s');
    assert.match(offered.text, /refunded/);
});

await test('router.tools and router.runTools: the policy\'s tools in a request made with the Anthropic SDK', async () => {
    const api = await fakeAPI({ input: 10, output: 5, toolArgs: { id: 9 } });
    const { policy, router } = await setup(TOOLED, ['acme'], { hosts: { anthropic: [api.host] } });
    const events = [];
    policy.addHandler('tools', (name, event) => { if (name === 'router-tool') events.push([event.customer, event.tool, event.outcome]); });
    try {
        const client = new Anthropic({ apiKey: 'sk-request', baseURL: api.url, fetch: router.fetch, maxRetries: 0 });
        const tools = await router.tools({ customer: 'acme', format: 'anthropic' });
        assert.deepEqual(tools.map((tool) => tool.name), ['order', 'lookup']);
        assert.equal(tools[0].input_schema.properties.id.type, 'integer');
        const mine = { name: 'my_tool', description: 'mine', input_schema: { type: 'object', properties: {} } };
        const messages = [{ role: 'user', content: 'Where is order 9?' }];
        const message = await client.messages.create({ model: 'claude-sonnet-5-5', max_tokens: 100, messages, tools: [...tools, mine] }, { headers: { 'x-limitr-customer': 'acme' } });
        assert.equal(message.content[0].type, 'tool_use');
        assert.equal(api.requests[0].params.tools.length, 3, 'the request carried the policy\'s tools and mine');
        const results = await router.runTools(message, { customer: 'acme', format: 'anthropic' });
        assert.deepEqual(results, [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'order 9: shipped' }]);
        assert.deepEqual(events, [['acme', 'order', 'ok']]);
        // the next turn: the results go back, and the conversation goes on through the router
        messages.push({ role: 'assistant', content: message.content }, { role: 'user', content: results });
        const answer = await client.messages.create({ model: 'claude-sonnet-5-5', max_tokens: 100, messages, tools }, { headers: { 'x-limitr-customer': 'acme' } });
        assert.equal(answer.content[0].text, 'Hello there');
        // an OpenAI Chat answer, and the common format by default
        const chat = { choices: [{ message: { role: 'assistant', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'lookup', arguments: '{"word":"x"}' } }] } }] };
        assert.deepEqual(await router.runTools(chat, { customer: 'acme', format: 'openai_chat' }), [{ role: 'tool', tool_call_id: 'c1', content: 'a definition of x' }]);
        assert.equal((await router.tools({ customer: 'acme' }))[0].schema.type, 'object');
        await assert.rejects(router.tools({ customer: 'acme', format: 'nope' }), /unknown tool format/);
    } finally {
        api.close();
    }
});

await test('router.listen: a client pointed at the local server goes through the router, whole and streamed, refusals included', async () => {
    const api = await fakeAPI({ input: 10, output: 5 });
    const LISTENED = `policy: {
        credits: { request: { label: 'Request' } }
        plans: { free: { default: true, entitlements: { calls: { limit: { credit: 'request', value: 2, resets: true, reset_inc: 1min } } } } }
        router: { requests: 'calls' }
    }`;
    const { router, events } = await setup(LISTENED, ['acme'], { hosts: { anthropic: [api.host] } });
    const server = await router.listen({ upstream: api.url });
    try {
        assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+$/);
        // as Claude Code would be: its base URL at the server, the customer in a custom header (no router.fetch)
        const client = new Anthropic({ apiKey: 'sk-request', baseURL: server.url, defaultHeaders: { 'x-limitr-customer': 'acme' }, maxRetries: 0 });
        const message = await client.messages.create({ model: 'claude-sonnet-5-5', max_tokens: 50, messages: [{ role: 'user', content: 'Hi' }] });
        assert.equal(message.content[0].text, 'Hello there');
        let text = '';
        for await (const event of await client.messages.create({ model: 'claude-sonnet-5-5', max_tokens: 50, messages: [{ role: 'user', content: 'Hi' }], stream: true })) {
            if (event.type === 'content_block_delta') text += event.delta.text;
        }
        assert.equal(text, 'Hello there');
        assert.deepEqual(events.map((event) => [event.customer, event.provider, event.outcome]), [['acme', 'anthropic', 'ok'], ['acme', 'anthropic', 'ok']], 'priced as the upstream, for the header customer');
        assert.ok(events[0].cost > 0);
        assert.equal(api.requests[0].key, 'sk-request', "the client's own key went on to the provider");
        await assert.rejects(client.messages.create({ model: 'claude-sonnet-5-5', max_tokens: 50, messages: [{ role: 'user', content: 'Hi' }] }), (error) => {
            assert.ok(error instanceof Anthropic.RateLimitError, `a ${error?.constructor?.name}`);
            assert.match(error.message, /too many requests/);
            return true;
        });
        assert.equal(api.requests.length, 2, 'the refused call never reached the provider');
    } finally {
        await server.close();
        api.close();
    }
});

await test('two routers on one policy keep their own defaults', async () => {
    const api = await fakeAPI();
    const policy = await Limitr.new(OPEN);
    policy.doc.allowPrivateNetwork();
    for (const id of ['acme', 'beta']) await policy.ensureCustomer(id);
    const customers = [];
    // written as for 0.8 (events as JSON text): an event's toString() gives its JSON, so this still works until 1.0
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
