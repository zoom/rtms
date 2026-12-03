"""Media packet checks shared by the Python subject (mirrors probes/checks.js).

See tests/e2e/PROTOCOL.md ("snapshot value"). Metadata may be a native
``rtms.Metadata`` object or a plain dict with the same camelCase keys.
Reading a native attribute can raise (e.g. UnicodeDecodeError when the SDK
hands over a garbage string); such failures are reported as problems.
"""

import re
import time

MAX_STRING = 512
MAX_AI_TARGETS = 100
DAY_MS = 24 * 60 * 60 * 1000

_CONTROL_CHARS = re.compile(r'[\x00-\x1f\x7f]')
_MISSING = object()
_ERROR = object()   # attribute present but unreadable (already reported)


class _ReadError(Exception):
    """Raised by _read() when an attribute exists but cannot be read."""


def _read(md, name):
    """Read ``name`` from an object or dict. Returns _MISSING when absent."""
    try:
        if isinstance(md, dict):
            return md.get(name, _MISSING)
        return getattr(md, name, _MISSING)
    except Exception as e:  # noqa: BLE001 - any native read failure is a finding
        raise _ReadError(f'{type(e).__name__}: {e}') from e


def _is_int(value):
    return isinstance(value, int) and not isinstance(value, bool)


def _check_string(problems, name, value, optional=False):
    if value is _MISSING or value is None:
        if not optional:
            problems.append(f'{name}: missing')
    elif not isinstance(value, str):
        problems.append(f'{name}: not a string ({type(value).__name__})')
    else:
        if len(value) > MAX_STRING:
            problems.append(f'{name}: longer than {MAX_STRING} chars ({len(value)})')
        if '\ufffd' in value:
            problems.append(f'{name}: contains U+FFFD')
        if _CONTROL_CHARS.search(value):
            problems.append(f'{name}: contains control characters')


def _check_ts(problems, name, value, now_ms):
    if value is _MISSING:
        problems.append(f'{name}: missing')
        return False
    if not _is_int(value):
        problems.append(f'{name}: not an integer ({type(value).__name__})')
        return False
    if value != 0 and abs(value - now_ms) > DAY_MS:
        problems.append(f'{name}: {value} is neither 0 nor within 24 h of now')
    return True


def validate_metadata(md, now_ms=None, kind='transcript'):
    # startTs/endTs mark an utterance's bounds and are only set for transcript
    # packets; for other media the SDK leaves them unset.
    """Return a list of problems with one packet's metadata (empty when valid)."""
    if now_ms is None:
        now_ms = int(time.time() * 1000)
    problems = []
    if md is None:
        return ['metadata: missing']

    def read(name):
        try:
            return _read(md, name)
        except _ReadError as e:
            problems.append(f'{name}: {e}')
            return _ERROR

    user_name = read('userName')
    if user_name is not _ERROR:
        _check_string(problems, 'userName', user_name)
    # channelId is a 2026-11 SDK field: absent or '' on darwin.
    channel_id = read('channelId')
    if channel_id is not _ERROR:
        _check_string(problems, 'channelId', channel_id, optional=True)

    user_id = read('userId')
    if user_id is _MISSING:
        problems.append('userId: missing')
    elif user_id is not _ERROR and not _is_int(user_id):
        problems.append(f'userId: not an integer ({user_id!r})')

    if kind == 'transcript':
        start_ts = read('startTs')
        end_ts = read('endTs')
        start_ok = start_ts is not _ERROR and _check_ts(problems, 'startTs', start_ts, now_ms)
        end_ok = end_ts is not _ERROR and _check_ts(problems, 'endTs', end_ts, now_ms)
        if start_ok and end_ok and end_ts < start_ts:
            problems.append(f'endTs {end_ts} < startTs {start_ts}')

    ai = read('aiInterpreter')
    if ai is not None and ai is not _MISSING and ai is not _ERROR:
        try:
            targets = _read(ai, 'targets')
            if targets is not _MISSING and targets is not None and len(targets) > MAX_AI_TARGETS:
                problems.append(f'aiInterpreter.targets: {len(targets)} entries (> {MAX_AI_TARGETS})')
        except (_ReadError, TypeError) as e:
            problems.append(f'aiInterpreter.targets: {e}')
        try:
            consent = _read(ai, 'voiceCloneConsent')
            if consent is not _MISSING and consent not in (0, 1):
                problems.append(f'aiInterpreter.voiceCloneConsent: {consent!r} not in {{0, 1}}')
        except _ReadError as e:
            problems.append(f'aiInterpreter.voiceCloneConsent: {e}')

    return problems


def metadata_dict(md):
    """JSON-safe copy of the metadata fields; unreadable values become '<error: …>'."""
    out = {}
    if md is None:
        return out
    for name in ('userId', 'userName', 'channelId', 'startTs', 'endTs'):
        try:
            value = _read(md, name)
        except _ReadError as e:
            out[name] = f'<error: {e}>'
            continue
        if value is _MISSING:
            continue
        if isinstance(value, str):
            value = value[:MAX_STRING]
        elif not (_is_int(value) or value is None):
            value = repr(value)[:MAX_STRING]
        out[name] = value
    try:
        ai = _read(md, 'aiInterpreter')
        if ai is not None and ai is not _MISSING:
            targets = _read(ai, 'targets')
            consent = _read(ai, 'voiceCloneConsent')
            out['aiInterpreter'] = {
                'targets': len(targets) if targets is not None and targets is not _MISSING else 0,
                'voiceCloneConsent': consent if _is_int(consent) else repr(consent),
            }
    except Exception as e:  # noqa: BLE001
        out['aiInterpreter'] = f'<error: {type(e).__name__}: {e}>'
    return out


def payload_magic(data):
    """Classify a video/deskshare payload by its prefix: ffd8, png, h264 or other."""
    b = bytes(data[:4]) if data is not None else b''
    if b[:2] == b'\xff\xd8':
        return 'ffd8'
    if b[:4] == b'\x89PNG':
        return 'png'
    if b[:4] == b'\x00\x00\x00\x01' or b[:3] == b'\x00\x00\x01':
        return 'h264'
    return 'other'
