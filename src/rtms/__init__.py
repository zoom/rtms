import os
import json
import hmac
import hashlib
import threading
import time
import sys
import traceback
import asyncio
import inspect
import logging
import math
import re
import socket
import weakref
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, HTTPServer
from typing import Callable, Dict, Any, Optional, Union, List, Tuple, Mapping
from enum import IntEnum, Enum
from pathlib import Path
from urllib.parse import urlsplit

from ._rtms import (
    # Classes
    Client as _ClientBase, Session, Participant, Metadata,
    AiTargetLanguage, AiInterpreter,
    AudioParams, VideoParams, DeskshareParams, TranscriptParams,

    # Media type constants
    MEDIA_TYPE_AUDIO, MEDIA_TYPE_VIDEO, MEDIA_TYPE_DESKSHARE,
    MEDIA_TYPE_TRANSCRIPT, MEDIA_TYPE_CHAT, MEDIA_TYPE_ALL,

    # Session event constants
    SESSION_EVENT_ADD, SESSION_EVENT_STOP, SESSION_EVENT_PAUSE, SESSION_EVENT_RESUME,

    # User event constants
    USER_JOIN, USER_LEAVE,

    # Event types for subscribeEvent/unsubscribeEvent (used with onEventEx callback)
    # These match EVENT_TYPE from Zoom's C SDK
    EVENT_UNDEFINED, EVENT_FIRST_PACKET_TIMESTAMP,
    EVENT_ACTIVE_SPEAKER_CHANGE, EVENT_PARTICIPANT_JOIN, EVENT_PARTICIPANT_LEAVE,
    EVENT_SHARING_START, EVENT_SHARING_STOP,
    EVENT_MEDIA_CONNECTION_INTERRUPTED,
    EVENT_PARTICIPANT_VIDEO_ON, EVENT_PARTICIPANT_VIDEO_OFF,
    EVENT_CONSUMER_ANSWERED, EVENT_CONSUMER_END,
    EVENT_USER_ANSWERED, EVENT_USER_END, EVENT_USER_HOLD, EVENT_USER_UNHOLD,
    EVENT_CHAT_GROUP_CREATE, EVENT_CHAT_GROUP_DELETE, EVENT_CHAT_GROUP_MEMBERS_ADD,
    EVENT_CHAT_GROUP_MEMBERS_DELETE, EVENT_CHAT_GROUP_MEMBER_STATUS_UPDATE,

    # Platform / SDK capabilities
    SDK_FEATURES as _SDK_FEATURES, SDK_PLATFORM,

    # Core log plumbing (private)
    _set_log_level as _native_set_log_level,
    _attach_log_queue as _native_attach_log_queue,
    _drain_logs as _native_drain_logs,

    # Status code constants
    RTMS_SDK_FAILURE, RTMS_SDK_OK, RTMS_SDK_TIMEOUT,
    RTMS_SDK_NOT_EXIST, RTMS_SDK_WRONG_TYPE,
    RTMS_SDK_INVALID_STATUS, RTMS_SDK_INVALID_ARGS,
    SESS_STATUS_ACTIVE, SESS_STATUS_PAUSED,

    # Parameter dictionaries - imported as private names, converted to IntEnum below
    AudioContentType as _AudioContentType,
    AudioCodec as _AudioCodec,
    AudioSampleRate as _AudioSampleRate,
    AudioChannel as _AudioChannel,
    DataOption as _DataOption,
    VideoContentType as _VideoContentType,
    VideoCodec as _VideoCodec,
    VideoResolution as _VideoResolution,
    MediaDataType as _MediaDataType,
    SessionState as _SessionState,
    StreamState as _StreamState,
    EventType as _EventType,
    MessageType as _MessageType,
    StopReason as _StopReason,
    TranscriptLanguage as _TranscriptLanguage,
    ZccVoiceEventType as _ZccVoiceEventType,
    EventCode as _EventCode,
    TransportProtocol as _TransportProtocol,
    MessageFormat as _MessageFormat,
)

# Convert raw C++ dicts to IntEnum for Pythonic dot-notation access
AudioContentType  = IntEnum("AudioContentType",  _AudioContentType)
AudioCodec        = IntEnum("AudioCodec",         _AudioCodec)
AudioSampleRate   = IntEnum("AudioSampleRate",    _AudioSampleRate)
AudioChannel      = IntEnum("AudioChannel",       _AudioChannel)
DataOption        = IntEnum("DataOption",         _DataOption)
AudioDataOption   = DataOption  # legacy alias
VideoContentType  = IntEnum("VideoContentType",   _VideoContentType)
VideoCodec        = IntEnum("VideoCodec",         _VideoCodec)
VideoResolution   = IntEnum("VideoResolution",    _VideoResolution)
VideoDataOption   = DataOption  # legacy alias
MediaDataType     = IntEnum("MediaDataType",      _MediaDataType)
SessionState      = IntEnum("SessionState",       _SessionState)
StreamState       = IntEnum("StreamState",        _StreamState)
EventType         = IntEnum("EventType",          _EventType)
MessageType       = IntEnum("MessageType",        _MessageType)
StopReason        = IntEnum("StopReason",         _StopReason)
TranscriptLanguage = IntEnum("TranscriptLanguage", _TranscriptLanguage)
ZccVoiceEventType = IntEnum("ZccVoiceEventType", _ZccVoiceEventType)
EventCode         = IntEnum("EventCode",          _EventCode)
TransportProtocol = IntEnum("TransportProtocol",  _TransportProtocol)
MessageFormat     = IntEnum("MessageFormat",      _MessageFormat)

# Capabilities of the RTMS SDK this module was built against (1 = supported).
# A plain dict (not IntEnum): values are 0/1 flags, which IntEnum would alias.
SDK_FEATURES: Dict[str, int] = dict(_SDK_FEATURES)


class LogLevel(IntEnum):
    """Available log levels for RTMS SDK logging"""
    OFF = -1
    ERROR = 0
    WARN = 1
    INFO = 2
    DEBUG = 3
    TRACE = 4

class LogFormat(str, Enum):
    """Available log output formats"""
    PROGRESSIVE = 'progressive'
    JSON = 'json'

_LEVEL_NAMES = ['ERROR', 'WARN', 'INFO', 'DEBUG', 'TRACE']
_LEVEL_BY_NAME = {
    'off': LogLevel.OFF, 'none': LogLevel.OFF,
    'error': LogLevel.ERROR, 'warn': LogLevel.WARN, 'warning': LogLevel.WARN,
    'info': LogLevel.INFO, 'debug': LogLevel.DEBUG, 'trace': LogLevel.TRACE,
}

# Python logging level for TRACE (below DEBUG=10)
TRACE_LOGGING_LEVEL = 5
logging.addLevelName(TRACE_LOGGING_LEVEL, 'TRACE')
_PY_LOGGING_LEVELS = {
    LogLevel.ERROR: logging.ERROR, LogLevel.WARN: logging.WARNING, LogLevel.INFO: logging.INFO,
    LogLevel.DEBUG: logging.DEBUG, LogLevel.TRACE: TRACE_LOGGING_LEVEL,
}


def _parse_level(value) -> LogLevel:
    if isinstance(value, LogLevel):
        return value
    if isinstance(value, int):
        return LogLevel(max(-1, min(4, value)))
    return _LEVEL_BY_NAME.get(str(value).lower(), LogLevel.INFO)


# Set up logging (environment variables; configure_logger() overrides)
_log_level: LogLevel = _parse_level(os.getenv('ZM_RTMS_LOG_LEVEL', 'info'))
_log_format = os.getenv('ZM_RTMS_LOG_FORMAT', 'progressive').lower()
_log_enabled = os.getenv('ZM_RTMS_LOG_ENABLED', 'true').lower() != 'false'
# 'print' (default) or 'logging' (stdlib logging module)
_log_backend = os.getenv('ZM_RTMS_LOG_BACKEND', 'print').lower()
_log_sink: Optional[Callable[[dict], None]] = None

# Global webhook server
_webhook_server = None

# Global client registry (for status/monitoring — len(rtms._clients))
_clients: Dict[int, 'Client'] = {}
_clients_lock = threading.Lock()
_sdk_init_lock = threading.Lock()
# The C SDK binds to the OS thread that initialized it: join() on any other
# thread crashes inside the SDK and uninitialize() elsewhere never returns.
# These record that thread (and the EventLoop running on it, if any).
_sdk_owner_ident: Optional[int] = None
_sdk_owner_thread: Optional[threading.Thread] = None
_sdk_owner_loop: Optional['EventLoop'] = None
# Clients holding a joined native handle: uninitialize() refuses while any remain,
# because the next poll() of such a client would crash inside the SDK.
_live_clients: 'weakref.WeakSet[Client]' = weakref.WeakSet()
# How long a client added to a loop may wait for its join() before it is dropped.
_ADD_JOIN_GRACE = 5.0
# Zero-config clients share one implicit loop, so they all join on one thread.
_implicit_loop: Optional['EventLoop'] = None
_implicit_loop_lock = threading.Lock()
_running = False
_stop_event = threading.Event()
_run_executor: Optional['Executor'] = None


_CONTROL_CHARS = re.compile(r'[\x00-\x1f\x7f]')

def _escape_control_chars(value: str) -> str:
    """Escape control characters so untrusted input cannot forge log lines."""
    return _CONTROL_CHARS.sub(lambda m: {'\n': '\\n', '\r': '\\r', '\t': '\\t'}.get(m.group(0), '\\x%02x' % ord(m.group(0))),
                              value)


def _effective_level() -> LogLevel:
    return _log_level if _log_enabled else LogLevel.OFF


def _sync_native_level() -> None:
    """Apply the wrapper log level to the native core so both layers filter alike."""
    try:
        _native_set_log_level(int(_effective_level()))
    except Exception:
        pass


def _emit(level: LogLevel, component: str, message: str, details=None, *,
          timestamp: Optional[float] = None, stream_id: str = '', source: str = 'python') -> None:
    level = _parse_level(level)
    if level == LogLevel.OFF or not _log_enabled or _log_level == LogLevel.OFF or level > _log_level:
        return

    ts = timestamp if timestamp is not None else time.time()

    sink = _log_sink
    if sink is not None:
        try:
            sink({
                'timestamp': datetime.fromtimestamp(ts, tz=timezone.utc).isoformat(timespec='milliseconds'),
                'level': int(level),
                'level_name': _LEVEL_NAMES[level].lower(),
                'component': component,
                'message': message,
                'details': details,
                'stream_id': stream_id or None,
                'source': source,
            })
        except Exception:
            pass  # a failing custom sink must never break the SDK
        return

    if _log_backend == 'logging':
        logger = logging.getLogger(f'rtms.{component}')
        extra = {'rtms_component': component, 'rtms_stream_id': stream_id or None, 'rtms_details': details}
        logger.log(_PY_LOGGING_LEVELS[level], message, extra=extra)
        return

    # Default 'print' backend
    timestamp_str = time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(ts))
    if _log_format == 'json':
        log_data = {
            'timestamp': timestamp_str,
            'level': _LEVEL_NAMES[level].lower(),
            'component': component,
            'message': message
        }
        if stream_id:
            log_data['stream_id'] = stream_id
        if details:
            log_data['details'] = details
        log_str = json.dumps(log_data, default=str)
    else:
        padded_component = component.ljust(8)
        padded_level = _LEVEL_NAMES[level].ljust(5)
        prefix = f"[{stream_id}] " if stream_id else ''
        log_str = f"{padded_component} | {timestamp_str} | {padded_level} | {prefix}{_escape_control_chars(message)}"

    # Output to the appropriate stream
    if level <= LogLevel.ERROR:
        print(log_str, file=sys.stderr)
    else:
        print(log_str)


def _log(level, component, message, details=None):
    """Log a message at the specified level"""
    _emit(_parse_level(level), component, message, details)


def _drain_native_logs() -> None:
    """Forward records buffered by the native C++ core to the Python logger."""
    try:
        records = _native_drain_logs()
    except Exception:
        return
    for ts_ms, level, component, message, stream_id in records:
        _emit(_parse_level(level), component, message, timestamp=ts_ms / 1000.0,
              stream_id=stream_id, source='native')


def log_trace(component, message, details=None):
    """Log a trace message"""
    _log(LogLevel.TRACE, component, message, details)

def log_debug(component, message, details=None):
    """Log a debug message"""
    _log(LogLevel.DEBUG, component, message, details)

def log_info(component, message, details=None):
    """Log an info message"""
    _log(LogLevel.INFO, component, message, details)

def log_warn(component, message, details=None):
    """Log a warning message"""
    _log(LogLevel.WARN, component, message, details)

def log_error(component, message, details=None):
    """Log an error message"""
    _log(LogLevel.ERROR, component, message, details)

