#!/usr/bin/env python3
"""Python language subject for the live RTMS probe (see tests/e2e/PROTOCOL.md).

Runs the binding's own webhook server (rtms.on_webhook_event) on ZM_RTMS_PORT:
it is the endpoint behind the developer's tunnel and receives Zoom's
deliveries. A meeting.rtms_started for this run's meeting (identity from
`prepare` / `meeting`) is joined with the spec set by `prepare`; any other is
kept until `join` asks for it. Answers JSON-line commands on stdin. stdout
carries protocol messages only; everything else goes to stderr. Behaviour
mirrors tests/e2e/probes/node-probe.js so the orchestrator judges both bindings
the same way.

Threading tiers (spec.tier, Python only):
  default    rtms.run() on the thread "rtms-default" (started at startup)
  eventloop  a dedicated rtms.EventLoop ("rtms-eventloop") the client is added to
  pool       rtms.EventLoopPool(threads=2), pool.run() on "rtms-pool"
  executor   Client(executor=ThreadPoolExecutor(4)) on the default loop
  async      async def data callbacks; rtms.run_async() on "rtms-asyncio"
rtms.run() and rtms.run_async() drive the module's single default loop, so
moving between the sync and async default loop stops one and starts the other.
That is refused while a client is active (prepare fails with TierSwitchError);
`reset` releases the current client first.
"""

import asyncio
import hashlib
import hmac
import http.client
import importlib.util
import json
import math
import os
import platform
import re
import secrets
import sys
import threading
import time
import traceback
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor

# Only protocol messages may reach stdout: keep the real stream for the writer
# and send every other print (SDK print backend, tracebacks) to stderr.
_PROTOCOL_OUT = sys.stdout
sys.stdout = sys.stderr

import rtms  # noqa: E402  (imported after the stdout redirect on purpose)

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(os.path.dirname(os.path.dirname(HERE)))


