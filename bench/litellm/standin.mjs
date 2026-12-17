// A stand-in Anthropic Messages API in its own process, shared by every router under test.
//
// Streaming (Part 1): each answer is CHUNKS one-token text deltas, GAP ms apart, with 1,000 input and CHUNKS output
// tokens of usage. Same shape as limitr/typescript/recipes/router/bench.mjs.
//
// Tasks (Part 2): a request whose last user message is "TASK <n>" sleeps 50 + n/1000 ms (as bench/overspend.mjs does
// for the model running) and reports n output tokens (or max_tokens, if smaller: a real API stops there) and 0 input
// tokens, so a task's cost is its tokens times the output price.
// It counts the tasks that reached it and the tokens it reported, at GET /stats (POST /reset zeroes them).
//
//   node standin.mjs [port]      (PORT, CHUNKS=200, GAP=10)
import http from 'node:http';

const PORT = Number(process.argv[2] ?? process.env.PORT ?? 8787);
const CHUNKS = Number(process.env.CHUNKS ?? 200);
const GAP = Number(process.env.GAP ?? 10);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let stats = { requests: 0, tasks: 0, task_tokens: 0, capped: 0 };

function lastText(params) {
    const last = (params.messages ?? []).at(-1);
    if (!last) return '';
    if (typeof last.content === 'string') return last.content;
    return (last.content ?? []).map((part) => part.text ?? '').join('');
}

const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/stats') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify(stats));
    }
    if (req.method === 'POST' && req.url === '/reset') {
        stats = { requests: 0, tasks: 0, task_tokens: 0, capped: 0 };
        res.writeHead(200);
        return res.end('{}');
    }
    let body = '';
    req.on('data', (chunk) => body += chunk);
    req.on('end', async () => {
        stats.requests++;
        const params = JSON.parse(body || '{}');
        const task = /^TASK (\d+)$/.exec(lastText(params).trim());
        if (task) {
            // A real API stops at max_tokens: a task asked for n tokens uses the smaller of n and max_tokens.
            const used = Math.min(Number(task[1]), Number(params.max_tokens ?? Infinity));
            stats.tasks++;
            if (used < Number(task[1])) stats.capped++;
            await sleep(50 + used / 1000);
            stats.task_tokens += used;
            const usage = { input_tokens: 0, output_tokens: used, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
            res.writeHead(200, { 'content-type': 'application/json' });
            return res.end(JSON.stringify({ id: 'msg_task', type: 'message', role: 'assistant', model: params.model,
                content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn', stop_sequence: null, usage }));
        }
        const usage = { input_tokens: 1000, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
        if (!params.stream) {
            res.writeHead(200, { 'content-type': 'application/json' });
            return res.end(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: params.model,
                content: [{ type: 'text', text: 'tok '.repeat(CHUNKS) }], stop_reason: 'end_turn', stop_sequence: null,
                usage: { ...usage, output_tokens: CHUNKS } }));
        }
        const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        send('message_start', { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant',
            model: params.model, content: [], stop_reason: null, stop_sequence: null, usage } });
        send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
        for (let i = 0; i < CHUNKS; i++) {
            if (GAP > 0) await sleep(GAP);
            send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'tok ' } });
        }
        send('content_block_stop', { type: 'content_block_stop', index: 0 });
        send('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: CHUNKS } });
        send('message_stop', { type: 'message_stop' });
        res.end();
    });
});
server.maxConnections = 1000;
server.keepAliveTimeout = 60_000;
server.listen(PORT, '127.0.0.1', () => console.log(`stand-in Anthropic API on http://127.0.0.1:${PORT} (${CHUNKS} chunks, ${GAP} ms apart)`));