def configure_logger(options: dict):
    """Configure the logger.

    Args:
        options: dict with any of
            level:   LogLevel or name ('off', 'error', 'warn', 'info', 'debug', 'trace').
                     Also applied to the native C++ core.
            format:  'progressive' or 'json' (print backend)
            enabled: bool
            backend: 'print' (default) or 'logging' to route records through the
                     standard logging module (loggers named 'rtms.<component>';
                     TRACE maps to level 5). Same as ZM_RTMS_LOG_BACKEND.
            sink:    callable(record: dict) receiving every record instead of the
                     backend (keys: timestamp, level, level_name, component,
                     message, details, stream_id, source). None restores the backend.
    """
    global _log_level, _log_format, _log_enabled, _log_backend, _log_sink

    if 'level' in options:
        _log_level = _parse_level(options['level'])

    if 'format' in options:
        _log_format = str(getattr(options['format'], 'value', options['format'])).lower()

    if 'enabled' in options:
        _log_enabled = bool(options['enabled'])

    if 'backend' in options:
        backend = str(options['backend']).lower()
        if backend not in ('print', 'logging'):
            raise ValueError("backend must be 'print' or 'logging'")
        _log_backend = backend

    if 'sink' in options:
        sink = options['sink']
        if sink is not None and not callable(sink):
            raise TypeError("sink must be callable or None")
        _log_sink = sink

    _sync_native_level()
    log_info('logger', f"Logger configured: level={_log_level.name.lower()}, format={_log_format}, "
                       f"enabled={_log_enabled}, backend={_log_backend}, sink={'custom' if _log_sink else 'none'}")


# Route native core logs through this logger (instead of stderr) and apply the
# environment-configured level to the core.
try:
    _native_attach_log_queue()
except Exception:
    pass
_sync_native_level()

# Find a suitable CA certificate file for SSL verification
def find_ca_certificate(specified_path=None):
    """
    Finds a suitable CA certificate file for SSL verification
    
    Args:
        specified_path: Optional explicit path to a CA certificate
    
    Returns:
        Path to a CA certificate or empty string if none found
    """
    # Use explicit path if provided
    if specified_path and os.path.exists(specified_path):
        log_debug('rtms', f"Using specified CA certificate: {specified_path}")
        return specified_path
    
    # Check environment variable
    env_path = os.getenv('ZM_RTMS_CA', '')
    if env_path and os.path.exists(env_path):
        log_debug('rtms', f"Using CA certificate from environment variable: {env_path}")
        return env_path
    
    # Try common system certificate locations
    common_locations = [
        '/etc/ssl/certs/ca-certificates.crt',  # Debian/Ubuntu
        '/etc/pki/tls/certs/ca-bundle.crt',    # Fedora/RHEL
        '/etc/ssl/ca-bundle.pem',              # OpenSUSE
        '/etc/pki/tls/cacert.pem',             # CentOS
        '/etc/ssl/cert.pem',                   # Alpine/macOS
        '/usr/local/etc/openssl/cert.pem',     # macOS Homebrew
    ]
    
    for location in common_locations:
        if os.path.exists(location):
            log_debug('rtms', f"Found system CA certificate: {location}")
            return location
    
    log_warn('rtms', 'No CA certificate found, operation may fail')
    return ''

def generate_signature(client, secret, uuid, rtms_stream_id):
    """Generate a signature for RTMS authentication"""
    client_id = os.getenv("ZM_RTMS_CLIENT", client)
    client_secret = os.getenv("ZM_RTMS_SECRET", secret)

    if not client_id:
        raise EnvironmentError("Client ID cannot be blank")
    elif not client_secret:
        raise EnvironmentError("Client Secret cannot be blank")

    message = f"{client_id},{uuid},{rtms_stream_id}"

    signature = hmac.new(
        client_secret.encode('utf-8'),
        message.encode('utf-8'),
        hashlib.sha256
    ).hexdigest()

    return signature

# ============================================================================
# Webhook signature verification
# ============================================================================

_DEFAULT_WEBHOOK_MAX_BODY = 1024 * 1024
_DEFAULT_SIGNATURE_TOLERANCE_S = 300
# Accepted plainToken format for endpoint.url_validation. ':' is excluded so a
# validation response cannot double as a webhook signature.
_PLAIN_TOKEN_PATTERN = re.compile(r'^[A-Za-z0-9._~-]{8,128}$')


def _resolve_webhook_secret(secret: Optional[str] = None) -> Optional[str]:
    return secret or os.getenv('ZM_RTMS_WEBHOOK_SECRET') or None


def _webhook_body_to_bytes(body) -> bytes:
    if isinstance(body, (bytes, bytearray, memoryview)):
        return bytes(body)
    if isinstance(body, str):
        return body.encode('utf-8')
    # Parsed object: reproduce compact JSON.stringify output (what Zoom signs).
    return json.dumps(body, separators=(',', ':'), ensure_ascii=False).encode('utf-8')


def _redact_signature(sig) -> Optional[str]:
    """Short prefix only: a logged full HMAC would be a valid signature for an
    attacker-chosen body (debug logs are often shared)."""
    return (str(sig)[:15] + '…') if sig else None


def _secret_fingerprint(secret: str) -> str:
    return hashlib.sha256(secret.encode('utf-8')).hexdigest()[:8]


def _check_webhook_signature(body: bytes, timestamp: Optional[str], signature: Optional[str],
                             secret: str, tolerance_seconds: int) -> dict:
    result = {'valid': False, 'reason': None, 'expected': None, 'skew_seconds': None, 'body_length': len(body)}
    if not timestamp or not signature:
        result['reason'] = 'missing-headers'
        return result
    if tolerance_seconds and tolerance_seconds > 0:
        try:
            ts = float(timestamp)
            if not math.isfinite(ts):
                raise ValueError('non-finite timestamp')
            ts_seconds = ts / 1000.0 if ts > 1e12 else ts   # seconds expected; tolerate ms
            skew = round(time.time() - ts_seconds)
        except (TypeError, ValueError, OverflowError):
            skew = None
        result['skew_seconds'] = skew
        if skew is None or abs(skew) > tolerance_seconds:
            result['reason'] = 'stale-timestamp'
            return result
    message = b'v0:' + str(timestamp).encode('utf-8') + b':' + body
    expected = 'v0=' + hmac.new(secret.encode('utf-8'), message, hashlib.sha256).hexdigest()
    result['expected'] = expected
    result['valid'] = hmac.compare_digest(expected.encode('utf-8'), str(signature).encode('utf-8'))
    if not result['valid']:
        result['reason'] = 'mismatch'
    return result


def _log_signature_failure(check: dict, body: bytes, timestamp, signature, secret: str) -> None:
    if os.getenv('ZM_RTMS_DEBUG_SIGNATURES', '').lower() == 'true':
        text = body.decode('utf-8', errors='replace')
        log_warn('webhook', f"Webhook signature verification failed ({check['reason']})", {
            'reason': check['reason'],
            'received': _redact_signature(signature),
            'computed_prefix': _redact_signature(check['expected']),
            'prefixes_match': bool(signature and check['expected'] and str(signature)[:15] == check['expected'][:15]),
            'timestamp': timestamp,
            'now': int(time.time()),
            'skew_seconds': check['skew_seconds'],
            'body_length': check['body_length'],
            'body_head': text[:100],
            'body_tail': text[-100:] if len(text) > 100 else None,
            'secret_length': len(secret),
            'secret_sha256_prefix': _secret_fingerprint(secret),
        })
    else:
        log_warn('webhook', f"Webhook signature verification failed ({check['reason']}); "
                            "set ZM_RTMS_DEBUG_SIGNATURES=true for details")


def verify_webhook_signature(payload, timestamp: Optional[str], signature: Optional[str],
                             secret: Optional[str] = None, tolerance_seconds: int = _DEFAULT_SIGNATURE_TOLERANCE_S) -> bool:
    """Verify a Zoom webhook request signature (``x-zm-signature``).

    Pass the raw request body (``bytes``/``str``) whenever possible. A parsed
    ``dict`` is re-serialized as compact JSON (``separators=(',', ':')``,
    ``ensure_ascii=False``) before verification.

    Args:
        payload: Raw request body (preferred) or the parsed payload dict
        timestamp: ``x-zm-request-timestamp`` header value
        signature: ``x-zm-signature`` header value
        secret: Webhook Secret Token (defaults to ``ZM_RTMS_WEBHOOK_SECRET``).
            This is NOT the OAuth client secret (``ZM_RTMS_SECRET``).
        tolerance_seconds: Replay window for the timestamp (default 300, 0 disables)

    Returns:
        bool: True when the signature is valid and the timestamp is fresh

    Raises:
        ValueError: if no secret is available
    """
    key = _resolve_webhook_secret(secret)
    if not key:
        raise ValueError('Webhook secret is required: pass the Secret Token or set ZM_RTMS_WEBHOOK_SECRET')
    body = _webhook_body_to_bytes(payload)
    check = _check_webhook_signature(body, timestamp, signature, key, tolerance_seconds)
    if not check['valid'] and os.getenv('ZM_RTMS_DEBUG_SIGNATURES', '').lower() == 'true':
        _log_signature_failure(check, body, timestamp, signature, key)
    return check['valid']

verifyWebhookSignature = verify_webhook_signature


def webhook_validation_response(plain_token: str, secret: Optional[str] = None) -> dict:
    """Build the response for Zoom's ``endpoint.url_validation`` challenge.

    Only call this for requests whose signature you have verified.

    Returns:
        dict: ``{"plainToken": ..., "encryptedToken": ...}`` to send with status 200

    Raises:
        ValueError: if the secret is missing or the token is malformed
    """
    key = _resolve_webhook_secret(secret)
    if not key:
        raise ValueError('Webhook secret is required: pass the Secret Token or set ZM_RTMS_WEBHOOK_SECRET')
    if not isinstance(plain_token, str) or not _PLAIN_TOKEN_PATTERN.match(plain_token):
        raise ValueError('Invalid plainToken')
    encrypted = hmac.new(key.encode('utf-8'), plain_token.encode('utf-8'), hashlib.sha256).hexdigest()
    return {'plainToken': plain_token, 'encryptedToken': encrypted}

webhookValidationResponse = webhook_validation_response


def _header(headers: Mapping, name: str) -> Optional[str]:
    """Case-insensitive header lookup for any mapping."""
    if headers is None:
        return None
    getter = getattr(headers, 'get', None)
    if getter is not None:
        value = getter(name)
        if value is None:
            value = getter(name.title())
        if value is not None:
            return value
    lowered = name.lower()
    try:
        for key, value in headers.items():
            if str(key).lower() == lowered:
                return value
    except AttributeError:
        pass
    return None


class WebhookResult:
    """Result of a framework-agnostic webhook handler call (see :func:`webhook_handler`)."""

    __slots__ = ('status', 'body', 'headers', 'payload')

    def __init__(self, status: int, body: dict, payload: Optional[dict] = None):
        self.status = status
        self.body = body
        self.headers = {'Content-Type': 'application/json'}
        self.payload = payload

    def json(self) -> str:
        return json.dumps(self.body)

    def __repr__(self) -> str:
        return f"WebhookResult(status={self.status}, body={self.body!r})"


def _process_webhook(raw_body: bytes, headers: Mapping, secret: Optional[str], verify: bool,
                     tolerance_seconds: int) -> Tuple['WebhookResult', Optional[dict]]:
    """Shared request processing for WebhookHandler and webhook_handler().

    Returns (result, payload_to_dispatch). payload_to_dispatch is None when the
    request was fully answered here (error, url_validation).
    """
    try:
        payload = json.loads(raw_body.decode('utf-8'))
    except (ValueError, RecursionError) as e:   # ValueError covers decode/JSON/int-digit-limit errors
        log_error('webhook', f'Error parsing webhook JSON: {e}')
        return WebhookResult(400, {'error': 'Invalid JSON received'}), None

    if not isinstance(payload, dict):
        return WebhookResult(400, {'error': 'Invalid webhook payload: expected a JSON object'}), None

    if not isinstance(payload.get('event'), str):
        log_warn('webhook', "Received webhook payload missing required 'event' field")
        return WebhookResult(400, {'error': 'Invalid webhook payload: missing required event field'}), None

    if verify and secret:
        timestamp = _header(headers, 'x-zm-request-timestamp')
        signature = _header(headers, 'x-zm-signature')
        check = _check_webhook_signature(raw_body, timestamp, signature, secret, tolerance_seconds)
        if not check['valid']:
            _log_signature_failure(check, raw_body, timestamp, signature, secret)
            return WebhookResult(401, {'error': 'Unauthorized'}), None

    # Answer the URL validation challenge only for verified requests: hashing an
    # unverified plainToken with the secret is a signing oracle. With verify
    # disabled the event reaches the callback.
    if payload.get('event') == 'endpoint.url_validation' and verify and secret:
        try:
            body = webhook_validation_response((payload.get('payload') or {}).get('plainToken'), secret)
            log_info('webhook', 'Answered endpoint.url_validation challenge')
            return WebhookResult(200, body, payload), None
        except ValueError as e:
            log_warn('webhook', f'Rejected endpoint.url_validation: {e}')
            return WebhookResult(400, {'error': 'Invalid validation request'}), None

    log_info('webhook', f"Received event: {payload.get('event', 'unknown')}")
    log_trace('webhook', f'Received webhook payload: {payload}')
    return WebhookResult(200, {'status': 'ok'}, payload), payload


