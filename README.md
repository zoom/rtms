# Zoom Realtime Media Streams (RTMS) SDK

Bindings for real-time audio, video, and transcript streams from Zoom Meetings

[![npm](https://img.shields.io/npm/v/@zoom/rtms)](https://www.npmjs.com/package/@zoom/rtms)
[![PyPI](https://img.shields.io/pypi/v/rtms)](https://pypi.org/project/rtms/)
[![docs](https://img.shields.io/badge/docs-online-blue)](https://zoom.github.io/rtms/)

## Supported Products

The RTMS SDK works with multiple Zoom products:

- **[Zoom Meetings](examples/meetings.md)** - Real-time streams from Zoom Meetings
- **[Zoom Webinars](examples/webinars.md)** - Broadcast-quality streams from Zoom Webinars
- **[Zoom Video SDK](examples/videosdk.md)** - Custom video experiences with RTMS access
- **[Zoom Contact Center](examples/zcc.md)** - Real-time streams from Zoom Contact Center voice engagements

See [examples/](examples/) for complete guides and code samples.

## Platform Support Status

| Language | Status | Supported Platforms |
|----------|--------|---------------------|
| Node.js | ✅ Supported | darwin-arm64, linux-x64 |
| Python | ✅ Supported | darwin-arm64, linux-x64 |
| Go | 📅 Planned | - |

> We are actively working to expand both language and platform support in future releases.

### RTMS SDK Version per Platform

| Platform | Zoom RTMS SDK | Notes |
|----------|---------------|-------|
| linux-x64 | linux-1.0.6 (2026-11-05) | All 1.2 features |
| darwin-arm64 | macos-1.0.4 | No SRT, protobuf, meeting chat, or ZCC `channelId` |

On macOS, `setTransportProtocol(SRT)` and `setMessageFormat(PROTOBUF)` throw `"... is not supported by the RTMS SDK on this platform (darwin-arm64)"`. The chat callback never fires, and `metadata.channelId` is `""`. Application-layer encryption works on both platforms. Check support at runtime:

```javascript
if (rtms.SdkFeatures.SRT) client.setTransportProtocol(rtms.TransportProtocol.SRT);
```

```python
if rtms.SDK_FEATURES['SRT']:
    client.set_transport_protocol(rtms.TransportProtocol.SRT)
```

`SdkFeatures` / `SDK_FEATURES` holds `SET_OPTION`, `SRT`, `PROTOBUF`, `CHAT`, and `CHANNEL_ID` as `0`/`1`. `rtms.SDK_PLATFORM` is `"linux-x64"` or `"darwin-arm64"`.

## What's New in 1.2

All 1.2 features are opt-in, so existing 1.1 code keeps working. See the [CHANGELOG](CHANGELOG.md#120---unreleased) for the full list.

- **Connection options** (Linux, RTMS SDK 2026-11): SRT transport (`setTransportProtocol` / `set_transport_protocol`), protobuf messages (`setMessageFormat` / `set_message_format`, experimental), and application-layer encryption (`setApplicationLayerEncryption` / `set_application_layer_encryption`, both platforms). Call them before `join()`.
- **Meeting chat** (Linux, RTMS SDK 2026-11): `onChatData` / `on_chat_data` and `enableChat` / `enable_chat`.
- **ZCC speaker attribution** (Linux, RTMS SDK 2026-11): `metadata.channelId`, plus the new `ZccVoiceEventType` and `EventCode` constants. See [Zoom Contact Center](examples/zcc.md).
- **Webhook signature verification**: Set `ZM_RTMS_WEBHOOK_SECRET` and the built-in handlers verify `x-zm-signature`, reject forged requests with 401, and answer Zoom's URL validation challenge. Helpers: `verifyWebhookSignature` / `verify_webhook_signature`, and the Python framework adapter `rtms.webhook_handler`.
- **Logging**: Native C++ core logs now appear at your `ZM_RTMS_LOG_LEVEL`. You can also add a custom sink (`configureLogger({ sink })`), use Python's stdlib `logging` backend (`ZM_RTMS_LOG_BACKEND=logging`), or set `ZM_RTMS_SDK_LOG_FILES=true` for the SDK's `./logs` files.
- **Default changes**: The Node.js poll interval is now 10 ms (was ~1 ms). Built-in webhook servers answer GET/HEAD health checks with `200`.

## Overview

The RTMS SDK allows developers to:

- Connect to live Zoom meetings
- Process real-time media streams (audio, video, transcripts)
- Receive events about session and participant updates
- Build applications that interact with Zoom meetings in real-time
- Handle webhook events with built-in signature verification, or with full control over validation and responses
- Receive meeting chat and choose SRT transport or protobuf messages (Linux, RTMS SDK 2026-11), or application-layer encryption (both platforms)

## Installation

### Node.js

**⚠️ Requirements: Node.js >= 22.0.0 (Node.js 26 LTS recommended; 22, 24, and 26 are supported)**

The RTMS SDK uses N-API versions 9 and 10, which require Node.js 22.0.0 or higher.

```bash
# Check your Node.js version
node --version

# Install the package
npm install @zoom/rtms
```

#### Using NVM
**If you're using an older version of Node.js:**
```bash
# Using nvm (recommended)
nvm install 26       # Install Node.js 26 LTS (recommended)
nvm use 26

# Or install Node.js 22 LTS (minimum supported)
nvm install 22
nvm use 22

# Reinstall the package
npm install @zoom/rtms
```

### Python

**⚠️ Requirements: Python >= 3.11 (Python 3.11, 3.12, 3.13, 3.14, or 3.15)**

The RTMS SDK requires Python 3.11 or higher. Python 3.10 reached end-of-life in October 2026; `pip` on 3.10 will keep resolving to `rtms` 1.1.x.

```bash
# Check your Python version
python3 --version

# Install from PyPI
pip install rtms
```

**If you're using an older version of Python:**
```bash
# Using pyenv (recommended)
pyenv install 3.15
pyenv local 3.15

# Or using your system's package manager
# Ubuntu/Debian: sudo apt install python3.15
# macOS: brew install python@3.15
```

## Usage

Regardless of the language that you use the RTMS SDK follows the same basic steps: 

 - Receive the webhook event and verify its signature
 - Create an RTMS SDK Client 
 - Assign data callbacks to that client
 - Join the meeting with the event payload

### Configure

All SDK languages read from the environment or a `.env` file:

```bash
# Required - Your Zoom OAuth credentials
ZM_RTMS_CLIENT=your_client_id
ZM_RTMS_SECRET=your_client_secret

# Recommended - Webhook Secret Token (Marketplace > your app > Features > Access > Secret Token)
# Enables built-in webhook signature verification. This is NOT ZM_RTMS_SECRET.
ZM_RTMS_WEBHOOK_SECRET=your_webhook_secret_token

# Optional - Webhook server configuration
ZM_RTMS_PORT=8080
ZM_RTMS_PATH=/webhook

# Optional - Logging configuration
ZM_RTMS_LOG_LEVEL=debug          # off, error, warn, info (default), debug, trace
ZM_RTMS_LOG_FORMAT=progressive    # progressive or json
ZM_RTMS_LOG_ENABLED=true          # true or false
```

When `ZM_RTMS_WEBHOOK_SECRET` is set, the built-in webhook server verifies every request's `x-zm-signature` before calling your handler. Forged or stale requests get a 401, and Zoom's `endpoint.url_validation` challenge is answered for you. Without it, requests aren't verified and a warning is logged. Verification will be enforced by default in 2.0.

### Node.js

For more details, see our [Quickstart App](https://github.com/zoom/rtms-quickstart-js)

```javascript
import rtms from "@zoom/rtms";

// CommonJS
// const rtms = require('@zoom/rtms').default;

if (!process.env.ZM_RTMS_WEBHOOK_SECRET) {
    throw new Error("Set ZM_RTMS_WEBHOOK_SECRET to your app's Secret Token");
}

const clients = new Map();

// With ZM_RTMS_WEBHOOK_SECRET set, this callback only runs for requests
// whose x-zm-signature has been verified.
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

    client.onTranscriptData((data, size, timestamp, metadata) => {
        console.log(`[transcript] ts=${timestamp} user="${metadata.userName}": ${data.toString("utf8")}`);
    });

    client.join(payload);
});
```

> **Production note:** Always set `ZM_RTMS_WEBHOOK_SECRET` so forged webhooks are rejected before `join()` runs. For Express/Fastify, custom validation, and the `verifyWebhookSignature` helper, see [Webhook Validation](examples/node.md#webhook-validation).

### Python 

For more details, see our [Quickstart App](https://github.com/zoom/rtms-quickstart-py)

#### Environment Setup

Create a virtual environment and install dependencies:

```bash
# Create virtual environment
python3 -m venv .venv

# Activate virtual environment
source .venv/bin/activate  # On Windows: .venv\Scripts\activate

# Install dependencies
pip install python-dotenv

# Install RTMS SDK
pip install rtms
```

#### Quickstart


```python
import os

import rtms
from dotenv import load_dotenv

load_dotenv()

if not os.getenv('ZM_RTMS_WEBHOOK_SECRET'):
    raise SystemExit("Set ZM_RTMS_WEBHOOK_SECRET to your app's Secret Token")

clients = {}


# With ZM_RTMS_WEBHOOK_SECRET set, this handler only runs for requests
# whose x-zm-signature has been verified.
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

    @client.on_transcript_data
    def _(data, _, timestamp, metadata):
        print(f'[transcript] ts={timestamp} user="{metadata.userName}": {data.decode()}')

    client.join(payload)


rtms.run()
```

> **Production note:** Always set `ZM_RTMS_WEBHOOK_SECRET` so forged webhooks are rejected before `join()` runs. For FastAPI/Flask/aiohttp (`rtms.webhook_handler`), custom validation, and the `verify_webhook_signature` helper, see [Webhook Validation](examples/python.md#webhook-validation).

## Troubleshooting

If you encounter issues some of these steps may help.

### 1. Segmentation Fault / Crash on Startup

**Symptoms:**
- Immediate crash when requiring/importing the module
- Error message: `Segmentation fault (core dumped)`
- Stack trace shows `napi_module_register_by_symbol`

**Root Cause:** Using Node.js version < 22.0.0

**Solution:** See [Using NVM](#using-nvm)


**Prevention:**
- Always use Node.js 22.0.0 or higher
- Use recommended version with `.nvmrc`: `nvm use` (Node.js 26 LTS)
- Check version before installing: `node --version`

### 2. Platform Support
Verify you're using a supported platform (darwin-arm64 or linux-x64). If a feature throws `"... is not supported by the RTMS SDK on this platform"`, it needs the Linux RTMS SDK 2026-11. Check `rtms.SdkFeatures` (Node.js) or `rtms.SDK_FEATURES` (Python) and see [RTMS SDK Version per Platform](#rtms-sdk-version-per-platform).

### 3. SDK Files
Ensure RTMS C++ SDK files are correctly placed in the appropriate lib directory

### 4. Build Mode
Try both debug and release modes (`npm run debug` or `npm run release`)

### 5. Dependencies
Verify all prerequisites are installed

### 6. Audio Defaults Mismatch
This SDK uses different default audio parameters than the raw RTMS WebSocket protocol for better out-of-the-box quality. If you need to match the WebSocket protocol defaults, see [#92](https://github.com/zoom/rtms/issues/92) for details.

### 7. Identifying Speakers with Mixed Audio Streams
When using `AUDIO_MIXED_STREAM`, the audio callback's metadata does not identify the current speaker since all participants are mixed into a single stream. To identify who is speaking, use the `onActiveSpeakerEvent` callback:

**Node.js:**
```javascript
client.onActiveSpeakerEvent((timestamp, userId, userName) => {
    console.log(`Active speaker: ${userName} (${userId})`);
});
```

**Python:**
```python
@client.onActiveSpeakerEvent
def on_active_speaker(timestamp, user_id, user_name):
    print(f"Active speaker: {user_name} ({user_id})")
```

This callback notifies your application whenever the active speaker changes in the meeting. You can also use the lower-level `onEventEx` function with the active speaker event type directly. See [#80](https://github.com/zoom/rtms/issues/80) for more details.

### 8. Webhooks Rejected with 401
With `ZM_RTMS_WEBHOOK_SECRET` set, each failed verification logs a one-line WARN with the reason: `missing-headers`, `stale-timestamp` (more than 300 s of clock skew), or `mismatch`. A mismatch usually means the wrong secret, so use the app's **Secret Token**, not the OAuth client secret. It can also mean a body that was re-serialized before verification. Set `ZM_RTMS_DEBUG_SIGNATURES=true` temporarily to log the first 12 hex characters of the received and computed signatures (never the full HMAC), skew, and body excerpts. The secret is never logged, but payloads can contain PII, so turn it off afterwards.

### 9. `failed to open file ... errno = 2` on Linux
The Zoom SDK writes rotating log files to `./logs`, relative to the working directory, and prints this error when the directory doesn't exist. Set `ZM_RTMS_SDK_LOG_FILES=true` to have the RTMS wrapper create `./logs` at initialize. The files can total several hundred MB, so in containers mount a volume or an `emptyDir` there.

## Building from Source

The RTMS SDK can be built from source using either Docker (recommended) or local build tools.

### Using Docker (Recommended)

#### Prerequisites
- Docker and Docker Compose
- Zoom RTMS C++ SDK files (contact Zoom for access)
- Task installed (or use Docker's Task installation)

#### Steps
```bash
# Clone the repository
git clone https://github.com/zoom/rtms.git
cd rtms

# Place your SDK library files in the lib/{arch} folder
# For linux-x64:
cp ../librtmsdk.0.2025xxxx/librtmsdk.so.0 lib/linux-x64

# For darwin-arm64 (Apple Silicon):
cp ../librtmsdk.0.2025xxxx/librtmsdk.dylib lib/darwin-arm64

# Place the include files in the proper directory
cp ../librtmsdk.0.2025xxxx/h/* lib/include

# Build using Docker Compose with Task
docker compose run --rm build task build:js    # Build Node.js for linux-x64
docker compose run --rm build task build:py    # Build Python wheel for linux-x64

# Or use convenience services
docker compose run --rm test-js                # Build and test Node.js
docker compose run --rm test-py                # Build and test Python
```

Docker Compose creates **distributable packages** for linux-x64 (prebuilds for Node.js, wheels for Python). Use this when developing on macOS to build Linux packages for distribution.

### Building Locally

#### Prerequisites
- Node.js (>= 22.0.0, LTS recommended)
- Python 3.11+ with pip (for Python build)
- CMake 3.25+
- C/C++ build tools
- Task (go-task) - https://taskfile.dev/installation/
- Zoom RTMS C++ SDK files (contact Zoom for access)

#### Steps
```bash
# Install system dependencies
## macOS
brew install cmake go-task python@3.15 node@26

## Linux
sudo apt update
sudo apt install -y cmake python3-full python3-pip npm
sh -c "$(curl --location https://taskfile.dev/install.sh)" -- -d -b ~/.local/bin

# Clone and set up the repository
git clone https://github.com/zoom/rtms.git
cd rtms

# Place SDK files in the appropriate lib directory
# lib/linux-x64/ or lib/darwin-arm64/

# Verify your environment meets requirements
task doctor

# Setup project (fetches SDK if not present, installs dependencies)
task setup

# Build for specific language and platform
task build:js             # Build Node.js for current platform
task build:js:linux       # Build Node.js for Linux (via Docker)
task build:js:darwin      # Build Node.js for macOS

task build:py             # Build Python for current platform
task build:py:linux       # Build Python wheel for Linux (via Docker)
task build:py:darwin      # Build Python wheel for macOS
```

### Development Commands

The project uses Task (go-task) for build orchestration. Commands follow the pattern: `task <action>:<lang>:<platform>`

```bash
# See all available commands
task --list

# Verify environment
task doctor                   # Check Node, Python, CMake, Docker versions

# Setup project
task setup                    # Fetch SDK and install dependencies

# Build modes
BUILD_TYPE=Debug task build:js    # Build in debug mode
BUILD_TYPE=Release task build:js  # Build in release mode (default)

# Debug logging for C++ SDK callbacks
RTMS_DEBUG=ON task build:js       # Enable verbose callback logging
```

## For Contributors

For detailed contribution guidelines, build instructions, and troubleshooting, see [CONTRIBUTING.md](CONTRIBUTING.md).

## For Maintainers

If you're a maintainer looking to build, test, or publish new releases of the RTMS SDK, please refer to [PUBLISHING.md](PUBLISHING.md)

## License

This project is licensed under the MIT License - see the [LICENSE.md](LICENSE.md) file for details.
