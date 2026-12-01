# Python API Reference

Complete API reference and examples for the `rtms` Python package.

**Requirements:** Python >= 3.11

For product-specific webhook events and payload fields, see the [product guides](../README.md#supported-products).

## Installation

```bash
pip install rtms
```

## Webhook Integration

The `@rtms.on_webhook_event` decorator sets up an HTTP server that receives Zoom webhook deliveries. The SDK starts polling for RTMS events automatically after `join()` succeeds.

```python
import rtms

@rtms.on_webhook_event
def handle_webhook(payload):
    if 'rtms_started' not in payload.get('event', ''):
        return

    client = rtms.Client()

    @client.on_transcript_data
    def on_transcript(data, size, timestamp, metadata):
        print(f'[{timestamp}] {metadata.userName}: {data.decode()}')

    client.join(payload['payload'])

rtms.run()  # blocks; Ctrl-C to stop
```

Set `ZM_RTMS_WEBHOOK_SECRET` before running this (and every other `on_webhook_event` example in this guide). The built-in server then checks each request's signature before your callback runs. See [Webhook Validation](#webhook-validation).

For the specific event names for your product, see the [product guides](../README.md#supported-products).

## Webhook Validation

> **⚠️ Required for production.** Zoom signs every webhook with your app's **Secret Token**. Without verification, anyone who can reach your endpoint can send forged events, including `rtms_started` payloads that point the SDK at a server they control.

### Built-in verification (recommended)

Set `ZM_RTMS_WEBHOOK_SECRET` to your app's **Webhook Secret Token**. In the Marketplace, open your app and go to **Features → Access → Secret Token**. This is a different value from `ZM_RTMS_SECRET`, which is the OAuth client secret used to sign `join()` requests.

```bash
export ZM_RTMS_WEBHOOK_SECRET=your_webhook_secret_token
```

```python
import rtms

@rtms.on_webhook_event          # signature verified before this runs
def handle_webhook(payload):
    if 'rtms_started' in payload.get('event', ''):
        client = rtms.Client()
        client.on_transcript_data(
            lambda data, size, ts, meta: print(f'{meta.userName}: {data.decode()}')
        )
        client.join(payload['payload'])

rtms.run()
```

When a secret is configured, the built-in server (`rtms.on_webhook_event`, `client.on_webhook_event`) and the framework helpers (`rtms.webhook_handler`, `rtms.webhook_handler_async`) do the following:

- Verify `x-zm-signature`, an HMAC-SHA256 of `v0:{x-zm-request-timestamp}:{raw body}` with a `v0=` prefix, using a constant-time comparison. Requests that fail get **401**.
- Reject timestamps more than **300 seconds** from the current time, which blocks replayed requests. Change the window with `tolerance_seconds` on `webhook_handler` and `webhook_handler_async`.
- Answer Zoom's `endpoint.url_validation` challenge automatically with `{plainToken, encryptedToken}`. Your callback is **not** called for that event.

You can also pass the secret explicitly, for example after loading it from a secrets manager. Pass `verify=True` to fail at startup when no secret is available:

```python
@rtms.on_webhook_event(secret=load_secret_token(), verify=True)   # load_secret_token() is your own code
def handle_webhook(payload):
    ...
```

If no secret is configured, the server behaves as in v1.1 (no verification) and logs one warning: `Webhook signature verification is DISABLED…`. Verification will be on by default in 2.0.

### Manual verification in a raw callback

Use a raw callback `(payload, request, response)` when you need your own verification logic, such as accepting both the old and the new Secret Token during a rotation. `request.raw_body` holds the exact bytes Zoom signed:

```python
import os
import rtms

# Deliberately NOT ZM_RTMS_WEBHOOK_SECRET: with that set, the built-in server
# verifies before this callback runs, which makes this code redundant.
SECRETS = [s for s in (os.environ.get('ZOOM_SECRET_TOKEN'),
                       os.environ.get('ZOOM_SECRET_TOKEN_PREVIOUS')) if s]

def matching_secret(request):
    timestamp = request.headers.get('x-zm-request-timestamp')
    signature = request.headers.get('x-zm-signature')
    for secret in SECRETS:
        if rtms.verify_webhook_signature(request.raw_body, timestamp, signature, secret=secret):
            return secret
    return None

@rtms.on_webhook_event
def handle_webhook(payload, request, response):
    secret = matching_secret(request)
    if secret is None:
        response.set_status(401)
        response.send({'error': 'Unauthorized'})
        return

    # Answer the challenge only AFTER the signature check. Answering unverified
    # challenges would let anyone obtain valid signatures from your endpoint.
    if payload.get('event') == 'endpoint.url_validation':
        try:
            response.send(rtms.webhook_validation_response(
                (payload.get('payload') or {}).get('plainToken'), secret=secret))
        except ValueError:                       # malformed plainToken
            response.set_status(400)
            response.send({'error': 'Invalid validation request'})
        return

    response.send({'status': 'ok'})

    if 'rtms_started' in payload.get('event', ''):
        client = rtms.Client()
        client.on_transcript_data(
            lambda data, size, ts, meta: print(f'{meta.userName}: {data.decode()}')
        )
        client.join(payload['payload'])

rtms.run()
```

Because no secret is configured on the server itself, it still logs the "verification is DISABLED" warning at startup. In this setup the warning is expected.

- `rtms.verify_webhook_signature(payload, timestamp, signature, secret=None, tolerance_seconds=300)` returns `True` or `False`. It enforces the same 300 s replay window and raises `ValueError` when there is no secret: either pass one or set `ZM_RTMS_WEBHOOK_SECRET`.
- `rtms.webhook_validation_response(plain_token, secret=None)` returns `{'plainToken': ..., 'encryptedToken': ...}`. It raises `ValueError` for tokens that don't match `^[A-Za-z0-9._~-]{8,128}$`.
- camelCase aliases are `rtms.verifyWebhookSignature` and `rtms.webhookValidationResponse`.

**Why raw bytes:** Zoom computes the HMAC over the exact body it sent. Parsing the body and serializing it again only works when your output matches those bytes exactly. If you only have the parsed `dict`, `verify_webhook_signature(payload_dict, ...)` serializes it with `json.dumps(payload, separators=(",", ":"), ensure_ascii=False)`, the same compact form JavaScript's `JSON.stringify` produces. That works for typical payloads, but numbers do not always round-trip. A body containing `1.0`, `1.50` or `1e3` can be serialized differently, and the signature check then fails. `str(payload)` never works, because it hashes Python's `dict` repr. Use `request.raw_body` in raw callbacks, or the request's raw body in your framework (see [Using Your Own Web Framework](#using-your-own-web-framework)).

### Troubleshooting signature failures

With built-in verification, each rejected request logs one warning that names the reason. (`rtms.verify_webhook_signature` in your own code logs nothing unless `ZM_RTMS_DEBUG_SIGNATURES=true`.) The reasons are:

- `missing-headers`: the request had no `x-zm-signature` or `x-zm-request-timestamp` header.
- `stale-timestamp`: the timestamp is outside the replay window. Check the server clock.
- `mismatch`: the signature doesn't match. Usually the wrong secret is set (for example, the OAuth client secret instead of the Secret Token), or a proxy changed the body.

For more detail, set `ZM_RTMS_DEBUG_SIGNATURES=true`. Each failure then logs:

- the first 12 hex characters of the received and computed signatures (`received`, `computed_prefix`, plus `prefixes_match`), never the full HMAC
- the timestamp, the current time and the clock skew
- the body length and the first and last 100 characters of the body
- the secret's length and a fingerprint (`sha256(secret)[:8]`); the secret itself is never logged

To confirm you deployed the right secret, compare that fingerprint with one you compute yourself:

```bash
python3 -c "import hashlib, os; print(hashlib.sha256(os.environ['ZM_RTMS_WEBHOOK_SECRET'].encode()).hexdigest()[:8])"
```

> **⚠️ PII warning:** with `ZM_RTMS_DEBUG_SIGNATURES=true`, parts of webhook bodies go to your logs, including meeting ids, names and emails. Turn it on only while debugging, and turn it off afterwards.

## Using Your Own Web Framework

If your app already runs a web framework (FastAPI, Flask, aiohttp, Django), mount the RTMS webhook on your existing port instead of starting the built-in server. `rtms.webhook_handler(callback, *, secret=None, verify=None, tolerance_seconds=300)` returns a function you call with `(body, headers)`:

- **body**: the raw request body (`bytes` or `str`, preferred), or the parsed `dict`
- **headers**: any mapping of request headers

The function parses the payload, verifies the signature with `ZM_RTMS_WEBHOOK_SECRET` (or `secret=`), answers `endpoint.url_validation`, and calls `callback(payload)` for every other event. It returns a `WebhookResult` that you translate into your framework's response.

### FastAPI

```python
import asyncio
from contextlib import asynccontextmanager

import rtms
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

def on_event(payload):
    if 'rtms_started' not in payload.get('event', ''):
        return
    client = rtms.Client()
    client.on_transcript_data(lambda d, s, t, m: print(m.userName, d.decode()))
    client.join(payload['payload'])

handler = rtms.webhook_handler(on_event, verify=True)   # raises at startup if no secret

@asynccontextmanager
async def lifespan(app):
    poller = asyncio.create_task(rtms.run_async())     # polls clients on the app's event loop
    yield
    rtms.stop()
    await poller

app = FastAPI(lifespan=lifespan)

@app.post('/zoom/webhook')
async def zoom_webhook(request: Request):
    result = handler(await request.body(), request.headers)   # raw bytes, not request.json()
    return JSONResponse(result.body, status_code=result.status)
```

### Flask

```python
import rtms
from flask import Flask, request

app = Flask(__name__)
loop = rtms.EventLoop(name='rtms').start()   # polls clients on a background thread

def on_event(payload):
    if 'rtms_started' not in payload.get('event', ''):
        return
    client = rtms.Client()
    client.on_transcript_data(lambda d, s, t, m: print(m.userName, d.decode()))
    loop.add(client)
    client.join(payload['payload'])

handler = rtms.webhook_handler(on_event, verify=True)

@app.post('/zoom/webhook')
def zoom_webhook():
    result = handler(request.get_data(), request.headers)   # raw bytes
    return result.body, result.status, result.headers
```

### aiohttp (async callbacks)

`rtms.webhook_handler_async(...)` takes the same arguments. Its handler is a coroutine and awaits coroutine callbacks:

```python
import rtms
from aiohttp import web

async def on_event(payload):
    if 'rtms_started' in payload.get('event', ''):
        client = rtms.Client()
        client.on_transcript_data(lambda d, s, t, m: print(m.userName, d.decode()))
        client.join(payload['payload'])

handler = rtms.webhook_handler_async(on_event, verify=True)

async def zoom_webhook(request):
    result = await handler(await request.read(), request.headers)
    return web.json_response(result.body, status=result.status)
```

[asyncio Integration](#asyncio-integration) shows this handler in a complete app with `rtms.run_async()`.

### `WebhookResult`

| Field | Description |
|---|---|
| `status` | HTTP status to return: `200`, or `400` (invalid JSON, a non-object body, a missing `event` or a malformed `url_validation` `plainToken`), `401` (signature failed), `500` (your callback raised; the error message is not echoed back) |
| `body` | `dict` to send as JSON: `{'status': 'ok'}`, the `{plainToken, encryptedToken}` answer, or `{'error': ...}` |
| `headers` | `{'Content-Type': 'application/json'}` |
| `payload` | The parsed webhook payload, or `None` when the request was rejected |
| `json()` | `body` serialized as a JSON string |

The callback runs before the response is returned, so keep it fast. `client.join()` returns immediately because the connection happens on the event loop thread. For heavy work, enqueue the payload instead (see [Queue-Based Ingest](#layer-5--queue-based-ingest-multi-process)).

### Health checks on the built-in server

The built-in server from `rtms.on_webhook_event` answers load-balancer and Kubernetes probes on the webhook path:

| Request | Response |
|---|---|
| `GET` or `HEAD` on the webhook path | `200 {"status": "ok"}` (v1.1 returned `501`) |
| `PUT`, `DELETE` or `PATCH` on the webhook path | `405` with an `Allow: GET, HEAD, POST` header |
| Any other path | `404` |
| `POST` without a `Content-Length` header | `411` |
| `POST` with a body larger than 1 MiB | `413` |

The path is matched without its query string. Each connection has a 10 s socket timeout.

## Handling Webhook Values Safely

> **⚠️ Security:** These webhook and metadata values are untrusted input. Never put them in a shell command, and never use them directly in a file path:
>
> - `rtms_stream_id`, `meeting_uuid`, `engagement_id`
> - user ids, `userName`, `channelId`
>
> Pass arguments as a list to `subprocess.run` without `shell=True`, and run identifiers through an allowlist before you use them in file names.

```python
import re
import subprocess
from pathlib import Path

_UNSAFE = re.compile(r'[^A-Za-z0-9._-]')

def safe_name(value, max_len=64):
    """Allowlist sanitizer for ids/names used in file names."""
    return _UNSAFE.sub('_', str(value)).lstrip('.')[:max_len] or 'unknown'

out = Path('recordings') / f'{safe_name(stream_id)}.wav'

# Argument list, no shell=True: the value can't be interpreted by a shell
subprocess.run(
    ['ffmpeg', '-y', '-f', 's16le', '-ar', '16000', '-ac', '1', '-i', 'pipe:0', str(out)],
    input=pcm_bytes, check=True,
)
```

Don't build a command string such as `f"ffmpeg ... {user_name}.wav"`, and don't use `os.system()`. Verify webhook signatures before acting on any event.

The join is also rejected when an identifier is empty, not a string, or contains control characters. This check runs when the event loop processes the join, so `join()` itself still returns and the error is logged by the loop. At the same point a warning is logged, without failing the join, when `server_urls` isn't a `wss://` URL on `*.zoom.us` or `*.zoomgov.com`. To silence that warning for proxies or test servers, set `ZM_RTMS_ALLOW_ANY_SERVER_URL=true`.

## Context Manager

Use `with rtms.Client() as client:` to ensure `leave()` is always called — even if an exception occurs. Add the client to a loop **before** `join()`: a `join()` made while no loop is running starts its own background loop, so a later `rtms.run(stop_on_empty=True)` would find no clients and return at once.

```python
import rtms

with rtms.Client() as client:
    loop = rtms.EventLoop()
    loop.add(client)               # before join(), so the join runs on this loop
    client.on_audio_data(lambda data, size, ts, meta: process(data))
    client.join(
        meeting_uuid=...,
        rtms_stream_id=...,
        server_urls=...
    )
    loop.run(stop_on_empty=True)   # returns once the session ends
# client.leave() called automatically on exit
```

## Media Callbacks

All callbacks receive a `metadata` object with `userId` and `userName`:

```python
# Transcript — text data with speaker info
@client.on_transcript_data
def on_transcript(data, size, timestamp, metadata):
    print(f'[{timestamp}] {metadata.userName}: {data.decode()}')

# Audio — raw PCM / Opus frames
@client.on_audio_data
def on_audio(data, size, timestamp, metadata):
    print(f'Audio: {len(data)}B from {metadata.userName}')

# Video — H.264 / raw frames
@client.on_video_data
def on_video(data, size, timestamp, metadata):
    print(f'Video: {size}B from {metadata.userName}')

# Desktop share
@client.on_deskshare_data
def on_deskshare(data, size, timestamp, metadata):
    print(f'Deskshare: {size}B from {metadata.userName}')
```

Other `Metadata` fields:

- `channelId`: the Zoom Contact Center channel. It is `""` when not provided; see [ZCC](#zcc-identify-speakers-with-channelid).
- `startTs` and `endTs`: for transcripts, the start and end of the utterance.
- `aiInterpreter`: includes `voiceCloneConsent`, and `targets[i].userIds` on each target.
- snake_case aliases: `user_name`, `user_id`, `channel_id`, `start_ts`, `end_ts`, `ai_interpreter`.

> **Speaker identification with mixed audio:** When you switch audio to `AUDIO_MIXED_STREAM` (the default is `AUDIO_MULTI_STREAMS`), audio metadata does not identify the current speaker. Use `on_active_speaker_event` to track who is speaking:
>
> ```python
> @client.on_active_speaker_event
> def on_speaker(timestamp, user_id, user_name):
>     print(f'Active speaker: {user_name} ({user_id})')
> ```

## Media Configuration

By default each stream type uses sensible settings (OPUS audio at 48 kHz, H.264 video at HD/30 fps). Call the relevant `set_*_params` method before `join()` to override any field — unspecified fields keep their defaults.

### Video

```python
# Switch from the default composite active-speaker stream to per-participant streams
params = rtms.VideoParams()
params.data_opt = rtms.DataOption.VIDEO_SINGLE_INDIVIDUAL_STREAM
client.set_video_params(params)

# Full control — set only the fields you want to change
params = rtms.VideoParams()
params.codec      = rtms.VideoCodec.H264
params.resolution = rtms.VideoResolution.HD
params.fps        = 30
params.data_opt   = rtms.DataOption.VIDEO_SINGLE_ACTIVE_STREAM
client.set_video_params(params)
```

`VideoCodec` constants: `H264`, `JPG`, `PNG`. `VideoResolution` constants: `SD`, `HD`, `FHD`, `QHD`. `DataOption` video constants: `VIDEO_SINGLE_ACTIVE_STREAM` (default composite), `VIDEO_SINGLE_INDIVIDUAL_STREAM` (per-participant), `VIDEO_MIXED_GALLERY_VIEW`.

### Audio

```python
# Receive a single mixed stream instead of the default per-participant streams
params = rtms.AudioParams()
params.data_opt = rtms.DataOption.AUDIO_MIXED_STREAM
client.set_audio_params(params)
```

`AudioSampleRate` constants: `SR_8K`, `SR_16K`, `SR_32K`, `SR_48K` (default). `AudioChannel` constants: `MONO`, `STEREO` (default). `DataOption` audio constants: `AUDIO_MULTI_STREAMS` (default, per-participant), `AUDIO_MIXED_STREAM`.

### Desktop Share

```python
params = rtms.DeskshareParams()
params.codec      = rtms.VideoCodec.H264
params.resolution = rtms.VideoResolution.FHD
params.fps        = 5
client.set_deskshare_params(params)
```

Uses the same `codec`, `resolution`, and `fps` fields as video. `data_opt` is accepted for symmetry with `VideoParams` but ignored, because deskshare has no data option.

### Transcript Language

By default the SDK auto-detects the spoken language before enabling transcription (~30 seconds). Providing a language hint lets transcription begin immediately:

```python
# Hint the source language — skips auto-detect, transcription starts immediately
params = rtms.TranscriptParams()
params.src_language = rtms.TranscriptLanguage.ENGLISH
client.set_transcript_params(params)
```

`TranscriptLanguage` constants: `ENGLISH`, `SPANISH`, `JAPANESE`, `CHINESE_SIMPLIFIED`, and many more. To use auto-detection, omit `set_transcript_params` or set `src_language = rtms.TranscriptLanguage.NONE`.

## Connection Options (SRT, Protobuf, Encryption)

Three connection options are available, all off by default:

- **SRT transport**: Linux only (RTMS SDK 2026-11).
- **Protobuf message format**: Linux only (RTMS SDK 2026-11).
- **Application-layer encryption of media payloads**: works on Linux and macOS.

Call these methods **before** `join()`. They return `None` and raise `RTMSException` (defined in the native module as `rtms._rtms.RTMSException`; it is not re-exported as `rtms.RTMSException`) for invalid values, unsupported features, or calls after `join()` (`... must be called before join()`).

```python
import rtms

client = rtms.Client()

if rtms.SDK_FEATURES['SRT']:
    client.set_transport_protocol(rtms.TransportProtocol.SRT)       # default: WEBSOCKET
if rtms.SDK_FEATURES['PROTOBUF']:
    client.set_message_format(rtms.MessageFormat.PROTOBUF)          # default: JSON
client.set_application_layer_encryption(True)                       # default: off

client.join(payload['payload'])
```

- `TransportProtocol` values: `WEBSOCKET` (1, default) and `SRT` (5). These are the only values the SDK accepts.
- `MessageFormat` values: `JSON` (1, default) and `PROTOBUF` (2).
- **SRT cannot be combined with `set_proxy()`.** Either call order raises `SRT transport cannot be combined with a proxy`.
- **Protobuf is new and experimental.** It changes the format between the SDK and the server. The event JSON passed to `on_event_ex` is still JSON. Test it before you use it in production.
- **macOS** builds still use RTMS SDK 1.0.4. There, SRT and Protobuf raise `<feature> is not supported by the RTMS SDK on this platform (darwin-arm64)`.
- camelCase aliases: `setTransportProtocol`, `setMessageFormat`, `setApplicationLayerEncryption`.

Check capabilities at runtime with `rtms.SDK_PLATFORM` (`'linux-x64'` or `'darwin-arm64'`) and `rtms.SDK_FEATURES`. `SDK_FEATURES` is a dict of `0`/`1` flags with the keys `SET_OPTION`, `SRT`, `PROTOBUF`, `CHAT` and `CHANNEL_ID`.

## Individual Video Streams

By default you receive a single composite stream of the active speaker. To receive per-participant video, first configure `VIDEO_SINGLE_INDIVIDUAL_STREAM`, then subscribe per participant as they join:

```python
# Must be called before join() — switches from composite to per-participant streams
params = rtms.VideoParams()
params.data_opt = rtms.DataOption.VIDEO_SINGLE_INDIVIDUAL_STREAM
client.set_video_params(params)

# Subscribe when a participant joins, unsubscribe when they leave
@client.on_user_update
def on_user(op, participant):
    if op == rtms.USER_JOIN and participant.id:
        client.subscribe_video(participant.id, True)
    if op == rtms.USER_LEAVE and participant.id:
        client.subscribe_video(participant.id, False)

# Fires when a participant's video turns on or off
@client.on_participant_video
def on_participant_video(user_ids, is_on):
    print(f'Video {"on" if is_on else "off"} for users: {user_ids}')

# Fires with the subscription result for each subscribe_video() call
@client.on_video_subscribed
def on_video_subscribed(user_id, status, error):
    print(f'subscribe_video({user_id}): status={status}' + (f' error={error}' if error else ''))

@client.on_video_data
def on_video(data, size, timestamp, metadata):
    print(f'Video: {size}B from {metadata.userName}')
```

## Meeting Chat

Meeting chat is available on **Linux (RTMS SDK 2026-11)**. Registering `on_chat_data` turns chat delivery on. Like the other data callbacks, it returns `None`, works as a decorator, and supports executors and `async def` callbacks.

```python
client = rtms.Client()

if rtms.SDK_FEATURES['CHAT']:
    @client.on_chat_data
    def on_chat(data, size, timestamp, metadata):
        print(f'[{timestamp}] chat: {data.decode("utf-8", errors="replace")}')
else:
    print(f'Meeting chat is not supported on {rtms.SDK_PLATFORM}')

client.join(payload['payload'])
```

- `data` holds the chat content as `bytes`, as delivered by the SDK.
- **Don't rely on `metadata.userName` or `metadata.userId` for chat yet.** The Zoom SDK team reports that chat metadata is currently empty or unreliable.
- After `join()`, call `client.enable_chat(False)` to stop chat delivery and `client.enable_chat(True)` to resume it. The camelCase aliases are `onChatData` and `enableChat`.
- On **macOS** (`SDK_FEATURES['CHAT'] == 0`), registering the callback logs a warning and the callback never fires.
- Private chat group events are separate from chat data. Subscribe to them with `subscribe_event` and read them in `on_event_ex`. They are `EventType.CHAT_GROUP_CREATE`, `CHAT_GROUP_DELETE`, `CHAT_GROUP_MEMBERS_ADD`, `CHAT_GROUP_MEMBERS_DELETE` and `CHAT_GROUP_MEMBER_STATUS_UPDATE`, also available as flat `EVENT_CHAT_GROUP_*` constants.

## ZCC: identify speakers with channelId

Zoom Contact Center audio and transcripts carry **no user id or name**, and `metadata.userName` is `""`. On **Linux (RTMS SDK 2026-11)**, use `metadata.channelId` to tell the speakers apart:

```python
@client.on_transcript_data
def on_transcript(data, size, timestamp, metadata):
    channel = metadata.channelId or 'unknown'
    print(f'[{metadata.startTs}-{metadata.endTs}] channel {channel}: {data.decode()}')

@client.on_audio_data
def on_audio(data, size, timestamp, metadata):
    buffers.setdefault(metadata.channelId, bytearray()).extend(data)   # buffers: your own dict
```

On macOS (`rtms.SDK_FEATURES['CHANNEL_ID'] == 0`), `channelId` is always `""`. Treat `channelId` as untrusted input, and sanitize it before using it in a file name (see [Handling Webhook Values Safely](#handling-webhook-values-safely)).

## Event Constants

Event numbers are only unique **within a product**. For example, `8` means `PARTICIPANT_VIDEO_ON` in a meeting and `CONSUMER_ANSWERED` in a Contact Center engagement. v1.2 adds `IntEnum` classes that keep the products apart:

| Constant | Use for |
|---|---|
| `rtms.EventType` (flat `rtms.EVENT_*`) | Meeting, webinar and Video SDK events: `ACTIVE_SPEAKER_CHANGE`, `PARTICIPANT_JOIN`, `PARTICIPANT_LEAVE`, `SHARING_START`, `SHARING_STOP`, `MEDIA_CONNECTION_INTERRUPTED`, `PARTICIPANT_VIDEO_ON`, `PARTICIPANT_VIDEO_OFF`, and `CHAT_GROUP_*` (10–14) |
| `rtms.ZccVoiceEventType` | Contact Center voice events in the V1 numbering: `CONSUMER_ANSWERED` (8) through `QUEUE_WAITING` (34). Includes `CONFERENCE_PARTICIPANT_LEFT` (29), `FLOW_ENTER`/`FLOW_EXIT` (30/31) and `DTMF_STARTED`/`DTMF_ENDED` (32/33) |
| `rtms.EventCode` | Globally unique codes (RTMS SDK 2026-11): common 0–999, meeting 1000–1999 (e.g. `MEETING_ACTIVE_SPEAKER_CHANGE` = 1000), ZCC 2000–2999 (e.g. `ZCC_VOICE_CONFERENCE_PARTICIPANT_LEFT` = 2021), Zoom Phone 3000–3999 (e.g. `ZP_CALL_TRANSFER_COMPLETED` = 3003) |

```python
import json

# Meeting
client.subscribe_event([rtms.EventType.PARTICIPANT_JOIN, rtms.EventType.SHARING_START])

# Contact Center
client.subscribe_event([rtms.ZccVoiceEventType.USER_HOLD, rtms.ZccVoiceEventType.USER_UNHOLD])

@client.on_event_ex
def on_event(raw):
    event = json.loads(raw)
    if event.get('event_type') == rtms.ZccVoiceEventType.USER_HOLD:
        print('Agent put the customer on hold')
```

**Deprecated:** the ZCC entries in `EventType` and the matching flat constants are deprecated:

- `EventType.CONSUMER_ANSWERED`, `CONSUMER_END`, `USER_ANSWERED`, `USER_END`, `USER_HOLD` and `USER_UNHOLD`
- `EVENT_CONSUMER_*` and `EVENT_USER_*`

They still work, with unchanged values, but they overlap meeting values. Use the same-named `ZccVoiceEventType` members instead, or `EventCode`. They will be removed in 2.0.

Because these are `IntEnum`s, overlapping values become aliases. `rtms.EventType.CONSUMER_ANSWERED is rtms.EventType.PARTICIPANT_VIDEO_ON` is `True`, and `rtms.EventType.CHAT_GROUP_CREATE.name` returns `'USER_ANSWERED'`. Compare numbers within the right product's enum, and don't rely on `.name` to decide what an event means.

## Diagnosing Event Subscriptions

You can subscribe before `join()`, either with `subscribe_event` or through the typed helpers: `on_active_speaker_event`, `on_participant_event`, `on_sharing_event` and `on_media_connection_interrupted`. Those subscriptions are queued and sent once the join is confirmed, before your `on_join_confirm` callback runs. Three methods show their state:

```python
client = rtms.Client()

@client.on_active_speaker_event
def on_speaker(timestamp, user_id, user_name):
    print(f'Active speaker: {user_name}')

print(client.get_pending_events())        # [2]: queued until join is confirmed

@client.on_join_confirm
def on_join(reason):
    print('subscribed:', client.get_subscribed_events())     # accepted by the SDK
    print('failed:',     client.get_failed_subscriptions())  # rejected when the queue was flushed

client.join(payload['payload'])
```

- **Bug fix (v1.2):** in v1.1, Python silently dropped every subscription made before `join()`, including the automatic ones from the `on_*_event` helpers. They are now replayed.
- If the SDK rejects a queued subscription, the rejection is logged at `WARN` and the event is added to `get_failed_subscriptions()`. After the join is confirmed, a rejected `subscribe_event` call raises `RTMSException`. The `on_*_event` helpers catch that and log a warning instead.
- Negative event ids still get sent, but log a `WARN`.
- Subscribing to `1` (`FIRST_PACKET_TIMESTAMP`) or `7` (`MEDIA_CONNECTION_INTERRUPTED`) logs a debug note, because the SDK may deliver these events without a subscription.
- To see each `subscribe_event` call with the exact ids and SDK return codes, set `ZM_RTMS_LOG_LEVEL=trace`. See [Logging](#logging).
- camelCase aliases: `getSubscribedEvents`, `getPendingEvents`, `getFailedSubscriptions`.

## Reconnection

A media connection can drop mid-session. To reconnect, follow these rules:

- Create a **new `Client` for each attempt**. Don't call `join()` again on a client that has left.
- Keep the latest webhook payload for each `rtms_stream_id`. The join signature is deterministic, so you can rejoin with the stored payload.

```python
import threading
import rtms

MAX_ATTEMPTS = 5
streams = {}              # rtms_stream_id -> {'payload', 'client', 'attempt', 'retrying'}
lock = threading.Lock()

def connect(stream_id):
    with lock:
        state = streams.get(stream_id)
        if state is None:                 # stream stopped meanwhile
            return
        state['retrying'] = False
        old, client = state.get('client'), rtms.Client()
        state['client'] = client
    if old is not None:
        old.leave()

    @client.on_join_confirm
    def on_join(reason):
        if reason == rtms.RTMS_SDK_OK:
            state['attempt'] = 0

    @client.on_media_connection_interrupted
    def on_interrupted(timestamp):
        schedule_reconnect(stream_id)

    @client.on_transcript_data
    def on_transcript(data, size, timestamp, metadata):
        print(f'{metadata.userName}: {data.decode()}')

    client.join(state['payload'])

def schedule_reconnect(stream_id):
    with lock:
        state = streams.get(stream_id)
        if state is None or state['retrying'] or state['attempt'] >= MAX_ATTEMPTS:
            return
        delay = min(3 * 2 ** state['attempt'], 30)    # 3s, 6s, 12s, 24s, 30s
        state['attempt'] += 1
        state['retrying'] = True
    threading.Timer(delay, connect, args=(stream_id,)).start()

@rtms.on_webhook_event                                # verified via ZM_RTMS_WEBHOOK_SECRET
def handle(payload):
    event = payload.get('event', '')
    body = payload.get('payload', {})
    stream_id = body.get('rtms_stream_id')
    if not stream_id:
        return

    if 'rtms_started' in event:
        # A new rtms_started for a known stream carries new server_urls: replace the client
        with lock:
            streams.setdefault(stream_id, {'attempt': 0, 'retrying': False})['payload'] = body
        connect(stream_id)
    elif 'rtms_interrupted' in event:
        schedule_reconnect(stream_id)
    elif 'rtms_stopped' in event:
        with lock:
            state = streams.pop(stream_id, None)
        if state and state.get('client'):
            state['client'].leave()

rtms.run()
```

The example handles three cases:

1. **A new `rtms_started` arrives for a known `rtms_stream_id`.** It carries new `server_urls`. Store the new payload, leave the old client, and join with a new one.
2. **An `rtms_interrupted` webhook arrives** (for example, `meeting.rtms_interrupted`). Reconnect with the stored payload.
3. **`on_media_connection_interrupted` fires.** Back off for `3s · 2^n`, capped at 30 s, for at most 5 attempts.

`join()` and `leave()` are safe to call from any thread, including timer threads. With `rtms.run()` active, the join is routed to the event loop thread.

## asyncio Integration

`run_async()` is a drop-in replacement for `run()` that uses `asyncio.sleep()` between polls, so it composes naturally with aiohttp, FastAPI, asyncpg, and any other async framework on a shared event loop:

```python
import asyncio
import rtms
from aiohttp import web

async def on_event(payload):
    if 'rtms_started' in payload.get('event', ''):
        client = rtms.Client()
        client.on_transcript_data(
            lambda d, s, t, m: print(m.userName, d.decode())
        )
        client.join(payload['payload'])

# Verifies x-zm-signature with ZM_RTMS_WEBHOOK_SECRET and answers url_validation
handler = rtms.webhook_handler_async(on_event, verify=True)

async def webhook(request):
    result = await handler(await request.read(), request.headers)
    return web.json_response(result.body, status=result.status)

async def main():
    app = web.Application()
    app.router.add_post('/webhook', webhook)
    runner = web.AppRunner(app)
    await runner.setup()
    await web.TCPSite(runner, port=8080).start()
    await rtms.run_async()   # yields control between polls — never blocks

asyncio.run(main())
```

Async callbacks are detected automatically and scheduled on the event loop that was running when you **registered** them:

```python
async def save_audio(data, size, timestamp, metadata):
    await db.insert('audio', data)   # fully non-blocking

async def on_event(payload):         # runs on the asyncio loop (webhook_handler_async)
    if 'rtms_started' not in payload.get('event', ''):
        return
    client = rtms.Client()
    client.on_audio_data(save_audio) # coroutine detected, scheduled on this loop
    client.join(payload['payload'])
```

Register `async def` callbacks from code that runs on your event loop, such as an async webhook handler. If you register one from another thread, for example inside an `@rtms.on_webhook_event` callback (which runs on the built-in server's thread), there is no loop to capture. Each call then runs through `asyncio.run()` on the polling thread, and is silently dropped when that thread is already running an event loop, as it is under `run_async()`.

## Executor-Based Callback Dispatch

For CPU-bound or I/O-heavy callbacks that should not block the poll loop, pass a `concurrent.futures.Executor`:

```python
from concurrent.futures import ThreadPoolExecutor
import rtms

# Per-client executor
client = rtms.Client(executor=ThreadPoolExecutor(max_workers=8))
client.on_audio_data(run_asr_model)          # dispatched to thread pool
client.on_transcript_data(write_to_database) # dispatched to thread pool

# Global default for all clients in the event loop
rtms.run(executor=ThreadPoolExecutor(max_workers=32))
```

Callbacks without an executor continue to run inline — identical to v1.0 behavior.

## Explicit Event Loops

By default, `rtms.run()` and `rtms.run_async()` manage a single implicit event loop. For more control — multiple threads, custom routing, or independent loop lifecycles — use `EventLoop` and `EventLoopPool` directly.

### EventLoop

An `EventLoop` owns a set of clients and drives their poll cycles on a single thread. Clients added to a loop have their C SDK handle allocated on that loop's thread, satisfying the SDK's thread-affinity requirement.

```python
import rtms

loop = rtms.EventLoop(poll_interval=0.01, name='my-loop')

@rtms.on_webhook_event
def handle(payload):
    if 'rtms_started' not in payload.get('event', ''):
        return
    client = rtms.Client()

    @client.on_transcript_data
    def _(data, size, timestamp, metadata):
        print(f'{metadata.userName}: {data.decode()}')

    loop.add(client)           # assigns client to this loop's thread
    client.join(payload['payload'])

loop.run()                     # blocks current thread
```

`EventLoop` methods:

| Method | Description |
|---|---|
| `add(client)` | Assign a client to this loop. Must be called before `join()`. |
| `run(stop_on_empty=False)` | Block the current thread, polling all clients. |
| `run_async(stop_on_empty=False)` | Async equivalent — `await` between poll cycles. |
| `start()` | Run in a background daemon thread. Returns `self` for chaining. |
| `stop()` | Signal the loop to stop after the current poll cycle. |
| `join(timeout=None)` | Wait for the background thread to finish (after `start()`). |
| `client_count` | Property — number of clients on this loop. |

A loop stops polling a client automatically once the SDK reports that the client left, right after your `on_leave` callback returns.

### EventLoopPool

An `EventLoopPool` manages N `EventLoop` threads and routes each new client to a loop automatically:

```python
from concurrent.futures import ThreadPoolExecutor
import rtms

pool = rtms.EventLoopPool(threads=4, strategy='least_loaded')
executor = ThreadPoolExecutor(max_workers=32)

@rtms.on_webhook_event
def handle(payload):
    if 'rtms_started' not in payload.get('event', ''):
        return
    client = rtms.Client(executor=executor)

    @client.on_audio_data
    def _(data, size, timestamp, metadata):
        process_audio(data)

    pool.add(client)           # routed to the loop with fewest clients
    client.join(payload['payload'])

pool.run()                     # blocks; N-1 loops run as daemon threads
```

Constructor parameters:

| Parameter | Default | Description |
|---|---|---|
| `threads` | 4 | Number of SDK I/O threads |
| `poll_interval` | 0.01 | Seconds between poll cycles per loop |
| `strategy` | `'least_loaded'` | `'least_loaded'` or `'round_robin'` |

`EventLoopPool` methods:

| Method | Description |
|---|---|
| `add(client)` | Route a client to a loop per the strategy. Returns the assigned `EventLoop`. |
| `run(stop_on_empty=False)` | Start N-1 loops as daemon threads, run the last on the current thread. |
| `run_async(stop_on_empty=False)` | Run all loops as concurrent asyncio coroutines. |
| `stop()` | Stop all loops. |
| `client_count` | Property — total clients across all loops. |
| `loops` | Property — the underlying `List[EventLoop]`. |

### Stopping the Event Loop

Call `rtms.stop()` to shut down the default event loop from another thread or coroutine:

```python
import signal
import rtms

signal.signal(signal.SIGTERM, lambda *_: rtms.stop())

rtms.run()  # stops cleanly on SIGTERM
```

For explicit `EventLoop` or `EventLoopPool` instances, call their `.stop()` method directly.

## Scaling Strategy

The Python SDK provides a layered set of primitives for scaling from a single meeting to hundreds of concurrent streams.

### Layer 1 — Single process, inline callbacks (default, zero config)

Appropriate for < ~20 concurrent meetings with lightweight callbacks (logging, forwarding, simple storage).

```python
import rtms

@rtms.on_webhook_event
def handle(payload):
    if payload.get('event') != 'meeting.rtms_started':
        return
    client = rtms.Client()
    client.on_transcript_data(lambda d, s, t, m: print(m.userName, d.decode()))
    client.join(payload['payload'])

rtms.run()
```

- **Event loop**: `rtms.run()` — synchronous, single-threaded
- **Callbacks**: inline, no dispatch overhead
- **GIL**: released during `poll()`, so other Python threads (e.g. the webhook HTTP server) stay responsive

### Layer 2 — Single process, executor dispatch

Appropriate for CPU-bound callbacks (ML inference, audio processing) or I/O callbacks (database writes, S3 uploads) that would otherwise block the poll loop.

```python
from concurrent.futures import ThreadPoolExecutor
import rtms

executor = ThreadPoolExecutor(max_workers=32)

@rtms.on_webhook_event
def handle(payload):
    if payload.get('event') != 'meeting.rtms_started':
        return
    client = rtms.Client(executor=executor)
    client.on_audio_data(run_asr_model)          # dispatched to thread pool
    client.on_transcript_data(write_to_database) # dispatched to thread pool
    client.join(payload['payload'])

rtms.run()
```

- **Event loop**: `rtms.run()` — poll loop stays fast; callbacks run in the pool
- **Thread pool size**: tune `max_workers` to match your callback latency profile
- **Back-pressure**: executor queue depth limits unbounded growth

### Layer 3 — asyncio native

Appropriate when the rest of your stack is already async (aiohttp, FastAPI, asyncpg). Callbacks declared as `async def` are auto-scheduled on the running event loop.

```python
import asyncio
import rtms
from aiohttp import web

async def on_transcript(data, size, timestamp, metadata):
    await db.execute('INSERT INTO transcripts VALUES ($1, $2)', metadata.userId, data)

async def on_event(payload):                   # runs on the asyncio loop
    if payload.get('event') != 'meeting.rtms_started':
        return
    client = rtms.Client()
    client.on_transcript_data(on_transcript)   # coroutine auto-detected
    client.join(payload['payload'])

handler = rtms.webhook_handler_async(on_event, verify=True)   # ZM_RTMS_WEBHOOK_SECRET required

async def webhook(request):
    result = await handler(await request.read(), request.headers)
    return web.json_response(result.body, status=result.status)

async def main():
    app = web.Application()
    app.router.add_post('/webhook', webhook)
    runner = web.AppRunner(app)
    await runner.setup()
    await web.TCPSite(runner, port=8080).start()
    await rtms.run_async()

asyncio.run(main())
```

- **Event loop**: `rtms.run_async()` — `await asyncio.sleep()` between polls, never blocks
- **Coroutine dispatch**: `asyncio.run_coroutine_threadsafe` bridges SDK callbacks to the loop that was running when the callback was registered, so register coroutine callbacks on that loop (here, in the async webhook handler) rather than in an `@rtms.on_webhook_event` callback
- **Composable**: runs alongside any other async service on the same loop

### Layer 4 — Multi-thread (EventLoopPool)

Appropriate for 25–100+ concurrent meetings in a single process. Distributes clients across N SDK I/O threads so no single thread is overwhelmed.

```python
from concurrent.futures import ThreadPoolExecutor
import rtms

pool = rtms.EventLoopPool(threads=4)
executor = ThreadPoolExecutor(max_workers=32)

@rtms.on_webhook_event
def handle(payload):
    if 'rtms_started' not in payload.get('event', ''):
        return
    client = rtms.Client(executor=executor)
    client.on_transcript_data(write_to_database)
    pool.add(client)           # routed to least-loaded loop
    client.join(payload['payload'])

pool.run()
```

- **Thread count**: 1 thread per ~25 clients is a reasonable starting point
- **Routing**: `'least_loaded'` (default) or `'round_robin'`
- **Monitoring**: `pool.client_count` and `loop.client_count` for load visibility
- **Composable**: works with executor dispatch and `run_async()`

### Layer 5 — Queue-based ingest (multi-process)

Use this when a single process can't keep up. The work is split between two kinds of process:

- **Ingest service**: a small web service that verifies each webhook, puts the payload on a queue (Redis, SQS, RabbitMQ, Kafka) and returns quickly. It never joins a meeting.
- **Workers**: processes that take payloads off the queue and run the RTMS clients. Workers have **no HTTP server**, so you can scale them independently.

```
Zoom ──► ingest service (verify + enqueue, returns 200 fast)
              │
              ▼
          queue (Redis / SQS / Kafka)
              │
      ┌───────┼────────┐
      ▼       ▼        ▼
  worker 0  worker 1  worker 2   (rtms.Client() + join(payload) + EventLoopPool)
```

```python
# ingest.py: verifies and enqueues only
import json
import redis
import rtms
from flask import Flask, request

app = Flask(__name__)
r = redis.Redis()

def enqueue(payload):
    if 'rtms_started' in payload.get('event', ''):
        r.lpush('rtms:jobs', json.dumps(payload['payload']))

handler = rtms.webhook_handler(enqueue, verify=True)   # ZM_RTMS_WEBHOOK_SECRET required

@app.post('/zoom/webhook')
def zoom_webhook():
    result = handler(request.get_data(), request.headers)
    return result.body, result.status, result.headers
```

```python
# worker.py: one or more processes; no webhook server
import json
import threading
import redis
import rtms

r = redis.Redis()
pool = rtms.EventLoopPool(threads=4)

def start(payload):
    client = rtms.Client()
    client.on_transcript_data(lambda d, s, t, m: print(m.userName, d.decode()))
    pool.add(client)
    client.join(payload)

def consume():
    while True:
        _, raw = r.brpop('rtms:jobs')        # blocks until a job is available
        try:
            start(json.loads(raw))
        except Exception as e:
            rtms.log_error('worker', f'Failed to start stream: {e}')

threading.Thread(target=consume, daemon=True).start()
pool.run()                                    # or rtms.run() for a single loop
```

- **Off-thread clients are safe.** `rtms.Client()` construction is lazy: the C SDK handle is allocated on the event loop's thread when the join runs. Creating clients in the consumer thread is fine.
- **The SDK ends each session itself.** When a stream stops, `on_leave` fires and polling stops, so workers don't need to receive `rtms_stopped`. If you want to stop streams explicitly or reconnect ([Reconnection](#reconnection)), route all of a stream's events to the worker that owns it, for example by hashing `rtms_stream_id` to a per-worker queue.
- **Use a reliable queue in production.** For example, use Redis `BLMOVE` with a processing list, or SQS visibility timeouts. Stop consuming when a worker is at capacity.

### Choosing the Right Layer

| Workload | Recommended Layer |
|---|---|
| Prototyping / light callbacks | Layer 1 — inline |
| CPU-bound (ASR, video) | Layer 2 — executor |
| Async framework (FastAPI, aiohttp) | Layer 3 — run_async |
| 25–100 concurrent meetings | Layer 4 — EventLoopPool |
| Beyond single-process capacity | Layer 5 — queue-based ingest |

All layers use the same `Client` API. You can mix layers — e.g. Layer 3 for the web server, Layer 2 executors for heavy callbacks, and Layer 4 for multi-threaded polling — without any API changes.

## Logging

Configure logging with environment variables or with `rtms.configure_logger(options)`. The level applies to both the Python wrapper and the native C++ core.

```python
import rtms

rtms.configure_logger({
    'level': rtms.LogLevel.DEBUG,   # or 'off', 'error', 'warn', 'info', 'debug', 'trace'
    'format': 'json',               # 'progressive' (default) or 'json'; print backend only
    'enabled': True,
    'backend': 'print',             # 'print' (default) or 'logging'
    'sink': None,                   # callable(record) replaces the backend
})
```

`LogLevel` values are `OFF` (-1), `ERROR`, `WARN`, `INFO` (default), `DEBUG` and `TRACE`. With `ZM_RTMS_LOG_LEVEL=off` or `LogLevel.OFF`, neither the wrapper nor the native core logs anything. The Zoom SDK's own log files on Linux are separate; see [Zoom SDK log files](#zoom-sdk-log-files-linux). Log your own messages with `rtms.log_trace`, `log_debug`, `log_info`, `log_warn` and `log_error`, each called as `(component, message, details=None)`.

### Route to the standard `logging` module

Set `ZM_RTMS_LOG_BACKEND=logging` or pass `'backend': 'logging'` to send records to stdlib loggers named `rtms.<component>`, such as `rtms.webhook`, `rtms.client` and `rtms.events`. TRACE maps to level 5, available as `rtms.TRACE_LOGGING_LEVEL`:

```python
import logging
import rtms

logging.basicConfig(
    level=rtms.TRACE_LOGGING_LEVEL,       # 5: let TRACE records through
    format='%(asctime)s %(levelname)s %(name)s %(message)s',
)
rtms.configure_logger({'backend': 'logging', 'level': 'trace'})

logging.getLogger('rtms.media').setLevel(logging.INFO)   # quieter per component
```

The SDK level filters records first; your `logging` configuration filters them again after that. Each record also carries the extra attributes `rtms_component`, `rtms_stream_id` and `rtms_details`, which you can use in formatters.

### Custom sink (JSON for cloud logging)

A `sink` receives every record as a dict, replacing the backend. The dict has these keys:

| Key | Value |
|---|---|
| `timestamp` | ISO-8601 time in UTC, with milliseconds |
| `level` | numeric level |
| `level_name` | level name, such as `'warn'` |
| `component` | the component that produced the record |
| `message` | the log message |
| `details` | extra detail, or `None` |
| `stream_id` | the RTMS stream id, or `None` |
| `source` | `'python'` or `'native'` |

Exceptions raised inside the sink are swallowed. Pass `'sink': None` to restore the backend.

```python
import json
import sys
import rtms

def json_sink(record):
    sys.stdout.write(json.dumps(record, default=str) + '\n')

rtms.configure_logger({'level': 'info', 'sink': json_sink})
```

For Cloud Logging, CloudWatch or Datadog, prefer a sink over `ZM_RTMS_LOG_FORMAT=json`. The `print` backend has some known differences from Node.js:

- Its timestamps use local time without milliseconds. Node.js uses ISO-8601 UTC.
- It prints `WARN` to stdout and only `ERROR` to stderr. Node.js prints `WARN` to stderr.

### Native core records

Records from the C++ core are forwarded into the same logger. They arrive with `source='native'`, a component such as `core`, `events`, `config`, `media`, `session`, `video` or `callback`, and the RTMS stream id. At `debug` and `trace` they show:

- event subscriptions with their exact ids and SDK return codes
- the join and leave lifecycle
- option values passed to the SDK
- `on_event_ex` payloads
- the first media frame of each type

For crash debugging, set `ZM_RTMS_LOG_SINK=stderr` to write native records straight to stderr as they happen, so the last lines survive a crash.

### Zoom SDK log files (Linux)

The Linux Zoom SDK writes rotating log files to `./logs`, relative to the working directory. When that directory is missing, it prints `failed to open file ... errno = 2`. Set `ZM_RTMS_SDK_LOG_FILES=true` to have the wrapper create `./logs` when it initializes.

These files can total several hundred MB, so mount a volume for them, for example `RUN mkdir -p /app/logs` in a Dockerfile or an `emptyDir` in Kubernetes. The SDK has no API to move or disable these files; we have asked Zoom for one.

## Environment Setup

```bash
python3 -m venv .venv
source .venv/bin/activate      # Windows: .venv\Scripts\activate
pip install python-dotenv rtms
```

Create a `.env` file:

```bash
# Required
ZM_RTMS_CLIENT=your_client_id
ZM_RTMS_SECRET=your_client_secret
ZM_RTMS_WEBHOOK_SECRET=your_webhook_secret_token   # Secret Token: verifies webhooks

# Optional
ZM_RTMS_PORT=8080
ZM_RTMS_PATH=/webhook
ZM_RTMS_LOG_LEVEL=info          # off, error, warn, info, debug, trace
ZM_RTMS_LOG_FORMAT=progressive  # progressive or json
ZM_RTMS_LOG_ENABLED=true
```

| Variable | Default | Description |
|---|---|---|
| `ZM_RTMS_CLIENT` | — | Zoom OAuth Client ID (signs `join()`) |
| `ZM_RTMS_SECRET` | — | Zoom OAuth Client Secret (signs `join()`). **Not** the webhook secret |
| `ZM_RTMS_WEBHOOK_SECRET` | — | Webhook **Secret Token**. Turns on signature verification and automatic `url_validation` answers |
| `ZM_RTMS_PORT` | `8080` | Built-in webhook server port |
| `ZM_RTMS_PATH` | `/` | Built-in webhook server path |
| `ZM_RTMS_CA` | system CA | Path to a CA certificate file |
| `ZM_RTMS_LOG_LEVEL` | `info` | `off`, `error`, `warn`, `info`, `debug` or `trace`. Applies to the native core too |
| `ZM_RTMS_LOG_FORMAT` | `progressive` | `progressive` or `json` (print backend) |
| `ZM_RTMS_LOG_ENABLED` | `true` | Set `false` to turn off SDK logging |
| `ZM_RTMS_LOG_BACKEND` | `print` | `print` or `logging` (stdlib `logging`, loggers `rtms.<component>`) |
| `ZM_RTMS_LOG_SINK` | — | Set `stderr` to write native core records to stderr as they happen (crash debugging) |
| `ZM_RTMS_DEBUG_SIGNATURES` | `false` | Set `true` to log details of signature failures. **Logs can contain PII** |
| `ZM_RTMS_SDK_LOG_FILES` | `false` | Linux: set `true` to create `./logs` for the Zoom SDK's rotating log files |
| `ZM_RTMS_ALLOW_ANY_SERVER_URL` | `false` | Set `true` to silence the warning for `server_urls` outside `wss://*.zoom.us` / `*.zoomgov.com` |

## Related

- [Node.js API Reference](node.md)
- [Full API Reference](https://zoom.github.io/rtms/py/)