def _warn_unverified_webhooks() -> None:
    log_warn('webhook', 'Webhook signature verification is DISABLED: anyone who can reach this endpoint can send '
                        'forged events. Set ZM_RTMS_WEBHOOK_SECRET to your Zoom app Secret Token.')


def _resolve_verify(secret: Optional[str], verify: Optional[bool]) -> bool:
    effective = bool(secret) if verify is None else bool(verify)
    if effective and not secret:
        raise ValueError('Webhook signature verification requires a secret: pass secret= or set ZM_RTMS_WEBHOOK_SECRET')
    if not effective:
        _warn_unverified_webhooks()
    return effective


# Strong references to tasks created for coroutine callbacks by the sync
# webhook_handler: the event loop only holds tasks weakly.
_webhook_tasks: set = set()


def _on_webhook_task_done(task: 'asyncio.Task') -> None:
    _webhook_tasks.discard(task)
    if task.cancelled():
        return
    exc = task.exception()
    if exc is not None:
        log_error('webhook', f'Error in webhook callback: {exc}')


def webhook_handler(callback: Callable[[dict], Any], *, secret: Optional[str] = None,
                    verify: Optional[bool] = None,
                    tolerance_seconds: int = _DEFAULT_SIGNATURE_TOLERANCE_S) -> Callable[..., 'WebhookResult']:
    """Create a framework-agnostic Zoom webhook handler.

    The returned function takes ``(body, headers)`` — the raw request body
    (``bytes``/``str``, preferred) or parsed ``dict``, and a headers mapping —
    and returns a :class:`WebhookResult` with ``status``, ``body`` (dict) and
    ``headers``. It parses and validates the payload, verifies
    ``x-zm-signature`` when a secret is configured, answers
    ``endpoint.url_validation`` automatically, and calls ``callback(payload)``
    for every other event. Coroutine callbacks are awaited by
    :func:`webhook_handler_async`; the sync handler schedules them with
    ``asyncio.run`` if no loop is running.

    Example (FastAPI)::

        handler = rtms.webhook_handler(on_event)

        @app.post('/zoom')
        async def zoom(request: Request):
            result = handler(await request.body(), request.headers)
            return JSONResponse(result.body, status_code=result.status)

    Args:
        callback: Called with the parsed payload dict
        secret: Webhook Secret Token (defaults to ``ZM_RTMS_WEBHOOK_SECRET``)
        verify: Verify signatures (default: True when a secret is available)
        tolerance_seconds: Replay window (default 300, 0 disables)
    """
    key = _resolve_webhook_secret(secret)
    do_verify = _resolve_verify(key, verify)

    def handle(body, headers: Optional[Mapping] = None) -> WebhookResult:
        result, payload = _process_webhook(_webhook_body_to_bytes(body), headers or {}, key, do_verify, tolerance_seconds)
        if payload is not None:
            try:
                ret = callback(payload)
                if inspect.isawaitable(ret):
                    try:
                        loop = asyncio.get_running_loop()
                    except RuntimeError:
                        asyncio.run(ret)
                    else:
                        # Fire-and-forget inside a running loop: the response is
                        # already 200 and errors are logged by the done callback.
                        # Prefer webhook_handler_async for async frameworks.
                        task = loop.create_task(ret)
                        _webhook_tasks.add(task)
                        task.add_done_callback(_on_webhook_task_done)
            except Exception as e:
                log_error('webhook', f'Error in webhook callback: {e}')
                return WebhookResult(500, {'error': 'Internal Server Error'})
        return result

    return handle


def webhook_handler_async(callback: Callable[[dict], Any], *, secret: Optional[str] = None,
                          verify: Optional[bool] = None,
                          tolerance_seconds: int = _DEFAULT_SIGNATURE_TOLERANCE_S) -> Callable[..., Any]:
    """Async variant of :func:`webhook_handler` (awaits coroutine callbacks).

    Example (aiohttp)::

        handler = rtms.webhook_handler_async(on_event)

        async def zoom(request):
            result = await handler(await request.read(), request.headers)
            return web.json_response(result.body, status=result.status)
    """
    key = _resolve_webhook_secret(secret)
    do_verify = _resolve_verify(key, verify)

    async def handle(body, headers: Optional[Mapping] = None) -> WebhookResult:
        result, payload = _process_webhook(_webhook_body_to_bytes(body), headers or {}, key, do_verify, tolerance_seconds)
        if payload is not None:
            try:
                ret = callback(payload)
                if inspect.isawaitable(ret):
                    await ret
            except Exception as e:
                log_error('webhook', f'Error in webhook callback: {e}')
                return WebhookResult(500, {'error': 'Internal Server Error'})
        return result

    return handle


class WebhookResponse:
    """Wrapper for HTTP response to allow custom responses in raw webhook callbacks"""
    def __init__(self, handler):
        self.handler = handler
        self._status = 200
        self._headers = {}
        self._sent = False

    def set_status(self, code):
        """Set HTTP status code"""
        self._status = code

    def set_header(self, name, value):
        """Set HTTP response header"""
        self._headers[name] = value

    def send(self, data):
        """Send response with data"""
        if self._sent:
            return

        self.handler.send_response(self._status)
        for name, value in self._headers.items():
            self.handler.send_header(name, value)
        if 'Content-Type' not in self._headers:
            self.handler.send_header('Content-Type', 'application/json')
        self.handler.end_headers()

        if isinstance(data, dict):
            self.handler.wfile.write(json.dumps(data).encode('utf-8'))
        elif isinstance(data, str):
            self.handler.wfile.write(data.encode('utf-8'))
        elif isinstance(data, bytes):
            self.handler.wfile.write(data)

        self._sent = True

class WebhookHandler(BaseHTTPRequestHandler):
    # Per-connection socket timeout: a slow or stalled client cannot block the
    # (single-threaded) server indefinitely.
    timeout = 10

    #: Raw request body (bytes) of the current request. Raw webhook callbacks
    #: (payload, request, response) can verify signatures against
    #: ``request.raw_body`` — the exact bytes Zoom signed.
    raw_body: bytes = b''

    def _send_json(self, status: int, body: Optional[dict], extra_headers: Optional[dict] = None):
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        for name, value in (extra_headers or {}).items():
            self.send_header(name, value)
        self.end_headers()
        if body is not None:
            self.wfile.write(json.dumps(body).encode('utf-8'))

    def _path_matches(self) -> bool:
        return urlsplit(self.path).path == self.server.webhook_path

    def _discard_body(self, limit: int = 64 * 1024) -> None:
        """Read (and drop) up to `limit` bytes of an unwanted request body.

        Replying and closing while request bytes are still unread makes the
        kernel send a TCP reset, so clients see "connection reset" instead of
        the status code. Larger bodies are left unread and the connection is
        closed after the response.
        """
        try:
            length = int(self.headers.get('Content-Length') or 0)
        except ValueError:
            length = 0
        if length <= 0:
            return
        if length > limit:
            self.close_connection = True
            return
        try:
            self.rfile.read(length)
        except (OSError, socket.timeout):
            self.close_connection = True

    def do_GET(self):
        # Health checks (ALB, Kubernetes, GCP) probe the webhook path with GET
        if not self._path_matches():
            self._send_json(404, {'error': 'Not Found'})
            return
        self._send_json(200, {'status': 'ok'})

    def do_HEAD(self):
        if not self._path_matches():
            self._send_json(404, None)
            return
        self._send_json(200, None)

    def _method_not_allowed(self):
        self._discard_body()
        if not self._path_matches():
            self._send_json(404, {'error': 'Not Found'})
            return
        self._send_json(405, {'error': 'Method Not Allowed'}, {'Allow': 'GET, HEAD, POST'})

    do_PUT = do_DELETE = do_PATCH = _method_not_allowed

    def do_POST(self):
        # Validate request path (query strings are ignored)
        if not self._path_matches():
            self._discard_body()
            self.send_response(404)
            self.end_headers()
            self.wfile.write(b"Not Found")
            return

        # Validate Content-Length before reading anything
        raw_length = self.headers.get('Content-Length')
        try:
            content_length = int(raw_length) if raw_length is not None else -1
        except ValueError:
            content_length = -1
        if content_length < 0:
            self._send_json(411 if raw_length is None else 400, {'error': 'Valid Content-Length required'})
            return
        max_body = getattr(self.server, 'webhook_max_body', _DEFAULT_WEBHOOK_MAX_BODY)
        if content_length > max_body:
            log_warn('webhook', f'Rejected webhook body larger than {max_body} bytes')
            self._discard_body()          # drains modest overruns so the client sees the 413
            self.close_connection = True
            self._send_json(413, {'error': 'Payload Too Large'}, {'Connection': 'close'})
            return

        try:
            body = self.rfile.read(content_length)
        except (socket.timeout, TimeoutError):
            log_warn('webhook', 'Timed out reading webhook body')
            self.close_connection = True
            return
        self.raw_body = body

        try:
            result, payload = _process_webhook(
                body, self.headers,
                getattr(self.server, 'webhook_secret', None),
                getattr(self.server, 'webhook_verify', False),
                getattr(self.server, 'webhook_tolerance', _DEFAULT_SIGNATURE_TOLERANCE_S))
            if payload is None:
                self._send_json(result.status, result.body)
                return

            # Check callback arity to determine if it's a raw callback
            sig = inspect.signature(self.server.webhook_callback)
            param_count = len(sig.parameters)

            response = WebhookResponse(self)

            if param_count >= 3:
                # Raw webhook callback - pass payload, request, response
                self.server.webhook_callback(payload, self, response)

                # If callback didn't send response, send default
                if not response._sent:
                    response.send({'status': 'ok'})
            else:
                # Simple webhook callback - just pass payload
                self.server.webhook_callback(payload)

                # Send default success response
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.end_headers()
                self.wfile.write(b'{"status": "ok"}')

        except Exception as e:
            log_error("webhook", f"Error processing webhook: {e}")
            traceback.print_exc()
            # Never echo exception details to unauthenticated callers
            self._send_json(500, {'error': 'Internal Server Error'})

    def log_message(self, format, *args):
        # Override to suppress default logging
        pass

class WebhookServer:
    def __init__(self, port=8080, path='/', secret: Optional[str] = None, verify: Optional[bool] = None,
                 max_body_size: int = _DEFAULT_WEBHOOK_MAX_BODY,
                 tolerance_seconds: int = _DEFAULT_SIGNATURE_TOLERANCE_S):
        self.port = port
        self.path = path
        self.server = None
        self.server_thread = None
        self.callback = None
        self.secret = _resolve_webhook_secret(secret)
        self.verify = verify
        self.max_body_size = max_body_size
        self.tolerance_seconds = tolerance_seconds
    
    def start(self, callback):
        if self.server:
            return False
        
        try:
            verify = _resolve_verify(self.secret, self.verify)

            class CustomWebhookServer(HTTPServer):
                def __init__(self, server_address, RequestHandlerClass, webhook_callback, webhook_path):
                    super().__init__(server_address, RequestHandlerClass)
                    self.webhook_callback = webhook_callback
                    self.webhook_path = webhook_path
            
            self.callback = callback
            self.server = CustomWebhookServer(('0.0.0.0', self.port), WebhookHandler, callback, self.path)
            self.server.webhook_secret = self.secret
            self.server.webhook_verify = verify
            self.server.webhook_max_body = self.max_body_size
            self.server.webhook_tolerance = self.tolerance_seconds
            
            log_debug("webhook", f"Starting webhook server on port {self.port} path {self.path}")
            self.server_thread = threading.Thread(target=self.server.serve_forever, daemon=True)
            self.server_thread.start()

            log_info("webhook", f"Listening for webhook events at http://localhost:{self.port}{self.path}")
            return True
        except ValueError:
            raise
        except Exception as e:
            log_error("webhook", f"Error starting webhook server: {e}")
            traceback.print_exc()
            return False
    
    def stop(self):
        if not self.server:
            return
         
        try:
            log_debug("webhook", "Shutting down webhook server")
            self.server.shutdown()
            self.server.server_close()
            self.server = None
            self.server_thread = None
        except Exception as e:
            log_error("webhook", f"Error shutting down webhook server: {e}")

# Parameter validation functions
#
# The enum-membership checks mirror validateAudioParams / validateVideoParams /
# validateDeskshareParams in index.ts (same order, same messages, first failure
# raises). Zero-field, OPUS/48 kHz, frameSize and codec/fps errors come from the
# C++ validate() in src/rtms.cpp, so both bindings show identical text for those.

_AUDIO_DATA_OPTIONS = frozenset({
    DataOption.UNDEFINED, DataOption.AUDIO_MIXED_STREAM, DataOption.AUDIO_MULTI_STREAMS,
})
_VIDEO_DATA_OPTIONS = frozenset({
    DataOption.UNDEFINED, DataOption.VIDEO_SINGLE_ACTIVE_STREAM,
    DataOption.VIDEO_SINGLE_INDIVIDUAL_STREAM, DataOption.VIDEO_MIXED_GALLERY_VIEW,
})


def _is_params_object(params):
    # pybind11 parameter objects have no __dict__, so check for the fields instead.
    return params is not None and hasattr(params, 'codec')


