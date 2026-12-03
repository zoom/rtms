# Live end-to-end probe

An automated probe that runs both bindings against a real Zoom meeting. For each run it:

1. creates a meeting with a Server-to-Server OAuth app,
2. opens the meeting's `start_url` so **your signed-in Zoom desktop client** starts it as host,
3. joins browser bots (Meeting SDK Web, Client View, guests) that speak a scripted phrase,
   turn their camera on and off, chat, screen share, and leave/rejoin,
4. starts, pauses, resumes and stops RTMS through the REST API (or uses the stream when RTMS
   starts with the meeting). Zoom delivers the `meeting.rtms_*` webhooks through your tunnel to
   the webhook server of a Node.js or Python subject (the binding's own `onWebhookEvent` /
   `on_webhook_event`), which verifies them and joins with `@zoom/rtms` / `rtms` as an app would,
5. checks what each subject received (media, metadata, callbacks, logs) on macOS and in the
   Linux Docker image, then ends and deletes the meeting.

The probe hosts the meeting from your own Zoom desktop client. The bots only send media into
the meeting.

The probe is a maintainer tool. Nothing under `tests/e2e/` is published to npm or PyPI.
Internals (subject protocol, scenario format, report fields) are in [PROTOCOL.md](PROTOCOL.md).

## Requirements

