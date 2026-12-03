// Node.js language subject for the live RTMS probe (see tests/e2e/PROTOCOL.md).
//
// Runs the binding's own webhook server (rtms.onWebhookEvent) on ZM_RTMS_PORT:
// it is the endpoint behind the developer's tunnel and receives Zoom's
// deliveries. A meeting.rtms_started for this run's meeting (identity from
// `prepare` / `meeting`) is joined with the spec set by `prepare`; any other
// is kept until `join` asks for it. Answers JSON-line commands on stdin.
// stdout carries protocol messages only; everything else goes to stderr.

import { readFileSync } from 'node:fs';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { LineReader, encode } from '../lib/protocol.js';
import { redact } from '../lib/redact.js';
import { sign, signedHeaders, validationResponse } from '../lib/webhook.js';
import { validateMetadata, payloadMagic, summarizeMetadata } from './checks.js';

// The SDK logs through console.log until our sink is installed: keep it off stdout.
console.log = console.error;
console.info = console.error;
console.debug = console.error;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../../..');

const SECRETS = [process.env.ZM_RTMS_SECRET, process.env.ZM_RTMS_CLIENT, process.env.ZM_RTMS_WEBHOOK_SECRET]
  .filter((s) => s && s.length >= 6);

const PORT = Number(process.env.ZM_RTMS_PORT || 8080);
const WEBHOOK_PATH = process.env.ZM_RTMS_PATH || '/';
const LOG_LEVEL = process.env.ZM_RTMS_LOG_LEVEL || 'debug';

const CAP_CALLBACK_ARGS = 50;
const CAP_VIOLATIONS = 20;
const CAP_SAMPLES = 3;
const CAP_USER_IDS = 50;
const CAP_TEXTS = 20;
const CAP_TEXT_CHARS = 300;
const CAP_WARNINGS = 20;
const CAP_LOG_EVENTS = 200;   // per scenario, so a noisy SDK cannot flood the pipe
const CAP_ERRORS = 50;
const CAP_WEBHOOKS = 50;
const CAP_HELD = 20;
const MEDIA_EVENT_INTERVAL_MS = 1000;
// 'flush pending subscriptions': subscriptions made before join are logged when they are sent after join confirm.
const LOG_MATCHES = ['subscribe_event', 'flush pending subscriptions', 'set_option', 'join confirm', 'config'];

// ---------------------------------------------------------------------------
// Output

function send(message) {
  process.stdout.write(encode(redact(message, SECRETS)));
}

function log(message) {
  process.stderr.write(`[node-probe] ${redact(String(message), SECRETS)}\n`);
}

function errorText(err) {
  return err instanceof Error ? err.message : String(err);
}

// ---------------------------------------------------------------------------
// SDK import (after the console redirect above)

let rtms;
try {
  ({ default: rtms } = await import(new URL('../../../build/Release/index.js', import.meta.url).href));
} catch (err) {
  send({ ev: 'error', where: 'import', message: `cannot load build/Release/index.js (run task build:js): ${errorText(err)}` });
  process.exit(1);
}

const FEATURES = { ...(rtms.SdkFeatures || {}) };
const PLATFORM = rtms.SDK_PLATFORM || `${process.platform}-${process.arch}`;

function packageVersion() {
  try {
    return JSON.parse(readFileSync(path.join(REPO, 'package.json'), 'utf8')).version;
  } catch {
    return null;
  }
}

const HELLO = {
  lang: 'node',
  platform: PLATFORM,
  features: FEATURES,
  version: packageVersion(),
  pid: process.pid,
  node: process.versions.node,
};

// ---------------------------------------------------------------------------
// State

const MEDIA = {
  audio: 'onAudioData',
  video: 'onVideoData',
  deskshare: 'onDeskshareData',
  transcript: 'onTranscriptData',
  chat: 'onChatData',
};

// name in spec.events → [Client method, args mapper for the `cb` event]
const EVENTS = {
  joinConfirm: ['onJoinConfirm', (reason) => [reason]],
  leave: ['onLeave', (reason) => [reason]],
  sessionUpdate: ['onSessionUpdate', (op, s) => [op, s && {
    sessionId: s.sessionId, streamId: s.streamId, meetingId: s.meetingId, statTime: s.statTime,
    status: s.status, isActive: s.isActive, isPaused: s.isPaused,
  }]],
  userUpdate: ['onUserUpdate', (op, p) => [op, p && { id: p.id, name: p.name }]],
  participantEvent: ['onParticipantEvent', (kind, ts, list) => [kind, ts,
    (Array.isArray(list) ? list : []).map((p) => ({ userId: p?.userId, userName: p?.userName }))]],
  activeSpeaker: ['onActiveSpeakerEvent', (ts, userId, userName) => [ts, userId, userName]],
  sharing: ['onSharingEvent', (kind, ts, userId, userName) => [kind, ts, userId, userName]],
  mediaInterrupted: ['onMediaConnectionInterrupted', (ts) => [ts]],
  participantVideo: ['onParticipantVideo', (userIds, isOn) => [userIds, isOn]],
  videoSubscribed: ['onVideoSubscribed', (userId, status, error) => [userId, status, error]],
  eventEx: ['onEventEx', (json) => [String(json).slice(0, 2000)]],
};

const PARAM_SETTERS = {
  audio: 'setAudioParams',
  video: 'setVideoParams',
  deskshare: 'setDeskshareParams',
  transcript: 'setTranscriptParams',
};

function freshStats() {
  return {
    media: {},
    callbacks: {},
    logs: { native: 0, matches: Object.fromEntries(LOG_MATCHES.map((m) => [m, 0])), warnings: [] },
    logEvents: 0,
    errors: [],
    webhooks: [],
    rtmsStopped: [],
    ignoredStarts: [],
    options: [],
    registrations: {},
    rate: {},
  };
}

