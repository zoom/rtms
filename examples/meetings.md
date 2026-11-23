# Zoom Meetings - RTMS Quick Start

Get started with processing real-time media streams from Zoom Meetings.

## Prerequisites

### Node.js
- Node.js >= 22.0.0 (Node.js 26 LTS recommended)
- Zoom OAuth App with RTMS permissions
- npm or yarn

### Python
- Python >= 3.11 (Python 3.14 or 3.15 recommended)
- Zoom OAuth App with RTMS permissions
- pip

## Installation

### Node.js
```bash
npm install @zoom/rtms
```

### Python
```bash
pip install rtms
```

## Basic Usage

Both quick starts use the built-in webhook server. Set `ZM_RTMS_WEBHOOK_SECRET` to your app's **Webhook Secret Token** (Marketplace → your app → Features → Access → Secret Token; this isn't the OAuth client secret `ZM_RTMS_SECRET`). The server then:

- verifies `x-zm-signature` on every request and rejects forged or stale requests with 401 before your handler runs
- answers Zoom's `endpoint.url_validation` challenge for you, so your handler never sees it
- answers GET/HEAD on the webhook path with `200` for load-balancer and Kubernetes health checks

Without a secret, requests aren't verified and a warning is logged. Verification will be enforced by default in 2.0.

### Node.js - Webhook Integration

```javascript
import rtms from "@zoom/rtms";

if (!process.env.ZM_RTMS_WEBHOOK_SECRET) {
    throw new Error("Set ZM_RTMS_WEBHOOK_SECRET to your app's Secret Token");
}

const clients = new Map();

// Only invoked for requests whose signature was verified
rtms.onWebhookEvent(({ event, payload }) => {
    const streamId = payload?.rtms_stream_id;

    if (event === "meeting.rtms_stopped") {
        clients.get(streamId)?.leave();
        clients.delete(streamId);
        return;
    }

    if (event !== "meeting.rtms_started") return;

    const client = new rtms.Client();
    clients.set(streamId, client);

    client.onJoinConfirm((reason) => {
        console.log(`Joined meeting: ${reason}`);
    });

    client.onAudioData((data, size, timestamp, metadata) => {
        console.log(`Audio from ${metadata.userName}: ${size} bytes`);
    });

    client.join(payload);
});
```

### Python - Webhook Integration

```python
#!/usr/bin/env python3
import os

import rtms
from dotenv import load_dotenv

load_dotenv()

if not os.getenv('ZM_RTMS_WEBHOOK_SECRET'):
    raise SystemExit("Set ZM_RTMS_WEBHOOK_SECRET to your app's Secret Token")

clients = {}

# Only invoked for requests whose signature was verified
@rtms.on_webhook_event
def handle_webhook(webhook):
    event = webhook.get('event')
    payload = webhook.get('payload', {})
    stream_id = payload.get('rtms_stream_id')

    if event == 'meeting.rtms_stopped':
        client = clients.pop(stream_id, None)
        if client:
            client.leave()
        return

    if event != 'meeting.rtms_started':
        return

    client = rtms.Client()
    clients[stream_id] = client

    @client.on_join_confirm
    def on_join(reason):
        print(f'Joined meeting: {reason}')

    @client.on_audio_data
    def on_audio(data, size, timestamp, metadata):
        print(f'Audio from {metadata.userName}: {size} bytes')

    client.join(payload)


if __name__ == '__main__':
    print('Webhook server running on http://localhost:8080')
    rtms.run()  # blocks and polls every client; Ctrl-C to stop
```

`rtms.run()` drives every client on one thread. For higher concurrency, see `EventLoopPool`, executors, and `run_async()` in the [Python API Reference](python.md).

## Advanced Webhook Handling

### Node.js - Custom Responses

Use the raw callback form `(payload, req, res)` to write your own response. The signature has already been verified by the time your callback runs; `verify: true` makes startup fail if no secret is configured. The raw form must always send a response:

```javascript
import rtms from "@zoom/rtms";

// verify: true throws at startup if ZM_RTMS_WEBHOOK_SECRET isn't set
rtms.onWebhookEvent((payload, req, res) => {
    if (payload.event === "meeting.rtms_started") {
        const client = new rtms.Client();
        client.onAudioData((data, size, timestamp, metadata) => {
            console.log(`Received audio from ${metadata.userName}`);
        });
        client.join(payload.payload);
    }

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok" }));
}, { verify: true });
```

