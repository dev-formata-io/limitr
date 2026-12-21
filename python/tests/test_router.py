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
Limitr Router through each provider SDK, end to end. The router's logic (pricing, hooks, routing, the catalog) is tested
in the engine (src/router/tests); these test the handoff with each SDK: requests in each provider format, keys,
streams, refusals, and events. A stand-in provider API runs on this machine, and the provider walk covers every
provider in the catalog, so a new provider file is tested here without a new test. The TypeScript SDK has the same
tests (typescript/recipes/router). Run: python -m pytest
"""

import asyncio
import datetime
import json
import re
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from limitr import Limitr, LimitrRouterError
from pystof import Doc

try:
    import anthropic
except ImportError:  # the SDK tests need it (Python 3.10+); the standalone ones don't
    anthropic = None
try:
    import openai
except ImportError:
    openai = None

needs_sdks = pytest.mark.skipif(anthropic is None or openai is None, reason='needs the anthropic and openai packages')


class FakeAPI:
    """
    A stand-in provider API: Anthropic Messages, OpenAI Responses and Chat Completions (whole or streamed), and Gemini
    generateContent, each answering `text` with the usage given. Records each request (path, key, and body). `delay`
    (seconds) is how long it thinks before answering.
    """

    def __init__(self, input_tokens=1000, output_tokens=100, text='Hello there', fail=None, delay=0, tool_args=None):
        self.requests = []
        api = self
        words = [word + ' ' for word in text.split(' ')[:-1]] + [text.split(' ')[-1]]

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def json(self, value, status=200):
                body = json.dumps(value).encode()
                self.send_response(status)
                self.send_header('content-type', 'application/json')
                self.send_header('content-length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def sse(self):
                self.send_response(200)
                self.send_header('content-type', 'text/event-stream')
                self.end_headers()

            def send(self, event, data):
                text = data if isinstance(data, str) else json.dumps(data)
                self.wfile.write(((f'event: {event}\n' if event else '') + f'data: {text}\n\n').encode())
                self.wfile.flush()

            def do_POST(self):
                params = json.loads(self.rfile.read(int(self.headers.get('content-length') or 0)) or b'{}')
                key = self.headers.get('x-api-key') or self.headers.get('x-goog-api-key') or \
                    (self.headers.get('authorization') or '').replace('Bearer ', '')
                api.requests.append({'path': self.path, 'key': key, 'params': params})
                if fail:
                    return self.json({'type': 'error', 'error': {'type': 'rate_limit_error', 'message': fail}}, 429)
                time.sleep(delay)
                path = self.path.split('?')[0]
                if path.endswith('/v1/messages'):
                    usage = {'input_tokens': input_tokens, 'output_tokens': output_tokens,
                             'cache_creation_input_tokens': 0, 'cache_read_input_tokens': 0}
                    message = {'id': 'msg_1', 'type': 'message', 'role': 'assistant', 'model': params.get('model'),
                               'content': [{'type': 'text', 'text': text}], 'stop_reason': 'end_turn',
                               'stop_sequence': None, 'usage': usage}
                    answered = any(isinstance(m.get('content'), list) and any(p.get('type') == 'tool_result' for p in m['content'])
                                   for m in params.get('messages') or [])
                    if tool_args and params.get('tools') and not answered and not params.get('stream'):
                        # with tool_args, a request that offers tools and has no tool result yet calls its first tool
                        return self.json({**message, 'stop_reason': 'tool_use', 'content': [
                            {'type': 'tool_use', 'id': 'toolu_1', 'name': params['tools'][0]['name'], 'input': tool_args}]})
                    if not params.get('stream'):
                        return self.json(message)
                    self.sse()
                    self.send('message_start', {'type': 'message_start', 'message': {
                        **message, 'content': [], 'stop_reason': None, 'usage': {**usage, 'output_tokens': 0}}})
                    self.send('content_block_start', {'type': 'content_block_start', 'index': 0,
                                                      'content_block': {'type': 'text', 'text': ''}})
                    for word in words:
                        self.send('content_block_delta', {'type': 'content_block_delta', 'index': 0,
                                                          'delta': {'type': 'text_delta', 'text': word}})
                    self.send('content_block_stop', {'type': 'content_block_stop', 'index': 0})
                    self.send('message_delta', {'type': 'message_delta', 'usage': {'output_tokens': output_tokens},
                                                'delta': {'stop_reason': 'end_turn', 'stop_sequence': None}})
                    return self.send('message_stop', {'type': 'message_stop'})
                if path.endswith('/responses'):
                    item = {'id': 'msg_1', 'type': 'message', 'status': 'completed', 'role': 'assistant',
                            'content': [{'type': 'output_text', 'text': text, 'annotations': []}]}
                    usage = {'input_tokens': input_tokens, 'input_tokens_details': {'cached_tokens': 0},
                             'output_tokens': output_tokens, 'output_tokens_details': {'reasoning_tokens': 0},
                             'total_tokens': input_tokens + output_tokens}
                    response = {'id': 'resp_1', 'object': 'response', 'created_at': 1796400000, 'status': 'completed',
                                'model': params.get('model'), 'output': [item], 'usage': usage, 'error': None,
                                'incomplete_details': None}
                    if not params.get('stream'):
                        return self.json(response)
                    self.sse()
                    sequence = iter(range(100))

                    def event(kind, data):
                        self.send(kind, {'type': kind, **data, 'sequence_number': next(sequence)})

                    event('response.created', {'response': {**response, 'status': 'in_progress', 'output': [], 'usage': None}})
                    event('response.output_item.added', {'output_index': 0, 'item': {**item, 'status': 'in_progress', 'content': []}})
                    event('response.content_part.added', {'item_id': 'msg_1', 'output_index': 0, 'content_index': 0,
                                                          'part': {'type': 'output_text', 'text': '', 'annotations': []}})
                    for word in words:
                        event('response.output_text.delta', {'item_id': 'msg_1', 'output_index': 0, 'content_index': 0,
                                                             'delta': word, 'logprobs': []})
                    event('response.output_text.done', {'item_id': 'msg_1', 'output_index': 0, 'content_index': 0,
                                                        'text': text, 'logprobs': []})
                    event('response.output_item.done', {'output_index': 0, 'item': item})
                    return event('response.completed', {'response': response})
                if path.endswith('/chat/completions'):
                    usage = {'prompt_tokens': input_tokens, 'completion_tokens': output_tokens,
                             'total_tokens': input_tokens + output_tokens, 'prompt_tokens_details': {'cached_tokens': 0}}
                    base = {'id': 'chatcmpl_1', 'created': 1796400000, 'model': params.get('model')}
                    if not params.get('stream'):
                        return self.json({**base, 'object': 'chat.completion', 'usage': usage, 'choices': [
                            {'index': 0, 'message': {'role': 'assistant', 'content': text}, 'finish_reason': 'stop'}]})
                    self.sse()

                    def chunk(choices, **more):
                        self.send(None, {**base, 'object': 'chat.completion.chunk', 'choices': choices, **more})

                    for word in words:
                        chunk([{'index': 0, 'delta': {'role': 'assistant', 'content': word}, 'finish_reason': None}])
                    chunk([{'index': 0, 'delta': {}, 'finish_reason': 'stop'}])
                    chunk([], usage=usage)
                    return self.send(None, '[DONE]')
                if re.search(r'/models/[^/]+:generateContent$', path):
                    return self.json({'candidates': [{'content': {'role': 'model', 'parts': [{'text': text}]},
                                                      'finishReason': 'STOP', 'index': 0}],
                                      'usageMetadata': {'promptTokenCount': input_tokens,
                                                        'candidatesTokenCount': output_tokens,
                                                        'totalTokenCount': input_tokens + output_tokens}})
                self.send_response(404)
                self.end_headers()

        self.server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.host = f'127.0.0.1:{self.server.server_address[1]}'
        self.url = f'http://{self.host}'
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self):
        self.server.shutdown()


#: No hooks: every call is allowed and priced (and a model the catalog doesn't have, at a stand-in price).
OPEN = '''policy: { plans: { free: { default: true, entitlements: {} } }
    router: { unknown: 'price', unknown_prices: { input: 1, output: 1 } } }'''

#: Keeps each customer to $0.01: caps output at what's left, holds the worst case, settles the cost.
BUDGET = '''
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


# Two calls a minute; a refusal says when the next one can go (`retry_after`, in seconds), from the meter's next reset.
LIMITED = '''
policy: {
    credits: { request: { label: 'Request' } }
    plans: { free: { default: true, entitlements: { chat: { limit: { credit: 'request', value: 2, resets: true, reset_inc: 1min } } } } }
    router: {
        fn before(call: obj) -> unknown {
            if (call.policy.allow(call.customer, 'chat', 1)) return null;
            const wait = call.policy.resets(call.customer, 'chat') - Time::now();
            {'message': 'two calls a minute', 'retry_after': Num::ceil(wait as s) as int}
        }
    }
}'''

# The same limit refused as a rate limit (`kind: 'rate_limit'`): the SDK gets the provider's 429, not a 403.
RATE_LIMITED = LIMITED.replace("as int}", "as int, 'kind': 'rate_limit'}")

# One call a second, refused as a rate limit: an SDK that retries waits out `retry-after` and the call goes through.
EVERY_SECOND = RATE_LIMITED.replace('value: 2', 'value: 1').replace('reset_inc: 1min', 'reset_inc: 1s')


# The default hooks, declared: two requests a minute and a cent of spend, with no hook written.
DECLARED = '''
policy: {
    credits: { request: { label: 'Request' } }
    plans: { free: { default: true, entitlements: {
        calls: { limit: { credit: 'request', value: 2, resets: true, reset_inc: 1min } }
        spend: { limit: { credit: 'usd', value: 0.01 } }
    } } }
    router: { requests: 'calls', cost: 'spend' }
}'''


def setup(source, customers, **init):
    """A policy, its customers, and a router (with `init`); the policy's router-call events land in `events`."""
    policy = Limitr(source) if source is not None else Limitr()
    policy.doc.allow_private_network()   # the stand-in API is on this machine
    for customer in customers:
        policy.ensure_customer(customer)
    events = []

    def handler(name, value):
        if name == 'router-call':
            events.append(json.loads(value) if isinstance(value, str) else value)

    policy.add_handler('test', handler)
    return policy, policy.router(**init), events


