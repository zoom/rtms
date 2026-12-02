#!/usr/bin/env python3
"""
v1.2 feature tests (mirror of tests/ts/rtms.v12.test.ts).

Covers: SDK capability flags, connection options (SRT/protobuf/ALE), chat
registration, new constants, event subscription buffering/diagnostics +
native log forwarding (ZSEE-210961), logging backends, and webhook
verification / hardening (#113 #114 #117 #118 #120, ZOOM-1487312).
"""

import asyncio
import json
import logging
import socket
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

import pytest
from unittest.mock import patch
import rtms

VECTORS = json.loads((Path(__file__).resolve().parents[1] / 'fixtures' / 'webhook_vectors.json').read_text(encoding='utf-8'))
SECRET = VECTORS['secret']
HAS_SDK_OPTIONS = rtms.SDK_FEATURES['SET_OPTION'] == 1


@pytest.fixture(autouse=True)
def clean_state(monkeypatch):
    with rtms._clients_lock:
        rtms._clients.clear()
    monkeypatch.delenv('ZM_RTMS_WEBHOOK_SECRET', raising=False)
    # Other test modules may disable logging or change the format: reset all of it
    rtms.configure_logger({'level': 'error', 'sink': None, 'backend': 'print', 'enabled': True, 'format': 'progressive'})
    yield
    rtms.configure_logger({'level': 'info', 'sink': None, 'backend': 'print', 'enabled': True, 'format': 'progressive'})


# ============================================================================
# Capabilities and constants
# ============================================================================

class TestCapabilitiesAndConstants:
    def test_sdk_features_shape(self):
        assert set(rtms.SDK_FEATURES) == {'SET_OPTION', 'SRT', 'PROTOBUF', 'CHAT', 'CHANNEL_ID'}
        assert len(set(rtms.SDK_FEATURES.values())) == 1   # all ship together
        assert isinstance(rtms.SDK_PLATFORM, str) and rtms.SDK_PLATFORM
        if rtms.SDK_PLATFORM.startswith('linux'):
            assert rtms.SDK_FEATURES['SRT'] == 1

    def test_transport_and_format_enums(self):
        assert int(rtms.TransportProtocol.WEBSOCKET) == 1
        assert int(rtms.TransportProtocol.SRT) == 5
        assert int(rtms.MessageFormat.JSON) == 1
        assert int(rtms.MessageFormat.PROTOBUF) == 2

    def test_event_code_and_zcc_types(self):
        assert int(rtms.EventCode.MEETING_ACTIVE_SPEAKER_CHANGE) == 1000
        assert int(rtms.EventCode.ZCC_VOICE_CONFERENCE_PARTICIPANT_LEFT) == 2021
        assert int(rtms.EventCode.ZP_CALL_TRANSFER_COMPLETED) == 3003
        assert int(rtms.ZccVoiceEventType.CONFERENCE_PARTICIPANT_LEFT) == 29
        assert int(rtms.ZccVoiceEventType.QUEUE_WAITING) == 34
        assert int(rtms.EventCode.ZCC_VOICE_QUEUE_WAITING) == int(rtms.ZccVoiceEventType.QUEUE_WAITING) + 1992

    def test_event_type_names_unchanged_for_existing_values(self):
        # CHAT_GROUP_* were appended, so value -> name lookups keep v1.1 names
        assert rtms.EventType(10).name == 'USER_ANSWERED'
        assert rtms.EventType(8).name == 'PARTICIPANT_VIDEO_ON'
        assert int(rtms.EventType.CHAT_GROUP_MEMBER_STATUS_UPDATE) == 14

    def test_flat_constants(self):
        assert [rtms.EVENT_CHAT_GROUP_CREATE, rtms.EVENT_CHAT_GROUP_MEMBER_STATUS_UPDATE] == [10, 14]
        for name in ('EVENT_CHAT_GROUP_CREATE', 'ZccVoiceEventType', 'EventCode', 'TransportProtocol',
                     'MessageFormat', 'SDK_FEATURES', 'SDK_PLATFORM', 'verify_webhook_signature',
                     'webhook_handler', 'webhook_handler_async', 'log_trace'):
            assert name in rtms.__all__, name

    def test_log_level_off(self):
        assert int(rtms.LogLevel.OFF) == -1

    def test_metadata_exposes_new_properties(self):
        for prop in ('channelId', 'channel_id', 'user_name', 'user_id', 'start_ts', 'end_ts', 'ai_interpreter'):
            assert hasattr(rtms.Metadata, prop), prop
        assert hasattr(rtms.AiInterpreter, 'voiceCloneConsent')
        assert hasattr(rtms.AiTargetLanguage, 'userIds')