### Node.js - Sharing Ports with Existing Servers

`createWebhookHandler` mounts the same verified handler on your existing Express, Fastify, or `http` server. If a body parser runs first, keep the raw bytes in `req.rawBody` so the HMAC is computed over exactly what Zoom sent:

```javascript
import express from "express";
import rtms from "@zoom/rtms";

const app = express();
app.use(express.json({ verify: (req, _res, buf) => { req.rawBody = buf; } }));

// Your existing application routes
app.get("/health", (req, res) => {
    res.json({ status: "healthy" });
});

// Verifies x-zm-signature (401 on failure) and answers endpoint.url_validation
const webhookHandler = rtms.createWebhookHandler(
    ({ event, payload }) => {
        if (event !== "meeting.rtms_started") return;
        const client = new rtms.Client();
        client.onAudioData((data, size, timestamp, metadata) => {
            console.log(`Audio from ${metadata.userName}`);
        });
        client.join(payload);
    },
    "/zoom/webhook",
    // verify: true throws here if the secret is missing instead of accepting unverified events
    { secret: process.env.ZM_RTMS_WEBHOOK_SECRET, verify: true }
);

app.post("/zoom/webhook", webhookHandler);

// Single port for all routes
const PORT = process.env.PORT || 8080;
app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
});
```

### Node.js - Verifying Manually

If you don't use the built-in handlers, verify with `rtms.verifyWebhookSignature()` over the raw body, and only answer `endpoint.url_validation` after verification succeeds:

```javascript
import express from "express";
import rtms from "@zoom/rtms";

const app = express();

app.post("/zoom/webhook", express.raw({ type: "application/json" }), (req, res) => {
    // Secret defaults to ZM_RTMS_WEBHOOK_SECRET; 300 s replay window
    const valid = rtms.verifyWebhookSignature(
        req.body,
        req.headers["x-zm-request-timestamp"],
        req.headers["x-zm-signature"]
    );
    if (!valid) return res.status(401).json({ error: "Unauthorized" });

    const { event, payload } = JSON.parse(req.body.toString("utf8"));

    if (event === "endpoint.url_validation") {
        try {
            return res.json(rtms.webhookValidationResponse(payload?.plainToken));
        } catch {
            return res.status(400).json({ error: "Invalid validation request" });
        }
    }

    res.json({ status: "ok" });

    if (event === "meeting.rtms_started") {
        const client = new rtms.Client();
        client.onTranscriptData((data, size, timestamp, metadata) => {
            console.log(`[${metadata.userName}]: ${data.toString("utf8")}`);
        });
        client.join(payload);
    }
});

app.listen(8080);
```

### Python - Custom Responses

A callback that takes three arguments, `(payload, request, response)`, controls the response itself. The signature has already been verified by the time it runs; `verify=True` makes startup fail if no secret is configured. `request.raw_body` holds the exact bytes Zoom signed:

```python
import rtms

# verify=True raises at startup if ZM_RTMS_WEBHOOK_SECRET isn't set
@rtms.on_webhook_event(verify=True)
def handle_webhook(payload, request, response):
    if payload.get('event') == 'meeting.rtms_started':
        client = rtms.Client()

        @client.on_audio_data
        def on_audio(data, size, timestamp, metadata):
            print(f'Received audio from {metadata.userName}')

        client.join(payload['payload'])

    response.set_status(200)
    response.send({'status': 'ok'})

rtms.run()
```

To verify a request yourself, for example in your own server, call `rtms.verify_webhook_signature(raw_body, headers.get('x-zm-request-timestamp'), headers.get('x-zm-signature'))` over the exact raw bytes (the secret defaults to `ZM_RTMS_WEBHOOK_SECRET`). Answer `endpoint.url_validation` with `rtms.webhook_validation_response(plain_token)` only after verification succeeds.

### Python - FastAPI, Flask, aiohttp

`rtms.webhook_handler()` gives you the same verification, URL validation, and payload checks without the built-in server. Pass it the raw body and headers:

```python
import rtms
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

app = FastAPI()

def on_event(webhook):
    if webhook.get('event') != 'meeting.rtms_started':
        return
    client = rtms.Client()

    @client.on_transcript_data
    def on_transcript(data, size, timestamp, metadata):
        print(f'[{metadata.userName}]: {data.decode()}')

    client.join(webhook['payload'])

# secret defaults to ZM_RTMS_WEBHOOK_SECRET; verify=True raises if it isn't set
handler = rtms.webhook_handler(on_event, verify=True)

@app.post('/zoom/webhook')
async def zoom_webhook(request: Request):
    result = handler(await request.body(), request.headers)
    return JSONResponse(result.body, status_code=result.status)
```

