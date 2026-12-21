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


import type { StofDoc, AiProvider } from "@formata/stof";
import { StofError, toPlain } from "@formata/stof";
import type { Limitr } from "./main.js";
import { limitrRouter } from "./limitr.js";


/**
 * Limitr Router options (limitr.router()).
 */
export interface LimitrRouterInit {
    /**
     * Provider keys by provider (Ex. { anthropic: process.env.ANTHROPIC_API_KEY }). The document uses them but never
     * reads them, and each goes only to its provider's hosts. A key given here wins over one a request carries, and
     * over the engine's keyring's key with the same name. With a keyring (limitr.keyring(), or Limitr.cloud's
     * `keyring`), leave this out: the keyring's key named for a provider is that provider's.
     */
    keys?: Record<string, string>;

    /**
     * Each provider's hosts, over the catalog's: where its key may go, and which requests are priced as it (Ex. {
     * openai: ['llm-proxy.internal'] } for a proxy).
     */
    hosts?: Record<string, string[]>;

    /**
     * Provider settings by name, over the catalog's (Ex. { ollama: { url: 'http://10.0.0.5:11434/v1' } }), or a
     * provider the catalog doesn't have (with its `adapter`, Ex. { adapter: 'openai_chat', url, key }). Or a model of
     * your own: a function that takes the call and gives its events (an async generator; see LimitrModel), or
     * settings with it as `run`. Price its models in the policy's `router.catalog` (Ex. providers.mine.models.v1).
     * For `chat` and `stream`; a provider SDK's requests go where the SDK sends them.
     */
    providers?: Record<string, Record<string, unknown> | LimitrModel>;

    /**
     * Who calls are for when a call doesn't say (below the x-limitr-customer header and a call's own options). With
     * none here either, calls are for the 'default' customer, made on the default plan the first time it's needed.
     */
    customer?: string;

    /** The feature calls are for when a call doesn't say. */
    feature?: string;

    /**
     * Use the key a provider SDK's request carries (its x-api-key or Authorization header) when `keys` has none for
     * that provider. True by default: the SDK keeps its key, and one line routes it.
     */
    requestKeys?: boolean;

    /**
     * The longest one router call may run, in milliseconds (null for no limit): a model's whole answer, or opening a
     * stream and then each part of it. 10 minutes by default (the policy's own limit is for engine calls).
     */
    timeout?: number | null;
}


/**
 * A model of your own for the router (Ex. a local model, a vendor's SDK, a company gateway): takes the call (`model`,
 * `stream`, and `request` in the common format: `messages`, `system`, `max_tokens`, `tools`, ...) and gives its events
 * as they arrive: `{ type: 'text', text }`, then `{ type: 'usage', usage: { input, output } }` and
 * `{ type: 'stop', stop: 'end' }` (an error: `{ type: 'error', error: { kind, message, retry } }`). Calls to it go
 * through the policy like any other.
 */
export type LimitrModel = AiProvider;


/**
 * A router call that failed or was refused (`chat` and `stream`): the AI package's error. `kind` says what happened:
 * 'denied' for a refusal (the policy's, with its `reason`), 'rate_limit', 'overloaded', 'server', 'network',
 * 'bad_request', 'auth', ..., and `retryAfter` (seconds) when it says when to try again.
 */
export class LimitrRouterError extends Error {
    /** What happened (Ex. 'denied' for a refusal). */
    readonly kind: string;
    /** The provider's HTTP status, when it answered with one. */
    readonly status?: number;
    /** Whether trying again can help. */
    readonly retry: boolean;
    /** When to try again, in seconds, when the refusal or the provider said. */
    readonly retryAfter?: number;
    /** A refusal's reason as the policy gave it (a message, or `{ message, retry_after, kind }`). */
    readonly reason?: unknown;
    /** The error whole, as the AI package gave it. */
    readonly detail: Record<string, unknown>;