const state = {
  spec: null,
  session: null,      // { client, streamId, joinResult, joinConfirmReason, joined, left, released, ... }
  stats: freshStats(),
  context: null,      // 'selftest' | 'lifecycle' while those commands run
  selftestSeen: new Set(), // nonces of selftest deliveries that reached the webhook callback
  meeting: null,      // this run's meeting: { id, uuids } (from prepare / meeting)
  held: new Map(),    // rtms_stream_id -> { payload, reason, t }: starts not joined on arrival
};

function recordError(where, err) {
  const message = errorText(err);
  if (state.stats.errors.length < CAP_ERRORS) state.stats.errors.push({ where, message, t: Date.now() });
  send({ ev: 'error', where, message });
}

function emptyMedia(kind) {
  const m = {
    count: 0, bytes: 0, firstT: null, lastT: null, sizeMismatch: 0,
    violations: [], samples: [], userIds: [],
  };
  if (kind === 'video' || kind === 'deskshare') m.magic = { ffd8: 0, png: 0, h264: 0, other: 0 };
  if (kind === 'transcript' || kind === 'chat') m.texts = [];
  return m;
}

function mediaStats(kind) {
  if (!state.stats.media[kind]) state.stats.media[kind] = emptyMedia(kind);
  return state.stats.media[kind];
}

// ---------------------------------------------------------------------------
// Logger sink

// Set when the binding's webhook server reports a listen error (e.g. EADDRINUSE).
let serverError = null;

// The binding's webhook server logs every delivery it refuses for its signature.
const REJECTED_RE = /^Webhook signature verification failed \(([^)]+)\)/;

function onLogRecord(record) {
  const stats = state.stats;
  if (record.component === 'webhook' && record.message.startsWith('Server error')) serverError = record.message;
  if (record.component === 'webhook') {
    const rejected = REJECTED_RE.exec(record.message);
    if (rejected) onRejectedDelivery(rejected[1]);
  }
  const native = record.source === 'native';
  if (native) {
    stats.logs.native += 1;
    const text = `${record.component} ${record.message}`.toLowerCase();
    for (const m of LOG_MATCHES) if (text.includes(m)) stats.logs.matches[m] += 1;
  }
  if (record.level <= rtms.LogLevel.WARN && record.level >= rtms.LogLevel.ERROR) {
    const entry = {
      level: record.level === rtms.LogLevel.ERROR ? 'ERROR' : 'WARN',
      component: record.component,
      message: record.message,
      streamId: record.streamId ?? null,
      source: record.source,
    };
    if (state.context) entry.context = state.context;   // provoked by our own checks
    if (stats.logs.warnings.length < CAP_WARNINGS) stats.logs.warnings.push({ ...entry, t: Date.now() });
    if (stats.logEvents < CAP_LOG_EVENTS) {
      stats.logEvents += 1;
      send({ ev: 'log', ...entry });
    }
  }
  // Mirror to stderr for the orchestrator's subject log (TRACE stays out: too chatty).
  if (record.level <= rtms.LogLevel.DEBUG) {
    log(`${record.levelName} ${record.source}/${record.component}${record.streamId ? ` [${record.streamId}]` : ''}: ${record.message}`);
  }
}

function configureLogger(level) {
  rtms.configureLogger({ level, sink: onLogRecord });
}

// ---------------------------------------------------------------------------
// Callbacks

function guard(session, where, fn) {
  return (...args) => {
    if (state.session !== session) return;   // late callback from a replaced client
    try {
      fn(...args);
    } catch (err) {
      recordError(where, err);
    }
  };
}

function trimTrailingUndefined(args) {
  const out = [...args];
  while (out.length && out[out.length - 1] === undefined) out.pop();
  return out;
}

function recordCallback(name, args) {
  const list = (state.stats.callbacks[name] ||= []);
  if (list.length < CAP_CALLBACK_ARGS) list.push(args);
  send({ ev: 'cb', name, t: Date.now(), args });
}

function flushMediaEvent(kind, now) {
  const r = state.stats.rate[kind];
  if (!r || r.count === 0) return;
  send({ ev: 'media', media: kind, t: now, count: r.count, bytes: r.bytes });
  r.count = 0;
  r.bytes = 0;
  r.lastEmit = now;
}

function onMediaPacket(kind, buffer, size, timestamp, metadata) {
  const now = Date.now();
  const m = mediaStats(kind);
  const length = buffer?.length ?? 0;
  m.count += 1;
  m.bytes += length;
  if (m.firstT === null) m.firstT = now;
  m.lastT = now;
  if (size !== length) m.sizeMismatch += 1;

  const problems = validateMetadata(metadata, now, kind);
  if (problems.length && m.violations.length < CAP_VIOLATIONS) {
    m.violations.push({ problems, md: summarizeMetadata(metadata) });
  }
  if (m.samples.length < CAP_SAMPLES) {
    m.samples.push({
      size, timestamp,
      userId: metadata?.userId, userName: metadata?.userName, channelId: metadata?.channelId,
      startTs: metadata?.startTs, endTs: metadata?.endTs,
    });
  }
  const userId = metadata?.userId;
  if (userId !== undefined && m.userIds.length < CAP_USER_IDS && !m.userIds.includes(userId)) m.userIds.push(userId);
  if (m.magic) m.magic[payloadMagic(buffer)] += 1;
  if (m.texts && length) {
    m.texts.push(buffer.toString('utf8').slice(0, CAP_TEXT_CHARS));
    if (m.texts.length > CAP_TEXTS) m.texts.shift();
  }

  const r = (state.stats.rate[kind] ||= { count: 0, bytes: 0, lastEmit: 0 });
  r.count += 1;
  r.bytes += length;
  if (now - r.lastEmit >= MEDIA_EVENT_INTERVAL_MS) flushMediaEvent(kind, now);
}

// Emit the tail of a burst once its 1 s window has passed.
setInterval(() => {
  const now = Date.now();
  for (const [kind, r] of Object.entries(state.stats.rate)) {
    if (r.count && now - r.lastEmit >= MEDIA_EVENT_INTERVAL_MS) flushMediaEvent(kind, now);
  }
}, 250).unref();