Without `rtms.run()`, each joined client is polled on its own background thread. Use `rtms.webhook_handler_async()` for coroutine callbacks, and see the [Python API Reference](python.md) for `run_async()` and `EventLoopPool`.

## Audio Configuration

### SDK Defaults vs WebSocket Defaults

> **Note:** This SDK uses different default audio parameters than the raw RTMS WebSocket protocol. This provides better quality out-of-the-box but may require adjustment if you need to match the WebSocket defaults. This will be aligned in v2.0 ([#92](https://github.com/zoom/rtms/issues/92)).

| Parameter | SDK Default | WebSocket Default |
|-----------|-------------|-------------------|
| Codec | OPUS (4) | L16 (1) |
| Sample Rate | 48kHz (3) | 16kHz (1) |
| Channel | Stereo (2) | Mono (1) |
| Data Option | AUDIO_MULTI_STREAMS (2) | AUDIO_MIXED_STREAM (1) |
| Duration | 20ms | 20ms |
| Frame Size | 960 | 320 |

### Using SDK Defaults (Recommended for v1.x)

The SDK defaults provide high-quality audio with per-speaker attribution:

```javascript
// No configuration needed - SDK defaults are applied automatically
client.onAudioData((data, size, timestamp, metadata) => {
    // metadata.userId and metadata.userName are populated
    console.log(`Audio from ${metadata.userName}: ${size} bytes`);
});
```

### Matching WebSocket Defaults

If you need to match the raw WebSocket protocol defaults, call `setAudioParams()` before `join()`:

```javascript
client.setAudioParams({
    contentType: rtms.AudioContentType.RAW_AUDIO,
    codec: rtms.AudioCodec.L16,
    sampleRate: rtms.AudioSampleRate.SR_16K,
    channel: rtms.AudioChannel.MONO,
    dataOpt: rtms.AudioDataOption.AUDIO_MIXED_STREAM,
    duration: 20,
    frameSize: 320  // 16000 * 0.02 * 1
});

client.onAudioData((data, size, timestamp, metadata) => {
    // Note: AUDIO_MIXED_STREAM does not provide per-speaker metadata
    console.log(`Mixed audio: ${size} bytes`);
});
```

### Python Configuration

```python
# Using SDK defaults (recommended for v1.x)
@client.on_audio_data
def on_audio(data, size, timestamp, metadata):
    print(f'Audio from {metadata.userName}: {size} bytes')

# Matching WebSocket defaults (call before join())
client.set_audio_params(rtms.AudioParams(
    content_type=rtms.AudioContentType.RAW_AUDIO,
    codec=rtms.AudioCodec.L16,
    sample_rate=rtms.AudioSampleRate.SR_16K,
    channel=rtms.AudioChannel.MONO,
    data_opt=rtms.AudioDataOption.AUDIO_MIXED_STREAM,
    duration=20,
    frame_size=320,  # 16000 * 0.02 * 1
))
```

## Processing Media Streams

Every data callback receives `(data, size, timestamp, metadata)`. The examples below join with placeholder values. In a real app, pass the verified `meeting.rtms_started` payload to `join()`, as in [Basic Usage](#basic-usage). Don't build file names or shell commands from `userName`, user ids, `meeting_uuid`, or `rtms_stream_id` without sanitizing them first. See [Security](node.md#security) (Node.js) and [Handling Webhook Values Safely](python.md#handling-webhook-values-safely) (Python).

The Python examples drive the client with an explicit `rtms.EventLoop`. Add the client to the loop before `join()`, then `loop.run(stop_on_empty=True)` blocks until the session ends.

### Node.js - Audio Processing

```javascript
import rtms from "@zoom/rtms";
import fs from "fs";

const client = new rtms.Client();
const audioStream = fs.createWriteStream("meeting-audio.raw");

client.onAudioData((data, size, timestamp, metadata) => {
    console.log(`Audio from ${metadata.userName}: ${size} bytes`);
    audioStream.write(data);
});

client.onLeave(() => audioStream.end());

client.join({
    meeting_uuid: "your_meeting_uuid",
    rtms_stream_id: "your_stream_id",
    server_urls: "wss://rtms.zoom.us"
});
```

### Python - Audio Processing

```python
import rtms

client = rtms.Client()
audio_file = open('meeting-audio.raw', 'wb')

@client.on_audio_data
def on_audio(data, size, timestamp, metadata):
    print(f'Audio from {metadata.userName}: {size} bytes')
    audio_file.write(data)

@client.on_leave
def on_leave(reason):
    audio_file.close()

loop = rtms.EventLoop()
loop.add(client)  # before join()
client.join(
    meeting_uuid='your_meeting_uuid',
    rtms_stream_id='your_stream_id',
    server_urls='wss://rtms.zoom.us'
)
loop.run(stop_on_empty=True)  # returns after the session ends
```

### Node.js - Video Processing

```javascript
import rtms from "@zoom/rtms";

const client = new rtms.Client();

client.onVideoData((data, size, timestamp, metadata) => {
    console.log(`Video frame from ${metadata.userName}: ${size} bytes at ${timestamp}`);
});

client.join({
    meeting_uuid: "your_meeting_uuid",
    rtms_stream_id: "your_stream_id",
    server_urls: "wss://rtms.zoom.us"
});
```

Video metadata carries the same fields as audio (`userName`, `userId`, ...). The codec, resolution, and frame rate are whatever you configured with `setVideoParams()` (see [Media Configuration](node.md#media-configuration)).

### Python - Video Processing

```python
import rtms

client = rtms.Client()

@client.on_video_data
def on_video(data, size, timestamp, metadata):
    print(f'Video frame from {metadata.userName}: {size} bytes at {timestamp}')

loop = rtms.EventLoop()
loop.add(client)
client.join(
    meeting_uuid='your_meeting_uuid',
    rtms_stream_id='your_stream_id',
    server_urls='wss://rtms.zoom.us'
)
loop.run(stop_on_empty=True)
```

The codec, resolution, and frame rate come from `set_video_params()` (see [Media Configuration](python.md#media-configuration)).

### Node.js - Transcript Processing

```javascript
import rtms from "@zoom/rtms";

const client = new rtms.Client();

client.onTranscriptData((data, size, timestamp, metadata) => {
    const text = data.toString("utf8");
    // startTs / endTs mark the start and end of the utterance
    console.log(`[${metadata.startTs}-${metadata.endTs}] ${metadata.userName}: ${text}`);
});

client.join({
    meeting_uuid: "your_meeting_uuid",
    rtms_stream_id: "your_stream_id",
    server_urls: "wss://rtms.zoom.us"
});
```

### Python - Transcript Processing

```python
import rtms

client = rtms.Client()

@client.on_transcript_data
def on_transcript(data, size, timestamp, metadata):
    text = data.decode('utf-8')
    # startTs / endTs mark the start and end of the utterance
    print(f'[{metadata.startTs}-{metadata.endTs}] {metadata.userName}: {text}')

loop = rtms.EventLoop()
loop.add(client)
client.join(
    meeting_uuid='your_meeting_uuid',
    rtms_stream_id='your_stream_id',
    server_urls='wss://rtms.zoom.us'
)
loop.run(stop_on_empty=True)
```

### Meeting Chat

> **Linux (RTMS SDK 2026-11).** On macOS, the chat callback never fires: Node.js `onChatData` returns `false` and logs a warning, and Python logs a warning. Check `rtms.SdkFeatures.CHAT` (Node.js) or `rtms.SDK_FEATURES['CHAT']` (Python).

```javascript
client.onChatData((data, size, timestamp, metadata) => {
    console.log(`[${timestamp}] chat: ${data.toString("utf8")}`);
});
```

```python
@client.on_chat_data
def on_chat(data, size, timestamp, metadata):
    print(f'[{timestamp}] chat: {data.decode("utf-8", errors="replace")}')
```

Chat metadata is currently empty or unreliable on the SDK side, so don't rely on `metadata.userName` or `metadata.userId` for chat yet. For `enableChat()` / `enable_chat()` and chat group events, see Meeting Chat in the [Node.js](node.md#meeting-chat) and [Python](python.md#meeting-chat) guides.

### Connection Options

SRT transport and protobuf messages (Linux, RTMS SDK 2026-11), and application-layer encryption (both platforms), are set on the client before `join()`. See Connection Options in the [Node.js](node.md#connection-options-srt-protobuf-encryption) and [Python](python.md#connection-options-srt-protobuf-encryption) guides.

## Session and Participant Events

### Node.js

```javascript
import rtms from "@zoom/rtms";

const client = new rtms.Client();

// Session lifecycle
client.onJoinConfirm((reason) => {
    console.log("Joined meeting:", reason);
});

client.onSessionUpdate((op, session) => {
    console.log(`Session update: ${op}`);
    console.log(`Session ID: ${session.sessionId}`);
    console.log(`Meeting ID: ${session.meetingId}`);
});

// Participant events ('join' or 'leave')
client.onParticipantEvent((event, timestamp, participants) => {
    participants.forEach(p => {
        console.log(`User ${event}: ${p.userName ?? ""} (${p.userId})`);
    });
});

client.onLeave((reason) => {
    console.log("Left meeting:", reason);
});

client.join({
    meeting_uuid: "your_meeting_uuid",
    rtms_stream_id: "your_stream_id",
    server_urls: "wss://rtms.zoom.us"
});
```

### Python

```python
import rtms

client = rtms.Client()

@client.on_join_confirm
def on_join(reason):
    print(f'Joined meeting: {reason}')

@client.on_session_update
def on_session(op, session):
    print(f'Session update: {op}')
    print(f'Session ID: {session.sessionId}')
    print(f'Meeting ID: {session.meetingId}')

# Participant events ('join' or 'leave')
@client.on_participant_event
def on_participant(event, timestamp, participants):
    for p in participants:
        print(f'User {event}: {p.get("user_name") or ""} ({p.get("user_id")})')

@client.on_leave
def on_leave(reason):
    print(f'Left meeting: {reason}')

loop = rtms.EventLoop()
loop.add(client)
client.join(
    meeting_uuid='your_meeting_uuid',
    rtms_stream_id='your_stream_id',
    server_urls='wss://rtms.zoom.us'
)
loop.run(stop_on_empty=True)
```

Subscriptions made before `join()`, including the automatic ones from `onParticipantEvent` / `on_participant_event`, are queued and sent when the join is confirmed. To check which were accepted, see Diagnosing Event Subscriptions in the [Node.js](node.md#diagnosing-event-subscriptions) and [Python](python.md#diagnosing-event-subscriptions) guides.

## Environment Setup

### Node.js

Create a `.env` file:

```bash
# Required
ZM_RTMS_CLIENT=your_client_id
ZM_RTMS_SECRET=your_client_secret

# Recommended - Webhook Secret Token (Marketplace > your app > Features > Access > Secret Token)
# Enables built-in webhook signature verification. This is NOT ZM_RTMS_SECRET.
ZM_RTMS_WEBHOOK_SECRET=your_webhook_secret_token

# Optional
ZM_RTMS_PORT=8080
ZM_RTMS_PATH=/webhook
ZM_RTMS_LOG_LEVEL=debug          # off, error, warn, info (default), debug, trace
```

### Python

```bash
# Create virtual environment
python3 -m venv .venv
source .venv/bin/activate  # On Windows: .venv\Scripts\activate

# Install dependencies
pip install python-dotenv rtms
```

Create a `.env` file:

```bash
# Required
ZM_RTMS_CLIENT=your_client_id
ZM_RTMS_SECRET=your_client_secret

# Recommended - Webhook Secret Token (Marketplace > your app > Features > Access > Secret Token)
# Enables built-in webhook signature verification. This is NOT ZM_RTMS_SECRET.
ZM_RTMS_WEBHOOK_SECRET=your_webhook_secret_token

# Optional
ZM_RTMS_PORT=8080
ZM_RTMS_PATH=/webhook
ZM_RTMS_LOG_LEVEL=debug          # off, error, warn, info (default), debug, trace
ZM_RTMS_LOG_FORMAT=progressive
ZM_RTMS_LOG_ENABLED=true
```

On Linux, the Zoom SDK also writes rotating log files to `./logs`. Set `ZM_RTMS_SDK_LOG_FILES=true` to have the wrapper create that directory at initialize; the files can total several hundred MB. See Logging in the [Node.js](node.md#logging) and [Python](python.md#logging) guides.

## Next Steps

- See the [full Node.js API documentation](https://zoom.github.io/rtms/js/)
- Read the [Node.js](node.md) and [Python](python.md) guides for reconnection, scaling, and logging
- Check out [Webinars examples](webinars.md)
- Learn about [Video SDK integration](videosdk.md)
- Return to [main README](../README.md)
