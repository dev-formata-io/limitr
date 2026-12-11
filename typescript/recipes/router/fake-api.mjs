// The stand-in provider API the router's tests and the tutorial's programs call (test.mjs, tutorial.mjs): Anthropic
// Messages, OpenAI Responses and Chat Completions, and Gemini generateContent, on this machine.

import http from 'node:http';

/**
 * A stand-in provider API: Anthropic Messages, OpenAI Responses and Chat Completions (whole or streamed), and Gemini
 * generateContent, each answering `text` with the usage given. Records each request (path, key, and body). With
 * `toolArgs`, an Anthropic request that offers tools and has no tool result yet calls its first tool with them instead.
 */
export function fakeAPI({ input = 1000, output = 100, text = 'Hello there', fail = null, toolArgs = null } = {}) {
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
                const answered = (params.messages ?? []).some((m) => Array.isArray(m.content) && m.content.some((part) => part.type === 'tool_result'));
                if (toolArgs && params.tools?.length && !answered && !params.stream) {
                    return json({ ...message, content: [{ type: 'tool_use', id: 'toolu_1', name: params.tools[0].name, input: toolArgs }], stop_reason: 'tool_use' });
                }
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
