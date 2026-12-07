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


import type { StofDoc } from "@formata/stof";
import { toPlain } from "@formata/stof";
import type { Limitr } from "./main.js";
import { limitrRouter } from "./limitr.js";


/**
 * Limitr Router options (limitr.router()).
 */
export interface LimitrRouterInit {
    /**
     * Provider keys by provider (Ex. { anthropic: process.env.ANTHROPIC_API_KEY }). The document uses them but never
     * reads them, and each goes only to its provider's hosts. A key given here wins over one a request carries.
     */
    keys?: Record<string, string>;

    /** Each provider's hosts, for keys and for reaching it (known providers have theirs: Ex. api.anthropic.com). */
    hosts?: Record<string, string[]>;

    /**
     * Provider settings by name, for the AI package's `provider(name, config)` (Ex. { local: { url:
     * 'http://localhost:11434/v1' } } for Ollama, or a `url` for a known provider's proxy). A provider made for a key
     * a request carries starts from its provider's settings here.
     */
    providers?: Record<string, Record<string, unknown>>;

    /** Who calls are for when a call doesn't say (below the x-limitr-customer header and a call's own options). */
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


/** Who one call is for, over the router's defaults. */
export interface LimitrRouteOptions {
    customer?: string;
    feature?: string;
    /** More for the policy's hooks (call.request.meta). */
    meta?: Record<string, unknown>;
}


/** The hosts of the providers the router knows (keys go only to these, and the policy may reach them). */
const PROVIDER_HOSTS: Record<string, string[]> = {
    anthropic: ['api.anthropic.com'],
    openai: ['api.openai.com'],
    gemini: ['generativelanguage.googleapis.com'],
};

/** A provider format: the catalog's provider for it, and the adapter that speaks it. */
const FORMATS: Record<string, { provider: string, adapter: string }> = {
    anthropic: { provider: 'anthropic', adapter: 'anthropic' },
    openai: { provider: 'openai', adapter: 'openai' },
    openai_chat: { provider: 'openai', adapter: 'openai_chat' },
    gemini: { provider: 'gemini', adapter: 'gemini' },
};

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
     * as a plain object (`text`, `message`, `tool_calls`, `stop`, `usage`). Throws the AI package's error (an object
     * with `kind`, `message`, `retry`, and `status`; a refusal is the kind 'denied', with its `reason`).
     */
    async chat(request: Record<string, unknown>, options: LimitrRouteOptions = {}): Promise<Record<string, unknown>> {
        const response = await this.run('LimitrRouter.chat', [request, this.meta(options)]);
        return toPlain(response) as Record<string, unknown>;
    }


    /**
     * A request in the common format, streamed: each event as it arrives (`type`: start, text, thinking, tool_call,
     * usage, stop, ...). Stopping early (break) closes the call, so what the policy held is released.
     */
    async *stream(request: Record<string, unknown>, options: LimitrRouteOptions = {}): AsyncGenerator<Record<string, unknown>, void, undefined> {
        const call = await this.run('LimitrRouter.stream', [request, this.meta(options)]);
        let done = false;
        try {
            for (;;) {
                const event = await this.run('LimitrRouter.next', [call]);
                if (event == null) { done = true; return; }
                yield toPlain(event) as Record<string, unknown>;
            }
        } finally {
            if (!done) await this.run('LimitrRouter.close', [call]).catch(() => {});
        }
    }


    /**
     * A fetch for a provider's SDK (Ex. `new Anthropic({ fetch: router.fetch })`). Requests to a model API (Anthropic
     * Messages, OpenAI Responses and Chat Completions, Gemini generateContent, and their token counting) go through
     * the policy; anything else (Ex. listing models) goes out as it is. `x-limitr-customer` and `x-limitr-feature`
     * headers say who a request is for.
     */
    readonly fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const request = new Request(input, init);
        const route = LimitrRouter.route(new URL(request.url));
        if (!route) return await globalThis.fetch(request);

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
        });
        const provider = await this.providerFor(route.format, request.headers);
        const answer = await this.run(route.count ? 'LimitrRouter.forward_count' : 'LimitrRouter.forward', [route.format, body, meta, provider]) as Map<string, unknown>;

        const status = answer.get('status') as number;
        const headers = new Headers();
        for (const [name, value] of (answer.get('headers') as Map<string, unknown> | undefined) ?? new Map()) headers.set(name, String(value));
        const stream = answer.get('stream');
        if (stream == null) return new Response(answer.get('body') as string, { status, headers });

        const encoder = new TextEncoder();
        return new Response(new ReadableStream<Uint8Array>({
            pull: async (controller) => {
                try {
                    const text = await this.run('LimitrRouter.forward_next', [stream]) as string | null;
                    if (text == null) controller.close();
                    else controller.enqueue(encoder.encode(text));
                } catch (error) {
                    controller.error(error);
                }
            },
            cancel: async () => { await this.run('LimitrRouter.forward_close', [stream]).catch(() => {}); },
        }), { status, headers });
    };


    /** A model API request's format, from its URL, or null for anything else. */
    static route(url: URL): { format: string, count: boolean, model?: string, stream?: boolean } | null {
        const path = url.pathname;
        if (path.endsWith('/v1/messages')) return { format: 'anthropic', count: false };
        if (path.endsWith('/v1/messages/count_tokens')) return { format: 'anthropic', count: true };
        if (path.endsWith('/v1/responses')) return { format: 'openai', count: false };
        if (path.endsWith('/v1/responses/input_tokens')) return { format: 'openai', count: true };
        if (path.endsWith('/chat/completions')) return { format: 'openai_chat', count: false };
        const gemini = /\/models\/([^/:]+):(generateContent|streamGenerateContent|countTokens)$/.exec(path);
        if (gemini) {
            return { format: 'gemini', count: gemini[2] === 'countTokens', model: decodeURIComponent(gemini[1]), stream: gemini[2] === 'streamGenerateContent' };
        }
        return null;
    }


    /** The call's meta: who it's for (its options over the router's), and anything else for the hooks. */
    private meta(options: LimitrRouteOptions): Map<string, unknown> {
        const meta = new Map<string, unknown>(Object.entries(options.meta ?? {}));
        const customer = options.customer ?? this.init.customer;
        const feature = options.feature ?? this.init.feature;
        if (customer != null) meta.set('customer', customer);
        if (feature != null) meta.set('feature', feature);
        return meta;
    }


    /**
     * The provider to send a forwarded request to: the format's own (with the router's key), or, when the router has
     * no key for it and the request carries one, a provider for that key (named for its hash, priced as the format's).
     */
    private async providerFor(format: string, headers: Headers): Promise<string> {
        const { provider, adapter } = FORMATS[format];
        if (this.init.keys?.[provider] != null || this.init.requestKeys === false) return provider;
        const key = headers.get('x-api-key') ?? headers.get('x-goog-api-key') ?? headers.get('authorization')?.replace(/^Bearer\s+/i, '');
        if (!key) return provider;
        const id = `${provider}-key-${await LimitrRouter.hash(key)}`;
        const doc = await this.ready();
        const hosts = this.hostsOf(provider);
        doc.secret(id, key, hosts);
        for (const host of hosts) this.limitr.allowNetworkHost(`https://${host}`, doc);
        if (!(doc.sync_call('LimitrRouter.has_provider', id) as boolean)) {
            const config = { ...(this.init.providers?.[provider] ?? {}), adapter, key: id, catalog: provider };
            doc.sync_call('LimitrRouter.provider', id, new Map<string, unknown>(Object.entries(config)));
        }
        return id;
    }


    /** A short, stable name for a key (the first 12 hex characters of its SHA-256): never the key itself. */
    private static async hash(key: string): Promise<string> {
        const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
        return Array.from(new Uint8Array(digest).slice(0, 6), (b) => b.toString(16).padStart(2, '0')).join('');
    }


    /** A provider's hosts: the router's option, else the known ones. */
    private hostsOf(provider: string): string[] {
        return this.init.hosts?.[provider] ?? PROVIDER_HOSTS[provider] ?? [];
    }


    /**
     * The policy's document, with the AI package and the router module loaded, and the router's keys and hosts
     * given (once per document: a Limitr Cloud policy can replace the document).
     */
    async ready(): Promise<StofDoc> {
        let doc = this.limitr.doc;
        if (!READY.has(doc)) {
            await doc.ai();
            await this.limitr.module('LimitrRouter', limitrRouter(), (d) => d.sync_call('LimitrRouter.load'));
            doc = this.limitr.doc;
            READY.add(doc);
        }
        if (!this.configured.has(doc)) {
            this.configured.add(doc);
            for (const [name, config] of Object.entries(this.init.providers ?? {})) {
                const settings = { ...config };
                if (this.init.keys?.[name] != null && settings.key == null) settings.key = name;
                if (settings.adapter == null && FORMATS[name] != null) settings.adapter = FORMATS[name].adapter;
                doc.sync_call('LimitrRouter.provider', name, new Map<string, unknown>(Object.entries(settings)));
            }
        }
        for (const [provider, key] of Object.entries(this.init.keys ?? {})) {
            const hosts = this.hostsOf(provider);
            doc.secret(provider, key, hosts);
            for (const host of hosts) this.limitr.allowNetworkHost(`https://${host}`, doc);
        }
        return doc;
    }


    /** Run a router function as its own process, with the router's time limit, beside the policy's other calls. */
    private async run(path: string, args: unknown[]): Promise<unknown> {
        const doc = await this.ready();
        return await doc.procCall(path, args, { timeout: this.timeout }).result;
    }
}
