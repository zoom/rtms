// End meeting: end the meeting through the REST API while a stream is live
// and check the client is told why. The runner schedules this scenario last.

import { pass, fail, notExercised } from '../lib/expect.js';
import { redact } from '../lib/redact.js';

// STOP_REASON::MEETING_ENDED in src/rtms.h.
const STOP_REASON_MEETING_ENDED = 6;
const STREAM_MS = 10000;
const LEAVE_WAIT_MS = 30000;

const runs = new WeakMap();
const state = (ctx) => {
  if (!runs.has(ctx)) runs.set(ctx, {});
  return runs.get(ctx);
};
const clean = (ctx, value) => redact(value, ctx.cfg?.secrets ?? []);
const timeline = (ctx) => ctx.subject?.timeline ?? [];

async function waitTimeline(ctx, pred, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const hit = timeline(ctx).find(pred);
    if (hit || Date.now() >= deadline) return hit ?? null;
    await ctx.sleep(250);
  }
}

export default {
  name: 'end-meeting',
  offline: false,
  appliesTo: () => true,
  spec: () => ({ scenario: 'end-meeting', media: ['audio'], events: ['joinConfirm', 'leave', 'sessionUpdate'], logLevel: 'debug' }),

  async drive(ctx) {
    const st = state(ctx);
    // Do not rely on an earlier scenario having left the bots in the meeting.
    ctx.note('bot ensureJoined', clean(ctx, await ctx.bots.ensureJoined(ctx.cfg.run.bots)));
    await ctx.startStream();
    await ctx.sleep(ctx.timeouts(STREAM_MS));
    ctx.mark('end');
    const since = Date.now();
    try {
      await ctx.endMeeting();
      st.ended = true;
    } catch (err) {
      st.endError = clean(ctx, err?.message ?? String(err));
      return;
    }
    const leave = await waitTimeline(ctx, (e) => e.t >= since && e.ev === 'cb' && e.name === 'leave',
      ctx.timeouts(LEAVE_WAIT_MS));
    st.leaveReason = leave ? leave.args?.[0] : undefined;
    // The stopped webhook usually lands with or before the leave callback.
    const stopped = await waitTimeline(ctx, (e) => e.t >= since && e.ev === 'webhook' && e.event === 'meeting.rtms_stopped',
      ctx.timeouts(5000));
    st.rtmsStopped = Boolean(stopped);
    ctx.note('end meeting', { leaveReason: st.leaveReason, rtmsStopped: st.rtmsStopped });
  },

  expectations: [
    {
      id: 'leave-meeting-ended',
      level: 'required',
      check: (snap, ctx) => {
        const st = state(ctx);
        if (st.endError) return fail(`ending the meeting failed: ${st.endError}`);
        if (!st.ended) return notExercised('meeting was not ended');
        if (st.leaveReason === undefined) return fail('no leave callback after the meeting ended');
        return st.leaveReason === STOP_REASON_MEETING_ENDED
          ? pass('StopReason MEETING_ENDED (6)')
          : fail(`StopReason ${st.leaveReason}, want MEETING_ENDED (${STOP_REASON_MEETING_ENDED})`);
      },
    },
    {
      id: 'rtms-stopped-webhook',
      level: 'best-effort',
      check: (snap, ctx) => {
        const st = state(ctx);
        if (!st.ended) return notExercised('meeting was not ended');
        return st.rtmsStopped ? pass('meeting.rtms_stopped delivered') : fail('no meeting.rtms_stopped webhook');
      },
    },
  ],
};
