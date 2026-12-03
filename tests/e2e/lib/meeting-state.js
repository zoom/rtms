// Tracks whether this run's meeting is still live. Once the host has started
// it, any of these means the meeting ended:
//   - a subject's onLeave with STOP_REASON MEETING_ENDED (6, src/rtms.h)
//   - meeting.rtms_stopped with stop_reason 6
//   - a REST call answered with code 3000 ("Meeting has not started"), which
//     after the start means the meeting is over (zoom-api.js MeetingEndedError)
// A deliberate end (ctx.endMeeting) is announced with expectEnd() first and
// is not reported as an early end.

import { EventEmitter } from 'node:events';

export const STOP_REASON_MEETING_ENDED = 6;

export function utcTime(t) {
  return `${new Date(t).toISOString().slice(11, 19)} UTC`;
}

export class MeetingState extends EventEmitter {
  constructor() {
    super();
    this.setMaxListeners(100);
    this.hostStartedAt = null;
    this.endExpected = false;
    this.ended = null;           // { t, reason, source, expected }
    this.endedPromise = new Promise((resolve) => { this.resolveEnded = resolve; });
  }

  hostStarted(t = Date.now()) {
    this.hostStartedAt ??= t;
  }

  get started() {
    return this.hostStartedAt !== null;
  }

  // The next end is deliberate (end-meeting scenario, cleanup).
  expectEnd() {
    this.endExpected = true;
  }

  get endedEarly() {
    return Boolean(this.ended && !this.ended.expected);
  }

  // Record that the meeting ended. Ignored before the host started it and after the first end.
  markEnded({ t = Date.now(), reason, source }) {
    if (!this.started || this.ended) return false;
    this.ended = { t, reason, source, expected: this.endExpected };
    this.emit('ended', this.ended);
    this.resolveEnded(this.ended);
    return true;
  }

  // A subject callback: onLeave(6).
  noteLeave(reason, { t = Date.now(), source = 'SDK client' } = {}) {
    if (Number(reason) !== STOP_REASON_MEETING_ENDED) return false;
    return this.markEnded({ t, source, reason: `onLeave reason 6 MEETING_ENDED in the ${source}` });
  }

  // A feed record: meeting.rtms_stopped with stop_reason 6.
  noteStopped(record) {
    if (!record?.ours || record.event !== 'meeting.rtms_stopped' ||
        Number(record.stopReason) !== STOP_REASON_MEETING_ENDED) return false;
    return this.markEnded({ t: record.receivedAt ?? Date.now(), source: 'webhook',
      reason: 'meeting.rtms_stopped stop_reason 6 MEETING_ENDED' });
  }

  // A REST error: MeetingEndedError (code 3000 after the start).
  noteApiError(err) {
    if (err?.name !== 'MeetingEndedError') return false;
    return this.markEnded({ t: err.at ?? Date.now(), source: 'rest',
      reason: `REST ${err.action ? `RTMS ${err.action} ` : ''}answered code 3000 "${err.zoomMessage || 'Meeting has not started'}"` });
  }

  // Resolves with the end record once the meeting ended unexpectedly (never for a deliberate end).
  whenEndedEarly() {
    return this.endedPromise.then((ended) => (ended.expected ? new Promise(() => {}) : ended));
  }

  message() {
    if (!this.ended) return '';
    return `meeting ended at ${utcTime(this.ended.t)} (${this.ended.reason}); the host ended or left the meeting`;
  }
}

// Thrown into a waiting step when the meeting ended under it.
export class MeetingEndedEarly extends Error {
  constructor(state) {
    super(state.message());
    this.name = 'MeetingEndedEarly';
  }
}
