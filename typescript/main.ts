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

import { StofDoc, initStof, isStofInitialized } from "@formata/stof";
import { limitrEngine, limitrNetwork } from "./limitr.js";
import { LimitrGate, waitOnOpen } from "./gate.js";
import { LimitrNetwork, LimitrNetworkChannel, LimitrNetworkInit } from "./network.js";
import { LimitrRouter, LimitrRouterInit } from "./router.js";
import { LimitrCustomer, LimitrCap, LimitrCapOptions, LimitrDecision, LimitrEntitlementSource, LimitrEstimate, LimitrEstimateOptions, LimitrObserveOptions, LimitrReserveOptions } from "./types.js";
export * from './types.js';
export * from './network.js';
export * from './router.js';


/**
 * This SDK's version. It's sent to Limitr Cloud when connecting, so Cloud can send an engine this SDK can read
 * (or refuse clearly). Matches the package version.
 */
export const LIMITR_SDK_VERSION = '0.9.5';


/**
 * What this SDK can take from Limitr Cloud, sent in hello.
 * 'policy-source': Cloud sends the policy only, and this SDK keeps the engine it ships with.
 */
const CLOUD_ACCEPTS = ['policy-source', 'meter-seq', 'router-catalog'];

/**
 * What this engine takes from Limitr Cloud: CLOUD_ACCEPTS, and 'keyring' when it has a keyring (Cloud then sends
 * its unlock keys in a 'keyring-unlock' record, only to engines that ask, and only on secret-token connections).
 */
function cloudAccepts(limitr: { hasKeyring(): boolean }): string[] {
    return limitr.hasKeyring() ? [...CLOUD_ACCEPTS, 'keyring'] : CLOUD_ACCEPTS;
}

/** Limitr Cloud's operator, from its reply to hello (only for a workspace with Limitr Network). */
interface CloudNetworkOperator { url: string; key: string; label: string; roles: string[] }

/** The name Limitr Cloud's operator goes by in a policy (policy.network.operators.limitr). */
const CLOUD_OPERATOR = 'limitr';

/** How long an operator request over the Cloud connection waits for its answer. */
const CLOUD_OPERATOR_MS = 30_000;

/** How long limitr.network() waits for Cloud's reply to hello (a server from before hello never replies). */
const CLOUD_HELLO_MS = 3000;

/** How long a meter message Cloud hasn't confirmed is added back onto a customer it sends (then Cloud's copy wins). */
const METER_PENDING_MS = 5 * 60 * 1000;
/** The most customers a customer's refs load from Cloud with it (its teams and orgs, at any depth). */
const MAX_CLOUD_REFS = 64;

/**
 * A decision map from the engine (allow/check with `detail`) as a plain object.
 */
function toDecision(res: unknown): LimitrDecision {
    const entries = res instanceof Map ? Object.fromEntries(res) : (res as Record<string, unknown>);
    return entries as unknown as LimitrDecision;
}


/**
 * A random ID (32 hex characters), for telling instances and requests apart (never for security). Uses
 * `crypto.randomUUID` where there is one; it's missing in a browser page served over plain HTTP (not a secure
 * context) and in Node before 19 without a flag, so then `crypto.getRandomValues`, then Math.random.
 */
