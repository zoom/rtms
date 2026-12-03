# Changelog

All notable changes to the Zoom RTMS SDK will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.2.0] - 2026-12-03

### Platform Notes

- **linux-x64** builds against RTMS SDK **2026-11**. SRT transport, protobuf, meeting chat, ZCC `channelId`, AI-interpreter user ids, and voice-clone consent all need this SDK.
- **Node.js on Linux** requires 22.20.0+ or 24.5.0+ (OpenSSL 3.5 or newer). The Linux prebuilds need glibc 2.34+ (Ubuntu 22.04+, Debian 12+, RHEL 9+).
- **darwin-arm64** ships with RTMS SDK **macos-1.0.4**. SRT and protobuf throw `"<feature> is not supported by the RTMS SDK on this platform (darwin-arm64)"`, the chat callback never fires, and `channelId` is always `""`. Application-layer encryption works on both platforms.
- Check support at runtime with `rtms.SdkFeatures` (Node.js) or `rtms.SDK_FEATURES` (Python). Both hold `{ SET_OPTION, SRT, PROTOBUF, CHAT, CHANNEL_ID }` as `0`/`1` flags. `rtms.SDK_PLATFORM` is `"linux-x64"` or `"darwin-arm64"`.

### Added

#### Connection Options (Linux, RTMS SDK 2026-11)
- **SRT transport**: `setTransportProtocol(rtms.TransportProtocol.SRT)` / `set_transport_protocol(...)`. `TransportProtocol` is `{ WEBSOCKET: 1, SRT: 5 }`. SRT can't be combined with `setProxy()` / `set_proxy()`; either order throws `"SRT transport cannot be combined with a proxy"`
- **Protobuf messages**: `setMessageFormat(rtms.MessageFormat.PROTOBUF)` / `set_message_format(...)`. `MessageFormat` is `{ JSON: 1, PROTOBUF: 2 }`. Event JSON passed to `onEventEx` stays JSON
- **Application-layer encryption**: `setApplicationLayerEncryption(true)` / `set_application_layer_encryption(True)`. Works on both platforms
- All three must be called before `join()` and throw `"... must be called before join()"` afterwards. Node.js methods return `true`; Python methods return `None` and raise `RTMSException` for invalid or unsupported values. Defaults are unchanged: WebSocket, JSON, encryption off

#### Meeting Chat (Linux, RTMS SDK 2026-11)
- **`onChatData()` / `on_chat_data()`**: Chat callback `(buffer, size, timestamp, metadata)`. On Node.js it returns `false` and logs a warning where chat is unsupported; on Python it logs a warning. Python chat callbacks support executor and async dispatch like the other data callbacks
- **`enableChat()` / `enable_chat()`**: Turns chat data on or off