// ---------------------------------------------------------------------------
// Session setup from a prepared spec

const TRANSPORT = { websocket: () => rtms.TransportProtocol.WEBSOCKET, srt: () => rtms.TransportProtocol.SRT };
const FORMAT = { json: () => rtms.MessageFormat.JSON, protobuf: () => rtms.MessageFormat.PROTOBUF };

function resolveEnum(table, value, what) {
  if (typeof value === 'number') return value;
  const fn = table[String(value).toLowerCase()];
  if (!fn) throw new Error(`unknown ${what} "${value}"`);
  return fn();
}

// An option throw is "expected" when the spec says so (options.expectThrow:
// true or a list of option names) or the SDK on this platform lacks the feature.
function throwExpected(options, name, value) {
  const declared = options.expectThrow;
  if (declared === true) return true;
  if (Array.isArray(declared)) return declared.includes(name);
  if (declared === false) return false;
  if (name === 'transport') return String(value).toLowerCase() === 'srt' && !FEATURES.SRT;
  if (name === 'format') return String(value).toLowerCase() === 'protobuf' && !FEATURES.PROTOBUF;
  return false;
}

function applyOptions(session, options) {
  const steps = [];
  if (options.transport !== undefined) {
    steps.push(['transport', options.transport,
      () => session.client.setTransportProtocol(resolveEnum(TRANSPORT, options.transport, 'transport'))]);
  }
  if (options.format !== undefined) {
    steps.push(['format', options.format,
      () => session.client.setMessageFormat(resolveEnum(FORMAT, options.format, 'format'))]);
  }
  if (options.ale !== undefined) {
    steps.push(['ale', options.ale, () => session.client.setApplicationLayerEncryption(!!options.ale)]);
  }
  if (options.proxy !== undefined) {
    steps.push(['proxy', options.proxy, () => session.client.setProxy(options.proxy.type, options.proxy.url)]);
  }

  let expectedThrow = false;
  for (const [name, value, fn] of steps) {
    const expected = throwExpected(options, name, value);
    const entry = { option: name, value, expected, ok: true, result: null, error: null };
    try {
      entry.result = jsonSafe(fn());
      if (expected) entry.note = 'expected a throw, call succeeded';
    } catch (err) {
      entry.ok = false;
      entry.error = { name: err?.name ?? 'Error', message: errorText(err), code: err?.code ?? null };
      if (expected) expectedThrow = true;
      else recordError(`option:${name}`, err);
    }
    state.stats.options.push(entry);
  }
  return expectedThrow;
}

function registerCallbacks(session, spec) {
  const { client } = session;
  const reg = state.stats.registrations;

  for (const kind of spec.media || []) {
    mediaStats(kind);
    const ret = client[MEDIA[kind]](guard(session, `cb:${kind}`,
      (buffer, size, timestamp, metadata) => onMediaPacket(kind, buffer, size, timestamp, metadata)));
    reg[kind] = jsonSafe(ret);
    if (kind === 'chat') state.stats.chatSupported = ret !== false;
  }

  // joinConfirm and leave are always observed: the orchestrator waits on them.
  const names = new Set(['joinConfirm', 'leave', ...(spec.events || [])]);
  for (const name of names) {
    const [method, mapArgs] = EVENTS[name];
    const ret = client[method](guard(session, `cb:${name}`, (...raw) => {
      if (name === 'joinConfirm') {
        session.joinConfirmReason = raw[0];
        session.joined = raw[0] === 0;
        session.introspection = introspect(session);
      } else if (name === 'leave') {
        // Keep the subscription state as it was when the session ended.
        session.introspection = introspect(session);
        session.left = true;
        session.leaveReason = raw[0];
      }
      recordCallback(name, trimTrailingUndefined(mapArgs(...raw)));
    }));
    reg[name] = jsonSafe(ret);
  }
}

function releaseSession(session, why) {
  if (!session || session.released) return;
  session.introspection = introspect(session);
  session.released = true;
  try {
    session.client.leave();
  } catch (err) {
    recordError(`release:${why}`, err);
  }
}

function sessionActive(session) {
  return !!session && !session.released && !session.left;
}

function startSession(payload) {
  const streamId = payload?.rtms_stream_id ?? null;
  const spec = state.spec;
  if (!spec) {
    state.stats.ignoredStarts.push({ streamId, reason: 'no prepared spec', t: Date.now() });
    log(`rtms_started for ${streamId} ignored: no prepared spec`);
    return;
  }
  const current = state.session;
  if (sessionActive(current) && current.streamId === streamId) {
    state.stats.ignoredStarts.push({ streamId, reason: 'client already active for stream', t: Date.now() });
    return;
  }
  if (current) releaseSession(current, current.streamId === streamId ? 'restart' : 'new-stream');

  const client = spec.pollInterval !== undefined ? new rtms.Client({ pollInterval: spec.pollInterval }) : new rtms.Client();
  const session = {
    client, streamId, scenario: spec.scenario ?? null, createdT: Date.now(),
    joinResult: null, joinError: null, joinSkipped: null,
    joinConfirmReason: null, joined: false, left: false, leaveReason: null, released: false,
    introspection: null,   // last introspect() result while the client was live
  };
  state.session = session;

  const expectedThrow = applyOptions(session, spec.options || {});

  for (const [kind, params] of Object.entries(spec.params || {})) {
    try {
      client[PARAM_SETTERS[kind]](params);
    } catch (err) {
      recordError(`params:${kind}`, err);
    }
  }
  if (Array.isArray(spec.subscribe) && spec.subscribe.length) {
    try {
      client.subscribeEvent(spec.subscribe);
    } catch (err) {
      recordError('subscribeEvent', err);
    }
  }
  try {
    registerCallbacks(session, spec);
  } catch (err) {
    recordError('register', err);
  }

  if (expectedThrow) {
    session.joinSkipped = 'an option threw as expected';
    log(`not joining ${streamId}: ${session.joinSkipped}`);
    return;
  }
  try {
    session.joinResult = client.join(payload);
  } catch (err) {
    session.joinResult = false;
    session.joinError = { name: err?.name ?? 'Error', message: errorText(err), code: err?.code ?? null };
    recordError('join', err);
  }
}

