# Live end-to-end probe

An automated probe that runs both bindings against a real Zoom meeting. For each run it:

1. creates a meeting with a Server-to-Server OAuth app,
2. opens the meeting's `start_url` so **your signed-in Zoom desktop client** starts it as host,
3. joins browser bots (Meeting SDK Web, Client View, guests) that speak a scripted phrase,
   turn their camera on and off, chat, screen share, and leave/rejoin,
4. starts, pauses, resumes and stops RTMS through the REST API, receives the
   `meeting.rtms_started` webhook through your tunnel, and forwards it to a Node.js or
   Python subject that joins with `@zoom/rtms` / `rtms`,
5. checks what each subject received (media, metadata, callbacks, logs) on macOS and in the
   Linux Docker image, then ends and deletes the meeting.

RTMS only streams meetings hosted from the Zoom **desktop** client, which is why the host is
your own client. The bots only send media into the meeting.

The probe is a maintainer tool. Nothing under `e2e/` is published to npm or PyPI.
Internals (subject protocol, scenario format, report fields) are in [PROTOCOL.md](PROTOCOL.md).

## Requirements

- macOS host (the bots' audio is generated with `say` and `afconvert`), Node.js 22.9+
  (`--env-file-if-exists`), Docker for the Linux runs, and a `.venv` with the Python build
  (`task test:py`).
- The Zoom desktop client installed and signed in as the meeting host.
- The tunnel you already use for `test.js`, forwarding to `localhost:8080` (or `ZM_RTMS_PORT`).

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
a Meeting SDK JWT only, which Zoom allows only for meetings in the app owner's account.

**c. Account settings** (web portal → Settings). These are user/account settings and apply to
every meeting the host user runs, not only the probe's. A dedicated test user (or sub-account)
as `RTMS_E2E_HOST_USER` is recommended.

- *Only authenticated users can join meetings*: the probe turns it off for its own meeting
  (`meeting_authentication: false`). Change it in Settings only if it is locked on at account or
  group level.
- *Chat* (in-meeting): **on** (user level)
- *Screen sharing*: **on**, *Who can share*: **All participants** (user level; the meeting API
  has no per-meeting setting for who can share)
- *Share realtime meeting content with apps*: **on**, with the RTMS app set to **Always allow**.
  This only removes the consent prompt; it does not auto-start the app. The probe starts RTMS
  itself through the REST API, so leave the app's auto-start off.

**d. RTMS app event subscription**: the endpoint URL is your tunnel (forwarding to
`localhost:8080`), subscribed to `meeting.rtms_started`, `meeting.rtms_stopped` and
`meeting.rtms_interrupted`. If the app has a Secret Token, put it in `.env` as
`ZM_RTMS_WEBHOOK_SECRET` so the probe verifies Zoom's signatures; without it deliveries are
accepted unverified (the probe warns once).

**e. Browser prompt**: on the first run the `start_url` opens in your default browser, which asks
to open Zoom. Tick *Always allow zoom.us to open links of this type* and click *Open*, so later
runs start the meeting unattended.

**f. Credentials**:

```bash
cp e2e/env.development.example .env.development
```

Fill in `.env.development`. It overrides `.env` and is gitignored. Keep `ZM_RTMS_CLIENT`,
`ZM_RTMS_SECRET`, `ZM_RTMS_WEBHOOK_SECRET` and `ZM_RTMS_PORT` in `.env` as for `test.js`.

**g. Run**:

```bash
task e2e:setup       # installs Playwright's Chromium, checks say/afconvert
task e2e:preflight   # checks each live assumption once and prints what is missing
task e2e:smoke       # webhook self-test + core scenario
task e2e             # full suite (RTMS_E2E_SUITE / RTMS_E2E_SCENARIOS select scenarios)
```

Arguments after `--` are passed to `e2e/run.js` (`task e2e -- <args>`).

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
  subscription (step d). `RTMS_E2E_KEEP_MEETING=true` keeps the meeting for inspection.
  The webhook receiver listens on loopback only (`127.0.0.1` and `::1`). If your tunnel agent runs elsewhere (for
  example in a container), set `RTMS_E2E_RECEIVER_HOST=0.0.0.0`.
- **A run was killed**: each created meeting is recorded in `test-results/e2e/pending-meetings/`
  until it is deleted. The next run (or preflight) ends and deletes the recorded meetings first.
  Meetings kept with `RTMS_E2E_KEEP_MEETING=true` stay recorded too, so the next run removes them.