def _check_member(params, field, valid, message):
    value = getattr(params, field, None)
    if value is not None and value not in valid:
        raise ValueError(message.format(value=value))


def _validate_audio_params(params):
    """
    Validate audio parameters and provide helpful error messages

    Note: AudioParams now has sensible defaults, so users can omit setAudioParams()
    or change individual values without setting all fields.
    """
    if not _is_params_object(params):
        return  # Not a parameter object; the native setter raises TypeError

    _check_member(params, 'contentType', set(AudioContentType),
                  "Invalid audio contentType: {value}. "
                  "Use rtms.AudioContentType constants (e.g., rtms.AudioContentType.RAW_AUDIO)")
    _check_member(params, 'codec', set(AudioCodec),
                  "Invalid audio codec: {value}. "
                  "Use rtms.AudioCodec constants (e.g., rtms.AudioCodec.OPUS)")
    _check_member(params, 'sampleRate', set(AudioSampleRate),
                  "Invalid audio sampleRate: {value}. "
                  "Use rtms.AudioSampleRate constants (e.g., rtms.AudioSampleRate.SR_48K)")
    _check_member(params, 'channel', set(AudioChannel),
                  "Invalid audio channel: {value}. "
                  "Use rtms.AudioChannel constants (e.g., rtms.AudioChannel.STEREO)")
    _check_member(params, 'dataOpt', _AUDIO_DATA_OPTIONS,
                  "Invalid audio dataOpt: {value}. "
                  "Use rtms.AudioDataOption constants (e.g., rtms.AudioDataOption.AUDIO_MIXED_STREAM)")

    # Numeric ranges: warn only, like the Node binding
    duration = getattr(params, 'duration', None)
    frame_size = getattr(params, 'frameSize', None)
    if duration is not None and (duration < 0 or duration > 10000):
        log_warn("validation", f"Audio duration {duration}ms is outside typical range (0-10000ms)")
    if frame_size is not None and (frame_size < 0 or frame_size > 100000):
        log_warn("validation", f"Audio frameSize {frame_size} is outside typical range (0-100000)")


def _validate_visual_params(params, kind, check_data_opt):
    if not _is_params_object(params):
        return

    _check_member(params, 'contentType', set(VideoContentType),
                  f"Invalid {kind} contentType: {{value}}. "
                  "Use rtms.VideoContentType constants (e.g., rtms.VideoContentType.RAW_VIDEO)")
    _check_member(params, 'codec', set(VideoCodec),
                  f"Invalid {kind} codec: {{value}}. "
                  "Use rtms.VideoCodec constants (e.g., rtms.VideoCodec.H264)")
    _check_member(params, 'resolution', set(VideoResolution),
                  f"Invalid {kind} resolution: {{value}}. "
                  "Use rtms.VideoResolution constants (e.g., rtms.VideoResolution.HD)")
    if check_data_opt:
        _check_member(params, 'dataOpt', _VIDEO_DATA_OPTIONS,
                      f"Invalid {kind} dataOpt: {{value}}. "
                      "Use rtms.VideoDataOption constants (e.g., rtms.VideoDataOption.VIDEO_SINGLE_ACTIVE_STREAM)")

    fps = getattr(params, 'fps', None)
    if fps is not None and (fps < 1 or fps > 120):
        log_warn("validation", f"{kind.capitalize()} fps {fps} is outside typical range (1-120)")


def _validate_video_params(params):
    """Validate video parameters and provide helpful error messages"""
    _validate_visual_params(params, "video", check_data_opt=True)


def _validate_deskshare_params(params):
    """Validate deskshare parameters and provide helpful error messages"""
    # DeskshareParams.data_opt is not sent to the SDK (see rtms.cpp), so it is not checked.
    _validate_visual_params(params, "deskshare", check_data_opt=False)


# ============================================================================
# EventLoop
# ============================================================================

class EventLoop:
    """
    An SDK I/O thread that owns one or more Client lifecycles.

    The Zoom C SDK requires that alloc(), join(), poll(), and release() all run
    on the same OS thread. EventLoop is that thread. Clients assigned to a loop
    via add() will have their entire lifecycle managed on the loop's thread.

    Usage::

        loop = rtms.EventLoop()

        @rtms.on_webhook_event
        def handle(payload):
            client = rtms.Client(executor=EXECUTOR)
            client.on_audio_data(on_audio)
            loop.add(client)
            client.join(payload['payload'])

        await loop.run_async()   # or loop.run() to block

    Callbacks are dispatched according to the executor set on each Client:
    - No executor: callback runs inline on the loop's thread (simple, low latency)
    - executor=ThreadPoolExecutor(...): heavy work offloaded to worker pool
    - async def callback: bridged to the asyncio event loop via run_coroutine_threadsafe
    """

    def __init__(self, poll_interval: float = 0.01, name: str = None):
        """
        Args:
            poll_interval: Seconds between poll cycles (default: 0.01 = 10ms)
            name: Optional thread name for debugging
        """
        self._poll_interval = poll_interval
        self._name = name
        self._clients: List['Client'] = []
        self._clients_lock = threading.Lock()
        self._pending: List['Client'] = []   # clients waiting for alloc+join on this thread
        self._pending_lock = threading.Lock()
        self._running = False
        self._stop_event = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self._thread_ident: Optional[int] = None   # OS thread currently driving the loop
        self._joining: Optional['Client'] = None     # client whose alloc/join is in flight
        self._aio_loop: Optional[asyncio.AbstractEventLoop] = None  # set while run_async() drives this loop
        self._calls: List[list] = []   # [fn, done_event, result] run on this loop's thread (guarded by _pending_lock)

    @property
    def client_count(self) -> int:
        """Number of clients currently owned by this loop."""
        with self._clients_lock:
            return len(self._clients)

    def add(self, client: 'Client') -> None:
        """
        Assign a client to this loop's thread.

        Must be called before client.join(). The loop's thread will call
        alloc() and join() on behalf of the client.

        Args:
            client: A Client whose join() will be deferred to this loop's thread
        """
        client._assigned_loop = self
        client._added_at = time.monotonic()
        with self._pending_lock:
            self._pending.append(client)

    def _drain_pending(self) -> None:
        """Called from the loop's thread — alloc and join all waiting clients."""
        with self._pending_lock:
            calls, self._calls = self._calls, []
            # add() is called before join(); a client whose join() hasn't stored
            # its parameters yet stays pending for up to _ADD_JOIN_GRACE seconds.
            now = time.monotonic()
            pending, keep, orphans = [], [], []
            for c in self._pending:
                if c._pending_join_params is not None:      # read once per client
                    pending.append(c)
                elif now - getattr(c, '_added_at', now) < _ADD_JOIN_GRACE:
                    keep.append(c)
                else:
                    orphans.append(c)
            self._pending = keep

        for c in orphans:
            log_error('eventloop', f'Dropping a client added to this loop: join() was not called '
                                   f'within {_ADD_JOIN_GRACE:g} s of add()')

        for call in calls:
            fn, done = call[0], call[1]
            try:
                call[2] = (True, fn())
            except Exception as e:
                call[2] = (False, e)
            done.set()

        for client in pending:
            # While alloc/join runs the client is in neither list; _joining lets
            # a concurrent leave() see that this loop owns it (see _request_release).
            with self._pending_lock:
                self._joining = client
            try:
                client._do_alloc_and_join()
            except Exception as e:
                with self._pending_lock:
                    self._joining = None
                log_error('eventloop', f'Failed to alloc/join client: {e}')
                traceback.print_exc()
                # alloc() may have succeeded; free the handle on this thread
                client._running = False
                client._release_native()
                continue
            with self._pending_lock:
                self._joining = None
                left = client._release_requested     # leave() ran during alloc/join
                if not left:
                    with self._clients_lock:
                        self._clients.append(client)
            if left:
                client._running = False
                client._release_native()

    def _poll_all(self) -> None:
        """Poll all active clients. Removes clients that have left."""
        with self._clients_lock:
            active = self._clients[:]

        to_remove = []
        for client in active:
            if client._running:
                try:
                    client.poll()
                except Exception as e:
                    log_error('eventloop', f'Error polling client: {e}')
                    to_remove.append(client)
            else:
                to_remove.append(client)

        if to_remove:
            # Release dropped clients here, on the thread that allocated them
            # (C SDK requirement), after their poll() has returned. This covers
            # leave() called from any thread and sessions ended by the SDK
            # (on_leave). Release before un-listing so a concurrent leave()
            # still sees the client as owned and waits instead of releasing it.
            for c in to_remove:
                c._release_native()
            with self._clients_lock:
                self._clients = [c for c in self._clients if c not in to_remove]

        # Forward native core log records produced during these polls
        _drain_native_logs()

    def run(self, stop_on_empty: bool = False) -> None:
        """
        Run the event loop on the current thread (blocking).

        The current thread becomes the SDK I/O thread. Use this when you want
        explicit control of which thread drives the loop.

        Args:
            stop_on_empty: Stop automatically when all clients have left
        """
        self._running = True
        self._stop_event.clear()
        self._thread_ident = threading.get_ident()
        _adopt_sdk_owner_loop(self)
        log_info('eventloop', f'Starting event loop{" (" + self._name + ")" if self._name else ""} '
                              f'(poll_interval={self._poll_interval}s)')
        try:
            while self._running and not self._stop_event.is_set():
                self._drain_pending()
                self._poll_all()
                if stop_on_empty:
                    with self._clients_lock:
                        if not self._clients and not self._pending:
                            break
                time.sleep(self._poll_interval)
        except KeyboardInterrupt:
            pass
        finally:
            self._running = False
            self._release_pending_requests()
            log_debug('eventloop', 'Event loop stopped')

    async def run_async(self, stop_on_empty: bool = False) -> None:
        """
        Run the event loop as an asyncio coroutine.

        Yields to the asyncio event loop between poll cycles so other coroutines
        (aiohttp, FastAPI, asyncpg, etc.) run freely. Async callbacks registered
        on clients are automatically bridged to this event loop.

        Args:
            stop_on_empty: Stop automatically when all clients have left

        Example::

            async def main():
                loop = rtms.EventLoop()
                await asyncio.gather(loop.run_async(), aiohttp_app.start())

            asyncio.run(main())
        """
        self._running = True
        self._stop_event.clear()
        self._thread_ident = threading.get_ident()
        _adopt_sdk_owner_loop(self)
        self._aio_loop = asyncio.get_running_loop()
        log_info('eventloop', f'Starting async event loop{" (" + self._name + ")" if self._name else ""} '
                              f'(poll_interval={self._poll_interval}s)')
        try:
            while self._running and not self._stop_event.is_set():
                self._drain_pending()
                self._poll_all()
                if stop_on_empty:
                    with self._clients_lock:
                        if not self._clients and not self._pending:
                            break
                await asyncio.sleep(self._poll_interval)
        except asyncio.CancelledError:
            log_info('eventloop', 'Async event loop cancelled')
        finally:
            self._running = False
            self._release_pending_requests()
            self._aio_loop = None
            log_debug('eventloop', 'Async event loop stopped')

    def _release_pending_requests(self) -> None:
        """On loop exit, release clients whose leave() is waiting for this thread."""
        with self._pending_lock, self._clients_lock:
            # From here on a late leave() releases on its own thread instead of
            # waiting for a loop that will never poll again.
            self._thread_ident = None
            waiting = [c for c in self._clients if c._release_requested]
            self._clients = [c for c in self._clients if not c._release_requested]
        for c in waiting:
            c._release_native()
        self._fail_pending_calls()

    def _is_empty(self) -> bool:
        with self._pending_lock, self._clients_lock:
            return not self._clients and not self._pending

    def _call_on_loop(self, fn, timeout: float):
        """Run fn on this loop's thread and return its result.

        Raises TimeoutError if the loop doesn't run it within timeout, and
        re-raises fn's exception.
        """
        call = [fn, threading.Event(), None]
        with self._pending_lock:
            if self._thread_ident is None:
                raise TimeoutError('event loop is not running')
            self._calls.append(call)
        if not call[1].wait(timeout):
            with self._pending_lock:
                if call in self._calls:
                    self._calls.remove(call)
            if not call[1].is_set():
                raise TimeoutError(f'event loop did not respond within {timeout} s')
        ok, value = call[2]
        if not ok:
            raise value
        return value

    def _fail_pending_calls(self) -> None:
        """On loop exit, wake callers of _call_on_loop() that will never be served."""
        with self._pending_lock:
            calls, self._calls = self._calls, []
        for call in calls:
            call[2] = (False, TimeoutError('event loop stopped'))
            call[1].set()

    def _owns(self, client: 'Client') -> str:
        """Return 'pending', 'active' or '' for a client's state on this loop."""
        with self._pending_lock:
            if client in self._pending:
                return 'pending'
            if client is self._joining:
                return 'active'
        with self._clients_lock:
            if client in self._clients:
                return 'active'
        return ''

    def _request_release(self, client: 'Client') -> bool:
        """Atomically hand a client's release to this loop's thread.

        Returns True if the loop is running and owns the client (alloc/join in
        flight or polling); the loop then releases it on its own thread.
        """
        with self._pending_lock, self._clients_lock:
            owned = self._thread_ident is not None and (
                client is self._joining or client in self._clients)
            if owned:
                client._release_requested = True
            return owned

    def _remove_pending(self, client: 'Client') -> bool:
        with self._pending_lock:
            if client in self._pending:
                self._pending.remove(client)
                return True
        return False

    def start(self) -> 'EventLoop':
        """
        Start the event loop in a background daemon thread.

        Returns self for chaining::

            loop = rtms.EventLoop().start()

        The thread runs until stop() is called or the process exits.
        """
        self._thread = threading.Thread(
            target=self.run,
            name=self._name or 'rtms-eventloop',
            daemon=True,
        )
        self._thread.start()
        log_debug('eventloop', f'Background thread started: {self._thread.name}')
        return self

    def stop(self) -> None:
        """Signal the event loop to stop after the current poll cycle."""
        self._running = False
        self._stop_event.set()

    def join(self, timeout: float = None) -> None:
        """Wait for the background thread to finish (only valid after start())."""
        if self._thread:
            self._thread.join(timeout=timeout)