    constructor(detail: Record<string, unknown>) {
        super(String(detail.message ?? detail.kind ?? 'the router call failed'));
        this.name = 'LimitrRouterError';
        this.detail = detail;
        this.kind = String(detail.kind ?? 'server');
        this.status = typeof detail.status === 'number' ? detail.status : undefined;
        this.retry = detail.retry === true;
        this.retryAfter = typeof detail.retry_after === 'number' ? detail.retry_after : undefined;
        this.reason = detail.reason;
    }
}


/** A router API answer (`{ <key> }` or `{ error }`): the value, or the error thrown as a LimitrRouterError. */
/** A failed router call as a LimitrRouterError, when the engine threw the AI package's error (a map with `kind`). */
function routerError(error: unknown): unknown {
    const value = error instanceof StofError ? error.value : undefined;
    if (value instanceof Map && value.has('kind')) return new LimitrRouterError(toPlain(value) as Record<string, unknown>);
    return error;
}


/**
 * A tool for `router.run`, written in your own language: the model sees its name (its key in `tools`),
 * `description`, and `schema` (a JSON schema for its arguments), and when it asks for the tool, `run` gets the
 * arguments as a plain object. What it returns goes back to the model (a string as it is, anything else as JSON); what
 * it throws goes back as an error the model can act on. It can be async.
 */
export interface LimitrTool {
    description?: string;
    schema?: Record<string, unknown>;
    /** An entitlement the customer must have (a feature gate): without it, the tool isn't offered, or a call is refused. */
    entitlement?: string;
    run: (args: any) => unknown;
}


/** A provider's tool format, for `router.tools` and `router.runTools`: the router's own is 'common'. */
export type LimitrToolFormat = 'anthropic' | 'openai' | 'openai_chat' | 'gemini' | 'common';


/** `router.tools` and `router.runTools` options. */
export interface LimitrToolOptions {
    /** Who the tools are for (by default, the router's customer, or the default one). */
    customer?: string;
    /** The provider's tool format: 'anthropic', 'openai' (Responses), 'openai_chat', 'gemini', or 'common' (the default). */
    format?: LimitrToolFormat;
}


/** An agent run's result (`router.run`). */
export interface LimitrRun {
    /** The last answer's text. */
    text: string;
    /** The whole conversation: the request's messages, then each answer and its tool results (to store, or continue with). */
    messages: Record<string, unknown>[];
    /** Tokens over every turn. */
    usage: Record<string, number>;
    /** How many model calls and tool calls it made. */
    turns: number;
    tool_calls: number;
    /** Why it stopped: 'end', 'max_tokens', 'turns', 'tool_calls', 'time', 'denied' (the policy refused a turn), 'cancelled', or 'error'. */
    stop: string;
    /** The error, when it stopped on one (a refusal included: `kind: 'denied'`). */
    error?: Record<string, unknown> | null;
    /** The model the next turn would start with. */
    model?: string;
}


/** `router.listen` options. */
export interface LimitrListenOptions {
    /** The port (0, the default, for any free one). */
    port?: number;
    /** The address to listen on: this machine only by default ('127.0.0.1'). */
    host?: string;
    /**
     * Where requests go after the router, as an SDK's base URL without the version (Ex. 'https://api.groq.com/openai').
     * By default, by the request's path: Anthropic for /v1/messages, OpenAI for /v1/chat/completions and /v1/responses,
     * Gemini for /v1beta/models.
     */
    upstream?: string;
}


/** A running `router.listen` server. */
export interface LimitrServer {
    /** Its address, for a client's base URL (Ex. ANTHROPIC_BASE_URL). */
    url: string;
    port: number;
    /** Stop it. */
    close(): Promise<void>;
}


/** Headers a local server doesn't pass on: they're about the connection to it, not the request. */
const HOP_HEADERS = new Set(['host', 'connection', 'content-length', 'accept-encoding', 'transfer-encoding', 'keep-alive']);


/** Each running `router.run`'s tools, by its id, for the document's LimitrTools.run to call. */
const TOOL_RUNS = new Map<string, Record<string, LimitrTool>>();


/** Who one call is for, over the router's defaults. */
export interface LimitrRouteOptions {
    customer?: string;
    feature?: string;
    /**
     * The call's meta (call.request.meta): `max_cost` (USD, the most this call may cost), `fallback: false` (keep it
     * on its own model), `tags` (strings for its event), and anything else for the policy's hooks.
     */
    meta?: Record<string, unknown>;
}