def call(adapter, url, router, model, stream=False, key='sk-request', customer='acme', **params):
    """One call through the SDK for a provider format, to the stand-in API at `url` with the SDK's own key: its text."""
    headers = {'x-limitr-customer': customer}
    if adapter == 'anthropic':
        client = anthropic.Anthropic(api_key=key, base_url=url, http_client=router.http_client(),
                                     default_headers=headers, max_retries=0)
        request = {'model': model, 'max_tokens': 200, 'messages': [{'role': 'user', 'content': 'Hi'}], **params}
        if not stream:
            return client.messages.create(**request).content[0].text
        return ''.join(event.delta.text for event in client.messages.create(**request, stream=True)
                       if event.type == 'content_block_delta')
    if adapter == 'gemini':
        # no Gemini SDK here: its REST request, through the router's client the way an SDK's would go
        response = router.http_client().post(f'{url}/models/{model}:generateContent',
                                             headers={'x-goog-api-key': key, **headers},
                                             json={'contents': [{'role': 'user', 'parts': [{'text': 'Hi'}]}]})
        assert response.status_code == 200, response.text
        return response.json()['candidates'][0]['content']['parts'][0]['text']
    client = openai.OpenAI(api_key=key, base_url=url, http_client=router.http_client(), default_headers=headers,
                           max_retries=0)
    if adapter == 'openai':
        request = {'model': model, 'input': 'Hi', **params}
        if not stream:
            return client.responses.create(**request).output_text
        return ''.join(event.delta for event in client.responses.create(**request, stream=True)
                       if event.type == 'response.output_text.delta')
    if adapter == 'openai_chat':
        request = {'model': model, 'messages': [{'role': 'user', 'content': 'Hi'}], **params}
        if not stream:
            return client.chat.completions.create(**request).choices[0].message.content
        return ''.join((chunk.choices[0].delta.content or '') if chunk.choices else ''
                       for chunk in client.chat.completions.create(**request, stream=True))
    raise ValueError(f"no SDK for the '{adapter}' format")


def base(adapter, url):
    """The base URL an SDK for `adapter` uses for a stand-in API at `url`."""
    return url if adapter == 'anthropic' else f'{url}/v1beta' if adapter == 'gemini' else f'{url}/v1'


def prices_today(model):
    """A model's prices today (its last change whose date has come)."""
    today = datetime.datetime.now(datetime.timezone.utc).strftime('%Y-%m-%d')
    current = model
    for change in model.get('changes') or []:
        if change['from'] <= today:
            current = change
    return current['prices']


def test_standalone_chat_and_stream_call_the_provider_with_the_routers_key_and_stopping_early_releases_the_hold():
    api = FakeAPI()
    policy, router, _ = setup(BUDGET, ['acme'], keys={'anthropic': 'sk-router'}, customer='acme',
                              providers={'anthropic': {'url': api.url}}, hosts={'anthropic': [api.host]})
    request = {'model': 'anthropic/claude-sonnet-5-5', 'messages': [{'role': 'user', 'content': 'Hi'}]}
    assert router.chat(request)['text'] == 'Hello there'
    assert api.requests[0]['key'] == 'sk-router', 'the key went to the provider (and only there)'
    assert round(policy.value('acme', 'spend'), 9) == 0.003, '1,000 input at $2 and 100 output at $10 per million'
    assert ''.join(event['text'] for event in router.stream(request) if event['type'] == 'text') == 'Hello there'
    assert round(policy.value('acme', 'spend'), 9) == 0.006
    for event in router.stream(request):
        if event['type'] == 'start':
            break
    assert round(policy.value('acme', 'spend'), 9) == 0.006, 'the call stopped early spent nothing'
    assert round(policy.allowance('acme', 'spend'), 9) == 0.004, 'and holds nothing'
    api.close()


@needs_sdks
def test_every_catalog_provider_through_its_sdk_routed_by_host_whole_and_streamed_priced_from_the_catalog():
    _, reader, _ = setup(OPEN, [])
    providers = 0
    for name, provider in reader.catalog().items():
        ids = list(provider['models'])
        if not ids and not provider.get('free'):
            continue   # priced by the policy (the engine's tests cover it)
        model = ids[0] if ids else 'any-model'
        api = FakeAPI()
        _, router, events = setup(OPEN, ['acme'], hosts={name: [api.host]})
        url = base(provider['adapter'], api.url)
        streams = provider['adapter'] != 'gemini'
        for stream in ([False, True] if streams else [False]):
            assert call(provider['adapter'], url, router, model, stream=stream) == 'Hello there', name
        assert all(request['key'] == 'sk-request' for request in api.requests), f"{name}: the SDK's key went to its host"
        prices = prices_today(provider['models'][model]) if ids else {'input': 0, 'output': 0}
        cost = round((1000 * prices['input'] + 100 * prices['output']) / 1e6, 9)
        assert len(events) == (2 if streams else 1), f'{name}: an event per call, to the app'
        for event in events:
            assert event['provider'] == name
            assert event['model'] == model
            assert round(event["cost"], 9) == cost, f"{name}/{model}: {event}"
        api.close()
        providers += 1
    assert providers >= 8, f'every provider with models, and the local ones ({providers})'