# ============================================================================
# Connection options
# ============================================================================

class TestConnectionOptions:
    def test_invalid_values_rejected(self):
        c = rtms.Client()
        with pytest.raises(Exception, match='Invalid transport protocol 3'):
            c.set_transport_protocol(3)
        with pytest.raises(Exception, match='Invalid message format 9'):
            c.set_message_format(9)

    def test_defaults_accepted(self):
        c = rtms.Client()
        c.set_transport_protocol(rtms.TransportProtocol.WEBSOCKET)
        c.setMessageFormat(rtms.MessageFormat.JSON)
        c.set_application_layer_encryption(True)

    def test_srt_and_protobuf_follow_sdk_features(self):
        c = rtms.Client()
        if HAS_SDK_OPTIONS:
            c.set_transport_protocol(rtms.TransportProtocol.SRT)
            c.set_message_format(rtms.MessageFormat.PROTOBUF)
        else:
            with pytest.raises(Exception, match='not supported by the RTMS SDK on this platform'):
                c.set_transport_protocol(rtms.TransportProtocol.SRT)
            with pytest.raises(Exception, match='not supported by the RTMS SDK on this platform'):
                c.set_message_format(rtms.MessageFormat.PROTOBUF)

    @pytest.mark.skipif(not HAS_SDK_OPTIONS, reason='SRT requires the 2026-11 SDK')
    def test_srt_proxy_conflict_both_orders(self):
        c = rtms.Client()
        c.set_proxy('http', 'http://proxy.local:3128')
        with pytest.raises(Exception, match='cannot be combined with a proxy'):
            c.set_transport_protocol(rtms.TransportProtocol.SRT)
        c2 = rtms.Client()
        c2.set_transport_protocol(rtms.TransportProtocol.SRT)
        with pytest.raises(Exception, match='cannot be combined with a proxy'):
            c2.set_proxy('http', 'http://proxy.local:3128')


# ============================================================================
# Chat
# ============================================================================

class TestChat:
    def test_on_chat_data_returns_none(self):
        # Decorator-style registration returns None like the other data callbacks
        c = rtms.Client()
        assert c.on_chat_data(lambda *a: None) is None
        assert c.onChatData(lambda *a: None) is None

    def test_chat_works_with_decorator(self):
        c = rtms.Client()

        @c.on_chat_data
        def _(data, size, timestamp, metadata):
            pass

    def test_enable_chat(self):
        assert rtms.Client().enable_chat(True) is None


# ============================================================================
# Event subscriptions (ZSEE-210961) and native logging
# ============================================================================

class TestEventSubscriptions:
    def test_typed_helpers_buffer_before_alloc(self):
        """Regression: subscriptions made before join() used to be dropped in Python."""
        c = rtms.Client()
        c.on_media_connection_interrupted(lambda ts: None)
        c.on_active_speaker_event(lambda *a: None)
        c.on_sharing_event(lambda *a: None)
        assert c.get_pending_events() == [7, 2, 5, 6]
        c.unsubscribe_event([7])
        assert c.getPendingEvents() == [2, 5, 6]
        assert c.get_subscribed_events() == []
        assert c.get_failed_subscriptions() == []

    def test_buffer_deduplicates(self):
        c = rtms.Client()
        c.subscribe_event([2, 3])
        c.subscribe_event([3, 2, 4])
        assert c.get_pending_events() == [2, 3, 4]

    def test_subscribe_event_returns_none(self):
        assert rtms.Client().subscribe_event([2]) is None

    def test_native_records_reach_sink(self):
        records = []
        rtms.configure_logger({'level': rtms.LogLevel.TRACE, 'sink': records.append})
        rtms._native_set_log_level(int(rtms.LogLevel.TRACE))
        # Use the native base directly with an allocated handle so the core runs
        base = rtms._ClientBase()
        base.alloc()
        base.subscribe_event([-1, 2])
        rtms._drain_native_logs()
        base.release()
        native = [r for r in records if r['source'] == 'native']
        assert any(r['level_name'] == 'warn' and 'is negative' in r['message'] for r in native)
        assert any(r['level_name'] == 'trace' and 'subscribe [-1,2] queued until join confirm' in r['message'] for r in native)

    def test_log_level_off_silences_sink(self):
        records = []
        rtms.configure_logger({'level': 'off', 'sink': records.append})
        rtms.log_error('test', 'should not appear')
        assert records == []


