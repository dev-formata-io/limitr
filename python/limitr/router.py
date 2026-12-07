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
  Anthropic's) or httpx (Ex. OpenAI's); the client is made with the one the SDK uses (`library`).

Each router call holds the policy's document while it runs (its network waits included), so calls from other
threads wait for it: fine for scripts and single-threaded apps; a busy multi-threaded server should give the router
its own process for now.
"""

from __future__ import annotations

import hashlib
import json
import re
from typing import TYPE_CHECKING, Any, Dict, Iterator, List, Optional, Tuple
from urllib.parse import unquote

if TYPE_CHECKING:
    from pystof import Doc
    from .engine import Limitr


#: The hosts of the providers the router knows (keys go only to these, and the policy may reach them).
PROVIDER_HOSTS: Dict[str, List[str]] = {
    'anthropic': ['api.anthropic.com'],
    'openai': ['api.openai.com'],
    'gemini': ['generativelanguage.googleapis.com'],
}

#: A provider format: the catalog's provider for it, and the adapter that speaks it.
FORMATS: Dict[str, Tuple[str, str]] = {
    'anthropic': ('anthropic', 'anthropic'),
    'openai': ('openai', 'openai'),
    'openai_chat': ('openai', 'openai_chat'),
    'gemini': ('gemini', 'gemini'),
}

_GEMINI = re.compile(r'/models/([^/:]+):(generateContent|streamGenerateContent|countTokens)$')


def route(path: str) -> Optional[Dict[str, Any]]:
    """A model API request's format, from its URL path, or None for anything else (it goes out as it is)."""
    if path.endswith('/v1/messages'):
        return {'format': 'anthropic', 'count': False}
    if path.endswith('/v1/messages/count_tokens'):
        return {'format': 'anthropic', 'count': True}
    if path.endswith('/v1/responses'):
        return {'format': 'openai', 'count': False}
    if path.endswith('/v1/responses/input_tokens'):
        return {'format': 'openai', 'count': True}
    if path.endswith('/chat/completions'):
        return {'format': 'openai_chat', 'count': False}
    found = _GEMINI.search(path)
    if found:
        return {'format': 'gemini', 'count': found.group(2) == 'countTokens', 'model': unquote(found.group(1)),
                'stream': found.group(2) == 'streamGenerateContent'}
    return None