@needs_sdks
def test_the_routers_own_key_goes_only_to_its_providers_hosts():
    mine, elsewhere = FakeAPI(), FakeAPI()
    _, router, events = setup(OPEN, ['acme'], keys={'openai': 'sk-router'}, hosts={'openai': [mine.host]})
    call('openai', f'{mine.url}/v1', router, 'gpt-6.2-sol')
    call('openai', f'{elsewhere.url}/v1', router, 'gpt-6.2-sol')
    assert mine.requests[0]['key'] == 'sk-router', "its provider's host gets the router's key"
    assert elsewhere.requests[0]['key'] == 'sk-request', "another host gets the request's own"
    assert events[0]['provider'] == 'openai'
    assert events[1]['provider'] != 'openai', 'and is priced as a model the catalog does not have'
    mine.close()
    elsewhere.close()


def test_a_keyrings_keys_are_the_routers_opened_with_the_apps_unlock_key_each_only_for_its_sealed_hosts():
    api = FakeAPI()
    policy, router, _ = setup(OPEN, ['acme'], customer='acme', providers={'anthropic': {'url': api.url}},
                              hosts={'anthropic': [api.host]})
    unlock = Doc.unlock_key()
    keyring = Doc.seal_keyring([Doc.unlock_public(unlock)], {
        'anthropic': {'key': 'sk-keyring', 'hosts': [api.host]},
        'openai': {'key': 'sk-elsewhere', 'hosts': ['api.openai.com']},
    })
    assert sorted(policy.keyring(keyring, unlock)) == ['anthropic', 'openai']
    request = {'model': 'anthropic/claude-sonnet-5-5', 'messages': [{'role': 'user', 'content': 'Hi'}]}
    assert router.chat(request)['text'] == 'Hello there'
    assert api.requests[0]['key'] == 'sk-keyring', "the keyring's key went to its provider"
    with pytest.raises(ValueError):
        policy.keyring(keyring, Doc.unlock_key())   # an unlock key it was not sealed to
    assert policy.keyring_names() == [], 'and nothing is left open'
    with pytest.raises(LimitrRouterError) as raised:
        router.chat(request)
    assert raised.value.kind == 'auth' and "keyring's 'anthropic' key is locked" in str(raised.value), 'a call says why'
    assert sorted(policy.keyring(keyring, unlock)) == ['anthropic', 'openai']
    router.chat(request)
    assert api.requests[-1]['key'] == 'sk-keyring', 'open again'
    api.close()


@needs_sdks
def test_a_keyrings_key_goes_through_the_sdk_but_never_to_a_host_it_was_not_sealed_for():
    api = FakeAPI()
    policy, router, _ = setup(OPEN, ['acme'], hosts={'anthropic': [api.host], 'openai': [api.host]})
    unlock = Doc.unlock_key()
    policy.keyring(Doc.seal_keyring([Doc.unlock_public(unlock)], {
        'anthropic': {'key': 'sk-keyring', 'hosts': [api.host]},
        'openai': {'key': 'sk-elsewhere', 'hosts': ['api.openai.com']},
    }), unlock)
    call('anthropic', api.url, router, 'claude-sonnet-5-5')
    assert api.requests[0]['key'] == 'sk-keyring', "the keyring's key, over the request's own"
    call('openai', f'{api.url}/v1', router, 'gpt-6.2-sol')
    assert api.requests[1]['key'] != 'sk-elsewhere', 'a key never goes to a host it was not sealed for'
    api.close()


def test_a_keyring_that_drops_a_key_locks_just_that_one_and_removing_the_keyring_removes_them_all():
    api = FakeAPI()
    policy, router, _ = setup(OPEN, ['acme'], customer='acme',
                              providers={'anthropic': {'url': api.url}, 'openai': {'url': f'{api.url}/v1'}},
                              hosts={'anthropic': [api.host], 'openai': [api.host]})
    unlock = Doc.unlock_key()
    both = {'anthropic': {'key': 'sk-a', 'hosts': [api.host]}, 'openai': {'key': 'sk-o', 'hosts': [api.host]}}
    seen = []
    policy.add_handler('keyring', lambda name, value: seen.append((name, value['names'])) if name.startswith('keyring') else None)
    policy.keyring(Doc.seal_keyring([Doc.unlock_public(unlock)], both), unlock)
    assert policy.keyring(Doc.seal_keyring([Doc.unlock_public(unlock)], {'anthropic': both['anthropic']}), unlock) == ['anthropic']
    assert seen[-1] == ('keyring-locked', ['openai']), 'the key it no longer gives is locked'
    with pytest.raises(LimitrRouterError) as raised:
        router.chat({'model': 'openai/gpt-6.2-sol', 'messages': [{'role': 'user', 'content': 'Hi'}]})
    assert raised.value.kind == 'auth'
    router.chat({'model': 'anthropic/claude-sonnet-5-5', 'messages': [{'role': 'user', 'content': 'Hi'}]})
    assert api.requests[-1]['key'] == 'sk-a', 'the one it still gives works'
    policy.remove_keyring()
    assert (policy.keyring_names(), policy.has_keyring(), policy.keyring_locked('openai')) == ([], False, None)
    assert seen[-1] == ('keyring-locked', ['anthropic'])
    api.close()


def test_policy_code_uses_a_keyring_key_in_its_own_requests_only_on_the_keys_hosts():
    api, other = FakeAPI(), FakeAPI()
    policy = Limitr(OPEN[:OPEN.rindex('}')] + """
        async fn search(url: str) -> int { (await Http::fetch(url, 'post', '{}', bearer = Keyring::secret('search'))).get('status') }
    }""")
    policy.doc.allow_private_network()
    policy.doc.allow_http_hosts([api.host, other.host])
    unlock = Doc.unlock_key()
    policy.keyring(Doc.seal_keyring([Doc.unlock_public(unlock)], {'search': {'key': 'sk-search', 'hosts': [api.host]}}), unlock)
    policy.doc_call('policy.search', f'{api.url}/search')
    assert api.requests[-1]['key'] == 'sk-search'
    with pytest.raises(Exception):
        policy.doc_call('policy.search', f'{other.url}/search')
    assert other.requests == [], 'a request carrying it to another host is never sent'
    api.close()
    other.close()


def test_a_routers_own_key_wins_over_the_keyrings_key_with_the_same_name():
    api = FakeAPI()
    policy, router, _ = setup(OPEN, ['acme'], customer='acme', keys={'anthropic': 'sk-router'},
                              providers={'anthropic': {'url': api.url}}, hosts={'anthropic': [api.host]})
    unlock = Doc.unlock_key()
    policy.keyring(Doc.seal_keyring([Doc.unlock_public(unlock)], {'anthropic': {'key': 'sk-keyring', 'hosts': [api.host]}}), unlock)
    router.chat({'model': 'anthropic/claude-sonnet-5-5', 'messages': [{'role': 'user', 'content': 'Hi'}]})
    assert api.requests[0]['key'] == 'sk-router'
    api.close()