/** A model API request: its format, whether it's token counting, and its base URL (Gemini also names the model). */
export interface LimitrRoute {
    format: string;
    count: boolean;
    base: string;
    model?: string;
    stream?: boolean;
}

/** Model API paths: the suffix a request's path ends with, its format, whether it counts tokens, and the part of the
 *  path the format's adapter adds itself (what's left is the base URL). */
const ROUTES: [string, string, boolean, string][] = [
    ['/v1/messages', 'anthropic', false, '/v1/messages'],
    ['/v1/messages/count_tokens', 'anthropic', true, '/v1/messages/count_tokens'],
    ['/responses', 'openai', false, '/responses'],
    ['/responses/input_tokens', 'openai', true, '/responses/input_tokens'],
    ['/chat/completions', 'openai_chat', false, '/chat/completions'],
];

/** Documents the router module (and the AI package) is loaded into. */
const READY = new WeakSet<StofDoc>();


/**
 * Limitr Router: model calls under the policy's router (policy.router), on the provider's own API.
 *
 * - `chat(request)` / `stream(request)`: the common request format, no provider SDK (Limitr is the only dependency).
 * - `fetch`: give it to a provider's SDK (Ex. `new Anthropic({ fetch: router.fetch })`): the SDK's requests go
 *   through the policy, and it gets the provider's answers and errors (a refusal is the API's 403).
 *
 * Router calls run beside the policy's other calls instead of waiting in line behind them: a model call can take
 * minutes, and every check would wait for it. The policy's hooks still run in the engine.
 */
export class LimitrRouter {
    private readonly init: LimitrRouterInit;
    private readonly timeout: number | null;
    /** Documents this router gave its providers to. */
    private readonly configured = new WeakSet<StofDoc>();

    constructor(private limitr: Limitr, init: LimitrRouterInit = {}) {
        this.init = init;
        this.timeout = init.timeout === undefined ? 10 * 60_000 : init.timeout;
    }


    /**
     * A request in the common format (`model` is 'provider/model', Ex. 'anthropic/claude-sonnet-5-5'): the response
     * as a plain object (`text`, `message`, `tool_calls`, `stop`, `usage`). Throws a LimitrRouterError (a refusal is
     * the kind 'denied', with its `reason` and, when it says, `retryAfter`).
     */
    async chat(request: Record<string, unknown>, options: LimitrRouteOptions = {}): Promise<Record<string, unknown>> {
        const response = await this.invoke('LimitrRouter.chat', [request, this.meta(options)]);
        return toPlain(response) as Record<string, unknown>;
    }


    /**
     * A request in the common format, streamed: each event as it arrives (`type`: start, text, thinking, tool_call,
     * usage, stop, ...). Stopping early (break) closes the call, so what the policy held is released. Throws a
     * LimitrRouterError, as `chat` does.
     */
    async *stream(request: Record<string, unknown>, options: LimitrRouteOptions = {}): AsyncGenerator<Record<string, unknown>, void, undefined> {
        const call = await this.invoke('LimitrRouter.stream', [request, this.meta(options)]);
        let done = false;
        try {
            for (;;) {
                let event: unknown;
                try {
                    event = await this.invoke('LimitrRouter.next', [call]);
                } catch (error) {
                    done = true;   // the call is over: it failed
                    throw error;
                }
                if (event == null) { done = true; return; }
                yield toPlain(event) as Record<string, unknown>;
            }
        } finally {
            if (!done) await this.invoke('LimitrRouter.close', [call]).catch(() => {});
        }
    }


