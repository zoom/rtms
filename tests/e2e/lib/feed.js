// Orchestrator-side view of the Zoom webhooks this run's meeting produced.
//
// Zoom delivers webhooks through the developer's tunnel to the active language
// subject's own webhook server (the binding's rtms.onWebhookEvent /
// rtms.on_webhook_event). The subject reports every delivery as a protocol
// `webhook` event; the feed matches those to this run's meeting, tracks the
// stream that is currently running, and lets the runner and scenarios wait
// for events. See tests/e2e/PROTOCOL.md "Webhook path".

import { EventEmitter } from 'node:events';
import { redact } from './redact.js';

const RTMS_STARTED = 'meeting.rtms_started';
const RTMS_STOPPED = 'meeting.rtms_stopped';
const LEARN_WINDOW_MS = 120_000;   // how long after expectStart() an unknown uuid may be adopted

export class Feed extends EventEmitter {
  constructor(cfg = {}, { log = () => {} } = {}) {
    super();
    this.setMaxListeners(100);
    this.secrets = cfg.secrets ?? [];
    this.log = (msg) => log(redact(`[feed] ${msg}`, this.secrets));
    this.history = [];          // every accepted delivery, in arrival order
    this.rejected = [];         // deliveries the subject's webhook server refused (e.g. 401)
    this.duplicates = [];       // re-sent meeting.rtms_started for a running stream
    this.running = new Map();   // rtms_stream_id -> { record, hash } of a start with no rtms_stopped since
    this.meetingId = null;
    this.meetingUuids = new Set();
    this.confirmUuid = null;    // async (uuid) => boolean: does this uuid belong to meetingId?
    this.learnUuid = false;     // an unmatched rtms_started may be confirmed and adopted
    this.learnUntil = 0;
    this.queue = Promise.resolve(); // dispatch order is preserved across async confirmations
  }

  // Identify this run's meeting. uuid (from the create response) is optional.
  // confirm(uuid) -> Promise<boolean> checks through REST that a uuid belongs
  // to meeting `id`; without it, unknown uuids are never adopted.
  setMeeting({ id, uuid, confirm } = {}) {
    this.meetingId = id === undefined || id === null ? null : String(id);
    this.meetingUuids.clear();
    if (uuid) this.meetingUuids.add(uuid);
    this.confirmUuid = typeof confirm === 'function' ? confirm : null;
    this.learnUuid = false;
    this.emit('meeting', this.identity());
  }

  // The meeting identity sent to subjects ('prepare' and 'meeting' commands).
  identity() {
    return this.meetingId === null ? null : { id: this.meetingId, uuids: [...this.meetingUuids] };
  }

  // Add a uuid of this meeting (e.g. from GET /meetings/{id} once it started).
  // Deliveries already received for it become ours and are emitted again.
  addMeetingUuid(uuid) {
    if (!uuid || this.meetingUuids.has(uuid)) return;
    this.meetingUuids.add(uuid);
    this.emit('meeting', this.identity());
    for (const record of this.history) {
      if (!record.ours && record.meetingUuid === uuid) {
        record.ours = true;
        this.#track(record);
        this.emit('event', record);
      }
    }
  }

  // Call before the meeting starts (RTMS may auto-start with it) and before a
  // REST RTMS start. Until this meeting's rtms_started arrives (or the window
  // ends), an rtms_started with an unknown meeting_uuid is adopted if
  // confirm() says it is this meeting's live instance.
  expectStart({ windowMs = LEARN_WINDOW_MS } = {}) {
    this.learnUuid = true;
    this.learnUntil = Date.now() + windowMs;
  }

  isOurs(record = {}) {
    if (this.meetingId !== null && record.meetingId !== undefined && record.meetingId !== null &&
        String(record.meetingId) === this.meetingId) return true;
    return Boolean(record.meetingUuid && this.meetingUuids.has(record.meetingUuid));
  }

  // The stream of this meeting that started and has not stopped (latest first), or null.
  currentStream() {
    let latest = null;
    for (const { record } of this.running.values()) {
      if (!latest || record.receivedAt >= latest.receivedAt) latest = record;
    }
    return latest;
  }

  isRunning(streamId) {
    return this.running.has(streamId);
  }

  // Forget a stream that is known to have stopped without an rtms_stopped here.
  forgetStream(streamId) {
    this.running.delete(streamId);
  }

  // Forget running streams (the meeting ended: none of them can still run).
  clearRunning() {
    this.running.clear();
  }

  // Feed the protocol `webhook` events of a subject into this feed.
  attach(subject) {
    const onMessage = (e) => {
      if (e.ev === 'webhook') this.ingest(e, subject.label);
    };
    subject.on('message', onMessage);
    return () => subject.off('message', onMessage);
  }