// ---------------------------------------------------------------------------
// Webhook server (the binding's own)

// ---- this run's meeting ----------------------------------------------------

function setMeeting(meeting) {
  if (meeting === null) {
    state.meeting = null;
    return;
  }
  if (typeof meeting !== 'object') throw new TypeError('meeting must be an object { id, uuids } or null');
  const uuids = Array.isArray(meeting.uuids) ? meeting.uuids.filter((u) => typeof u === 'string' && u) : [];
  state.meeting = { id: meeting.id === undefined || meeting.id === null ? null : String(meeting.id), uuids };
}

// An app only joins streams of the meeting it is working for.
function belongsToMeeting(payload) {
  const m = state.meeting;
  if (!m || !payload) return false;
  if (m.id !== null && payload.meeting_id !== undefined && payload.meeting_id !== null &&
      String(payload.meeting_id) === m.id) return true;
  return typeof payload.meeting_uuid === 'string' && m.uuids.includes(payload.meeting_uuid);
}

function holdStart(streamId, payload, reason, t) {
  if (!streamId) return;
  state.held.delete(streamId);
  state.held.set(streamId, { payload, reason, t });
  while (state.held.size > CAP_HELD) state.held.delete(state.held.keys().next().value);
  state.stats.ignoredStarts.push({ streamId, reason, t });
  log(`rtms_started for ${streamId} not joined: ${reason}; kept until "join"`);
}

// Webhook deliveries the subject's selftest sends to its own server.
function isSelftestPayload(body) {
  return body?.payload?.probe === 'selftest';
}

function bodyHash(body) {
  return createHash('sha256').update(JSON.stringify(body)).digest('hex').slice(0, 16);
}

function onRejectedDelivery(reason) {
  const t = Date.now();
  const message = { ev: 'webhook', accepted: false, status: 401, reason, t };
  if (state.context === 'selftest') message.selftest = true;   // provoked by our own checks
  send(message);
  if (state.stats.webhooks.length < CAP_WEBHOOKS) {
    state.stats.webhooks.push({ accepted: false, status: 401, reason, t, selftest: !!message.selftest });
  }
}

function onWebhook(body) {
  const event = body?.event ?? null;
  const payload = body?.payload && typeof body.payload === 'object' ? body.payload : {};
  const streamId = payload.rtms_stream_id ?? null;
  const t = Date.now();
  const selftest = isSelftestPayload(body);
  if (selftest) {
    const nonce = payload.nonce;
    if (typeof nonce === 'string') state.selftestSeen.add(nonce);
  }

  // Decide before reporting, so the orchestrator sees what the subject did.
  let decision = null;
  if (event === 'meeting.rtms_started' && !selftest) {   // selftest traffic must never join
    if (!belongsToMeeting(payload)) decision = { action: 'held', reason: 'not this run\'s meeting' };
    else if (!state.spec) decision = { action: 'held', reason: 'not prepared' };
    else decision = { action: 'join' };
  }

  // Never report signature or server_urls.
  const message = { ev: 'webhook', accepted: true, event, streamId, meeting_uuid: payload.meeting_uuid ?? null, t };
  if (payload.meeting_id !== undefined) message.meeting_id = payload.meeting_id;
  if (payload.stop_reason !== undefined) message.stop_reason = payload.stop_reason;
  if (payload.operator_id !== undefined) message.operator_id = payload.operator_id;
  if (event === 'meeting.rtms_started') message.bodyHash = bodyHash(body);
  if (decision) Object.assign(message, decision);
  if (selftest) message.selftest = true;
  send(message);
  if (state.stats.webhooks.length < CAP_WEBHOOKS) {
    state.stats.webhooks.push({ accepted: true, event, streamId, t, selftest, ...(decision || {}) });
  }

  try {
    if (decision?.action === 'join') {
      startSession(payload);
    } else if (decision?.action === 'held') {
      holdStart(streamId, payload, decision.reason, t);
    } else if (event === 'meeting.rtms_stopped' && !selftest) {
      state.held.delete(streamId);   // a stopped stream cannot be joined
      state.stats.rtmsStopped.push({ streamId, t, active: state.session?.streamId === streamId });
      if (state.session?.streamId === streamId) state.session.stoppedT = t;
    }
  } catch (err) {
    recordError(`webhook:${event}`, err);
  }
}

function webhookUrl() {
  return `http://127.0.0.1:${PORT}${WEBHOOK_PATH}`;
}

async function waitForServer(timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    if (serverError) throw new Error(serverError);
    try {
      const res = await fetch(webhookUrl(), { method: 'GET', signal: AbortSignal.timeout(1000) });
      // A listen error (EADDRINUSE) is reported before any reply can arrive: a 200 from
      // another process on the port must not count as our server.
      if (serverError) throw new Error(serverError);
      if (res.status === 200) return;
      lastError = new Error(`health check returned ${res.status}`);
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`webhook server on ${webhookUrl()} not reachable: ${errorText(lastError)}`);
}

// ---------------------------------------------------------------------------
// Commands

function jsonSafe(value) {
  if (value === undefined) return null;
  const text = JSON.stringify(value, (_k, v) => {
    if (typeof v === 'bigint') return String(v);
    if (v && v.type === 'Buffer' && Array.isArray(v.data)) return { type: 'Buffer', length: v.data.length };
    if (typeof v === 'function') return undefined;
    return v;
  });
  return text === undefined ? null : JSON.parse(text);
}

function requireClient() {
  const s = state.session;
  if (!s) throw new Error('no client: no meeting.rtms_started has been handled since the last reset');
  return s;
}

