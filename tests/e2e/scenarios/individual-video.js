// Individual video: with VIDEO_SINGLE_INDIVIDUAL_STREAM no video flows until
// the client subscribes to a participant. Pick a participant with video on,
// subscribe, and check that video for that userId arrives.

import { pass, fail, notExercised } from '../lib/expect.js';
import { redact } from '../lib/redact.js';

// Values from src/rtms.h.
const CONTENT_RAW_VIDEO = 3;
const CODEC_H264 = 7;
const RESOLUTION_HD = 2;
const VIDEO_SINGLE_INDIVIDUAL_STREAM = 4;
const SUBSCRIBE_OK = 0;

const TARGET_WAIT_MS = 30000;
const SUBSCRIBED_WAIT_MS = 15000;
const VIDEO_WAIT_MS = 15000;

const runs = new WeakMap();
const state = (ctx) => {
  if (!runs.has(ctx)) runs.set(ctx, {});
  return runs.get(ctx);
};
const clean = (ctx, value) => redact(value, ctx.cfg?.secrets ?? []);
const timeline = (ctx) => ctx.subject?.timeline ?? [];
const cbs = (ctx, name) => timeline(ctx).filter((e) => e.ev === 'cb' && e.name === name);

async function waitTimeline(ctx, pred, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const hit = timeline(ctx).find(pred);
    if (hit || Date.now() >= deadline) return hit ?? null;
    await ctx.sleep(250);
  }
}

// userIds known to belong to the bots, from callbacks that carry names.
function botUserIds(ctx) {
  const names = new Set(ctx.bots?.names ?? []);
  const ids = new Set();
  for (const e of cbs(ctx, 'activeSpeaker')) if (names.has(e.args?.[2])) ids.add(e.args[1]);
  for (const e of cbs(ctx, 'participantEvent')) {
    for (const p of e.args?.[2] ?? []) if (names.has(p.userName)) ids.add(p.userId);
  }
  return ids;
}

// Prefer a bot whose video is on, then anyone with video on, then any speaker.
function pickTarget(ctx) {
  const bots = botUserIds(ctx);
  const videoOn = new Set();
  for (const e of cbs(ctx, 'participantVideo')) {
    for (const id of e.args?.[0] ?? []) (e.args?.[1] ? videoOn.add(id) : videoOn.delete(id));
  }
  const on = [...videoOn];
  const botOn = on.find((id) => bots.has(id));
  if (botOn !== undefined) return { userId: botOn, source: 'participantVideo (bot)' };
  if (on.length) return { userId: on[0], source: 'participantVideo' };
  const speaker = cbs(ctx, 'activeSpeaker').map((e) => e.args?.[1]).find((id) => id);
  if (speaker !== undefined) return { userId: speaker, source: 'activeSpeaker' };
  const joined = cbs(ctx, 'participantEvent').flatMap((e) => e.args?.[2] ?? []).map((p) => p.userId).find((id) => id);
  return joined !== undefined ? { userId: joined, source: 'participantEvent' } : null;
}

export default {
  name: 'individual-video',
  offline: false,
  appliesTo: () => true,

  spec: () => ({
    scenario: 'individual-video',
    media: ['video'],
    events: ['joinConfirm', 'leave', 'participantVideo', 'videoSubscribed', 'activeSpeaker', 'participantEvent'],
    params: {
      video: {
        contentType: CONTENT_RAW_VIDEO, codec: CODEC_H264, resolution: RESOLUTION_HD,
        dataOpt: VIDEO_SINGLE_INDIVIDUAL_STREAM, fps: 30,
      },
    },
    logLevel: 'debug',
  }),

  async drive(ctx) {
    const st = state(ctx);
    ctx.note('bot ensureJoined(2)', clean(ctx, await ctx.bots.ensureJoined(2)));
    const since = Date.now();
    await ctx.startStream();
    try {
      await waitTimeline(ctx, (e) => e.t >= since && e.ev === 'cb' && e.name === 'participantVideo' && e.args?.[1],
        ctx.timeouts(TARGET_WAIT_MS));
      st.target = pickTarget(ctx);
      ctx.note('target', st.target);
      if (!st.target) return;

      const before = await ctx.subject.snapshot();
      st.videoBefore = before?.media?.video?.count ?? 0;
      const subscribedAt = Date.now();
      try {
        st.subscribeReturn = await ctx.subject.call('subscribeVideo', st.target.userId, true);
      } catch (err) {
        st.subscribeError = clean(ctx, err?.message ?? String(err));
        return;
      }
      const resp = await waitTimeline(ctx, (e) => e.t >= subscribedAt && e.ev === 'cb' && e.name === 'videoSubscribed'
        && e.args?.[0] === st.target.userId, ctx.timeouts(SUBSCRIBED_WAIT_MS));
      st.subscribed = resp ? { status: resp.args?.[1], error: resp.args?.[2] } : null;
      ctx.note('videoSubscribed', clean(ctx, st.subscribed));
      await ctx.sleep(ctx.timeouts(VIDEO_WAIT_MS));
      const after = await ctx.subject.snapshot();
      const v = after?.media?.video ?? {};
      st.video = { count: v.count ?? 0, userIds: v.userIds ?? [], sampleIds: (v.samples ?? []).map((s) => s.userId) };
      ctx.note('video', st.video);
    } finally {
      await ctx.stopStream();
    }
  },

  expectations: [
    {
      id: 'target-found',
      level: 'best-effort',
      check: (snap, ctx) => {
        const t = state(ctx).target;
        return t ? pass(`userId ${t.userId} from ${t.source}`) : fail('no participant with video found');
      },
    },
    {
      id: 'subscribe-call',
      level: 'required',
      check: (snap, ctx) => {
        const st = state(ctx);
        if (!st.target) return notExercised('no participant with video to subscribe to');
        if (st.subscribeError) return fail(`subscribeVideo threw: ${st.subscribeError}`);
        return st.subscribeReturn === false ? fail('subscribeVideo returned false') : pass(`returned ${st.subscribeReturn}`);
      },
    },
    {
      id: 'video-subscribed-status',
      level: 'best-effort',
      check: (snap, ctx) => {
        const st = state(ctx);
        if (!st.target || st.subscribeError) return notExercised('subscribeVideo was not called');
        if (!st.subscribed) return fail('no videoSubscribed callback for the target');
        const { status, error } = st.subscribed;
        return status === SUBSCRIBE_OK ? pass('status 0') : fail(clean(ctx, `status ${status}${error ? `: ${error}` : ''}`));
      },
    },
    {
      id: 'video-for-user',
      level: 'required',
      check: (snap, ctx) => {
        const st = state(ctx);
        // A throwing subscribeVideo already fails 'subscribe-call'.
        if (!st.target || st.subscribeError) return notExercised('subscribeVideo was not called');
        const v = st.video ?? { count: 0, userIds: [], sampleIds: [] };
        const uid = st.target.userId;
        const has = v.userIds.includes(uid) || v.sampleIds.includes(uid);
        const detail = `${v.count} packets (before subscribe: ${st.videoBefore}); userIds ${v.userIds.join(',') || 'none'}`;
        if (has) return pass(detail);
        if (st.subscribed?.status === SUBSCRIBE_OK) return fail(`no video for userId ${uid}; ${detail}`);
        return fail(`subscription not confirmed (videoSubscribed ${st.subscribed ? `status ${st.subscribed.status}` : 'missing'}); ${detail}`);
      },
    },
  ],
};
