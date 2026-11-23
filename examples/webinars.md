# Zoom Webinars Examples

Real-time media streaming from Zoom Webinars.

## Overview

The RTMS SDK provides the same API for accessing real-time media streams from Zoom Webinars. The key difference is in how you obtain the webhook payload and join parameters from Zoom's Webinar RTMS webhooks.

> **Audio Configuration:** This SDK uses different default audio parameters than the raw RTMS WebSocket protocol. See [Audio Configuration](meetings.md#audio-configuration) in the Meetings documentation for details on SDK defaults vs WebSocket defaults.

## Quick Start

Both examples use the built-in webhook server. Set `ZM_RTMS_WEBHOOK_SECRET` to your app's **Webhook Secret Token** (Marketplace → your app → Features → Access → Secret Token; this isn't the OAuth client secret `ZM_RTMS_SECRET`). The server then verifies `x-zm-signature` on every request, rejects forged or stale requests with 401, and answers `endpoint.url_validation` for you, so your handler only sees verified events.

Key differences from Meetings:
- Webhook events: `webinar.rtms_started` / `webinar.rtms_stopped` instead of `meeting.rtms_started` / `meeting.rtms_stopped`
- The payload identifies the session with `webinar_uuid` instead of `meeting_uuid`. Pass the payload to `join()` as-is.

### Node.js

The API is identical to Meetings. See the [Meetings Node.js Quick Start](meetings.md#nodejs---webhook-integration) for full examples.

```javascript
import rtms from "@zoom/rtms";

if (!process.env.ZM_RTMS_WEBHOOK_SECRET) {
    throw new Error("Set ZM_RTMS_WEBHOOK_SECRET to your app's Secret Token");
}

const clients = new Map();

// Only invoked for requests whose signature was verified
rtms.onWebhookEvent(({ event, payload }) => {
    const streamId = payload?.rtms_stream_id;

    if (event === "webinar.rtms_stopped") {
        clients.get(streamId)?.leave();
        clients.delete(streamId);
        return;
    }

    if (event !== "webinar.rtms_started") return;

    const client = new rtms.Client();
    clients.set(streamId, client);

    client.onAudioData((data, size, timestamp, metadata) => {
        console.log(`Webinar audio from ${metadata.userName}: ${size} bytes`);
    });

    client.join(payload);
});
```

### Python

The API is identical to Meetings. See the [Meetings Python Quick Start](meetings.md#python---webhook-integration) for full examples.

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
    event = webhook.get('event')
    payload = webhook.get('payload', {})
    stream_id = payload.get('rtms_stream_id')

    if event == 'webinar.rtms_stopped':
        client = clients.pop(stream_id, None)
        if client:
            client.leave()
        return

    if event != 'webinar.rtms_started':
        return

    client = rtms.Client()
    clients[stream_id] = client

    @client.on_audio_data
    def on_audio(data, size, timestamp, metadata):
        print(f'Webinar audio from {metadata.userName}: {size} bytes')

    client.join(payload)  # payload carries webinar_uuid, rtms_stream_id, server_urls


rtms.run()  # blocks and polls every client; Ctrl-C to stop
```

## Use Cases

Common use cases for Webinar RTMS:

- **Live transcription** - Provide real-time captions for large audiences
- **Content moderation** - Monitor webinar content in real-time
- **Analytics** - Track engagement and participation patterns
- **Archival** - Record and process webinar content
- **Integration** - Connect webinar streams to other systems

## Related Documentation

- [Meetings Examples](meetings.md) - Full API examples (same API)
- [Video SDK Examples](videosdk.md) - Custom video app streaming
- [Main README](../README.md) - Installation and setup

## Resources

- [Zoom Webinars Documentation](https://developers.zoom.us/docs/api/rest/reference/zoom-api/methods/#tag/Webinars)
- [Zoom RTMS Documentation](https://developers.zoom.us/docs/api/rest/reference/zoom-api/methods/#tag/RTMS)