# ============================================================================
# EventLoopPool
# ============================================================================

class EventLoopPool:
    """
    A pool of EventLoops that distributes clients across N loops.

    run() and run_async() drive every loop on one thread: the C SDK only works
    on the thread that initialized it. Each client is permanently assigned to
    one loop for its entire lifetime; use executor= on Client for parallel
    callback work.

    Usage::

        pool = rtms.EventLoopPool(threads=4)

        @rtms.on_webhook_event
        def handle(payload):
            client = rtms.Client(executor=EXECUTOR)
            client.on_audio_data(on_audio)
            pool.add(client)          # routed to least-loaded loop
            client.join(payload['payload'])

        await pool.run_async()        # or pool.run()

    Scaling guidance:
    - Use executor= on Client for CPU/IO-heavy callbacks
    - Monitor loop.client_count for per-loop load visibility
    """

    def __init__(
        self,
        threads: int = 4,
        poll_interval: float = 0.01,
        strategy: str = 'least_loaded',
    ):
        """
        Args:
            threads: Number of loops to spread clients over (default: 4)
            poll_interval: Seconds between poll cycles per loop (default: 0.01)
            strategy: Client routing strategy — 'least_loaded' or 'round_robin'
        """
        if threads < 1:
            raise ValueError("threads must be >= 1")
        if strategy not in ('least_loaded', 'round_robin'):
            raise ValueError("strategy must be 'least_loaded' or 'round_robin'")
        self._loops = [
            EventLoop(poll_interval=poll_interval, name=f'rtms-pool-{i}')
            for i in range(threads)
        ]
        self._strategy = strategy
        self._rr_index = 0
        self._rr_lock = threading.Lock()

    @property
    def loops(self) -> List[EventLoop]:
        """The underlying EventLoop list."""
        return self._loops

    @property
    def client_count(self) -> int:
        """Total clients across all loops."""
        return sum(l.client_count for l in self._loops)

    def add(self, client: 'Client') -> EventLoop:
        """
        Assign a client to a loop according to the routing strategy.

        Returns the EventLoop the client was assigned to.
        """
        if self._strategy == 'least_loaded':
            loop = min(self._loops, key=lambda l: l.client_count)
        else:  # round_robin
            with self._rr_lock:
                loop = self._loops[self._rr_index % len(self._loops)]
                self._rr_index += 1
        loop.add(client)
        return loop

    def run(self, stop_on_empty: bool = False) -> None:
        """
        Run all loops on the current thread (blocking), as run_async() does.

        The C SDK must be driven from the single thread that initialized it,
        so the loops take turns on this thread rather than running on
        separate threads. Use executor= on Client to run callbacks in parallel.

        Args:
            stop_on_empty: Stop automatically when no loop has clients left
        """
        loops = self._loops
        ident = threading.get_ident()
        for loop in loops:
            loop._running = True
            loop._stop_event.clear()
            loop._thread_ident = ident
            _adopt_sdk_owner_loop(loop)
            log_info('eventloop', f'Starting event loop ({loop._name}) (poll_interval={loop._poll_interval}s)')
        wound_down = set()
        try:
            while True:
                active = []
                for l in loops:
                    if l._running and not l._stop_event.is_set():
                        active.append(l)
                    elif id(l) not in wound_down:
                        # A member stopped on its own: wind it down as EventLoop.run() does on exit
                        wound_down.add(id(l))
                        l._running = False
                        l._release_pending_requests()
                if not active:
                    break
                for loop in active:
                    loop._drain_pending()
                    loop._poll_all()
                if stop_on_empty and all(loop._is_empty() for loop in active):
                    break
                time.sleep(min(l._poll_interval for l in active))
        except KeyboardInterrupt:
            pass
        finally:
            for loop in loops:
                loop._running = False
                loop._release_pending_requests()
            log_debug('eventloop', 'Event loop pool stopped')

    async def run_async(self, stop_on_empty: bool = False) -> None:
        """
        Run all loops as asyncio coroutines concurrently.
        """
        await asyncio.gather(*[l.run_async(stop_on_empty=stop_on_empty) for l in self._loops])

    def stop(self) -> None:
        """Stop all loops."""
        for loop in self._loops:
            loop.stop()


# Module-level default EventLoop used by rtms.run() / rtms.run_async()
_default_loop: Optional[EventLoop] = None


_ZOOM_MEDIA_HOST_SUFFIXES = ('.zoom.us', '.zoomgov.com')


def _validate_join_identifier(name: str, value) -> None:
    """join() identifiers must be non-empty strings without control characters."""
    if not isinstance(value, str) or not value:
        raise ValueError(f'{name} must be a non-empty string')
    if len(value) > 1024:
        raise ValueError(f'{name} is too long ({len(value)} characters)')
    if _CONTROL_CHARS.search(value):
        raise ValueError(f'{name} contains control characters')


def _check_server_urls(server_urls: str) -> None:
    """Warn (do not fail) when server_urls does not look like a Zoom media server.

    Set ZM_RTMS_ALLOW_ANY_SERVER_URL=true to silence (proxies, test servers).
    """
    if os.getenv('ZM_RTMS_ALLOW_ANY_SERVER_URL', '').lower() == 'true':
        return
    for raw in [u.strip() for u in server_urls.split(',') if u.strip()]:
        parts = urlsplit(raw)
        host = (parts.hostname or '').lower()
        zoom_host = any(host == suffix[1:] or host.endswith(suffix) for suffix in _ZOOM_MEDIA_HOST_SUFFIXES)
        if parts.scheme != 'wss' or not zoom_host:
            log_warn('client', f'server_urls entry "{raw}" is not a wss:// Zoom media server '
                               '(*.zoom.us / *.zoomgov.com). Verify webhook signatures so forged events cannot '
                               'redirect the SDK. Set ZM_RTMS_ALLOW_ANY_SERVER_URL=true to silence.')


# Signalling protocol V2 (used by SRT and protobuf) identifies events by
# event_code instead of event_type. Meeting event codes with an event_type
# equivalent; other codes have no typed handler.
_EVENT_TYPE_FOR_CODE = {
    1: 1,       # FIRST_PACKET_TIMESTAMP
    2: 7,       # MEDIA_CONNECTION_INTERRUPTED
    1000: 2,    # ACTIVE_SPEAKER_CHANGE
    1001: 3,    # PARTICIPANT_JOIN
    1002: 4,    # PARTICIPANT_LEAVE
    1003: 5,    # SHARING_START
    1004: 6,    # SHARING_STOP
    1005: 8,    # PARTICIPANT_VIDEO_ON
    1006: 9,    # PARTICIPANT_VIDEO_OFF
}


# event_code is authoritative when present: with protobuf the SDK also fills
# event_type, with the same (V2) number.
def _event_type_of(data):
    if not isinstance(data, dict):
        return None
    code = data.get('event_code')
    if isinstance(code, int) and not isinstance(code, bool):
        return _EVENT_TYPE_FOR_CODE.get(code)
    event_type = data.get('event_type')
    if isinstance(event_type, int) and not isinstance(event_type, bool):
        return event_type
    return None


