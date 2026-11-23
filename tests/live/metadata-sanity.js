/**
 * Live metadata sanity check (Node.js) — run against a real Zoom meeting.
 *
 * Joins every RTMS stream started via webhook with ALL media types (audio,
 * video, deskshare, transcript, chat) and validates the metadata attached to
 * every packet. The 2026-11 Linux SDK was observed to pass uninitialized
 * metadata for some media types (notably chat); this test FAILS (exit 1) if
 * any media type delivers garbage, so the SDK team can be notified.
 *
 * Usage (needs .env with ZM_RTMS_CLIENT / ZM_RTMS_SECRET and a webhook tunnel):
 *   task test:live:js            # or: task test:live:js:linux (new SDK)
 *
 * During the meeting: speak, turn a camera on, share your screen and send at
 * least one chat message, then stop RTMS (or press Ctrl+C).
 *
 * Options (env):
 *   RTMS_LIVE_TRANSPORT=srt       use SRT transport (2026-11 SDK)
 *   RTMS_LIVE_FORMAT=protobuf     use protobuf message format (2026-11 SDK)
 *   RTMS_LIVE_ALE=true            enable application-layer encryption
 *   RTMS_LIVE_DURATION=<seconds>  stop automatically after N seconds
 *   RTMS_LIVE_REQUIRE=chat,audio  media types that must be exercised (default: chat)
 */
import rtms from '../../build/Release/index.js';

const NOW_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_STRING = 512;
const MEDIA = ['audio', 'video', 'deskshare', 'transcript', 'chat'];

const stats = Object.fromEntries(MEDIA.map((m) => [m, { packets: 0, violations: [], samples: [] }]));
const knownUserIds = new Set();
const clients = new Map();

function checkString(name, value, problems) {
  if (typeof value !== 'string') { problems.push(`${name} is ${typeof value}`); return; }
  if (value.length > MAX_STRING) problems.push(`${name} too long (${value.length})`);
  if (value.includes('�')) problems.push(`${name} contains invalid UTF-8 (U+FFFD)`);
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) problems.push(`${name} contains control characters`);
}

function checkTimestamp(name, value, problems) {
  if (typeof value !== 'number' || !Number.isFinite(value)) { problems.push(`${name} not a number`); return; }
  if (value !== 0 && Math.abs(Date.now() - value) > NOW_WINDOW_MS) problems.push(`${name}=${value} is not within 24h of now`);
}

/** Returns a list of problems; empty means the metadata looks sane. */
export function validateMetadata(md) {
  const problems = [];
  if (!md || typeof md !== 'object') return ['metadata missing'];
  checkString('userName', md.userName, problems);
  if (!Number.isInteger(md.userId)) problems.push(`userId not an integer (${md.userId})`);
  if (md.channelId !== undefined) checkString('channelId', md.channelId, problems);
  checkTimestamp('startTs', md.startTs, problems);
  checkTimestamp('endTs', md.endTs, problems);
  if (md.startTs && md.endTs && md.endTs < md.startTs) problems.push(`endTs < startTs (${md.endTs} < ${md.startTs})`);
  const ai = md.aiInterpreter;
  if (ai) {
    if (!Array.isArray(ai.targets) || ai.targets.length > 100) problems.push('aiInterpreter.targets invalid');
    if (ai.voiceCloneConsent !== undefined && ![0, 1].includes(ai.voiceCloneConsent)) {
      problems.push(`aiInterpreter.voiceCloneConsent=${ai.voiceCloneConsent} (expected 0/1)`);
    }
    for (const t of ai.targets || []) {
      checkString('aiInterpreter.targets[].voiceId', t.voiceId, problems);
      checkString('aiInterpreter.targets[].engine', t.engine, problems);
    }
  }
  return problems;
}