    /**
     * A local server for clients you can't hand `router.fetch` to (Ex. the Claude Agent SDK, which runs Claude Code as
     * a process of its own): point the client's base URL at the server's `url`, and each request goes through the
     * router exactly as `router.fetch`'s do, then on to its provider (`upstream`). Say who calls are for with an
     * `x-limitr-customer` header (Claude Code: `ANTHROPIC_CUSTOM_HEADERS="x-limitr-customer: acme"`), or the router's
     * `customer`. It listens on this machine only, unless `host` says otherwise. Node.
     *
     *     const server = await router.listen();
     *     // ANTHROPIC_BASE_URL=server.url for Claude Code; server.close() when done
     */
    async listen(options: LimitrListenOptions = {}): Promise<LimitrServer> {
        const spec = 'node:http';   // not a literal: browser bundles don't pull Node's http in
        const http: any = await import(/* @vite-ignore */ /* webpackIgnore: true */ spec);
        const host = options.host ?? '127.0.0.1';
        const server = http.createServer(async (req: any, res: any) => {
            try {
                const chunks: Uint8Array[] = [];
                for await (const chunk of req) chunks.push(chunk as Uint8Array);
                const body = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.length, 0));
                let at = 0;
                for (const chunk of chunks) { body.set(chunk, at); at += chunk.length; }
                const path = req.url ?? '/';
                const upstream = (options.upstream ?? LimitrRouter.upstream(path)).replace(/\/$/, '');
                const headers = new Headers();
                for (const [name, value] of Object.entries(req.headers as Record<string, string | string[] | undefined>)) {
                    if (value == null || HOP_HEADERS.has(name)) continue;
                    headers.set(name, Array.isArray(value) ? value.join(', ') : value);
                }
                const response = await this.fetch(upstream + path, {
                    method: req.method, headers, body: body.length > 0 ? body : undefined,
                });
                const out: Record<string, string> = {};
                response.headers.forEach((value, name) => { if (!HOP_HEADERS.has(name) && name !== 'content-encoding') out[name] = value; });
                res.writeHead(response.status, out);
                if (response.body) for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) res.write(chunk);
                res.end();
            } catch (error) {
                if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: `limitr router: ${error instanceof Error ? error.message : String(error)}` } }));
            }
        });
        await new Promise<void>((resolve, reject) => {
            server.once('error', reject);
            server.listen(options.port ?? 0, host, () => resolve());
        });
        const port = (server.address() as { port: number }).port;
        return {
            url: `http://${host.includes(':') ? `[${host}]` : host}:${port}`,
            port,
            close: () => new Promise<void>((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }),
        };
    }


    /** The provider a local server's request goes to, by its path. */
    private static upstream(path: string): string {
        if (path.startsWith('/v1beta/')) return 'https://generativelanguage.googleapis.com';
        if (/^\/v1\/(chat\/completions|responses|completions|embeddings)/.test(path)) return 'https://api.openai.com';
        return 'https://api.anthropic.com';
    }


    /**
     * A request run as an agent: the model is called, the tools it asks for run, their results go back, and it
     * repeats until the model is done or a limit is reached (`limits: { turns, tool_calls, time }`). Every turn is a
     * call under the policy (counted, capped, priced, and reported like any other), so a refusal stops the run with
     * everything so far (`stop: 'denied'`). The policy's own tools (its `tools` section and capabilities) are offered
     * to the customers their entitlements allow (`policy_tools: false` turns them off, or a list of names narrows
     * them), and `tools` can add an object of tools written in your own language (see LimitrTool), by name:
     *
     *     const run = await router.run({
     *         model: 'anthropic/claude-sonnet-5-5',
     *         messages: [{ role: 'user', content: 'What is the weather in Boston?' }],
     *         tools: { weather: { description: 'The weather in a city', schema: { type: 'object', properties: { city: { type: 'string' } } }, run: ({ city }) => `Sunny in ${city}` } },
     *     }, { customer: 'acme' });
     *
     * Throws a LimitrRouterError only when the run can't start.
     */
    async run(request: Record<string, unknown> & { tools?: Record<string, LimitrTool> | unknown[] }, options: LimitrRouteOptions = {}): Promise<LimitrRun> {
        const { tools, ...rest } = request;
        const own = tools != null && typeof tools === 'object' && !Array.isArray(tools) ? tools as Record<string, LimitrTool> : null;
        const body: Record<string, unknown> = own ? rest : request;
        const id = globalThis.crypto.randomUUID();
        const specs = own ? Object.entries(own).map(([name, tool]) => new Map<string, unknown>([
            ['name', name], ['description', tool.description ?? ''], ['schema', tool.schema ?? { type: 'object', properties: {} }],
            ...(tool.entitlement != null ? [['entitlement', tool.entitlement] as [string, unknown]] : []),
        ])) : [];
        if (own) TOOL_RUNS.set(id, own);
        try {
            const run = await this.invoke('LimitrRouter.run', [body, this.meta(options), specs, id]);
            return toPlain(run) as LimitrRun;
        } finally {
            TOOL_RUNS.delete(id);
        }
    }


    /**
     * The policy's tools a customer may use (its `tools` section and its capabilities, as their entitlements allow),
     * in a provider's tool format, to add to a request you make with that provider's SDK. Run what the model asks for
     * with `runTools`.
     *
     *     const tools = await router.tools({ customer: 'acme', format: 'anthropic' });
     *     const message = await anthropic.messages.create({ model, max_tokens, messages, tools: [...myTools, ...tools] });
     */
    async tools(options: LimitrToolOptions = {}): Promise<any[]> {   // any: each goes in an SDK's typed `tools` as it is
        const customer = options.customer ?? this.init.customer ?? null;
        return toPlain(await this.invoke('LimitrRouter.tools', [customer, options.format ?? 'common'])) as any[];
    }


    /**
     * Run the policy's tool calls in a provider's answer (Ex. an Anthropic message, an OpenAI completion or response,
     * a Gemini response, or `router.chat`'s), and get their results in that provider's format, to add to the
     * conversation: Anthropic `tool_result` blocks (put them in the next user message, beside your own), OpenAI Chat
     * `tool` messages, Responses `function_call_output` items, Gemini `functionResponse` parts, or the router's own
     * `tool_result` parts. Calls to your own tools are left for you; a policy tool the customer can't use is refused,
     * with why.
     */
    async runTools(answer: unknown, options: LimitrToolOptions = {}): Promise<any[]> {
        const customer = options.customer ?? this.init.customer ?? null;
        return toPlain(await this.invoke('LimitrRouter.run_tools', [answer ?? {}, customer, options.format ?? 'common'])) as any[];
    }


    /**
     * The model catalog this router prices calls from, as plain data: each provider's `adapter`, `url`, `hosts`, `key`,
     * `free`, `source`, `checked`, and `models` (each model's `label`, `context`, `max_output`, `prices` in USD per
     * million tokens, `tiers`, and `changes`), the policy's entries (`router.catalog`) over the bundled ones.
     */
    async catalog(): Promise<Record<string, any>> {
        const doc = await this.ready();
        return toPlain(doc.sync_call('LimitrRouter.catalog')) as Record<string, any>;
    }


    /**
     * A fetch for a provider's SDK (Ex. `new Anthropic({ fetch: router.fetch })`). Requests to a model API (Anthropic
     * Messages, OpenAI Responses and Chat Completions, Gemini generateContent, and their token counting) go through
     * the policy; anything else (Ex. listing models) goes out as it is. `x-limitr-customer` and `x-limitr-feature`
     * headers say who a request is for, and `x-limitr-meta` (a JSON object) is the call's meta: `max_cost` (USD),
     * `fallback: false`, and `tags`, which only tighten what the policy allows.
     */
    readonly fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const request = new Request(input, init);
        const route = LimitrRouter.route(new URL(request.url));
        if (!route) return await globalThis.fetch(request);

        const url = new URL(request.url);
        let body = await request.text();
        if (route.model != null || route.stream) {
            // Gemini says the model and streaming in its URL: give them in the body
            const parsed = JSON.parse(body || '{}');
            if (route.model != null) parsed.model = route.model;
            if (route.stream) parsed.stream = true;
            body = JSON.stringify(parsed);
        }
        const meta = this.meta({
            customer: request.headers.get('x-limitr-customer') ?? undefined,
            feature: request.headers.get('x-limitr-feature') ?? undefined,
            meta: LimitrRouter.headerMeta(request.headers.get('x-limitr-meta')),
        });
        const provider = await this.target(route, url, request.headers);
        const answer = await this.invoke(route.count ? 'LimitrRouter.forward_count' : 'LimitrRouter.forward', [route.format, body, meta, provider]) as Map<string, unknown>;

        const status = answer.get('status') as number;
        const headers = new Headers();
        for (const [name, value] of (answer.get('headers') as Map<string, unknown> | undefined) ?? new Map()) headers.set(name, String(value));
        const stream = answer.get('stream');
        if (stream == null) return new Response(answer.get('body') as string, { status, headers });

        const encoder = new TextEncoder();
        return new Response(new ReadableStream<Uint8Array>({
            pull: async (controller) => {
                try {
                    const text = await this.invoke('LimitrRouter.forward_next', [stream]) as string | null;
                    if (text == null) controller.close();
                    else controller.enqueue(encoder.encode(text));
                } catch (error) {
                    controller.error(error);
                }
            },
            cancel: async () => { await this.invoke('LimitrRouter.forward_close', [stream]).catch(() => {}); },
        }), { status, headers });
    };


    /**
     * A model API request's format, from its URL, and its `base` (the URL up to the API's own path, where the
     * provider's adapter sends it), or null for anything else.
     */
    static route(url: URL): LimitrRoute | null {
        const path = url.pathname;
        const at = (suffix: string) => url.origin + path.substring(0, path.length - suffix.length);
        for (const [suffix, format, count, strip] of ROUTES) {
            if (path.endsWith(suffix)) return { format, count, base: at(strip) };
        }
        const gemini = /\/models\/([^/:]+):(generateContent|streamGenerateContent|countTokens)$/.exec(path);
        if (gemini) {
            return {
                format: 'gemini', count: gemini[2] === 'countTokens', base: at(gemini[0]),
                model: decodeURIComponent(gemini[1]), stream: gemini[2] === 'streamGenerateContent',
            };
        }
        return null;
    }


    /** The call's meta: who it's for (its options over the router's), and anything else for the hooks. */
    /** The `x-limitr-meta` header as meta: its JSON object, or `invalid` (the router refuses the call, saying why). */
    static headerMeta(header: string | null): Record<string, unknown> | undefined {
        if (header == null) return undefined;
        try {
            const parsed = JSON.parse(header);
            if (parsed != null && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
        } catch { /* refused below */ }
        return { invalid: "x-limitr-meta isn't a JSON object" };
    }

    private meta(options: LimitrRouteOptions): Map<string, unknown> {
        const meta = new Map<string, unknown>(Object.entries(options.meta ?? {}));
        const customer = options.customer ?? this.init.customer;
        const feature = options.feature ?? this.init.feature;
        if (customer != null) meta.set('customer', customer);
        if (feature != null) meta.set('feature', feature);
        return meta;
    }


    /**
     * The provider for a provider SDK's request (the router module decides, from the catalog): it goes where the SDK
     * sent it, priced as the provider at that host, with the router's key for that provider, else the key the
     * request carries (for that host only), else none.
     */
    private async target(route: LimitrRoute, url: URL, headers: Headers): Promise<string> {
        const doc = await this.ready();
        let carried: string | null = null;
        const key = headers.get('x-api-key') ?? headers.get('x-goog-api-key') ?? headers.get('authorization')?.replace(/^Bearer\s+/i, '');
        if (key && this.init.requestKeys !== false) {
            carried = `key-${await LimitrRouter.hash(key)}`;
            doc.secret(carried, key, [url.host]);
        }
        this.limitr.allowNetworkHost(url.origin, doc);
        const keyed = this.keyed();
        return doc.sync_call('LimitrRouter.target', route.format, route.base, url.host, keyed, carried) as string;
    }


    /** A short, stable name for a key (the first 12 hex characters of its SHA-256): never the key itself. */
    private static async hash(key: string): Promise<string> {
        const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
        return Array.from(new Uint8Array(digest).slice(0, 6), (b) => b.toString(16).padStart(2, '0')).join('');
    }


    /**
     * The policy's document, with the AI package and the router module loaded, and the router's providers, hosts,
     * and keys given (once per document: a Limitr Cloud policy can replace the document).
     */
    async ready(): Promise<StofDoc> {
        let doc = this.limitr.doc;
        if (!READY.has(doc)) {
            await doc.ai();
            await this.limitr.module('LimitrRouter', limitrRouter(), (d) => {
                d.sync_call('LimitrRouter.load');
                this.limitr.applyRouterCatalog(d);   // a live catalog from Limitr Cloud, if one came
            });
            doc = this.limitr.doc;
            // the tools router.run's requests give, written in the app's language
            doc.lib('LimitrTools', 'run', async (id: string, name: string, args: unknown) => {
                const tool = TOOL_RUNS.get(id)?.[name];
                if (!tool) throw new Error(`no tool named '${name}' in this run`);
                const result = await tool.run(toPlain(args) ?? {});
                return result === undefined ? null : result;
            }, true);
            READY.add(doc);
        }
        if (!this.configured.has(doc)) {
            this.configured.add(doc);
            for (const [name, hosts] of Object.entries(this.init.hosts ?? {})) doc.sync_call('LimitrRouter.set_hosts', name, hosts);
            for (const [name, given] of Object.entries(this.init.providers ?? {})) {
                const settings: Record<string, unknown> = typeof given === 'function' ? { run: given } : { ...given };
                if (typeof settings.run === 'function') {
                    // a model of the app's own: the document calls it as a provider the host runs
                    doc.aiProvider(name, settings.run as AiProvider);
                    delete settings.run;
                    settings.adapter = 'host';
                    settings.host = name;
                }
                doc.sync_call('LimitrRouter.configure', name, new Map<string, unknown>(Object.entries(settings)));
            }
            this.giveKeys(doc);
            // the keyring opened or closed (Ex. Limitr Cloud revoked an unlock key): give this router's keys again
            this.stopKeyring ??= this.limitr.onKeyring((changed) => {
                if (this.configured.has(changed)) this.giveKeys(changed);
            });
        }
        return doc;
    }


    private stopKeyring?: () => void;

    /** A call that failed for want of a key the keyring gave and has locked since: an 'auth' error that says why. */
    private lockedKey(error: unknown): LimitrRouterError | undefined {
        const name = /no key named '([^']+)'/.exec(String(error instanceof Error ? error.message : error))?.[1];
        const reason = name !== undefined ? this.limitr.keyringLocked(name) : undefined;
        if (reason === undefined) return undefined;
        return new LimitrRouterError({ kind: 'auth', retry: false, message: `the keyring's '${name}' key is locked: ${reason}` });
    }

    /** The providers this router has keys for: its own `keys`, then the engine's keyring's. */
    private keyed(): string[] {
        return [...new Set([...Object.keys(this.init.keys ?? {}), ...this.limitr.keyringNames()])];
    }

    /**
     * Give the document this router's own keys (each for its provider's hosts, and winning over the keyring's), and
     * let the policy reach the hosts of the providers it has keys for.
     */
    private giveKeys(doc: StofDoc) {
        for (const name of this.limitr.keyringNames()) {
            if (this.init.keys?.[name] != null) continue;
            for (const host of doc.sync_call('LimitrRouter.hosts', name) as string[]) this.limitr.allowNetworkHost(`https://${host}`, doc);
        }
        for (const [provider, key] of Object.entries(this.init.keys ?? {})) {
            const hosts = doc.sync_call('LimitrRouter.hosts', provider) as string[];
            doc.secret(provider, key, hosts);
            for (const host of hosts) this.limitr.allowNetworkHost(`https://${host}`, doc);
        }
    }


    /** Run a router function as its own process, with the router's time limit, beside the policy's other calls. */
    private async invoke(path: string, args: unknown[]): Promise<unknown> {
        const doc = await this.ready();
        try {
            return await doc.procCall(path, args, { timeout: this.timeout }).result;
        } catch (error) {
            throw this.lockedKey(error) ?? routerError(error);   // the AI package's error, as a LimitrRouterError
        }
    }
}