@needs_sdks
def test_a_refusal_is_each_sdks_permission_error_and_the_provider_is_never_called():
    for adapter, provider, model, limit in [('anthropic', 'anthropic', 'claude-sonnet-5-5', 'max_tokens'),
                                            ('openai', 'openai', 'gpt-6.2-sol', 'max_output_tokens'),
                                            ('openai_chat', 'openai', 'gpt-6.2-sol', 'max_completion_tokens')]:
        api = FakeAPI(input_tokens=10, output_tokens=900)
        _, router, _ = setup(BUDGET, ['acme'], hosts={provider: [api.host]})
        url = base(adapter, api.url)
        call(adapter, url, router, model, **{limit: 1000})   # $0.00002 + $0.009: about $0.001 left
        call(adapter, url, router, model, **{limit: 1000})   # capped to what's left
        sent = api.requests[1]['params']
        assert (sent.get('max_tokens') or sent.get('max_output_tokens') or sent.get('max_completion_tokens')) < 100, adapter
        sdk = anthropic if adapter == 'anthropic' else openai
        with pytest.raises(sdk.PermissionDeniedError, match='over budget'):
            call(adapter, url, router, model, **{limit: 1000})
        assert len(api.requests) == 2, f'{adapter}: the refused call never reached the provider'
        api.close()


@needs_sdks
def test_a_refusal_can_say_when_to_try_again_and_the_sdks_error_carries_retry_after():
    for adapter, provider, model in [('anthropic', 'anthropic', 'claude-sonnet-5-5'),
                                     ('openai', 'openai', 'gpt-6.2-sol'),
                                     ('openai_chat', 'openai', 'gpt-6.2-sol')]:
        api = FakeAPI()
        _, router, _ = setup(LIMITED, ['acme'], hosts={provider: [api.host]})
        url = base(adapter, api.url)
        call(adapter, url, router, model)
        call(adapter, url, router, model)
        sdk = anthropic if adapter == 'anthropic' else openai
        with pytest.raises(sdk.PermissionDeniedError, match='two calls a minute') as refused:
            call(adapter, url, router, model)
        wait = int(refused.value.response.headers.get('retry-after') or 0)
        assert 0 < wait <= 60, f'{adapter}: retry-after within the minute ({wait})'
        assert len(api.requests) == 2, f'{adapter}: the refused call never reached the provider'
        api.close()


@needs_sdks
def test_a_rate_limit_refusal_is_the_sdks_rate_limit_error_with_retry_after():
    for adapter, provider, model in [('anthropic', 'anthropic', 'claude-sonnet-5-5'),
                                     ('openai', 'openai', 'gpt-6.2-sol'),
                                     ('openai_chat', 'openai', 'gpt-6.2-sol')]:
        api = FakeAPI()
        _, router, _ = setup(RATE_LIMITED, ['acme'], hosts={provider: [api.host]})
        url = base(adapter, api.url)
        call(adapter, url, router, model)
        call(adapter, url, router, model)
        sdk = anthropic if adapter == 'anthropic' else openai
        with pytest.raises(sdk.RateLimitError, match='two calls a minute') as refused:
            call(adapter, url, router, model)
        wait = int(refused.value.response.headers.get('retry-after') or 0)
        assert 0 < wait <= 60, f'{adapter}: retry-after within the minute ({wait})'
        assert len(api.requests) == 2, f'{adapter}: the refused call never reached the provider'
        api.close()


@needs_sdks
def test_an_sdk_that_retries_waits_out_a_rate_limit_refusal_and_the_call_goes_through():
    api = FakeAPI()
    _, router, events = setup(EVERY_SECOND, ['acme'], hosts={'anthropic': [api.host]})
    client = anthropic.Anthropic(api_key='sk-request', base_url=api.url, http_client=router.http_client(),
                                 default_headers={'x-limitr-customer': 'acme'}, max_retries=2)

    def ask():
        return client.messages.create(model='claude-sonnet-5-5', max_tokens=100,
                                      messages=[{'role': 'user', 'content': 'Hi'}])
    ask()
    started = time.time()
    answer = ask()
    assert answer.content, answer
    assert time.time() - started < 5, f'retried within the wait ({time.time() - started:.1f} s)'
    assert len(api.requests) == 2, 'the refused try never reached the provider'
    assert [event['outcome'] for event in events] == ['ok', 'refused', 'ok']
    api.close()


@needs_sdks
def test_with_no_policy_and_no_customer_a_call_through_the_sdk_is_for_the_default_customer():
    api = FakeAPI()
    _, router, events = setup(None, [], hosts={'anthropic': [api.host]})
    client = anthropic.Anthropic(api_key='sk-request', base_url=api.url, http_client=router.http_client(), max_retries=0)
    message = client.messages.create(model='claude-sonnet-5-5', max_tokens=100,
                                     messages=[{'role': 'user', 'content': 'Hi'}])
    assert message.content, message
    assert [(event['customer'], event['outcome']) for event in events] == [('default', 'ok')]
    assert events[0]['cost'] > 0, 'priced from the catalog'
    api.close()


@needs_sdks
def test_declared_requests_each_sdk_gets_its_rate_limit_error_past_the_limit_with_retry_after():
    for adapter, provider, model in [('anthropic', 'anthropic', 'claude-sonnet-5-5'),
                                     ('openai', 'openai', 'gpt-6.2-sol'),
                                     ('openai_chat', 'openai', 'gpt-6.2-sol')]:
        api = FakeAPI(input_tokens=10, output_tokens=5)
        policy, router, _ = setup(DECLARED, ['acme'], hosts={provider: [api.host]})
        url = base(adapter, api.url)
        call(adapter, url, router, model)
        call(adapter, url, router, model)
        sdk = anthropic if adapter == 'anthropic' else openai
        with pytest.raises(sdk.RateLimitError, match='too many requests') as refused:
            call(adapter, url, router, model)
        wait = int(refused.value.response.headers.get('retry-after') or 0)
        assert 0 < wait <= 60, f'{adapter}: retry-after within the minute ({wait})'
        assert len(api.requests) == 2, f'{adapter}: the refused call never reached the provider'
        assert policy.value('acme', 'calls') == 2, f"{adapter}: the refused call wasn't counted"
        api.close()


@needs_sdks
def test_a_declared_budget_is_capped_then_each_sdks_permission_error_with_no_hook_written():
    for adapter, provider, model, limit in [('anthropic', 'anthropic', 'claude-sonnet-5-5', 'max_tokens'),
                                            ('openai', 'openai', 'gpt-6.2-sol', 'max_output_tokens'),
                                            ('openai_chat', 'openai', 'gpt-6.2-sol', 'max_completion_tokens')]:
        api = FakeAPI(input_tokens=10, output_tokens=900)
        _, router, _ = setup(DECLARED.replace("requests: 'calls', ", ''), ['acme'], hosts={provider: [api.host]})
        url = base(adapter, api.url)
        call(adapter, url, router, model, **{limit: 1000})   # $0.00002 + $0.009: about $0.001 left
        call(adapter, url, router, model, **{limit: 1000})   # capped to what's left
        sent = api.requests[1]['params']
        assert (sent.get('max_tokens') or sent.get('max_output_tokens') or sent.get('max_completion_tokens')) < 100, adapter
        sdk = anthropic if adapter == 'anthropic' else openai
        with pytest.raises(sdk.PermissionDeniedError, match='out of budget'):
            call(adapter, url, router, model, **{limit: 1000})
        assert len(api.requests) == 2, f'{adapter}: the refused call never reached the provider'
        api.close()


