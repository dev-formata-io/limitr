//
// Copyright 2026 Formata, Inc. All rights reserved.
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//    http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
//

/**
 * Limitr Router with a budget: Claude calls under a policy that gives each customer a spend per minute. Start with
 * router.ts, which only reports calls.
 *
 * From the typescript folder (Node 22.18 or later runs TypeScript as is), with your key pasted below:
 *
 *     npm install && npm run build
 *     node examples/router-budget.ts
 *
 * The policy gives each customer a tenth of a cent of model spend a minute, in 'usd', and names it the router's
 * `budget`: no hooks to write. Each call says who it's for with an `x-limitr-customer` header, so one client serves
 * every customer. Before each call the router caps its output at what's left of that customer's minute and holds the
 * most it can cost; after, it settles at what the call cost. The last call that fits gets a shorter answer, and the
 * next is refused before it reaches Anthropic, as the SDK's own rate limit error, with `retry-after` until the minute
 * is up. The SDK would wait that out and retry on its own; `maxRetries: 0` shows the refusal instead. Each customer has
 * a minute of their own, so globex isn't held up by acme. (`requests: 'calls'` beside the budget would add a request
 * rate; any of these steps can be replaced by a function of the same name in the router section, Ex.
 * `fn hold_budget(call)`.)
 *
 * The cap and the hold use the call's input tokens, counted before the call. That count is an estimate (Anthropic adds
 * a few tokens of its own to every request), and the router corrects it by what Anthropic reported for earlier calls
 * to the model, so it's close from the second call on; a budget that runs out on the first call can end a few
 * millionths of a dollar over. For exact counts from the first call, give the router
 * `providers: { anthropic: { count: 'api' } }`: it asks Anthropic's token counting endpoint before each call (free,
 * with its own rate limit), for one more request per call.
 */

import Anthropic from '@anthropic-ai/sdk';
import { Limitr } from '@formata/limitr';

// paste your Anthropic API key here (from console.anthropic.com)
const ANTHROPIC_API_KEY = 'sk-ant-...';

const policy = await Limitr.new(`
policy: {
    plans: {
        starter: {
            default: true
            entitlements: { spend: { limit: { credit: 'usd', value: 0.001, resets: true, reset_inc: 1min } } }
        }
    }
    router: { budget: 'spend' }
}`);
await policy.ensureCustomer('acme');
await policy.ensureCustomer('globex');

// the one changed line: the SDK sends its requests through the router
const router = await policy.router();
const anthropic = new Anthropic({ apiKey: ANTHROPIC_API_KEY, fetch: router.fetch, maxRetries: 0 });

async function ask(customer: string, question: string): Promise<boolean> {
    try {
        const message = await anthropic.messages.create({
            model: 'claude-sonnet-5-5',
            max_tokens: 100,
            messages: [{ role: 'user', content: `In one sentence: ${question}` }],
        }, { headers: { 'x-limitr-customer': customer } });   // who this call is for
        const text = message.content[0].type === 'text' ? message.content[0].text : '';
        const spent = (await policy.value(customer, 'spend')) ?? 0;
        console.log(`[${customer}] ${question} ${text}\n  (${customer} has spent $${spent.toFixed(6)} of $0.001 this minute)\n`);
        return true;
    } catch (error) {
        if (!(error instanceof Anthropic.RateLimitError)) throw error;
        console.log(`[${customer}] ${question} Refused: ${error.message} (try again in ${error.headers?.get('retry-after')}s)\n`);
        return false;
    }
}

for (const question of ['What is a rate limit?', 'What is a quota?', 'What is a budget?', 'What is a credit?']) {
    if (!(await ask('acme', question))) break;
}
await ask('globex', 'What is a budget?');