- macOS host (the bots' audio is generated with `say` and `afconvert`), Node.js 22.9+
  (`--env-file-if-exists`), Docker for the Linux runs, and a `.venv` with the Python build
  (`task test:py`).
- The Zoom desktop client installed and signed in as the meeting host.
- The tunnel you already use for `test.js`, forwarding to `localhost:8080` (or `ZM_RTMS_PORT`).
  During a run the subject under test listens there, so nothing else may use that port.

## One-time setup

**a. Server-to-Server OAuth app** in the same account as the RTMS app
(Marketplace → Develop → Build App → Server-to-Server OAuth), activated, with these scopes:

| Scope | Used to |
|---|---|
| `meeting:write:meeting:admin` | create the probe's meeting for the host user |
| `meeting:read:meeting:admin` | read the meeting status (wait until the host has started it) |
| `meeting:update:participant_rtms_app_status:admin` | start, pause, resume and stop RTMS |
| `meeting:update:status:admin` | end the meeting when the run finishes |
| `meeting:delete:meeting:admin` | delete the meeting afterwards |

**b. Meeting SDK credentials** for the bots. Enable Meeting SDK under *Features → Embed* on the
RTMS General app (its Client ID/Secret are then used by default), or on a separate General app
in the same account and set `RTMS_E2E_SDK_KEY` / `RTMS_E2E_SDK_SECRET`. Bots join as guests with
a Meeting SDK JWT only, so the meeting must be in the app owner's account.

**c. Account settings** (web portal → Settings). These are user/account settings and apply to
every meeting the host user runs, not only the probe's. A dedicated test user (or sub-account)
as `RTMS_E2E_HOST_USER` is recommended.

- *Only authenticated users can join meetings*: the probe turns it off for its own meeting
  (`meeting_authentication: false`). Change it in Settings only if it is locked on at account or
  group level.
- *Waiting Room*: **off** for the host user. The probe creates its meeting with
  `waiting_room: false`, but an account or group setting can enforce it. The probe reads the
  meeting back and stops with a FAIL when the waiting room is on, because bots in the waiting room
  are not in the meeting.
- *Chat* (in-meeting): **on** (user level)
- *Screen sharing*: **on**, *Who can share*: **All participants** (user level; the meeting API
  has no per-meeting setting for who can share)
- *Share realtime meeting content with apps*: **on**, with the RTMS app set to **Always allow**,
  so no consent prompt blocks the stream. RTMS may also start with the meeting (auto-start). The
  probe handles both: preflight uses a stream that started with the meeting, and a run stops it
  before the first scenario, so every scenario starts its own stream through the REST API.

**d. RTMS app event subscription**: the endpoint URL is your tunnel (forwarding to
`localhost:8080`, or `ZM_RTMS_PORT` and `ZM_RTMS_PATH`), subscribed to `meeting.rtms_started`,
`meeting.rtms_stopped` and `meeting.rtms_interrupted`. Put the app's Secret Token in `.env` as
`ZM_RTMS_WEBHOOK_SECRET`: the subjects' webhook servers then verify Zoom's signatures, and the
webhook self-test checks signature handling with it. Without it the bindings accept deliveries
unverified and log a warning, and the self-test reports its signature checks as N/A.

**e. Browser prompt**: on the first run the `start_url` opens in your default browser, which asks
to open Zoom. Tick *Always allow zoom.us to open links of this type* and click *Open*, so later
runs start the meeting unattended.

**f. Credentials**:

```bash
cp tests/.env.test.example .env.test
```

Fill in `.env.test`. It overrides `.env` and is gitignored. Keep `ZM_RTMS_CLIENT`,
`ZM_RTMS_SECRET`, `ZM_RTMS_WEBHOOK_SECRET`, `ZM_RTMS_PORT` and `ZM_RTMS_PATH` in `.env` as for
`test.js`.

**g. Run**:

```bash
task e2e:setup       # installs Playwright's Chromium, checks say/afconvert
task e2e:preflight   # checks each live assumption once (the Node SDK client receives the webhooks and joins the stream) and prints what is missing
task e2e:smoke       # webhook self-test + core scenario
task e2e             # full suite (RTMS_E2E_SUITE / RTMS_E2E_SCENARIOS select scenarios)
```

Arguments after `--` are passed to `tests/e2e/run.js` (`task e2e -- <args>`).

## Reading results

Each run writes `test-results/e2e/<runId>/` (or `RTMS_E2E_OUT`):

- `report.md`: scenario × language × platform matrix, each expectation with PASS / FAIL /
  NOT_EXERCISED / N/A and details, plus observations noted by the scenarios
- `report.json`: the same data, plus subject snapshots
- `junit.xml`: for CI viewers

The console prints the same matrix. The exit code is 1 when a required expectation fails or is
not exercised. Secrets, tokens, JWTs and the `start_url` are redacted from all output.

## Troubleshooting

- **Linux runs fail to join with reason 16 (`DATA_CONNECTION_CLOSED_ABNORMALLY`)** and the SDK log
  shows `dns_provider_t::sync_resolve failed`: a corporate VPN can break DNS inside Docker.
  Disconnect the VPN for Linux runs, or set `RTMS_E2E_PLATFORMS=darwin`.
- **SDK native logs**: set `ZM_RTMS_SDK_LOG_FILES=true`; the files land in `./logs`.
- **The meeting never starts**: preflight prints what to click. Check that the desktop client is
  signed in as `RTMS_E2E_HOST_USER` and that step (e) was done.
- **Missing scope errors**: add the scope listed in the error to the S2S app and re-activate it.
- **No `meeting.rtms_started` received**: check the tunnel is up and the RTMS app's event
  subscription (step d). `RTMS_E2E_KEEP_MEETING=true` keeps the meeting for inspection. The
  subjects' webhook servers listen on all interfaces at `ZM_RTMS_PORT`; a tunnel agent in a
  container reaches them at `host.docker.internal:<port>`.
- **"Zoom delivered … webhook(s) but the SDK webhook server rejected them with 401"**: the
  signature did not match `ZM_RTMS_WEBHOOK_SECRET`. Set it to the RTMS app's Secret Token (not
  `ZM_RTMS_SECRET`). `ZM_RTMS_DEBUG_SIGNATURES=true` logs details in the subject log.
- **"Port 8080 (ZM_RTMS_PORT) is in use"**: stop whatever listens there (for example `test.js`, or
  a leftover `rtms-e2e-*` container in `docker ps`).
- **"the meeting was created with the waiting room on"**: turn off *Waiting Room* for the host
  user (step c), or at the account or group level if it is locked there.
- **"meeting ended at HH:MM:SS UTC"**: the meeting ended while the probe was using it (the SDK
  reported `onLeave` reason 6 `MEETING_ENDED`, Zoom sent `meeting.rtms_stopped` with
  `stop_reason` 6, or the REST API answered code 3000). The probe stops instead of retrying. Keep
  the desktop client in the meeting until the run ends.
- **"build/Release/rtms.node is a Linux build"**: a Linux run left its build there. Run without
  `RTMS_E2E_SKIP_BUILD`, or `task build:js` on macOS.
- **A run was killed**: each created meeting is recorded in `test-results/e2e/pending-meetings/`
  until it is deleted. The next run (or preflight) ends and deletes the recorded meetings first.
  Meetings kept with `RTMS_E2E_KEEP_MEETING=true` stay recorded too, so the next run removes them.
