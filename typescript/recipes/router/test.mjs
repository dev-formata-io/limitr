// Limitr Router, end to end: the router calls a stand-in Anthropic API over HTTP (on this machine), standalone and
// through the Anthropic SDK, under a policy whose router holds each call's worst case against a dollar budget and
// settles what it cost. Run: npm test
import assert from 'node:assert/strict';
import http from 'node:http';
import Anthropic from '@anthropic-ai/sdk';
import { Limitr } from '@formata/limitr';

/** A stand-in for the Anthropic API: answers /v1/messages (whole or streamed) with the usage given, and records requests. */
function fakeAnthropic({ input = 1000, output = 100, text = 'Hello there' } = {}) {
    const requests = [];
    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (chunk) => body += chunk);
        req.on('end', () => {
            const params = JSON.parse(body || '{}');
            requests.push({ path: req.url, key: req.headers['x-api-key'], params });
            const usage = { input_tokens: input, output_tokens: output, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
            const message = { id: `msg_${requests.length}`, type: 'message', role: 'assistant', model: params.model,
                content: [{ type: 'text', text }], stop_reason: 'end_turn', stop_sequence: null, usage };
            if (!params.stream) {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify(message));
                return;
            }
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
            send('message_start', { message: { ...message, content: [], stop_reason: null, usage: { ...usage, output_tokens: 0 } } });
            send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
            for (const word of text.split(/(?<= )/)) send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: word } });
            send('content_block_stop', { index: 0 });
            send('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: output } });
            send('message_stop', {});
            res.end();
        });
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
        const host = `127.0.0.1:${server.address().port}`;
        resolve({ requests, host, url: `http://${host}`, close: () => server.close() });
    }));
}

/** A policy whose router keeps each customer to $0.01: it caps output at what's left, holds the worst case, settles the cost. */
const POLICY = `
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

/** A policy, its customers, and a router to the stand-in API (with `keys`, or none: the SDK's own). */
async function setup(customers, init = {}) {
    const api = await fakeAnthropic(init.api);
    const policy = await Limitr.new(POLICY);
    policy.doc.allowPrivateNetwork(); // the stand-in API is on this machine
    for (const id of customers) await policy.ensureCustomer(id);
    const router = await policy.router({
        providers: { anthropic: { url: api.url } },
        hosts: { anthropic: [api.host] },
        ...init.router,
    });
    return { api, policy, router };
}

const round = (n) => Math.round(n * 1e9) / 1e9;
let passed = 0;
async function test(name, fn) { await fn(); passed++; console.log('ok', name); }

await test('standalone: router.chat calls the provider with the router\'s key and settles the cost', async () => {
    const { api, policy, router } = await setup(['acme'], { router: { keys: { anthropic: 'sk-router' }, customer: 'acme' } });
    const response = await router.chat({ model: 'anthropic/claude-sonnet-5-5', messages: [{ role: 'user', content: 'Hi' }] });
    assert.equal(response.text, 'Hello there');
    assert.equal(api.requests.length, 1);
    assert.equal(api.requests[0].key, 'sk-router', 'the key went to the provider (and only there)');
    assert.equal(round(await policy.value('acme', 'spend')), 0.003, '1,000 input at $2 and 100 output at $10 per million');
    api.close();
});

await test('standalone: router.stream gives events as they come; stopping early releases the hold', async () => {
    const { api, policy, router } = await setup(['acme'], { router: { keys: { anthropic: 'sk-router' } } });
    const request = { model: 'anthropic/claude-sonnet-5-5', messages: [{ role: 'user', content: 'Hi' }] };
    let text = '';
    for await (const event of router.stream(request, { customer: 'acme' })) if (event.type === 'text') text += event.text;
    assert.equal(text, 'Hello there');
    const spent = await policy.value('acme', 'spend');
    assert.equal(round(spent), 0.003);
    for await (const event of router.stream(request, { customer: 'acme' })) if (event.type === 'start') break;
    assert.equal(round(await policy.value('acme', 'spend')), round(spent), 'the call stopped early spent nothing');
    assert.equal(round(await policy.allowance('acme', 'spend')), round(0.01 - spent), 'and holds nothing');
    api.close();
});

await test('the Anthropic SDK through router.fetch: its own key, its own format, metered by the policy', async () => {
    const { api, policy, router } = await setup(['acme']);
    const client = new Anthropic({ apiKey: 'sk-request', fetch: router.fetch, defaultHeaders: { 'x-limitr-customer': 'acme' } });
    const message = await client.messages.create({ model: 'claude-sonnet-5-5', max_tokens: 200, messages: [{ role: 'user', content: 'Hi' }] });
    assert.equal(message.content[0].text, 'Hello there');
    assert.equal(message.usage.output_tokens, 100);
    assert.equal(api.requests[0].key, 'sk-request', "the SDK's key, carried by its request");
    assert.equal(round(await policy.value('acme', 'spend')), 0.003);
    api.close();
});

await test('the Anthropic SDK streams through router.fetch', async () => {
    const { api, policy, router } = await setup(['acme']);
    const client = new Anthropic({ apiKey: 'sk-request', fetch: router.fetch, defaultHeaders: { 'x-limitr-customer': 'acme' } });
    const stream = await client.messages.create({ model: 'claude-sonnet-5-5', max_tokens: 200, stream: true, messages: [{ role: 'user', content: 'Hi' }] });
    let text = '';
    for await (const event of stream) if (event.type === 'content_block_delta') text += event.delta.text;
    assert.equal(text, 'Hello there');
    assert.equal(round(await policy.value('acme', 'spend')), 0.003);
    api.close();
});

await test("a customer over budget gets the SDK's permission error, and the provider is never called", async () => {
    const { api, router } = await setup(['acme'], { api: { input: 1000, output: 700 } });
    const client = new Anthropic({ apiKey: 'sk-request', fetch: router.fetch, defaultHeaders: { 'x-limitr-customer': 'acme' } });
    const params = { model: 'claude-sonnet-5-5', max_tokens: 1000, messages: [{ role: 'user', content: 'Hi' }] };
    await client.messages.create(params); // $0.002 + $0.007: $0.001 left
    await client.messages.create(params); // capped to what's left
    assert.ok(api.requests[1].params.max_tokens < 100, `capped at ${api.requests[1].params.max_tokens}`);
    await assert.rejects(client.messages.create(params), (error) => {
        assert.ok(error instanceof Anthropic.PermissionDeniedError, `a ${error?.constructor?.name}`);
        assert.match(error.message, /over budget/);
        return true;
    });
    assert.equal(api.requests.length, 2);
    api.close();
});

console.log(`${passed} passed`);
process.exit(0);