class LimitrRouter:
    """
    Limitr Router: model calls under the policy's router (policy.router), on the provider's own API. Made by
    `Limitr.router(..)`; each router has its own defaults (customer, feature, keys) and they share the policy.
    """

    def __init__(self, limitr: 'Limitr', keys: Optional[Dict[str, str]] = None,
                 hosts: Optional[Dict[str, List[str]]] = None, providers: Optional[Dict[str, Dict[str, Any]]] = None,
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

    # ------------------------------------------------------------------------------------------------------------
    # Calls
    # ------------------------------------------------------------------------------------------------------------

    def chat(self, request: Dict[str, Any], customer: Optional[str] = None, feature: Optional[str] = None,
             meta: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        """
        A request in the common format (`model` is 'provider/model', Ex. 'anthropic/claude-sonnet-5-5'): the response
        (`text`, `message`, `tool_calls`, `stop`, `usage`). Raises ValueError with the AI package's error (a refusal is
        the kind 'denied', with its reason).
        """
        return self._run('LimitrRouter.chat', [request, self._meta(customer, feature, meta)])

    def stream(self, request: Dict[str, Any], customer: Optional[str] = None, feature: Optional[str] = None,
               meta: Optional[Dict[str, Any]] = None) -> Iterator[Dict[str, Any]]:
        """
        A request in the common format, streamed: each event as it arrives (`type`: start, text, thinking, tool_call,
        usage, stop, ...). Stopping early (break, or closing the generator) closes the call, so what the policy held
        is released.
        """
        call = self._run('LimitrRouter.stream', [request, self._meta(customer, feature, meta)])
        done = False
        try:
            while True:
                event = self._run('LimitrRouter.next', [call])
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

    def forward(self, path: str, body: bytes, headers: Dict[str, str]) -> Optional[Dict[str, Any]]:
        """
        A provider SDK's request (its URL path, body, and headers): the answer, as `status`, `headers`, and `body`
        (bytes) or `chunks` (an iterator of bytes, for a stream; close it to stop early). None for a path that isn't a
        model API (send it as it is). `x-limitr-customer` and `x-limitr-feature` headers say who it's for.
        """
        found = route(path)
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
        meta = self._meta(lower.get('x-limitr-customer'), lower.get('x-limitr-feature'), None)
        provider = self._provider_for(found['format'], lower)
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

    def http_client(self, library: str = 'auto', **kwargs: Any) -> Any:
        """
        An HTTP client for a provider's SDK (Ex. `anthropic.Anthropic(http_client=router.http_client())`): model API
        requests go through the policy; anything else goes out as it is. `library` is the SDK's HTTP library:
        'httpx2' (Ex. Anthropic's SDK), 'httpx' (Ex. OpenAI's), or 'auto' (httpx2 when it's installed, else httpx).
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

    def _hosts_of(self, provider: str) -> List[str]:
        return self.hosts.get(provider) or PROVIDER_HOSTS.get(provider, [])

    def _provider_for(self, format: str, headers: Dict[str, str]) -> str:
        """
        The provider to send a forwarded request to: the format's own (with the router's key), or, when the router has
        no key for it and the request carries one, a provider for that key (named for its hash, priced as the format's).
        """
        provider, adapter = FORMATS[format]
        if provider in self.keys or not self.request_keys:
            return provider
        key = headers.get('x-api-key') or headers.get('x-goog-api-key') or ''
        if not key and headers.get('authorization', '').lower().startswith('bearer '):
            key = headers['authorization'][7:].strip()
        if not key:
            return provider
        name = f"{provider}-key-{hashlib.sha256(key.encode('utf-8')).hexdigest()[:12]}"
        doc = self.ready()
        hosts = self._hosts_of(provider)
        doc.secret(name, key, hosts)
        for host in hosts:
            self._limitr.allow_network_host(f'https://{host}', doc)
        if not doc.call('LimitrRouter.has_provider', [name]):
            config = {**self.providers.get(provider, {}), 'adapter': adapter, 'key': name, 'catalog': provider}
            doc.call('LimitrRouter.provider', [name, config])
        return name

    def ready(self) -> 'Doc':
        """
        The policy's document, with the AI package and the router module loaded, and this router's providers, keys,
        and hosts given (once per document: a Limitr Cloud policy can replace the document).
        """
        from .engine import _router
        limitr = self._limitr
        doc = limitr.doc
        if doc.get('LimitrRouter') is None:
            doc.ai()
            limitr.module('LimitrRouter', _router(), lambda d: d.call('LimitrRouter.load', []))
            doc = limitr.doc
        if id(doc) not in self._configured:
            self._configured.append(id(doc))
            for name, config in self.providers.items():
                settings = dict(config)
                if name in self.keys and 'key' not in settings:
                    settings['key'] = name
                if 'adapter' not in settings and name in FORMATS:
                    settings['adapter'] = FORMATS[name][1]
                doc.call('LimitrRouter.provider', [name, settings])
        for provider, key in self.keys.items():
            hosts = self._hosts_of(provider)
            doc.secret(provider, key, hosts)
            for host in hosts:
                limitr.allow_network_host(f'https://{host}', doc)
        return doc

    def _run(self, path: str, args: List[Any]) -> Any:
        """Run a router function with the router's time limit (seconds; None for none)."""
        doc = self.ready()
        if self.timeout is None:
            return doc.call(path, args, timeout=float('inf'))
        return doc.call(path, args, timeout=self.timeout)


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
            answer = router.forward(request.url.path, request.read(), dict(request.headers))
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
            answer = await asyncio.to_thread(router.forward, request.url.path, body, dict(request.headers))
            if answer is None:
                return await self._passthrough.handle_async_request(request)
            if 'chunks' in answer:
                return hx.Response(answer['status'], headers=answer['headers'], stream=Stream(answer['chunks']))
            return hx.Response(answer['status'], headers=answer['headers'], content=answer['body'])

        async def aclose(self) -> None:
            await self._passthrough.aclose()

    return Transport()
