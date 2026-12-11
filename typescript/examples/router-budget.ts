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
 * Limitr Router with a budget: Claude calls under a policy that gives each customer a spend limit. Start with
 * router.ts, which only reports calls.
 *
 * From the typescript folder (Node 22.18 or later runs TypeScript as is):
 *
 *     npm install && npm run build
 *     ANTHROPIC_API_KEY=sk-ant-... node examples/router-budget.ts
 *
 * The policy gives each customer a tenth of a cent of model spend, in 'usd', and names it the router's `budget`: no hooks
 * to write. Before each call the router caps its output at what's left and holds the most it can cost; after, it
 * settles at what the call cost. The last call that fits gets a shorter answer, and the next one is refused before it
 * reaches Anthropic, as the SDK's own permission error. (`requests: 'calls'` beside it would add a rate limit; any of
 * these steps can be replaced by a function of the same name in the router section, Ex. `fn hold_budget(call)`.)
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

const policy = await Limitr.new(`
policy: {
    plans: {
        starter: {
            default: true
            entitlements: { spend: { limit: { credit: 'usd', value: 0.001 } } }
        }
    }
    router: { budget: 'spend' }
}`);
await policy.ensureCustomer('acme');

// the one changed line: the SDK sends its requests through the router
const router = await policy.router({ customer: 'acme' });
const anthropic = new Anthropic({ apiKey: '', fetch: router.fetch });

for (const question of ['What is a rate limit?', 'What is a quota?', 'What is a budget?', 'What is a credit?']) {
    try {
        const message = await anthropic.messages.create({
            model: 'claude-sonnet-5-5',
            max_tokens: 100,
            messages: [{ role: 'user', content: `In one sentence: ${question}` }],
        });
        const text = message.content[0].type === 'text' ? message.content[0].text : '';
        const spent = (await policy.value('acme', 'spend')) ?? 0;
        console.log(`${question} ${text}\n  (acme has spent $${spent.toFixed(6)} of $0.001)\n`);
    } catch (error) {
        if (!(error instanceof Anthropic.PermissionDeniedError)) throw error;
        console.log(`${question} Refused: ${error.message}`);
        break;
    }
}