class TestLoggingBackends:
    def test_logging_backend_routes_to_stdlib(self, caplog):
        rtms.configure_logger({'level': 'trace', 'backend': 'logging'})
        with caplog.at_level(rtms.TRACE_LOGGING_LEVEL, logger='rtms'):
            rtms.log_info('client', 'hello from rtms')
            rtms.log_trace('events', 'trace line')
        names = {(r.name, r.levelname) for r in caplog.records}
        assert ('rtms.client', 'INFO') in names
        assert ('rtms.events', 'TRACE') in names

    def test_configure_logger_accepts_enum_level(self):
        rtms.configure_logger({'level': rtms.LogLevel.DEBUG})
        assert rtms._log_level == rtms.LogLevel.DEBUG

    def test_invalid_backend_rejected(self):
        with pytest.raises(ValueError):
            rtms.configure_logger({'backend': 'syslog'})

    def test_control_chars_escaped_in_progressive_output(self, capsys):
        rtms.configure_logger({'level': 'info', 'backend': 'print', 'format': 'progressive'})
        capsys.readouterr()   # discard configure_logger's own line
        rtms.log_info('webhook', 'evil\nINFO | forged line')
        out = capsys.readouterr().out
        assert 'evil\\nINFO | forged line' in out
        assert out.count('\n') == 1


# ============================================================================
# Webhook signature helpers (#114, #117)
# ============================================================================

class TestWebhookSignatures:
    @pytest.mark.parametrize('vector', VECTORS['signatures'], ids=[v['name'] for v in VECTORS['signatures']])
    def test_golden_vectors(self, vector):
        body, ts, sig = vector['body'], vector['timestamp'], vector['signature']
        assert rtms.verify_webhook_signature(body, ts, sig, SECRET, tolerance_seconds=0)
        assert rtms.verify_webhook_signature(body.encode('utf-8'), ts, sig, SECRET, tolerance_seconds=0)
        assert not rtms.verify_webhook_signature(body + ' ', ts, sig, SECRET, tolerance_seconds=0)
        assert not rtms.verify_webhook_signature(body, ts, sig, 'wrong', tolerance_seconds=0)
        assert not rtms.verify_webhook_signature(body, ts, sig, SECRET)          # stale timestamp
        assert not rtms.verify_webhook_signature(body, None, sig, SECRET, tolerance_seconds=0)

    def test_parsed_dict_matches_compact_json(self):
        vector = VECTORS['signatures'][1]   # unicode, no floats: dict round-trips exactly
        payload = json.loads(vector['body'])
        assert rtms.verify_webhook_signature(payload, vector['timestamp'], vector['signature'], SECRET, tolerance_seconds=0)

    def test_secret_env_fallback_not_oauth_secret(self, monkeypatch):
        v = VECTORS['signatures'][0]
        monkeypatch.setenv('ZM_RTMS_SECRET', SECRET)
        with pytest.raises(ValueError, match='Webhook secret is required'):
            rtms.verify_webhook_signature(v['body'], v['timestamp'], v['signature'], tolerance_seconds=0)
        monkeypatch.setenv('ZM_RTMS_WEBHOOK_SECRET', SECRET)
        assert rtms.verifyWebhookSignature(v['body'], v['timestamp'], v['signature'], tolerance_seconds=0)

    def test_validation_response(self):
        uv = VECTORS['url_validation']
        assert rtms.webhook_validation_response(uv['plainToken'], SECRET) == uv
        with pytest.raises(ValueError, match='Invalid plainToken'):
            rtms.webhook_validation_response('v0:1789000000:{"event":"x"}', SECRET)


