// A live check of the Claude Agent SDK through the Limitr Router (router.listen), against the real SDK and API. It
// makes a few small model calls.
//
// 1. Paste an Anthropic API key below (or set ANTHROPIC_API_KEY in your shell).
// 2. npm install (once), build the engine package (cd ../.. && npm run build), then: npm run live:router
//
// Run 1: the agent's model calls go through the router: each is priced, reported for the customer in the header,
//        and taken out of its budget, and a governed tool call is still decided by the hooks.
// Run 2: the customer's monthly budget is too small for any call, so the first is refused before it reaches
//        Anthropic, and the run ends.
import { query } from '@anthropic-ai/claude-agent-sdk';
import { Limitr } from '@formata/limitr';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { governed } from './limitr-agent.ts';

const ANTHROPIC_API_KEY = '';   // <- paste your key here, or leave empty to use the environment
if (ANTHROPIC_API_KEY) process.env.ANTHROPIC_API_KEY = ANTHROPIC_API_KEY;
if (!process.env.ANTHROPIC_API_KEY) {
    console.error('Add an API key at the top of live-router.mjs (or set ANTHROPIC_API_KEY), then run again.');
    process.exit(1);
}

const policy = await Limitr.new(`
policy: {
    credits: { call: { label: 'Tool call' } }
    plans: {
        dollar: {
            default: true
            entitlements: {
                spend: { limit: { credit: 'usd', value: 1, resets: true, reset_sch: 'daily' } }
                shell: { limit: { credit: 'call', mode: 'hard', value: 1 } }
            }
        }
        broke: {
            entitlements: {
                spend: { limit: { credit: 'usd', value: 0.000001, resets: true, reset_sch: 'monthly' } }
                shell: { limit: { credit: 'call', mode: 'hard', value: 100 } }
            }
        }
    }
    router: { budget: 'spend' }
}`);
const events = [];
policy.addHandler('live', (name, event) => { if (name === 'router-call') events.push(event); });

const router = await policy.router();
const server = await router.listen();
const cwd = mkdtempSync(join(tmpdir(), 'limitr-live-router-'));
let failures = 0;
const check = (ok, label) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`); if (!ok) failures++; };

async function run(customer, prompt) {
    const env = { ...process.env, ANTHROPIC_BASE_URL: server.url, ANTHROPIC_CUSTOM_HEADERS: `x-limitr-customer: ${customer}` };
    const options = await governed(policy, customer, { model: 'claude-haiku-5-5', cwd, allowedTools: ['Bash'], maxTurns: 6, settingSources: [], env }, null);
    const denials = [];
    let result = null;
    for await (const msg of query({ prompt, options })) {
        if (msg.type === 'user' && Array.isArray(msg.message.content)) {
            for (const block of msg.message.content) {
                if (block.type === 'tool_result' && block.is_error) denials.push(JSON.stringify(block.content));
            }
        }
        if (msg.type === 'result') result = msg;
    }
    return { denials, result, calls: events.filter((e) => e.customer === customer) };
}

try {
    await policy.ensureCustomer('live_dollar', 'dollar');
    const one = await run('live_dollar',
        'Use the Bash tool twice, as two separate tool calls: first run `echo one`, then run `echo two`. ' +
        'If a call is denied, tell me the exact reason you were given.');
    console.log('\nRun 1 answer:', one.result?.subtype === 'success' ? one.result.result : one.result?.subtype);
    console.log('Run 1 calls:', one.calls.map((e) => `${e.provider}/${e.model} ${e.outcome} $${e.cost?.toFixed(6)}`));
    check(one.calls.length > 0, 'the agent\'s model calls went through the router, for the header\'s customer');
    check(one.calls.some((e) => e.outcome === 'ok' && e.cost > 0), 'they were priced');
    const spent = await policy.value('live_dollar', 'spend');
    check(spent > 0 && Math.abs(spent - one.calls.reduce((sum, e) => sum + (e.cost ?? 0), 0)) < 1e-9, 'and taken out of the budget');
    check(one.result?.subtype === 'success', 'the run finished');
    check(one.denials.some((d) => d.includes('shell limit reached')), 'the hooks still decided the tool calls');

    await policy.ensureCustomer('live_broke', 'broke');
    const two = await run('live_broke', 'Say hi.');
    console.log('\nRun 2 result:', two.result?.subtype, two.result?.subtype === 'success' ? two.result.result : '');
    console.log('Run 2 calls:', two.calls.map((e) => `${e.outcome}: ${e.error?.message ?? ''}`));
    check(two.calls.length > 0 && two.calls.every((e) => e.outcome !== 'ok'), 'every call was refused before it reached Anthropic');
    check(two.result?.subtype !== 'success' || /out of budget/i.test(two.result?.result ?? ''), 'the run ended on the refusal');
} finally {
    await server.close();
}

console.log(failures ? `\n${failures} failed` : '\nall passed');
process.exit(failures ? 1 : 0);
