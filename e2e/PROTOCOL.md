# Probe internals: orchestrator, subjects, scenarios

This is the contract between the parts of the live probe. Setup and usage are in
[README.md](README.md).

```
task e2e  →  node e2e/run.js   (macOS host; loads .env then .env.development)
  ├─ lib/zoom-api.js   S2S OAuth → create meeting → RTMS start/pause/resume/stop → end/delete
  ├─ lib/host.js       `open <start_url>`: the Zoom desktop client starts the meeting as host
  ├─ lib/receiver.js   webhook server on ZM_RTMS_PORT/ZM_RTMS_PATH (your tunnel's target)
  ├─ lib/bots.js       Playwright Chromium bots (Meeting SDK Web Client View, guests):
  │                    scripted speech (fake audio file), camera, chat, screen share, join/leave
  ├─ lib/proxy.js      local HTTP CONNECT proxy with fault injection
  ├─ lib/subject.js    spawns one language subject at a time; JSON lines on stdin/stdout
  │     darwin: node e2e/probes/node-probe.js | .venv/bin/python e2e/probes/python_probe.py
  │     linux:  docker compose run --rm -T -p <port>:<port> -e … test-js|test-py <same>
  └─ scenarios/*.js    each scenario drives the meeting and declares expectations
```

RTMS only runs in meetings hosted from a Zoom desktop client, so the host is your client
(started from the meeting's `start_url`). The browser bots only send media into the meeting.

## Webhook path

Zoom → tunnel → `receiver` (verifies `x-zm-signature` when `ZM_RTMS_WEBHOOK_SECRET` is set,
answers `endpoint.url_validation`) → for `meeting.rtms_started|stopped|interrupted` the raw
body is re-signed with `cfg.webhook.forwardSecret` (fresh timestamp, `lib/webhook.js`) and
POSTed to the active subject's own webhook server (`http://127.0.0.1:<subjectPort>/`). The
subject runs the binding's real webhook handler (`rtms.onWebhookEvent` / `rtms.on_webhook_event`)
with `ZM_RTMS_WEBHOOK_SECRET=<forwardSecret>`, so signature verification and
`client.join(payload)` are exercised in each binding.

Receiver rules:

- Listens on loopback only (`127.0.0.1`, plus `::1` when available); `RTMS_E2E_RECEIVER_HOST`
  overrides the address.
- An event is "ours" when its `meeting_id` matches, or its `meeting_uuid` is known (create
  response, or the `uuid` of `GET /meetings/{id}` once the host started the meeting). After
  `expectStart()`, an `rtms_started` with an unknown uuid is adopted only if
  `GET /meetings/{uuid}` returns this meeting's id, and only until our own `rtms_started`
  arrives (or 120 s pass). Events of other meetings are never forwarded.
- Without `ZM_RTMS_WEBHOOK_SECRET`, an `rtms_started` whose `server_urls` are not all
  `wss://` on `*.zoom.us` / `*.zoomgov.com` is refused.
- Re-sent `rtms_started` for a live stream id: an identical body (`retry`) is dropped; a new
  body (`failover`) is forwarded. Both are listed in `receiver.duplicates`. A stream id is
  forgotten once its `rtms_stopped` arrives, so a reused id after a restart is a new start.

Subject ports: node 18081, python 18082 (`ZM_RTMS_PORT` for the subject process).

## Subject protocol (JSON lines)

Orchestrator → subject (stdin). Every request has an integer `id`; the subject answers with
exactly one `{"ev":"reply","id":…,"ok":true,"value":…}` or
`{"ev":"reply","id":…,"ok":false,"error":{"name","message","code"}}`.

| cmd | payload | effect / reply value |
|---|---|---|
| `hello` | – | `{lang, platform, features, version, pid}` |
| `prepare` | `spec` (below) | store the spec; the next `meeting.rtms_started` the subject's webhook server receives creates a Client from it and calls `join(payload)`. Reply `true` |
| `call` | `method`, `args` | call `method` (Node camelCase name) on the current Client. Python maps names to snake_case. Pseudo-method `setParams(kind, obj)` builds `AudioParams/VideoParams/DeskshareParams/TranscriptParams` from a camelCase object (`kind` ∈ audio, video, deskshare, transcript) and calls the setter. Reply: the return value (JSON-safe) |
| `snapshot` | – | stats object (below); does not reset |
| `reset` | `statsOnly?` | release the current client, clear the spec and stats for the next scenario (keeps the process). With `statsOnly: true`, only clear stats and keep the live client and spec (used between steps of one stream) |
| `leave` | – | `client.leave()` on the current client; reply its return value (`null` when there is no client) |
| `lifecycle` | `checks: string[]` | run offline lifecycle checks on fresh Clients: `release-idempotent`, `call-after-release-throws`, `uninitialize-reinitialize`, `options-after-join-throws` (needs the current client to have had `joinConfirm 0`; the lifecycle scenario runs it while stream A is live). Reply `[{name, ok, detail}]` |
| `selftest` | `vectorsPath` | webhook selftest against the subject's OWN running server and helpers (valid → 200 and the callback ran, forged / stale / unsigned → 401 and the callback did not run (each request carries a nonce the callback records), url_validation → correct encryptedToken, bad JSON → 400, missing event → 400, GET/HEAD → 200, PUT → 405, oversize → 413 where supported) plus `verifyWebhookSignature`/`webhookValidationResponse` against `tests/fixtures/webhook_vectors.json`. Selftest requests must NOT reach `prepare`'s join logic (use events other than `meeting.rtms_started`). Reply `[{name, ok, detail}]` |
| `exit` | – | reply `true`, then exit 0 |

Subject → orchestrator (stdout, unsolicited):

- `{"ev":"ready", …hello value}` once its webhook server is listening.
- `{"ev":"webhook","event":"meeting.rtms_started","streamId":"…","t":ms}` for each delivery.
- `{"ev":"cb","name":<callback>,"t":ms,"args":[…]}` for every non-data callback:
  `joinConfirm(reason)`, `leave(reason)`, `sessionUpdate(op, {sessionId,streamId,meetingId,statTime,status,isActive,isPaused})`,
  `userUpdate(op, {id,name})`, `participantEvent(kind, ts, [{userId,userName}])`,
  `activeSpeaker(ts, userId, userName)`, `sharing(kind, ts, userId?, userName?)`,
  `mediaInterrupted(ts)`, `participantVideo(userIds, isOn)`, `videoSubscribed(userId, status, error)`,
  `eventEx(json)` (raw string, truncated to 2000 chars).
- `{"ev":"media","media":<audio|video|deskshare|transcript|chat>,"t":ms,"count":n,"bytes":n}` at
  most once per second per media type while packets arrive (counts since the previous media
  event), so the orchestrator can see when media stops/resumes.
- `{"ev":"error","where":"…","message":"…"}` for exceptions raised inside callbacks.
- `{"ev":"log","level":"WARN|ERROR","component":…,"message":…,"streamId":…,"source":…}` for
  log records at WARN or above (via the logger sink). Records caused by `selftest`/`lifecycle`
  carry `"context":"selftest"|"lifecycle"`; webhook events during `selftest` carry `"selftest":true`.

### prepare spec

```json
{
  "scenario": "core",
  "media": ["audio", "video", "deskshare", "transcript", "chat"],
  "events": ["joinConfirm", "leave", "sessionUpdate", "userUpdate", "participantEvent",
             "activeSpeaker", "sharing", "mediaInterrupted", "participantVideo",
             "videoSubscribed", "eventEx"],
  "subscribe": [1],
  "params": { "audio": { "codec": 1, "sampleRate": 1, "dataOpt": 2 }, "video": {}, "deskshare": {}, "transcript": {} },
  "options": { "transport": "websocket|srt", "format": "json|protobuf", "ale": false,
               "proxy": { "type": "http", "url": "http://host:port" } },
  "tier": "default | eventloop | pool | executor | async",
  "logLevel": "trace"
}
```

Omitted keys mean "don't call" (`joinConfirm` and `leave` are always registered, because the
orchestrator waits on them). `options.expectThrow` (`true` or a list of option names) marks option
setter throws as expected; without it, SRT/protobuf throws are expected when `SdkFeatures` lacks
them. After an expected throw the subject does not join (`session.joinSkipped`), so use
`startStream({ expectJoin: false })`; the error is in `snapshot.options[]`. `params` values use the numeric constants. `tier` applies to
Python only (Node ignores it): `default` = `rtms.run()`-style default loop already running in
the subject; `eventloop` = dedicated `rtms.EventLoop` thread; `pool` = `rtms.EventLoopPool(2)`;
`executor` = `Client(executor=ThreadPoolExecutor)`; `async` = `async def` data callbacks bridged
to the subject's asyncio loop. The subject records `threading.current_thread().name` per callback
kind in the snapshot (`threads`).

### snapshot value

```json
{
  "streamId": "…", "joined": true, "lang": "python", "platform": "linux-x64",
  "media": {
    "audio": {
      "count": 0, "bytes": 0, "firstT": null, "lastT": null,
      "sizeMismatch": 0,
      "violations": [{ "problems": ["…"], "md": {} }],
      "samples": [{ "size": 0, "userId": 0, "userName": "", "channelId": "", "startTs": 0, "endTs": 0 }],
      "userIds": [16778240],
      "magic": { "ffd8": 0, "png": 0, "h264": 0, "other": 0 },
      "texts": ["…"]
    }
  },
  "callbacks": { "joinConfirm": [[0]], "activeSpeaker": [[123, 16778240, "Bot A"]] },
  "introspection": { "subscribed": [2, 3, 4], "pending": [], "failed": [] },
  "logs": { "native": 0, "matches": { "subscribe_event": 0, "flush pending subscriptions": 0, "set_option": 0, "join confirm": 0, "config": 0 }, "warnings": [] },
  "threads": { "audio": ["rtms-default"] },
  "errors": []
}
```

- Subjects also report `active`, `scenario`, `session` (join result/skip/leave reason),
  `options[]` (per-option result), `registrations`, `chatSupported`, `webhooks[]`,
  `rtmsStopped[]`, `ignoredStarts[]`, and (Python) `tier`. Node's `threads` is always `{}`.
- `violations`: first 20 packets whose metadata fails the checks in `probes/checks.{js,py}`:
  `userName`/`channelId` are strings ≤ 512 chars with no U+FFFD or control characters;
  `userId` is an integer; `startTs`/`endTs` are 0 or within 24 h of now and `endTs ≥ startTs`;
  `aiInterpreter.targets.length ≤ 100`, `voiceCloneConsent ∈ {0,1}`.
- `samples`: first 3 packets. `userIds`: distinct userIds seen (cap 50).
- `magic` (video/deskshare): payload prefix `FF D8` → ffd8, `89 50 4E 47` → png,
  `00 00 00 01` / `00 00 01` → h264.
- `texts` (transcript/chat): last 20 payloads decoded as UTF-8 (≤ 300 chars each).
- `sizeMismatch`: packets where `size !== buffer.length`.
- `introspection`: read live while the client is usable. Once it has left or been released
  (Python releases the native client right after the leave callback), the copy cached at
  `joinConfirm`, at `leave`, or before `leave()`/`release()` is returned.
- Callback arg lists are capped at 50 entries per callback name.

## Scenario module

```js
export default {
  name: 'core',
  offline: false,   // true: needs no meeting/RTMS (e.g. webhook-selftest); runner skips Zoom setup
  // true, or a string reason → reported as N/A
  appliesTo: ({ lang, platform, features }) => true,
  spec: (ctx) => ({ /* prepare spec */ }),
  async drive(ctx) { /* uses ctx helpers below */ },
  expectations: [
    { id: 'join-confirm-ok', level: 'required', // or 'best-effort'
      check: (snap, ctx) => ({ status: 'PASS' | 'FAIL' | 'NOT_EXERCISED', detail: '…' }) },
  ],
};
```

`required` FAIL or NOT_EXERCISED fails the run; `best-effort` failures are reported only.

### ctx (built by lib/runner.js)

- `ctx.cfg`, `ctx.lang`, `ctx.platform`, `ctx.features` (subject's SdkFeatures), `ctx.meeting`
  `{ id, hostId, password, topic }`, `ctx.timeouts(ms)` (scaled by RTMS_E2E_TIMEOUT_SCALE).
- `ctx.subject.request(cmd, payload)` → reply value (throws on `ok:false`);
  `ctx.subject.call(method, ...args)`; `ctx.subject.snapshot()`;
  `ctx.subject.waitFor(pred, timeoutMs, label)` resolves with the first matching stdout event
  (`ev` object) after the call (also checks already-buffered events since `since` when given);
  `ctx.subject.timeline` (all events of the current scenario, each with `t`).
- `ctx.rtms.start() | pause() | resume() | stop()` → REST `rtms_app/status` with retry.
- `ctx.startStream({ expectJoin = true } = {})` → `{ streamId }`: REST start, wait for the
  receiver's `meeting.rtms_started`, then (if expectJoin) wait for the subject's
  `cb joinConfirm`. `ctx.stopStream()` → REST stop, wait for `rtms_stopped` and the subject's
  `cb leave` (best-effort, 20 s).
- `ctx.bots` (lib/bots.js): `ensureJoined(n)` (every live scenario calls it first rather than
  relying on an earlier scenario's bots), `leave(i)`, `rejoin(i)`, `sendChat(i, text)`,
  `startShare(i)`, `stopShare(i)`, `cameraOff(i)`, `cameraOn(i)`, `names` (display names),
  `speechKeywords` (words in the fake audio; bots speak in turn on a loop). Every action
  returns `{ ok, detail }` and never throws (UI-dependent actions are best-effort).
- `ctx.endMeeting()` ends the shared meeting through REST (only `end-meeting`, which the runner
  schedules last); cleanup then only deletes it.
- `ctx.proxy` (lib/proxy.js): `{ url(forPlatform), start(), stop(), connections, dropAll(), stall(ms) }`.
- `ctx.mark(name)` records `{ name, t }` in `ctx.marks`; `ctx.note(key, value)` stores an
  observation for the report; `ctx.sleep(ms)`; `ctx.log(msg)`.
- Helpers in lib/expect.js: `mediaBetween(timeline, media, t0, t1)` (sum of `media` events),
  `mediaStatsBetween`, `eventsBetween`, `hasLog(snap, substring)`, `callbacks(snap, name)`,
  `pass(detail)`, `fail(detail)`, `notExercised(detail)`, `na(detail)`.
- The runner sends `reset` and then `prepare` with `spec(ctx)` before `drive`, and passes the
  same `ctx` object to every `check(snap, ctx)`. A throwing `drive` is recorded as a required
  `drive` FAIL; expectations are still evaluated against the final snapshot.

## Subject processes

- Build output must never reach the subject's stdout: linux commands run builds with `1>&2`
  and then `exec` the subject (`task build:js 1>&2 && exec node e2e/probes/node-probe.js`;
  `task build:py 1>&2 && task repair:py 1>&2 && pip install … 1>&2 && exec python3 e2e/probes/python_probe.py`).
  `LineReader` passes any stray non-JSON line to the subject's log.
- Subjects inherit the orchestrator's environment minus every `RTMS_E2E_*` variable (S2S and
  Meeting SDK credentials stay in the orchestrator).
- Env given to a subject: `ZM_RTMS_CLIENT`, `ZM_RTMS_SECRET`, `ZM_RTMS_WEBHOOK_SECRET`
  (= forwardSecret), `ZM_RTMS_PORT` (subject port), `ZM_RTMS_PATH=/`, `ZM_RTMS_LOG_LEVEL`
  (spec.logLevel or `debug`), `PYTHONUNBUFFERED=1`. Docker: `-e NAME` for each.
- darwin: Node needs `build/Release/index.js` for darwin (`task build:js`); Python uses
  `.venv/bin/python` with the wheel from `dist/py` installed (`task test:py`'s install step).
  Platforms run darwin first, then linux, because the linux build overwrites `build/Release`.
- The proxy listens on `127.0.0.1` only (`RTMS_E2E_PROXY_HOST` overrides), tunnels to port 443
  only, and runs only while the proxy scenario needs it. It is reachable at `127.0.0.1` from
  darwin subjects and `host.docker.internal` from linux (Docker Desktop forwards that to the
  host's loopback).

## Preflight

`task e2e:preflight` (`node e2e/run.js --preflight`) checks each live assumption once and prints a
capability report without running scenarios: config, S2S token, create meeting, `open start_url`
and wait for the meeting to be `started` (prints what to click if it isn't), RTMS start →
`meeting.rtms_started` received by the receiver (with Zoom signature verification status),
pause/resume/stop accepted, one bot joins with audio/video and sends a chat, then end + delete.

## Results

`test-results/e2e/<runId>/report.json`, `report.md`, `junit.xml`, and a console matrix
(scenario × lang × platform). All output passes through `redact()` with `cfg.secrets`.
Exit code 1 on any required FAIL / NOT_EXERCISED or a crash; meetings are always ended and
deleted in `finally` (unless `RTMS_E2E_KEEP_MEETING=true`).

Each created meeting is recorded as `<RTMS_E2E_OUT>/pending-meetings/<runId>.json`
(`{id, createdAt, runId}`) until it is deleted. Every run and preflight first ends and deletes
the recorded meetings (a record stays when cleanup fails for any reason other than "gone").
Only recorded ids are touched.

Use `na()` only for real platform/language non-applicability; a required check whose subject
was not exercised returns `notExercised()`, never a `pass('n/a …')`.