class TestWebhookRobustness:
    @pytest.mark.parametrize('ts', ['inf', '-inf', '1e400', 'nan'])
    def test_non_finite_timestamps_are_rejected_not_raised(self, ts):
        v = VECTORS['signatures'][0]
        assert rtms.verify_webhook_signature(v['body'], ts, v['signature'], SECRET) is False
        handler = rtms.webhook_handler(lambda p: None, secret=SECRET)
        assert handler(v['body'], {'x-zm-request-timestamp': ts, 'x-zm-signature': v['signature']}).status == 401

    def test_pathological_json_returns_400(self):
        handler = rtms.webhook_handler(lambda p: None, verify=False)
        assert handler('{"event":"x","n":' + '9' * 5000 + '}').status == 400
        assert handler('[' * 200000).status == 400

    def test_debug_diagnostics_redact_computed_signature(self, monkeypatch):
        monkeypatch.setenv('ZM_RTMS_DEBUG_SIGNATURES', 'true')
        records = []
        rtms.configure_logger({'level': 'trace', 'sink': records.append})
        v = VECTORS['signatures'][0]
        rtms.verify_webhook_signature(v['body'], v['timestamp'], 'v0=' + 'c' * 64, SECRET, tolerance_seconds=0)
        dumped = json.dumps(records, default=str)
        assert 'computed_prefix' in dumped
        assert v['signature'][3:] not in dumped

    def test_async_callback_error_in_sync_handler_is_logged(self):
        import asyncio
        records = []
        rtms.configure_logger({'level': 'error', 'sink': records.append})

        async def boom(payload):
            raise RuntimeError('async boom')

        handler = rtms.webhook_handler(boom, verify=False)

        async def main():
            result = handler('{"event":"meeting.rtms_started"}')
            await asyncio.sleep(0.05)
            return result

        assert asyncio.run(main()).status == 200
        assert any('async boom' in r['message'] for r in records)


class TestClientLifetime:
    def test_left_client_is_garbage_collected(self):
        import gc
        import weakref
        c = rtms.Client()
        c.on_transcript_data(lambda *a: None)
        c._ensure_leave_handler()        # what join() registers
        c.leave()
        ref = weakref.ref(c)
        del c
        gc.collect()
        assert ref() is None


class TestFrameworkAgnosticHandler:
    def test_valid_forged_and_validation(self):
        events = []
        handler = rtms.webhook_handler(lambda p: events.append(p['event']), secret=SECRET, tolerance_seconds=0)
        v = VECTORS['signatures'][0]
        ok = handler(v['body'].encode(), {'X-Zm-Request-Timestamp': v['timestamp'], 'X-Zm-Signature': v['signature']})
        forged = handler(v['body'], {'x-zm-request-timestamp': v['timestamp'], 'x-zm-signature': 'v0=' + 'a' * 64})
        assert (ok.status, forged.status) == (200, 401)
        assert events == ['meeting.rtms_started']

    def test_no_url_validation_oracle_when_verify_disabled(self):
        events = []
        handler = rtms.webhook_handler(lambda p: events.append(p['event']), secret=SECRET, verify=False)
        body = json.dumps({'event': 'endpoint.url_validation', 'payload': {'plainToken': VECTORS['url_validation']['plainToken']}})
        result = handler(body)
        assert result.status == 200 and 'encryptedToken' not in result.body
        assert events == ['endpoint.url_validation']   # v1.1 behaviour: callback decides

    def test_async_callback_inside_running_loop_is_scheduled_not_dropped(self):
        records = []
        rtms.configure_logger({'level': 'warn', 'sink': records.append})
        c = rtms.Client()
        ran = []

        async def cb(*args):
            ran.append(args[0])

        wrapped = c._wrap_callback(cb)          # registered with no running loop

        async def call_inside_running_loop():
            wrapped(b'a', 1, 0, None)
            wrapped(b'b', 1, 0, None)
            for _ in range(50):
                if len(ran) == 2:
                    break
                await asyncio.sleep(0.01)

        asyncio.run(call_inside_running_loop())
        assert ran == [b'a', b'b']
        assert not [r for r in records if 'Dropping async callback' in r['message']]

    def test_bad_payloads(self):
        handler = rtms.webhook_handler(lambda p: None, verify=False)
        assert handler(b'not json').status == 400
        assert handler(b'[1,2]').status == 400
        assert handler(b'{"payload":{}}').status == 400

    def test_async_variant_awaits_coroutines(self):
        import asyncio
        seen = []

        async def cb(payload):
            seen.append(payload['event'])

        handler = rtms.webhook_handler_async(cb, verify=False)
        result = asyncio.run(handler('{"event":"meeting.rtms_stopped"}'))
        assert result.status == 200 and seen == ['meeting.rtms_stopped']

    def test_verify_without_secret_is_config_error(self):
        with pytest.raises(ValueError, match='requires a secret'):
            rtms.webhook_handler(lambda p: None, verify=True)


