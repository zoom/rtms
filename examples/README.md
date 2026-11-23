# RTMS SDK Examples

Product-specific examples for using the Zoom Real-Time Media Streaming (RTMS) SDK.

## Supported Products

The RTMS SDK works with multiple Zoom products. Choose the product you're working with:

### Zoom Meetings
Real-time streams from Zoom Meetings
- [Quick Start Guide](meetings.md) - Node.js and Python examples

### Zoom Webinars
Broadcast-quality streams from Zoom Webinars
- [Webinars Overview](webinars.md)

### Zoom Video SDK
Custom video experiences with RTMS access
- [Video SDK Overview](videosdk.md)

### Zoom Contact Center
Real-time streams from Zoom Contact Center voice engagements
- [ZCC Overview](zcc.md) - Speaker attribution with `channelId` and engagement events

## Common Features

All products support the same RTMS SDK API:

- **Audio Streaming** - Real-time audio data from participants
- **Video Streaming** - Video frames with metadata
- **Transcripts** - Live transcription data
- **Session Events** - Start, stop, pause, resume notifications
- **Participant Events** - Join, leave, and status updates
- **Webhook Integration** - Easy webhook handling with built-in server and signature verification (`ZM_RTMS_WEBHOOK_SECRET`)
- **Meeting Chat** - Chat messages (Linux, RTMS SDK 2026-11)

## What's New in 1.2

All 1.2 features are opt-in. See the [CHANGELOG](../CHANGELOG.md#120---unreleased) for the full list.

- **Webhook signature verification**: Set `ZM_RTMS_WEBHOOK_SECRET` to your app's Secret Token. Every example here assumes it is set.
- **Connection options**: SRT transport and protobuf messages (Linux, RTMS SDK 2026-11), and application-layer encryption (both platforms). See the [Node.js](node.md#connection-options-srt-protobuf-encryption) and [Python](python.md#connection-options-srt-protobuf-encryption) guides.
- **Meeting chat** (Linux, RTMS SDK 2026-11): `onChatData` / `on_chat_data`. See [Meeting Chat](meetings.md#meeting-chat).
- **ZCC speaker attribution** (Linux, RTMS SDK 2026-11): `metadata.channelId`, plus the `ZccVoiceEventType` and `EventCode` constants. See [ZCC](zcc.md).
- **Reconnection, queue-based ingest, and logging**: See the [Node.js](node.md) and [Python](python.md) guides.

On macOS (RTMS SDK macos-1.0.4), SRT, protobuf, chat, and `channelId` aren't available. Check `rtms.SdkFeatures` (Node.js) or `rtms.SDK_FEATURES` (Python) at runtime.

## Installation

### Node.js
```bash
npm install @zoom/rtms
```

Requirements: Node.js >= 22.0.0 (Node.js 26 LTS recommended)

### Python
```bash
pip install rtms
```

Requirements: Python >= 3.11 (Python 3.14 or 3.15 recommended)

## Quick Start

Choose your product and language:

| Product | Node.js | Python |
|---------|---------|--------|
| **Meetings** | [Quick Start](meetings.md) | [Quick Start](meetings.md) |
| **Webinars** | [Overview](webinars.md) | [Overview](webinars.md) |
| **Video SDK** | [Overview](videosdk.md) | [Overview](videosdk.md) |
| **Contact Center** | [Overview](zcc.md) | [Overview](zcc.md) |
| **API guides** | [Node.js](node.md) | [Python](python.md) |

## Example Files

- **meetings.md** - Comprehensive guide with Node.js and Python examples
- **webinars.md** - Webinars overview (uses same API as Meetings)
- **videosdk.md** - Video SDK overview (uses same API with session events)
- **zcc.md** - Zoom Contact Center overview (same API; `channelId` speaker attribution)
- **node.md** / **python.md** - Language guides: webhook validation, connection options, chat, reconnection, scaling, logging

## Documentation

- [Main README](../README.md) - Installation, setup, troubleshooting
- [API Documentation](https://zoom.github.io/rtms/js/) - Full Node.js API reference
- [PUBLISHING.md](../PUBLISHING.md) - For maintainers
- [CONTRIBUTING.md](../CONTRIBUTING.md) - For contributors

## Support

- **Issues**: [GitHub Issues](https://github.com/zoom/rtms/issues)
- **Discussions**: [GitHub Discussions](https://github.com/zoom/rtms/discussions)
- **Zoom Developers**: [developers.zoom.us](https://developers.zoom.us/)

## Contributing

Have a great example to share? Contributions are welcome! See [CONTRIBUTING.md](../CONTRIBUTING.md) for guidelines.