#### Metadata
- **`metadata.channelId`** (Python also `channel_id`): Zoom Contact Center channel id (Linux, RTMS SDK 2026-11; `""` elsewhere). ZCC audio and transcripts carry no user id or name, so use `channelId` to attribute speech ([#126](https://github.com/zoom/rtms/issues/126))
- **AI interpreter**: `aiInterpreter.voiceCloneConsent` and `aiInterpreter.targets[i].userIds`. Python also gets `voice_clone_consent`, `channel_num`, `sample_rate`, `user_ids`, `tone_id`, and `voice_id`
- **Python snake_case aliases on `Metadata`**: `user_name`, `user_id`, `channel_id`, `start_ts`, `end_ts`, `ai_interpreter`
- **Transcript timestamps**: `startTs` / `endTs` are now documented as the start and end of the utterance ([#82](https://github.com/zoom/rtms/issues/82))

#### Constants
- **`ZccVoiceEventType`**: The full V1 ZCC enum (`0`, `8`–`34`), including the new `CONFERENCE_PARTICIPANT_LEFT` (29), `FLOW_ENTER` (30), `FLOW_EXIT` (31), `DTMF_STARTED` (32), `DTMF_ENDED` (33), and `QUEUE_WAITING` (34) ([#115](https://github.com/zoom/rtms/issues/115))
- **`EventCode`**: Globally unique event codes in ranges: common 0–999, meeting 1000–1999 (e.g. `MEETING_ACTIVE_SPEAKER_CHANGE` = 1000), ZCC 2000–2999 (e.g. `ZCC_VOICE_CONFERENCE_PARTICIPANT_LEFT` = 2021), Zoom Phone 3000–3999 ([#115](https://github.com/zoom/rtms/issues/115))
- **`TransportProtocol`, `MessageFormat`**: Python exposes these, `ZccVoiceEventType`, and `EventCode` as `IntEnum`s
- **Chat group events**: `EventType.CHAT_GROUP_CREATE` (10) … `CHAT_GROUP_MEMBER_STATUS_UPDATE` (14), plus the flat constants `EVENT_CHAT_GROUP_CREATE`, `EVENT_CHAT_GROUP_DELETE`, `EVENT_CHAT_GROUP_MEMBERS_ADD`, `EVENT_CHAT_GROUP_MEMBERS_DELETE`, `EVENT_CHAT_GROUP_MEMBER_STATUS_UPDATE`
- **Node.js**: `EventType.PARTICIPANT_VIDEO_ON` / `PARTICIPANT_VIDEO_OFF`, plus the flat constants `EVENT_PARTICIPANT_VIDEO_ON` / `EVENT_PARTICIPANT_VIDEO_OFF`
- **`LogLevel.OFF`** in both bindings

#### Webhook Signature Verification ([#113](https://github.com/zoom/rtms/issues/113), [#114](https://github.com/zoom/rtms/issues/114), [#118](https://github.com/zoom/rtms/issues/118))
- **Built-in verification**: Set `ZM_RTMS_WEBHOOK_SECRET`, or pass the `secret` option, to your app's **Webhook Secret Token** (Marketplace → your app → Features → Access → Secret Token). This isn't the OAuth client secret `ZM_RTMS_SECRET`. The built-in handlers then verify `x-zm-signature` (HMAC-SHA256 over `v0:{x-zm-request-timestamp}:{raw body}`, constant-time compare, 300 s replay window) and return 401 on failure. They also answer `endpoint.url_validation` automatically without invoking your callback
- **Node.js helpers**: `rtms.verifyWebhookSignature(body, timestamp, signature, secret?, { toleranceSeconds })` and `rtms.webhookValidationResponse(plainToken, secret?)`. `createWebhookHandler(cb, path, { secret, verify, maxBodySize, toleranceSeconds })` and `onWebhookEvent(cb, options)` accept the same options
- **Python helpers**: `rtms.verify_webhook_signature(...)` and `rtms.webhook_validation_response(...)` (plus camelCase aliases). `rtms.on_webhook_event(..., secret=, verify=)` and `client.on_webhook_event(..., secret=, verify=)` accept the new options
- **Framework-agnostic Python handlers**: `rtms.webhook_handler(callback, *, secret, verify, tolerance_seconds)` returns `handler(body, headers) -> WebhookResult(status, body, headers, payload)` for FastAPI, Flask, aiohttp, and others. `rtms.webhook_handler_async(...)` awaits coroutine callbacks
- **Exact signed bytes**: Raw Python callbacks `(payload, request, response)` can read `request.raw_body`. Node.js `createWebhookHandler` uses `req.rawBody` when an `express.json({ verify })` hook stored it
- **Signature diagnostics** ([#117](https://github.com/zoom/rtms/issues/117)): A failed check logs a one-line WARN with the reason (`missing-headers`, `stale-timestamp`, or `mismatch`). `ZM_RTMS_DEBUG_SIGNATURES=true` adds prefixes (first 12 hex characters) of the received and computed signatures, never full HMACs, plus timestamp skew, body length and excerpts, and a secret fingerprint (never the secret itself). This output can contain PII
- **Health checks** ([#120](https://github.com/zoom/rtms/issues/120)): GET/HEAD on the webhook path return `200 {"status":"ok"}`

#### Event Subscription Diagnostics
- **`getSubscribedEvents()` / `getPendingEvents()` / `getFailedSubscriptions()`** (Python: `get_subscribed_events()`, `get_pending_events()`, `get_failed_subscriptions()`): Show which event types the SDK accepted, which are still queued until join confirm, and which it rejected

#### Logging ([#119](https://github.com/zoom/rtms/issues/119), [#121](https://github.com/zoom/rtms/issues/121), [#123](https://github.com/zoom/rtms/issues/123))
- **Native core logs**: `ZM_RTMS_LOG_LEVEL` (`off|error|warn|info|debug|trace`) now also controls the C++ core. Its records go into the same logger with component names (`core`, `events`, `config`, `media`, `session`, `video`, `callback`) and the RTMS stream id. They cover event subscriptions with exact ids and SDK return codes, join/leave lifecycle, `set_option` values, `on_event_ex` payloads, and the first media frame of each type
- **`ZM_RTMS_LOG_SINK=stderr`**: Writes native records to stderr synchronously, for crash debugging
- **Node.js log sink**: `rtms.configureLogger({ level, format, enabled, sink })`, where `sink(record)` receives `{ timestamp, level, levelName, component, message, details?, streamId?, source }`. Use it to route logs into pino, winston, and others
- **Python `logging` backend**: `ZM_RTMS_LOG_BACKEND=logging` or `rtms.configure_logger({'backend': 'logging'})` routes records to stdlib loggers `rtms.<component>` (TRACE is level 5, `rtms.TRACE_LOGGING_LEVEL`). `configure_logger({'sink': callable})` takes a custom sink. New `rtms.log_trace()`
- **SDK log files**: `ZM_RTMS_SDK_LOG_FILES=true` creates `./logs` at initialize for the Linux SDK's rotating log files. These files can total several hundred MB ([#121](https://github.com/zoom/rtms/issues/121))

#### Lifecycle
- **Node.js `new rtms.Client({ pollInterval })`**: Sets the client's poll interval. `join({ pollInterval })` still overrides it ([#131](https://github.com/zoom/rtms/issues/131))
- **Node.js `client.stopPolling()`**: Public method to stop the poll timer ([#131](https://github.com/zoom/rtms/issues/131))
- **Node.js `rtms.uninitialize()`**: Module-level uninitialize (Python already had it). Both bindings reset init state, so a later `join()` initializes the SDK again
- **Node.js `enableDeskshare()`**

#### Documentation
- Reconnection guide ([#116](https://github.com/zoom/rtms/issues/116)): create a new `Client` per attempt, track the latest webhook payload per stream, handle `meeting.rtms_interrupted` and `onMediaConnectionInterrupted`, and back off exponentially
- Queue-based ingest guide ([#122](https://github.com/zoom/rtms/issues/122)): the webhook service only enqueues verified payloads, and workers run `Client()` → `join(payload)` with no HTTP server
- Logging guide for JSON format, sinks, the Python `logging` backend, and SDK log files ([#119](https://github.com/zoom/rtms/issues/119), [#121](https://github.com/zoom/rtms/issues/121), [#123](https://github.com/zoom/rtms/issues/123))
- ZCC guide now attributes speech with `metadata.channelId` and documents `ZccVoiceEventType` / `EventCode` ([#126](https://github.com/zoom/rtms/issues/126))
- Meetings and Webinars guides now use the current API (`(data, size, timestamp, metadata)` callbacks, `AudioParams`), built-in signature verification, and `rtms.run()` / `rtms.EventLoop` instead of private polling methods

### Changed

- **Default change: Node.js `pollInterval` 0 → 10 ms.** `join()` used to start a ~1 ms busy timer that could not be stopped. The default is now 10 ms, matching Python, and `0` still polls every tick ([#131](https://github.com/zoom/rtms/issues/131))
- **Default change: built-in webhook servers answer GET/HEAD with `200 {"status":"ok"}`**, so load balancers and Kubernetes probes can health-check the webhook path. Previously Node.js returned 404 and Python 501 ([#120](https://github.com/zoom/rtms/issues/120))
- **Webhook handler hardening**: Other methods get 405 and unknown paths 404. Paths are matched on the pathname, so query strings are ignored and Express sub-routers work through `originalUrl`. Bodies over 1 MiB get 413 (Node.js option `maxBodySize`) and non-object JSON gets 400. The Python server also requires `Content-Length` (411/400), uses a 10 s socket timeout, and returns a generic 500 body without exception text
- **Unverified webhooks warn once**: Without a webhook secret, the behavior is unchanged except for a single WARN, `"Webhook signature verification is DISABLED…"`
- **`join()` input checks**: `join()` rejects empty, non-string, or control-character identifiers. It warns, without failing, when `server_urls` aren't `wss://` on `*.zoom.us` / `*.zoomgov.com`. Set `ZM_RTMS_ALLOW_ANY_SERVER_URL=true` to silence the warning
- **Event subscriptions**: Subscriptions made before `join()` are queued and sent on join confirm. A rejected flush is now logged at WARN and recorded in `getFailedSubscriptions()`; previously it was dropped silently. Negative event ids log a WARN and are still sent. Node.js `subscribeEvent()` with a non-number element throws `TypeError` (`"Event types must be numbers (got undefined at index 0) ..."`)
- **Node.js `release()`**: Stops polling first and is idempotent. `poll()` after release is a no-op, and `join()` after release throws `"client has been released (create a new Client)"`. Polling stops automatically when the SDK reports leave, after your `onLeave` callback ([#103](https://github.com/zoom/rtms/issues/103), [#131](https://github.com/zoom/rtms/issues/131))
- **Python calls after `leave()` / `release()` throw, as on Node.js**: `subscribe_event`, `unsubscribe_event`, `set_proxy`, `set_transport_protocol`, `set_message_format`, `set_application_layer_encryption` and `subscribe_video` raise `RTMSException` `"<method> failed: client has been released (create a new Client)"`. In 1.1 they were silently buffered and never sent. `rtms.uninitialize()` also releases the GIL while the SDK shuts down
- **Python leave handling**: `on_leave` is chained with an internal hook, and `EventLoop` stops polling a client once the SDK reports leave
- **Python `set_audio_params` / `set_video_params` / `set_deskshare_params` validate enum fields**: In 1.1 these checks were not applied, so invalid values went straight to the SDK. They now check `contentType`, `codec`, `sampleRate`, `channel`, `resolution` and `dataOpt` exactly as Node.js does, with the same messages, and raise `ValueError` for values that aren't `rtms.*` constants. This includes audio `dataOpt` values on video (and vice versa), video `contentType=RAW_AUDIO`, and deskshare `resolution=0`. Code that passes valid constants is unaffected. `DeskshareParams.data_opt` is accepted but ignored, because deskshare has no data option
- **Build**: SDK headers are per platform (`lib/<platform>/include`), and CMake refuses mismatched headers and library
- **Supported versions**: Node.js 22.20.0+, 24.5.0+ and 26 (26 is the recommended Active LTS). On Linux, the RTMS SDK needs a Node.js that bundles OpenSSL 3.5 or newer; with an older one (Node.js 22.0–22.19, 24.0–24.4, or a Node.js linked to an older system OpenSSL) `join()` throws an error naming the required versions instead of crashing the process. Python 3.11–3.15, with wheels `cp311`–`cp315` ([#132](https://github.com/zoom/rtms/issues/132))

### Deprecated

- **ZCC entries in `EventType`** and the flat `EVENT_CONSUMER_*` / `EVENT_USER_*` constants. V1 event types are only unique within a product, so these overlap meeting values (for example `CONSUMER_ANSWERED` and `PARTICIPANT_VIDEO_ON` are both 8). Use `ZccVoiceEventType` or `EventCode` instead. They still work ([#115](https://github.com/zoom/rtms/issues/115))

### Removed

- **Python 3.10**: Reached end-of-life on 2026-10-31. `requires-python` is now `>=3.11`, and `pip` on Python 3.10 keeps resolving to `rtms` 1.1.x

### Fixed

- **Linux Node.js prebuilds failed to load on Ubuntu 22.04, Debian 12 and RHEL 9**: They were built with a toolchain that required a newer libstdc++ (and, for 1.2 builds, glibc 2.38). They are now built on Debian 12 and checked to need no more than the RTMS SDK itself: glibc 2.34 and GLIBCXX 3.4.29
- **Python segfault when clients joined on different threads**: The C SDK must be called from the thread that initialized it; a join on any other thread crashed the process, and `rtms.uninitialize()` on any other thread never returned. Affected in 1.1: a second zero-config meeting in the same process, `EventLoopPool.run()` with more than one thread, and mixing event loops. Now:
  - zero-config clients share one background thread instead of starting one per join (which also stops those threads from leaking)
  - `EventLoopPool.run()` drives all of its loops on the calling thread, as `run_async()` already did; clients are still spread across loops, and `executor=` runs callbacks in parallel
  - a join that would still land on another thread fails with an error naming both threads instead of crashing
  - `rtms.uninitialize()` runs on the initializing thread when that is a running event loop, and otherwise logs why and returns `False` instead of hanging. It also returns `False` while a client is still joined (call `leave()` first), where it used to crash the next poll
  - Node.js is unaffected (one JavaScript thread)
- **Python client dropped when added to a running loop before `join()`**: The loop could pick the client up before `join()` stored its parameters and drop it with "no pending join params". It now waits up to 5 s for `join()`; a client added but never joined is still dropped with an error
- **Transcript-only clients ignored `TranscriptParams`**: Transcript parameters are now passed to the SDK when transcript is the only media type ([#133](https://github.com/zoom/rtms/issues/133), PR #134 by ponharu)
- **Subscribing to `EVENT_FIRST_PACKET_TIMESTAMP` (1) or `EVENT_MEDIA_CONNECTION_INTERRUPTED` (7) dropped other events**: These events are delivered without a subscription, and a subscription request that listed them was rejected as a whole, so none of its other events were delivered. They are no longer sent in subscription requests; `subscribeEvent` still accepts them and lists them in `getSubscribedEvents()`
- **Event subscriptions and typed event callbacks with SRT or protobuf**: SRT and protobuf use signalling protocol V2, which identifies events by `event_code` instead of `event_type`. Subscriptions were rejected (`Invalid event code`), so no subscribed events arrived. Event types passed to `subscribeEvent` / `unsubscribeEvent` are now sent as event codes on V2, and `onParticipantEvent`, `onActiveSpeakerEvent`, `onSharingEvent`, `onMediaConnectionInterrupted` and `onUserUpdate` handle both formats. `onEventEx` still receives the payload unchanged
- **`onUserUpdate` missed leaves**: `onUserUpdate` / `on_user_update` is now driven by the participant join and leave events, with one call per participant, so every join and leave is reported on both platforms. The callback signature and `USER_JOIN` / `USER_LEAVE` values are unchanged
- **`tr_param` leak**: Fixed a leak on every media configuration ([#130](https://github.com/zoom/rtms/issues/130))
- **`enableX(false)` disabled other media**: Fixed a bitmask bug where disabling one media type also disabled the others
- **AI interpreter targets**: 100 targets are no longer dropped
- **Python subscriptions before `join()`**: Subscriptions such as `on_active_speaker_event` registered before `join()` were never sent; they are now replayed on join confirm
- **Callbacks under the client mutex**: User callbacks no longer run while the client mutex is held, so Python callbacks can call client methods (e.g. `subscribe_event` inside `on_join_confirm`)
- **Node.js crashes on a second session / after release**: Fixed with null guards and an idempotent `release()` ([#103](https://github.com/zoom/rtms/issues/103))
- **Node.js thread-safe function leaks**
- **`rtms.d.ts`**: Corrected the `DeskshareDataCallback` type
- **Node.js positional `join()`**: `join(meetingUuid, rtmsStreamId, signature, serverUrls, timeout?)`, declared in `rtms.d.ts` since 1.0, is now implemented; it previously threw `"Either meeting_uuid…"` at runtime
- **Python `leave()` thread affinity**: The C SDK handle is now released on the `EventLoop` thread that allocated it, even when `leave()` is called from another thread such as a webhook handler or a callback. `leave()` from another thread waits up to 5 s for the loop; called from a callback on the loop thread, it returns at once and the loop releases the client after the current poll. A `leave()` that arrives while `join()` is still in progress is honoured instead of being lost, and clients whose session the SDK ends are released instead of leaked
- **Python `join()` ignored `ca`, `is_verify_cert` and `agent`**: They are now passed to SDK initialization as in Node.js (they apply to the first join, which initializes the SDK). Keyword arguments passed alongside a webhook payload dict, e.g. `client.join(payload, ca='/corp/ca.pem')`, are merged over the dict instead of being dropped
- **Python type stubs**: Added `TranscriptParams`, `subscribe_video`, `on_participant_video`, `on_video_subscribed`, `alloc` and `is_allocated`
- **Python webhook signature example**: Now signs the canonical JSON body ([#113](https://github.com/zoom/rtms/issues/113), PR #129 by SAY-5)

### Security

- **Webhook signature verification** is built in. Set `ZM_RTMS_WEBHOOK_SECRET` to your Secret Token so forged events can't trigger `join()`
- **`endpoint.url_validation` hardening**: The built-in handlers answer the challenge only for requests whose signature has been verified (with `verify` disabled the event is passed to your callback, as in 1.1), and they reject `plainToken` values that don't match `/^[A-Za-z0-9._~-]{8,128}$/`.
- **Request limits and error hygiene**: Webhook servers enforce a 1 MiB body limit (the Python server also a 10 s socket timeout), and they never echo exception text
- **Guidance**: Docs now say never to pass `rtms_stream_id`, `meeting_uuid`, user ids, or `userName` to a shell or into file paths. Use `execFile`/`spawn` argument arrays (Node.js) or `subprocess.run([...])` without `shell=True` (Python), and sanitize with an allowlist such as `/[^A-Za-z0-9._-]/g` → `_`

## [1.1.0] - 2026-04-15

### Added

#### ZCC (Zoom Contact Center) Support
- **`engagement_id` in `join()`**: ZCC voice engagements identify sessions with an `engagement_id` instead of `meeting_uuid`; `join()` now accepts `engagement_id` as an alternative identifier (all bindings)
- **ZCC event constants**: `EVENT_CONSUMER_ANSWERED`, `EVENT_CONSUMER_END`, `EVENT_USER_ANSWERED`, `EVENT_USER_END`, `EVENT_USER_HOLD`, `EVENT_USER_UNHOLD` exported as flat module-level constants in both Node.js and Python

#### Transcript Configuration
- **`TranscriptParams`**: New parameter class for configuring transcript streams (language hint, content type, language detection)
- **`TranscriptLanguage` constants**: Full set of language constants (`ENGLISH`, `SPANISH`, `JAPANESE`, `CHINESE_SIMPLIFIED`, and many more) for skipping auto-detection (~3s delay) by hinting the source language
- **`setTranscriptParams()`/`set_transcript_params()`**: New method on Client to apply transcript configuration before joining (Node.js and Python)

#### HTTP Proxy Support
- **`setProxy()`/`set_proxy()`**: New method on Client for configuring HTTP and HTTPS proxies for RTMS connections (Node.js and Python)

#### Individual Video Streams
- **`subscribeVideo()`/`subscribe_video()`**: Subscribe or unsubscribe per-participant video when using `VIDEO_SINGLE_INDIVIDUAL_STREAM` mode
- **`onParticipantVideo()`/`on_participant_video()`**: Callback fired when a participant's video turns on or off
- **`onVideoSubscribed()`/`on_video_subscribed()`**: Callback fired with the result of each `subscribeVideo()` call
- **`EVENT_PARTICIPANT_VIDEO_ON` / `EVENT_PARTICIPANT_VIDEO_OFF`**: Exported as flat module-level constants in both Node.js and Python

#### Python — Concurrency & Scaling
- **`EventLoop` / `EventLoopPool`**: New primitives for fine-grained control over polling threads; `EventLoop` wraps a dedicated background thread, `EventLoopPool` balances clients across a pool of threads
- **`run_async()`**: Drop-in async replacement for `run()` using `asyncio.sleep()` between polls; composes naturally with aiohttp, FastAPI, asyncpg
- **Executor dispatch**: `Client(executor=...)` and `run(executor=...)` / `run_async(executor=...)` dispatch data callbacks to a `concurrent.futures.Executor`, keeping the poll loop fast for CPU-bound or I/O-heavy callbacks
- **Async callback detection**: Coroutine callbacks are detected automatically and scheduled on the running event loop via `asyncio.run_coroutine_threadsafe`
- **GIL release in `poll()`**: The C++ poll call now releases the GIL, allowing other Python threads (e.g. the webhook HTTP server) to run freely during polling
- **Context manager support**: `with rtms.Client() as client:` guarantees `leave()` is called on exit
- **Lazy `alloc()` / thread affinity**: `Client()` construction is safe from any thread; the C SDK handle is allocated lazily on the EventLoop's own thread to satisfy the C SDK's thread-affinity constraint
- **Snake_case aliases**: All `camelCase` methods have `snake_case` aliases (`on_audio_data`, `set_audio_params`, `subscribe_event`, etc.)

#### Metadata & AI Interpreter Fields
- **Full metadata fields**: `Metadata` now exposes `userId`, `userName`, `startTs`, `endTs` in both bindings
- **`AiInterpreter` fields**: `Metadata` now exposes `aiInterpreter` with language pair targets from the AI language interpreter SDK feature

#### Constants & Enums
- **`IntEnum` for Python codec/rate/option types**: `AudioCodec`, `VideoCodec`, `AudioSampleRate`, `AudioChannel`, `DataOption` are now proper Python `IntEnum` values (comparisons with integers still work)
- **`DataOption`**: Unified stream delivery mode enum covering both audio (`AUDIO_MIXED_STREAM`, `AUDIO_MULTI_STREAMS`) and video (`VIDEO_SINGLE_ACTIVE_STREAM`, `VIDEO_SINGLE_INDIVIDUAL_STREAM`, `VIDEO_MIXED_GALLERY_VIEW`) options — mirrors the C++ `MEDIA_DATA_OPTION` enum directly; `AudioDataOption` and `VideoDataOption` kept as backward-compat aliases
- **Bidirectional param aliases**: All four param structs (`AudioParams`, `VideoParams`, `DeskshareParams`, `TranscriptParams`) now accept both `snake_case` and `camelCase` field names so existing code continues to work regardless of convention

### Fixed

- **Spurious configure warnings on leave**: `updateMediaConfiguration` was called during callback teardown after the session was already closed, printing 4 `"Failed to update media configuration"` warnings on every clean leave; suppressed by tracking `sdk_opened_` state and calling `markClosed()` before stopping callbacks

### Changed

- **Protocol enums moved to `rtms.h`**: `EVENT_TYPE`, `ZCC_VOICE_EVENT_TYPE`, `SESSION_STATE`, `STREAM_STATE`, `MESSAGE_TYPE`, `STOP_REASON`, and `TRANSCRIPT_LANGUAGE` are now defined in the shared C++ header, making them automatically available to both Node.js and Python bindings

### Documentation

- **Node.js API reference**: New "Media Configuration" section covering `setVideoParams`, `setAudioParams`, `setDeskshareParams`, `setTranscriptParams` with codec/resolution/option constants; updated "Individual Video Streams" section
- **Python API reference**: New "Media Callbacks", "Media Configuration", and "Individual Video Streams" sections; asyncio integration and executor dispatch examples; scaling strategy guide (4-layer progression from single-process to multi-process)
- **ZCC product guide**: Added Zoom Contact Center as a supported product with webhook event names and `engagement_id` usage

### Testing

- **C++ unit tests** (70 tests): Full mock-SDK test suite covering Client lifecycle, session/user events, media callbacks, proxy, transcript params, individual video subscriptions, metadata construction, and `AiInterpreter` bounds guarding
- **Python tests** (122 tests): Coverage for asyncio, executor dispatch, context manager, GIL release, ZCC `engagement_id` routing, individual video methods, transcript params, and all new constants
- **Node.js wrapper tests** (98 tests): Integration tests against the real built ESM module covering all Client methods, callbacks, event subscriptions, constants, and utility functions
- **Test reorganisation**: Tests moved from `tests/` root into `tests/ts/`, `tests/py/`, `tests/cpp/` subdirectories for clarity
- **CI test path fixes**: CI/CD workflows updated to reference new test locations; C++ unit tests added as dedicated `test-cpp-linux` and `test-cpp-macos` jobs using the mock SDK (no real Zoom SDK binary required in CI)

## [1.0.3] - 2026-02-17

### Fixed
- **Fixed Webinar support**: Fixed UUID priroity for `webinar_uuid` parameter to `join()` for Zoom Webinar events (`webinar.rtms_started`); priority: `meeting_uuid` > `webinar_uuid` > `session_id`
- **Exposed `onMediaConnectionInterrupted` callback**: The callback for `EVENT_MEDIA_CONNECTION_INTERRUPTED` events was previously not configured for auto-subscription (Node.js and Python)
- **Release crash on ended sessions**: `release()` no longer throws when the meeting has already ended externally; cleanup always completes and `RTMS_SDK_NOT_EXIST` is treated as success ([#93](https://github.com/zoom/rtms/issues/93))
- **Video params ignored after audio params**: Calling `setAudioParams()` before `setVideoParams()` no longer overwrites video configuration with defaults; individual param setters skip the default-filling logic ([#94](https://github.com/zoom/rtms/issues/94))
- **Express middleware compatibility**: `createWebhookHandler` now reads from `req.body` when pre-parsed by middleware (e.g., `express.json()`), preventing hangs when the request stream has already been consumed ([#96](https://github.com/zoom/rtms/issues/96))
- **Webhook schema validation**: Webhook handlers (Node.js and Python) now validate that the `event` field is present in the payload and return 400 Bad Request for invalid payloads ([#95](https://github.com/zoom/rtms/issues/95))
- **Python event callback coexistence**: Refactored to shared event dispatcher so `onParticipantEvent`, `onActiveSpeakerEvent`, and `onSharingEvent` can all be registered simultaneously (previously each overwrote the last)

## [1.0.2] - 2026-01-30

### Fixed
- **Fixed Video SDK support**: Exposed `session_id` parameter to `join()` for Video SDK events (`session.rtms_started`) alongside existing Meeting/Webinar support (`meeting.rtms_started`) ([#80](https://github.com/zoom/rtms/issues/80))
- **Python `rtms.run()`**: Resolved threading model that handles event loop management, client polling, and graceful shutdown automatically ([#88](https://github.com/zoom/rtms/issues/88))
- **Default media params**: Apply sensible defaults (e.g., `AUDIO_MULTI_STREAMS`) when callbacks are registered without explicit media configuration
- **Media param reconfiguration**: Calling `setAudioParams()`/`setVideoParams()` after registering a callback now triggers reconfiguration
- **Codec validation**: Added validation at C++ layer - JPG/PNG codecs require fps ≤ 5, H264 allows fps up to 30
- **Python docs deployment**: Fixed documentation deployment path (renamed `docs/rtms` to `docs/py`)

### Security

- Upgraded cmake-js to v8 to resolve tar dependency vulnerabilities (GHSA-8qq5-rm4j-mr97, GHSA-r6q2-hw4h-h46w, GHSA-34x7-hfp2-rc4v)

### Changed

- Updated Python installation instructions to use production PyPI instead of TestPyPI

## [1.0.0] - 2026-01-22

### Added

#### Release Infrastructure
- Git tag-based publishing workflow (`js-v*` and `py-v*` triggers)
- Trusted Publishing (OIDC) for npm and PyPI - no stored API tokens required
- Manual approval gates using GitHub Environments before publishing
- Multi-platform CI/CD pipeline (Linux x64, macOS ARM64)
- cibuildwheel integration for Python (builds 8 wheels: 4 Python versions × 2 platforms)
- Artifact reuse pattern ("build once, test many") for efficient CI
- Dry-run mode for testing publish workflow without actual publishing
- Comprehensive PUBLISHING.md guide for maintainers

#### Documentation
- Product-specific examples for Zoom Meetings, Webinars, and Video SDK
- Supported Products section in README
- Complete API documentation generation and GitHub Pages deployment

#### Build System
- Platform-specific wheel cleanup before Python builds
- Scoped package prebuild paths (`@zoom/rtms`)
- Automated testing across Node.js 20.x/22.x/24.x and Python 3.10-3.13

### Changed

#### Breaking Changes
- **Event System Redesign**: Both Node.js and Python bindings now use typed callbacks
  - Node.js: Event handlers use typed callback signatures
  - Python: Callback registration methods updated for consistency
- **Minimum Node.js version**: Requires Node.js 20.3.0+ (N-API v9 support)
- **Minimum Python version**: Requires Python 3.10+

#### CI/CD
- Replaced manual tests with automated pytest and Jest test suites
- Docker Compose services now run actual tests instead of manual mode
- SDK downloads use GITHUB_TOKEN to avoid rate limits

### Fixed

- Correct RPATH for Linux shared library loading in Python wheels
- README filename case sensitivity (README.md instead of README.MD)
- Platform-specific wheel cleanup prevents stale artifacts
- Python interpreter detection using `python -m pip`
- Docker containers call `task setup` before build

## [0.0.x] - Pre-release

Pre-release versions were used for development and testing. The 1.0.0 release marks the first production-ready release with:
- Stable API for both Node.js and Python
- Full CI/CD automation
- Production-ready publishing infrastructure
