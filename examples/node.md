# Node.js API Reference

Complete API reference and examples for the `@zoom/rtms` Node.js package.

**Requirements:** Node.js >= 22.0.0 (Node.js 26 LTS recommended)

For product-specific webhook events and payload fields, see the [product guides](../README.md#supported-products).

## Installation

```bash
npm install @zoom/rtms
```

## Webhook Integration

`onWebhookEvent` sets up an HTTP server that receives Zoom webhook deliveries and passes the parsed payload to your callback. The SDK starts polling for RTMS events automatically after `join()` succeeds.

Set `ZM_RTMS_WEBHOOK_SECRET` to your app's **Secret Token** first. The built-in server then verifies the signature on every request before calling your callback (see [Webhook Validation](#webhook-validation)). Every webhook example in this guide assumes it is set.

```bash
export ZM_RTMS_CLIENT="your_client_id"             # OAuth Client ID
export ZM_RTMS_SECRET="your_client_secret"         # OAuth Client Secret (signs join requests)
export ZM_RTMS_WEBHOOK_SECRET="your_secret_token"  # Webhook Secret Token (verifies webhooks)
```

```javascript
import rtms from "@zoom/rtms";

const clients = new Map();

rtms.onWebhookEvent(({ event, payload }) => {
    const streamId = payload?.rtms_stream_id;

    if (event.includes("rtms_stopped")) {
        clients.get(streamId)?.leave();
        clients.delete(streamId);
        return;
    }

    if (!event.includes("rtms_started")) return;

    const client = new rtms.Client();
    clients.set(streamId, client);

    client.onTranscriptData((data, size, timestamp, metadata) => {
        console.log(`[${timestamp}] ${metadata.userName}: ${data}`);
    });

    client.join(payload);
});
```

For the specific event names for your product, see the [product guides](../README.md#supported-products).

## Webhook Validation

> **⚠️ Required for production.** Zoom signs every webhook delivery. Without verification, anyone who can reach your endpoint can send forged `rtms_started` events, including events that point the SDK at a server they control.

Use the app's **Secret Token** (Marketplace → your app → Features → Access → Secret Token). This is **not** the OAuth Client Secret (`ZM_RTMS_SECRET`).

### Built-in verification (recommended)

When a secret is configured, through `ZM_RTMS_WEBHOOK_SECRET` or the `secret` option, `onWebhookEvent` and `createWebhookHandler`:

- verify `x-zm-signature` (HMAC-SHA256 over `v0:{x-zm-request-timestamp}:{raw body}`, compared in constant time) and reject requests older than 300 seconds. Failed requests get `401` and your callback is not called.
- answer Zoom's `endpoint.url_validation` challenge with `{ plainToken, encryptedToken }`. Your callback is not called for this event.

```javascript
import rtms from "@zoom/rtms";

// Reads ZM_RTMS_WEBHOOK_SECRET; or pass it explicitly:
rtms.onWebhookEvent(({ event, payload }) => {
    // Only verified events reach this callback
    if (!event.includes("rtms_started")) return;

    const client = new rtms.Client();
    client.onTranscriptData((data, size, timestamp, metadata) => {
        console.log(`[${timestamp}] ${metadata.userName}: ${data}`);
    });
    client.join(payload);
}, { secret: process.env.ZM_RTMS_WEBHOOK_SECRET });
```

| Option | Default | Description |
|---|---|---|
| `secret` | `ZM_RTMS_WEBHOOK_SECRET` | Webhook Secret Token |
| `verify` | `true` when a secret is available | Verify signatures. `verify: true` without a secret throws at startup |
| `toleranceSeconds` | `300` | Replay window for `x-zm-request-timestamp` (`0` disables the check) |
| `maxBodySize` | `1048576` (1 MiB) | Larger bodies get `413` |

Without a secret, behaviour is unchanged from v1.1: requests are not verified and the SDK logs a single `Webhook signature verification is DISABLED…` warning. Verification will be enforced by default in 2.0.

The raw callback form `(payload, req, res)` works the same way. The signature has already been checked when your callback runs, and you write the response:

```javascript
rtms.onWebhookEvent((payload, req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok" }));
    // ... act on payload.event / payload.payload
});
```

### Manual verification

To verify in your own route, use `rtms.verifyWebhookSignature` and `rtms.webhookValidationResponse`. Compute the HMAC over the **raw request bytes**. Re-serialized JSON can differ from what Zoom signed.

```javascript
import express from "express";
import rtms from "@zoom/rtms";

const app = express();

app.post("/zoom/webhook", express.raw({ type: "application/json" }), (req, res) => {
    // req.body is a Buffer holding the exact bytes Zoom signed.
    // The secret defaults to ZM_RTMS_WEBHOOK_SECRET (pass it as the 4th argument to override).
    const valid = rtms.verifyWebhookSignature(
        req.body,
        req.get("x-zm-request-timestamp"),
        req.get("x-zm-signature")
    );
    if (!valid) return res.sendStatus(401);

    const { event, payload } = JSON.parse(req.body.toString("utf8"));

    // Answer the challenge ONLY after the signature check has passed
    if (event === "endpoint.url_validation") {
        try {
            return res.json(rtms.webhookValidationResponse(payload?.plainToken));
        } catch {
            return res.sendStatus(400);  // malformed plainToken
        }
    }

    res.sendStatus(200);

    if (event.includes("rtms_started")) {
        const client = new rtms.Client();
        client.onTranscriptData((data, size, timestamp, metadata) => {
            console.log(`[${timestamp}] ${metadata.userName}: ${data}`);
        });
        client.join(payload);
    }
});

app.listen(8080);
```

- `verifyWebhookSignature(body, timestamp, signature, secret?, { toleranceSeconds = 300 })` returns a boolean. `body` can be a string, a `Buffer`, or a parsed object (re-serialized with `JSON.stringify`). It throws if no secret is available.
- `webhookValidationResponse(plainToken, secret?)` returns `{ plainToken, encryptedToken }`. It throws on tokens that do not match `/^[A-Za-z0-9._~-]{8,128}$/`.
- If you parse JSON globally with `express.json()`, keep the raw bytes with a verify hook and pass `req.rawBody`:

  ```javascript
  app.use(express.json({ verify: (req, _res, buf) => { req.rawBody = buf; } }));
  ```

> **Never answer `endpoint.url_validation` for a request you have not verified.** Hashing an attacker-supplied `plainToken` with your secret gives them a signing oracle. A token such as `v0:<timestamp>:<forged body>` returns a valid `x-zm-signature` for a forged event.

### Diagnosing signature failures

The built-in handlers (`onWebhookEvent`, `createWebhookHandler`) log one warning per rejected signature with the reason: `missing-headers`, `stale-timestamp` or `mismatch`. `rtms.verifyWebhookSignature()` only returns `false` and logs nothing unless the variable below is set. For details, set:

```bash
ZM_RTMS_DEBUG_SIGNATURES=true
```

The warning then includes the first 12 hex characters of the received and computed signatures (`received`, `computedPrefix`, plus `prefixesMatch`; a full computed HMAC would be a valid signature for the logged body), the timestamp, the current time and skew, the body length, the first and last 100 body characters, and the secret's length plus the first 8 hex characters of its SHA-256 fingerprint. The secret itself is never logged. To check that you configured the right secret, compare the fingerprint with `printf %s "$ZM_RTMS_WEBHOOK_SECRET" | sha256sum | cut -c1-8` (on macOS use `shasum -a 256` instead of `sha256sum`).

Common causes: using the OAuth Client Secret instead of the Secret Token, middleware that re-serializes the body, and clock skew of more than 300 seconds.

> **⚠️ PII warning:** webhook bodies can contain names, emails and meeting details. Turn on `ZM_RTMS_DEBUG_SIGNATURES` only while debugging, and do not ship those logs to shared systems.

## Sharing a Port with an Existing Server

If your app already runs an HTTP server (Express, Fastify, Cloud Run, etc.), mount the webhook handler on your existing port with `createWebhookHandler(callback, path, options?)`. It takes the same options as `onWebhookEvent` (`{ secret, verify, toleranceSeconds, maxBodySize }`):

```javascript
import express from "express";
import rtms from "@zoom/rtms";

const app = express();

// Optional: if you parse JSON globally, keep the raw bytes for signature verification
app.use(express.json({ verify: (req, _res, buf) => { req.rawBody = buf; } }));

app.get("/health", (req, res) => res.json({ status: "ok" }));

const webhookHandler = rtms.createWebhookHandler(
    ({ event, payload }) => {
        if (!event.includes("rtms_started")) return;
        const client = new rtms.Client();
        client.onAudioData((data, size, timestamp, metadata) => {
            console.log(`Audio from ${metadata.userName}: ${data.length}B`);
        });
        client.join(payload);
    },
    "/zoom/webhook",
    { secret: process.env.ZM_RTMS_WEBHOOK_SECRET }
);

// app.all so GET/HEAD health checks on the webhook path also reach the handler
app.all("/zoom/webhook", webhookHandler);
app.listen(8080);
```

- **Health checks:** `GET` and `HEAD` on the webhook path return `200 {"status":"ok"}`, which suits ALB, Kubernetes and GCP probes (before v1.2 they returned `404`). Other non-POST methods get `405`, and other paths get `404`.
- **Routing:** the path is matched against the pathname, so query strings are ignored. Under a sub-router (`app.use("/zoom", router)`), pass the full path (`"/zoom/webhook"`). It matches because `req.originalUrl` is checked too.
- **Body parsing:** when middleware has already read the body, the handler uses `req.rawBody` if present and otherwise `req.body`. Without a verify hook, a parsed body is re-serialized with `JSON.stringify`. That works for typical payloads, but raw bytes are safer. `maxBodySize` only applies when the handler reads the body itself.
- **Responses:** invalid JSON, JSON that is not an object, or a payload without a string `event` field gets `400`.

`createWebhookHandler` also accepts the raw `(payload, req, res)` form for custom responses.

## Security

> **⚠️ Treat every webhook and metadata field as untrusted input.** `rtms_stream_id`, `meeting_uuid`, user ids and `userName` come from the network. Never put them in a shell command or use them directly in a file path.

```javascript
import { execFile } from "node:child_process";
import path from "node:path";

// Allowlist sanitizer: safe characters only, no leading dots, capped length
const safeName = (value) =>
    String(value).replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "_").slice(0, 64) || "unknown";

const RECORDINGS_DIR = "/var/lib/rtms/recordings";

function convert(streamId, inputFile) {
    const output = path.join(RECORDINGS_DIR, `${safeName(streamId)}.mp3`);
    // execFile + argument array: no shell. Never use exec(`ffmpeg ... ${streamId}`)
    execFile("ffmpeg", ["-y", "-i", inputFile, output], (err) => {
        if (err) console.error("ffmpeg failed:", err.message);
    });
}
```

- Use `execFile` or `spawn` with an argument array. Never use `exec` or `shell: true` with interpolated values.
- Build file names with an allowlist sanitizer such as `safeName` above, inside a fixed directory.
- Verify webhook signatures before acting on any event (see [Webhook Validation](#webhook-validation)).
- `join()` rejects empty, non-string and control-character identifiers. It logs a warning (but does not fail) when `server_urls` is not a `wss://` URL on `*.zoom.us` / `*.zoomgov.com`. Set `ZM_RTMS_ALLOW_ANY_SERVER_URL=true` to silence the warning when using proxies or test servers.

## Class-Based API

Use `new rtms.Client()` directly for more control or to connect to multiple streams simultaneously:

```javascript
import rtms from "@zoom/rtms";

const client = new rtms.Client();

client.onAudioData((data, size, timestamp, metadata) => {
    console.log(`Received ${data.length} bytes from ${metadata.userName}`);
});

client.join({
    meeting_uuid: "your_meeting_uuid",
    rtms_stream_id: "your_stream_id",
    server_urls:   "wss://example.zoom.us",
});
```

## Client Lifecycle & Polling

After a successful `join()`, the client polls the SDK on a timer. The default interval is **10 ms**. Before v1.2 it was `0`, a busy ~1 ms timer.

```javascript
// Set the interval per client (milliseconds; 0 = poll on every event-loop tick)
const client = new rtms.Client({ pollInterval: 20 });

// join({ pollInterval }) still overrides the constructor value
client.join({ ...payload, pollInterval: 5 });

// Stop delivering events without releasing the client
client.stopPolling();

// Leave the session: stops polling and releases native resources
client.leave();
```

- Polling stops automatically when the SDK reports that the session ended (meeting ended, stream stopped, …). This happens after your `onLeave` callback returns.
- `release()` stops polling first, so a poll timer can never call into a released handle. It is idempotent, and `poll()` after release is a no-op.
- A released client cannot be reused. `join()` throws `join failed: client has been released (create a new Client)`. Create a new `Client` for every connection.
- `rtms.uninitialize()` (or `rtms.Client.uninitialize()`) shuts the SDK down. A later `join()` initializes it again.
- `pollInterval` must be a non-negative number. Other values throw a `TypeError`.

## Media Callbacks

All callbacks receive a `metadata` object with `userId` and `userName`:

```javascript
// Transcript — text data with speaker info
client.onTranscriptData((data, size, timestamp, metadata) => {
    console.log(`[${timestamp}] ${metadata.userName}: ${data}`);
});

// Audio — raw PCM / Opus frames
client.onAudioData((data, size, timestamp, metadata) => {
    console.log(`Audio: ${data.length}B from ${metadata.userName}`);
});

// Video — H.264 / raw frames
client.onVideoData((data, size, timestamp, metadata) => {
    console.log(`Video: ${size}B from ${metadata.userName}`);
});

// Desktop share
client.onDeskshareData((data, size, timestamp, metadata) => {
    console.log(`Deskshare: ${size}B from ${metadata.userName}`);
});
```

For transcripts, `metadata.startTs` and `metadata.endTs` mark the start and end of the utterance. `metadata.channelId` identifies the channel in Zoom Contact Center streams (see [ZCC](#zcc-identify-speakers-with-channelid)).

> **Speaker identification with mixed audio:** The default `AUDIO_MULTI_STREAMS` tags each frame with the speaker. If you switch to `AUDIO_MIXED_STREAM`, audio metadata does not identify the current speaker. Use `onActiveSpeakerEvent` to track who is speaking:
>
> ```javascript
> client.onActiveSpeakerEvent((timestamp, userId, userName) => {
>     console.log(`Active speaker: ${userName} (${userId})`);
> });
> ```

## Transcript Language Configuration

By default the SDK auto-detects the spoken language before enabling transcription (~30 seconds). Providing a language hint with `setTranscriptParams` lets transcription begin immediately:

```javascript
// Hint the source language — skips auto-detect, transcription starts immediately
client.setTranscriptParams({ srcLanguage: rtms.TranscriptLanguage.ENGLISH });
```

`TranscriptLanguage` constants: `ENGLISH`, `SPANISH`, `JAPANESE`, `CHINESE_SIMPLIFIED`, and many more. To use auto-detection, omit `setTranscriptParams` or pass `srcLanguage: rtms.TranscriptLanguage.NONE`.

## Media Configuration

By default each stream type uses sensible settings (OPUS audio at 48 kHz, H.264 video at HD/30 fps). Call the relevant `set*Params` method before `join()` to override any field — unspecified fields keep their defaults.

### Video

```javascript
// Switch from the default composite active-speaker stream to per-participant streams
client.setVideoParams({
    dataOpt: rtms.VideoDataOption.VIDEO_SINGLE_INDIVIDUAL_STREAM,
});

// Full control — all fields optional
client.setVideoParams({
    codec:      rtms.VideoCodec.H264,
    resolution: rtms.VideoResolution.HD,
    fps:        30,
    dataOpt:    rtms.VideoDataOption.VIDEO_SINGLE_ACTIVE_STREAM,
});
```

`VideoCodec` constants: `H264`, `JPG`, `PNG`. `VideoResolution` constants: `SD`, `HD`, `FHD`, `QHD`. `VideoDataOption` constants: `VIDEO_SINGLE_ACTIVE_STREAM` (default composite), `VIDEO_SINGLE_INDIVIDUAL_STREAM` (per-participant), `VIDEO_MIXED_GALLERY_VIEW`.

### Audio

```javascript
// Receive a single mixed stream instead of the default per-participant streams
client.setAudioParams({
    dataOpt: rtms.AudioDataOption.AUDIO_MIXED_STREAM,
});
```

`AudioSampleRate` constants: `SR_8K`, `SR_16K`, `SR_32K`, `SR_48K` (default). `AudioChannel` constants: `MONO`, `STEREO` (default). `AudioDataOption` constants: `AUDIO_MULTI_STREAMS` (default, per-participant), `AUDIO_MIXED_STREAM`.

### Desktop Share

```javascript
client.setDeskshareParams({
    codec:      rtms.VideoCodec.H264,
    resolution: rtms.VideoResolution.FHD,
    fps:        5,
});
```

Uses the same `codec`, `resolution`, and `fps` fields as video. Deskshare has no `dataOpt`; any value you pass is ignored.

## HTTP Proxy

Route RTMS WebSocket traffic through an HTTP proxy. Call `setProxy` before `join()`. It returns `true` on success and throws if the SDK rejects the proxy (or if the arguments are not strings):

```javascript
import rtms from "@zoom/rtms";

const clients = new Map();

rtms.onWebhookEvent(({ event, payload }) => {
    const streamId = payload?.rtms_stream_id;

    if (event.includes("rtms_stopped")) {
        clients.get(streamId)?.leave();
        clients.delete(streamId);
        return;
    }

    if (!event.includes("rtms_started")) return;

    const client = new rtms.Client();
    clients.set(streamId, client);

    // Route WebSocket traffic through an HTTP proxy.
    // Must be called before join(). Returns true on success and throws on failure.
    try {
        client.setProxy("http", process.env.RTMS_PROXY_URL);
    } catch (err) {
        console.warn(`setProxy failed (${err.message}); joining without proxy`);
    }

    client.onTranscriptData((data, size, timestamp, metadata) => {
        console.log(`[${timestamp}] ${metadata.userName}: ${data}`);
    });

    client.join(payload);
});
```

The first argument is the proxy type (`"http"`). The second argument is the full proxy URL including host and port. A proxy cannot be combined with the SRT transport (see below).

## Connection Options (SRT, Protobuf, Encryption)

These options control how the SDK connects to Zoom. Call them **before** `join()`. Each returns `true`, and each throws `… must be called before join()` if called after joining. The defaults (WebSocket, JSON, no application-layer encryption) behave exactly as in v1.1.

```javascript
const client = new rtms.Client();

// Media transport: WEBSOCKET (default) or SRT. Linux (RTMS SDK 2026-11)
if (rtms.SdkFeatures.SRT) {
    client.setTransportProtocol(rtms.TransportProtocol.SRT);
}

// Signaling message format: JSON (default) or PROTOBUF. Linux (RTMS SDK 2026-11)
if (rtms.SdkFeatures.PROTOBUF) {
    client.setMessageFormat(rtms.MessageFormat.PROTOBUF);
}

// Application-layer encryption of media payloads (off by default; transparent to your code)
client.setApplicationLayerEncryption(true);

client.join(payload);
```

| Method | Values | Platforms |
|---|---|---|
| `setTransportProtocol(p)` | `TransportProtocol.WEBSOCKET` (1, default), `TransportProtocol.SRT` (5) | SRT: Linux (RTMS SDK 2026-11) |
| `setMessageFormat(f)` | `MessageFormat.JSON` (1, default), `MessageFormat.PROTOBUF` (2) | PROTOBUF: Linux (RTMS SDK 2026-11) |
| `setApplicationLayerEncryption(b)` | `true` / `false` (default) | Linux and macOS |

- **macOS:** the darwin-arm64 build ships the older RTMS SDK. SRT and PROTOBUF throw `SRT transport is not supported by the RTMS SDK on this platform (darwin-arm64)` and `Protobuf message format is not supported by the RTMS SDK on this platform (darwin-arm64)`. Check `rtms.SdkFeatures` (`{ SET_OPTION, SRT, PROTOBUF, CHAT, CHANNEL_ID }`, each `0` or `1`) and `rtms.SDK_PLATFORM` (`"linux-x64"` or `"darwin-arm64"`) before using these options.
- **SRT and proxies:** SRT cannot be combined with `setProxy()`. Calling both throws `SRT transport cannot be combined with a proxy`, in either order.
- **Protobuf** is new in this SDK release, so test it before relying on it in production. Event data delivered to `onEventEx` is still JSON.

## Meeting Chat

> **Linux (RTMS SDK 2026-11).** On macOS, `onChatData` returns `false`, logs a warning, and the callback never fires.

```javascript
const supported = client.onChatData((data, size, timestamp, metadata) => {
    console.log(`[${timestamp}] chat: ${data.toString("utf8")}`);
});
if (!supported) console.warn(`Chat is not available on ${rtms.SDK_PLATFORM}`);

// Registering the callback enables chat. Toggle it later with:
client.enableChat(false);
```

- `data` is a `Buffer` with the chat content exactly as the SDK delivers it.
- **Chat metadata is currently empty or unreliable** (Zoom SDK limitation). Do not rely on `metadata.userName` or `metadata.userId` for chat messages yet.
- Private chat group events (`EventType.CHAT_GROUP_CREATE` … `CHAT_GROUP_MEMBER_STATUS_UPDATE`, or the flat `rtms.EVENT_CHAT_GROUP_*` constants) can be subscribed with `subscribeEvent()` and received through `onEventEx`.

## ZCC: identify speakers with channelId

Zoom Contact Center audio and transcript frames carry **no user id or name**, and `userName` is `""`. Use `metadata.channelId` to attribute speech:

```javascript
client.onTranscriptData((data, size, timestamp, metadata) => {
    const speaker = metadata.channelId || "unknown";
    console.log(`[${speaker}] ${data}`);
});
```

`channelId` requires Linux (RTMS SDK 2026-11). It is `""` on macOS and whenever the SDK does not provide it (check `rtms.SdkFeatures.CHANNEL_ID`). See the [ZCC guide](zcc.md) for engagement events and payloads.

## Individual Video Streams

By default you receive a single composite stream of the active speaker. To receive per-participant video, first configure `VIDEO_SINGLE_INDIVIDUAL_STREAM`, then subscribe per participant as they join:

```javascript
// Must be called before join() — switches from composite to per-participant streams
client.setVideoParams({
    dataOpt: rtms.VideoDataOption.VIDEO_SINGLE_INDIVIDUAL_STREAM,
});

// Subscribe when a participant joins, unsubscribe when they leave
client.onUserUpdate((op, participant) => {
    if (op === rtms.USER_JOIN && participant?.id) {
        client.subscribeVideo(participant.id, true);
    }
    if (op === rtms.USER_LEAVE && participant?.id) {
        client.subscribeVideo(participant.id, false);
    }
});

// Fires when a participant's video turns on or off
client.onParticipantVideo((userIds, isOn) => {
    console.log(`Video ${isOn ? "on" : "off"} for users: ${userIds}`);
});

// Fires with the subscription result for each subscribeVideo() call
client.onVideoSubscribed((userId, status, error) => {
    console.log(`subscribeVideo(${userId}): status=${status}${error ? " error=" + error : ""}`);
});
```

## Participant Events

```javascript
client.onParticipantEvent((event, timestamp, participants) => {
    for (const p of participants) {
        console.log(`${event} ts=${timestamp} userId=${p.userId} name="${p.userName}"`);
    }
});
```

## Event Constants

| Constant | Purpose |
|---|---|
| `rtms.EventType` | Meeting event types for `subscribeEvent()` / `onEventEx` (`ACTIVE_SPEAKER_CHANGE`, `PARTICIPANT_JOIN`, `PARTICIPANT_VIDEO_ON`, `CHAT_GROUP_CREATE` … `CHAT_GROUP_MEMBER_STATUS_UPDATE`, …) |
| `rtms.ZccVoiceEventType` | Zoom Contact Center voice events: `CONSUMER_ANSWERED` (8) … `QUEUE_WAITING` (34), including `CONFERENCE_PARTICIPANT_LEFT`, `FLOW_ENTER`/`FLOW_EXIT` and `DTMF_STARTED`/`DTMF_ENDED` |
| `rtms.EventCode` | Globally unique event codes: common `0–999`, meeting `1000–1999` (e.g. `MEETING_ACTIVE_SPEAKER_CHANGE` = 1000), ZCC `2000–2999` (e.g. `ZCC_VOICE_CONFERENCE_PARTICIPANT_LEFT` = 2021), Zoom Phone `3000–3999` (e.g. `ZP_CALL_TRANSFER_COMPLETED` = 3003) |
| `rtms.EVENT_*` | Flat aliases for `EventType` values (e.g. `EVENT_PARTICIPANT_VIDEO_ON`, `EVENT_CHAT_GROUP_CREATE`) |

`EventType` and `ZccVoiceEventType` use the legacy V1 numbering, which is unique only **within** a product. For example, `EventType.PARTICIPANT_VIDEO_ON` and `ZccVoiceEventType.CONSUMER_ANSWERED` are both `8`. When you store, log or route events from several products, key them by `EventCode`. For ZCC, `EventCode` = `ZccVoiceEventType` value + 1992:

```javascript
// ZCC: subscribe with ZccVoiceEventType instead of the deprecated EVENT_CONSUMER_* constants
client.subscribeEvent([
    rtms.ZccVoiceEventType.CONSUMER_ANSWERED,
    rtms.ZccVoiceEventType.CONSUMER_END,
]);

rtms.EventCode.ZCC_VOICE_QUEUE_WAITING === rtms.ZccVoiceEventType.QUEUE_WAITING + 1992; // true
```

> **Deprecated (#115):** the ZCC entries in `EventType` (`CONSUMER_ANSWERED`, `CONSUMER_END`, `USER_ANSWERED`, `USER_END`, `USER_HOLD`, `USER_UNHOLD`) and the flat `EVENT_CONSUMER_*` / `EVENT_USER_*` constants overlap meeting values. They still work, but they will be removed in 2.0. Use `ZccVoiceEventType` or `EventCode` instead.

## Diagnosing Event Subscriptions

Subscriptions made before `join()` (including those made automatically by helpers such as `onActiveSpeakerEvent` and `onParticipantEvent`) are queued and sent when the join is confirmed. If the SDK rejects them, the rejection is logged at `WARN` and recorded. Before v1.2 such rejections were dropped silently.

```javascript
client.subscribeEvent([rtms.EVENT_ACTIVE_SPEAKER_CHANGE]);
console.log("pending:", client.getPendingEvents());          // queued until join confirm

client.onJoinConfirm((reason) => {
    // Queued subscriptions are flushed before this callback runs
    console.log("subscribed:", client.getSubscribedEvents()); // accepted by the SDK
    console.log("failed:", client.getFailedSubscriptions());  // rejected at flush
});
```

- `subscribeEvent()` throws a `TypeError` for non-number elements (`Event types must be numbers (got undefined at index 0) …`). This usually means a misspelled constant.
- Negative ids log a warning and are still sent. The server may reject the whole subscription.
- Events `1` (`FIRST_PACKET_TIMESTAMP`) and `7` (`MEDIA_CONNECTION_INTERRUPTED`) may arrive without a subscription. If other subscribed events never arrive, try subscribing without them.

For the full picture, run with `ZM_RTMS_LOG_LEVEL=trace`:

```text
events   | 2026-11-23T10:00:00.000Z | TRACE | subscribe [2] queued until join confirm; pending=[2]
events   | 2026-11-23T10:00:01.000Z | TRACE | [<stream id>] flush pending subscriptions [2] rc=0 (RTMS_SDK_OK)
events   | 2026-11-23T10:00:05.000Z | TRACE | [<stream id>] on_event_ex {"event_type":2,...}
```

- `subscribe … queued` means the client had not joined yet. Records written before `join()` have no `[<stream id>]` prefix, because the stream id is only known once `join()` is called. `subscribe_event … rc=` means it was sent immediately.
- `flush pending subscriptions … rc=` shows the exact ids and the SDK return code. A non-zero `rc` is followed by a `WARN` saying the events will not be delivered.
- `on_event_ex` lines show every event payload the SDK delivered, including those with no handler registered.

## Reconnection

A released client cannot rejoin, so create a **new** `Client` for every attempt. Keep the latest webhook payload for each `rtms_stream_id`. The join signature is generated deterministically from it, so you can reuse it for each retry. Handle three cases:

1. A new `*.rtms_started` for a stream you already know (new `server_urls`): leave the old client and join with the new payload.
2. A `meeting.rtms_interrupted` webhook: reconnect with backoff.
3. `onMediaConnectionInterrupted`: reconnect with backoff (3 s · 2ⁿ, capped at 30 s, at most 5 attempts).

```javascript
import rtms from "@zoom/rtms";

const streams = new Map(); // rtms_stream_id -> { payload, client, attempts, timer }

function connect(streamId) {
    const s = streams.get(streamId);
    if (!s) return;
    s.client?.leave();

    const client = new rtms.Client();          // never re-join a released client
    s.client = client;

    client.onJoinConfirm((reason) => { if (reason === 0) s.attempts = 0; });
    client.onMediaConnectionInterrupted(() => scheduleReconnect(streamId));
    client.onTranscriptData((data, size, timestamp, metadata) => {
        console.log(`[${timestamp}] ${metadata.userName}: ${data}`);
    });

    try {
        if (!client.join(s.payload)) scheduleReconnect(streamId);
    } catch (err) {
        console.error("join failed:", err.message);
        scheduleReconnect(streamId);
    }
}

function scheduleReconnect(streamId) {
    const s = streams.get(streamId);
    if (!s || s.timer) return;
    if (s.attempts >= 5) {                     // give up
        s.client?.leave();
        streams.delete(streamId);
        return;
    }
    const delay = Math.min(3000 * 2 ** s.attempts, 30000);
    s.attempts += 1;
    s.timer = setTimeout(() => { s.timer = null; connect(streamId); }, delay);
}

// Signatures are verified by the built-in handler (ZM_RTMS_WEBHOOK_SECRET)
rtms.onWebhookEvent(({ event, payload }) => {
    const streamId = payload?.rtms_stream_id;
    if (!streamId) return;

    if (event.includes("rtms_stopped")) {
        const s = streams.get(streamId);
        clearTimeout(s?.timer);
        s?.client?.leave();
        streams.delete(streamId);
    } else if (event.includes("rtms_interrupted")) {
        scheduleReconnect(streamId);
    } else if (event.includes("rtms_started")) {
        const s = streams.get(streamId);
        if (s) {                               // known stream, new server_urls
            clearTimeout(s.timer);
            Object.assign(s, { payload, attempts: 0, timer: null });
        } else {
            streams.set(streamId, { payload, client: null, attempts: 0, timer: null });
        }
        connect(streamId);
    }
});
```

## Queue-Based Ingest (Client without WebhookServer)

To scale out, separate webhook ingest from media processing. A small ingest service verifies each webhook and only enqueues the payload (Redis, SQS, Pub/Sub, …). Workers consume the queue and run `new rtms.Client()` → `client.join(payload)`. Workers need no HTTP server: the Node.js event loop drives polling.

**ingest.js:** verify, enqueue, return `200` right away

```javascript
import express from "express";
import { createClient } from "redis";
import rtms from "@zoom/rtms";

const redis = createClient({ url: process.env.REDIS_URL });
await redis.connect();

const app = express();
app.all("/zoom/webhook", rtms.createWebhookHandler(({ event, payload }) => {
    if (!event.includes("rtms_started")) return;
    redis.lPush("rtms:jobs", JSON.stringify(payload))
        .catch((err) => console.error("enqueue failed:", err.message));
}, "/zoom/webhook", { verify: true }));  // throws at startup if ZM_RTMS_WEBHOOK_SECRET is missing
app.listen(8080);
```

**worker.js:** no webhook server

```javascript
import { createClient } from "redis";
import rtms from "@zoom/rtms";

const redis = createClient({ url: process.env.REDIS_URL });
await redis.connect();

const MAX_STREAMS = 20;
let active = 0;

function start(payload) {
    const client = new rtms.Client();
    active++;
    let finished = false;
    const done = () => {                       // runs once, whether join fails or the stream ends
        if (finished) return;
        finished = true;
        active--;
        setImmediate(() => client.release());
    };

    client.onLeave(done);                      // SDK reports the stream ended
    client.onTranscriptData((data, size, timestamp, metadata) => {
        console.log(`[${payload.rtms_stream_id}] ${metadata.userName}: ${data}`);
    });

    try {
        if (!client.join(payload)) done();
    } catch (err) {
        console.error("join failed:", err.message);
        done();
    }
}

while (true) {
    if (active >= MAX_STREAMS) {
        await new Promise((r) => setTimeout(r, 500));
        continue;
    }
    const job = await redis.brPop("rtms:jobs", 0);   // awaiting yields, so polling keeps running
    if (job) start(JSON.parse(job.element));
}
```

Polling stops automatically when the SDK reports that the session ended, so workers do not need `rtms_stopped` events. If you also route stop events, partition the queue by `rtms_stream_id` so they reach the worker that owns the stream.

## Logging

The SDK logs at `info` by default. The level applies to the JavaScript wrapper **and** the native C++ core.

```bash
ZM_RTMS_LOG_LEVEL=debug     # off | error | warn | info | debug | trace
ZM_RTMS_LOG_FORMAT=json     # progressive (default) | json
ZM_RTMS_LOG_ENABLED=false   # disable all SDK logging
```

```javascript
rtms.configureLogger({ level: rtms.LogLevel.DEBUG, format: rtms.LogFormat.JSON });
rtms.configureLogger({ level: rtms.LogLevel.OFF });   // silence everything, including the native core
```

`LogLevel`: `OFF` (-1), `ERROR` (0), `WARN` (1), `INFO` (2), `DEBUG` (3), `TRACE` (4). ERROR and WARN go to stderr and everything else to stdout. Timestamps are ISO-8601 UTC. (The Python SDK's default print backend differs: it writes WARN to stdout and uses local time without milliseconds.)

**JSON format** (for Cloud Logging, CloudWatch, Datadog, …) writes one object per line:

```json
{"timestamp":"2026-11-23T10:00:00.000Z","level":"info","component":"client","message":"Joining meeting: ...","details":{"streamId":"...","serverUrls":"wss://...","timeout":-1,"pollInterval":10}}
```

**Native core records** are forwarded into the same logger. They carry component names such as `core`, `events`, `config`, `media`, `session`, `video` and `callback`, plus the RTMS stream id (`streamId` in sink records, `stream_id` in JSON output, or the `[id]` prefix in progressive format). They cover:

- event subscriptions, with exact ids and SDK return codes
- the join/leave lifecycle
- `set_option` values
- `on_event_ex` payloads
- the first media frame of each type

To force native records straight to stderr, synchronously (useful when debugging crashes), set `ZM_RTMS_LOG_SINK=stderr`.

**Custom sink:** route records to pino, winston, OpenTelemetry and similar loggers. While a sink is set, records are not written to the console:

```javascript
import pino from "pino";
import rtms from "@zoom/rtms";

const log = pino({ level: "trace" });

rtms.configureLogger({
    level: rtms.LogLevel.DEBUG,
    sink: (r) => log[r.levelName](
        { component: r.component, streamId: r.streamId, source: r.source, details: r.details },
        r.message
    ),
});

// rtms.configureLogger({ sink: null });  // restore console output
```

Each record has `{ timestamp, level, levelName, component, message, details?, streamId?, source }`, where `source` is `'js'` or `'native'`. If a sink throws, the error is ignored, so a broken sink never breaks the SDK.

**Zoom SDK log files (Linux):** the Zoom RTMS SDK writes its own rotating log files to `./logs`, relative to the working directory. If that directory is missing, it prints `failed to open file ... errno = 2`. Set `ZM_RTMS_SDK_LOG_FILES=true` to have the wrapper create `./logs` at initialization. The files can total several hundred MB, so in containers mount a volume (for example `RUN mkdir -p /app/logs` plus a volume, or a Kubernetes `emptyDir`). The SDK cannot relocate or disable these files; that has been requested from Zoom.

## Environment Variables

| Variable | Required | Default | Description |
|---|---|---|---|
| `ZM_RTMS_CLIENT` | Yes | — | Your Zoom OAuth Client ID |
| `ZM_RTMS_SECRET` | Yes | — | Your Zoom OAuth Client Secret (signs join requests) |
| `ZM_RTMS_WEBHOOK_SECRET` | Recommended | — | Webhook **Secret Token** (not the Client Secret). Enables signature verification and automatic `endpoint.url_validation` responses |
| `ZM_RTMS_PORT` | No | `8080` | Webhook server port |
| `ZM_RTMS_PATH` | No | `/` | Webhook endpoint path |
| `ZM_RTMS_CA` | No | system CA | Path to CA certificate file |
| `ZM_RTMS_DEBUG_SIGNATURES` | No | `false` | `true` logs detailed signature-failure diagnostics (may include PII) |
| `ZM_RTMS_ALLOW_ANY_SERVER_URL` | No | `false` | `true` silences the warning for `server_urls` that are not `wss://` on `*.zoom.us` / `*.zoomgov.com` |
| `ZM_RTMS_LOG_LEVEL` | No | `info` | Log level: `off`, `error`, `warn`, `info`, `debug`, `trace` (also applies to the native core) |
| `ZM_RTMS_LOG_FORMAT` | No | `progressive` | Log format: `progressive` or `json` |
| `ZM_RTMS_LOG_ENABLED` | No | `true` | Enable/disable SDK logging |
| `ZM_RTMS_LOG_SINK` | No | — | `stderr` writes native core records synchronously to stderr (crash debugging) |
| `ZM_RTMS_SDK_LOG_FILES` | No | `false` | Linux: `true` creates `./logs` at initialization for the Zoom SDK's rotating log files |

## Related

- [Python API Reference](python.md)
- [Zoom Contact Center guide](zcc.md)
- [Full API Reference](https://zoom.github.io/rtms/js/)