class Client(_ClientBase):
    """
    RTMS Client - provides real-time media streaming capabilities

    This client allows you to join Zoom meetings and process audio, video,
    and transcript data in real-time.
    """

    _sdk_initialized = False

    def __init__(self, executor=None):
        """Initialize a new RTMS client.

        Args:
            executor: Optional concurrent.futures.Executor for dispatching data callbacks
                (audio, video, transcript, deskshare) to a thread pool. When set, callbacks
                are submitted via executor.submit() instead of running inline. Pass
                concurrent.futures.ThreadPoolExecutor(n) for CPU-bound or I/O-heavy callbacks.
        """
        # super().__init__() is PyClient() — intentionally a no-op at construction
        # time. The C SDK handle is allocated lazily in _do_alloc_and_join(), which
        # runs on the owning EventLoop's thread. This satisfies the C SDK's thread
        # affinity requirement: alloc/join/poll/release must share one OS thread.
        super().__init__()
        self._polling_interval = 10  # milliseconds
        self._running = False
        self._webhook_server = None
        self._executor = executor  # concurrent.futures.Executor or None
        self._loop = None           # asyncio event loop captured at callback-registration time

        # EventLoop that owns this client's lifecycle (set by loop.add() or auto-created)
        self._assigned_loop: Optional['EventLoop'] = None
        # Pending join params — stored until the loop's thread calls _do_alloc_and_join()
        self._pending_join_params: Optional[dict] = None
        # leave() from a foreign thread hands release() to the owning loop's thread
        self._release_requested = False
        self._released_event = threading.Event()
        self._release_ok = False

        # Individual video subscription callbacks
        self._participant_video_callback = None
        self._video_subscribed_callback = None

        # Shared event dispatcher state (matches Node.js setupEventHandler pattern)
        self._event_handler_registered = False
        self._participant_event_callback = None
        self._active_speaker_callback = None
        self._sharing_callback = None
        self._media_interrupted_callback = None
        self._raw_event_callback = None

        # Leave handling: the user's on_leave callback is chained with an internal
        # hook that stops polling once the SDK reports the session ended.
        self._user_leave_callback = None
        self._leave_handler_registered = False

        # Register with global client registry
        with _clients_lock:
            _clients[id(self)] = self

    def join(self,
             meeting_uuid: str = None,
             webinar_uuid: str = None,
             session_id: str = None,
             engagement_id: str = None,
             rtms_stream_id: str = None,
             server_urls: str = None,
             signature: str = None,
             timeout: int = -1,
             ca: str = None,
             client: str = None,
             secret: str = None,
             poll_interval: int = 10,
             **kwargs):
        """
        Join a RTMS session.

        Can be called with positional arguments or with a dictionary of parameters.

        Args:
            meeting_uuid (str): Meeting UUID (for Meeting SDK events)
            webinar_uuid (str): Webinar UUID (for Webinar events)
            session_id (str): Session ID (for Video SDK events) - used when meeting_uuid is not provided
            engagement_id (str): Engagement ID (for ZCC events) - used when meeting_uuid is not provided
            rtms_stream_id (str): RTMS stream ID
            server_urls (str): Server URLs (comma-separated)
            signature (str, optional): Authentication signature. If not provided, will be generated
            timeout (int, optional): Timeout in milliseconds. Defaults to -1 (no timeout).
            ca (str, optional): CA certificate path. Defaults to ZM_RTMS_CA, then system CA files.
                Like is_verify_cert and agent, only applies to the join that initializes the SDK.
            client (str, optional): Client ID. If empty, uses ZM_RTMS_CLIENT env var.
            secret (str, optional): Client secret. If empty, uses ZM_RTMS_SECRET env var.
            poll_interval (int, optional): Polling interval in milliseconds. Defaults to 10.
            **kwargs: Additional arguments, e.g. is_verify_cert (int, default 1) and
                agent (str, default "python-rtms"), matching the Node binding's join options.

        When the first argument is a webhook payload dict, keyword arguments
        passed alongside it are merged over the dict's values.

        Returns:
            bool: True if joined successfully, False otherwise
        """

        # Normalise all call forms into a single params dict
        params = {
            'meeting_uuid': meeting_uuid,
            'webinar_uuid': webinar_uuid,
            'session_id': session_id,
            'engagement_id': engagement_id,
            'rtms_stream_id': rtms_stream_id,
            'server_urls': server_urls,
            'signature': signature,
            'timeout': timeout,
            'ca': ca,
            'client': client,
            'secret': secret,
            'poll_interval': poll_interval,
        }
        if kwargs:
            params.update(kwargs)
        if isinstance(meeting_uuid, dict):
            # join(payload['payload'], ca=..., is_verify_cert=0, ...): keyword
            # arguments that were actually passed take precedence over the dict.
            merged = dict(meeting_uuid)
            explicit = {k: v for k, v in params.items()
                        if k != 'meeting_uuid' and v is not None}
            if timeout == -1:
                explicit.pop('timeout', None)
            if poll_interval == 10:
                explicit.pop('poll_interval', None)
            merged.update(explicit)
            params = merged

        # Store params for the loop thread to consume
        self._pending_join_params = params

        # If the client has been assigned to an explicit EventLoop, it will be
        # picked up by that loop's _drain_pending() call — nothing else to do.
        if self._assigned_loop is not None:
            log_debug("client", "join() deferred to assigned EventLoop thread")
            return True

        # If rtms.run() / rtms.run_async() is active, route to the default loop.
        if _default_loop is not None:
            log_debug("client", "join() routed to default EventLoop")
            _default_loop.add(self)
            return True

        # Zero-config (Tier 0): no loop assigned and no run() active — use the
        # implicit EventLoop, one background daemon thread shared by all such
        # clients (the SDK only accepts joins on the thread that initialized it).
        global _implicit_loop
        interval = params.get('poll_interval', 10) / 1000.0
        with _implicit_loop_lock:
            loop = _implicit_loop
            if loop is None or loop._thread is None or not loop._thread.is_alive():
                log_debug("client", "No EventLoop assigned — starting the implicit loop")
                loop = _implicit_loop = EventLoop(poll_interval=interval, name='rtms-implicit')
                loop.add(self)
                loop.start()
            else:
                log_debug("client", "No EventLoop assigned — using the implicit loop")
                loop._poll_interval = min(loop._poll_interval, interval)
                loop.add(self)
        return True

    def _do_alloc_and_join(self) -> None:
        """
        Called by EventLoop._drain_pending() on the loop's own thread.

        Performs the two operations that must share an OS thread:
          1. alloc()  — creates the C SDK handle (rtms_alloc)
          2. join()   — registers callbacks and connects (rtms_set_callbacks + rtms_join)
        """
        global _sdk_owner_ident, _sdk_owner_thread, _sdk_owner_loop
        params = self._pending_join_params
        if params is None:
            raise RuntimeError("_do_alloc_and_join called with no pending join params")

        try:
            meeting_uuid  = params.get('meeting_uuid')
            webinar_uuid  = params.get('webinar_uuid')
            session_id    = params.get('session_id')
            engagement_id = params.get('engagement_id')
            rtms_stream_id = params.get('rtms_stream_id')
            server_urls   = params.get('server_urls')
            signature     = params.get('signature')
            timeout       = params.get('timeout', -1)
            client_id     = params.get('client', os.getenv('ZM_RTMS_CLIENT'))
            secret        = params.get('secret', os.getenv('ZM_RTMS_SECRET'))
            poll_interval = params.get('poll_interval', 10)
            ca            = params.get('ca')
            is_verify_cert = params.get('is_verify_cert')
            agent         = params.get('agent')

            instance_id = meeting_uuid or webinar_uuid or session_id or engagement_id
            if not instance_id:
                raise ValueError("meeting_uuid, webinar_uuid, session_id, or engagement_id is required")
            if not rtms_stream_id:
                raise ValueError("rtms_stream_id is required")
            if not server_urls:
                raise ValueError("server_urls is required")

            _validate_join_identifier('meeting_uuid/webinar_uuid/session_id/engagement_id', instance_id)
            _validate_join_identifier('rtms_stream_id', rtms_stream_id)
            _validate_join_identifier('server_urls', server_urls)
            _check_server_urls(server_urls)

            if not signature:
                signature = generate_signature(client_id, secret, instance_id, rtms_stream_id)

            # Stop polling automatically when the SDK reports the session ended
            self._ensure_leave_handler()

            self._polling_interval = poll_interval

            # Phase 1: ensure SDK is initialized on THIS thread (same thread as alloc/join).
            # The lock ensures init() runs exactly once even if multiple EventLoops start
            # simultaneously, but the actual C call only happens on the first client's thread.
            with _sdk_init_lock:
                if not Client._sdk_initialized:
                    # Same precedence as the Node binding: join(ca=...) > ZM_RTMS_CA > system bundle.
                    # The SDK is initialized once per process, so these only apply to the first join.
                    ca_path = find_ca_certificate(ca)
                    verify = 1 if is_verify_cert is None else int(is_verify_cert)
                    user_agent = agent if agent else "python-rtms"
                    log_debug("client", f"Initializing SDK with CA: {ca_path} (verify={verify})")
                    try:
                        _ClientBase.initialize(ca_path, verify, user_agent)
                    except Exception:
                        log_debug("client", "Trying SDK initialization with empty CA path")
                        _ClientBase.initialize("", verify, user_agent)
                    Client._sdk_initialized = True
                    _sdk_owner_ident = threading.get_ident()
                    _sdk_owner_thread = threading.current_thread()
                    _sdk_owner_loop = self._assigned_loop
                    log_debug("client", "SDK initialized successfully")
                owner = _sdk_owner_ident
            # Joining on another thread would crash inside the SDK: fail this join instead.
            if owner is not None and owner != threading.get_ident():
                raise RuntimeError(_sdk_thread_error('join()'))

            # Phase 2: allocate C SDK handle on this thread
            super().alloc()
            _live_clients.add(self)

            session_type = 'meeting' if meeting_uuid else 'webinar' if webinar_uuid else 'engagement' if engagement_id else 'session'
            log_info("client", f"Joining {session_type}: {instance_id}")

            # join() on the same thread as alloc() — C SDK constraint satisfied
            super().join(instance_id, rtms_stream_id, signature, server_urls, timeout)

            if not self._release_requested:     # leave() may have run mid-join
                self._running = True
            log_info("client", "Successfully joined")

        except Exception as e:
            log_error("client", f"Error in _do_alloc_and_join: {e}")
            traceback.print_exc()
            raise
        finally:
            _drain_native_logs()

    def _initialize_rtms(self, ca_path=None):
        """Initialize the RTMS SDK with the best available CA certificate"""
        try:
            # Find the best CA certificate
            ca_path = find_ca_certificate(ca_path)

            # Initialize the SDK
            log_debug("client", f"Initializing RTMS with CA: {ca_path}")
            _ClientBase.initialize(ca_path)
            return True
        except Exception as e:
            log_error("client", f"Error initializing RTMS: {e}")
            traceback.print_exc()
            # Try with an empty path as a last resort
            try:
                log_debug("client", "Trying initialization with empty CA path")
                _ClientBase.initialize("")
                return True
            except Exception as e2:
                log_error("client", f"Failed to initialize with empty CA path: {e2}")
                raise e  # Raise the original error

    def poll(self):
        """Poll the C SDK for pending events. Called by the owning EventLoop's thread."""
        if self._running:
            try:
                super().poll()
            except Exception as e:
                log_error("client", f"Error during polling: {e}")

    # ========================================================================
    # Callback Dispatch
    # ========================================================================

    def _dispatch_loop(self):
        """The asyncio loop to schedule coroutine callbacks on, if any."""
        try:
            return asyncio.get_running_loop()        # callback fired on the asyncio thread
        except RuntimeError:
            pass
        loop = self._assigned_loop
        aio = getattr(loop, '_aio_loop', None) if loop is not None else None
        return aio if aio is not None and aio.is_running() else None

    def _wrap_callback(self, callback):
        """Wrap a callback for executor or asyncio dispatch.

        - sync + no executor  → returned unchanged (v1.0 inline behavior)
        - sync + executor     → submitted to executor.submit() on each call
        - async coroutine     → scheduled on the captured asyncio event loop
        """
        if callback is None:
            return None
        if inspect.iscoroutinefunction(callback):
            # Capture the running loop now (at registration time) if one exists.
            try:
                loop = asyncio.get_running_loop()
            except RuntimeError:
                loop = None
            self._loop = loop
            warned = []

            def async_wrapper(*args):
                _loop = self._loop
                if not (_loop and _loop.is_running()):
                    # Registered without a running loop (e.g. from the webhook
                    # thread while rtms.run_async() is active): use the asyncio
                    # loop that is driving this client's EventLoop.
                    _loop = self._dispatch_loop()
                    if _loop is not None:
                        self._loop = _loop
                if _loop and _loop.is_running():
                    asyncio.run_coroutine_threadsafe(callback(*args), _loop)
                else:
                    coro = callback(*args)
                    try:
                        asyncio.run(coro)
                    except RuntimeError as e:
                        coro.close()   # never awaited: avoid the RuntimeWarning
                        if not warned:
                            warned.append(True)
                            log_warn('client', f'Dropping async callback {getattr(callback, "__name__", callback)!r}: '
                                     f'no asyncio event loop is available to run it ({e}).')
            return async_wrapper
        executor = self._executor or _run_executor
        if executor is not None:
            def executor_wrapper(*args):
                executor.submit(callback, *args)
            return executor_wrapper
        return callback

    # ========================================================================
    # Data Callbacks (Python-level so _wrap_callback applies and aliases work)
    # ========================================================================

    def on_audio_data(self, callback) -> None:
        """Register audio data callback. Supports executor and async coroutines."""
        super().on_audio_data(self._wrap_callback(callback))

    onAudioData = on_audio_data

    def on_video_data(self, callback) -> None:
        """Register video data callback. Supports executor and async coroutines."""
        super().on_video_data(self._wrap_callback(callback))

    onVideoData = on_video_data

    def on_deskshare_data(self, callback) -> None:
        """Register deskshare data callback. Supports executor and async coroutines."""
        super().on_deskshare_data(self._wrap_callback(callback))

    onDeskshareData = on_deskshare_data

    def on_transcript_data(self, callback) -> None:
        """Register transcript data callback. Supports executor and async coroutines."""
        super().on_transcript_data(self._wrap_callback(callback))

    onTranscriptData = on_transcript_data

    def on_chat_data(self, callback) -> None:
        """Register a meeting chat callback. Supports executor and async coroutines.

        The callback receives ``(data: bytes, size: int, timestamp: int, metadata: Metadata)``.

        When chat is not supported by this platform's RTMS SDK
        (``rtms.SDK_FEATURES['CHAT'] == 0``) a warning is logged and the
        callback never fires.
        """
        super().on_chat_data(self._wrap_callback(callback))
        _drain_native_logs()

    onChatData = on_chat_data

    def on_audio_data_json(self, callback) -> None:
        """Register an audio JSON-mode callback receiving ``(data, timestamp, json)``."""
        super().on_audio_data_json(self._wrap_callback(callback))
        _drain_native_logs()

    onAudioDataJson = on_audio_data_json

    def on_chat_data_json(self, callback) -> None:
        """Register a chat JSON-mode callback receiving ``(data, timestamp, json)``."""
        super().on_chat_data_json(self._wrap_callback(callback))
        _drain_native_logs()

    onChatDataJson = on_chat_data_json

    # ========================================================================
    # Leave handling
    # ========================================================================

    def _ensure_leave_handler(self) -> None:
        if self._leave_handler_registered:
            return
        self._leave_handler_registered = True
        # Weak: PyClient stores this callback in a C++ member the GC cannot
        # traverse, so capturing self strongly would leak every client.
        self_ref = weakref.ref(self)

        def leave_hook(reason):
            client = self_ref()
            if client is None:
                return
            try:
                if client._user_leave_callback is not None:
                    client._user_leave_callback(reason)
            except Exception as e:
                log_error('client', f'Error in on_leave callback: {e}')
            finally:
                # The EventLoop drops clients whose _running is False.
                log_debug('client', f'Session ended (reason {reason}); stopping polling')
                client._running = False

        super().on_leave(leave_hook)

    def on_leave(self, callback) -> None:
        """Register a callback for when the client leaves the session.

        Polling of this client stops automatically after the callback returns.
        """
        self._user_leave_callback = callback
        self._ensure_leave_handler()

    onLeave = on_leave

    # ========================================================================
    # Context Manager
    # ========================================================================

    def __enter__(self):
        """Support `with rtms.Client() as client:` usage."""
        return self

    def __exit__(self, *_):
        """Call leave() on context exit. Exceptions are not suppressed."""
        self.leave()
        return False

    def stop(self):
        """
        Stop RTMS client and release resources.

        This is equivalent to calling leave(), but with a more intuitive name.
        """
        return self.leave()

    def set_audio_params(self, params):
        """
        Set audio parameters with validation.

        Args:
            params (AudioParams): Audio parameters object

        Returns:
            bool: True if parameters were set successfully

        Raises:
            ValueError: If parameters are invalid
        """
        _validate_audio_params(params)
        return super().set_audio_params(params)

    # camelCase legacy alias
    setAudioParams = set_audio_params

    def set_video_params(self, params):
        """
        Set video parameters with validation.

        Args:
            params (VideoParams): Video parameters object

        Returns:
            bool: True if parameters were set successfully

        Raises:
            ValueError: If parameters are invalid
        """
        _validate_video_params(params)
        return super().set_video_params(params)

    # camelCase legacy alias
    setVideoParams = set_video_params

    def set_deskshare_params(self, params):
        """
        Set deskshare parameters with validation.

        Args:
            params (DeskshareParams): Deskshare parameters object

        Returns:
            bool: True if parameters were set successfully

        Raises:
            ValueError: If parameters are invalid
        """
        _validate_deskshare_params(params)
        return super().set_deskshare_params(params)

    # camelCase legacy alias
    setDeskshareParams = set_deskshare_params

    def set_transcript_params(self, params):
        """
        Set transcript parameters.

        Args:
            params (TranscriptParams): Transcript parameters object

        Returns:
            bool: True if parameters were set successfully
        """
        return super().set_transcript_params(params)

    # camelCase legacy alias
    setTranscriptParams = set_transcript_params

    def set_proxy(self, proxy_type: str, proxy_url: str) -> None:
        """Configure a proxy for SDK connections.

        Args:
            proxy_type (str): Proxy protocol type (e.g. 'http', 'https').
            proxy_url (str): Full proxy URL including host and port.
        """
        return super().set_proxy(proxy_type, proxy_url)

    # camelCase legacy alias
    setProxy = set_proxy

    def subscribe_video(self, user_id: int, subscribe: bool) -> None:
        """Subscribe or unsubscribe from an individual participant's video stream.

        Args:
            user_id (int): The participant's user ID.
            subscribe (bool): True to subscribe, False to unsubscribe.
        """
        return super().subscribe_video(user_id, subscribe)

    subscribeVideo = subscribe_video

    def on_participant_video(self, callback) -> None:
        """Register a callback for participant video state changes.

        The callback receives (users: list[int], is_on: bool).
        """
        self._participant_video_callback = callback
        super().on_participant_video(callback)

    onParticipantVideo = on_participant_video

    def on_video_subscribed(self, callback) -> None:
        """Register a callback for video subscription responses.

        The callback receives (user_id: int, status: int, error: str).
        """
        self._video_subscribed_callback = callback
        super().on_video_subscribed(callback)

    onVideoSubscribed = on_video_subscribed

    def subscribe_event(self, events):
        """
        Subscribe to receive specific event types.

        Note: Calling on_participant_event() automatically subscribes to
        EVENT_PARTICIPANT_JOIN and EVENT_PARTICIPANT_LEAVE events.

        Subscriptions made before join() are queued and sent once the join is
        confirmed. Use get_pending_events(), get_subscribed_events() and
        get_failed_subscriptions() to inspect their state.

        Args:
            events: List of event type constants (e.g., [EVENT_PARTICIPANT_JOIN, EVENT_PARTICIPANT_LEAVE])

        Raises:
            RTMSException: if the SDK rejects an immediate (post-join) subscription
        """
        log_trace('events', f'subscribe_event {list(events)}')
        try:
            return super().subscribe_event(events)
        finally:
            _drain_native_logs()

    # camelCase legacy alias
    subscribeEvent = subscribe_event

    def unsubscribe_event(self, events):
        """
        Unsubscribe from specific event types.

        Args:
            events: List of event type constants

        Returns:
            bool: True if unsubscription was successful
        """
        return super().unsubscribe_event(events)

    # camelCase legacy alias
    unsubscribeEvent = unsubscribe_event

    def _setup_event_handler(self):
        """
        Internal shared event dispatcher that routes events to typed callbacks.
        Matches the Node.js setupEventHandler() pattern. Only registers once.
        """
        if self._event_handler_registered:
            return
        self._event_handler_registered = True

        def event_dispatcher(event_data: str):
            if self._raw_event_callback:
                self._raw_event_callback(event_data)
            try:
                data = json.loads(event_data)
                event_type = _event_type_of(data)
                log_trace('events', f'dispatch event_type={event_type}', {'raw': event_data})

                if event_type == EVENT_PARTICIPANT_JOIN:
                    if self._participant_event_callback:
                        participants = [
                            {'user_id': p.get('user_id'), 'user_name': p.get('user_name')}
                            for p in data.get('participants', [])
                        ]
                        self._participant_event_callback('join', data.get('timestamp', 0), participants)

                elif event_type == EVENT_PARTICIPANT_LEAVE:
                    if self._participant_event_callback:
                        participants = [
                            {'user_id': p.get('user_id'), 'user_name': p.get('user_name')}
                            for p in data.get('participants', [])
                        ]
                        self._participant_event_callback('leave', data.get('timestamp', 0), participants)

                elif event_type == EVENT_ACTIVE_SPEAKER_CHANGE:
                    if self._active_speaker_callback:
                        self._active_speaker_callback(
                            data.get('timestamp', 0),
                            data.get('user_id', 0),
                            data.get('user_name', '')
                        )

                elif event_type == EVENT_SHARING_START:
                    if self._sharing_callback:
                        self._sharing_callback(
                            'start',
                            data.get('timestamp', 0),
                            data.get('user_id'),
                            data.get('user_name')
                        )

                elif event_type == EVENT_SHARING_STOP:
                    if self._sharing_callback:
                        self._sharing_callback(
                            'stop',
                            data.get('timestamp', 0),
                            None,
                            None
                        )

                elif event_type == EVENT_MEDIA_CONNECTION_INTERRUPTED:
                    if self._media_interrupted_callback:
                        self._media_interrupted_callback(data.get('timestamp', 0))

                else:
                    log_trace('events', f'event_type={event_type} has no typed handler (use on_event_ex for raw events)')

            except Exception as e:
                log_error('client', f'Failed to parse event: {e}')

        super().on_event_ex(event_dispatcher)

    def on_participant_event(self, callback: Callable[[str, int, list], None]) -> bool:
        """
        Register a callback for participant join/leave events.

        This automatically subscribes to EVENT_PARTICIPANT_JOIN and EVENT_PARTICIPANT_LEAVE.
        Events are delivered as parsed objects, not raw JSON.

        Args:
            callback: Function called with (event, timestamp, participants) where:
                - event: 'join' or 'leave'
                - timestamp: Unix timestamp in milliseconds
                - participants: List of dicts with 'user_id' and optional 'user_name'

        Returns:
            bool: True if registration succeeds

        Example:
            >>> def on_participant(event, timestamp, participants):
            ...     print(f"Participant {event}: {participants}")
            >>> client.on_participant_event(on_participant)
        """
        self._participant_event_callback = callback
        self._setup_event_handler()
        try:
            self.subscribe_event([EVENT_PARTICIPANT_JOIN, EVENT_PARTICIPANT_LEAVE])
        except Exception as e:
            log_warn('client', f'Failed to auto-subscribe to participant events: {e}')
        return True

    # camelCase legacy alias
    onParticipantEvent = on_participant_event

    def on_active_speaker_event(self, callback: Callable[[int, int, str], None]) -> bool:
        """
        Register a callback for active speaker change events.

        This automatically subscribes to EVENT_ACTIVE_SPEAKER_CHANGE.

        Args:
            callback: Function called with (timestamp, user_id, user_name)

        Returns:
            bool: True if registration succeeds

        Example:
            >>> def on_speaker(timestamp, user_id, user_name):
            ...     print(f"Active speaker: {user_name} ({user_id})")
            >>> client.on_active_speaker_event(on_speaker)
        """
        self._active_speaker_callback = callback
        self._setup_event_handler()
        try:
            self.subscribe_event([EVENT_ACTIVE_SPEAKER_CHANGE])
        except Exception as e:
            log_warn('client', f'Failed to auto-subscribe to active speaker events: {e}')
        return True

    # camelCase legacy alias
    onActiveSpeakerEvent = on_active_speaker_event

    def on_sharing_event(self, callback: Callable[[str, int, Optional[int], Optional[str]], None]) -> bool:
        """
        Register a callback for sharing start/stop events.

        This automatically subscribes to EVENT_SHARING_START and EVENT_SHARING_STOP.
        Note: These events only work when the RTMS app has DESKSHARE scope permission.

        Args:
            callback: Function called with (event, timestamp, user_id, user_name) where:
                - event: 'start' or 'stop'
                - timestamp: Unix timestamp in milliseconds
                - user_id: Optional user ID (only for 'start')
                - user_name: Optional user name (only for 'start')

        Returns:
            bool: True if registration succeeds

        Example:
            >>> def on_sharing(event, timestamp, user_id, user_name):
            ...     print(f"Sharing {event} by {user_name}")
            >>> client.on_sharing_event(on_sharing)
        """
        self._sharing_callback = callback
        self._setup_event_handler()
        try:
            self.subscribe_event([EVENT_SHARING_START, EVENT_SHARING_STOP])
        except Exception as e:
            log_warn('client', f'Failed to auto-subscribe to sharing events: {e}')
        return True

    # camelCase legacy alias
    onSharingEvent = on_sharing_event

    def on_media_connection_interrupted(self, callback: Callable[[int], None]) -> bool:
        """
        Register a callback for media connection interrupted events.

        This automatically subscribes to EVENT_MEDIA_CONNECTION_INTERRUPTED.

        Args:
            callback: Function called with (timestamp,) when the media connection is interrupted

        Returns:
            bool: True if registration succeeds

        Example:
            >>> def on_interrupted(timestamp):
            ...     print(f"Media connection interrupted at {timestamp}")
            >>> client.on_media_connection_interrupted(on_interrupted)
        """
        self._media_interrupted_callback = callback
        self._setup_event_handler()
        try:
            self.subscribe_event([EVENT_MEDIA_CONNECTION_INTERRUPTED])
        except Exception as e:
            log_warn('client', f'Failed to auto-subscribe to media connection interrupted events: {e}')
        return True

    # camelCase legacy alias
    onMediaConnectionInterrupted = on_media_connection_interrupted

    def on_event_ex(self, callback: Callable[[str], None]) -> bool:
        """
        Register a callback for raw event data.

        This provides access to the raw JSON event data from the SDK.
        Use this when you need custom event handling or access to all event types.
        This callback is called IN ADDITION to typed callbacks, not instead of.

        Args:
            callback: Function called with raw JSON event data string

        Returns:
            bool: True if registration succeeds
        """
        self._raw_event_callback = callback
        self._setup_event_handler()
        return True

    # camelCase legacy alias
    onEventEx = on_event_ex

    # How long leave() waits for the owning EventLoop to release the handle
    _LEAVE_RELEASE_TIMEOUT = 5.0

    def leave(self):
        """
        Leave the RTMS session.

        Signals the owning EventLoop to stop polling this client and releases
        the C SDK handle. Safe to call from any thread: the C SDK requires
        release() on the thread that called alloc()/join(), so when leave() is
        called from another thread (e.g. a webhook handler) the release is
        performed by the EventLoop's thread and leave() waits for it.

        Returns:
            bool: True if left successfully
        """
        log_info("client", "Leaving RTMS session")

        # Decide who releases the handle BEFORE we stop polling, so the loop
        # cannot drop the client in between without knowing a release is wanted.
        # (A client still pending never ran alloc(), so releasing it here is a no-op.)
        loop = self._assigned_loop
        defer_to_loop = False
        on_loop_thread = False
        if loop is not None and not loop._remove_pending(self) and loop._request_release(self):
            defer_to_loop = True
            on_loop_thread = loop._thread_ident == threading.get_ident()

        # Signal the EventLoop to stop polling this client
        self._running = False

        # Unregister from global client registry
        with _clients_lock:
            _clients.pop(id(self), None)

        # Stop webhook server if we have one
        if self._webhook_server:
            self._webhook_server.stop()
            self._webhook_server = None

        if defer_to_loop:
            if on_loop_thread:
                # Called from a callback on the loop thread, i.e. inside poll():
                # releasing here would re-enter the SDK while it is dispatching.
                # The loop releases the client as soon as the current poll() returns.
                return True
            if self._released_event.wait(self._LEAVE_RELEASE_TIMEOUT):
                return self._release_ok
            if loop._thread_ident is not None:
                # The loop is still busy (e.g. a slow inline callback). Releasing
                # from this thread would break the SDK's thread affinity, so leave
                # it to the loop, which releases the client once poll() returns.
                log_warn("client", f"EventLoop did not release the client within "
                                   f"{self._LEAVE_RELEASE_TIMEOUT:g}s; it will be released "
                                   f"on the loop thread once the current poll() returns")
                return False
            # The loop exited without servicing the request: release here.

        return self._release_native()

    def _release_native(self) -> bool:
        """Release the C SDK handle once. Runs on the owning loop's thread when possible."""
        if self._released_event.is_set():
            return self._release_ok
        try:
            # Release RTMS resources
            super().release()
            self._release_ok = True
        except Exception as e:
            log_error("client", f"Error releasing RTMS resources: {e}")
            traceback.print_exc()
            self._release_ok = False
        finally:
            self._released_event.set()
            _live_clients.discard(self)
            _drain_native_logs()
        return self._release_ok

    def on_webhook_event(self, callback=None, port=None, path=None, secret=None, verify=None):
        """
        Register a webhook event handler.

        This can be used as a decorator or a direct method call:

        @client.on_webhook_event(port=8080, path='/webhook')
        def handle_webhook(payload):
            print(f"Received webhook: {payload}")

        Args:
            callback (callable, optional): Function to call when a webhook is received
            port (int, optional): Port to listen on. Defaults to ZM_RTMS_PORT env var or 8080
            path (str, optional): URL path to listen on. Defaults to ZM_RTMS_PATH env var or '/'
            secret (str, optional): Webhook Secret Token. Defaults to ZM_RTMS_WEBHOOK_SECRET.
                When available, x-zm-signature is verified and url_validation answered.
            verify (bool, optional): Verify signatures (default: True when a secret is available)

        Returns:
            callable: Decorator function if used as a decorator
        """
        # If used as a decorator without arguments
        if callback is not None and callable(callback):
            # Start webhook server with provided callback
            self._start_webhook_server(callback, port, path, secret, verify)
            return callback

        # If used as a decorator with arguments or as a method call
        def decorator(func):
            self._start_webhook_server(func, port, path, secret, verify)
            return func

        return decorator

    def _start_webhook_server(self, callback, port=None, path=None, secret=None, verify=None):
        """
        Start the webhook server

        Args:
            callback (callable): Function to call when a webhook is received
            port (int, optional): Port to listen on. Defaults to ZM_RTMS_PORT env var or 8080
            path (str, optional): URL path to listen on. Defaults to ZM_RTMS_PATH env var or '/'
        """
        if not self._webhook_server:
            port = port or int(os.getenv('ZM_RTMS_PORT', '8080'))
            path = path or os.getenv('ZM_RTMS_PATH', '/')

            self._webhook_server = WebhookServer(port, path, secret=secret, verify=verify)

        self._webhook_server.start(callback)