  // One subject `webhook` event (see PROTOCOL.md). Selftest traffic is not Zoom's.
  // Returns a promise that settles once the event has been dispatched.
  ingest(e, source = null) {
    if (!e || e.selftest) return this.queue;
    const receivedAt = typeof e.rt === 'number' ? e.rt : Date.now();
    if (e.accepted === false) {
      const record = { accepted: false, status: e.status ?? null, reason: e.reason ?? null, t: e.t ?? receivedAt, receivedAt, source };
      this.rejected.push(record);
      this.log(`${source ?? 'subject'} rejected a webhook delivery (HTTP ${record.status ?? '?'}, ${record.reason ?? 'no reason'})`);
      this.emit('rejected', record);
      return this.queue;
    }
    const record = {
      accepted: true,
      event: e.event ?? null,
      streamId: e.streamId ?? null,
      meetingUuid: e.meeting_uuid ?? null,
      meetingId: e.meeting_id ?? null,
      stopReason: e.stop_reason ?? null,
      operatorId: e.operator_id ?? null,
      bodyHash: e.bodyHash ?? null,
      action: e.action ?? null,
      reason: e.reason ?? null,
      t: e.t ?? receivedAt,
      receivedAt,
      source,
      ours: false,
    };
    this.queue = this.queue
      .then(() => this.#dispatch(record))
      .catch((err) => this.log(`dispatch of ${record.event} failed: ${err?.message ?? String(err)}`));
    return this.queue;
  }

  // Resolve with the first record matching pred: already received ones with
  // receivedAt >= since are checked first, then new arrivals.
  waitFor(pred, timeoutMs, label = 'webhook', { since } = {}) {
    if (since !== undefined) {
      const hit = this.history.find((r) => r.receivedAt >= since && safe(pred, r));
      if (hit) return Promise.resolve(hit);
    }
    return new Promise((resolve, reject) => {
      const onEvent = (record) => {
        if (!safe(pred, record)) return;
        cleanup();
        resolve(record);
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`timed out after ${Math.round(timeoutMs / 1000)} s waiting for ${label}`));
      }, Math.max(0, timeoutMs));
      const cleanup = () => {
        clearTimeout(timer);
        this.off('event', onEvent);
      };
      this.on('event', onEvent);
    });
  }

  // Decide whether an rtms_started with an unknown meeting_uuid is this run's
  // meeting. Never adopts after this meeting's start arrived or the window ended.
  async #maybeLearn(record) {
    if (!this.learnUuid || Date.now() > this.learnUntil || !record.meetingUuid || !this.confirmUuid) return;
    let confirmed = false;
    try {
      confirmed = Boolean(await this.confirmUuid(record.meetingUuid));
    } catch (err) {
      this.log(`could not confirm the meeting of an rtms_started: ${err?.message ?? String(err)}`);
    }
    if (!confirmed || !this.learnUuid) return;
    this.learnUuid = false;
    this.meetingUuids.add(record.meetingUuid);
    this.log('learned the live meeting uuid from an rtms_started confirmed to be this meeting');
    this.emit('meeting', this.identity());
  }

  // Running-stream bookkeeping and duplicate classification for an ours record.
  #track(record) {
    const { event, streamId } = record;
    if (!streamId) return;
    if (event === RTMS_STOPPED) {
      this.running.delete(streamId);
      return;
    }
    if (event !== RTMS_STARTED) return;
    const live = this.running.get(streamId);
    if (!live) {
      this.running.set(streamId, { record, hash: record.bodyHash });
      return;
    }
    // Re-sent for a running stream: an identical body is a retry, a new body a failover.
    record.kind = live.hash && live.hash === record.bodyHash ? 'retry' : 'failover';
    live.hash = record.bodyHash;   // later exact retries of a failover body are retries
    this.duplicates.push(record);
    this.log(`rtms_started re-sent for running stream ${streamId} (${record.kind})`);
    this.emit('duplicate', record);
  }

  async #dispatch(record) {
    if (record.event === RTMS_STARTED) {
      if (this.isOurs(record)) this.learnUuid = false;   // this meeting's start arrived; stop learning
      else await this.#maybeLearn(record);
    }
    record.ours = this.isOurs(record);
    if (record.ours) this.#track(record);
    if (record.event && record.event.startsWith('meeting.rtms_')) {
      this.log(`${record.event} stream ${record.streamId ?? '?'}${record.ours ? '' : ' (another meeting)'}` +
        `${record.stopReason !== null ? ` stop_reason ${record.stopReason}` : ''}` +
        `${record.action ? ` → ${record.source ?? 'subject'} ${record.action}${record.reason ? ` (${record.reason})` : ''}` : ''}`);
    } else {
      this.log(`received ${record.event}`);
    }
    this.history.push(record);
    this.emit('event', record);
  }
}

function safe(pred, value) {
  try {
    return Boolean(pred(value));
  } catch {
    return false;
  }
}
