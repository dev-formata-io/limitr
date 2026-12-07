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
Tests for Limitr Router in the Python SDK, end to end: the router calls a stand-in Anthropic API over HTTP (on a
thread, on this machine), standalone and through the Anthropic SDK (sync and async), under a policy whose router holds
each call's worst case against a dollar budget and settles what it cost. The router itself is tested in the engine
(src/router/tests). Run: python -m pytest
"""

import asyncio
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from limitr import Limitr

try:
    import anthropic
except ImportError:  # the SDK tests need it (Python 3.10+); the standalone ones don't
    anthropic = None

needs_sdk = pytest.mark.skipif(anthropic is None, reason='needs the anthropic package')

POLICY = '''
policy: {
    credits: { dollar: { label: 'Dollar' } }
    plans: { starter: { default: true, entitlements: { spend: { limit: { credit: 'dollar', value: 0.01 } } } } }
    router: {
        fn before(call: obj) -> unknown {
            call.cap(call.tokens_for(call.policy.allowance(call.customer, 'spend')));
            const hold = call.policy.reserve(call.customer, 'spend', call.worst_case());
            if (hold == null) return 'over budget';
            call.data.insert('hold', hold);
            null
        }
        fn after(call: obj) { call.policy.settle(call.customer, 'spend', call.data.get('hold'), call.cost); }
        fn error(call: obj) {
            const hold = call.data.get('hold');
            if (hold != null) call.policy.release(call.customer, 'spend', hold);
        }
    }
}'''


class FakeAnthropic:
    """A stand-in for the Anthropic API: answers /v1/messages (whole or streamed) with the usage given, and records requests."""

    def __init__(self, input_tokens=1000, output_tokens=100, text='Hello there'):
        self.requests = []
        api = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                params = json.loads(self.rfile.read(int(self.headers.get('content-length') or 0)) or b'{}')
                api.requests.append({'path': self.path, 'key': self.headers.get('x-api-key'), 'params': params})
                usage = {'input_tokens': input_tokens, 'output_tokens': output_tokens,
                         'cache_creation_input_tokens': 0, 'cache_read_input_tokens': 0}
                message = {'id': f'msg_{len(api.requests)}', 'type': 'message', 'role': 'assistant',
                           'model': params.get('model'), 'content': [{'type': 'text', 'text': text}],
                           'stop_reason': 'end_turn', 'stop_sequence': None, 'usage': usage}
                if not params.get('stream'):
                    body = json.dumps(message).encode()
                    self.send_response(200)
                    self.send_header('content-type', 'application/json')
                    self.send_header('content-length', str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                self.send_response(200)
                self.send_header('content-type', 'text/event-stream')
                self.end_headers()

                def send(event, data):
                    self.wfile.write(f'event: {event}\ndata: {json.dumps({"type": event, **data})}\n\n'.encode())

                send('message_start', {'message': {**message, 'content': [], 'stop_reason': None,
                                                   'usage': {**usage, 'output_tokens': 0}}})
                send('content_block_start', {'index': 0, 'content_block': {'type': 'text', 'text': ''}})
                for word in text.split(' '):
                    piece = word if word == text.split(' ')[-1] else word + ' '
                    send('content_block_delta', {'index': 0, 'delta': {'type': 'text_delta', 'text': piece}})
                send('content_block_stop', {'index': 0})
                send('message_delta', {'delta': {'stop_reason': 'end_turn', 'stop_sequence': None},
                                       'usage': {'output_tokens': output_tokens}})
                send('message_stop', {})

        self.server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.host = f'127.0.0.1:{self.server.server_address[1]}'
        self.url = f'http://{self.host}'
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self):
        self.server.shutdown()


def setup(customers, api=None, **router):
    api = api or FakeAnthropic()
    policy = Limitr(POLICY)
    policy.doc.allow_private_network()   # the stand-in API is on this machine
    for customer in customers:
        policy.ensure_customer(customer)
    router = policy.router(providers={'anthropic': {'url': api.url}}, hosts={'anthropic': [api.host]}, **router)
    return api, policy, router


def spent(policy, customer):
    return round(policy.value(customer, 'spend'), 9)


REQUEST = {'model': 'anthropic/claude-sonnet-5-5', 'messages': [{'role': 'user', 'content': 'Hi'}]}


def test_chat_calls_the_provider_with_the_routers_key_and_settles():
    api, policy, router = setup(['acme'], keys={'anthropic': 'sk-router'}, customer='acme')
    response = router.chat(REQUEST)
    assert response['text'] == 'Hello there'
    assert api.requests[0]['key'] == 'sk-router', 'the key went to the provider (and only there)'
    assert spent(policy, 'acme') == 0.003, '1,000 input at $2 and 100 output at $10 per million'
    api.close()


def test_stream_gives_events_and_stopping_early_releases_the_hold():
    api, policy, router = setup(['acme'], keys={'anthropic': 'sk-router'})
    text = ''.join(event['text'] for event in router.stream(REQUEST, customer='acme') if event['type'] == 'text')
    assert text == 'Hello there'
    assert spent(policy, 'acme') == 0.003
    for event in router.stream(REQUEST, customer='acme'):
        if event['type'] == 'start':
            break
    assert spent(policy, 'acme') == 0.003, 'the call stopped early spent nothing'
    assert round(policy.allowance('acme', 'spend'), 9) == 0.007, 'and holds nothing'
    api.close()


@needs_sdk
def test_the_anthropic_sdk_through_the_router_uses_its_own_key():
    api, policy, router = setup(['acme'])
    client = anthropic.Anthropic(api_key='sk-request', http_client=router.http_client(),
                                 default_headers={'x-limitr-customer': 'acme'})
    message = client.messages.create(model='claude-sonnet-5-5', max_tokens=200,
                                     messages=[{'role': 'user', 'content': 'Hi'}])
    assert message.content[0].text == 'Hello there'
    assert message.usage.output_tokens == 100
    assert api.requests[0]['key'] == 'sk-request', "the SDK's key, carried by its request"
    assert spent(policy, 'acme') == 0.003
    api.close()


@needs_sdk
def test_the_anthropic_sdk_streams_through_the_router():
    api, policy, router = setup(['acme'])
    client = anthropic.Anthropic(api_key='sk-request', http_client=router.http_client(),
                                 default_headers={'x-limitr-customer': 'acme'})
    stream = client.messages.create(model='claude-sonnet-5-5', max_tokens=200, stream=True,
                                    messages=[{'role': 'user', 'content': 'Hi'}])
    text = ''.join(event.delta.text for event in stream if event.type == 'content_block_delta')
    assert text == 'Hello there'
    assert spent(policy, 'acme') == 0.003
    api.close()


@needs_sdk
def test_the_async_anthropic_sdk_through_the_router():
    api, policy, router = setup(['acme'])

    async def ask():
        client = anthropic.AsyncAnthropic(api_key='sk-request', http_client=router.async_http_client(),
                                          default_headers={'x-limitr-customer': 'acme'})
        whole = await client.messages.create(model='claude-sonnet-5-5', max_tokens=200,
                                             messages=[{'role': 'user', 'content': 'Hi'}])
        stream = await client.messages.create(model='claude-sonnet-5-5', max_tokens=200, stream=True,
                                              messages=[{'role': 'user', 'content': 'Hi'}])
        text = ''.join([event.delta.text async for event in stream if event.type == 'content_block_delta'])
        return whole.content[0].text, text

    assert asyncio.run(ask()) == ('Hello there', 'Hello there')
    assert spent(policy, 'acme') == 0.006
    api.close()


@needs_sdk
def test_over_budget_is_the_sdks_permission_error_and_the_provider_is_never_called():
    api, _, router = setup(['acme'], api=FakeAnthropic(input_tokens=1000, output_tokens=700))
    client = anthropic.Anthropic(api_key='sk-request', http_client=router.http_client(),
                                 default_headers={'x-limitr-customer': 'acme'}, max_retries=0)
    params = {'model': 'claude-sonnet-5-5', 'max_tokens': 1000, 'messages': [{'role': 'user', 'content': 'Hi'}]}
    client.messages.create(**params)   # $0.002 + $0.007: $0.001 left
    client.messages.create(**params)   # capped to what's left
    assert api.requests[1]['params']['max_tokens'] < 100
    with pytest.raises(anthropic.PermissionDeniedError, match='over budget'):
        client.messages.create(**params)
    assert len(api.requests) == 2
    api.close()