function cmdCall({ method, args = [] }) {
  const session = requireClient();
  const { client } = session;
  if (method === 'setParams') {
    const [kind, params] = args;
    const setter = PARAM_SETTERS[kind];
    if (!setter) throw new Error(`setParams: unknown kind "${kind}" (audio, video, deskshare, transcript)`);
    return jsonSafe(client[setter](params));
  }
  if (typeof method !== 'string' || typeof client[method] !== 'function' || method === 'constructor') {
    throw new Error(`unknown Client method "${method}"`);
  }
  if (method === 'leave' || method === 'release') session.introspection = introspect(session);
  const result = client[method](...args);
  if (method === 'leave' || method === 'release') session.released = true;
  return jsonSafe(result);
}

function introspect(session) {
  if (!session) return null;
  const read = (method) => {
    try {
      return jsonSafe(session.client[method]());
    } catch (err) {
      return { error: errorText(err) };
    }
  };
  return {
    subscribed: read('getSubscribedEvents'),
    pending: read('getPendingEvents'),
    failed: read('getFailedSubscriptions'),
  };
}

function cmdSnapshot() {
  const s = state.session;
  const { stats } = state;
  return jsonSafe({
    streamId: s?.streamId ?? null,
    joined: !!s?.joined,
    active: !!s && s.joined && sessionActive(s),
    lang: 'node',
    platform: PLATFORM,
    scenario: state.spec?.scenario ?? null,
    session: s && {
      joinResult: s.joinResult, joinError: s.joinError, joinSkipped: s.joinSkipped,
      joinConfirmReason: s.joinConfirmReason, left: s.left, leaveReason: s.leaveReason,
      released: s.released, stoppedT: s.stoppedT ?? null,
    },
    media: stats.media,
    callbacks: stats.callbacks,
    // Live data while the client is usable; afterwards the state cached when it ended.
    introspection: s && !s.left && !s.released ? introspect(s) : (s?.introspection ?? null),
    logs: stats.logs,
    threads: {},   // Node delivers every callback on the main thread
    errors: stats.errors,
    options: stats.options,
    registrations: stats.registrations,
    chatSupported: stats.chatSupported ?? null,
    webhooks: stats.webhooks,
    rtmsStopped: stats.rtmsStopped,
    ignoredStarts: stats.ignoredStarts,
    meeting: state.meeting,
    heldStarts: [...state.held].map(([streamId, h]) => ({ streamId, reason: h.reason, t: h.t })),
  });
}

function cmdReset({ statsOnly = false } = {}) {
  // statsOnly: clear counters mid-stream, keeping the client and the spec.
  if (statsOnly) {
    state.stats = freshStats();
    return true;
  }
  // A client left over from the previous scenario would keep feeding stats.
  if (state.session) releaseSession(state.session, 'reset');
  state.session = null;
  state.spec = null;
  state.stats = freshStats();
  return true;
}

const KNOWN_MEDIA = Object.keys(MEDIA);
const KNOWN_EVENTS = Object.keys(EVENTS);

function cmdPrepare({ spec, meeting }) {
  if (!spec || typeof spec !== 'object') throw new TypeError('prepare: spec must be an object');
  const badMedia = (spec.media || []).filter((m) => !KNOWN_MEDIA.includes(m));
  if (badMedia.length) throw new Error(`prepare: unknown media ${badMedia.join(', ')} (known: ${KNOWN_MEDIA.join(', ')})`);
  const badEvents = (spec.events || []).filter((e) => !KNOWN_EVENTS.includes(e));
  if (badEvents.length) throw new Error(`prepare: unknown events ${badEvents.join(', ')} (known: ${KNOWN_EVENTS.join(', ')})`);
  const badParams = Object.keys(spec.params || {}).filter((k) => !PARAM_SETTERS[k]);
  if (badParams.length) throw new Error(`prepare: unknown params ${badParams.join(', ')}`);
  if (spec.logLevel) configureLogger(spec.logLevel);
  if (meeting !== undefined) setMeeting(meeting);
  state.spec = spec;
  return true;
}

function cmdMeeting({ meeting }) {
  if (meeting === undefined) throw new TypeError('meeting: payload must have meeting { id, uuids } or null');
  setMeeting(meeting);
  return { ...state.meeting, held: [...state.held.keys()] };
}

// Join a stored rtms_started (one that was not joined on arrival) through the
// same path as a live delivery.
function cmdJoin({ streamId }) {
  const entry = state.held.get(streamId);
  if (!entry) throw new Error(`join: no stored meeting.rtms_started for stream ${streamId}`);
  if (!belongsToMeeting(entry.payload)) {
    throw new Error(`join: the stored rtms_started for stream ${streamId} is not for this run's meeting ` +
      '(send "meeting" with its uuid first)');
  }
  if (!state.spec) throw new Error('join: not prepared (send "prepare" first)');
  state.held.delete(streamId);
  log(`joining stored rtms_started for ${streamId}`);
  startSession(entry.payload);
  const s = state.session;
  return { streamId, joinResult: s?.streamId === streamId ? s.joinResult : null, joinSkipped: s?.joinSkipped ?? null };
}

function cmdLeave() {
  const s = state.session;
  if (!s) return null;
  s.introspection = introspect(s);
  s.released = true;
  return jsonSafe(s.client.leave());
}

// ---- lifecycle -------------------------------------------------------------

// join() on a released client initializes the SDK and then fails before any
// network I/O; the explicit signature avoids needing app credentials.
const OFFLINE_JOIN = {
  meeting_uuid: 'probe-offline-meeting',
  rtms_stream_id: 'probe-offline-stream',
  server_urls: 'wss://probe.offline.zoom.us',
  signature: 'probe-offline-signature',
};

function expectThrow(fn, pattern) {
  try {
    const value = fn();
    return { threw: false, ok: false, detail: `returned ${JSON.stringify(jsonSafe(value))}` };
  } catch (err) {
    const message = errorText(err);
    return { threw: true, ok: !pattern || pattern.test(message), detail: message };
  }
}

