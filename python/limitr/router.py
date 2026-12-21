#
# Copyright 2026 Formata, Inc. All rights reserved.
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#    http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.
#

"""
Limitr Router for Python: model calls under the policy's router (policy.router; the LimitrRouter module,
src/router). The same API as the TypeScript SDK's, in snake_case:

- `chat(request)` / `stream(request)`: the common request format, no provider SDK (Limitr is the only dependency).
- `http_client()` / `async_http_client()`: an HTTP client for a provider's SDK (Ex.
  `anthropic.Anthropic(http_client=router.http_client())`): the SDK's requests go through the policy, and it gets the
  provider's answers and errors (a refusal is the API's 403). Provider SDKs bring their HTTP library: httpx2 (Ex.
  Anthropic's 2.x and OpenAI's 3.x) or httpx (older SDKs); the client is made with the one the SDK uses (`library`).

Each router call holds the policy's document while it runs (its network waits included), so calls from other
threads wait for it: fine for scripts and single-threaded apps; a busy multi-threaded server should give the router
its own process for now.
"""

from __future__ import annotations

import hashlib
import json
import re
import threading
import uuid
import weakref
from typing import TYPE_CHECKING, Any, Callable, Dict, Iterator, List, Optional, Tuple
from urllib.parse import unquote, urlsplit

from pystof import StofError

if TYPE_CHECKING:
    from pystof import Doc
    from .engine import Limitr


#: Model API paths: the suffix a request's path ends with, its format, whether it counts tokens, and the part of the
#: path the format's adapter adds itself (what's left is the base URL).
_ROUTES: List[Tuple[str, str, bool, str]] = [
    ('/v1/messages', 'anthropic', False, '/v1/messages'),
    ('/v1/messages/count_tokens', 'anthropic', True, '/v1/messages/count_tokens'),
    ('/responses', 'openai', False, '/responses'),
    ('/responses/input_tokens', 'openai', True, '/responses/input_tokens'),
    ('/chat/completions', 'openai_chat', False, '/chat/completions'),
]

# Each running router.run's tools, by its id, for the document's LimitrTools.run to call.
_TOOL_RUNS: Dict[str, Dict[str, Any]] = {}
_TOOL_RUNS_LOCK = threading.Lock()


def _run_tool(run_id: str, name: str, args: Any) -> Any:
    """LimitrTools.run: call a router.run tool written in Python with its arguments (a dict)."""
    with _TOOL_RUNS_LOCK:
        tool = (_TOOL_RUNS.get(run_id) or {}).get(name)
    if tool is None:
        raise ValueError(f"no tool named '{name}' in this run")
    return tool['run'](args if isinstance(args, dict) else {})


_GEMINI = re.compile(r'/models/([^/:]+):(generateContent|streamGenerateContent|countTokens)$')


def header_meta(header: Optional[str]) -> Optional[Dict[str, Any]]:
    """The `x-limitr-meta` header as meta: its JSON object, or `invalid` (the router refuses the call, saying why)."""
    if header is None:
        return None
    try:
        parsed = json.loads(header)
    except ValueError:
        parsed = None
    if isinstance(parsed, dict):
        return parsed
    return {'invalid': "x-limitr-meta isn't a JSON object"}


def route(url: str) -> Optional[Dict[str, Any]]:
    """
    A model API request's format, from its URL, and its `base` (the URL up to the API's own path, where the
    provider's adapter sends it), or None for anything else (it goes out as it is).
    """
    parts = urlsplit(url)
    path = parts.path
    origin = f'{parts.scheme}://{parts.netloc}'
    for suffix, format, count, strip in _ROUTES:
        if path.endswith(suffix):
            return {'format': format, 'count': count, 'base': origin + path[:len(path) - len(strip)], 'host': parts.netloc}
    found = _GEMINI.search(path)
    if found:
        return {'format': 'gemini', 'count': found.group(2) == 'countTokens', 'model': unquote(found.group(1)),
                'stream': found.group(2) == 'streamGenerateContent', 'base': origin + path[:found.start()],
                'host': parts.netloc}
    return None