# ============================================================================
# Built-in WebhookServer over HTTP (#113, #120, hardening)
# ============================================================================

def _free_port():
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


def _request(port, method, path, body=None, headers=None):
    req = urllib.request.Request(f'http://127.0.0.1:{port}{path}', data=body, method=method, headers=headers or {})
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            return resp.status, resp.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()


@pytest.fixture
def server_factory():
    servers = []

    def make(callback, **kwargs):
        port = _free_port()
        server = rtms.WebhookServer(port, '/zoom', **kwargs)
        assert server.start(callback)
        servers.append(server)
        time.sleep(0.05)
        return port

    yield make
    for server in servers:
        server.stop()


class TestWebhookServer:
    def test_health_checks_and_methods(self, server_factory):
        port = server_factory(lambda p: None, verify=False)
        assert _request(port, 'GET', '/zoom') == (200, b'{"status": "ok"}')
        assert _request(port, 'HEAD', '/zoom')[0] == 200
        assert _request(port, 'GET', '/zoom?probe=1')[0] == 200
        assert _request(port, 'GET', '/elsewhere')[0] == 404
        assert _request(port, 'PUT', '/zoom', b'{}', {'Content-Type': 'application/json'})[0] == 405

    def test_signature_verification(self, server_factory):
        events = []
        port = server_factory(lambda p: events.append(p['event']), secret=SECRET, tolerance_seconds=0)
        v = VECTORS['signatures'][1]
        body = v['body'].encode('utf-8')
        ok = _request(port, 'POST', '/zoom', body, {'x-zm-request-timestamp': v['timestamp'], 'x-zm-signature': v['signature']})
        forged = _request(port, 'POST', '/zoom', body, {'x-zm-request-timestamp': v['timestamp'], 'x-zm-signature': 'v0=' + 'b' * 64})
        assert ok[0] == 200 and forged[0] == 401
        assert events == ['meeting.rtms_started']

    def test_raw_body_available_to_raw_callbacks(self, server_factory):
        captured = {}

        def raw(payload, request, response):
            captured['raw'] = request.raw_body
            response.send({'status': 'ok'})

        port = server_factory(raw, verify=False)
        body = b'{"event":"meeting.rtms_started","payload":{"x":1.0}}'
        assert _request(port, 'POST', '/zoom', body)[0] == 200
        assert captured['raw'] == body   # exact bytes (1.0 preserved), for HMAC

    def test_body_limits_and_errors(self, server_factory):
        def boom(payload):
            raise RuntimeError('secret internal detail')

        port = server_factory(boom, verify=False, max_body_size=64)
        assert _request(port, 'POST', '/zoom', b'{"event":"x","pad":"' + b'y' * 200 + b'"}')[0] == 413
        status, body = _request(port, 'POST', '/zoom', b'{"event":"meeting.rtms_started"}')
        assert status == 500 and b'secret internal detail' not in body
        assert _request(port, 'POST', '/zoom', b'[1]')[0] == 400


# ============================================================================
# Parameter validation parity with Node (pybind objects have no __dict__, so
# the old guard made every check a no-op)
# ============================================================================