@needs_sdks
def test_declared_parallel_calls_an_open_stream_holds_the_slot_so_a_second_call_is_each_sdks_rate_limit_error():
    parallel = '''policy: {
        credits: { call: { label: 'Call' } }
        plans: { free: { default: true, entitlements: { concurrent: { limit: { credit: 'call', value: 1 } } } } }
        router: { parallel: 'concurrent' }
    }'''
    for adapter, provider, model in [('anthropic', 'anthropic', 'claude-sonnet-5-5'),
                                     ('openai', 'openai', 'gpt-6.2-sol'),
                                     ('openai_chat', 'openai', 'gpt-6.2-sol')]:
        api = FakeAPI(input_tokens=10, output_tokens=5)
        policy, router, _ = setup(parallel, ['acme'], hosts={provider: [api.host]})
        url = base(adapter, api.url)
        headers = {'x-limitr-customer': 'acme'}
        sdk = anthropic if adapter == 'anthropic' else openai
        if adapter == 'anthropic':
            client = anthropic.Anthropic(api_key='sk-request', base_url=url, http_client=router.http_client(),
                                         default_headers=headers, max_retries=0)
            open_stream = client.messages.create(model=model, max_tokens=50, stream=True,
                                                 messages=[{'role': 'user', 'content': 'Hi'}])
        else:
            client = openai.OpenAI(api_key='sk-request', base_url=url, http_client=router.http_client(),
                                   default_headers=headers, max_retries=0)
            if adapter == 'openai':
                open_stream = client.responses.create(model=model, input='Hi', stream=True)
            else:
                open_stream = client.chat.completions.create(model=model, stream=True,
                                                             messages=[{'role': 'user', 'content': 'Hi'}])
        assert policy.held('acme', 'concurrent') == 1, f'{adapter}: the open stream holds the slot'
        with pytest.raises(sdk.RateLimitError, match='too many calls at once'):
            call(adapter, url, router, model)
        for _ in open_stream:
            pass
        assert policy.held('acme', 'concurrent') == 0, f'{adapter}: the slot is free once the stream ends'
        call(adapter, url, router, model)
        api.close()


@needs_sdks
def test_declared_tokens_cap_the_output_then_each_sdks_rate_limit_error_past_the_limit():
    tokens = '''policy: {
        credits: { token: { label: 'Token', catalog: 'tokens' } }
        plans: { free: { default: true, entitlements: { tpm: { limit: { credit: 'token', value: 1000, resets: true, reset_inc: 1min } } } } }
        router: { tokens: 'tpm' }
    }'''
    for adapter, provider, model, limit in [('anthropic', 'anthropic', 'claude-sonnet-5-5', 'max_tokens'),
                                            ('openai', 'openai', 'gpt-6.2-sol', 'max_output_tokens'),
                                            ('openai_chat', 'openai', 'gpt-6.2-sol', 'max_completion_tokens')]:
        api = FakeAPI(input_tokens=100, output_tokens=800)
        policy, router, _ = setup(tokens, ['acme'], hosts={provider: [api.host]})
        url = base(adapter, api.url)
        call(adapter, url, router, model, **{limit: 5000})
        sent = api.requests[0]['params']
        first = sent.get('max_tokens') or sent.get('max_output_tokens') or sent.get('max_completion_tokens')
        assert first < 1000, f'{adapter}: capped under the 1,000 tokens a minute ({first})'
        assert policy.value('acme', 'tpm') == 900, f'{adapter}: settled at 100 in and 800 out'
        sdk = anthropic if adapter == 'anthropic' else openai
        with pytest.raises(sdk.RateLimitError, match='too many tokens'):
            call(adapter, url, router, model, **{limit: 5000})
        assert len(api.requests) == 1, f'{adapter}: the refused call never reached the provider'
        api.close()


@needs_sdks
def test_the_async_clients_go_through_the_router():
    api = FakeAPI()
    _, router, events = setup(OPEN, ['acme'], hosts={'anthropic': [api.host]})

    async def ask():
        client = anthropic.AsyncAnthropic(api_key='sk-request', base_url=api.url, http_client=router.async_http_client(),
                                          default_headers={'x-limitr-customer': 'acme'})
        whole = await client.messages.create(model='claude-sonnet-5-5', max_tokens=200,
                                             messages=[{'role': 'user', 'content': 'Hi'}])
        stream = await client.messages.create(model='claude-sonnet-5-5', max_tokens=200, stream=True,
                                              messages=[{'role': 'user', 'content': 'Hi'}])
        text = ''.join([event.delta.text async for event in stream if event.type == 'content_block_delta'])
        return whole.content[0].text, text

    assert asyncio.run(ask()) == ('Hello there', 'Hello there')
    assert [round(event['cost'], 9) for event in events] == [0.003, 0.003]
    api.close()


@needs_sdks
def test_token_counting_through_the_sdk_is_answered_by_the_router_and_the_provider_isnt_called():
    api = FakeAPI()
    policy, router, _ = setup(BUDGET, ['acme'], hosts={'anthropic': [api.host]})
    client = anthropic.Anthropic(api_key='sk-request', base_url=api.url, http_client=router.http_client(),
                                 default_headers={'x-limitr-customer': 'acme'})
    counted = client.messages.count_tokens(model='claude-sonnet-5-5',
                                           messages=[{'role': 'user', 'content': 'How many tokens is this?'}])
    assert counted.input_tokens > 0
    assert api.requests == []
    assert round(policy.value('acme', 'spend'), 9) == 0, 'nothing billed'
    api.close()


@needs_sdks
def test_a_providers_error_reaches_the_sdk_as_its_own_error_once_and_what_the_policy_held_is_released():
    api = FakeAPI(fail='slow down')
    policy, router, events = setup(BUDGET, ['acme'], hosts={'anthropic': [api.host]})
    with pytest.raises(anthropic.RateLimitError):
        call('anthropic', api.url, router, 'claude-sonnet-5-5')
    assert len(api.requests) == 1, "the router sent it once: retrying is the SDK's"
    assert len(events) == 1
    assert events[0]['outcome'] == 'error'
    assert round(policy.value('acme', 'spend'), 9) == 0, 'nothing billed'
    assert round(policy.allowance('acme', 'spend'), 9) == 0.01, 'and nothing held'
    api.close()


@needs_sdks
def test_declared_models_a_call_the_asked_tier_cant_afford_whole_runs_on_the_next_tier_that_can():
    tiers = '''policy: {
        plans: { free: { default: true, entitlements: {
            opus_spend: { limit: { credit: 'usd', value: 0.001 } }
            spend: { limit: { credit: 'usd', value: 0.01 } }
        } } }
        router: {
            models: ['anthropic/claude-opus-5-5', 'anthropic/claude-sonnet-5-5', 'anthropic/claude-haiku-5-5']
            cost: { 'anthropic/claude-opus*': 'opus_spend', '*': 'spend' }
        }
    }'''
    for stream in (False, True):
        api = FakeAPI(input_tokens=10, output_tokens=5)
        _, router, events = setup(tiers, ['acme'], hosts={'anthropic': [api.host]})
        call('anthropic', api.url, router, 'claude-opus-5-5', stream=stream, max_tokens=30)   # fits Opus whole
        call('anthropic', api.url, router, 'claude-opus-5-5', stream=stream, max_tokens=600)  # Opus can't: Sonnet
        assert [r['params']['model'] for r in api.requests] == ['claude-opus-5-5', 'claude-sonnet-5-5']
        assert api.requests[1]['params']['max_tokens'] == 600, 'whole on Sonnet'
        assert [e['model'] for e in events] == ['claude-opus-5-5', 'claude-sonnet-5-5']
        assert 'fell_back_from' not in events[0]
        assert events[1]['fell_back_from'] == 'anthropic/claude-opus-5-5'
        api.close()