class LimitrRouterError(ValueError):
    """
    A router call that failed or was refused (`chat` and `stream`): the AI package's error. `kind` says what happened:
    'denied' for a refusal (the policy's, with its `reason`), 'rate_limit', 'overloaded', 'server', 'network',
    'bad_request', 'auth', ..., and `retry_after` (seconds) when it says when to try again. `detail` is the error whole.
    """

    def __init__(self, detail: Dict[str, Any]):
        super().__init__(str(detail.get('message') or detail.get('kind') or 'the router call failed'))
        self.detail = detail
        self.kind: str = str(detail.get('kind') or 'server')
        self.status: Optional[int] = detail.get('status') if isinstance(detail.get('status'), int) else None
        self.retry: bool = detail.get('retry') is True
        retry_after = detail.get('retry_after')
        self.retry_after: Optional[float] = retry_after if isinstance(retry_after, (int, float)) else None
        self.reason: Any = detail.get('reason')




class LimitrRouter:
    """
    Limitr Router: model calls under the policy's router (policy.router), on the provider's own API. Made by
    `Limitr.router(..)`; each router has its own defaults (customer, feature, keys) and they share the policy.
    """

    def __init__(self, limitr: 'Limitr', keys: Optional[Dict[str, str]] = None,
                 hosts: Optional[Dict[str, List[str]]] = None, providers: Optional[Dict[str, Any]] = None,
                 customer: Optional[str] = None, feature: Optional[str] = None, request_keys: bool = True,
                 timeout: Optional[float] = 600):
        self._limitr = limitr
        self.keys = dict(keys or {})
        self.hosts = dict(hosts or {})
        self.providers = dict(providers or {})
        self.customer = customer
        self.feature = feature
        self.request_keys = request_keys
        self.timeout = timeout
        self._configured: List[int] = []   # ids of the documents this router gave its providers to
        self._stop_keyring: Optional[Callable[[], None]] = None

    # ------------------------------------------------------------------------------------------------------------
    # Calls
    # ------------------------------------------------------------------------------------------------------------

    def chat(self, request: Dict[str, Any], customer: Optional[str] = None, feature: Optional[str] = None,
             meta: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        """
        A request in the common format (`model` is 'provider/model', Ex. 'anthropic/claude-sonnet-5-5'): the response
        (`text`, `message`, `tool_calls`, `stop`, `usage`). Raises LimitrRouterError (a ValueError; a refusal is the
        kind 'denied', with its `reason` and, when it says, `retry_after`).
        """
        return self._run('LimitrRouter.chat', [request, self._meta(customer, feature, meta)])

    def run(self, request: Dict[str, Any], customer: Optional[str] = None, feature: Optional[str] = None,
            meta: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        """
        A request run as an agent: the model is called, the tools it asks for run, their results go back, and it
        repeats until the model is done or a limit is reached (`limits`: `turns`, `tool_calls`, `time`). Every turn is
        a call under the policy (counted, capped, priced, and reported like any other), so a refusal stops the run
        with everything so far (`stop: 'denied'`). The policy's own tools (its `tools` section and capabilities) are
        offered to the customers their entitlements allow (`'policy_tools': False` turns them off, or a list of names
        narrows them), and `tools` can add a dict of tools written in Python, by name: each a dict with
        `description`, `schema` (a JSON schema for its arguments), `run`, a function that takes the arguments as a
        dict, and optionally `entitlement` (a feature gate: without it, the tool isn't offered, or a call is refused). What it returns goes back to the model (a str as it is, anything else as JSON); what it
        raises goes back as an error the model can act on. A tool runs on the thread making the call, while the run
        waits for it, so it can call this policy too (Ex. `policy.value(customer, 'refunds')`).

            run = router.run({
                'model': 'anthropic/claude-sonnet-5-5',
                'messages': [{'role': 'user', 'content': 'What is the weather in Boston?'}],
                'tools': {'weather': {'description': 'The weather in a city',
                                      'schema': {'type': 'object', 'properties': {'city': {'type': 'string'}}},
                                      'run': lambda args: f"Sunny in {args['city']}"}},
            }, customer='acme')

        Returns the run: `text`, `messages` (the whole conversation, to store or continue), `usage`, `turns`,
        `tool_calls`, `stop`, `error`, and `model`. Raises LimitrRouterError only when the run can't start.
        """
        tools = request.get('tools')
        own = tools if isinstance(tools, dict) else None
        body = {k: v for k, v in request.items() if k != 'tools'} if own is not None else request
        run_id = uuid.uuid4().hex
        specs = [{'name': name, 'description': tool.get('description', ''),
                  'schema': tool.get('schema') or {'type': 'object', 'properties': {}},
                  **({'entitlement': tool['entitlement']} if tool.get('entitlement') else {})}
                 for name, tool in (own or {}).items()]
        if own is not None:
            with _TOOL_RUNS_LOCK:
                _TOOL_RUNS[run_id] = own
        try:
            return self._run('LimitrRouter.run', [body, self._meta(customer, feature, meta), specs, run_id])
        finally:
            with _TOOL_RUNS_LOCK:
                _TOOL_RUNS.pop(run_id, None)

    def tools(self, customer: Optional[str] = None, format: str = 'common') -> List[Dict[str, Any]]:
        """
        The policy's tools a customer may use (its `tools` section and its capabilities, as their entitlements
        allow), in a provider's tool format ('anthropic', 'openai' for Responses, 'openai_chat', 'gemini', or
        'common'), to add to a request you make with that provider's SDK. Run what the model asks for with
        `run_tools`. The customer is the router's by default (or the default one).

            tools = router.tools(customer='acme', format='anthropic')
            message = client.messages.create(model=..., max_tokens=..., messages=messages, tools=[*my_tools, *tools])
        """
        return self._run('LimitrRouter.tools', [customer if customer is not None else self.customer, format])

    def run_tools(self, answer: Any, customer: Optional[str] = None, format: str = 'common') -> List[Dict[str, Any]]:
        """
        Run the policy's tool calls in a provider's answer (Ex. an Anthropic message, an OpenAI completion or
        response, a Gemini response, or `chat`'s; an SDK's object or a dict), and get their results in that format,
        to add to the conversation: Anthropic `tool_result` blocks (put them in the next user message, beside your
        own), OpenAI Chat `tool` messages, Responses `function_call_output` items, Gemini `functionResponse` parts, or
        the router's own `tool_result` parts. Calls to your own tools are left for you; a policy tool the customer
        can't use is refused, with why.
        """
        return self._run('LimitrRouter.run_tools', [_plain_answer(answer), customer if customer is not None else self.customer, format])

    def stream(self, request: Dict[str, Any], customer: Optional[str] = None, feature: Optional[str] = None,
               meta: Optional[Dict[str, Any]] = None) -> Iterator[Dict[str, Any]]:
        """
        A request in the common format, streamed: each event as it arrives (`type`: start, text, thinking, tool_call,
        usage, stop, ...). Stopping early (break, or closing the generator) closes the call, so what the policy held
        is released. Raises LimitrRouterError, as `chat` does.
        """
        call = self._run('LimitrRouter.stream', [request, self._meta(customer, feature, meta)])
        done = False
        try:
            while True:
                try:
                    event = self._run('LimitrRouter.next', [call])
                except LimitrRouterError:
                    done = True   # the call is over: it failed
                    raise
                if event is None:
                    done = True
                    return
                yield event
        finally:
            if not done:
                try:
                    self._run('LimitrRouter.close', [call])
                except Exception:
                    pass

    def catalog(self) -> Dict[str, Any]:
        """
        The model catalog this router prices calls from, as plain data: each provider's `adapter`, `url`, `hosts`,
        `key`, `free`, `source`, `checked`, and `models` (each model's `label`, `context`, `max_output`, `prices` in USD
        per million tokens, `tiers`, and `changes`), the policy's entries (`router.catalog`) over the bundled ones.
        """
        return self.ready().call('LimitrRouter.catalog', [])

    def forward(self, url: str, body: bytes, headers: Dict[str, str]) -> Optional[Dict[str, Any]]:
        """
        A provider SDK's request (its URL, body, and headers): the answer, as `status`, `headers`, and `body` (bytes)
        or `chunks` (an iterator of bytes, for a stream; close it to stop early). None for a URL that isn't a model API
        (send it as it is). It goes where the SDK sent it, priced as the catalog provider at that host.
        `x-limitr-customer` and `x-limitr-feature` headers say who it's for, and `x-limitr-meta` (a JSON object) is the
        call's meta: `max_cost` (USD), `fallback: false`, and `tags`, which only tighten what the policy allows.
        """
        found = route(url)
        if found is None:
            return None
        lower = {k.lower(): v for k, v in headers.items()}
        text = body.decode('utf-8') if body else '{}'
        if found.get('model') is not None or found.get('stream'):
            # Gemini says the model and streaming in its URL: give them in the body
            parsed = json.loads(text or '{}')
            if found.get('model') is not None:
                parsed['model'] = found['model']
            if found.get('stream'):
                parsed['stream'] = True
            text = json.dumps(parsed)
        meta = self._meta(lower.get('x-limitr-customer'), lower.get('x-limitr-feature'), header_meta(lower.get('x-limitr-meta')))
        provider = self._target(found, lower)
        path_fn = 'LimitrRouter.forward_count' if found['count'] else 'LimitrRouter.forward'
        answer = self._run(path_fn, [found['format'], text, meta, provider])
        out = {'status': answer['status'], 'headers': {k: str(v) for k, v in (answer.get('headers') or {}).items()}}
        stream = answer.get('stream')
        if stream is None:
            body_text = answer.get('body')
            out['body'] = body_text.encode('utf-8') if isinstance(body_text, str) else (body_text or b'')
        else:
            out['chunks'] = _Chunks(self, stream)
        return out

    def listen(self, port: int = 0, host: str = '127.0.0.1', upstream: Optional[str] = None) -> 'LimitrServer':
        """
        A local server for clients you can't give `http_client()` to (Ex. the Claude Agent SDK, which runs Claude Code
        as a process of its own): point the client's base URL at the server's `url`, and each request goes through the
        router exactly as an SDK's do, then on to its provider (`upstream`, an SDK's base URL without the version, Ex.
        'https://api.groq.com/openai'; by default by the request's path: Anthropic for /v1/messages, OpenAI for
        /v1/chat/completions and /v1/responses, Gemini for /v1beta/models). Say who calls are for with an
        `x-limitr-customer` header (Claude Code: `ANTHROPIC_CUSTOM_HEADERS="x-limitr-customer: acme"`), or the
        router's `customer`. It listens on this machine only unless `host` says otherwise, on a thread of its own;
        `close()` it when done (or use it as a context manager).
        """
        return LimitrServer(self, port, host, upstream)

    def http_client(self, library: str = 'auto', **kwargs: Any) -> Any:
        """
        An HTTP client for a provider's SDK (Ex. `anthropic.Anthropic(http_client=router.http_client())`): model API
        requests go through the policy; anything else goes out as it is. `library` is the SDK's HTTP library:
        'httpx2' (Anthropic's SDK 2.x, OpenAI's 3.x), 'httpx' (older SDKs), or 'auto' (httpx2 when it's installed, else httpx).
        Keyword arguments go to its Client.
        """
        hx = _library(library)
        return hx.Client(transport=_transport(hx, self), **kwargs)

    def async_http_client(self, library: str = 'auto', **kwargs: Any) -> Any:
        """The same for an async SDK client (Ex. `anthropic.AsyncAnthropic(http_client=router.async_http_client())`)."""
        hx = _library(library)
        return hx.AsyncClient(transport=_async_transport(hx, self), **kwargs)

    # ------------------------------------------------------------------------------------------------------------
    # Internals
    # ------------------------------------------------------------------------------------------------------------

    def _meta(self, customer: Optional[str], feature: Optional[str], meta: Optional[Dict[str, Any]]) -> Dict[str, Any]:
        out = dict(meta or {})
        customer = customer if customer is not None else self.customer
        feature = feature if feature is not None else self.feature
        if customer is not None:
            out['customer'] = customer
        if feature is not None:
            out['feature'] = feature
        return out

    def _target(self, found: Dict[str, Any], headers: Dict[str, str]) -> str:
        """
        The provider for a provider SDK's request (the router module decides, from the catalog): it goes where the SDK
        sent it, priced as the provider at that host, with the router's key for that provider, else the key the
        request carries (for that host only), else none.
        """
        doc = self.ready()
        key = headers.get('x-api-key') or headers.get('x-goog-api-key') or ''
        if not key and headers.get('authorization', '').lower().startswith('bearer '):
            key = headers['authorization'][7:].strip()
        carried = None
        if key and self.request_keys:
            carried = f"key-{hashlib.sha256(key.encode('utf-8')).hexdigest()[:12]}"
            doc.secret(carried, key, [found['host']])
        origin = found['base'].split('/', 3)
        self._limitr.allow_network_host('/'.join(origin[:3]), doc)
        return doc.call('LimitrRouter.target', [found['format'], found['base'], found['host'], self._keyed(), carried])

    def ready(self) -> 'Doc':
        """
        The policy's document, with the AI package and the router module loaded, and this router's providers, hosts,
        and keys given (once per document: a Limitr Cloud policy can replace the document).
        """
        from .engine import _router
        limitr = self._limitr
        doc = limitr.doc
        if doc.get('LimitrRouter') is None:
            doc.ai()
            def setup(d: 'Doc') -> None:
                d.call('LimitrRouter.load', [])
                limitr._apply_router_catalog(d)   # a live catalog from Limitr Cloud, if one came
                # the tools router.run's requests give, written in Python: async, so a tool runs with the document let
                # go and can call this policy (Ex. read a customer's usage) while the run waits for it
                d.lib('LimitrTools', 'run', _run_tool, True)
            limitr.module('LimitrRouter', _router(), setup)
            doc = limitr.doc
        if id(doc) not in self._configured:
            self._configured.append(id(doc))
            for name, hosts in self.hosts.items():
                doc.call('LimitrRouter.set_hosts', [name, list(hosts)])
            for name, given in self.providers.items():
                settings = {'run': given} if callable(given) else dict(given)
                if callable(settings.get('run')):
                    # a model of the app's own: the document calls it as a provider the host runs
                    doc.ai_provider(name, settings.pop('run'))
                    settings['adapter'] = 'host'
                    settings['host'] = name
                doc.call('LimitrRouter.configure', [name, settings])
            self._give_keys(doc)
            if self._stop_keyring is None:
                # the keyring opened or closed (Ex. Limitr Cloud revoked an unlock key): give this router's keys again
                configured = self._configured
                router = weakref.ref(self)

                def changed(d: 'Doc') -> None:
                    r = router()
                    if r is not None and id(d) in configured:
                        r._give_keys(d)
                self._stop_keyring = limitr.on_keyring(changed)
        return doc

    def _keyed(self) -> List[str]:
        """The providers this router has keys for: its own `keys`, then the engine's keyring's."""
        return list(dict.fromkeys(list(self.keys) + self._limitr.keyring_names()))

    def _give_keys(self, doc: 'Doc') -> None:
        """
        Give the document this router's own keys (each for its provider's hosts, and winning over the keyring's), and
        let the policy reach the hosts of the providers it has keys for.
        """
        limitr = self._limitr
        for name in limitr.keyring_names():
            if name in self.keys:
                continue
            for host in doc.call('LimitrRouter.hosts', [name]) or []:
                limitr.allow_network_host(f'https://{host}', doc)
        for provider, key in self.keys.items():
            hosts = doc.call('LimitrRouter.hosts', [provider])
            doc.secret(provider, key, hosts)
            for host in hosts:
                limitr.allow_network_host(f'https://{host}', doc)

    def _run(self, path: str, args: List[Any]) -> Any:
        """
        Run a router function with the router's time limit (seconds; None for none). When the engine throws the AI
        package's error (a dict with `kind`), it's raised as a LimitrRouterError.
        """
        doc = self.ready()
        try:
            return doc.call(path, args, timeout=float('inf') if self.timeout is None else self.timeout)
        except StofError as error:
            locked = self._locked_key(error)
            if locked is not None:
                raise locked from None
            value = getattr(error, 'value', None)
            if isinstance(value, dict) and 'kind' in value:
                raise LimitrRouterError(value) from None
            raise

    def _locked_key(self, error: Exception) -> Optional['LimitrRouterError']:
        """A call that failed for want of a key the keyring gave and has locked since: an 'auth' error saying why."""
        match = re.search(r"no key named '([^']+)'", str(error))
        reason = self._limitr.keyring_locked(match.group(1)) if match else None
        if reason is None:
            return None
        return LimitrRouterError({'kind': 'auth', 'retry': False,
                                  'message': f"the keyring's '{match.group(1)}' key is locked: {reason}"})


def _plain_answer(answer: Any) -> Any:
    """An SDK's answer object (pydantic, as Anthropic's and OpenAI's are) as a dict; a dict as it is."""
    if isinstance(answer, dict) or answer is None:
        return answer or {}
    for method in ('model_dump', 'to_dict', 'dict'):
        dump = getattr(answer, method, None)
        if callable(dump):
            try:
                return dump(mode='json') if method == 'model_dump' else dump()
            except TypeError:
                return dump()
    raise TypeError(f'run_tools takes a dict or an SDK answer object, not {type(answer).__name__}')


class LimitrServer:
    """A running `router.listen` server: its `url` (for a client's base URL) and `port`; `close()` stops it."""

    _HOP = {'host', 'connection', 'content-length', 'accept-encoding', 'transfer-encoding', 'keep-alive'}

    def __init__(self, router: LimitrRouter, port: int, host: str, upstream: Optional[str]):
        import http.server

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = 'HTTP/1.0'   # the response ends when the connection closes: a stream is written as it comes

            def _handle(self) -> None:
                length = int(self.headers.get('content-length') or 0)
                body = self.rfile.read(length) if length else b''
                path = self.path
                base = (upstream or LimitrServer.upstream(path)).rstrip('/')
                headers = {k: v for k, v in self.headers.items() if k.lower() not in LimitrServer._HOP}
                try:
                    answer = router.forward(base + path, body, headers)
                    if answer is None:
                        answer = LimitrServer.passthrough(self.command, base + path, body, headers)
                except Exception as error:   # noqa: BLE001 - the client gets an error in the provider's shape
                    message = json.dumps({'type': 'error', 'error': {'type': 'api_error', 'message': f'limitr router: {error}'}})
                    answer = {'status': 502, 'headers': {'content-type': 'application/json'}, 'body': message.encode('utf-8')}
                self.send_response(answer['status'])
                for name, value in answer['headers'].items():
                    if name.lower() not in LimitrServer._HOP and name.lower() != 'content-encoding':
                        self.send_header(name, value)
                self.end_headers()
                chunks = answer.get('chunks')
                if chunks is None:
                    self.wfile.write(answer.get('body') or b'')
                    return
                try:
                    for chunk in chunks:
                        self.wfile.write(chunk)
                        self.wfile.flush()
                except (BrokenPipeError, ConnectionResetError):
                    pass   # the client went away: closing the chunks closes the call
                finally:
                    chunks.close()

            do_GET = do_POST = do_PUT = do_DELETE = do_PATCH = _handle

            def log_message(self, *args: Any) -> None:
                pass

        self._server = http.server.ThreadingHTTPServer((host, port), Handler)
        self._server.daemon_threads = True
        self.port: int = self._server.server_address[1]
        self.url: str = f"http://{f'[{host}]' if ':' in host else host}:{self.port}"
        self._thread = threading.Thread(target=self._server.serve_forever, name='limitr-router-listen', daemon=True)
        self._thread.start()

    @staticmethod
    def upstream(path: str) -> str:
        """The provider a request goes to, by its path."""
        if path.startswith('/v1beta/'):
            return 'https://generativelanguage.googleapis.com'
        if re.match(r'^/v1/(chat/completions|responses|completions|embeddings)', path):
            return 'https://api.openai.com'
        return 'https://api.anthropic.com'

    @staticmethod
    def passthrough(method: str, url: str, body: bytes, headers: Dict[str, str]) -> Dict[str, Any]:
        """A request that isn't a model call (Ex. listing models), sent on as it is."""
        import urllib.error
        import urllib.request
        request = urllib.request.Request(url, data=body or None, headers=headers, method=method)
        try:
            with urllib.request.urlopen(request, timeout=60) as response:
                return {'status': response.status, 'headers': dict(response.headers.items()), 'body': response.read()}
        except urllib.error.HTTPError as error:
            return {'status': error.code, 'headers': dict(error.headers.items()), 'body': error.read()}

    def close(self) -> None:
        """Stop the server."""
        self._server.shutdown()
        self._server.server_close()

    def __enter__(self) -> 'LimitrServer':
        return self

    def __exit__(self, *exc: Any) -> None:
        self.close()


class _Chunks:
    """A forwarded stream's server-sent event text, as bytes, as it arrives. Closing it early closes the call."""

    def __init__(self, router: LimitrRouter, stream: Any):
        self._router = router
        self._stream = stream
        self._done = False

    def __iter__(self) -> Iterator[bytes]:
        while not self._done:
            text = self._router._run('LimitrRouter.forward_next', [self._stream])
            if text is None:
                self._done = True
                return
            yield text.encode('utf-8')

    def close(self) -> None:
        if not self._done:
            self._done = True
            try:
                self._router._run('LimitrRouter.forward_close', [self._stream])
            except Exception:
                pass


def _library(name: str) -> Any:
    """The HTTP library module by name ('httpx2', 'httpx', or 'auto': httpx2 when it's installed, else httpx)."""
    import importlib
    if name == 'auto':
        try:
            return importlib.import_module('httpx2')
        except ImportError:
            name = 'httpx'
    try:
        return importlib.import_module(name)
    except ImportError:
        raise ImportError(f"the router's HTTP client needs {name} (pip install {name}); provider SDKs install theirs") from None


def _transport(hx: Any, router: LimitrRouter) -> Any:
    """A transport for `hx` (httpx or httpx2): model API requests through the router, anything else over the network."""

    class Stream(hx.SyncByteStream):
        def __init__(self, chunks: _Chunks) -> None:
            self._chunks = chunks

        def __iter__(self) -> Iterator[bytes]:
            return iter(self._chunks)

        def close(self) -> None:
            self._chunks.close()

    class Transport(hx.BaseTransport):
        def __init__(self) -> None:
            self._passthrough = hx.HTTPTransport()

        def handle_request(self, request: Any) -> Any:
            answer = router.forward(str(request.url), request.read(), dict(request.headers))
            if answer is None:
                return self._passthrough.handle_request(request)
            if 'chunks' in answer:
                return hx.Response(answer['status'], headers=answer['headers'], stream=Stream(answer['chunks']))
            return hx.Response(answer['status'], headers=answer['headers'], content=answer['body'])

        def close(self) -> None:
            self._passthrough.close()

    return Transport()


def _async_transport(hx: Any, router: LimitrRouter) -> Any:
    """The same for an async client: the engine runs on a worker thread, so the event loop keeps going."""
    import asyncio

    class Stream(hx.AsyncByteStream):
        def __init__(self, chunks: _Chunks) -> None:
            self._chunks = chunks

        async def __aiter__(self) -> Any:
            it = iter(self._chunks)
            while True:
                chunk = await asyncio.to_thread(next, it, None)
                if chunk is None:
                    return
                yield chunk

        async def aclose(self) -> None:
            await asyncio.to_thread(self._chunks.close)

    class Transport(hx.AsyncBaseTransport):
        def __init__(self) -> None:
            self._passthrough = hx.AsyncHTTPTransport()

        async def handle_async_request(self, request: Any) -> Any:
            body = await request.aread()
            answer = await asyncio.to_thread(router.forward, str(request.url), body, dict(request.headers))
            if answer is None:
                return await self._passthrough.handle_async_request(request)
            if 'chunks' in answer:
                return hx.Response(answer['status'], headers=answer['headers'], stream=Stream(answer['chunks']))
            return hx.Response(answer['status'], headers=answer['headers'], content=answer['body'])

        async def aclose(self) -> None:
            await self._passthrough.aclose()

    return Transport()