const LIFECYCLE = {
  'release-idempotent'() {
    const c = new rtms.Client();
    const first = c.release();
    const second = c.release();
    c.poll();   // must be a no-op after release
    return { ok: first === true && second === true, detail: `release() → ${first}, ${second}; poll() after release did not throw` };
  },

  // SRT and an HTTP proxy cannot be combined, in either order. Checked on
  // clients that never join, so no stream is left unjoined.
  'srt-proxy-rejected'() {
    const pattern = /cannot be combined with a proxy/i;
    const url = 'http://127.0.0.1:9';
    const a = new rtms.Client();
    let srtFirst;
    try {
      a.setTransportProtocol(rtms.TransportProtocol.SRT);
      srtFirst = expectThrow(() => a.setProxy('http', url), pattern);
    } catch (err) {
      srtFirst = { threw: true, ok: false, detail: `setTransportProtocol(SRT) threw: ${errorText(err)}` };
    } finally {
      a.release();
    }
    const b = new rtms.Client();
    let proxyFirst;
    try {
      b.setProxy('http', url);
      proxyFirst = expectThrow(() => b.setTransportProtocol(rtms.TransportProtocol.SRT), pattern);
    } catch (err) {
      proxyFirst = { threw: true, ok: false, detail: `setProxy threw: ${errorText(err)}` };
    } finally {
      b.release();
    }
    return {
      ok: srtFirst.ok && proxyFirst.ok,
      detail: `SRT then proxy: ${srtFirst.detail}; proxy then SRT: ${proxyFirst.detail}`,
    };
  },

  'call-after-release-throws'() {
    const c = new rtms.Client();
    c.release();
    const released = /released/i;
    const results = {
      join: expectThrow(() => c.join(OFFLINE_JOIN), released),
      subscribeEvent: expectThrow(() => c.subscribeEvent([rtms.EVENT_ACTIVE_SPEAKER_CHANGE]), released),
      subscribeVideo: expectThrow(() => c.subscribeVideo(1, true), released),
      setProxy: expectThrow(() => c.setProxy('http', 'http://127.0.0.1:9'), released),
      setTransportProtocol: expectThrow(() => c.setTransportProtocol(rtms.TransportProtocol.WEBSOCKET), released),
    };
    const ok = Object.values(results).every((r) => r.ok);
    const detail = Object.entries(results).map(([k, r]) => `${k}: ${r.threw ? 'threw' : 'no throw'} (${r.detail})`).join('; ');
    return { ok, detail };
  },

  // Cleanup-time uninitialize, with no re-initialize afterwards: the Linux SDK
  // crashes if it is initialized again in the same process.
  'uninitialize-at-cleanup'() {
    if (sessionActive(state.session)) {
      return { ok: false, skipped: true, detail: 'not run: a client is joined (uninitialize would disturb it)' };
    }
    if (state.session) releaseSession(state.session, 'uninitialize');
    const before = rtms.isInitialized();
    if (!before) return { ok: false, skipped: true, detail: 'not run: the SDK was never initialized in this subject' };
    const result = rtms.uninitialize();
    const after = rtms.isInitialized();
    return {
      ok: result === true && after === false,
      detail: `isInitialized: before=${before}, after uninitialize()=${after} (returned ${result})`,
    };
  },

  'options-after-join-throws'() {
    const s = state.session;
    // Same precondition as the Python subject: joinConfirm 0 for the current stream.
    if (!s || s.released || !s.joined) {
      return { ok: false, detail: 'no joined client (no joinConfirm 0 for the current stream)' };
    }
    const pattern = /before join/i;
    const results = {
      setTransportProtocol: expectThrow(() => s.client.setTransportProtocol(rtms.TransportProtocol.WEBSOCKET), pattern),
      setMessageFormat: expectThrow(() => s.client.setMessageFormat(rtms.MessageFormat.JSON), pattern),
      setApplicationLayerEncryption: expectThrow(() => s.client.setApplicationLayerEncryption(false), pattern),
    };
    const ok = Object.values(results).every((r) => r.ok);
    const detail = Object.entries(results).map(([k, r]) => `${k}: ${r.detail}`).join('; ');
    return { ok, detail };
  },
};

function cmdLifecycle({ checks = [] }) {
  state.context = 'lifecycle';
  try {
    return checks.map(runLifecycleCheck);
  } finally {
    state.context = null;
  }
}

function runLifecycleCheck(name) {
  const fn = LIFECYCLE[name];
  if (!fn) return { name, ok: false, detail: `unknown check (known: ${Object.keys(LIFECYCLE).join(', ')})` };
  try {
    return { name, ...fn() };
  } catch (err) {
    return { name, ok: false, detail: `threw: ${errorText(err)}` };
  }
}

// ---- selftest --------------------------------------------------------------

async function post(rawBody, headers) {
  const res = await fetch(webhookUrl(), {
    method: 'POST', headers, body: rawBody, signal: AbortSignal.timeout(5000),
  });
  const text = await res.text();
  return { status: res.status, text };
}