function record(media, md, size) {
  const s = stats[media];
  s.packets += 1;
  const problems = validateMetadata(md);
  if (md && Number.isInteger(md.userId) && md.userId > 0 && (media === 'audio' || media === 'transcript')) {
    knownUserIds.add(md.userId);
  }
  if (problems.length && s.violations.length < 20) s.violations.push({ problems, md });
  if (s.samples.length < 3) s.samples.push({ size, userId: md?.userId, userName: md?.userName, channelId: md?.channelId, startTs: md?.startTs, endTs: md?.endTs });
}

function report() {
  const required = (process.env.RTMS_LIVE_REQUIRE || 'chat').split(',').map((x) => x.trim()).filter(Boolean);
  let failed = false;
  console.log('\n================ RTMS live metadata sanity report ================');
  console.log(`platform=${rtms.SDK_PLATFORM} features=${JSON.stringify(rtms.SdkFeatures)}`);
  for (const media of MEDIA) {
    const s = stats[media];
    const status = s.packets === 0 ? 'NOT EXERCISED' : s.violations.length ? 'FAIL' : 'PASS';
    if (status === 'FAIL') failed = true;
    if (status === 'NOT EXERCISED' && required.includes(media)) failed = true;
    console.log(`\n[${status}] ${media}: ${s.packets} packet(s), ${s.violations.length} with invalid metadata`);
    for (const sample of s.samples) console.log('   sample', JSON.stringify(sample));
    for (const v of s.violations.slice(0, 5)) console.log('   VIOLATION', v.problems.join('; '), JSON.stringify(v.md));
    if (media === 'chat' && s.packets) {
      const unknown = s.samples.filter((x) => x.userId > 0 && !knownUserIds.has(x.userId));
      if (unknown.length) console.log(`   note: chat userId(s) ${unknown.map((x) => x.userId).join(',')} never seen in audio/transcript`);
    }
  }
  console.log(`\nResult: ${failed ? 'FAIL' : 'PASS'}${failed ? ' — share this output with the RTMS SDK team' : ''}`);
  console.log('==================================================================\n');
  process.exit(failed ? 1 : 0);
}

rtms.onWebhookEvent(({ event, payload }) => {
  const streamId = payload?.rtms_stream_id;
  if (event === 'meeting.rtms_stopped') {
    clients.get(streamId)?.leave();
    clients.delete(streamId);
    if (clients.size === 0) report();
    return;
  }
  if (event !== 'meeting.rtms_started' || clients.has(streamId)) return;

  const client = new rtms.Client();
  clients.set(streamId, client);

  if (process.env.RTMS_LIVE_TRANSPORT === 'srt') client.setTransportProtocol(rtms.TransportProtocol.SRT);
  if (process.env.RTMS_LIVE_FORMAT === 'protobuf') client.setMessageFormat(rtms.MessageFormat.PROTOBUF);
  if (process.env.RTMS_LIVE_ALE === 'true') client.setApplicationLayerEncryption(true);

  client.onAudioData((_b, size, _ts, md) => record('audio', md, size));
  client.onVideoData((_b, size, _ts, md) => record('video', md, size));
  client.onDeskshareData((_b, size, _ts, md) => record('deskshare', md, size));
  client.onTranscriptData((_b, size, _ts, md) => record('transcript', md, size));
  if (!client.onChatData((buf, size, _ts, md) => {
    record('chat', md, size);
    console.log(`[chat] ${buf.toString('utf8').slice(0, 200)}`);
  })) {
    console.log('chat is not supported on this platform; chat will be reported as NOT EXERCISED');
  }
  client.onActiveSpeakerEvent((_ts, userId) => userId > 0 && knownUserIds.add(userId));
  client.onParticipantEvent((_e, _ts, participants) => participants.forEach((p) => p.userId > 0 && knownUserIds.add(p.userId)));

  client.join(payload);
  console.log(`Joined stream ${streamId}. Speak, enable video, share screen and send a chat message, then stop RTMS.`);
});

process.on('SIGINT', report);
if (process.env.RTMS_LIVE_DURATION) setTimeout(report, Number(process.env.RTMS_LIVE_DURATION) * 1000);