function randomId(): string {
    const c = (globalThis as { crypto?: Crypto }).crypto;
    try {
        if (typeof c?.randomUUID === 'function') return c.randomUUID().replace(/-/g, '');
    } catch { /* not a secure context */ }
    const bytes = new Uint8Array(16);
    if (typeof c?.getRandomValues === 'function') c.getRandomValues(bytes);
    else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

/** A meter change this instance sent Cloud that a customer Cloud sends may not have yet (see rebaseCloudCustomer). */
interface PendingMeter { seq: number; entitlement: string; diff: number; overhead: number; started?: number; at: number }


/**
 * Cloud init options.
 */
export interface LimitrCloudInit {
    /** Limitr Cloud API token. */
    token: string;

    /** Policy ID - leave undefined (or "active") for continuous updates. */
    policy?: string;

    /** Alternate WebSocket address. */
    wsAddress?: string;

    /** Alternate auth ticket address. */
    ticketAddress?: string;

    /** Connect timeout (waits 5s by default). */
    connectTimeout?: number;

    /** When disconnected/failure mode, deny "allow" checks to preserve distributed state? */
    denyUnconnected?: boolean;

    /** Validate the cloud policy once loaded (recommended and on by default)? */
    validate?: boolean;

    /**
     * A keyring (`stof-keyring-1:...`, Ex. process.env.LIMITR_KEYRING): the app's provider keys, sealed to the
     * workspace's unlock keys in Limitr Cloud. Cloud sends the unlock keys over this connection and the engine opens
     * the keyring with them, so the keys are the router's (and any Http::fetch's in the policy), each for its own
     * hosts only. Revoking an unlock key in Cloud removes the keys it opened. See limitr.keyring().
     */
    keyring?: string;

    /**
     * Hosts the policy can reach over HTTP. Any public host by default (true), so capabilities can call the services
     * they list: localhost and private network addresses are refused unless listed. Pass a list to allow only those
     * hosts (Ex. ['api.limitr.dev', 'api.example.com']), or false for none.
     * Limitr.new() policies have no network access unless you call limitr.doc.allowHttp(...).
     */
    httpHosts?: string[] | boolean;

    /** How long a policy call can run before it fails, in milliseconds (null for no limit). Defaults to 5 seconds. */
    maxExecutionTime?: number | null;

    /**
     * How long to collect usage and customer updates before sending them to Limitr Cloud together, in milliseconds
     * (250 by default; 0 sends each one right away). Only used when the Cloud server supports batches. Batches are
     * sent on close() too.
     */
    batchMs?: number;
}


/**
 * An event handler: the event's name (Ex. 'meter-overage', 'router-call') and its value, its fields as a plain object
 * (Ex. `value.customer`, `value.cost`), as Python's handlers get them. `value` is typed `any` so code written for
 * 0.8, which took the event as JSON text (`JSON.parse(value as string)`), still compiles and runs: an event's
 * `toString()` gives that text. That is deprecated, and goes at 1.0.
 */
export type LimitrEventHandler = (key: string, value: any) => void | Promise<void>;


/**
 * An event's value as handlers get it: JSON text parsed into a plain object (or array), anything else as it came. An
 * object or array also gets a hidden `toString()` that gives its JSON text, so a handler written for 0.8
 * (`JSON.parse(value as string)`) keeps working (deprecated: it goes at 1.0).
 */
function eventValue(value: unknown): unknown {
    let event = value;
    let text: string | undefined;
    if (typeof value === 'string' && (value.startsWith('{') || value.startsWith('['))) {
        try {
            event = JSON.parse(value);
            text = value;
        } catch {
            return value;
        }
    }
    if (event !== null && typeof event === 'object' && (Array.isArray(event) || Object.getPrototypeOf(event) === Object.prototype)) {
        const json = text;
        Object.defineProperty(event, 'toString', { value: () => json ?? JSON.stringify(event), enumerable: false, writable: true, configurable: true });
    }
    return event;
}


/**
 * Limitr monetization policy.
 */
export class Limitr {
    /** StofDoc. */
    doc: StofDoc;

    /** Gate. */
    protected gate: LimitrGate = new LimitrGate();

    /** Deny allows if cloud connection interrupted (recommended)? */
    denyUnconnected: boolean = true;

    /**
     * How long a policy call can run before it fails, in milliseconds (null for no limit).
     * Engine calls run in-process; the limit stops a policy function that never returns
     * (Ex. a loop in a custom cost function) from blocking every call after it. Set with setMaxExecutionTime().
     */
    protected maxExecutionTime: number | null = 5000;

    /** What this Limitr Cloud server supports (its reply to hello). */
    protected cloudFeatures: Set<string> = new Set();

    /** Batching window for Cloud messages (see LimitrCloudInit.batchMs). */
    protected cloudBatchMs: number = 250;
    /** This instance, to Cloud: its numbered meter messages are confirmed per instance (Cloud 'meter-seq'). */
    readonly cloudInstance: string = randomId();
    private _meterSeq = 0;
    private _meterPending: Map<string, PendingMeter[]> = new Map();

    /** Hosts a Cloud policy can reach over HTTP (see LimitrCloudInit.httpHosts). */
    protected cloudHttpHosts: string[] | boolean = true;
    protected ws?: WebSocket;
    protected wsInit: boolean = false;
    protected wsTimeout?: ReturnType<typeof setTimeout>;
    /** The next reconnect attempt, after a failed one (cleared by close()). */
    protected wsRetryTimer?: ReturnType<typeof setTimeout>;
    /** close() was called: no more reconnects. */
    protected cloudClosed = false;

    /** Optional named event handlers for all Limitr events. */
    protected eventHandlers: Map<string, LimitrEventHandler> = new Map();

    /** Whether the policy's Http::fetch may reach any public host (allowHttp() without hosts: Cloud's default). */
    protected httpAnyHost: boolean = false;

    /** Modules loaded into this policy's document (see module()), by name, to load again into a new document. */
    protected modules: Map<string, { bytes: Uint8Array, setup?: (doc: StofDoc) => void }> = new Map();
    private _network?: LimitrNetwork;
    /** Cloud's reply to hello came (cloudFeatures), and its operator when it has one for this workspace. */
    private _cloudHello = false;
    private _cloudNetwork?: CloudNetworkOperator;
    /** Operator requests sent over the Cloud connection, waiting for their answers, by ID. */
    private _operatorRequests: Map<string, (reply: Record<string, unknown>) => void> = new Map();


    /**
     * Constructor.
     * Make sure StofDoc.initialize() has been called for Stof first.
     */
    constructor(policy: string | Record<string, unknown> | Uint8Array = 'Limitr policy: {}', format: string = 'stof') {
        if (!isStofInitialized()) {
            console.warn('Warning: Limitr created before Stof initialization. Call await initStof() or use Limitr.new() instead.');
        }
        this.doc = new StofDoc();
        this.doc.parse(limitrEngine(), 'bstf'); // the compiled engine (src/spec)
        Limitr.sealEngine(this.doc);
        this.doc.parse(policy, format);
        this.doc.sync_call('<Limitr>.load'); // root.policy becomes a Limitr (JSON, YAML, and TOML policies have no type)
        this.doc.setMaxExecutionTime(this.maxExecutionTime);
    }


    /**
     * Seal the engine's types (LimitrTypes), so a policy (or anything parsed into the document later) can't change or
     * replace the engine's functions. Policies still customize behavior the usual ways: their own objects, functions on
     * a typed object (Ex. a credit's overhead), and their own types. Fields keep changing as the engine runs.
     */
    protected static sealEngine(doc: StofDoc) {
        if (doc.get('LimitrTypes') != null) doc.seal('LimitrTypes');
    }


    /**
     * Load a module into this policy's document: Stof compiled to bstf (blobify('bstf', ..)) whose root object is
     * `name` (Ex. 'LimitrNetwork'). It's sealed like the engine, so nothing parsed later can change it, and loaded
     * once: calling again only runs `setup`. A document from Limitr Cloud gets the same modules. This is how Limitr
     * is extended (limitr.network() loads the Network module this way), and how you can add your own.
     */
    /** The router's live catalog from Limitr Cloud (a `router-catalog` record), or undefined until one comes. */
    protected _routerCatalog: unknown = undefined;

    /**
     * Give the router module in `doc` the live catalog Limitr Cloud sent, if any (LimitrRouter.set_catalog). The
     * router module's setup calls it, so a document Cloud replaces gets it too. One that doesn't check out is logged,
     * and the catalog before it stays.
     */
    applyRouterCatalog(doc: StofDoc = this.doc) {
        if (this._routerCatalog === undefined) return;
        try {
            doc.sync_call('LimitrRouter.set_catalog', this._routerCatalog);
        } catch (error) {
            console.error(`Limitr Cloud's router catalog wasn't applied: ${error}`);
        }
    }


    /** The keyring this engine opens (limitr.keyring()), its unlock keys from the app and from Limitr Cloud. */
    private _keyring?: string;
    private _keyringUnlock: string[] = [];
    private _cloudUnlock: string[] = [];
    private _keyringNames: string[] = [];
    /** Keys the keyring gave that are locked now, and why. */
    private _keyringLocked: Map<string, string> = new Map();
    /** Called after the keyring opens or closes (a router gives its own keys again, so they win). */
    private _keyringListeners: Set<(doc: StofDoc) => void> = new Set();

    /**
     * Give this engine a keyring: many keys (Ex. one per model provider) sealed into one string, `stof-keyring-1:...`,
     * with `stof keyring seal` (the stof CLI) or StofDoc.sealKeyring. Any one of the unlock keys it was sealed to opens
     * it. The keys go to the engine's document the way a router's `keys` do: the router uses a key named for a
     * provider (Ex. 'openai') for that provider, policy code uses any of them as `Keyring::secret(name)`, and each key
     * goes only to the hosts sealed in with it. Neither your code nor the policy ever reads a key.
     *
     * Pass `unlock` (Ex. process.env.LIMITR_UNLOCK) to open it now: an error if none of them opens it. Without
     * `unlock` on a Limitr Cloud engine, Cloud's unlock keys open it as they arrive, and revoking one in Cloud removes
     * the keys again (a `keyring-locked` event). Returns the keys' names (never the keys).
     */
    async keyring(keyring: string, unlock?: string | string[]): Promise<string[]> {
        if (typeof keyring !== 'string' || !keyring.startsWith('stof-keyring-')) {
            throw new Error("Limitr: not a keyring (one starts with 'stof-keyring-'; make one with `stof keyring seal`)");
        }
        const local = unlock === undefined ? [] : Array.isArray(unlock) ? unlock : [unlock];
        if (local.length === 0 && !this.ws) {
            throw new Error('Limitr: no unlock key for the keyring (pass one, or connect to Limitr Cloud with Limitr.cloud())');
        }
        const asked = this.hasKeyring();
        this._keyring = keyring;
        this._keyringUnlock = local;
        const names = await this.gate.run(async () => this.openKeyring(this.doc, local.length > 0));
        // a Cloud engine that had no keyring at hello: ask Cloud for its unlock keys now
        if (!asked && this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type: 'keyring-unlock' }));
        return names;
    }

    /** The names of the keys the keyring gave (none until it opens, and none once it's locked). */
    keyringNames(): string[] {
        return [...this._keyringNames];
    }

    /** Why the keyring's key `name` is locked (it was open, and isn't now), or undefined. */
    keyringLocked(name: string): string | undefined {
        return this._keyringLocked.get(name);
    }

    /** True once this engine has a keyring (limitr.keyring(), or Limitr.cloud's `keyring`). */
    hasKeyring(): boolean {
        return this._keyring !== undefined;
    }

    /** Remove the keyring and the keys it gave. */
    async removeKeyring() {
        this._keyring = undefined;
        this._keyringUnlock = [];
        await this.gate.run(async () => this.openKeyring(this.doc));
    }

    /** Listen for the keyring opening or closing (the router uses this). Returns a function that stops listening. */
    onKeyring(listener: (doc: StofDoc) => void): () => void {
        this._keyringListeners.add(listener);
        return () => this._keyringListeners.delete(listener);
    }

    /**
     * Open the keyring in `doc` with every unlock key there is (the app's, then Cloud's), and remove the keys it gave
     * before that it no longer gives. `strict`: throw when it doesn't open. Emits `keyring-opened` with the names
     * when it gives new ones, and `keyring-locked` with the names it lost (Ex. an unlock key revoked in Limitr Cloud).
     */
    protected openKeyring(doc: StofDoc = this.doc, strict: boolean = false): string[] {
        const before = this._keyringNames;
        const unlock = [...this._keyringUnlock, ...this._cloudUnlock];
        let names: string[] = [];
        let error: unknown;
        if (this._keyring !== undefined && unlock.length > 0) {
            try {
                names = doc.keyring(this._keyring, unlock);
            } catch (e) {
                error = e;
            }
        }
        for (const name of before) if (!names.includes(name)) doc.removeSecret(name);
        this._keyringNames = names;
        for (const listener of this._keyringListeners) {
            try {
                listener(doc);
            } catch (e) {
                console.error('Limitr: a keyring listener failed:', e);
            }
        }
        const lost = before.filter((name) => !names.includes(name));
        for (const name of names) this._keyringLocked.delete(name);
        if (this._keyring === undefined) this._keyringLocked.clear();
        if (lost.length > 0) {
            const reason = this._keyring === undefined ? 'the keyring was removed'
                : unlock.length === 0 ? 'no unlock key opens the keyring (Ex. revoked in Limitr Cloud)'
                : `${error ?? 'the keyring no longer gives them'}`;
            if (this._keyring !== undefined) for (const name of lost) this._keyringLocked.set(name, reason);
            console.warn(`Limitr: the keyring's keys are locked (${lost.join(', ')}): ${reason}`);
            this.emit('keyring-locked', { names: lost, reason });
        }
        if (names.some((name) => !before.includes(name))) {
            this.emit('keyring-opened', { names });
        }
        if (error !== undefined && strict) throw error;
        return names;
    }


    async module(name: string, bytes: Uint8Array, setup?: (doc: StofDoc) => void): Promise<void> {
        this.modules.set(name, { bytes, setup });
        await this.gate.run(() => this.loadModule(this.doc, name));
    }


    /**
     * After a policy update: run each module's setup again, since an update can bring a module's part of the policy
     * (Ex. policy.network) and the module keeps what the host adds to it (Ex. Limitr Cloud as an operator). A setup
     * that throws (Ex. an update the module finds not valid) is logged; the update stands.
     */
    protected reloadModules(doc: StofDoc) {
        for (const name of this.modules.keys()) {
            try {
                this.loadModule(doc, name);
            } catch (e) {
                console.error(`Limitr: module '${name}' after a policy update:`, e);
            }
        }
    }


    /** Load a module into a document (once), seal it, and run its setup. */
    protected loadModule(doc: StofDoc, name: string) {
        const module = this.modules.get(name);
        if (!module) return;
        if (doc.get(name) == null) {
            doc.parse(module.bytes, 'bstf');
            if (doc.get(name) == null) throw new Error(`Limitr: module '${name}' has no root object named '${name}'`);
            doc.seal(name);
        }
        module.setup?.(doc);
    }


    /**
     * Limitr Network: use other policies' services and pay for them, or offer yours, peer to peer (see
     * src/network/SPEC.md). Loads the Network module the first time (later calls return the same handle).
     *
     * The policy's identity is `secretKey`; without one a new key is made and handed to `keyStore`. The secret key
     * stays in this process: the policy signs through it and never sees it.
     */
    async network(init: LimitrNetworkInit = {}): Promise<LimitrNetwork> {
        if (this._network) return this._network;
        let secretKey = init.secretKey;
        if (!secretKey) {
            secretKey = StofDoc.generateKey();
            if (init.keyStore) await init.keyStore(secretKey);
        }
        const network = new LimitrNetwork(this, secretKey, init.channels ?? {});
        const cloud = init.cloud !== false ? await this.cloudOperator() : undefined;
        await this.module('LimitrNetwork', limitrNetwork(), (doc) => {
            network.setup(doc);
            doc.sync_call('LimitrNetwork.identity', network.publicKey, init.name ?? null);
            if (cloud) {
                // Limitr Cloud, over this engine's connection (see LimitrNetworkInit.cloud)
                const name = doc.sync_call('LimitrNetwork.host_operator', CLOUD_OPERATOR, cloud.url, cloud.key, cloud.label, cloud.roles) as string | null;
                if (name) network.addChannel(name, this.cloudOperatorChannel(cloud.url));
            }
            doc.sync_call('LimitrNetwork.load'); // types and checks policy.network (throws with the reason)
            // the policy's operators: its Http::fetch may reach them
            for (const url of doc.sync_call('LimitrNetwork.operator_urls') as string[]) this.allowNetworkHost(url, doc);
        });
        this._network = network;
        return network;
    }


    /**
     * Limitr Router: the model calls your app makes, under this policy's router (policy.router: its hooks reserve,
     * meter, and price each call; see src/router). `chat` and `stream` call a provider with nothing else installed;
     * `fetch` goes in a provider's SDK (Ex. `new Anthropic({ fetch: router.fetch })`). Loads the AI package and the
     * Router module the first time. Each router has its own defaults (customer, feature, keys); they share the policy.
     */
    async router(init: LimitrRouterInit = {}): Promise<LimitrRouter> {
        const router = new LimitrRouter(this, init);
        await router.ready();
        return router;
    }


    /** Limitr Cloud's operator for this workspace, once Cloud has replied to hello (undefined without one). */
    protected async cloudOperator(): Promise<CloudNetworkOperator | undefined> {
        if (!this.ws) return undefined;
        const start = Date.now();
        while (!this._cloudHello && Date.now() - start < CLOUD_HELLO_MS) await new Promise((r) => setTimeout(r, 50));
        return this._cloudNetwork;
    }


    /**
     * An operator channel over the Cloud connection: { type: 'network-operator', id, method, path, body }, answered by
     * Cloud with { type: 'network-operator', id, status, headers, body }. The path is the request's, under the
     * operator's URL. Messages are signed envelopes, checked by the policy with the operator's key either way.
     */
    protected cloudOperatorChannel(base: string): LimitrNetworkChannel {
        const prefix = new URL(base).pathname.replace(/\/+$/, '');
        return async (request: Request) => {
            const url = new URL(request.url);
            let path = url.pathname;
            if (prefix && (path === prefix || path.startsWith(prefix + '/'))) path = path.slice(prefix.length) || '/';
            path += url.search;
            const body = request.method === 'GET' || request.method === 'HEAD' ? '' : await request.text();
            const ws = this.ws;
            if (!ws || ws.readyState !== WebSocket.OPEN) {
                return new Response(JSON.stringify({ error: 'not connected to Limitr Cloud' }), { status: 503 });
            }
            const id = randomId();
            return await new Promise<Response>((resolve) => {
                const timer = setTimeout(() => {
                    this._operatorRequests.delete(id);
                    resolve(new Response(JSON.stringify({ error: 'Limitr Cloud didn\'t answer' }), { status: 504 }));
                }, CLOUD_OPERATOR_MS);
                this._operatorRequests.set(id, (reply) => {
                    clearTimeout(timer);
                    this._operatorRequests.delete(id);
                    const status = typeof reply.status === 'number' && reply.status >= 200 && reply.status <= 599 ? reply.status : 502;
                    const headers = new Headers();
                    if (reply.headers && typeof reply.headers === 'object') {
                        for (const [key, value] of Object.entries(reply.headers as Record<string, unknown>)) {
                            if (typeof value === 'string') headers.set(key, value);
                        }
                    }
                    resolve(new Response(typeof reply.body === 'string' ? reply.body : '', { status, headers }));
                });
                ws.send(JSON.stringify({ type: 'network-operator', id, method: request.method, path, body }));
            });
        };
    }


    /**
     * Let the policy's Http::fetch reach a URL's host (Ex. a Network provider's), on top of what's allowed. Nothing
     * changes on a Limitr Cloud instance that allows any public host. (If you called limitr.doc.allowHttp() without
     * hosts yourself, this narrows it to the hosts listed from then on: list yours with allowHttp([...]) instead.)
     */
    allowNetworkHost(url: string, doc: StofDoc = this.doc) {
        if (this.httpAnyHost) return;
        doc.allowHttp([new URL(url).host]);
    }


    /**
     * How long a policy call can run before it fails, in milliseconds (null for no limit). Defaults to 5 seconds.
     */
    setMaxExecutionTime(ms: number | null) {
        this.maxExecutionTime = ms;
        this.doc.setMaxExecutionTime(ms);
    }


    /**
     * Add an event handler by name to this Limitr policy.
     */
    addHandler(name: string, handler: LimitrEventHandler) {
        this.eventHandlers.set(name, handler);
        this.doc.lib('App', 'event_handler', (key: string, value: unknown) => this.emit(key, value));
    }


    /**
     * Send an event to every handler.
     * A handler that throws (or rejects) is logged and skipped: its error never reaches the call that
     * sent the event, which has already recorded its usage.
     */
    protected emit(key: string, value: unknown) {
        if (this.eventHandlers.size === 0) return;
        const event = eventValue(value);
        for (const [name, handler] of this.eventHandlers) {
            const failed = (error: unknown) => console.error(`Limitr: event handler '${name}' failed on '${key}':`, error);
            try {
                const result = handler(key, event);
                if (result instanceof Promise) result.catch(failed);
            } catch (error) {
                failed(error);
            }
        }
    }


    /**
     * Remove an event handler by name.
     */
    removeHandler(name: string): boolean {
        return this.eventHandlers.delete(name);
    }


    /**
     * Clear event handlers.
     */
    clearHandlers() {
        this.eventHandlers = new Map();
    }


    /**
     * Async constructor that ensures Stof wasm initialization.
     */
    static async new(policy: string | Record<string, unknown> | Uint8Array = 'Limitr policy: {}', format: string = 'stof', validate: boolean = true): Promise<Limitr> {
        await initStof();
        const limitr = new Limitr(policy, format);
        if (validate) {
            const [valid, error] = await limitr.valid();
            if (!valid) throw new Error(error);
        }
        return limitr;
    }


    /**
     * Call a specific Stof function in this doc by path/name through the gate.
     * For complex use-cases, create your own StofDoc.
     */
    async docCall(path: string, ...args: unknown[]): Promise<unknown> {
        return await this.gate.run(() => this.doc.call(path, ...args));
    }


    /**
     * Is this policy valid?
     * @returns Whether this policy is valid and if not, what the current error is as a string.
     */
    async valid(): Promise<[boolean, string]> {
        const valid = await this.gate.run(() => this.doc.call('policy.valid')) as boolean;
        if (valid) return [true, ''];
        const error = this.doc.get('<LimitrValidation>.error_message') as string;
        return [false, error];
    }


    /**
     * Difference between this policy and another.
     * This policy is treated as the schema for the diff operation.
     */
    async difference(other: Limitr, symmetric: boolean = false): Promise<Record<string, unknown>> {
        const bstf = await other.docCall('policy.policy_bstf') as Uint8Array;
        const json = await this.gate.run(() => this.doc.call('policy.difference_bstf', bstf, symmetric)) as string;
        return JSON.parse(json);
    }


    /**
     * Limitr version string.
     */
    async version(): Promise<string> {
        const ver = await this.doc.get('<root.Limitr>.version') as string | null;
        return ver ?? 'unknown';
    }


    /*****************************************************************************
     * Plans API.
     *****************************************************************************/

    /**
     * Get a plan record by ID (plan ID or customer ID).
     */
    async plan(id: string, def: boolean = true): Promise<Record<string, unknown> | undefined> {
        const planNode = await this.gate.run(() => this.doc.sync_call('policy.plan', id, def));
        if (typeof planNode === 'string') return this.doc.record(planNode);
        return undefined;
    }


    /**
     * The default plan for a customer type ('user' when not given), if any: the first default plan whose `types` name
     * it, else the first default plan for every type.
     */
    async defaultPlan(type: string = 'user'): Promise<Record<string, unknown> | undefined> {
        const planNode = await this.gate.run(() => this.doc.sync_call('policy.default_plan', type));
        if (typeof planNode === 'string') return this.doc.record(planNode);
        return undefined;
    }
    
    
    /**
     * Set a plan on this policy by name/ID.
     * Returns a node ID to the resulting Plan.
     */
    async setPlan(id: string, planStof: string): Promise<string | null> {
        return await this.gate.run(() => this.doc.call('policy.set_plan', id, planStof)) as string | null;
    }


    /**
     * Delete a plan by ID.
     */
    async deletePlan(id: string): Promise<boolean> {
        return await this.gate.run(() => this.doc.call('policy.delete_plan', id)) as boolean;
    }


    /**
     * Plan period string.
     */
    async planPeriod(id: string): Promise<'yearly' | 'monthly' | 'weekly' | 'daily' | null> {
        return await this.gate.run(() => this.doc.call('policy.plan_period', id)) as 'yearly' | 'monthly' | 'weekly' | 'daily' | null;
    }


    /**
     * Plan trial period in milliseconds (if any).
     */
    async planTrialPeriod(id: string): Promise<number | null> {
        return await this.gate.run(() => this.doc.call('policy.plan_trial_period', id)) as number | null;
    }


    /**
     * Plan subscription entitlement name.
     */
    async planSubEntitlementName(id: string): Promise<string | null> {
        return await this.gate.run(() => this.doc.call('policy.plan_sub_entitlement_name', id)) as string | null;
    }


    /*****************************************************************************
     * Credits API.
     *****************************************************************************/
    
    /**
     * Get a credit record by ID/type.
     */
    async credit(id: string): Promise<Record<string, unknown> | undefined> {
        const node = await this.gate.run(() => this.doc.sync_call('policy.credit', id));
        if (typeof node === 'string') return this.doc.record(node);
        return undefined;
    }


    /**
     * Get a credit record for a specific entitlement.
     * ID can be a plan ID or a customer ID.
     */
    async creditFor(id: string, entitlement: string): Promise<Record<string, unknown> | undefined> {
        const node = await this.gate.run(() => this.doc.sync_call('policy.credit_for', id, entitlement));
        if (typeof node === 'string') return this.doc.record(node);
        return undefined;
    }


    /**
     * Credit exchange.
     * Convert some of one credit to another (if possible).
     */
    async creditExchange(inCredit: string, outCredit: string = 'rune', value: number = 1): Promise<number | null> {
        return await this.gate.run(() => this.doc.call('policy.credit_exchange', inCredit, outCredit, value)) as number | null;
    }


    /**
     * An exchange pair: one `name` is worth `value` of `currency`. Undefined if there's no pair for `name`.
     */
    async exchangePair(name: string): Promise<{ value: number, currency: string } | undefined> {
        const node = await this.gate.run(() => this.doc.call('policy.exchange.get_pair', name));
        if (typeof node !== 'string') return undefined;
        const pair = this.doc.record(node) as { value: number, currency: string } | undefined;
        return pair ? { value: pair.value, currency: pair.currency } : undefined;
    }


    /**
     * Set an exchange pair: one `name` is worth `value` of `currency` (a credit, a currency, or 'rune').
     * Adds or replaces the pair, so rates can follow a provider or a currency feed. A pair on a priced credit
     * replaces its price everywhere. False (nothing changed) for 'rune', a negative value, or a pair that
     * doesn't reach runes. Sends `exchange-pair-set` (name, value, currency, and the previous_value and
     * previous_currency, null for a new pair) unless `event` is false.
     *
     * ```ts
     * await limitr.setExchangePair('euro', 1.16, 'usd');
     * await limitr.setExchangePair('sonnet_output', 0.015, 'ai_credit');
     * ```
     */
    async setExchangePair(name: string, value: number, currency: string = 'rune', event: boolean = true): Promise<boolean> {
        return await this.gate.run(() => this.doc.call('policy.set_exchange_pair', name, value, currency, event)) as boolean;
    }


    /**
     * Remove an exchange pair ('rune' and 'usd' stay). A priced credit goes back to its own price.
     * Sends `exchange-pair-removed` (name, and the value and currency it had) unless `event` is false.
     */
    async removeExchangePair(name: string, event: boolean = true): Promise<boolean> {
        return await this.gate.run(() => this.doc.call('policy.remove_exchange_pair', name, event)) as boolean;
    }


    /*****************************************************************************
     * Customers API.
     *****************************************************************************/

    /**
     * Get a customer record by ID (or alternative IDs).
     * Modify plan, ids, refs, type, label, metadata, then call setCustomer.
     *
     * Note: use API below for meters (allow), overrides, and grants for eventing.
     * You can use this object for customer state UI also.
     */
    async customer(id: string): Promise<LimitrCustomer | undefined> {
        const subNode = await this.gate.run(() => this.doc.sync_call('policy.customer', id));
        if (typeof subNode === 'string') return this.doc.record(subNode) as unknown as LimitrCustomer;
        return undefined;
    }


    /**
     * Get a customer metadata object (if any).
     */
    async customerMetadata(id: string): Promise<Record<string, unknown> | undefined> {
        const metaNode = await this.gate.run(() => this.doc.sync_call('policy.customer_metadata', id));
        if (typeof metaNode === 'string') return this.doc.record(metaNode);
        return undefined;
    }


    /**
     * Get all customers as a single record.
     * Customers contain all state information, so this is all that is required to save/load.
     */
    async customers(): Promise<Record<string, unknown> | undefined> {
        const node = await this.gate.run(() => this.doc.sync_call('<Limitr>.load'));
        if (typeof node === 'string') {
            const subs = this.doc.get('customers', node);
            if (typeof subs === 'string') return this.doc.record(subs);
        }
        return undefined;
    }


    /**
     * Get the customer reference IDs for a customer.
     */
    async customerRefs(id: string): Promise<string[] | null> {
        return await this.gate.run(() => this.doc.sync_call('policy.customer_refs', id)) as string[] | null;
    }


    /**
     * Set/change a customer's plan by plan ID.
     * Returns true if the plan has changed (and emits customer-set & customer-plan-changed events).
     */
    async setCustomerPlan(id: string, plan: string, overwrite_meters: boolean = true): Promise<boolean> {
        return await this.gate.run(() => this.doc.call('policy.set_customer_plan', id, plan, overwrite_meters)) as boolean;
    }


    /**
     * Set a customer's billing period, which 'period' reset schedules follow: meters, grants, and caps with
     * `reset_sch: 'period'` reset when the next period starts. `end` is optional (one plan period after `start`);
     * no dates goes back to the plan's calendar period (Ex. the 1st of the month). Limitr Cloud sets it from the
     * customer's ledger; without Cloud, set it from your subscription (Ex. Stripe's current_period_start and _end).
     * Returns false when the customer doesn't exist or `end` isn't after `start`.
     */
    async setCustomerPeriod(id: string, start: number | Date | null, end: number | Date | null = null, event: boolean = true): Promise<boolean> {
        const ms = (d: number | Date | null) => d instanceof Date ? d.getTime() : d;
        return await this.gate.run(() => this.doc.call('policy.set_customer_period', id, ms(start), ms(end), event)) as boolean;
    }


    /**
     * Set when a customer's access ends (Ex. a trial or temporary access): from then on it has no entitlements, so
     * allow() and check() refuse. Its meters, grants, and caps are kept, so its usage can still be read or billed,
     * and a later time (or null, never) gives its access back. Returns false when the customer doesn't exist.
     */
    async setCustomerExpires(id: string, expires: number | Date | null, event: boolean = true): Promise<boolean> {
        const ms = expires instanceof Date ? expires.getTime() : expires;
        return await this.gate.run(() => this.doc.call('policy.set_customer_expires', id, ms, event)) as boolean;
    }


    /**
     * Ensure this customer has the included plan topups created as grants.
     * Also ensure this customer doesn't have included topups that are no longer applicable given their plan.
     */
    async ensureCustomerIncludedTopups(id: string, event: boolean = true) {
        await this.gate.run(() => this.doc.call('policy.ensure_included_topups', id, event));
    }


    /**
     * Ensure customer "subscription" credit quantity.
     * Will increment the plan subscription entitlement if found and the current meter is less than 1.
     * If there's a trial period, the allow call will not happen until the trial is over.
     *
     * Note: not called automatically - not all customers are responsible for a plan price.
     * Make sure to set up a plan "subscription" entitlement and credit (typically flat rate that does not reset with a soft limit of 0).
     */
    async ensureCustomerPlanQuantity(id: string): Promise<boolean> {
        return await this.gate.run(() => this.doc.call('policy.ensure_plan_subscription', id)) as boolean | null ?? false;
    }


    /**
     * Ensure that a customer exists, creating one if necessary.
     * This takes the cloud into consideration as well.
     * Returns true if a new customer was created. False if it already existed, or if it couldn't be created
     * (no plan resolves for it, or the ID contains a period).
     */
    async ensureCustomer(id: string, plan: string = '', type: string = 'user', label: string = 'User', refs: string[] | null = null, alts: string[] | null = null, metadata: string | Record<string, unknown> | null = null): Promise<boolean> {
        const existing = await this.gate.run(() => this.doc.sync_call('policy.customer', id));
        if (existing) return false;
        if (this.ws) {
            switch (this.ws.readyState) {
                case WebSocket.OPEN: {
                    if (await this.addCloudCustomer(id)) return false;
                    break;
                }
                case WebSocket.CONNECTING: {
                    await waitOnOpen(this.ws);
                    if (await this.addCloudCustomer(id)) return false;
                    break;
                }
                case WebSocket.CLOSING:
                case WebSocket.CLOSED: {
                    if (this.denyUnconnected) return false;
                    break;
                }
            }
        }
        // a new customer's plan comes from its refs when it has none: load them from Cloud first
        if (refs?.length && this.ws?.readyState === WebSocket.OPEN) {
            for (const ref of refs) if (ref && ref !== id) await this.addCloudCustomer(ref);
        }
        let meta: string | null = null;
        if (typeof metadata === 'string') meta = metadata;
        else if (metadata) meta = JSON.stringify(metadata);
        const node = await this.gate.run(() => this.doc.call('policy.create_customer', id, plan, type, label, refs, alts, meta));
        return typeof node === 'string';
    }

    
    /**
     * Create a new customer and add to this policy.
     * Use a unique ID - can always add additional unique IDs with alts (Ex. Stripe customer ID, API key, etc.).
     * IDs and alt IDs can't contain a period (Ex. an email): replace it with your own placeholder, or keep the email in metadata.
     * Returns undefined when the customer couldn't be created.
     * Note: prefer ensureCustomer API in case this customer already exists.
     */
    async createCustomer(id: string, plan: string = '', type: string = 'user', label: string = 'User', refs: string[] | null = null, alts: string[] | null = null, metadata: string | Record<string, unknown> | null = null): Promise<LimitrCustomer | undefined> {
        let meta: string | null = null;
        if (typeof metadata === 'string') meta = metadata;
        else if (metadata) meta = JSON.stringify(metadata);
        const node = await this.gate.run(() => this.doc.call('policy.create_customer', id, plan, type, label, refs, alts, meta)) as string;
        if (typeof node === 'string') return this.doc.record(node) as unknown as LimitrCustomer;
        return undefined;
    }


    /**
     * Ensure that a customer exists, creating one by record if necessary.
     * This takes the cloud into consideration as well.
     * Returns true if a new customer was created.
     */
    async ensureSetCustomer(customer: string | Record<string, unknown> | LimitrCustomer, event: boolean = true): Promise<boolean> {
        const record = typeof customer === 'string' ? JSON.parse(customer) : customer;
        const id = record.id as string;
        if (!id) throw new Error('Ensure setting a customer expects a customer record with an ID');

        const existing = await this.gate.run(() => this.doc.sync_call('policy.customer', id));
        if (existing) return false;
        if (this.ws) {
            switch (this.ws.readyState) {
                case WebSocket.OPEN: {
                    if (await this.addCloudCustomer(id)) return false;
                    break;
                }
                case WebSocket.CONNECTING: {
                    await waitOnOpen(this.ws);
                    if (await this.addCloudCustomer(id)) return false;
                    break;
                }
                case WebSocket.CLOSING:
                case WebSocket.CLOSED: {
                    if (this.denyUnconnected) return false;
                    break;
                }
            }
        }
        const res = await this.gate.run(() => this.doc.call('policy.set_customer', JSON.stringify(record), event)) as string | null;
        return !!res;
    }


    /**
     * Set a customer on this policy by ID.
     * Returns a node ID to the resulting Customer.
     */
    async setCustomer(customer: string | Record<string, unknown> | LimitrCustomer, event: boolean = true): Promise<string | null> {
        const customerStof = typeof customer === 'string' ? customer : JSON.stringify(customer);
        return await this.gate.run(() => this.doc.call('policy.set_customer', customerStof, event)) as string | null;
    }


    /**
     * Load many customers as records.
     * This is all that is required for save/load since customers contain all state information.
     */
    async loadCustomers(customers: Record<string, unknown> | LimitrCustomer[]) {
        let subs: LimitrCustomer[] = [];
        if (!Array.isArray(customers)) {
            for (const [k, v] of Object.entries(customers)) {
                const val = v as LimitrCustomer;
                val.id = val.id ?? k;   // a record's own ID, else its key
                subs.push(val);
            }
        } else {
            subs = customers;
        }
        const handles: Promise<string | null>[] = [];
        for (const sub of subs) {
            const id = sub.id;
            if (typeof id === 'string') {
                handles.push(this.setCustomer(JSON.stringify(sub)));
            }
        }
        await Promise.allSettled(handles);
    }


    /**
     * Remove a customer by ID.
     * If a cloud customer, they will not be removed from the cloud.
     */
    async removeCustomer(id: string): Promise<boolean> {
        return await this.gate.run(() => this.doc.call('policy.delete_customer', id)) as boolean;
    }


    /**
     * Add an alternative customer ID to an existing customer.
     */
    async addAltID(existing: string, alt: string, event: boolean = true): Promise<boolean> {
        return await this.gate.run(() => this.doc.call('policy.set_alt_customer_id', existing, alt, event)) as boolean;
    }


    /**
     * Remove an alternative customer ID from an existing customer.
     */
    async removeAltID(alt: string, event: boolean = true): Promise<boolean> {
        return await this.gate.run(() => this.doc.call('policy.delete_alt_customer_id', alt, event)) as boolean;
    }


    /**
     * Create a new customer override (limit).
     * Overrides are specific to customers, and they override the limit defined on a specific entitlement for that customer.
     *
     * If the customer already has an override for this entitlement, it will be replaced.
     */
    async createCustomerOverride(id: string, entitlement: string, value?: string | number, expires_on?: number, credit?: string, mode?: string, increment?: number | string, resets?: boolean, reset_inc?: number | string, reset_sch?: string): Promise<string | null> {
        return await this.gate.run(() => this.doc.call('policy.create_customer_override', id, entitlement, expires_on ?? null, credit ?? null, mode ?? null, value ?? null, increment ?? null, resets ?? null, reset_inc ?? null, reset_sch ?? null)) as string | null;
    }


    /**
     * Remove a customer override (limit).
     */
    async removeCustomerOverride(id: string, entitlement: string): Promise<boolean> {
        return await this.gate.run(() => this.doc.call('policy.remove_customer_override', id, entitlement)) as boolean;
    }


    /**
     * Give a customer an entitlement, whatever its plan says (Ex. SSO for one customer on the free plan, or
     * keeping a feature through a downgrade). It must already exist in a plan: the definition comes from
     * `plan`, or from the closest plan that has it. Limit overrides still apply on top. Customers on this
     * customer's plan through refs (Ex. an org's users) get it too. `expiresOn` (ms) ends it.
     * False if no plan has the entitlement.
     */
    async giveEntitlement(customer: string, entitlement: string, plan?: string, expiresOn?: number): Promise<boolean> {
        return await this.gate.run(() => this.doc.call('policy.give_entitlement', customer, entitlement, plan ?? null, expiresOn ?? null)) as boolean;
    }


    /**
     * Take an entitlement away from a customer, even though its plan (or a give) has it. Meters and overrides
     * are kept, so restoring picks up where it left off. `expiresOn` (ms) ends it.
     */
    async takeEntitlement(customer: string, entitlement: string, expiresOn?: number): Promise<boolean> {
        return await this.gate.run(() => this.doc.call('policy.take_entitlement', customer, entitlement, expiresOn ?? null)) as boolean;
    }


    /**
     * Undo a give or take: the customer's plan decides again. False when there was neither.
     */
    async restoreEntitlement(customer: string, entitlement: string): Promise<boolean> {
        return await this.gate.run(() => this.doc.call('policy.restore_entitlement', customer, entitlement)) as boolean;
    }


    /**
     * Set the policy's rules that apply to a customer, by name, replacing the ones it had (an empty list clears
     * them). A rule's gives, takes, limits, and caps then apply after the customer's own changes and before its
     * plan. On Limitr Cloud, contracts set these. False when the customer doesn't exist.
     */
    async setCustomerRules(customer: string, rules: string[], event: boolean = true): Promise<boolean> {
        return await this.gate.run(() => this.doc.call('policy.set_customer_rules', customer, rules, event)) as boolean;
    }


    /**
     * Apply one of the policy's rules to a customer, beside the ones it has. It ends at `expiresOn` (ms), else after
     * the rule's `duration`, else when it's removed. `reason` is kept on the customer (`rule_state`) and its events.
     * On a rule the customer has, this sets a new end time and reason. False when either doesn't exist.
     */
    async applyCustomerRule(customer: string, rule: string, expiresOn?: number, reason?: string, event: boolean = true): Promise<boolean> {
        return await this.gate.run(() => this.doc.call('policy.apply_customer_rule', customer, rule, expiresOn ?? null, reason ?? null, event)) as boolean;
    }


    /**
     * Remove one rule from a customer, before its end time or with none. False when it doesn't have the rule.
     */
    async removeCustomerRule(customer: string, rule: string, event: boolean = true): Promise<boolean> {
        return await this.gate.run(() => this.doc.call('policy.remove_customer_rule', customer, rule, event)) as boolean;
    }


    /**
     * Where a customer's entitlement comes from: their own change, a rule, their plan, or a customer they refer
     * to, and whose meter it is. Null when there's no such customer.
     */
    async entitlementSource(customer: string, entitlement: string): Promise<LimitrEntitlementSource | null> {
        const out = await this.gate.run(() => this.doc.call('policy.entitlement_source', customer, entitlement)) as Map<string, unknown> | null;
        if (!out) return null;
        return { access: String(out.get('access') ?? ''), limit: (out.get('limit') as string | null) ?? null, customer: String(out.get('customer') ?? customer) };
    }


    /**
     * Apply a plan topup to a customer.
     * Creates a credit grant from a topup (by name) if found on this customer's plan.
     */
    async applyCustomerTopup(id: string, topup: string): Promise<boolean> {
        // On Limitr Cloud (when the server supports it), Cloud charges for the topup first and then grants it: the
        // grant arrives with the customer's update, and this resolves once it's here (false if the charge failed).
        if (this.ws && this.cloudFeatures.has('topup-purchase')) return await this.purchaseCloudTopup(id, topup);
        return await this.gate.run(() => this.doc.call('policy.apply_customer_topup', id, topup)) as boolean;
    }


    /** Topup purchases waiting on Limitr Cloud, by request ID. */
    private _topupRequests: Map<string, (ok: boolean) => void> = new Map();

    private async purchaseCloudTopup(id: string, topup: string, timeoutMs: number = 30000): Promise<boolean> {
        const request = randomId();
        const result = new Promise<boolean>((resolve) => {
            const timer = setTimeout(() => {
                this._topupRequests.delete(request);
                resolve(false);
            }, timeoutMs);
            this._topupRequests.set(request, (ok: boolean) => {
                clearTimeout(timer);
                this._topupRequests.delete(request);
                resolve(ok);
            });
        });
        await this.wsSendNow(JSON.stringify({ type: 'purchase-topup', request, id, topup }));
        return await result;
    }


    /**
     * Remaining credit for a customer (credit grants only).
     * For remaining entitlement (optionally including credit grants), use "remaining" instead.
     */
    async remainingCredit(id: string, credit: string): Promise<number | null> {
        return await this.gate.run(() => this.doc.call('policy.credit_remaining', id, credit)) as number | null;
    }


    /*****************************************************************************
     * Customer Spend Caps.
     *****************************************************************************/

    /**
     * Add a standing spend cap to a customer.
     *
     * A spend cap is an independent ceiling on consumption - it never grants extra
     * room, it only restricts. Multiple caps (standing and call-scoped) can apply to
     * the same call; ALL applicable caps must have room for the call to be allowed.
     *
     * See LimitrCapOptions for the full set of options and their defaults - notably:
     * - "credit" defaults to 'rune' (Limitr's USD-pegged base currency), giving a
     *   USD-wide umbrella cap applying to spend on any entitlement convertible to
     *   rune - the common "cap this customer/pipeline at $N total" case.
     * - "exchangeable" is inferred from "credit" when omitted - 'rune' implies true
     *   (umbrella), a specific named credit implies false (watch just that credit).
     * - "ignore_grants", "overage_only", and "observe_only" each narrow or relax what
     *   counts against the cap - see LimitrCapOptions for what each means; they
     *   compose (e.g. ignore_grants + overage_only together tracks only genuinely
     *   out-of-pocket spend beyond the plan's included amount).
     * - "follow_decrements" opts a cap into moving back down on a decrement (e.g. an
     *   end-of-month billing correction) - off by default, since most caps should
     *   track cumulative spend as a one-way ratchet.
     * - "hard_trailing" lets the call that crosses the ceiling through (the cap was under
     *   before it) and blocks every call after - for costs only known after the call.
     * - "shared" applies the cap to every customer referencing this one (directly or through
     *   a ref chain), e.g. an org-wide USD budget; "shared_with" limits it to caller types.
     *
     * Returns the created Cap, or null if a cap with options.cap_id already exists on
     * the customer (reset or remove it first) or options.credit doesn't resolve to a
     * known credit.
     */
    async addCustomerCap(id: string, value: number | string, options: LimitrCapOptions = {}): Promise<LimitrCap | null> {
        const capNode = await this.gate.run(() => this.doc.call(
            'policy.add_customer_cap',
            id, value, options.cap_id ?? '', options.credit ?? 'rune',
            options.exchangeable ?? null, options.ignore_grants ?? false, options.overage_only ?? false,
            options.observe_only ?? false, options.overhead_cost ?? false, options.follow_decrements ?? false, options.scope ?? null,
            options.resets ?? false, options.reset_inc ?? null, options.reset_sch ?? null, options.expires_on ?? null,
            options.send_events ?? true, options.hard_trailing ?? false,
            options.shared ?? false, options.shared_with ?? null
        ));
        if (typeof capNode === 'string') return this.doc.record(capNode) as unknown as LimitrCap;
        return null;
    }


    /**
     * Look up a customer's standing spend cap by id.
     * Returns the Cap, or undefined if not present.
     */
    async customerCap(id: string, cap_id: string): Promise<LimitrCap | undefined> {
        const capNode = await this.gate.run(() => this.doc.sync_call('policy.customer_cap', id, cap_id));
        if (typeof capNode === 'string') return this.doc.record(capNode) as unknown as LimitrCap;
        return undefined;
    }


    /**
     * Reset a customer's spend cap consumption back to zero without removing the cap
     * or changing its ceiling/credit/scope/schedule. Also restarts its reset-period clock.
     * Returns false if no cap with this id exists on the customer.
     */
    async resetCustomerCap(id: string, cap_id: string, event: boolean = true): Promise<boolean> {
        return await this.gate.run(() => this.doc.call('policy.reset_customer_cap', id, cap_id, event)) as boolean;
    }


    /**
     * Remove a standing spend cap from a customer entirely - it no longer applies to
     * any future calls. Distinct from resetCustomerCap, which keeps the cap active.
     * Returns false if no cap with this id exists on the customer.
     */
    async removeCustomerCap(id: string, cap_id: string, event: boolean = true): Promise<boolean> {
        return await this.gate.run(() => this.doc.call('policy.remove_customer_cap', id, cap_id, event)) as boolean;
    }


    /*****************************************************************************
     * Margin measurement helpers (temporary, observe-only spend caps).
     *****************************************************************************/
    
    /**
     * Start margin measurement.
     * Adds 2 observe-only spend caps (charged & overhead costs).
     *
     * Note: for the 'charged' measurement, overage_only and ignore_grants default to true.
     * This is to reflect what the customer actually pays for (typically), as defined limits
     * are typically included in plans, and grants are, too, or have already been paid for.
     * 
     * Overhead exists regardless of overage, etc. so this is not true for the 'costs' measurement.
     *
     * The internal base currency `rune` is by default set to equal $1 USD. If supporting multiple
     * currencies, use the exchange table and pass your desired currency in as `credit`.
     */
    async startMarginMeasurement(customerId: string, capId: string,
        overage_only: boolean = true, ignore_grants: boolean = true,
        credit: string = 'rune', exchangeable: boolean = true) {
        await this.addCustomerCap(customerId, 0, {
            cap_id: capId,
            credit,
            exchangeable,
            observe_only: true,
            overage_only,
            ignore_grants,
            send_events: false,
        });
        await this.addCustomerCap(customerId, 0, {
            cap_id: capId + '_costs',
            credit,
            exchangeable,
            overhead_cost: true,
            observe_only: true,
            send_events: false,
        });
    }


    /**
     * Capture margin measurement.
     */
    async captureMarginMeasurement(customerId: string, capId: string, stop: boolean = true): Promise<Record<string, unknown> | null> {
        const charged = await this.customerCap(customerId, capId);
        const costs = await this.customerCap(customerId, capId + '_costs');
        let res: Record<string, unknown> | null = null;

        if (charged && costs) {
            const chargedUsd = charged.meter_value;
            const costsUsd = costs.meter_value;
            const margin = chargedUsd > 0 ? (chargedUsd - costsUsd)/chargedUsd : 0;
            res = {
                charged: Math.round(chargedUsd * 100) / 100,
                costs: Math.round(costsUsd * 100) / 100,
                rawMargin: margin,
                margin: Math.round(margin * 10000) / 100,
                chargedCap: charged,
                costsCap: costs,
            };
        }

        if (stop) {
            await this.removeCustomerCap(customerId, capId, false);
            await this.removeCustomerCap(customerId, capId + '_costs');
        }
        return res;
    }


    /*****************************************************************************
     * Margin snapshots.
     *****************************************************************************/
    
    /**
     * Customer local margin snapshot.
     */
    async customerMarginSnapshot(customerId: string): Promise<Map<string, unknown> | null> {
        return await this.gate.run(() => this.doc.call('policy.customer_local_margin_breakdown', customerId)) as Map<string, unknown> | null;
    }


    /**
     * Local margin snapshot.
     */
    async marginSnapshot(plan: string, entitlements: Map<string, unknown>): Promise<Map<string, unknown> | null> {
        return await this.gate.run(() => this.doc.call('policy.local_margin_breakdown', plan, entitlements)) as Map<string, unknown> | null;
    }


    /*****************************************************************************
     * Notifications.
     *****************************************************************************/
    
    /**
     * Set notifications.
     */
    async setNotifications(contents: string | Uint8Array, format: string = 'stof') {
        await this.gate.run(() => this.doc.call('policy.set_notifications', contents, format));
    }


    /*****************************************************************************
     * Capabilities.
     *****************************************************************************/
    
    /**
     * Capability by name.
     */
    async capability(name: string): Promise<Record<string, unknown> | undefined> {
        const capNode = await this.gate.run(() => this.doc.sync_call('policy.capability', name));
        if (typeof capNode === 'string') return this.doc.record(capNode);
        return undefined;
    }


    /**
     * Set capabilities.
     */
    async setCapabilities(contents: string | Uint8Array, format: string = 'stof') {
        await this.gate.run(() => this.doc.sync_call('policy.set_capabilities', contents, format));
    }


    /**
     * Run a capability and return its result: text, a number, a list, or an object as a plain record.
     * Null when the capability doesn't exist or the customer can't use it.
     */
    async runCapability(name: string, args: Record<string, unknown> = {}, customerId?: string): Promise<unknown> {
        const json = await this.gate.run(() => this.doc.call('policy.run_capability_json', name, new Map(Object.entries(args)), customerId ?? null)) as string | null;
        return json ? JSON.parse(json).result ?? null : null;
    }


    /**
     * Claude tools from capabilities, optionally for a specific customer.
     */
    async claudeTools(customerId?: string): Promise<Record<string, unknown>[]> {
        const json = await this.gate.run(() => this.doc.call('policy.claude_tools', customerId ?? null)) as string | null;
        if (json) {
            const obj = JSON.parse(json);
            return obj.tools ?? [];
        }
        return [];
    }


    /**
     * Claude tool use.
     * Takes a tool_use object and returns a tool_result object if matching capability found.
     */
    async claudeToolUse(toolUse: any, customerId?: string): Promise<Record<string, unknown> | null> {
        const toolUseJson = typeof toolUse === 'string' ? toolUse : JSON.stringify(toolUse);
        const json = await this.gate.run(() => this.doc.call('policy.claude_tool_use', toolUseJson, customerId ?? null)) as string | null;
        return json ? JSON.parse(json) : null;
    }


    /*****************************************************************************
     * Entitlements API.
     *****************************************************************************/

    /**
     * Get an entitlement record with a plan ID or customer ID and an entitlement name.
     */
    async entitlement(id: string, entitlement: string): Promise<Record<string, unknown> | undefined> {
        const node = await this.gate.run(() => this.doc.sync_call('policy.entitlement', id, entitlement));
        if (typeof node === 'string') return this.doc.record(node);
        return undefined;
    }


    /**
     * Get the limit value for a metered entitlement.
     * ID can be a customer ID or a plan ID (to get the specific entitlement from a plan).
     * Will always be in the units of the credit associated with this entitlement (ex. limit.value = '2GB', credit.stof_units = 'MB', limit = 2000).
     */
    async limit(id: string, entitlement: string, grants: boolean = true): Promise<number | null> {
        return await this.gate.run(() => this.doc.sync_call('policy.limit', id, entitlement, grants)) as number | null;
    }


    /**
     * Get a customer's or plan's limit object.
     * Could be overridden for a customer, so potentially different from the above entitlement's limit.
     */
    async limitObject(id: string, entitlement: string): Promise<Record<string, unknown> | undefined> {
        const node = await this.gate.run(() => this.doc.sync_call('policy.limit_obj', id, entitlement));
        if (typeof node === 'string') return this.doc.record(node);
        return undefined;
    }


    /**
     * Get a customer's meter object for an entitlement.
     * Resolves to a shared meter for the entitlement scope if defined and different from the customer type.
     */
    async meterObject(id: string, entitlement: string): Promise<Record<string, unknown> | undefined> {
        const node = await this.gate.run(() => this.doc.sync_call('policy.meter_obj', id, entitlement));
        if (typeof node === 'string') return this.doc.record(node);
        return undefined;
    }


    /**
     * Get the remaining balance for a customer's entitlement (limit - current (metered) value).
     * Will always be in the units of the credit associated with this entitlement.
     */
    async remaining(customer: string, entitlement: string, percent: boolean = false, grants: boolean = true): Promise<number | null> {
        if (!await this.cloudPreCheckContinue(customer)) return null;
        return await this.gate.run(() => this.doc.sync_call('policy.remaining', customer, entitlement, percent, grants)) as number | null;
    }


    /**
     * Get the immediately available allowance for a customer entitlement.
     * When a governor is configured, returns the minimum of the current governor
     * token balance and the remaining period balance.
     * Falls back to remaining() if no governor is configured.
     */
    async allowance(customer: string, entitlement: string, grants: boolean = true): Promise<number | null> {
        if (!await this.cloudPreCheckContinue(customer)) return null;
        return await this.gate.run(() => this.doc.sync_call('policy.allowance', customer, entitlement, grants)) as number | null;
    }


    /**
     * Estimated time until a customer exhausts their entitlement at the current rate of consumption.
     * Returns a future ms timestamp, or null if there is no consumption history or the rate is zero.
     * Meaningful after at least two allow() calls have been made.
     */
    async projectedExhaustion(customer: string, entitlement: string, smoothed: boolean = false, grants: boolean = true): Promise<number | null> {
        if (!await this.cloudPreCheckContinue(customer)) return null;
        return await this.gate.run(() => this.doc.sync_call('policy.projected_exhaustion', customer, entitlement, smoothed, grants)) as number | null;
    }


    /**
     * Current instantaneous consumption rate for a customer entitlement (units per ms).
     * Returns 0 if fewer than two allow() calls have been made.
     * Derived from the last two entries in the meter's ring buffer.
     */
    async rate(customer: string, entitlement: string): Promise<number> {
        return await this.gate.run(() => this.doc.sync_call('policy.rate', customer, entitlement)) as number ?? 0;
    }


    /**
     * Rate of change between the two most recent consumption intervals (units per ms²).
     * Positive means consumption is accelerating, negative means decelerating.
     * Returns 0 if fewer than three allow() calls have been made.
     */
    async acceleration(customer: string, entitlement: string): Promise<number> {
        return await this.gate.run(() => this.doc.sync_call('policy.acceleration', customer, entitlement)) as number ?? 0;
    }


    /**
     * Get the current meter value for a customer's entitlement.
     * Will always be in the units of the credit associated with this entitlement.
     */
    async value(customer: string, entitlement: string, percent: boolean = false, grants: boolean = true): Promise<number | null> {
        if (!await this.cloudPreCheckContinue(customer)) return null;
        return await this.gate.run(() => this.doc.sync_call('policy.value', customer, entitlement, percent, grants)) as number | null;
    }


    /**
     * Get the cost for a standard increment on an entitlement (if set on its limit).
     */
    async cost(id: string, entitlement: string): Promise<number | null> {
        return await this.gate.run(() => this.doc.sync_call('policy.cost', id, entitlement)) as number | null;
    }


    /**
     * Meter resets at this timestamp (unix timestamp in ms) for this customer ID and entitlement.
     */
    async resets(id: string, entitlement: string): Promise<number | null> {
        return await this.gate.run(() => this.doc.sync_call('policy.resets', id, entitlement)) as number | null;
    }

    
    /**
     * Try changing the value of a metered entitlement using a standard increment (defined in the Limit).
     * This is the same as using "meter" with the "cost" of a standard increment for this entitlement.
     * Returns true if changed and the limit was not hit, otherwise false and App.meter_limit lib func will be called (if present).
     * Can use a string value for units in entitlement.limit.increment (must be a valid stof number) (ex. '3GiB' or '5s').
     */
    async increment(customer: string, entitlement: string, event: boolean | string | Record<string, unknown> = true): Promise<boolean> {
        if (!await this.cloudPreCheckContinue(customer)) return false;
        let ev: string | boolean = true;
        if (typeof event === 'string') ev = event;
        else if (typeof event === 'boolean') ev = event;
        else ev = JSON.stringify(event);
        return await this.gate.run(() => this.doc.call('policy.increment', customer, entitlement, ev)) as boolean;
    }


    /**
     * Try changing the value of a metered entitlement by removing a standard increment (defined in the Limit).
     * This is the same as using "meter" with the negative "cost" of a standard increment for this entitlement.
     * Can use a string value for units in entitlement.limit.increment (must be a valid stof number) (ex. '3GiB' or '5s').
     */
    async decrement(customer: string, entitlement: string, event: boolean | string | Record<string, unknown> = true): Promise<boolean> {
        if (!await this.cloudPreCheckContinue(customer)) return false;
        let ev: string | boolean = true;
        if (typeof event === 'string') ev = event;
        else if (typeof event === 'boolean') ev = event;
        else ev = JSON.stringify(event);
        return await this.gate.run(() => this.doc.call('policy.decrement', customer, entitlement, ev)) as boolean;
    }


    /**
     * Allow changing this entitlement by "value" for this customer?
     * A boolean entitlement check if value is 0 or a limit does not exist for the entitlement (bool flag).
     * Changes a meter for this customer if true.
     * Can use a string value for units (must be a valid stof number) (ex. '3GiB' or '5s').
     *
     * Provider overhead for the call is recorded on the meter (margins, overhead caps, events):
     * - `overhead`: the call's actual cost in runes (typically USD), when you know it (ex. from the provider's response).
     * - Otherwise the credit's `overhead(units, context)` cost function prices it, with `event` as the context
     *   (ex. `{ model: 'sonnet', input: 1200, output: 300 }`). The default is units * overhead_cost.
     *
     * `force` records usage that already happened, even past a hard limit or cap (see also reserve/settle).
     */
    async allow(customer: string, entitlement: string, value?: number | string, event?: boolean | string | Record<string, unknown>, overhead?: number, force?: boolean, detail?: false): Promise<boolean>;
    async allow(customer: string, entitlement: string, value: number | string, event: boolean | string | Record<string, unknown>, overhead: number | undefined, force: boolean, detail: true): Promise<LimitrDecision>;
    async allow(customer: string, entitlement: string, value: number | string = 0, event: boolean | string | Record<string, unknown> = true, overhead?: number, force: boolean = false, detail: boolean = false): Promise<boolean | LimitrDecision> {
        if (!await this.cloudPreCheckContinue(customer)) return detail ? this.precheckDecision(customer, entitlement, value) : false;
        let ev: string | boolean = true;
        if (typeof event === 'string') ev = event;
        else if (typeof event === 'boolean') ev = event;
        else ev = JSON.stringify(event);
        const res = await this.gate.run(() => this.doc.call('policy.allow', customer, entitlement, value, ev, null, overhead ?? null, force, detail));
        return detail ? toDecision(res) : res as boolean;
    }


    /**
     * Would a "check" call work for this entitlement and increment value on this customer?
     * Does not change a meter (charge usage) for this customer, just checks if it would work.
     */
    async checkIncrement(customer: string, entitlement: string): Promise<boolean> {
        if (!await this.cloudPreCheckContinue(customer)) return false;
        return await this.gate.run(() => this.doc.call('policy.check_increment', customer, entitlement)) as boolean;
    }


    /**
     * Would a "check" call work for this entitlement and decrement value on this customer?
     * Does not change a meter (charge usage) for this customer, just checks if it would work.
     */
    async checkDecrement(customer: string, entitlement: string): Promise<boolean> {
        if (!await this.cloudPreCheckContinue(customer)) return false;
        return await this.gate.run(() => this.doc.call('policy.check_decrement', customer, entitlement)) as boolean;
    }


    /**
     * Would an "allow" call work for this entitlement and value on this customer?
     * Does not change a meter (charge usage) for this customer, just checks if it would work.
     * Can use a string value for units (must be a valid stof number) (ex. '3GiB' or '5s').
     * `context` (the event you'd pass to allow) and `overhead` (actual cost) price the call for overhead caps.
     */
    async check(customer: string, entitlement: string, value?: number | string, context?: string | Record<string, unknown>, overhead?: number, detail?: false): Promise<boolean>;
    async check(customer: string, entitlement: string, value: number | string, context: string | Record<string, unknown> | undefined, overhead: number | undefined, detail: true): Promise<LimitrDecision>;
    async check(customer: string, entitlement: string, value: number | string = 0, context?: string | Record<string, unknown>, overhead?: number, detail: boolean = false): Promise<boolean | LimitrDecision> {
        if (!await this.cloudPreCheckContinue(customer)) return detail ? this.precheckDecision(customer, entitlement, value) : false;
        const ctx = context === undefined ? null : (typeof context === 'string' ? context : JSON.stringify(context));
        const res = await this.gate.run(() => this.doc.call('policy.check', customer, entitlement, value, null, ctx, overhead ?? null, detail));
        return detail ? toDecision(res) : res as boolean;
    }


    /**
     * The entitlements a customer can use right now, by name: its plan's, less any taken, plus any given, that are
     * on for this call (each entitlement's optional `enabled` rule, with `context` as the call's event data).
     * It's about access: a metered entitlement is listed even when its limit is used up (`check` answers that).
     * Ex. send the list to your front end to decide what to show. Null if there's no such customer.
     */
    async features(customer: string, context?: string | Record<string, unknown>): Promise<string[] | null> {
        if (!await this.cloudPreCheckContinue(customer)) return null;
        const ctx = context === undefined ? null : (typeof context === 'string' ? context : JSON.stringify(context));
        return await this.gate.run(() => this.doc.call('policy.features', customer, ctx)) as string[] | null;
    }


    /**
     * Hold room for a call before it runs (ex. before an LLM request), so concurrent calls can't overspend together.
     * Returns a hold ID, or null if the call wouldn't be allowed right now (counting every other hold).
     * When the call finishes, settle() it with the actual usage, or release() it if it never happens.
     * Leave `value` unset to hold the predicted amount (see estimate). Holds are never metered or billed.
     * `context` is the call's event data: when the entitlement declares `estimate_basis: 'input'` and
     * `estimate_segment: 'model'`, the prediction is sized by `context.input` for `context.model`.
     *
     * ```ts
     * const hold = await limitr.reserve(user, 'ai_chat', { context: { model, input: inputTokens } });
     * if (!hold) return deny();
     * const res = await callModel(...);
     * await limitr.settle(user, 'ai_chat', hold, res.usage.total_tokens, { model, input: inputTokens, output: res.usage.output_tokens }, res.cost);
     * ```
     */
    async reserve(customer: string, entitlement: string, options: LimitrReserveOptions = {}): Promise<string | null> {
        if (!await this.cloudPreCheckContinue(customer)) return null;
        const ctx = options.context === undefined ? null : (typeof options.context === 'string' ? options.context : JSON.stringify(options.context));
        return await this.gate.run(() => this.doc.call('policy.reserve', customer, entitlement,
            options.value ?? null, ctx, options.basis ?? null, options.segment ?? null, options.ttl ?? null,
            options.quantile ?? 0.9, options.overhead ?? null)) as string | null;
    }


    /**
     * Finish a reserved call: drops the hold and records the actual usage (even past a hard limit, since it already
     * happened), then learns from it for future estimates. `event` and `overhead` work like allow().
     * `basis` and `segment` override the hold's and the event data's (rarely needed: the entitlement's
     * estimate_basis / estimate_segment fields are read from the hold or `event`).
     */
    async settle(customer: string, entitlement: string, holdId: string | null, value: number | string, event: boolean | string | Record<string, unknown> = true, overhead?: number, basis?: number, segment?: string): Promise<boolean> {
        let ev: string | boolean = true;
        if (typeof event === 'string') ev = event;
        else if (typeof event === 'boolean') ev = event;
        else ev = JSON.stringify(event);
        return await this.gate.run(() => this.doc.call('policy.settle', customer, entitlement, holdId, value, ev, overhead ?? null, basis ?? null, segment ?? null)) as boolean;
    }


    /**
     * Drop a hold without recording anything (the call never happened).
     */
    async release(customer: string, entitlement: string, holdId: string): Promise<boolean> {
        return await this.gate.run(() => this.doc.call('policy.release', customer, entitlement, holdId)) as boolean;
    }


    /**
     * Room currently held by reservations for this customer and entitlement (in the credit's units).
     */
    async held(customer: string, entitlement: string): Promise<number> {
        return (await this.gate.run(() => this.doc.call('policy.held', customer, entitlement)) as number | null) ?? 0;
    }


    /**
     * Predict one call before it runs: value (credit units) and provider overhead (runes), from this customer's
     * own usage once there's enough of it, otherwise everyone's. Null until something has been learned.
     * `context` is the call's event data (ex. `{ model, input }`), read for the entitlement's estimate_basis and
     * estimate_segment; `quantile` is how cautious it is (0.5 = a typical call, 0.9 = 9 in 10 calls use this or less).
     */
    async estimate(customer: string, entitlement: string, options: LimitrEstimateOptions = {}): Promise<LimitrEstimate | null> {
        const ctx = options.context === undefined ? null : (typeof options.context === 'string' ? options.context : JSON.stringify(options.context));
        const res = await this.gate.run(() => this.doc.call('policy.estimate', customer, entitlement,
            options.basis ?? null, options.segment ?? null, options.quantile ?? 0.9, ctx)) as Map<string, unknown> | null;
        if (!res) return null;
        return Object.fromEntries(res) as unknown as LimitrEstimate;
    }


    /**
     * Record one call's usage for estimates without reserving (settle does this for you).
     */
    async observe(customer: string, entitlement: string, value: number | string, options: LimitrObserveOptions = {}): Promise<boolean> {
        const ctx = options.context === undefined ? null : (typeof options.context === 'string' ? options.context : JSON.stringify(options.context));
        return await this.gate.run(() => this.doc.call('policy.observe', customer, entitlement, value,
            options.overhead ?? null, options.basis ?? null, options.segment ?? null, ctx)) as boolean;
    }


    /**
     * Set a customer's meter value for an entitlement using 'allow(value - current)'.
     * For accumulating usage, use 'allow' or 'increment'.
     */
    async set(customer: string, entitlement: string, value: number, event: boolean = true): Promise<boolean> {
        const current = await this.value(customer, entitlement);
        if (current !== null) return await this.allow(customer, entitlement, value - current, event);
        return false;
    }


    /**
     * Increment modify helper.
     * @param meter Should we change customer meter values or just check if they could be changed (if false)?
     * @param up Are we incrementing or decrementing the value (if false)?
     */
    async incrementModify(customer: string, entitlement: string, meter: boolean, up: boolean): Promise<boolean> {
        return meter
            ? (up ? await this.increment(customer, entitlement) : await this.decrement(customer, entitlement))
            : (up ? await this.checkIncrement(customer, entitlement) : await this.checkDecrement(customer, entitlement));
    }


    /*****************************************************************************
     * Limitr Cloud.
     *****************************************************************************/
    
    /**
     * Initialize with cloud.limitr.dev.
     *
     * @param token API token.
     * @param address (optional) Server URL.
     * @param policy (optional) Policy ID or "active" for the active policy.
     * @param connectTimeout (optional) Time to wait when establishing an initial connection (ms).
     */
    static async cloud(options: LimitrCloudInit | string): Promise<Limitr | undefined> {
        const token = typeof options === 'string' ? options : options.token;
        if (token.length < 1) return undefined;

        const policy = typeof options === 'string' ? 'active' : options.policy ?? 'active';
        const address = typeof options === 'string' ? 'wss://api.limitr.dev' : options.wsAddress ?? 'wss://api.limitr.dev';
        const ticketAddress = typeof options === 'string' ? 'https://api.limitr.dev' : options.ticketAddress ?? 'https://api.limitr.dev';
        const timeout = typeof options === 'string' ? 5000 : options.connectTimeout ?? 5000;
        const denyUnconnected = typeof options === 'string' ? true : options.denyUnconnected ?? true;
        const validate = typeof options === 'string' ? true : options.validate ?? true;

        const response = await fetch(ticketAddress + '/wss/ticket', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token })
        });
        if (!response.ok) {
            // Cloud answered and refused (Ex. a revoked token, or a plan without connected engines): say why
            const reason = await response.json().then((b: any) => b?.error, () => undefined);
            console.warn(`Limitr Cloud refused the connection (${response.status}): ${reason ?? response.statusText}`);
            return undefined;
        }
        const { ticket } = await response.json();
        const ws = new WebSocket(address + '/wss?ticket=' + ticket);
        ws.binaryType = 'arraybuffer';
        const waitOpen = waitOnOpen(ws);

        const limitr = await Limitr.new();
        limitr.denyUnconnected = denyUnconnected;
        if (typeof options !== 'string' && options.httpHosts !== undefined) limitr.cloudHttpHosts = options.httpHosts;
        if (typeof options !== 'string' && options.maxExecutionTime !== undefined) limitr.setMaxExecutionTime(options.maxExecutionTime);
        if (typeof options !== 'string' && options.batchMs !== undefined) limitr.cloudBatchMs = Math.max(0, options.batchMs);
        if (typeof options !== 'string' && options.keyring) limitr._keyring = options.keyring;
        const awaitInit = async () => {
            await new Promise<boolean>((resolve, reject) => {
                const intervalMs = 50;
                const start = Date.now();
                const poll = () => {
                    if (limitr.wsInit) {
                        resolve(true);
                        return;
                    }
                    if (Date.now() - start > timeout) {
                        reject(new Error(`wait for WebSocket policy init timed out`));
                        return;
                    }
                    setTimeout(poll, intervalMs);
                };
                poll();
            });
        };
        // Reconnect after a drop: one attempt at a time, retried with backoff (1s, doubling to 30s) until it's back or
        // close() is called. Nothing here throws: a network error is one more failed attempt.
        let reconnecting = false;
        let retryMs = 1000;
        let warned = false;
        const attempt = async (): Promise<boolean> => {
            try {
                const response = await fetch(ticketAddress + '/wss/ticket', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ token })
                });
                if (!response.ok) {
                    if (!warned && (response.status === 401 || response.status === 403)) {
                        warned = true;
                        const reason = await response.json().then((b: any) => b?.error, () => undefined);
                        console.warn(`Limitr Cloud refused the reconnect (${response.status}): ${reason ?? response.statusText}`);
                    }
                    return false;
                }
                const { ticket } = await response.json();
                if (limitr.cloudClosed) return true;
                const ws = new WebSocket(address + '/wss?ticket=' + ticket);
                ws.binaryType = 'arraybuffer';

                limitr.ws = ws;
                limitr.ws.onclose = reconnect;
                limitr.ws.onmessage = (m)=>limitr.cloudMessageReceived(m);
                await waitOnOpen(ws);

                // A new connection starts with no subscriptions on the Cloud side: say who we are, which customers
                // this engine holds, and catch up on policy changes published while we were away.
                const customers = Object.keys(await limitr.customers() ?? {});
                ws.send(JSON.stringify({ type: 'hello', sdk: LIMITR_SDK_VERSION, policy, customers, accepts: cloudAccepts(limitr), instance: limitr.cloudInstance }));
                ws.send(JSON.stringify({ type: 'policy', id: policy, format: 'bstf' }));
                return true;
            } catch {
                return false;
            }
        };
        const reconnect = async () => {
            if (reconnecting || limitr.cloudClosed) return;
            if (limitr.wsRetryTimer) clearTimeout(limitr.wsRetryTimer);
            limitr.wsRetryTimer = undefined;
            reconnecting = true;
            try {
                if (await attempt()) {
                    retryMs = 1000;
                    warned = false;
                } else if (!limitr.cloudClosed) {
                    limitr.wsRetryTimer = setTimeout(reconnect, retryMs);
                    retryMs = Math.min(retryMs * 2, 30000);
                }
            } finally {
                reconnecting = false;
            }
        };
        limitr.ws = ws;
        limitr.ws.onclose = reconnect;
        limitr.ws.onmessage = (m)=>limitr.cloudMessageReceived(m);
        await waitOpen;

        limitr.ws.send(JSON.stringify({ type: 'hello', sdk: LIMITR_SDK_VERSION, policy, accepts: cloudAccepts(limitr), instance: limitr.cloudInstance }));
        limitr.ws.send(JSON.stringify({ type: 'policy', id: policy, format: 'bstf' }));
        await awaitInit();
        if (validate) {
            const [valid, error] = await limitr.valid();
            if (!valid) throw new Error(error);
        }

        const ping = async () => {
            if (!limitr.ws || limitr.ws.readyState === WebSocket.CLOSED || limitr.ws.readyState === WebSocket.CLOSING) {
                await reconnect();
            } else if (limitr.ws.readyState === WebSocket.OPEN) {
                if (limitr._dataSendQueue.length > 0) {
                    for (const data of limitr._dataSendQueue) limitr.ws.send(data);
                    limitr._dataSendQueue = [];
                }
                limitr.ws.send('ping');
            }
            limitr.wsTimeout = setTimeout(ping, 20000);
        };
        limitr.wsTimeout = setTimeout(ping, 20000);
        if (limitr._dataSendQueue.length > 0 && limitr.ws.readyState === WebSocket.OPEN) {
            for (const data of limitr._dataSendQueue) limitr.ws.send(data);
            limitr._dataSendQueue = [];
        }
        return limitr;
    }


    /**
     * Add a customer from Limitr Cloud.
     * Does not create a new customer if needed - see ensureCustomer for that.
     *
     * @param id The customer ID to add from Limitr Cloud ("limitr_" prefixes are reserved).
     * @param timeout The max amount of time to wait for the customer to arrive locally.
     * @returns true if the customer exists and is ready to interact with.
     */
    async addCloudCustomer(id: string, timeout: number = 3000): Promise<boolean> {
        const existing = await this.gate.run(() => this.doc.sync_call('policy.customer', id));
        if (existing) return true;

        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
        this._deniedCloudCustomers.delete(id);
        this.ws.send(JSON.stringify({ type: 'customer', id }));

        return new Promise<boolean>((resolve) => {
            const intervalMs = 50;
            const start = Date.now();
            const poll = async () => {
                if (await this.gate.run(() => this.doc.sync_call('policy.customer', id))) {
                    await this.ensureCustomerIncludedTopups(id, false);
                    if (!this._noRefs.has(id)) await this.addCloudRefs(id);
                    resolve(true);
                    return;
                }
                if (this._deniedCloudCustomers.has(id)) {
                    this._deniedCloudCustomers.delete(id);
                    resolve(false);
                    return;
                }
                if (Date.now() - start > timeout) {
                    resolve(false);
                    return;
                }
                setTimeout(poll, intervalMs);
            };
            poll();
        });
    }


    /**
     * Load the customers a customer's refs lead to from Cloud, at any depth (Ex. a user's team and org), so what
     * comes through refs applies to it: the plan it's on, its org's gives, takes, and rules, and shared caps.
     * Already loaded refs are walked, not fetched again.
     */
    private async addCloudRefs(id: string, seen: Set<string> = new Set([id])): Promise<void> {
        const refs = await this.gate.run(() => this.doc.sync_call('policy.customer_refs', id)) as string[] | null;
        for (const ref of refs ?? []) {
            if (typeof ref !== 'string' || !ref || seen.has(ref) || seen.size >= MAX_CLOUD_REFS) continue;
            seen.add(ref);
            const loaded = await this.gate.run(() => this.doc.sync_call('policy.customer', ref));
            if (!loaded && !await this.addCloudCustomerOnly(ref)) continue;
            await this.addCloudRefs(ref, seen);
        }
    }


    /** addCloudCustomer without its refs (addCloudRefs walks them itself). */
    private async addCloudCustomerOnly(id: string): Promise<boolean> {
        this._noRefs.add(id);
        try { return await this.addCloudCustomer(id); } finally { this._noRefs.delete(id); }
    }


    /**
     * Cloud pre-check.
     */
    /**
     * The decision when cloudPreCheckContinue() refuses a call: the connection is down (and this engine denies
     * while unconnected), or Limitr Cloud couldn't load the customer.
     */
    private precheckDecision(customer: string, entitlement: string, value: number | string): LimitrDecision {
        const closed = this.ws != null && (this.ws.readyState === WebSocket.CLOSING || this.ws.readyState === WebSocket.CLOSED);
        return {
            allowed: false, reason: closed ? 'unconnected' : 'no_customer', customer, entitlement,
            value: typeof value === 'number' ? value : Number.parseFloat(value) || 0,
            credit: null, mode: null, used: null, limit: null, remaining: null, allowance: null,
            held: 0, resets: null, access: null, limit_source: null,
        };
    }


    protected async cloudPreCheckContinue(customer: string): Promise<boolean> {
        if (this.ws) {
            switch (this.ws.readyState) {
                case WebSocket.OPEN: {
                    const existing = await this.gate.run(() => this.doc.sync_call('policy.customer', customer));
                    if (!existing) return await this.addCloudCustomer(customer);
                    break;
                }
                case WebSocket.CONNECTING: {
                    await waitOnOpen(this.ws);
                    const existing = await this.gate.run(() => this.doc.sync_call('policy.customer', customer));
                    if (!existing) return await this.addCloudCustomer(customer);
                    break;
                }
                case WebSocket.CLOSING:
                case WebSocket.CLOSED: {
                    if (this.denyUnconnected) return false;
                    break;
                }
            }
        }
        return true;
    }


    /**
     * Close connection to Limitr Cloud.
     */
    async close() {
        if (this._batchTimer) clearTimeout(this._batchTimer);
        this._batchTimer = undefined;
        await this.flushCloudBatch();

        const unsent = [];
        for (const [_, { timeoutHandle, data }] of this._debouncedSendMap) {
            clearTimeout(timeoutHandle);
            unsent.push(data);
        }
        this._debouncedSendMap = new Map();
        
        const handles = [];
        for (const data of unsent) handles.push(this.wsSendNow(data));
        await Promise.allSettled(handles);

        this.cloudClosed = true;
        if (this.wsTimeout) clearTimeout(this.wsTimeout);
        if (this.wsRetryTimer) clearTimeout(this.wsRetryTimer);
        this.wsRetryTimer = undefined;
        this.wsInit = false;
        if (this.ws && this.ws.readyState !== WebSocket.CLOSED && this.ws.readyState !== WebSocket.CLOSING) {
            this.ws.onclose = () => {}; // clear any auto re-connect behavior
            this.ws.close();
        }
    }


    /**
     * Debounce send on cloud WebSocket.
     */
    private _debouncedSendMap: Map<string, { timeoutHandle: ReturnType<typeof setTimeout>, data: string }> = new Map();
    wsSendDebounced(id: string, data: string, debounceMs: number = 500) {
        const existing = this._debouncedSendMap.get(id);
        if (existing) {
            clearTimeout(existing.timeoutHandle);
        }

        const timeoutHandle = setTimeout(() => {
            this._debouncedSendMap.delete(id);
            this.wsSend(data);
        }, debounceMs);

        this._debouncedSendMap.set(id, { timeoutHandle, data });
    }


    /**
     * Send on the cloud WebSocket if enabled.
     * When the server supports batches, messages are collected for `cloudBatchMs` and sent as one
     * `{ type: 'batch', messages: [...] }`, in order. Cloud then records a customer's whole batch at once.
     */
    private _batch: string[] = [];
    private _batchTimer?: ReturnType<typeof setTimeout>;
    async wsSend(data: string) {
        if (this.cloudFeatures.has('meter-seq')) data = this.numberMeterMessage(data);
        if (this.cloudBatchMs > 0 && this.cloudFeatures.has('batch')) {
            this._batch.push(data);
            if (!this._batchTimer) {
                this._batchTimer = setTimeout(() => {
                    this._batchTimer = undefined;
                    this.flushCloudBatch();
                }, this.cloudBatchMs);
            }
            return;
        }
        await this.wsSendNow(data);
    }


    /**
     * Number a message that changes a meter (a set-customer with usage, or a meter-overage) and keep its change until
     * Cloud confirms it has it: a customer Cloud sends carries `cloud_seq`, the last of this instance's messages
     * already in its meters, and the rest are added back onto it (rebaseCloudCustomer), so a copy Cloud read before
     * these arrived can't set this engine's meters back.
     */
    private numberMeterMessage(data: string): string {
        if (!data.startsWith('{"type":"set-customer"') && !data.startsWith('{"type":"meter-overage"')) return data;
        let m: any;
        try { m = JSON.parse(data); } catch { return data; }
        const id = m?.customer?.id;
        const usage = m.type === 'set-customer' ? m.usage : m;
        const entitlement = m.type === 'set-customer' ? usage?.resource : m.resource;
        if (typeof id !== 'string' || !usage || typeof entitlement !== 'string') return data;
        const diff = Number(m.type === 'set-customer' ? usage.diff : (m.diff ?? m.overage)) || 0;
        const overhead = Math.max(0, Number(usage.overhead_diff) || 0);
        if (diff === 0 && overhead === 0) return data;
        const seq = ++this._meterSeq;
        const started = Number(m.customer?.meters?.[entitlement]?.started);
        const list = this._meterPending.get(id) ?? [];
        list.push({ seq, entitlement, diff, overhead, ...(Number.isFinite(started) ? { started } : {}), at: Date.now() });
        if (list.length > 5000) list.splice(0, list.length - 5000);
        this._meterPending.set(id, list);
        return `{"seq":${seq},` + data.slice(1);
    }


    /**
     * A customer from Cloud, with this instance's meter changes it doesn't have yet added back (see
     * numberMeterMessage). Changes from an older period than Cloud's meter are over; one from a newer period (a reset
     * here Cloud hasn't seen) starts the meter over first. A server without 'meter-seq' sends no cloud_seq: as is.
     */
    private rebaseCloudCustomer(record: any): string | undefined {
        if (typeof record?.cloud_seq !== 'number') return undefined;
        const acked = record.cloud_seq;
        delete record.cloud_seq;
        const now = Date.now();
        const pending = (this._meterPending.get(record.id) ?? []).filter(p => p.seq > acked && now - p.at < METER_PENDING_MS);
        if (pending.length) this._meterPending.set(record.id, pending); else this._meterPending.delete(record.id);
        if (pending.length && record.meters && typeof record.meters === 'object') {
            for (const p of pending) {
                let meter = record.meters[p.entitlement];
                if (!meter) meter = record.meters[p.entitlement] = { started: p.started ?? now, value: 0, overhead: 0 };
                const started = typeof meter.started === 'number' ? meter.started : undefined;
                if (p.started !== undefined && started !== undefined && p.started < started) continue; // an older period's
                if (p.started !== undefined && started !== undefined && p.started > started) {
                    meter.started = p.started;
                    meter.value = 0;
                    meter.overhead = 0;
                }
                meter.value = (Number(meter.value) || 0) + p.diff;
                meter.overhead = (Number(meter.overhead) || 0) + p.overhead;
            }
        }
        return JSON.stringify(record);
    }


    /**
     * Send the collected batch now.
     */
    async flushCloudBatch() {
        if (this._batch.length < 1) return;
        const messages = this._batch;
        this._batch = [];
        await this.wsSendNow(messages.length === 1 ? messages[0] : `{"type":"batch","messages":[${messages.join(',')}]}`);
    }


    private _dataSendQueue: string[] = [];
    protected async wsSendNow(data: string) {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            if (this._dataSendQueue.length > 0) {
                for (const data of this._dataSendQueue) this.ws.send(data);
                this._dataSendQueue = [];
            }
            this.ws.send(data);
        } else if (this.ws && this.ws.readyState === WebSocket.CONNECTING) {
            await waitOnOpen(this.ws);
            if (this._dataSendQueue.length > 0) {
                for (const data of this._dataSendQueue) this.ws.send(data);
                this._dataSendQueue = [];
            }
            this.ws.send(data);
        } else {
            this._dataSendQueue.push(data);
        }
    }


    /**
     * Host functions and limits a Cloud-connected doc needs: the time limit, HTTP to the allowed hosts, the CloudWS
     * library the Cloud handlers send through, and the app's event handlers.
     */
    private setupCloudDoc() {
        this.doc.setMaxExecutionTime(this.maxExecutionTime);
        // Http::fetch (Stof's built-in, on the JS fetch API), limited to the allowed hosts
        if (this.cloudHttpHosts === true) this.doc.allowHttp();
        else if (this.cloudHttpHosts !== false) this.doc.allowHttp(this.cloudHttpHosts);
        this.httpAnyHost = this.cloudHttpHosts === true;
        this.doc.lib('CloudWS', 'send', (data: string) => {
            this.wsSend(data);
        });
        this.doc.lib('CloudWS', 'send_debounced', (id: string, data: string, debounceMs: number) => {
            this.wsSendDebounced(id, data, debounceMs);
        });
        for (const name of this.modules.keys()) this.loadModule(this.doc, name);
        if (this._keyring !== undefined) {
            this._keyringNames = [];   // a new document: the keyring's keys go in it
            this.openKeyring(this.doc);
        }
        if (this.eventHandlers.size > 0) {
            this.doc.lib('App', 'event_handler', (key: string, value: unknown) => this.emit(key, value));
        }
    }


    /** Notifications the last Cloud policy added (replaced by the next one). */
    private _cloudNotifications: string[] = [];

    /**
     * Load a policy from Limitr Cloud into this engine (policy-only: the SDK keeps the engine it ships with).
     * The policy replaces plans, credits, and exchange. It's the policy document itself (`source`, Stof, with its
     * functions and capabilities in it), or for policies from before documents a record with Cloud's functions
     * (rollout rules, cost functions, capabilities) as Stof source. Either way it's parsed here, with this SDK's own
     * Stof runtime. Notifications and the Cloud handlers come as Stof too, and customers this engine doesn't have
     * yet are added.
     */
    //deno-lint-ignore no-explicit-any
    private async loadCloudPolicySource(record: any) {
        const added: string[] = [];
        await this.gate.run(async () => {
            const doc = this.doc;
            if (typeof record.source === 'string') {
                await doc.call('policy.update_policy_internals', record.source, 'stof');
            } else {
                await doc.call('policy.update_policy_internals', JSON.stringify({ policy: record.policy ?? {} }), 'json');
            }
            if (this.wsInit) this.reloadModules(doc);
            for (const fn of Array.isArray(record.functions) ? record.functions : []) {
                if (typeof fn?.path !== 'string' || typeof fn?.source !== 'string') continue;
                const node = doc.get(fn.path);
                if (typeof node !== 'string') continue;
                try {
                    doc.parse(fn.source, 'stof', node, 'prod');
                } catch (e) {
                    console.error(`Limitr Cloud: the function for ${fn.path} does not parse with this SDK:`, e);
                }
            }
            if (typeof record.capabilities === 'string' && record.capabilities.length > 0) {
                doc.sync_call('policy.set_capabilities', record.capabilities, 'stof');
            }

            // notifications: the ones Cloud sent last time go, then the current ones are set
            for (const name of this._cloudNotifications) doc.remove(`policy.notifications.${name}`);
            const before = new Set(Object.keys(doc.record(doc.get('policy.notifications') as string) ?? {}));
            if (typeof record.notifications === 'string' && record.notifications.length > 0) {
                await doc.call('policy.set_notifications', record.notifications, 'stof');
            }
            this._cloudNotifications = Object.keys(doc.record(doc.get('policy.notifications') as string) ?? {}).filter(n => !before.has(n));

            // the Cloud handlers (billing events) replace the last ones
            if (typeof record.handlers === 'string') {
                doc.remove('limitr_cloud');
                doc.parse(`limitr_cloud: {\n${record.handlers}\n}`, 'stof', null, 'prod');
            }

            for (const customer of Array.isArray(record.customers) ? record.customers : []) {
                if (typeof customer?.id !== 'string' || doc.get(`policy.customers.${customer.id}`) != null) continue;
                delete customer.cloud_seq; // a customer this engine doesn't have yet: nothing of its to add back
                await doc.call('policy.update_customer_internals', JSON.stringify(customer), 'json');
                added.push(customer.id);
            }

            if (!this.wsInit) this.setupCloudDoc();
            this.wsInit = true;
        });
        for (const id of added) await this.ensureCustomerIncludedTopups(id, false);
    }


    /**
     * Cloud message received.
     */
    private _deniedCloudCustomers: Set<string> = new Set();
    /** Customers being fetched from Cloud without their refs (addCloudRefs walks those). */
    private _noRefs: Set<string> = new Set();
    //deno-lint-ignore no-explicit-any
    protected async cloudMessageReceived(message: MessageEvent<any>) {
        const data = message.data;
        if (typeof data === 'string') {
            if (data === 'pong' || data === 'ping') return;
            try {
                const record = JSON.parse(data);
                if (record.type === 'topup-purchase') {
                    // Cloud's answer to purchase-topup (the customer update with the grant came first)
                    if (typeof record.request === 'string') this._topupRequests.get(record.request)?.(!!record.ok);
                    if (!record.ok) this.emit('topup-purchase-failed', record);
                } else if (record.type === 'topup-purchase-failed') {
                    this.emit('topup-purchase-failed', record);
                } else if (record.type === 'policy-source') {
                    await this.loadCloudPolicySource(record);
                } else if (record.type === 'router-catalog') {
                    // the model catalog from Limitr Cloud: prices and models without a release (the policy's own
                    // router.catalog still goes over it); null clears it
                    this._routerCatalog = record.catalog ?? null;
                    if (this.modules.has('LimitrRouter')) await this.gate.run(async () => this.applyRouterCatalog(this.doc));
                } else if (record.type === 'keyring-unlock') {
                    // Limitr Cloud's unlock keys for this engine's keyring (all of them, each time): open it again,
                    // so a revoked one stops opening it
                    this._cloudUnlock = Array.isArray(record.keys) ? record.keys.filter((key: unknown) => typeof key === 'string') : [];
                    await this.gate.run(async () => this.openKeyring(this.doc));
                } else if (record.type === 'hello') {
                    // the server's reply: what it supports, and its Limitr Network operator for this workspace
                    this.cloudFeatures = new Set(Array.isArray(record.features) ? record.features : []);
                    const op = record.network;
                    if (op && typeof op.url === 'string' && typeof op.key === 'string' && Array.isArray(op.roles)) {
                        const label = typeof op.label === 'string' ? op.label : 'Limitr Cloud';
                        const roles = op.roles.filter((role: unknown) => typeof role === 'string');
                        this._cloudNetwork = { url: op.url, key: op.key, label, roles };
                    } else {
                        this._cloudNetwork = undefined;
                    }
                    this._cloudHello = true;
                } else if (record.type === 'network-operator') {
                    // an operator's answer, over this connection (see cloudOperatorChannel)
                    if (typeof record.id === 'string') this._operatorRequests.get(record.id)?.(record);
                } else if (record.type === 'sdk-unsupported') {
                    console.error(record.message ?? `Limitr Cloud needs a newer SDK (this is ${LIMITR_SDK_VERSION})`);
                    this.emit('sdk-unsupported', record);
                } else if (!!record.error && !!record.id) {
                    if (record.type === 'customer') {
                        this._deniedCloudCustomers.add(record.id);
                    }
                } else if (!!record.policy && !!record.policy.plans) {
                    await this.gate.run(async () => {
                        await this.doc.call('policy.update_policy_internals', data, 'json');
                        this.reloadModules(this.doc);
                    });
                } else if (record.type === 'customer-invoices' && !!record.data.invoices && !!record.id) {
                    await this.gate.run(() => this.doc.call('policy.update_customer_invoices', data, 'json'));
                } else if (!!record.type && !!record.id) {
                    // in the gate: no call can meter (and number) a change between the rebase and the update
                    await this.gate.run(() => this.doc.call('policy.update_customer_internals', this.rebaseCloudCustomer(record) ?? data, 'json'));
                    await this.ensureCustomerIncludedTopups(record.id, false);
                    // refs that changed in Cloud (Ex. a user moved to another org): load the new ones
                    if (Array.isArray(record.refs) && record.refs.length && this.ws?.readyState === WebSocket.OPEN) void this.addCloudRefs(record.id).catch(() => {});
                }
            } catch {
                // nada..
            }
        } else {
            try {
                let buffer: Uint8Array;
                if (data instanceof ArrayBuffer) {
                    buffer = new Uint8Array(data);
                } else if (data instanceof Blob) {
                    buffer = new Uint8Array(await data.arrayBuffer());
                } else {
                    return; // unknown binary type
                }
                const doc = new StofDoc();
                doc.parse(buffer, 'bstf');
                const lv = await doc.get('<root.Limitr>.version');
                if (!!lv) {
                    await this.gate.run(async () => {
                        if (this.wsInit) {
                            // drop initial types - users can override rules locally and that logic should stay
                            doc.remove('LimitrTypes');
                            const cleanBuffer = doc.blobify('bstf');
                            await this.doc.call('policy.update_policy_internals', cleanBuffer, 'bstf');
                            this.reloadModules(this.doc);
                        } else {
                            Limitr.sealEngine(doc);
                            this.doc = doc;
                            this.doc.sync_call('<Limitr>.load');
                            this.setupCloudDoc();
                        }
                        this.wsInit = true;
                    });
                } else {
                    await this.gate.run(() => this.doc.call('policy.set_capabilities', buffer, 'bstf'));
                }
            } catch (e) {
                console.error('Error initializing Limitr Policy from BSTF:', e);
            }
        }
    }
}