class TestParamValidation:
    def _client(self):
        return rtms.Client()

    def test_invalid_audio_codec_rejected(self):
        p = rtms.AudioParams()
        p.codec = 99
        with pytest.raises(ValueError, match='Invalid audio codec: 99'):
            self._client().set_audio_params(p)

    def test_video_data_option_rejected_for_audio(self):
        p = rtms.AudioParams()
        p.dataOpt = rtms.DataOption.VIDEO_SINGLE_ACTIVE_STREAM
        with pytest.raises(ValueError, match='Invalid audio dataOpt'):
            self._client().set_audio_params(p)

    def test_audio_data_option_rejected_for_video(self):
        p = rtms.VideoParams()
        p.dataOpt = rtms.DataOption.AUDIO_MIXED_STREAM
        with pytest.raises(ValueError, match='Invalid video dataOpt'):
            self._client().set_video_params(p)

    def test_invalid_video_resolution_rejected(self):
        p = rtms.VideoParams()
        p.resolution = 42
        with pytest.raises(ValueError, match='Invalid video resolution: 42'):
            self._client().set_video_params(p)

    def test_deskshare_messages_name_deskshare(self):
        p = rtms.DeskshareParams()
        p.codec = 99
        with pytest.raises(ValueError, match='Invalid deskshare codec: 99'):
            self._client().set_deskshare_params(p)

    def test_opus_requires_48k(self):
        p = rtms.AudioParams()
        p.codec = rtms.AudioCodec.OPUS
        p.sampleRate = rtms.AudioSampleRate.SR_16K
        with pytest.raises(ValueError, match='OPUS codec requires 48kHz'):
            self._client().set_audio_params(p)

    def test_first_failure_raised_like_node(self):
        p = rtms.AudioParams()
        p.codec = 99
        p.sampleRate = 99
        with pytest.raises(ValueError) as e:
            self._client().set_audio_params(p)
        assert str(e.value).startswith('Invalid audio codec: 99.') and 'sampleRate' not in str(e.value)

    def test_valid_params_accepted(self):
        c = self._client()
        a = rtms.AudioParams()
        a.codec = rtms.AudioCodec.L16
        a.sampleRate = rtms.AudioSampleRate.SR_16K
        a.dataOpt = rtms.DataOption.AUDIO_MIXED_STREAM
        a.duration = 20
        a.frameSize = 320
        c.set_audio_params(a)
        v = rtms.VideoParams()
        v.dataOpt = rtms.DataOption.VIDEO_SINGLE_INDIVIDUAL_STREAM
        c.set_video_params(v)
        c.set_deskshare_params(rtms.DeskshareParams())


# ============================================================================
# join() honours ca / is_verify_cert / agent (parity with Node join options)
# ============================================================================

class TestJoinInitOptions:
    PARAMS = {'meeting_uuid': 'm-uuid', 'rtms_stream_id': 's-id',
              'server_urls': 'wss://rtms.zoom.us', 'signature': 'sig', 'timeout': -1}

    def _run(self, monkeypatch, extra):
        Native = rtms.Client.__bases__[0]
        monkeypatch.setattr(rtms.Client, '_sdk_initialized', False)
        client = rtms.Client()
        client._pending_join_params = dict(self.PARAMS, **extra)
        with patch.object(Native, 'initialize') as init, \
             patch.object(Native, 'alloc', return_value=None), \
             patch.object(Native, 'join', return_value=None):
            client._do_alloc_and_join()
        return init

    def test_options_forwarded(self, monkeypatch, tmp_path):
        ca = tmp_path / 'ca.pem'
        ca.write_text('dummy')
        init = self._run(monkeypatch, {'ca': str(ca), 'is_verify_cert': 0, 'agent': 'my-agent'})
        init.assert_called_once_with(str(ca), 0, 'my-agent')

    def test_kwargs_merged_over_payload_dict(self, monkeypatch, tmp_path):
        Native = rtms.Client.__bases__[0]
        monkeypatch.setattr(rtms.Client, '_sdk_initialized', False)
        ca = tmp_path / 'ca.pem'
        ca.write_text('dummy')
        client = rtms.Client()
        client._assigned_loop = rtms.EventLoop()      # keep join() from starting a thread
        client.join(dict(self.PARAMS), ca=str(ca), is_verify_cert=0, agent='my-agent')
        with patch.object(Native, 'initialize') as init, \
             patch.object(Native, 'alloc', return_value=None), \
             patch.object(Native, 'join', return_value=None) as join:
            client._do_alloc_and_join()
        init.assert_called_once_with(str(ca), 0, 'my-agent')
        join.assert_called_once_with('m-uuid', 's-id', 'sig', 'wss://rtms.zoom.us', -1)

    def test_defaults_unchanged(self, monkeypatch):
        monkeypatch.delenv('ZM_RTMS_CA', raising=False)
        init = self._run(monkeypatch, {})
        init.assert_called_once_with(rtms.find_ca_certificate(), 1, 'python-rtms')


