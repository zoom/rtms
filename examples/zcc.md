# Zoom Contact Center (ZCC)

Real-time media streaming from Zoom Contact Center voice engagements.

## Overview

The API is identical to Meetings. See the [Meetings Quick Start](meetings.md) for full examples.

Key differences:
- Webhook event: `contact_center.voice_rtms_started` instead of `meeting.rtms_started`
- Stop event: `contact_center.voice_rtms_stopped` instead of `meeting.rtms_stopped`
- Sessions are identified by `engagement_id` instead of `meeting_uuid`. Pass the webhook payload to `join()` as-is.
- **Audio and transcript frames carry no user id or name.** `metadata.userName` is `""` and `metadata.userId` isn't meaningful. Use `metadata.channelId` to attribute speech (see [Identifying Speakers](#identifying-speakers-with-channelid)).
- Subscribe to engagement events with `ZccVoiceEventType`, not `EventType`, and use `EventCode` to key events across products (see [Engagement Events](#engagement-events)).

> **Audio Configuration:** This SDK uses different default audio parameters than the raw RTMS WebSocket protocol. See [Audio Configuration](meetings.md#audio-configuration) in the Meetings documentation for details.

## Quick Start

Both examples use the built-in webhook server. Set `ZM_RTMS_WEBHOOK_SECRET` to your app's **Webhook Secret Token** (Marketplace → your app → Features → Access → Secret Token; this isn't the OAuth client secret `ZM_RTMS_SECRET`). The server then verifies `x-zm-signature` on every request, rejects forged or stale requests with 401, and answers `endpoint.url_validation` for you, so your handler only sees verified events.

### Node.js

```javascript
import rtms from "@zoom/rtms";

if (!process.env.ZM_RTMS_WEBHOOK_SECRET) {
    throw new Error("Set ZM_RTMS_WEBHOOK_SECRET to your app's Secret Token");
}

const clients = new Map();

// Only invoked for requests whose signature was verified
rtms.onWebhookEvent(({ event, payload }) => {
    const streamId = payload?.rtms_stream_id;

    if (event === "contact_center.voice_rtms_stopped") {
        clients.get(streamId)?.leave();
        clients.delete(streamId);
        return;
    }

    if (event !== "contact_center.voice_rtms_started") return;

    const client = new rtms.Client();
    clients.set(streamId, client);

    // ZCC frames have no userName/userId: attribute speech by channelId
    client.onAudioData((data, size, timestamp, metadata) => {
        console.log(`Contact center audio on channel ${metadata.channelId || "unknown"}: ${size} bytes`);
    });

    client.onTranscriptData((data, size, timestamp, metadata) => {
        const channel = metadata.channelId || "unknown";
        console.log(`[${metadata.startTs}-${metadata.endTs}] channel ${channel}: ${data.toString("utf8")}`);
    });

    client.join(payload);
});
```

### Python

```python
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
    event = webhook.get('event', '')
    payload = webhook.get('payload', {})
    stream_id = payload.get('rtms_stream_id')

    if event == 'contact_center.voice_rtms_stopped':
        client = clients.pop(stream_id, None)
        if client:
            client.leave()
        return

    if event != 'contact_center.voice_rtms_started':
        return

    client = rtms.Client()
    clients[stream_id] = client

    # ZCC frames have no user_name/user_id: attribute speech by channel_id
    @client.on_audio_data
    def on_audio(data, size, timestamp, metadata):
        print(f'Contact center audio on channel {metadata.channel_id or "unknown"}: {size} bytes')

    @client.on_transcript_data
    def on_transcript(data, size, timestamp, metadata):
        channel = metadata.channel_id or 'unknown'
        print(f'[{metadata.start_ts}-{metadata.end_ts}] channel {channel}: {data.decode()}')

    client.join(payload)

rtms.run()
```

## Identifying Speakers with channelId

> **Linux (RTMS SDK 2026-11).** On macOS (RTMS SDK macos-1.0.4), `channelId` is always `""`. Check `rtms.SdkFeatures.CHANNEL_ID` (Node.js) or `rtms.SDK_FEATURES['CHANNEL_ID']` (Python).

Zoom Contact Center audio and transcript frames don't carry a user id or name, so `metadata.userName` can't tell the consumer and the agent apart. Each frame's `metadata.channelId` identifies the channel it came from. In Python, `metadata.channelId` and its snake_case alias `metadata.channel_id` are the same value.

```javascript
const buffers = new Map(); // channelId -> Buffer[]

client.onAudioData((data, size, timestamp, metadata) => {
    const channel = metadata.channelId || "unknown";
    if (!buffers.has(channel)) buffers.set(channel, []);
    buffers.get(channel).push(data);
});
```

```python
buffers = {}  # channel_id -> bytearray

@client.on_audio_data
def on_audio(data, size, timestamp, metadata):
    buffers.setdefault(metadata.channel_id or 'unknown', bytearray()).extend(data)
```

Treat `channelId` like any other value from Zoom: sanitize it before using it in a file name, and never pass it to a shell. See [Security](node.md#security) (Node.js) and [Handling Webhook Values Safely](python.md#handling-webhook-values-safely) (Python).

## Engagement Events

Use `ZccVoiceEventType` to subscribe to Contact Center voice events and to compare `event_type` in `onEventEx` / `on_event_ex`. It covers the full V1 ZCC numbering (`UNDEFINED` = 0, then 8–34), from `CONSUMER_ANSWERED` (8), `USER_HOLD`, transfer, monitor, and conference events through the newer `CONFERENCE_PARTICIPANT_LEFT` (29), `FLOW_ENTER` (30), `FLOW_EXIT` (31), `DTMF_STARTED` (32), `DTMF_ENDED` (33), and `QUEUE_WAITING` (34).

```javascript
client.subscribeEvent([
    rtms.ZccVoiceEventType.USER_HOLD,
    rtms.ZccVoiceEventType.USER_UNHOLD,
    rtms.ZccVoiceEventType.DTMF_STARTED,
]);

client.onEventEx((raw) => {
    const event = JSON.parse(raw);
    if (event.event_type === rtms.ZccVoiceEventType.USER_HOLD) {
        console.log("Agent put the customer on hold");
    }
});
```

```python
import json

client.subscribe_event([
    rtms.ZccVoiceEventType.USER_HOLD,
    rtms.ZccVoiceEventType.USER_UNHOLD,
    rtms.ZccVoiceEventType.DTMF_STARTED,
])

@client.on_event_ex
def on_event(raw):
    event = json.loads(raw)
    if event.get('event_type') == rtms.ZccVoiceEventType.USER_HOLD:
        print('Agent put the customer on hold')
```

V1 event types are only unique **within** a product: `ZccVoiceEventType.CONSUMER_ANSWERED` and the meeting event `EventType.PARTICIPANT_VIDEO_ON` are both `8`. When you store, log, or route events from several products together, key them by `EventCode`, whose values are globally unique: common 0–999, meeting 1000–1999, ZCC 2000–2999 (for example `EventCode.ZCC_VOICE_CONFERENCE_PARTICIPANT_LEFT` = 2021), and Zoom Phone 3000–3999. For ZCC, `EventCode` = `ZccVoiceEventType` value + 1992.

> **Deprecated ([#115](https://github.com/zoom/rtms/issues/115)):** the ZCC entries in `EventType` (`CONSUMER_ANSWERED`, `CONSUMER_END`, `USER_ANSWERED`, `USER_END`, `USER_HOLD`, `USER_UNHOLD`) and the flat `EVENT_CONSUMER_*` / `EVENT_USER_*` constants overlap meeting values. They still work with unchanged values, but they will be removed in 2.0. Use the same-named `ZccVoiceEventType` members, or `EventCode`, instead.

## Use Cases

- **Compliance recording** — Archive voice engagement audio and transcripts for regulatory requirements
- **Real-time transcription** — Provide live captions or searchable transcripts for agents and supervisors
- **Sentiment analysis** — Detect customer sentiment during calls to surface coaching opportunities
- **Agent assist** — Feed transcripts to an LLM to suggest responses or retrieve knowledge base articles in real-time
- **Quality assurance** — Automatically score call quality against defined criteria

## Related Documentation

- [Meetings Examples](meetings.md) — Full API examples (same API)
- [Node.js API Reference](node.md) — Webhook validation, ZCC `channelId`, event constants, and advanced patterns
- [Python API Reference](python.md) — Webhook validation, ZCC `channelId`, event constants, asyncio, and executor dispatch
- [Main README](../README.md)