def _adopt_sdk_owner_loop(loop: 'EventLoop') -> None:
    """A loop that starts on the SDK owner thread can run uninitialize() there."""
    global _sdk_owner_loop
    with _sdk_init_lock:
        if _sdk_owner_ident is not None and _sdk_owner_ident == loop._thread_ident:
            _sdk_owner_loop = loop


def _sdk_thread_error(operation: str) -> str:
    t = _sdk_owner_thread
    owner_name = 'an unknown thread' if t is None else (t.name if t.is_alive() else f'{t.name}, which has exited')
    return (f"{operation} must run on the thread that initialized the RTMS SDK "
            f"({owner_name}), but was called on {threading.current_thread().name}. "
            "Run all clients on one event loop (rtms.run(), rtms.run_async(), one EventLoop "
            "or EventLoopPool), or let it initialize the SDK instead of calling rtms.initialize().")


def _uninitialize_here():
    global _sdk_owner_ident, _sdk_owner_thread, _sdk_owner_loop
    live = [c for c in list(_live_clients) if not c._released_event.is_set()]
    if live:
        raise RuntimeError(f'{len(live)} client(s) are still joined; call leave() on each '
                           'client before uninitialize()')
    _ClientBase.uninitialize()
    # Reset under the init lock so a concurrent first join can't record an owner in between
    with _sdk_init_lock:
        Client._sdk_initialized = False
        _sdk_owner_ident = None
        _sdk_owner_thread = None
        _sdk_owner_loop = None