# ============================================================================
# leave() releases the C SDK handle on the EventLoop thread that allocated it
# ============================================================================

class TestLeaveReleasesOnLoopThread:
    @pytest.fixture
    def native(self, monkeypatch):
        """Mock the native SDK calls, recording the thread each one runs on."""
        import contextlib
        Native = rtms.Client.__bases__[0]
        monkeypatch.setattr(rtms.Client, '_sdk_initialized', True)   # never init the real SDK
        calls = {'alloc': [], 'release': [], 'poll_hook': None, 'join_hook': None}

        def poll(*_):
            if calls['poll_hook']:
                calls['poll_hook']()

        def join(*_):
            if calls['join_hook']:
                calls['join_hook']()

        loops = []
        with contextlib.ExitStack() as stack:
            stack.enter_context(patch.object(Native, 'alloc', side_effect=lambda *a: calls['alloc'].append(threading.get_ident())))
            stack.enter_context(patch.object(Native, 'join', side_effect=join))
            stack.enter_context(patch.object(Native, 'poll', side_effect=poll))
            stack.enter_context(patch.object(Native, 'release', side_effect=lambda *a: calls['release'].append(threading.get_ident())))

            def start():
                loop = rtms.EventLoop(poll_interval=0.005, name='rtms-test-loop').start()
                loops.append(loop)
                return loop
            calls['start'] = start
            yield calls
            for loop in loops:          # stop loop threads before the patches go away
                loop.stop()
                loop.join(timeout=2)
                assert not loop._thread.is_alive()

    @staticmethod
    def _join(loop, wait_active=True):
        client = rtms.Client()
        loop.add(client)
        client.join(meeting_uuid='m-uuid', rtms_stream_id='s-id',
                    server_urls='wss://rtms.zoom.us', signature='sig')
        if wait_active:
            assert _wait(lambda: loop._owns(client) == 'active' and client._running)
        return client

    def test_leave_from_foreign_thread(self, native):
        loop = native['start']()
        client = self._join(loop)
        assert client.leave() is True
        assert native['release'] == [loop._thread.ident]
        assert native['alloc'] == [loop._thread.ident]
        assert threading.get_ident() != loop._thread.ident

    def test_session_ended_by_sdk_is_released_on_loop(self, native):
        loop = native['start']()
        client = self._join(loop)
        client._running = False            # what the on_leave hook does
        assert _wait(lambda: native['release'])
        assert native['release'] == [loop._thread.ident]
        assert client.leave() is True       # later leave() is a no-op
        assert len(native['release']) == 1

    def test_leave_before_loop_runs_never_allocates(self, native):
        loop = rtms.EventLoop(poll_interval=0.005)
        client = self._join(loop, wait_active=False)
        assert client.leave() is True
        loop._drain_pending()
        assert native['alloc'] == []

    def test_leave_during_inflight_join_is_honoured_on_loop_thread(self, native):
        in_join, proceed = threading.Event(), threading.Event()

        def slow_join():
            in_join.set()
            proceed.wait(2)
        native['join_hook'] = slow_join
        loop = native['start']()
        client = self._join(loop, wait_active=False)
        assert in_join.wait(2)
        result = {}
        t = threading.Thread(target=lambda: result.setdefault('ok', client.leave()))
        t.start()
        time.sleep(0.05)
        assert native['release'] == []      # leave() waits for the loop instead of releasing here
        proceed.set()
        t.join(3)
        assert result.get('ok') is True
        assert native['release'] == [loop._thread.ident]
        assert client._running is False and loop._owns(client) == ''

    def test_leave_from_callback_on_loop_thread_defers_release(self, native):
        loop = native['start']()
        client = self._join(loop)
        returned = []

        def leave_inside_poll():
            native['poll_hook'] = None
            returned.append(client.leave())
            returned.append(list(native['release']))   # nothing released inside poll()
        native['poll_hook'] = leave_inside_poll
        assert _wait(lambda: native['release'])
        assert returned == [True, []]
        assert native['release'] == [loop._thread.ident]

    def test_slow_loop_defers_release_after_timeout(self, native, monkeypatch):
        monkeypatch.setattr(rtms.Client, '_LEAVE_RELEASE_TIMEOUT', 0.05)
        busy, unblock = threading.Event(), threading.Event()

        def slow_poll():
            busy.set()
            unblock.wait(2)
        loop = native['start']()
        client = self._join(loop)
        native['poll_hook'] = slow_poll
        assert busy.wait(2)
        assert client.leave() is False       # timed out, but did not release on this thread
        assert native['release'] == []
        native['poll_hook'] = None
        unblock.set()
        assert _wait(lambda: native['release'])
        assert native['release'] == [loop._thread.ident]

    def test_failed_join_releases_on_loop_thread(self, native):
        def boom():
            raise RuntimeError('join failed')
        native['join_hook'] = boom
        loop = native['start']()
        client = self._join(loop, wait_active=False)
        assert _wait(lambda: native['release'])
        assert native['release'] == [loop._thread.ident]
        assert loop._owns(client) == ''