def _load_checks():
    # Loaded by path so the subject also works under `python -I` (no script dir on sys.path).
    spec = importlib.util.spec_from_file_location('rtms_e2e_checks', os.path.join(HERE, 'checks.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


checks = _load_checks()

PORT = int(os.getenv('ZM_RTMS_PORT') or 8080)
WEBHOOK_PATH = os.getenv('ZM_RTMS_PATH') or '/'
LOG_LEVEL = os.getenv('ZM_RTMS_LOG_LEVEL') or 'debug'
FEATURES = dict(rtms.SDK_FEATURES)
PLATFORM = rtms.SDK_PLATFORM

CAP_CALLBACK_ARGS = 50
CAP_VIOLATIONS = 20
CAP_SAMPLES = 3
CAP_USER_IDS = 50
CAP_TEXTS = 20
CAP_TEXT_CHARS = 300
CAP_WARNINGS = 20
CAP_LOG_EVENTS = 200          # per scenario, so a noisy SDK cannot flood the pipe
CAP_ERRORS = 50
CAP_WEBHOOKS = 50
CAP_HELD = 20
CAP_THREAD_NAMES = 10
EVENT_EX_CHARS = 2000
MEDIA_EVENT_INTERVAL_MS = 1000
WEBHOOK_MAX_BODY = 1024 * 1024  # rtms.WebhookServer default
# 'flush pending subscriptions': subscriptions made before join are logged when they are sent after join confirm.
LOG_MATCHES = ('subscribe_event', 'flush pending subscriptions', 'set_option', 'join confirm', 'config')
# The binding's webhook server logs every delivery it refuses for its signature.
REJECTED_RE = re.compile(r'^Webhook signature verification failed \(([^)]+)\)')

TIERS = ('default', 'eventloop', 'pool', 'executor', 'async')
MEDIA = {
    'audio': 'on_audio_data',
    'video': 'on_video_data',
    'deskshare': 'on_deskshare_data',
    'transcript': 'on_transcript_data',
    'chat': 'on_chat_data',
}
PARAM_TYPES = {
    'audio': (rtms.AudioParams, 'set_audio_params'),
    'video': (rtms.VideoParams, 'set_video_params'),
    'deskshare': (rtms.DeskshareParams, 'set_deskshare_params'),
    'transcript': (rtms.TranscriptParams, 'set_transcript_params'),
}
TRANSPORT = {'websocket': rtms.TransportProtocol.WEBSOCKET, 'srt': rtms.TransportProtocol.SRT}
FORMAT = {'json': rtms.MessageFormat.JSON, 'protobuf': rtms.MessageFormat.PROTOBUF}

# ---------------------------------------------------------------------------
# Output and redaction

# Same rules as tests/e2e/lib/redact.js.
_REDACT_PATTERNS = [
    (re.compile(r'([?&](?:zak|token|tk|signature|access_token)=)[^&\s"\']+', re.I), r'\1[redacted]'),
    (re.compile(r'(Bearer\s+)[A-Za-z0-9._~+/=-]+'), r'\1[redacted]'),
    (re.compile(r'("(?:signature|access_token|zak|start_url|password|encrypted_password|pstn_password|'
                r'h323_password|secret)"\s*:\s*")[^"]*(")', re.I), r'\1[redacted]\2'),
    (re.compile(r'\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b'), '[redacted-jwt]'),
]
SECRETS = [s for s in (os.getenv('ZM_RTMS_SECRET'), os.getenv('ZM_RTMS_CLIENT'),
                       os.getenv('ZM_RTMS_WEBHOOK_SECRET')) if s and len(s) >= 6]


def redact(text):
    text = str(text)
    for secret in SECRETS:
        text = text.replace(secret, '[redacted]')
    for pattern, replacement in _REDACT_PATTERNS:
        text = pattern.sub(replacement, text)
    return text


def json_safe(value):
    """Convert SDK return values and callback args to JSON-safe data."""
    if value is None or isinstance(value, (bool, str)):
        return value
    if isinstance(value, int):
        return int(value)  # IntEnum -> int
    if isinstance(value, float):
        return value if math.isfinite(value) else str(value)
    if isinstance(value, (bytes, bytearray, memoryview)):
        return {'type': 'Buffer', 'length': len(value)}
    if isinstance(value, dict):
        return {str(k): json_safe(v) for k, v in value.items()}
    if isinstance(value, (list, tuple, set, frozenset)):
        return [json_safe(v) for v in value]
    return repr(value)


_out_lock = threading.Lock()


def send(message):
    """Write one protocol message to stdout (the only writer)."""
    line = redact(json.dumps(message, separators=(',', ':'), default=repr))
    with _out_lock:
        _PROTOCOL_OUT.write(line + '\n')
        _PROTOCOL_OUT.flush()


def log(message):
    print(redact(f'[python-probe] {message}'), file=sys.stderr, flush=True)


def error_text(exc):
    return f'{exc}' or type(exc).__name__


def now_ms():
    return int(time.time() * 1000)


def snake_case(name):
    return re.sub(r'(?<!^)(?=[A-Z])', '_', name).lower()


class ProbeError(Exception):
    """An error reported to the orchestrator under an explicit name."""

    def __init__(self, name, message):
        super().__init__(message)
        self.name = name


def _attr(obj, name):
    """Read an attribute of a native object; failures become '<error: …>'."""
    try:
        return json_safe(getattr(obj, name))
    except Exception as e:  # noqa: BLE001 - garbage SDK data must not break the callback
        return f'<error: {type(e).__name__}: {e}>'


def _participant(p):
    # The binding passes dicts with user_id/user_name; the stubs say userId/userName.
    if isinstance(p, dict):
        return {'userId': json_safe(p.get('userId', p.get('user_id'))),
                'userName': json_safe(p.get('userName', p.get('user_name')))}
    return {'userId': _attr(p, 'userId'), 'userName': _attr(p, 'userName')}


def _trim_trailing_none(args):
    out = list(args)
    while out and out[-1] is None:
        out.pop()
    return out


def _session_dict(s):
    if s is None:
        return None
    return {k: _attr(s, k) for k in ('sessionId', 'streamId', 'meetingId', 'statTime', 'status',
                                     'isActive', 'isPaused')}


# spec.events name -> (Client method, args mapper for the `cb` event)
EVENTS = {
    'joinConfirm': ('on_join_confirm', lambda reason: [reason]),
    'leave': ('on_leave', lambda reason: [reason]),
    'sessionUpdate': ('on_session_update', lambda op, s: [op, _session_dict(s)]),
    'userUpdate': ('on_user_update', lambda op, p: [op, p and {'id': _attr(p, 'id'), 'name': _attr(p, 'name')}]),
    'participantEvent': ('on_participant_event', lambda kind, ts, people: [
        kind, ts, [_participant(p) for p in (people if isinstance(people, list) else [])]]),
    'activeSpeaker': ('on_active_speaker_event', lambda ts, user_id, user_name: [ts, user_id, user_name]),
    'sharing': ('on_sharing_event', lambda kind, ts, user_id=None, user_name=None: [kind, ts, user_id, user_name]),
    'mediaInterrupted': ('on_media_connection_interrupted', lambda ts: [ts]),
    'participantVideo': ('on_participant_video', lambda user_ids, is_on: [list(user_ids or []), bool(is_on)]),
    'videoSubscribed': ('on_video_subscribed', lambda user_id, status, error: [user_id, status, error]),
    'eventEx': ('on_event_ex', lambda raw: [str(raw)[:EVENT_EX_CHARS]]),
}


def fresh_stats():
    return {
        'media': {},
        'callbacks': {},
        'logs': {'native': 0, 'matches': {m: 0 for m in LOG_MATCHES}, 'warnings': []},
        'logEvents': 0,
        'errors': [],
        'webhooks': [],
        'rtmsStopped': [],
        'ignoredStarts': [],
        'options': [],
        'registrations': {},
        'threads': {},
        'rate': {},
    }


def empty_media(kind):
    m = {'count': 0, 'bytes': 0, 'firstT': None, 'lastT': None, 'sizeMismatch': 0,
         'violations': [], 'samples': [], 'userIds': []}
    if kind in ('video', 'deskshare'):
        m['magic'] = {'ffd8': 0, 'png': 0, 'h264': 0, 'other': 0}
    if kind in ('transcript', 'chat'):
        m['texts'] = []
    return m


class Session:
    """One Client joined (or joining) one stream."""

    def __init__(self, client, stream_id, scenario, tier):
        self.client = client
        self.stream_id = stream_id
        self.scenario = scenario
        self.tier = tier
        self.created_t = now_ms()
        self.join_result = None
        self.join_error = None
        self.join_skipped = None
        self.join_confirm_reason = None
        self.joined = False
        self.left = False
        self.leave_reason = None
        self.released = False
        self.stopped_t = None
        # Last introspect() result while the native client was live: the binding
        # releases the client shortly after the leave callback.
        self.introspection = None


def session_active(session):
    return session is not None and not session.released and not session.left


# ---------------------------------------------------------------------------
# Subject state

class Probe:
    def __init__(self):
        self.lock = threading.RLock()
        self.spec = None
        self.session = None
        self.stats = fresh_stats()
        self.context = None               # 'selftest' | 'lifecycle' while those commands run
        self.selftest_seen = set()
        self.meeting = None               # this run's meeting: {'id', 'uuids'} (from prepare / meeting)
        self.held = {}                    # rtms_stream_id -> {'payload', 'reason', 't'}: starts not joined on arrival
        self.server_error = None          # the webhook server failed to start (e.g. port in use)
        # Tier runtimes, created on first use
        self.default_mode = None          # 'sync' | 'async'
        self.default_thread = None
        self.event_loop = None
        self.pool = None
        self.executor = None
        # Requests to our own server must never go through a proxy from the environment
        self.http = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    # -- startup / shutdown --------------------------------------------------

    def start(self):
        rtms.configure_logger({'level': LOG_LEVEL, 'sink': self.on_log_record})
        if not os.getenv('ZM_RTMS_WEBHOOK_SECRET'):
            log('WARN ZM_RTMS_WEBHOOK_SECRET is not set: webhook signatures are not verified')
        self._start_default('sync')
        try:
            rtms.on_webhook_event(self.on_webhook, port=PORT, path=WEBHOOK_PATH)
            self._wait_for_server()
        except Exception as e:  # noqa: BLE001
            send({'ev': 'error', 'where': 'webhook-server', 'message': error_text(e)})
            self.shutdown(1)
        threading.Thread(target=self._media_ticker, name='rtms-e2e-ticker', daemon=True).start()
        send({'ev': 'ready', **hello()})
        log(f'ready: {PLATFORM}, webhook server {webhook_url()}')

    def _wait_for_server(self, timeout=15.0):
        deadline = time.time() + timeout
        last = None
        while time.time() < deadline:
            if self.server_error:
                raise RuntimeError(self.server_error)
            try:
                status, _, _ = self.request('GET', timeout=1)
                # on_webhook_event reports a bind error synchronously: a 200 from another
                # process on the port must not count as our server.
                if self.server_error:
                    raise RuntimeError(self.server_error)
                if status == 200:
                    return
                last = f'health check returned {status}'
            except OSError as e:
                last = e
            time.sleep(0.1)
        raise RuntimeError(f'webhook server on {webhook_url()} not reachable: {last}')

    def shutdown(self, code=0):
        session = self.session
        if session is not None:
            t = threading.Thread(target=self.release_session, args=(session, 'exit'), daemon=True)
            t.start()
            t.join(6)
        try:
            rtms.stop()
        except Exception:  # noqa: BLE001
            pass
        sys.stderr.flush()
        _PROTOCOL_OUT.flush()
        os._exit(code)  # executor and loop threads must not keep the process alive

    # -- default loop and tiers ----------------------------------------------

    def _start_default(self, mode):
        if mode == 'sync':
            def runner():
                try:
                    rtms.run()
                except Exception as e:  # noqa: BLE001
                    self.record_error('rtms.run', e)
            thread = threading.Thread(target=runner, name='rtms-default', daemon=True)
        else:
            def runner():
                loop = asyncio.new_event_loop()
                asyncio.set_event_loop(loop)
                try:
                    loop.run_until_complete(rtms.run_async())
                except Exception as e:  # noqa: BLE001
                    self.record_error('rtms.run_async', e)
                finally:
                    loop.close()
            thread = threading.Thread(target=runner, name='rtms-asyncio', daemon=True)
        thread.start()
        # join() routes to the default loop only once run()/run_async() has
        # published it (rtms._default_loop); earlier joins get an implicit loop.
        if not _wait_until(lambda: getattr(rtms, '_default_loop', None) is not None):
            raise RuntimeError(f'the {mode} default event loop did not start')
        self.default_mode = mode
        self.default_thread = thread

    def _stop_default(self):
        if self.default_thread is None:
            return
        rtms.stop()
        self.default_thread.join(5)
        if not _wait_until(lambda: getattr(rtms, '_default_loop', None) is None):
            raise RuntimeError('the default event loop did not stop')
        self.default_thread = None
        self.default_mode = None

    def ensure_tier(self, tier):
        if tier == 'eventloop' and self.event_loop is None:
            self.event_loop = rtms.EventLoop(name='rtms-eventloop').start()
        elif tier == 'pool' and self.pool is None:
            pool = rtms.EventLoopPool(threads=2)
            # pool.run() drives both loops on the thread that calls it
            threading.Thread(target=pool.run, name='rtms-pool', daemon=True).start()
            self.pool = pool
        elif tier == 'executor' and self.executor is None:
            self.executor = ThreadPoolExecutor(4, thread_name_prefix='rtms-executor')

        wanted = {'default': 'sync', 'executor': 'sync', 'async': 'async'}.get(tier)
        if wanted and wanted != self.default_mode:
            s = self.session
            # Only a client handed to the default loop pins it (skipped joins do not).
            if session_active(s) and s.join_result is True and s.tier in ('default', 'executor', 'async'):
                raise ProbeError('TierSwitchError',
                                 f'cannot switch the default loop to {wanted} for tier "{tier}" while a client '
                                 'is active; reset or leave first')
            self._stop_default()
            self._start_default(wanted)

    # -- recording -----------------------------------------------------------

    def _note_thread(self, kind):
        name = threading.current_thread().name
        names = self.stats['threads'].setdefault(kind, [])
        if name not in names and len(names) < CAP_THREAD_NAMES:
            names.append(name)

    def record_error(self, where, exc):
        message = error_text(exc)
        with self.lock:
            if len(self.stats['errors']) < CAP_ERRORS:
                self.stats['errors'].append({'where': where, 'message': redact(message), 't': now_ms()})
        send({'ev': 'error', 'where': where, 'message': message})
        log(f'error in {where}: {"".join(traceback.format_exception(exc)).rstrip()}')

    def record_callback(self, name, args):
        args = json_safe(args)
        with self.lock:
            entries = self.stats['callbacks'].setdefault(name, [])
            if len(entries) < CAP_CALLBACK_ARGS:
                entries.append(args)
            self._note_thread(name)
        send({'ev': 'cb', 'name': name, 't': now_ms(), 'args': args})

    def _media_stats(self, kind):
        media = self.stats['media']
        if kind not in media:
            media[kind] = empty_media(kind)
        return media[kind]

    def on_media_packet(self, kind, data, size, timestamp, metadata):
        now = now_ms()
        length = len(data) if data is not None else 0
        problems = checks.validate_metadata(metadata, now, kind)
        fields = checks.metadata_dict(metadata)
        flush = None
        with self.lock:
            m = self._media_stats(kind)
            m['count'] += 1
            m['bytes'] += length
            if m['firstT'] is None:
                m['firstT'] = now
            m['lastT'] = now
            if size != length:
                m['sizeMismatch'] += 1
            self._note_thread(kind)
            if problems and len(m['violations']) < CAP_VIOLATIONS:
                m['violations'].append({'problems': problems, 'md': fields})
            if len(m['samples']) < CAP_SAMPLES:
                m['samples'].append({
                    'size': json_safe(size), 'timestamp': json_safe(timestamp),
                    **{k: fields.get(k) for k in ('userId', 'userName', 'channelId', 'startTs', 'endTs')},
                })
            user_id = fields.get('userId')
            if isinstance(user_id, int) and user_id not in m['userIds'] and len(m['userIds']) < CAP_USER_IDS:
                m['userIds'].append(user_id)
            if 'magic' in m:
                m['magic'][checks.payload_magic(data)] += 1
            if 'texts' in m and length:
                m['texts'].append(bytes(data).decode('utf-8', errors='replace')[:CAP_TEXT_CHARS])
                del m['texts'][:-CAP_TEXTS]

            rate = self.stats['rate'].setdefault(kind, {'count': 0, 'bytes': 0, 'lastEmit': 0})
            rate['count'] += 1
            rate['bytes'] += length
            if now - rate['lastEmit'] >= MEDIA_EVENT_INTERVAL_MS:
                flush = self._take_rate(kind, rate, now)
        if flush:
            send(flush)

    @staticmethod
    def _take_rate(kind, rate, now):
        event = {'ev': 'media', 'media': kind, 't': now, 'count': rate['count'], 'bytes': rate['bytes']}
        rate['count'] = rate['bytes'] = 0
        rate['lastEmit'] = now
        return event

    def _media_ticker(self):
        """Emit the tail of a burst once its 1 s window has passed."""
        while True:
            time.sleep(0.25)
            now = now_ms()
            events = []
            with self.lock:
                for kind, rate in self.stats['rate'].items():
                    if rate['count'] and now - rate['lastEmit'] >= MEDIA_EVENT_INTERVAL_MS:
                        events.append(self._take_rate(kind, rate, now))
            for event in events:
                send(event)

    def on_log_record(self, record):
        level = record.get('level')
        level_name = str(record.get('level_name') or '').upper()
        component = record.get('component') or ''
        message = str(record.get('message') or '')
        stream_id = record.get('stream_id')
        source = record.get('source')
        event = None
        if component == 'webhook':
            if message.startswith('Error starting webhook server'):
                self.server_error = message
            rejected = REJECTED_RE.match(message)
            if rejected:
                self.on_rejected_delivery(rejected.group(1))
        with self.lock:
            logs = self.stats['logs']
            if source == 'native':
                logs['native'] += 1
                text = f'{component} {message}'.lower()
                for m in LOG_MATCHES:
                    if m in text:
                        logs['matches'][m] += 1
            if level in (rtms.LogLevel.ERROR, rtms.LogLevel.WARN):
                entry = {'level': 'ERROR' if level == rtms.LogLevel.ERROR else 'WARN', 'component': component,
                         'message': message, 'streamId': stream_id, 'source': source}
                if self.context:
                    entry['context'] = self.context  # provoked by our own checks
                if len(logs['warnings']) < CAP_WARNINGS:
                    logs['warnings'].append({**entry, 't': now_ms()})
                if self.stats['logEvents'] < CAP_LOG_EVENTS:
                    self.stats['logEvents'] += 1
                    event = {'ev': 'log', **entry}
        if event:
            send(event)
        # Mirror to stderr for the orchestrator's subject log (TRACE stays out: too chatty).
        if level is not None and level <= rtms.LogLevel.DEBUG:
            prefix = f' [{stream_id}]' if stream_id else ''
            log(f'{level_name} {source}/{component}{prefix}: {message}')

    # -- webhook and session setup -------------------------------------------

    # -- this run's meeting --------------------------------------------------

    def set_meeting(self, meeting):
        if meeting is None:
            self.meeting = None
            return
        if not isinstance(meeting, dict):
            raise TypeError('meeting must be an object { id, uuids } or null')
        uuids = [u for u in (meeting.get('uuids') or []) if isinstance(u, str) and u]
        meeting_id = meeting.get('id')
        self.meeting = {'id': None if meeting_id is None else str(meeting_id), 'uuids': uuids}

    def belongs_to_meeting(self, payload):
        """An app only joins streams of the meeting it is working for."""
        m = self.meeting
        if not m or not isinstance(payload, dict):
            return False
        if m['id'] is not None and payload.get('meeting_id') is not None and str(payload['meeting_id']) == m['id']:
            return True
        uuid = payload.get('meeting_uuid')
        return isinstance(uuid, str) and uuid in m['uuids']

    def hold_start(self, stream_id, payload, reason, t):
        if not stream_id:
            return
        with self.lock:
            self.held.pop(stream_id, None)
            self.held[stream_id] = {'payload': payload, 'reason': reason, 't': t}
            while len(self.held) > CAP_HELD:
                self.held.pop(next(iter(self.held)))
            self.stats['ignoredStarts'].append({'streamId': stream_id, 'reason': reason, 't': t})
        log(f'rtms_started for {stream_id} not joined: {reason}; kept until "join"')

    def on_rejected_delivery(self, reason):
        t = now_ms()
        message = {'ev': 'webhook', 'accepted': False, 'status': 401, 'reason': reason, 't': t}
        if self.context == 'selftest':
            message['selftest'] = True  # provoked by our own checks
        send(message)
        with self.lock:
            if len(self.stats['webhooks']) < CAP_WEBHOOKS:
                self.stats['webhooks'].append({'accepted': False, 'status': 401, 'reason': reason, 't': t,
                                               'selftest': bool(message.get('selftest'))})

    def on_webhook(self, body):
        event = body.get('event')
        payload = body.get('payload') if isinstance(body.get('payload'), dict) else {}
        stream_id = payload.get('rtms_stream_id')
        t = now_ms()
        selftest = is_selftest_payload(body)
        if selftest and isinstance(payload.get('nonce'), str):
            with self.lock:
                self.selftest_seen.add(payload['nonce'])

        # Decide before reporting, so the orchestrator sees what the subject did.
        decision = None
        if event == 'meeting.rtms_started' and not selftest:  # selftest traffic must never join
            if not self.belongs_to_meeting(payload):
                decision = {'action': 'held', 'reason': "not this run's meeting"}
            elif self.spec is None:
                decision = {'action': 'held', 'reason': 'not prepared'}
            else:
                decision = {'action': 'join'}

        # Never report signature or server_urls.
        message = {'ev': 'webhook', 'accepted': True, 'event': event, 'streamId': stream_id,
                   'meeting_uuid': payload.get('meeting_uuid'), 't': t}
        for key in ('meeting_id', 'stop_reason', 'operator_id'):
            if key in payload:
                message[key] = payload[key]
        if event == 'meeting.rtms_started':
            message['bodyHash'] = body_hash(body)
        if decision:
            message.update(decision)
        if selftest:
            message['selftest'] = True
        send(message)
        with self.lock:
            if len(self.stats['webhooks']) < CAP_WEBHOOKS:
                self.stats['webhooks'].append({'accepted': True, 'event': event, 'streamId': stream_id, 't': t,
                                               'selftest': selftest, **(decision or {})})
        try:
            if decision and decision['action'] == 'join':
                self.start_session(payload)
            elif decision and decision['action'] == 'held':
                self.hold_start(stream_id, payload, decision['reason'], t)
            elif event == 'meeting.rtms_stopped' and not selftest:
                with self.lock:
                    self.held.pop(stream_id, None)  # a stopped stream cannot be joined
                    current = self.session
                    self.stats['rtmsStopped'].append({
                        'streamId': stream_id, 't': t,
                        'active': current is not None and current.stream_id == stream_id})
                    if current is not None and current.stream_id == stream_id:
                        current.stopped_t = t
        except Exception as e:  # noqa: BLE001 - reported; the webhook still gets 200
            self.record_error(f'webhook:{event}', e)

    def start_session(self, payload):
        stream_id = payload.get('rtms_stream_id')
        with self.lock:
            spec = self.spec
            current = self.session
        if spec is None:
            with self.lock:
                self.stats['ignoredStarts'].append({'streamId': stream_id, 'reason': 'no prepared spec', 't': now_ms()})
            log(f'rtms_started for {stream_id} ignored: no prepared spec')
            return
        if session_active(current) and current.stream_id == stream_id:
            with self.lock:
                self.stats['ignoredStarts'].append({'streamId': stream_id, 'reason': 'client already active for stream',
                                                    't': now_ms()})
            return
        if current is not None:
            self.release_session(current, 'restart' if current.stream_id == stream_id else 'new-stream')

        tier = spec.get('tier') or 'default'
        client = rtms.Client(executor=self.executor) if tier == 'executor' else rtms.Client()
        session = Session(client, stream_id, spec.get('scenario'), tier)
        with self.lock:
            self.session = session

        expected_throw = self.apply_options(session, spec.get('options') or {})

        for kind, values in (spec.get('params') or {}).items():
            try:
                params, setter = build_params(kind, values)
                getattr(client, setter)(params)
            except Exception as e:  # noqa: BLE001
                self.record_error(f'params:{kind}', e)
        if isinstance(spec.get('subscribe'), list) and spec['subscribe']:
            try:
                client.subscribe_event([int(e) for e in spec['subscribe']])
            except Exception as e:  # noqa: BLE001
                self.record_error('subscribeEvent', e)
        try:
            self.register_callbacks(session, spec)
        except Exception as e:  # noqa: BLE001
            self.record_error('register', e)

        if expected_throw:
            session.join_skipped = 'an option threw as expected'
            log(f'not joining {stream_id}: {session.join_skipped}')
            return
        try:
            if tier == 'eventloop':
                self.event_loop.add(client)
            elif tier == 'pool':
                self.pool.add(client)
            log(f'joining {stream_id} (tier {tier})')
            session.join_result = client.join(payload)
        except Exception as e:  # noqa: BLE001
            session.join_result = False
            session.join_error = _error_value(e)
            self.record_error('join', e)

    def apply_options(self, session, options):
        """Apply spec.options; returns True when an option threw as expected (no join)."""
        client = session.client
        steps = []
        if 'transport' in options:
            steps.append(('transport', options['transport'],
                          lambda: client.set_transport_protocol(_resolve_enum(TRANSPORT, options['transport'],
                                                                              'transport'))))
        if 'format' in options:
            steps.append(('format', options['format'],
                          lambda: client.set_message_format(_resolve_enum(FORMAT, options['format'], 'format'))))
        if 'ale' in options:
            steps.append(('ale', options['ale'], lambda: client.set_application_layer_encryption(bool(options['ale']))))
        if options.get('proxy') is not None:
            proxy = options['proxy']
            steps.append(('proxy', proxy, lambda: client.set_proxy(proxy.get('type'), proxy.get('url'))))

        expected_throw = False
        for name, value, fn in steps:
            expected = _throw_expected(options, name, value)
            entry = {'option': name, 'value': json_safe(value), 'expected': expected, 'ok': True,
                     'result': None, 'error': None}
            try:
                entry['result'] = json_safe(fn())
                if expected:
                    entry['note'] = 'expected a throw, call succeeded'
            except Exception as e:  # noqa: BLE001
                entry['ok'] = False
                entry['error'] = _error_value(e)
                if expected:
                    expected_throw = True
                else:
                    self.record_error(f'option:{name}', e)
            with self.lock:
                self.stats['options'].append(entry)
        return expected_throw

    def _guard(self, session, where, fn):
        def wrapper(*args):
            if self.session is not session:
                return  # late callback from a replaced client
            try:
                fn(*args)
            except Exception as e:  # noqa: BLE001
                self.record_error(where, e)
        return wrapper

    def register_callbacks(self, session, spec):
        client = session.client
        is_async = session.tier == 'async'
        registrations = self.stats['registrations']

        for kind in spec.get('media') or []:
            with self.lock:
                self._media_stats(kind)
            handler = self._guard(session, f'cb:{kind}',
                                  lambda data, size, ts, md, k=kind: self.on_media_packet(k, data, size, ts, md))
            if is_async:
                # Data callbacks of the async tier are coroutines (bridged by the binding).
                async def async_handler(data, size, ts, md, h=handler):
                    h(data, size, ts, md)
                registrations[kind] = json_safe(getattr(client, MEDIA[kind])(async_handler))
            else:
                registrations[kind] = json_safe(getattr(client, MEDIA[kind])(handler))
            if kind == 'chat':
                self.stats['chatSupported'] = bool(FEATURES.get('CHAT'))

        # joinConfirm and leave are always observed: the orchestrator waits on them.
        names = ['joinConfirm', 'leave'] + [n for n in spec.get('events') or [] if n not in ('joinConfirm', 'leave')]
        for name in names:
            method, map_args = EVENTS[name]

            def on_event(*raw, name=name, map_args=map_args):
                if name == 'joinConfirm':
                    session.join_confirm_reason = raw[0] if raw else None
                    session.joined = bool(raw) and raw[0] == 0
                    session.introspection = introspect(session)
                elif name == 'leave':
                    # Runs before the binding releases the native client.
                    session.introspection = introspect(session)
                    session.left = True
                    session.leave_reason = raw[0] if raw else None
                self.record_callback(name, _trim_trailing_none(map_args(*raw)))

            registrations[name] = json_safe(getattr(client, method)(self._guard(session, f'cb:{name}', on_event)))

    def release_session(self, session, why):
        if session is None or session.released:
            return
        session.introspection = introspect(session)
        session.released = True
        try:
            session.client.leave()
        except Exception as e:  # noqa: BLE001
            self.record_error(f'release:{why}', e)

    def require_client(self):
        session = self.session
        if session is None:
            raise ProbeError('Error', 'no client: no meeting.rtms_started has been handled since the last reset')
        return session

    # -- HTTP to the subject's own webhook server ----------------------------

    def request(self, method, body=None, headers=None, timeout=5):
        req = urllib.request.Request(webhook_url(), data=body, method=method, headers=headers or {})
        try:
            with self.http.open(req, timeout=timeout) as resp:
                return resp.status, resp.read(), resp.headers
        except urllib.error.HTTPError as e:
            return e.code, e.read(), e.headers


def webhook_url():
    return f'http://127.0.0.1:{PORT}{WEBHOOK_PATH}'


def is_selftest_payload(body):
    """Webhook deliveries the subject's selftest sends to its own server."""
    payload = body.get('payload') if isinstance(body, dict) else None
    return isinstance(payload, dict) and payload.get('probe') == 'selftest'


def body_hash(body):
    text = json.dumps(body, separators=(',', ':'), sort_keys=True, default=repr)
    return hashlib.sha256(text.encode('utf-8')).hexdigest()[:16]


def _wait_until(predicate, timeout=5.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        if predicate():
            return True
        time.sleep(0.02)
    return predicate()


def _resolve_enum(table, value, what):
    if isinstance(value, int) and not isinstance(value, bool):
        return value
    key = str(value).lower()
    if key not in table:
        raise ValueError(f'unknown {what} "{value}"')
    return table[key]


def _throw_expected(options, name, value):
    """A throw is expected when the spec says so or the platform's SDK lacks the feature."""
    declared = options.get('expectThrow')
    if declared is True:
        return True
    if isinstance(declared, list):
        return name in declared
    if declared is False:
        return False
    if name == 'transport':
        return str(value).lower() == 'srt' and not FEATURES.get('SRT')
    if name == 'format':
        return str(value).lower() == 'protobuf' and not FEATURES.get('PROTOBUF')
    return False


def build_params(kind, values):
    """Build AudioParams/VideoParams/DeskshareParams/TranscriptParams from a camelCase dict."""
    if kind not in PARAM_TYPES:
        raise ValueError(f'setParams: unknown kind "{kind}" (audio, video, deskshare, transcript)')
    cls, setter = PARAM_TYPES[kind]
    params = cls()
    for key, value in (values or {}).items():
        for attr in (key, snake_case(key)):   # e.g. DeskshareParams only has data_opt
            if hasattr(params, attr):
                setattr(params, attr, value)
                break
        else:
            raise ValueError(f'unknown {kind} parameter "{key}"')
    return params, setter


def _error_value(exc):
    return {
        'name': exc.name if isinstance(exc, ProbeError) else type(exc).__name__,
        'message': error_text(exc),
        'code': json_safe(getattr(exc, 'code', None)),
    }


def _rtms_version():
    try:
        from importlib.metadata import version
        return version('rtms')
    except Exception:  # noqa: BLE001
        return getattr(rtms, '__version__', None)


def hello():
    return {
        'lang': 'python',
        'platform': PLATFORM,
        'features': FEATURES,
        'version': _rtms_version(),
        'pid': os.getpid(),
        'python': platform.python_version(),
    }


probe = Probe()

# ---------------------------------------------------------------------------
# Commands


def arg(request, key, default=None):
    """Command fields are top-level (as sent by lib/subject.js) or inside `payload`."""
    if key in request:
        return request[key]
    payload = request.get('payload')
    if isinstance(payload, dict) and key in payload:
        return payload[key]
    return default


def cmd_prepare(request):
    spec = arg(request, 'spec')
    if not isinstance(spec, dict):
        raise TypeError('prepare: spec must be an object')
    bad_media = [m for m in spec.get('media') or [] if m not in MEDIA]
    if bad_media:
        raise ValueError(f'prepare: unknown media {", ".join(map(str, bad_media))} (known: {", ".join(MEDIA)})')
    bad_events = [e for e in spec.get('events') or [] if e not in EVENTS]
    if bad_events:
        raise ValueError(f'prepare: unknown events {", ".join(map(str, bad_events))} (known: {", ".join(EVENTS)})')
    bad_params = [k for k in spec.get('params') or {} if k not in PARAM_TYPES]
    if bad_params:
        raise ValueError(f'prepare: unknown params {", ".join(map(str, bad_params))}')
    tier = spec.get('tier') or 'default'
    if tier not in TIERS:
        raise ValueError(f'prepare: unknown tier "{tier}" (known: {", ".join(TIERS)})')
    probe.ensure_tier(tier)
    if spec.get('logLevel'):
        rtms.configure_logger({'level': spec['logLevel'], 'sink': probe.on_log_record})
    with probe.lock:
        if 'meeting' in request or isinstance(request.get('payload'), dict) and 'meeting' in request['payload']:
            probe.set_meeting(arg(request, 'meeting'))
        probe.spec = spec
    return True


def cmd_meeting(request):
    if 'meeting' not in request and not (isinstance(request.get('payload'), dict) and 'meeting' in request['payload']):
        raise TypeError('meeting: payload must have meeting { id, uuids } or null')
    with probe.lock:
        probe.set_meeting(arg(request, 'meeting'))
        return {**(probe.meeting or {}), 'held': list(probe.held)}


def cmd_join(request):
    """Join a stored rtms_started (one not joined on arrival) through the same path as a live delivery."""
    stream_id = arg(request, 'streamId')
    with probe.lock:
        entry = probe.held.get(stream_id)
    if entry is None:
        raise ValueError(f'join: no stored meeting.rtms_started for stream {stream_id}')
    if not probe.belongs_to_meeting(entry['payload']):
        raise ValueError(f"join: the stored rtms_started for stream {stream_id} is not for this run's meeting "
                         '(send "meeting" with its uuid first)')
    if probe.spec is None:
        raise ValueError('join: not prepared (send "prepare" first)')
    with probe.lock:
        probe.held.pop(stream_id, None)
    log(f'joining stored rtms_started for {stream_id}')
    probe.start_session(entry['payload'])
    s = probe.session
    return {'streamId': stream_id,
            'joinResult': s.join_result if s is not None and s.stream_id == stream_id else None,
            'joinSkipped': s.join_skipped if s is not None else None}


def cmd_call(request):
    method = arg(request, 'method')
    args = arg(request, 'args') or []
    session = probe.require_client()
    client = session.client
    if method == 'setParams':
        if len(args) != 2:
            raise TypeError('setParams(kind, params) takes two arguments')
        params, setter = build_params(args[0], args[1])
        return json_safe(getattr(client, setter)(params))
    if not isinstance(method, str) or not method or method.startswith('_'):
        raise ValueError(f'unknown Client method "{method}"')
    fn = getattr(client, snake_case(method), None) or getattr(client, method, None)
    if not callable(fn):
        raise ValueError(f'unknown Client method "{method}" ({snake_case(method)})')
    if method in ('leave', 'release', 'stop'):
        session.introspection = introspect(session)
    result = fn(*args)
    if method in ('leave', 'release', 'stop'):
        session.released = True
    return json_safe(result)


def introspect(session):
    if session is None:
        return None

    def read(name):
        try:
            return json_safe(getattr(session.client, name)())
        except Exception as e:  # noqa: BLE001
            return {'error': error_text(e)}
    return {
        'subscribed': read('get_subscribed_events'),
        'pending': read('get_pending_events'),
        'failed': read('get_failed_subscriptions'),
    }


def cmd_snapshot(request):
    s = probe.session
    # Live data while the client is usable; afterwards the state cached when it ended.
    if s is not None and not (s.left or s.released):
        introspection = introspect(s)
    else:
        introspection = s.introspection if s is not None else None
    with probe.lock:
        stats = probe.stats
        snapshot = {
            'streamId': s.stream_id if s else None,
            'joined': bool(s and s.joined),
            'active': bool(s and s.joined and session_active(s)),
            'lang': 'python',
            'platform': PLATFORM,
            'tier': (probe.spec or {}).get('tier') or 'default',
            'scenario': (probe.spec or {}).get('scenario'),
            'session': s and {
                'joinResult': s.join_result, 'joinError': s.join_error, 'joinSkipped': s.join_skipped,
                'joinConfirmReason': s.join_confirm_reason, 'left': s.left, 'leaveReason': s.leave_reason,
                'released': s.released, 'stoppedT': s.stopped_t,
            },
            'media': stats['media'],
            'callbacks': stats['callbacks'],
            'introspection': introspection,
            'logs': stats['logs'],
            'threads': stats['threads'],
            'errors': stats['errors'],
            'options': stats['options'],
            'registrations': stats['registrations'],
            'chatSupported': stats.get('chatSupported'),
            'webhooks': stats['webhooks'],
            'rtmsStopped': stats['rtmsStopped'],
            'ignoredStarts': stats['ignoredStarts'],
            'meeting': probe.meeting,
            'heldStarts': [{'streamId': k, 'reason': v['reason'], 't': v['t']} for k, v in probe.held.items()],
        }
        return json.loads(json.dumps(json_safe(snapshot)))  # detached copy


def cmd_reset(request):
    # statsOnly: clear counters mid-stream, keeping the client and the spec.
    if arg(request, 'statsOnly'):
        with probe.lock:
            probe.stats = fresh_stats()
        return True
    # A client left over from the previous scenario would keep feeding stats.
    session = probe.session
    if session is not None:
        probe.release_session(session, 'reset')
    with probe.lock:
        probe.session = None
        probe.spec = None
        probe.stats = fresh_stats()
    return True


def cmd_leave(request):
    session = probe.session
    if session is None:
        return None
    session.introspection = introspect(session)
    session.released = True
    return json_safe(session.client.leave())


# ---- lifecycle --------------------------------------------------------------
# Each check runs on one dedicated thread, so alloc() and release() of its test
# clients share a thread (C SDK requirement). No check touches the network.

def _ensure_initialized():
    # Client._sdk_initialized is the binding's own "SDK init done" flag.
    if not rtms.Client._sdk_initialized and not rtms.initialize():
        raise RuntimeError('rtms.initialize() returned False')


def _allocated_client():
    _ensure_initialized()
    client = rtms.Client()
    client.alloc()
    if not client.is_allocated():
        raise RuntimeError('alloc() did not allocate a native handle')
    return client


def _expect_throw(fn, pattern=None):
    try:
        value = fn()
        return {'threw': False, 'ok': False, 'detail': f'returned {json.dumps(json_safe(value))}'}
    except Exception as e:  # noqa: BLE001
        message = f'{type(e).__name__}: {error_text(e)}'
        return {'threw': True, 'ok': pattern is None or bool(pattern.search(message)), 'detail': message}


def check_release_idempotent():
    c = _allocated_client()
    first = c.leave()
    second = c.leave()
    c.poll()      # must be a no-op after release
    c.release()   # native release of an already released handle
    allocated = c.is_allocated()
    return {'ok': first is True and second is True and not allocated,
            'detail': f'leave() → {first}, {second}; poll() and release() after release did not throw; '
                      f'is_allocated() → {allocated}'}


# SRT and an HTTP proxy cannot be combined, in either order. Checked on
# clients that never allocate or join (the setters validate before alloc()),
# so no stream is left unjoined and the SDK is not touched from this thread.
def check_srt_proxy_rejected():
    pattern = re.compile(r'cannot be combined with a proxy', re.I)
    url = 'http://127.0.0.1:9'
    a = rtms.Client()
    try:
        a.set_transport_protocol(rtms.TransportProtocol.SRT)
        srt_first = _expect_throw(lambda: a.set_proxy('http', url), pattern)
    except Exception as e:  # noqa: BLE001
        srt_first = {'threw': True, 'ok': False, 'detail': f'set_transport_protocol(SRT) raised: {error_text(e)}'}
    finally:
        a.leave()
    b = rtms.Client()
    try:
        b.set_proxy('http', url)
        proxy_first = _expect_throw(lambda: b.set_transport_protocol(rtms.TransportProtocol.SRT), pattern)
    except Exception as e:  # noqa: BLE001
        proxy_first = {'threw': True, 'ok': False, 'detail': f'set_proxy raised: {error_text(e)}'}
    finally:
        b.leave()
    return {'ok': srt_first['ok'] and proxy_first['ok'],
            'detail': f"SRT then proxy: {srt_first['detail']}; proxy then SRT: {proxy_first['detail']}"}


def check_call_after_release_throws():
    # Same calls as the Node subject except join(): on a released Python client
    # join() would be queued to an event loop instead of failing offline.
    c = _allocated_client()
    c.leave()
    results = {
        'subscribe_event': _expect_throw(lambda: c.subscribe_event([rtms.EVENT_ACTIVE_SPEAKER_CHANGE])),
        'set_proxy': _expect_throw(lambda: c.set_proxy('http', 'http://127.0.0.1:9')),
        'set_transport_protocol': _expect_throw(lambda: c.set_transport_protocol(rtms.TransportProtocol.WEBSOCKET)),
        'subscribe_video': _expect_throw(lambda: c.subscribe_video(1, True)),
    }
    ok = all(r['ok'] for r in results.values())
    detail = '; '.join(f'{k}: {"threw" if r["threw"] else "no throw"} ({r["detail"]})' for k, r in results.items())
    return {'ok': ok, 'detail': detail}


# Cleanup-time uninitialize, with no re-initialize afterwards: the Linux SDK
# crashes if it is initialized again in the same process.
def check_uninitialize_at_cleanup():
    if session_active(probe.session):
        return {'ok': False, 'skipped': True,
                'detail': 'not run: a client is joined (uninitialize would disturb it)'}
    if probe.session is not None:
        probe.release_session(probe.session, 'uninitialize')
    _ensure_initialized()
    before = rtms.Client._sdk_initialized
    result = rtms.uninitialize()
    after = rtms.Client._sdk_initialized
    return {'ok': result is True and after is False,
            'detail': f'initialized: before={before}, after uninitialize()={after} (returned {result})'}


def check_options_after_join_throws():
    s = probe.session
    if s is None or s.released or not s.joined:
        return {'ok': False, 'detail': 'no joined client (no joinConfirm 0 for the current stream)'}
    pattern = re.compile('before join', re.I)
    results = {
        'set_transport_protocol': _expect_throw(
            lambda: s.client.set_transport_protocol(rtms.TransportProtocol.WEBSOCKET), pattern),
        'set_message_format': _expect_throw(lambda: s.client.set_message_format(rtms.MessageFormat.JSON), pattern),
        'set_application_layer_encryption': _expect_throw(
            lambda: s.client.set_application_layer_encryption(False), pattern),
    }
    ok = all(r['ok'] for r in results.values())
    return {'ok': ok, 'detail': '; '.join(f'{k}: {r["detail"]}' for k, r in results.items())}


LIFECYCLE = {
    'release-idempotent': check_release_idempotent,
    'call-after-release-throws': check_call_after_release_throws,
    'uninitialize-at-cleanup': check_uninitialize_at_cleanup,
    'srt-proxy-rejected': check_srt_proxy_rejected,
    'options-after-join-throws': check_options_after_join_throws,
}


def cmd_lifecycle(request):
    names = list(arg(request, 'checks') or [])
    results = []

    def run():
        for name in names:
            fn = LIFECYCLE.get(name)
            if fn is None:
                results.append({'name': name, 'ok': False,
                                'detail': f'unknown check (known: {", ".join(LIFECYCLE)})'})
                continue
            try:
                results.append({'name': name, **fn()})
            except Exception as e:  # noqa: BLE001
                results.append({'name': name, 'ok': False, 'detail': f'threw: {error_text(e)}'})

    thread = threading.Thread(target=run, name='rtms-e2e-lifecycle', daemon=True)
    probe.context = 'lifecycle'
    try:
        thread.start()
        thread.join(60)
    finally:
        probe.context = None
    if thread.is_alive():
        results.append({'name': 'lifecycle', 'ok': False, 'detail': 'checks did not finish within 60 s'})
    return [{**r, 'detail': redact(r.get('detail', ''))} for r in list(results)]


# ---- selftest ---------------------------------------------------------------

def _sign(secret, body, timestamp=None):
    ts = str(int(time.time()) if timestamp is None else timestamp)
    digest = hmac.new(secret.encode('utf-8'), b'v0:' + ts.encode('utf-8') + b':' + body, hashlib.sha256).hexdigest()
    return ts, f'v0={digest}'


def _signed_headers(secret, body):
    ts, sig = _sign(secret, body)
    return {'content-type': 'application/json', 'x-zm-request-timestamp': ts, 'x-zm-signature': sig}


def _headers_only(method, headers, timeout=5):
    """Send a request line and headers without a body; return the status code.

    The server rejects on Content-Length before reading the body, so nothing is
    left unread on its side (an unread body would turn the close into a reset).
    """
    conn = http.client.HTTPConnection('127.0.0.1', PORT, timeout=timeout)
    try:
        conn.putrequest(method, WEBHOOK_PATH, skip_accept_encoding=True)
        for name, value in headers.items():
            conn.putheader(name, value)
        conn.endheaders()
        resp = conn.getresponse()
        resp.read()
        return resp.status
    finally:
        conn.close()


def run_selftest_checks(vectors_path):
    secret = os.getenv('ZM_RTMS_WEBHOOK_SECRET') or ''
    results = []

    def check(name, fn):
        try:
            outcome = fn()
            if outcome.get('na'):
                results.append({'name': name, 'ok': None, 'na': outcome['na'], 'detail': redact(outcome['detail'])})
            else:
                results.append({'name': name, 'ok': bool(outcome['ok']), 'detail': redact(outcome['detail'])})
        except Exception as e:  # noqa: BLE001
            results.append({'name': name, 'ok': False, 'detail': redact(f'threw: {error_text(e)}')})

    # Signature checks use the real Secret Token; without it the server does not verify.
    def need_secret(fn):
        def run():
            if not secret:
                return {'na': 'ZM_RTMS_WEBHOOK_SECRET not set',
                        'detail': 'the webhook server does not verify signatures without a Secret Token'}
            return fn()
        return run

    def event(name, **extra):
        return json.dumps({'event': name, 'event_ts': now_ms(), 'payload': {'probe': 'selftest', **extra}},
                          separators=(',', ':')).encode('utf-8')

    def post(body, headers):
        status, raw, resp_headers = probe.request('POST', body, headers)
        return status, raw, resp_headers

    def delivered(nonce):
        with probe.lock:
            return nonce in probe.selftest_seen

    def signed_post():
        nonce = secrets.token_hex(8)
        body = event('probe.selftest', nonce=nonce)
        status, _, _ = post(body, _signed_headers(secret, body))
        ran = delivered(nonce)
        return {'ok': status == 200 and ran, 'detail': f'status {status}; callback {"ran" if ran else "did not run"}'}

    def forged():
        nonce = secrets.token_hex(8)
        body = event('probe.selftest', nonce=nonce)
        ts, _ = _sign(secret, body)
        status, _, _ = post(body, {'content-type': 'application/json', 'x-zm-request-timestamp': ts,
                                   'x-zm-signature': 'v0=' + '0' * 64})
        ran = delivered(nonce)
        return {'ok': status == 401 and not ran, 'detail': f'status {status}{"; callback ran" if ran else ""}'}

    def stale():
        nonce = secrets.token_hex(8)
        body = event('probe.selftest', nonce=nonce)
        ts, sig = _sign(secret, body, int(time.time()) - 3600)
        status, _, _ = post(body, {'content-type': 'application/json', 'x-zm-request-timestamp': ts,
                                   'x-zm-signature': sig})
        ran = delivered(nonce)
        return {'ok': status == 401 and not ran,
                'detail': f'status {status} (timestamp 1 h old){"; callback ran" if ran else ""}'}

    def missing_signature():
        nonce = secrets.token_hex(8)
        body = event('probe.selftest', nonce=nonce)
        status, _, _ = post(body, {'content-type': 'application/json'})
        ran = delivered(nonce)
        return {'ok': status == 401 and not ran,
                'detail': f'status {status} without x-zm-signature headers{"; callback ran" if ran else ""}'}

    def url_validation():
        plain_token = secrets.token_urlsafe(16)
        body = json.dumps({'event': 'endpoint.url_validation', 'event_ts': now_ms(),
                           'payload': {'plainToken': plain_token}}, separators=(',', ':')).encode('utf-8')
        status, raw, _ = post(body, _signed_headers(secret, body))
        try:
            reply = json.loads(raw.decode('utf-8'))
        except ValueError:
            reply = {}
        expected = hmac.new(secret.encode('utf-8'), plain_token.encode('utf-8'), hashlib.sha256).hexdigest()
        matches = reply.get('encryptedToken') == expected
        ok = status == 200 and reply.get('plainToken') == plain_token and matches
        return {'ok': ok, 'detail': f'status {status}; encryptedToken {"matches" if matches else "does not match"} '
                                    'HMAC(secret, plainToken)'}

    def expect_status(body, want):
        def run():
            status, _, _ = post(body, _signed_headers(secret, body) if secret else {'content-type': 'application/json'})
            return {'ok': status == want, 'detail': f'status {status}'}
        return run

    def method(name, want, body=None):
        def run():
            status, _, headers = probe.request(name, body, {'content-type': 'application/json'} if body else {})
            allow = f'; Allow: {headers.get("Allow")}' if want == 405 and headers is not None else ''
            return {'ok': status == want, 'detail': f'status {status}{allow}'}
        return run

    def oversize():
        status = _headers_only('POST', {'content-type': 'application/json',
                                        'content-length': str(WEBHOOK_MAX_BODY + 1)})
        return {'ok': status == 413, 'detail': f'status {status} for a declared 1 MiB + 1 byte body'}

    def no_content_length():
        # Python-specific: the stdlib-based server requires Content-Length.
        status = _headers_only('POST', {'content-type': 'application/json'})
        return {'ok': status == 411, 'detail': f'status {status} (python server requires Content-Length)'}

    check('signed-post-200', need_secret(signed_post))
    check('forged-signature-401', need_secret(forged))
    check('stale-timestamp-401', need_secret(stale))
    check('missing-signature-401', need_secret(missing_signature))
    check('url-validation', need_secret(url_validation))
    check('bad-json-400', expect_status(b'{"event": "probe.selftest", ', 400))
    check('missing-event-400', expect_status(json.dumps({'payload': {'probe': 'selftest'}}).encode('utf-8'), 400))
    check('get-200', method('GET', 200))
    check('head-200', method('HEAD', 200))
    check('put-405', method('PUT', 405, b'{}'))
    check('oversize-413', oversize)
    check('no-content-length-411', no_content_length)

    # Helper functions against the golden vectors.
    path = vectors_path or os.path.join(REPO, 'tests', 'fixtures', 'webhook_vectors.json')
    with open(os.path.abspath(path), encoding='utf-8') as f:
        vectors = json.load(f)

    def verify_vectors():
        failures = []
        key = vectors['secret']
        for v in vectors['signatures']:
            body, ts, sig, name = v['body'], v['timestamp'], v['signature'], v['name']
            if rtms.verify_webhook_signature(body, ts, sig, secret=key, tolerance_seconds=0) is not True:
                failures.append(f'{name}: valid rejected')
            if rtms.verify_webhook_signature(body.encode('utf-8'), ts, sig, secret=key, tolerance_seconds=0) is not True:
                failures.append(f'{name}: bytes body rejected')
            if rtms.verify_webhook_signature(body + ' ', ts, sig, secret=key, tolerance_seconds=0) is not False:
                failures.append(f'{name}: tampered body accepted')
            if rtms.verify_webhook_signature(body, ts, sig, secret=key + 'x', tolerance_seconds=0) is not False:
                failures.append(f'{name}: wrong secret accepted')
            if rtms.verify_webhook_signature(body, ts, sig, secret=key) is not False:
                failures.append(f'{name}: stale timestamp accepted with default tolerance')
            if _sign(key, body.encode('utf-8'), ts)[1] != sig:
                failures.append(f'{name}: the probe\'s own signer disagrees')
        return {'ok': not failures,
                'detail': '; '.join(failures) or f'{len(vectors["signatures"])} vectors × 5 checks passed'}

    def validation_vector():
        uv = vectors['url_validation']
        r = rtms.webhook_validation_response(uv['plainToken'], secret=vectors['secret'])
        bad = _expect_throw(lambda: rtms.webhook_validation_response('bad:token:value', secret=vectors['secret']))
        matches = r.get('encryptedToken') == uv['encryptedToken']
        ok = r.get('plainToken') == uv['plainToken'] and matches and bad['threw']
        return {'ok': ok, 'detail': f'encryptedToken {"matches" if matches else "differs"}; malformed plainToken '
                                    f'{"rejected" if bad["threw"] else "accepted"}'}

    def generate_signature():
        args = ('probe-client-id', 'probe-client-secret', 'probe-uuid==', 'probe-stream')
        # rtms.generate_signature prefers ZM_RTMS_CLIENT / ZM_RTMS_SECRET over its arguments,
        # even when they are set but empty (lib/subject.js unsets empty ones).
        client_id = os.getenv('ZM_RTMS_CLIENT', args[0])
        client_secret = os.getenv('ZM_RTMS_SECRET', args[1])
        if not client_id or not client_secret:
            return {'ok': False, 'detail': 'ZM_RTMS_CLIENT or ZM_RTMS_SECRET is set but empty; '
                                           'rtms.generate_signature rejects that'}
        sig = rtms.generate_signature(*args)
        expected = hmac.new(client_secret.encode('utf-8'), f'{client_id},{args[2]},{args[3]}'.encode('utf-8'),
                            hashlib.sha256).hexdigest()
        hex64 = bool(re.fullmatch(r'[0-9a-f]{64}', sig or ''))
        return {'ok': hex64 and sig == expected,
                'detail': f'{"64 hex chars" if hex64 else "not 64 hex chars"}; '
                          f'{"equals" if sig == expected else "differs from"} HMAC(secret, "client,uuid,streamId")'}

    check('verifyWebhookSignature-vectors', verify_vectors)
    check('webhookValidationResponse-vector', validation_vector)
    check('generateSignature-format', generate_signature)
    return results


def cmd_selftest(request):
    probe.context = 'selftest'
    try:
        return run_selftest_checks(arg(request, 'vectorsPath'))
    finally:
        probe.context = None


COMMANDS = {
    'hello': lambda request: hello(),
    'prepare': cmd_prepare,
    'meeting': cmd_meeting,
    'join': cmd_join,
    'call': cmd_call,
    'snapshot': cmd_snapshot,
    'reset': cmd_reset,
    'leave': cmd_leave,
    'lifecycle': cmd_lifecycle,
    'selftest': cmd_selftest,
    'exit': lambda request: True,
}


def main():
    probe.start()
    while True:
        line = sys.stdin.readline()
        if not line:
            break   # orchestrator went away
        line = line.strip()
        if not line:
            continue
        try:
            request = json.loads(line)
            if not isinstance(request, dict):
                raise ValueError('not a JSON object')
        except ValueError:
            log(f'ignored non-JSON input: {line[:200]}')
            continue
        request_id = request.get('id')
        cmd = request.get('cmd')
        try:
            fn = COMMANDS.get(cmd)
            if fn is None:
                raise ValueError(f'unknown command "{cmd}"')
            send({'ev': 'reply', 'id': request_id, 'ok': True, 'value': json_safe(fn(request))})
        except Exception as e:  # noqa: BLE001
            log(f'command {cmd!r} failed: {"".join(traceback.format_exception(e)).rstrip()}')
            send({'ev': 'reply', 'id': request_id, 'ok': False, 'error': _error_value(e)})
        if cmd == 'exit':
            break
    probe.shutdown(0)


if __name__ == '__main__':
    main()