@needs_sdks
def test_x_limitr_meta_through_each_sdk_caps_by_max_cost_tags_the_event_and_refuses_bad_meta():
    open_plan = "policy: { plans: { free: { default: true } } }"
    for adapter, provider, model, limit in [('anthropic', 'anthropic', 'claude-sonnet-5-5', 'max_tokens'),
                                            ('openai', 'openai', 'gpt-6.2-sol', 'max_output_tokens'),
                                            ('openai_chat', 'openai', 'gpt-6.2-sol', 'max_completion_tokens')]:
        api = FakeAPI(input_tokens=10, output_tokens=5)
        _, router, events = setup(open_plan, ['acme'], hosts={provider: [api.host]})
        url = base(adapter, api.url)

        def send(meta):
            headers = {'x-limitr-customer': 'acme', 'x-limitr-meta': meta}
            if adapter == 'anthropic':
                client = anthropic.Anthropic(api_key='sk-request', base_url=url, http_client=router.http_client(),
                                             default_headers=headers, max_retries=0)
                return client.messages.create(model=model, max_tokens=5000, messages=[{'role': 'user', 'content': 'Hi'}])
            client = openai.OpenAI(api_key='sk-request', base_url=url, http_client=router.http_client(),
                                   default_headers=headers, max_retries=0)
            if adapter == 'openai':
                return client.responses.create(model=model, input='Hi', max_output_tokens=5000)
            return client.chat.completions.create(model=model, messages=[{'role': 'user', 'content': 'Hi'}],
                                                  max_completion_tokens=5000)

        send(json.dumps({'max_cost': 0.001, 'tags': ['search', 'beta']}))
        assert api.requests[0]['params'][limit] < 5000, adapter
        assert events[0]['tags'] == ['search', 'beta'], adapter
        sdk = anthropic if adapter == 'anthropic' else openai
        with pytest.raises(sdk.PermissionDeniedError, match="x-limitr-meta isn't a JSON object"):
            send('not json')
        with pytest.raises(sdk.PermissionDeniedError, match='costs more than its max_cost'):
            send(json.dumps({'max_cost': 0.0000000001}))
        assert len(api.requests) == 1, f'{adapter}: refused calls never reached the provider'
        api.close()


@needs_sdks
def test_a_budget_by_the_minute_is_each_sdks_rate_limit_error_and_by_the_month_its_permission_error():
    for reset, error_name, message, longest in [('reset_inc: 1min', 'RateLimitError', 'spending too fast', 60),
                                                ("reset_sch: 'monthly'", 'PermissionDeniedError', 'out of budget', 31 * 86400)]:
        by = ("policy: { plans: { free: { default: true, entitlements: { spend: { limit: { credit: 'usd', "
              "value: 0.0001, resets: true, " + reset + " } } } } } router: { cost: 'spend' } }")
        for adapter, provider, model in [('anthropic', 'anthropic', 'claude-sonnet-5-5'),
                                         ('openai', 'openai', 'gpt-6.2-sol'),
                                         ('openai_chat', 'openai', 'gpt-6.2-sol')]:
            api = FakeAPI(input_tokens=10, output_tokens=5)
            policy, router, _ = setup(by, ['acme'], hosts={provider: [api.host]})
            policy.allow('acme', 'spend', 0.0001)
            sdk = anthropic if adapter == 'anthropic' else openai
            with pytest.raises(getattr(sdk, error_name), match=message) as caught:
                call(adapter, base(adapter, api.url), router, model)
            wait = float(caught.value.response.headers.get('retry-after'))
            assert 0 < wait <= longest, f'{adapter}: retry-after {wait}'
            assert api.requests == [], f'{adapter}: never sent'
            api.close()


def test_a_model_of_your_own_is_a_provider_priced_from_the_policys_catalog_and_held_to_its_budget():
    own = """policy: {
        plans: { free: { default: true, entitlements: { spend: { limit: { credit: 'usd', value: 1 } } } } }
        router: {
            cost: 'spend'
            catalog: { providers: { mine: { models: { v1: { label: 'Mine v1', context: 8000, prices: { input: 1, output: 2 } } } } } }
        }
    }"""
    calls = []

    def mine(call):
        calls.append(call)
        yield {'type': 'text', 'text': 'Hello from '}
        yield {'type': 'text', 'text': call['model']}
        yield {'type': 'usage', 'usage': {'input': 10, 'output': 5}}
        yield {'type': 'stop', 'stop': 'end'}

    policy, router, events = setup(own, ['acme'], providers={'mine': mine}, customer='acme')
    request = {'model': 'mine/v1', 'max_tokens': 50, 'messages': [{'role': 'user', 'content': 'Hi'}]}
    assert router.chat(request)['text'] == 'Hello from v1'
    assert calls[0]['model'] == 'v1'
    assert calls[0]['request']['max_tokens'] == 50, 'the call as the hooks left it'
    assert round(events[0]['cost'], 9) == round((10 * 1 + 5 * 2) / 1e6, 9), "priced from the policy's catalog"
    assert round(policy.value('acme', 'spend'), 9) == round(events[0]['cost'], 9), 'and settled on the budget'
    assert ''.join(e['text'] for e in router.stream(request) if e['type'] == 'text') == 'Hello from v1'
    assert calls[1]['stream'] is True
    assert len(events) == 2

    # the settings form, and a model with no price
    other = policy.router(providers={'mine': {'run': mine}}, customer='acme')
    assert other.chat(request)['text'] == 'Hello from v1'
    with pytest.raises(Exception, match=r"price it in the policy's router\.catalog, at providers\.mine\.models\.v2\.prices"):
        other.chat({**request, 'model': 'mine/v2'})
    assert len(calls) == 3, 'the unpriced call never ran'

    # an error event worth trying again is retried, like any provider's
    tries = []

    def flaky(call):
        tries.append(call)
        if len(tries) == 1:
            yield {'type': 'error', 'error': {'kind': 'overloaded', 'message': 'busy', 'retry': True}}
            return
        yield {'type': 'text', 'text': 'ok'}
        yield {'type': 'usage', 'usage': {'input': 1, 'output': 1}}
        yield {'type': 'stop', 'stop': 'end'}

    retried = policy.router(providers={'mine': flaky}, customer='acme')
    before = len(events)
    assert retried.chat(request)['text'] == 'ok'
    assert len(tries) == 2
    assert [e['outcome'] for e in events[before:]] == ['error', 'ok']


@needs_sdks
def test_a_provider_the_catalog_doesnt_have_in_a_format_it_knows_for_chat_and_its_sdk():
    api = FakeAPI(input_tokens=10, output_tokens=5)
    acme = """policy: {
        plans: { free: { default: true, entitlements: { spend: { limit: { credit: 'usd', value: 1 } } } } }
        router: {
            cost: 'spend'
            catalog: { providers: { acme: { adapter: 'openai_chat', hosts: ['HOST'], key: 'acme',
                models: { 'acme-1': { label: 'Acme 1', context: 32000, prices: { input: 3, output: 6 } } } } } }
        }
    }""".replace('HOST', api.host)
    _, router, events = setup(acme, ['acme'], providers={'acme': {'url': base('openai_chat', api.url)}},
                              keys={'acme': 'sk-acme'}, customer='acme')
    request = {'model': 'acme/acme-1', 'max_tokens': 50, 'messages': [{'role': 'user', 'content': 'Hi'}]}
    assert router.chat(request)['text'] == 'Hello there'
    assert api.requests[0]['key'] == 'sk-acme', "the router's key for it went to its host"
    assert round(events[0]['cost'], 9) == round((10 * 3 + 5 * 6) / 1e6, 9), 'priced from its catalog entry'
    call('openai_chat', base('openai_chat', api.url), router, 'acme-1')
    assert events[1]['provider'] == 'acme'
    assert round(events[1]['cost'], 9) == round((10 * 3 + 5 * 6) / 1e6, 9)
    api.close()