// Raw socket rather than fetch: after a 413 the server closes the connection,
// and an HTTP client still uploading reports EPIPE instead of the status.
// We send exactly `bytes` and never more, so the server has nothing left to
// discard: `declared` sends Content-Length and no body (rejected on headers),
// otherwise the body is streamed chunked (rejected once the count passes the cap).
function postOversize(bytes, { declared }) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(PORT, '127.0.0.1');
    let response = '';
    let done = false;
    const status = () => {
      const match = /^HTTP\/1\.[01] (\d{3})/.exec(response);
      return match ? Number(match[1]) : null;
    };
    const finish = (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      const code = status();
      if (code !== null) resolve({ status: code });
      else reject(err || new Error('connection closed without a response'));
    };
    const timer = setTimeout(() => finish(new Error('no response within 5 s')), 5000);
    socket.on('data', (chunk) => {
      response += chunk.toString('latin1');
      if (status() !== null) finish();
    });
    socket.on('error', finish);
    socket.on('close', () => finish());
    socket.on('connect', () => {
      const head = `POST ${WEBHOOK_PATH} HTTP/1.1\r\nHost: 127.0.0.1:${PORT}\r\nContent-Type: application/json\r\n`;
      if (declared) {
        socket.write(`${head}Content-Length: ${bytes}\r\n\r\n`);
        return;
      }
      socket.write(`${head}Transfer-Encoding: chunked\r\n\r\n`);
      const block = Buffer.alloc(64 * 1024, 0x20);
      for (let left = bytes; left > 0;) {
        const n = Math.min(left, block.length);
        left -= n;
        socket.write(`${n.toString(16)}\r\n`);
        socket.write(n === block.length ? block : block.subarray(0, n));
        socket.write('\r\n');
      }
    });
  });
}

async function runSelftestChecks(vectorsPath) {
  const secret = process.env.ZM_RTMS_WEBHOOK_SECRET || '';
  const results = [];
  const check = async (name, fn) => {
    try {
      const { ok, detail, na } = await fn();
      results.push(na ? { name, ok: null, na, detail } : { name, ok: !!ok, detail });
    } catch (err) {
      results.push({ name, ok: false, detail: `threw: ${errorText(err)}` });
    }
  };
  // Signature checks use the real Secret Token; without it the server does not verify.
  const needSecret = (fn) => async () => (secret
    ? fn()
    : { na: 'ZM_RTMS_WEBHOOK_SECRET not set', detail: 'the webhook server does not verify signatures without a Secret Token' });
  const event = (name, extra = {}) => JSON.stringify({ event: name, event_ts: Date.now(), payload: { probe: 'selftest', ...extra } });
  // Each request carries a nonce; the webhook callback records the ones it sees.
  const nonce = () => randomBytes(8).toString('hex');
  const ranSuffix = (ran) => (ran ? '; callback ran' : '');

  await check('signed-post-200', needSecret(async () => {
    const n = nonce();
    const body = event('probe.selftest', { nonce: n });
    const r = await post(body, signedHeaders(secret, body));
    const ran = state.selftestSeen.has(n);
    return { ok: r.status === 200 && ran, detail: `status ${r.status}; callback ${ran ? 'ran' : 'did not run'}` };
  }));

  await check('forged-signature-401', needSecret(async () => {
    const n = nonce();
    const body = event('probe.selftest', { nonce: n });
    const { timestamp } = sign(secret, body);
    const r = await post(body, {
      'content-type': 'application/json', 'x-zm-request-timestamp': timestamp, 'x-zm-signature': `v0=${'0'.repeat(64)}`,
    });
    const ran = state.selftestSeen.has(n);
    return { ok: r.status === 401 && !ran, detail: `status ${r.status}${ranSuffix(ran)}` };
  }));

  await check('stale-timestamp-401', needSecret(async () => {
    const n = nonce();
    const body = event('probe.selftest', { nonce: n });
    const { timestamp, signature } = sign(secret, body, Math.floor(Date.now() / 1000) - 3600);
    const r = await post(body, {
      'content-type': 'application/json', 'x-zm-request-timestamp': timestamp, 'x-zm-signature': signature,
    });
    const ran = state.selftestSeen.has(n);
    return { ok: r.status === 401 && !ran, detail: `status ${r.status} (timestamp 1 h old)${ranSuffix(ran)}` };
  }));

  await check('missing-signature-401', needSecret(async () => {
    const n = nonce();
    const body = event('probe.selftest', { nonce: n });
    const r = await post(body, { 'content-type': 'application/json' });
    const ran = state.selftestSeen.has(n);
    return { ok: r.status === 401 && !ran, detail: `status ${r.status} without x-zm-signature headers${ranSuffix(ran)}` };
  }));

  await check('url-validation', needSecret(async () => {
    const plainToken = randomBytes(16).toString('base64url');
    const body = JSON.stringify({ event: 'endpoint.url_validation', event_ts: Date.now(), payload: { plainToken } });
    const r = await post(body, signedHeaders(secret, body));
    let json = null;
    try { json = JSON.parse(r.text); } catch { /* reported below */ }
    const expected = validationResponse(secret, plainToken).encryptedToken;
    const ok = r.status === 200 && json?.plainToken === plainToken && json?.encryptedToken === expected;
    return { ok, detail: `status ${r.status}; encryptedToken ${json?.encryptedToken === expected ? 'matches' : 'does not match'} HMAC(secret, plainToken)` };
  }));

  await check('bad-json-400', async () => {
    const body = '{"event": "probe.selftest", ';
    const r = await post(body, secret ? signedHeaders(secret, body) : { 'content-type': 'application/json' });
    return { ok: r.status === 400, detail: `status ${r.status}` };
  });

  await check('missing-event-400', async () => {
    const body = JSON.stringify({ payload: { probe: 'selftest' } });
    const r = await post(body, secret ? signedHeaders(secret, body) : { 'content-type': 'application/json' });
    return { ok: r.status === 400, detail: `status ${r.status}` };
  });

  for (const method of ['GET', 'HEAD']) {
    await check(`${method.toLowerCase()}-200`, async () => {
      const res = await fetch(webhookUrl(), { method, signal: AbortSignal.timeout(5000) });
      await res.arrayBuffer();
      return { ok: res.status === 200, detail: `status ${res.status}` };
    });
  }

  await check('put-405', async () => {
    const res = await fetch(webhookUrl(), { method: 'PUT', body: '{}', signal: AbortSignal.timeout(5000) });
    await res.arrayBuffer();
    return { ok: res.status === 405, detail: `status ${res.status}; Allow: ${res.headers.get('allow')}` };
  });

  await check('oversize-413', async () => {
    const size = 1024 * 1024 + 1;
    const declared = await postOversize(size, { declared: true });
    const streamed = await postOversize(size, { declared: false });
    return {
      ok: declared.status === 413 && streamed.status === 413,
      detail: `1 MiB + 1 byte body: status ${declared.status} (Content-Length), ${streamed.status} (chunked)`,
    };
  });

  // Helper functions against the golden vectors.
  const file = path.resolve(process.cwd(), vectorsPath || path.join(REPO, 'tests/fixtures/webhook_vectors.json'));
  const vectors = JSON.parse(readFileSync(file, 'utf8'));

  await check('verifyWebhookSignature-vectors', async () => {
    const failures = [];
    for (const v of vectors.signatures) {
      const opts = { toleranceSeconds: 0 };
      if (rtms.verifyWebhookSignature(v.body, v.timestamp, v.signature, vectors.secret, opts) !== true) failures.push(`${v.name}: valid rejected`);
      if (rtms.verifyWebhookSignature(Buffer.from(v.body, 'utf8'), v.timestamp, v.signature, vectors.secret, opts) !== true) failures.push(`${v.name}: Buffer body rejected`);
      if (rtms.verifyWebhookSignature(`${v.body} `, v.timestamp, v.signature, vectors.secret, opts) !== false) failures.push(`${v.name}: tampered body accepted`);
      if (rtms.verifyWebhookSignature(v.body, v.timestamp, v.signature, `${vectors.secret}x`, opts) !== false) failures.push(`${v.name}: wrong secret accepted`);
      if (rtms.verifyWebhookSignature(v.body, v.timestamp, v.signature, vectors.secret) !== false) failures.push(`${v.name}: stale timestamp accepted with default tolerance`);
      if (sign(vectors.secret, v.body, v.timestamp).signature !== v.signature) failures.push(`${v.name}: tests/e2e/lib/webhook.js disagrees`);
    }
    return { ok: failures.length === 0, detail: failures.length ? failures.join('; ') : `${vectors.signatures.length} vectors × 5 checks passed` };
  });

  await check('webhookValidationResponse-vector', async () => {
    const { plainToken, encryptedToken } = vectors.url_validation;
    const r = rtms.webhookValidationResponse(plainToken, vectors.secret);
    const bad = expectThrow(() => rtms.webhookValidationResponse('bad:token:value', vectors.secret));
    const ok = r.plainToken === plainToken && r.encryptedToken === encryptedToken && bad.threw;
    return { ok, detail: `encryptedToken ${r.encryptedToken === encryptedToken ? 'matches' : 'differs'}; malformed plainToken ${bad.threw ? 'rejected' : 'accepted'}` };
  });

  await check('generateSignature-format', async () => {
    const args = { client: 'probe-client-id', secret: 'probe-client-secret', uuid: 'probe-uuid==', streamId: 'probe-stream' };
    const sig = rtms.generateSignature(args);
    // generateSignature prefers ZM_RTMS_CLIENT / ZM_RTMS_SECRET over its arguments.
    const clientId = process.env.ZM_RTMS_CLIENT || args.client;
    const clientSecret = process.env.ZM_RTMS_SECRET || args.secret;
    const expected = createHmac('sha256', clientSecret).update(`${clientId},${args.uuid},${args.streamId}`).digest('hex');
    const ok = /^[0-9a-f]{64}$/.test(sig) && sig === expected;
    return { ok, detail: `${/^[0-9a-f]{64}$/.test(sig) ? '64 hex chars' : 'not 64 hex chars'}; ${sig === expected ? 'equals' : 'differs from'} HMAC(secret, "client,uuid,streamId")` };
  });

  return results;
}