_UNINITIALIZE_TIMEOUT = 30.0


def uninitialize():
    """
    Uninitialize the RTMS SDK.

    Call this when you're done using the SDK to release resources.

    The SDK only shuts down on the thread that initialized it. When that is
    an EventLoop thread that is still running, the call is handed to it.
    Otherwise, or while a client is still joined, this logs why and returns
    False instead of blocking forever or crashing the next poll.
    """
    try:
        # Read under the lock: waits for an in-flight first initialize. Not held
        # while waiting on the loop, which takes this lock in _do_alloc_and_join.
        with _sdk_init_lock:
            owner, loop = _sdk_owner_ident, _sdk_owner_loop
        if owner is None or owner == threading.get_ident():
            _uninitialize_here()
        elif loop is not None and loop._thread_ident == owner:
            loop._call_on_loop(_uninitialize_here, _UNINITIALIZE_TIMEOUT)
        else:
            log_error("rtms", _sdk_thread_error('uninitialize()'))
            return False
        return True
    except Exception as e:
        log_error("rtms", f"Error uninitializing RTMS SDK: {e}")
        traceback.print_exc()
        return False

def initialize(ca_path=None):
    """
    Initialize the RTMS SDK.

    Note: The SDK is automatically initialized when you create a Client instance.
    You only need to call this if you want to initialize with a custom CA path.

    Args:
        ca_path (str, optional): Path to the CA certificate file.

    Returns:
        bool: True if initialization was successful
    """
    global _sdk_owner_ident, _sdk_owner_thread, _sdk_owner_loop
    ca_path = find_ca_certificate(ca_path)
    try:
        with _sdk_init_lock:
            _ClientBase.initialize(ca_path)
            if not Client._sdk_initialized or _sdk_owner_ident is None:
                _sdk_owner_ident = threading.get_ident()
                _sdk_owner_thread = threading.current_thread()
                _sdk_owner_loop = None
            Client._sdk_initialized = True
        return True
    except Exception as e:
        log_error("rtms", f"Error initializing RTMS SDK: {e}")
        return False


def onWebhookEvent(callback=None, port=None, path=None, secret=None, verify=None):
    """
    Start a webhook server to receive events from Zoom.

    This function creates an HTTP server that listens for webhook events from Zoom.
    When a webhook event is received, it parses the JSON payload and passes it to
    the provided callback function.

    Can be used as a decorator or a direct function call:

    @rtms.onWebhookEvent(port=8080, path='/webhook')
    def handle_webhook(payload):
        if payload.get('event') == 'meeting.rtms.started':
            # Create a client and join
            client = rtms.Client()
            client.join(...)

    Args:
        callback (callable, optional): Function to call when a webhook is received
        port (int, optional): Port to listen on. Defaults to ZM_RTMS_PORT env var or 8080
        path (str, optional): URL path to listen on. Defaults to ZM_RTMS_PATH env var or '/'
        secret (str, optional): Webhook Secret Token. Defaults to ZM_RTMS_WEBHOOK_SECRET.
            When available, x-zm-signature is verified (401 on failure) and Zoom's
            endpoint.url_validation challenge is answered automatically.
        verify (bool, optional): Verify signatures (default: True when a secret is available)

    Returns:
        callable: Decorator function if used as a decorator
    """
    global _webhook_server

    # Determine port and path
    webhook_port = port or int(os.getenv('ZM_RTMS_PORT', '8080'))
    webhook_path = path or os.getenv('ZM_RTMS_PATH', '/')

    # If used as a decorator without arguments
    if callback is not None and callable(callback):
        if _webhook_server is None:
            _webhook_server = WebhookServer(webhook_port, webhook_path, secret=secret, verify=verify)
        _webhook_server.start(callback)
        return callback

    # If used as a decorator with arguments or as a method call
    def decorator(func):
        global _webhook_server
        if _webhook_server is None:
            _webhook_server = WebhookServer(webhook_port, webhook_path, secret=secret, verify=verify)
        _webhook_server.start(func)
        return func

    return decorator


# Alias for backwards compatibility
on_webhook_event = onWebhookEvent


def run(poll_interval: float = 0.01, stop_on_empty: bool = False, executor=None):
    """
    Start the default RTMS event loop (blocking).

    Clients that call join() without an explicit EventLoop are automatically
    routed to this default loop. Blocks until interrupted or stop() is called.

    Args:
        poll_interval: Seconds between poll cycles (default: 0.01 = 10ms)
        stop_on_empty: Stop automatically when all clients have left
        executor: Optional concurrent.futures.Executor for dispatching data
            callbacks on all clients that don't have their own executor set.

    Example::

        @rtms.on_webhook_event
        def handle(payload):
            client = rtms.Client()
            client.on_transcript_data(lambda d,s,t,m: print(m.userName, d))
            client.join(payload['payload'])

        rtms.run()   # blocks until Ctrl-C
    """
    global _default_loop, _running, _run_executor
    _run_executor = executor
    _default_loop = EventLoop(poll_interval=poll_interval, name='rtms-default')
    _running = True
    _stop_event.clear()
    try:
        _default_loop.run(stop_on_empty=stop_on_empty)
    finally:
        _running = False
        _default_loop = None
        _run_executor = None


async def run_async(poll_interval: float = 0.01, stop_on_empty: bool = False, executor=None):
    """
    Start the default RTMS event loop as an asyncio coroutine.

    Drop-in async replacement for rtms.run(). Yields to the asyncio event loop
    between poll cycles so other coroutines (aiohttp, FastAPI, asyncpg) run freely.

    Args:
        poll_interval: Seconds between poll cycles (default: 0.01 = 10ms)
        stop_on_empty: Stop automatically when all clients have left
        executor: Optional concurrent.futures.Executor for dispatching data
            callbacks on all clients that don't have their own executor set.

    Example::

        async def main():
            await asyncio.gather(rtms.run_async(), aiohttp_app.start())

        asyncio.run(main())
    """
    global _default_loop, _running, _run_executor
    _run_executor = executor
    _default_loop = EventLoop(poll_interval=poll_interval, name='rtms-default')
    _running = True
    _stop_event.clear()
    try:
        await _default_loop.run_async(stop_on_empty=stop_on_empty)
    finally:
        _running = False
        _default_loop = None
        _run_executor = None


def stop():
    """
    Stop the default event loop (rtms.run() or rtms.run_async()).

    For EventLoop or EventLoopPool instances, call their .stop() method directly.
    """
    global _running
    _running = False
    _stop_event.set()
    if _default_loop:
        _default_loop.stop()
    log_info('rtms', 'Stop signal received')


__all__ = [
    # Classes
    "Client",
    "EventLoop",
    "EventLoopPool",
    "Session",
    "Participant",
    "AiTargetLanguage",
    "AiInterpreter",
    "Metadata",
    "AudioParams",
    "VideoParams",
    "DeskshareParams",
    "TranscriptParams",
    "LogLevel",
    "LogFormat",

    # Constants - Media Types
    "MEDIA_TYPE_AUDIO",
    "MEDIA_TYPE_VIDEO",
    "MEDIA_TYPE_DESKSHARE",
    "MEDIA_TYPE_TRANSCRIPT",
    "MEDIA_TYPE_CHAT",
    "MEDIA_TYPE_ALL",

    # Constants - Session Events
    "SESSION_EVENT_ADD",
    "SESSION_EVENT_STOP",
    "SESSION_EVENT_PAUSE",
    "SESSION_EVENT_RESUME",

    # Constants - User Events
    "USER_JOIN",
    "USER_LEAVE",

    # Constants - Event Types (for subscribeEvent/onEventEx)
    # These match EVENT_TYPE from Zoom's C SDK
    "EVENT_UNDEFINED",
    "EVENT_FIRST_PACKET_TIMESTAMP",
    "EVENT_ACTIVE_SPEAKER_CHANGE",
    "EVENT_PARTICIPANT_JOIN",
    "EVENT_PARTICIPANT_LEAVE",
    "EVENT_SHARING_START",
    "EVENT_SHARING_STOP",
    "EVENT_MEDIA_CONNECTION_INTERRUPTED",
    "EVENT_PARTICIPANT_VIDEO_ON",
    "EVENT_PARTICIPANT_VIDEO_OFF",
    "EVENT_CONSUMER_ANSWERED",
    "EVENT_CONSUMER_END",
    "EVENT_USER_ANSWERED",
    "EVENT_USER_END",
    "EVENT_USER_HOLD",
    "EVENT_USER_UNHOLD",
    "EVENT_CHAT_GROUP_CREATE",
    "EVENT_CHAT_GROUP_DELETE",
    "EVENT_CHAT_GROUP_MEMBERS_ADD",
    "EVENT_CHAT_GROUP_MEMBERS_DELETE",
    "EVENT_CHAT_GROUP_MEMBER_STATUS_UPDATE",

    # Platform / SDK capabilities
    "SDK_FEATURES",
    "SDK_PLATFORM",

    # Constants - Status Codes
    "RTMS_SDK_FAILURE",
    "RTMS_SDK_OK",
    "RTMS_SDK_TIMEOUT",
    "RTMS_SDK_NOT_EXIST",
    "RTMS_SDK_WRONG_TYPE",
    "RTMS_SDK_INVALID_STATUS",
    "RTMS_SDK_INVALID_ARGS",
    "SESS_STATUS_ACTIVE",
    "SESS_STATUS_PAUSED",

    # Transcript language constants dict (mirrors AudioCodec/VideoCodec pattern)
    "TranscriptLanguage",

    # Parameter dictionaries
    "AudioContentType",
    "AudioCodec",
    "AudioSampleRate",
    "AudioChannel",
    "DataOption",
    "AudioDataOption",  # legacy alias for DataOption
    "VideoContentType",
    "VideoCodec",
    "VideoResolution",
    "VideoDataOption",  # legacy alias for DataOption
    "MediaDataType",
    "SessionState",
    "StreamState",
    "EventType",
    "ZccVoiceEventType",
    "EventCode",
    "TransportProtocol",
    "MessageFormat",
    "MessageType",
    "StopReason",

    # SDK initialization functions
    "initialize",
    "uninitialize",

    # Utility functions
    "generate_signature",

    # Webhook functions
    "onWebhookEvent",
    "on_webhook_event",
    "verify_webhook_signature",
    "verifyWebhookSignature",
    "webhook_validation_response",
    "webhookValidationResponse",
    "webhook_handler",
    "webhook_handler_async",
    "WebhookResult",

    # Event loop functions
    "run",
    "run_async",
    "stop",

    # Logging functions
    "log_trace",
    "log_debug",
    "log_info",
    "log_warn",
    "log_error",
    "configure_logger",
]