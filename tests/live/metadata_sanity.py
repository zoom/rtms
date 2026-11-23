#!/usr/bin/env python3
"""
Live metadata sanity check (Python) — run against a real Zoom meeting.
Mirror of tests/live/metadata-sanity.js.

Joins every RTMS stream started via webhook with ALL media types (audio,
video, deskshare, transcript, chat) and validates the metadata attached to
every packet. The 2026-11 Linux SDK was observed to pass uninitialized
metadata for some media types (notably chat); this test FAILS (exit 1) if any
media type delivers garbage, so the SDK team can be notified.

Usage (needs .env with ZM_RTMS_CLIENT / ZM_RTMS_SECRET and a webhook tunnel):
    task test:live:py            # or: task test:live:py:linux (new SDK)

During the meeting: speak, turn a camera on, share your screen and send at
least one chat message, then stop RTMS (or press Ctrl+C).

Options (env): RTMS_LIVE_TRANSPORT=srt, RTMS_LIVE_FORMAT=protobuf,
RTMS_LIVE_ALE=true, RTMS_LIVE_DURATION=<seconds>, RTMS_LIVE_REQUIRE=chat,audio
"""
import json
import os
import re
import signal
import sys
import threading
import time

try:
    from dotenv import load_dotenv
    load_dotenv()
except ImportError:
    pass

import rtms

NOW_WINDOW_MS = 24 * 60 * 60 * 1000
MAX_STRING = 512
MEDIA = ['audio', 'video', 'deskshare', 'transcript', 'chat']
_CONTROL = re.compile(r'[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]')

stats = {m: {'packets': 0, 'violations': [], 'samples': []} for m in MEDIA}
known_user_ids = set()
clients = {}
_lock = threading.Lock()


def _check_string(name, value, problems):
    if not isinstance(value, str):
        problems.append(f'{name} is {type(value).__name__}')
        return
    if len(value) > MAX_STRING:
        problems.append(f'{name} too long ({len(value)})')
    if '�' in value:
        problems.append(f'{name} contains invalid UTF-8 (U+FFFD)')
    if _CONTROL.search(value):
        problems.append(f'{name} contains control characters')


def _check_timestamp(name, value, problems):
    if not isinstance(value, int):
        problems.append(f'{name} not an int')
        return
    if value != 0 and abs(time.time() * 1000 - value) > NOW_WINDOW_MS:
        problems.append(f'{name}={value} is not within 24h of now')


def validate_metadata(md):
    """Return a list of problems; empty means the metadata looks sane."""
    if md is None:
        return ['metadata missing']
    problems = []
    try:
        _check_string('userName', md.userName, problems)
    except UnicodeDecodeError:
        problems.append('userName is not valid UTF-8')
    if not isinstance(md.userId, int):
        problems.append(f'userId not an int ({md.userId!r})')
    try:
        _check_string('channelId', md.channelId, problems)
    except UnicodeDecodeError:
        problems.append('channelId is not valid UTF-8')
    _check_timestamp('startTs', md.startTs, problems)
    _check_timestamp('endTs', md.endTs, problems)
    if md.startTs and md.endTs and md.endTs < md.startTs:
        problems.append(f'endTs < startTs ({md.endTs} < {md.startTs})')
    ai = md.aiInterpreter
    if len(ai.targets) > 100:
        problems.append('aiInterpreter.targets > 100')
    if ai.voiceCloneConsent not in (0, 1):
        problems.append(f'aiInterpreter.voiceCloneConsent={ai.voiceCloneConsent} (expected 0/1)')
    for t in ai.targets:
        _check_string('aiInterpreter.targets[].voiceId', t.voiceId, problems)
        _check_string('aiInterpreter.targets[].engine', t.engine, problems)
    return problems


def _md_dict(md):
    try:
        return {'userId': md.userId, 'userName': md.userName, 'channelId': md.channelId,
                'startTs': md.startTs, 'endTs': md.endTs}
    except Exception as e:  # undecodable strings etc.
        return {'error': str(e)}