def test_chat_and_stream_raise_a_limitr_router_error_with_a_refusals_kind_message_and_retry_after():
    from limitr import LimitrRouterError
    per_minute = """policy: {
        plans: { free: { default: true, entitlements: { calls: { limit: { credit: 'request', value: 1, resets: true, reset_inc: 1min } } } } }
        credits: { request: { label: 'Request' } }
        router: { requests: 'calls', catalog: { providers: { mine: { models: { v1: { label: 'V1', context: 8000, prices: { input: 1, output: 2 } } } } } } }
    }"""

    def mine(call):
        content = call['request']['messages'][0]['content']
        text = content if isinstance(content, str) else content[0].get('text')
        if text == 'fail':
            yield {'type': 'error', 'error': {'kind': 'bad_request', 'message': 'no thanks', 'retry': False}}
            return
        yield {'type': 'text', 'text': 'ok'}
        yield {'type': 'usage', 'usage': {'input': 1, 'output': 1}}
        yield {'type': 'stop', 'stop': 'end'}

    _, router, _ = setup(per_minute, ['acme'], providers={'mine': mine}, customer='acme')

    def request(content):
        return {'model': 'mine/v1', 'messages': [{'role': 'user', 'content': content}]}

    with pytest.raises(LimitrRouterError) as failed:
        router.chat(request('fail'))
    assert failed.value.kind == 'bad_request' and str(failed.value) == 'no thanks'
    with pytest.raises(LimitrRouterError) as refused:
        router.chat(request('Hi'))
    assert refused.value.kind == 'denied' and str(refused.value) == 'too many requests'
    assert 0 < refused.value.retry_after <= 60
    assert isinstance(refused.value, ValueError), 'still a ValueError'
    with pytest.raises(LimitrRouterError) as streamed:
        list(router.stream(request('Hi')))
    assert streamed.value.kind == 'denied'


TOOLED = """policy: {
    credits: { request: { label: 'Request' } }
    plans: {
        free: { default: true, entitlements: { calls: {} } }
        pro: { entitlements: { calls: {}, refunds: {} } }
    }
    router: { requests: 'calls', catalog: { providers: { mine: { models: { v1: { label: 'V1', context: 8000, prices: { input: 1, output: 2 } } } } } } }
    tools: {
        orders: {
            #[tool({'description': 'Look up an order'})]
            fn order(id: int) -> str { `order ${id}: shipped` }
        }
    }
    capabilities: {
        lookup: {
            description: 'Look up a word'
            parameters: [{ name: 'word', description: 'The word' }]
            #[run]
            fn find() { self.set_result(`a definition of ${self.input.word}`); }
        }
    }
}"""


def tool_events(policy):
    """The policy's router-tool events, as they arrive."""
    events = []
    policy.add_handler('tools', lambda name, value: events.append(value) if name == 'router-tool' else None)
    return events


def test_router_run_offers_the_policys_tools_a_requests_and_python_ones_each_gated_by_its_entitlement():
    seen = []

    # the model: asks for one tool from each source (and a gated one it wasn't offered), then answers with the results
    def mine(call):
        seen.append(sorted(tool['name'] for tool in call['request']['tools']))
        results = [p for m in call['request']['messages'] if isinstance(m.get('content'), list)
                   for p in m['content'] if p.get('type') == 'tool_result']
        if not results:
            yield {'type': 'tool_call', 'id': 't1', 'name': 'order', 'args': {'id': 7}}
            yield {'type': 'tool_call', 'id': 't2', 'name': 'lookup', 'args': {'word': 'stof'}}
            yield {'type': 'tool_call', 'id': 't3', 'name': 'weather', 'args': {'city': 'Boston'}}
            yield {'type': 'tool_call', 'id': 't4', 'name': 'refund', 'args': {'id': 7}}
            yield {'type': 'stop', 'stop': 'tool_use'}
            return
        yield {'type': 'text', 'text': ' | '.join(r['content'] for r in results)}
        yield {'type': 'stop', 'stop': 'end'}

    policy, router, _ = setup(TOOLED, ['acme'], providers={'mine': mine}, customer='acme')
    events = tool_events(policy)
    own = {
        'weather': {'description': 'The weather', 'schema': {'type': 'object', 'properties': {'city': {'type': 'string'}}},
                    'run': lambda args: f"Sunny in {args['city']}"},
        'refund': {'description': 'Refund an order', 'entitlement': 'refunds', 'run': lambda args: 'refunded'},
    }
    run = router.run({'model': 'mine/v1', 'messages': [{'role': 'user', 'content': 'Order 7, stof, the weather, a refund'}], 'tools': own})
    assert seen[0] == ['lookup', 'order', 'weather'], 'refund is gated by an entitlement acme lacks'
    assert run['text'] == "order 7: shipped | a definition of stof | Sunny in Boston | there's no tool named 'refund'"
    # a router-tool event for each call (they run at once, in any order), the one not offered included
    assert sorted(f"{e['tool']} {e['source']} {e['outcome']}" for e in events) == [
        'lookup capability ok', 'order policy ok', 'refund None error', 'weather host ok']

    policy.set_customer_plan('acme', 'pro')
    seen.clear()
    offered = router.run({'model': 'mine/v1', 'messages': [{'role': 'user', 'content': 'Hi'}], 'policy_tools': ['order'],
                          'tools': {'refund': own['refund']}})
    assert seen[0] == ['order', 'refund'], "pro has refunds; policy_tools narrows the policy's"
    assert 'refunded' in offered['text']


@needs_sdks
def test_router_tools_and_run_tools_put_the_policys_tools_in_an_anthropic_sdk_request():
    api = FakeAPI(input_tokens=10, output_tokens=5, tool_args={'id': 9})
    policy, router, _ = setup(TOOLED, ['acme'], hosts={'anthropic': [api.host]})
    events = tool_events(policy)
    client = anthropic.Anthropic(api_key='sk-request', base_url=api.url, http_client=router.http_client(), max_retries=0)
    tools = router.tools(customer='acme', format='anthropic')
    assert [tool['name'] for tool in tools] == ['order', 'lookup']
    assert tools[0]['input_schema']['properties']['id']['type'] == 'integer'
    mine = {'name': 'my_tool', 'description': 'mine', 'input_schema': {'type': 'object', 'properties': {}}}
    messages = [{'role': 'user', 'content': 'Where is order 9?'}]
    message = client.messages.create(model='claude-sonnet-5-5', max_tokens=100, messages=messages, tools=[*tools, mine],
                                     extra_headers={'x-limitr-customer': 'acme'})
    assert message.content[0].type == 'tool_use'
    assert len(api.requests[0]['params']['tools']) == 3, "the request carried the policy's tools and mine"
    results = router.run_tools(message, customer='acme', format='anthropic')   # the SDK's object, as it is
    assert results == [{'type': 'tool_result', 'tool_use_id': 'toolu_1', 'content': 'order 9: shipped'}]
    assert [(e['customer'], e['tool'], e['outcome']) for e in events] == [('acme', 'order', 'ok')]
    messages += [{'role': 'assistant', 'content': [b.model_dump() for b in message.content]}, {'role': 'user', 'content': results}]
    answer = client.messages.create(model='claude-sonnet-5-5', max_tokens=100, messages=messages, tools=tools,
                                    extra_headers={'x-limitr-customer': 'acme'})
    assert answer.content[0].text == 'Hello there'
    chat = {'choices': [{'message': {'role': 'assistant', 'tool_calls': [
        {'id': 'c1', 'type': 'function', 'function': {'name': 'lookup', 'arguments': '{"word": "x"}'}}]}}]}
    assert router.run_tools(chat, customer='acme', format='openai_chat') == [{'role': 'tool', 'tool_call_id': 'c1', 'content': 'a definition of x'}]
    assert router.tools(customer='acme')[0]['schema']['type'] == 'object'
    with pytest.raises(LimitrRouterError, match='unknown tool format'):
        router.tools(customer='acme', format='nope')
    api.close()