async function cmdSelftest({ vectorsPath }) {
  state.context = 'selftest';
  try {
    return await runSelftestChecks(vectorsPath);
  } finally {
    state.context = null;
  }
}

// ---------------------------------------------------------------------------
// Command loop

function shutdown(code) {
  if (state.session) releaseSession(state.session, 'exit');
  process.stdout.write('', () => process.exit(code));
}

const COMMANDS = {
  hello: () => HELLO,
  prepare: cmdPrepare,
  meeting: cmdMeeting,
  join: cmdJoin,
  call: cmdCall,
  snapshot: cmdSnapshot,
  reset: cmdReset,
  leave: cmdLeave,
  lifecycle: cmdLifecycle,
  selftest: cmdSelftest,
  exit: () => true,
};

// Commands run one at a time, in order.
let queue = Promise.resolve();

function handle(request) {
  queue = queue.then(async () => {
    const { id, cmd } = request ?? {};
    try {
      const fn = COMMANDS[cmd];
      if (!fn) throw new Error(`unknown command "${cmd}"`);
      const value = await fn(request);
      send({ ev: 'reply', id, ok: true, value: jsonSafe(value) });
      if (cmd === 'exit') shutdown(0);
    } catch (err) {
      send({ ev: 'reply', id, ok: false, error: { name: err?.name ?? 'Error', message: errorText(err), code: err?.code ?? null } });
    }
  });
}

process.on('uncaughtException', (err) => recordError('uncaughtException', err));
process.on('unhandledRejection', (err) => recordError('unhandledRejection', err));

configureLogger(LOG_LEVEL);
if (!process.env.ZM_RTMS_WEBHOOK_SECRET) log('WARN ZM_RTMS_WEBHOOK_SECRET is not set: webhook signatures are not verified');

try {
  rtms.onWebhookEvent((body) => onWebhook(body));
  await waitForServer();
} catch (err) {
  send({ ev: 'error', where: 'webhook-server', message: errorText(err) });
  process.exit(1);
}

const reader = new LineReader(handle, (line) => log(`ignored non-JSON input: ${line.slice(0, 200)}`));
process.stdin.on('data', (chunk) => reader.push(chunk));
process.stdin.on('end', () => queue.then(() => shutdown(0)));

send({ ev: 'ready', ...HELLO });
log(`ready: ${PLATFORM}, webhook server ${webhookUrl()}`);
