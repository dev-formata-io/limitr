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
 * Limitr Router: every Claude call your app makes, priced and reported, through the Anthropic SDK with one changed
 * line. No policy and no customers yet: each call is for the 'default' customer and is allowed.
 *
 * From the typescript folder (Node 22.18 or later runs TypeScript as is):
 *
 *     npm install && npm run build
 *     ANTHROPIC_API_KEY=sk-ant-... node examples/router.ts
 *
 * Next: router-budget.ts adds a policy that gives each customer a spend limit.
 */

import Anthropic from '@anthropic-ai/sdk';
import { Limitr } from '@formata/limitr';

const limitr = await Limitr.new();
const router = await limitr.router();

// every call ends with a router-call event: who it was for, the model, tokens, cost in USD, and how it ended
limitr.addHandler('log', (name, value) => {
    if (name !== 'router-call') return;
    const call = typeof value === 'string' ? JSON.parse(value) : value;
    const tokens = call.usage ? `${call.usage.input} in, ${call.usage.output} out` : 'no tokens';
    console.log(`${call.customer} ${call.provider}/${call.model}: ${tokens}, $${(call.cost ?? 0).toFixed(6)}, ${call.outcome}`);
});

// the one changed line: the SDK sends its requests through the router
const anthropic = new Anthropic({ apiKey: '', fetch: router.fetch });

const message = await anthropic.messages.create({
    model: 'claude-sonnet-5-5',
    max_tokens: 100,
    messages: [{ role: 'user', content: 'In one sentence: what is a rate limit?' }],
});
console.log(message.content[0].type === 'text' ? message.content[0].text : message.content[0]);