def _wait(predicate, timeout=2.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        if predicate():
            return True
        time.sleep(0.005)
    return bool(predicate())


# ============================================================================
# A released client rejects further calls, as Node does, instead of silently
# buffering them for an alloc() that never comes
# ============================================================================

class TestReleasedClientThrows:
    RELEASED = 'client has been released'

    @pytest.fixture
    def released(self):
        c = rtms._ClientBase()
        c.alloc()
        c.release()
        return c

    @pytest.mark.parametrize('call', [
        lambda c: c.subscribe_event([rtms.EVENT_ACTIVE_SPEAKER_CHANGE]),
        lambda c: c.unsubscribe_event([rtms.EVENT_ACTIVE_SPEAKER_CHANGE]),
        lambda c: c.set_proxy('http', 'http://127.0.0.1:9'),
        lambda c: c.set_transport_protocol(rtms.TransportProtocol.WEBSOCKET),
        lambda c: c.subscribe_video(1, True),
        lambda c: c.alloc(),
    ])
    def test_calls_after_release_throw(self, released, call):
        with pytest.raises(Exception, match=self.RELEASED):
            call(released)

    def test_release_is_idempotent(self, released):
        released.release()

    def test_unallocated_client_still_buffers(self):
        c = rtms._ClientBase()
        c.subscribe_event([rtms.EVENT_ACTIVE_SPEAKER_CHANGE])
        c.release()  # never allocated: nothing was released
        c.subscribe_event([rtms.EVENT_ACTIVE_SPEAKER_CHANGE])


# ============================================================================
# async callbacks registered without a running loop (e.g. from the webhook
# thread under rtms.run_async()) are scheduled on the loop at dispatch time
# ============================================================================

class TestAsyncCallbackDispatch:
    @staticmethod
    def _register_off_loop(client, fn):
        box = {}
        t = threading.Thread(target=lambda: box.setdefault('w', client._wrap_callback(fn)))
        t.start()
        t.join()
        return box['w']

    def test_fired_on_asyncio_thread_runs(self):
        client = rtms.Client()
        got = []

        async def on_transcript(data, size, ts, md):
            got.append((data, threading.current_thread().name))
        wrapper = self._register_off_loop(client, on_transcript)

        async def main():
            wrapper(b'hello', 5, 0, None)       # as poll() would, from inside run_async
            for _ in range(50):
                if got:
                    break
                await asyncio.sleep(0.01)
        asyncio.run(main())
        assert got and got[0][0] == b'hello'

    def test_fired_from_loop_thread_uses_run_async_loop(self):
        loop = rtms.EventLoop(poll_interval=0.005)
        client = rtms.Client()
        client._assigned_loop = loop
        got, ready = [], threading.Event()

        async def on_audio(data, size, ts, md):
            got.append(asyncio.get_running_loop())
        wrapper = self._register_off_loop(client, on_audio)
        aio = asyncio.new_event_loop()

        async def drive():
            task = asyncio.ensure_future(loop.run_async())
            ready.set()
            while not got:
                await asyncio.sleep(0.01)
            loop.stop()
            await task
        t = threading.Thread(target=lambda: aio.run_until_complete(drive()))
        t.start()
        assert ready.wait(2)
        assert _wait(lambda: loop._aio_loop is not None)
        wrapper(b'x', 1, 0, None)               # from a thread with no asyncio loop
        t.join(3)
        aio.close()
        assert got == [aio]