def test_router_run_is_an_agent_loop_under_the_policy_with_tools_written_in_python():
    agent = """policy: {
        credits: { request: { label: 'Request' } }
        plans: { free: { default: true, entitlements: { calls: { limit: { credit: 'request', value: 10, resets: true, reset_inc: 1min } } } } }
        router: { requests: 'calls', catalog: { providers: { mine: { models: { v1: { label: 'V1', context: 8000, prices: { input: 1, output: 2 } } } } } } }
    }"""

    # the model: asks for the weather tool, then answers with what it gave back
    def mine(call):
        results = [p for m in call['request']['messages'] if isinstance(m.get('content'), list)
                   for p in m['content'] if p.get('type') == 'tool_result']
        if not results:
            yield {'type': 'tool_call', 'id': 't1', 'name': 'weather', 'args': {'city': 'Boston'}}
            yield {'type': 'usage', 'usage': {'input': 10, 'output': 5}}
            yield {'type': 'stop', 'stop': 'tool_use'}
            return
        yield {'type': 'text', 'text': f"The weather: {results[0]['content']}"}
        yield {'type': 'usage', 'usage': {'input': 30, 'output': 8}}
        yield {'type': 'stop', 'stop': 'end'}

    policy, router, events = setup(agent, ['acme'], providers={'mine': mine}, customer='acme')
    asked = []

    def request(run):
        return {'model': 'mine/v1', 'messages': [{'role': 'user', 'content': 'What is the weather in Boston?'}],
                'tools': {'weather': {'description': 'The weather in a city',
                                      'schema': {'type': 'object', 'properties': {'city': {'type': 'string'}}, 'required': ['city']},
                                      'run': run}}}

    def weather(args):
        asked.append(args['city'])
        # a tool can call the policy that's running it (it runs while the run waits): here, the turns counted so far
        assert policy.value('acme', 'calls') == 1, 'read mid-run'
        return f"Sunny in {args['city']}"

    run = router.run(request(weather))
    assert run['text'] == 'The weather: Sunny in Boston'
    assert asked == ['Boston'], 'the tool ran with the arguments the model gave'
    assert run['stop'] == 'end' and run['turns'] == 2 and run['tool_calls'] == 1
    assert len(run['messages']) >= 3, 'the whole conversation, to store or continue'
    assert policy.value('acme', 'calls') == 2, 'each turn counted'
    assert [e['outcome'] for e in events] == ['ok', 'ok'], 'and reported'

    def down(args):
        raise RuntimeError('the weather service is down')

    failed = router.run(request(down))
    assert 'the weather service is down' in failed['text']
    assert failed['stop'] == 'end'


@needs_sdks
def test_router_listen_a_client_pointed_at_the_local_server_goes_through_the_router():
    api = FakeAPI(input_tokens=10, output_tokens=5)
    listened = """policy: {
        credits: { request: { label: 'Request' } }
        plans: { free: { default: true, entitlements: { calls: { limit: { credit: 'request', value: 2, resets: true, reset_inc: 1min } } } } }
        router: { requests: 'calls' }
    }"""
    _, router, events = setup(listened, ['acme'], hosts={'anthropic': [api.host]})
    with router.listen(upstream=api.url) as server:
        assert re.match(r'^http://127\.0\.0\.1:\d+$', server.url)
        # as Claude Code would be: its base URL at the server, the customer in a custom header (no http_client)
        client = anthropic.Anthropic(api_key='sk-request', base_url=server.url,
                                     default_headers={'x-limitr-customer': 'acme'}, max_retries=0)
        message = client.messages.create(model='claude-sonnet-5-5', max_tokens=50, messages=[{'role': 'user', 'content': 'Hi'}])
        assert message.content[0].text == 'Hello there'
        with client.messages.stream(model='claude-sonnet-5-5', max_tokens=50, messages=[{'role': 'user', 'content': 'Hi'}]) as stream:
            assert ''.join(stream.text_stream) == 'Hello there'
        assert [(e['customer'], e['provider'], e['outcome']) for e in events] == [('acme', 'anthropic', 'ok')] * 2
        assert events[0]['cost'] > 0
        assert api.requests[0]['key'] == 'sk-request', "the client's own key went on to the provider"
        with pytest.raises(anthropic.RateLimitError, match='too many requests'):
            client.messages.create(model='claude-sonnet-5-5', max_tokens=50, messages=[{'role': 'user', 'content': 'Hi'}])
        assert len(api.requests) == 2, 'the refused call never reached the provider'
    api.close()


def test_two_routers_on_one_policy_keep_their_own_defaults():
    api = FakeAPI()
    policy = Limitr(OPEN)
    policy.doc.allow_private_network()
    for customer in ['acme', 'beta']:
        policy.ensure_customer(customer)
    customers = []
    policy.add_handler('test', lambda name, value: customers.append(
        (json.loads(value) if isinstance(value, str) else value)['customer']) if name == 'router-call' else None)
    config = {'keys': {'anthropic': 'sk-router'}, 'providers': {'anthropic': {'url': api.url}}, 'hosts': {'anthropic': [api.host]}}
    first, second = policy.router(customer='acme', **config), policy.router(customer='beta', **config)
    request = {'model': 'anthropic/claude-sonnet-5-5', 'messages': [{'role': 'user', 'content': 'Hi'}]}
    first.chat(request)
    second.chat(request)
    first.chat(request)
    assert customers == ['acme', 'beta', 'acme']
    api.close()


@needs_sdks
def test_calls_on_one_engine_run_side_by_side_while_they_wait_on_the_provider():
    # Python only: threads. Each call lets go of the engine while it waits on the provider, so four calls on one
    # Limitr take about as long as one, whole or streamed, and each is priced on its own.
    api = FakeAPI(delay=0.3)
    _, router, events = setup(OPEN, ['acme'], hosts={'anthropic': [api.host]})
    for stream in [False, True]:
        start = time.time()
        one = call('anthropic', api.url, router, 'claude-sonnet-5-5', stream=stream)
        alone = time.time() - start
        results = []
        threads = [threading.Thread(target=lambda: results.append(
            call('anthropic', api.url, router, 'claude-sonnet-5-5', stream=stream))) for _ in range(4)]
        start = time.time()
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        together = time.time() - start
        assert one == 'Hello there' and results == ['Hello there'] * 4, results
        assert together < alone * 2, f'stream={stream}: four calls took {together:.2f} s, one took {alone:.2f} s'
    assert len(events) == 10, events
    assert all(event['outcome'] == 'ok' and round(event['cost'], 9) == 0.003 for event in events), events
    api.close()