def record(media, md, size):
    with _lock:
        s = stats[media]
        s['packets'] += 1
        try:
            problems = validate_metadata(md)
        except Exception as e:
            problems = [f'metadata access raised {type(e).__name__}: {e}']
        try:
            if media in ('audio', 'transcript') and isinstance(md.userId, int) and md.userId > 0:
                known_user_ids.add(md.userId)
        except Exception:
            pass
        if problems and len(s['violations']) < 20:
            s['violations'].append({'problems': problems, 'md': _md_dict(md)})
        if len(s['samples']) < 3:
            s['samples'].append(dict(_md_dict(md), size=size))


def report(*_):
    required = [x.strip() for x in os.getenv('RTMS_LIVE_REQUIRE', 'chat').split(',') if x.strip()]
    failed = False
    print('\n================ RTMS live metadata sanity report ================')
    print(f'platform={rtms.SDK_PLATFORM} features={json.dumps(rtms.SDK_FEATURES)}')
    for media in MEDIA:
        s = stats[media]
        status = 'NOT EXERCISED' if s['packets'] == 0 else ('FAIL' if s['violations'] else 'PASS')
        if status == 'FAIL' or (status == 'NOT EXERCISED' and media in required):
            failed = True
        print(f"\n[{status}] {media}: {s['packets']} packet(s), {len(s['violations'])} with invalid metadata")
        for sample in s['samples']:
            print('   sample', json.dumps(sample, default=str))
        for v in s['violations'][:5]:
            print('   VIOLATION', '; '.join(v['problems']), json.dumps(v['md'], default=str))
        if media == 'chat' and s['packets']:
            unknown = [x.get('userId') for x in s['samples'] if isinstance(x.get('userId'), int)
                       and x['userId'] > 0 and x['userId'] not in known_user_ids]
            if unknown:
                print(f'   note: chat userId(s) {unknown} never seen in audio/transcript')
    print(f"\nResult: {'FAIL — share this output with the RTMS SDK team' if failed else 'PASS'}")
    print('==================================================================\n')
    os._exit(1 if failed else 0)


@rtms.on_webhook_event
def handle(payload):
    event = payload.get('event')
    data = payload.get('payload', {})
    stream_id = data.get('rtms_stream_id')

    if event == 'meeting.rtms_stopped':
        client = clients.pop(stream_id, None)
        if client:
            client.leave()
        if not clients:
            threading.Timer(0.5, report).start()
        return
    if event != 'meeting.rtms_started' or stream_id in clients:
        return

    client = rtms.Client()
    clients[stream_id] = client

    if os.getenv('RTMS_LIVE_TRANSPORT') == 'srt':
        client.set_transport_protocol(rtms.TransportProtocol.SRT)
    if os.getenv('RTMS_LIVE_FORMAT') == 'protobuf':
        client.set_message_format(rtms.MessageFormat.PROTOBUF)
    if os.getenv('RTMS_LIVE_ALE') == 'true':
        client.set_application_layer_encryption(True)

    client.on_audio_data(lambda b, size, ts, md: record('audio', md, size))
    client.on_video_data(lambda b, size, ts, md: record('video', md, size))
    client.on_deskshare_data(lambda b, size, ts, md: record('deskshare', md, size))
    client.on_transcript_data(lambda b, size, ts, md: record('transcript', md, size))

    def on_chat(b, size, ts, md):
        record('chat', md, size)
        print(f"[chat] {b[:200].decode('utf-8', errors='replace')}")

    client.on_chat_data(on_chat)
    if not rtms.SDK_FEATURES['CHAT']:
        print('chat is not supported on this platform; chat will be reported as NOT EXERCISED')
    client.on_active_speaker_event(lambda ts, uid, name: uid > 0 and known_user_ids.add(uid))
    client.on_participant_event(lambda e, ts, ps: [known_user_ids.add(p['user_id']) for p in ps if p.get('user_id')])

    client.join(data)
    print(f'Joined stream {stream_id}. Speak, enable video, share screen and send a chat message, then stop RTMS.')


if __name__ == '__main__':
    signal.signal(signal.SIGINT, report)
    duration = os.getenv('RTMS_LIVE_DURATION')
    if duration:
        threading.Timer(float(duration), report).start()
    rtms.run()
