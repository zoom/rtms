// Core scenario: every media type and event callback on one stream. Bot A is
// in the meeting before the stream starts; bot B joins after join confirm so
// participant join/leave events are observed live. The drive then exercises
// chat, screen share, camera toggles, local video disable, and RTMS pause/resume.

import { randomBytes } from 'node:crypto';
import { pass, fail, notExercised, na, callbacks, mediaBetween } from '../lib/expect.js';
import { redact } from '../lib/redact.js';

// Values from src/rtms.h (EVENT_TYPE) and the SDK's rtms_common.h.
const EVENT_FIRST_PACKET_TIMESTAMP = 1;
const EVENT_ACTIVE_SPEAKER_CHANGE = 2;
const EVENT_PARTICIPANT_JOIN = 3;
const EVENT_PARTICIPANT_LEAVE = 4;
const SESSION_EVENT_PAUSE = 3;   // session_event::SESSION_PAUSE
const SESSION_EVENT_RESUME = 4;  // session_event::SESSION_RESUME
const USER_EVENT_JOIN = 0;       // user_event::USER_JOIN
const USER_EVENT_LEAVE = 1;      // user_event::USER_LEAVE
const JOIN_OK = 0;

const MEDIA = ['audio', 'video', 'deskshare', 'transcript', 'chat'];
const EVENTS = ['joinConfirm', 'leave', 'sessionUpdate', 'userUpdate', 'participantEvent',
  'activeSpeaker', 'sharing', 'mediaInterrupted', 'participantVideo', 'videoSubscribed', 'eventEx'];

// Packets may still arrive shortly after a stop request; ignore this window.
const GRACE_MS = 1500;
// Packets tolerated after the grace window while media is meant to be stopped.
const STOPPED_TOLERANCE = 3;
// eventEx payloads are truncated by the subject at this length.
const EVENT_EX_TRUNCATE = 2000;

const runs = new WeakMap();
const state = (ctx) => {
  if (!runs.has(ctx)) runs.set(ctx, { bots: {}, errors: {} });
  return runs.get(ctx);
};
const clean = (ctx, value) => redact(value, ctx.cfg?.secrets ?? []);
const timeline = (ctx) => ctx.subject?.timeline ?? [];
const markT = (ctx, name) => (ctx.marks ?? []).find((m) => m.name === name)?.t;
const media = (snap, kind) => snap?.media?.[kind] ?? { count: 0, violations: [], sizeMismatch: 0, texts: [], userIds: [] };
const cbEvents = (ctx, name, since = -Infinity) =>
  timeline(ctx).filter((e) => e.ev === 'cb' && e.name === name && e.t >= since);

// Polls the subject timeline until pred matches an event at or after `since`.
async function waitTimeline(ctx, pred, timeoutMs, since = -Infinity) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const hit = timeline(ctx).find((e) => e.t >= since && pred(e));
    if (hit || Date.now() >= deadline) return hit ?? null;
    await ctx.sleep(250);
  }
}

// Runs a bot action and records its { ok, detail } result for the report.
async function bot(ctx, label, action) {
  const result = await action;
  state(ctx).bots[label] = result;
  ctx.note(`bot ${label}`, clean(ctx, result));
  return result;
}

// Calls a client method; a failure is recorded instead of aborting the drive.
async function tryCall(ctx, label, method, ...args) {
  try {
    return await ctx.subject.call(method, ...args);
  } catch (err) {
    state(ctx).errors[label] = clean(ctx, err?.message ?? String(err));
    ctx.note(`error ${label}`, state(ctx).errors[label]);
    return undefined;
  }
}

function sumBetween(ctx, kinds, t0, t1) {
  return kinds.reduce((n, kind) => n + mediaBetween(timeline(ctx), kind, t0, t1), 0);
}

function mediaCheck(kind) {
  return (snap, ctx) => {
    const m = media(snap, kind);
    const problems = [];
    if (!(m.count > 0)) problems.push('no packets');
    if (m.violations?.length) problems.push(`${m.violations.length} metadata violations: ${JSON.stringify(m.violations.slice(0, 3))}`);
    if (m.sizeMismatch) problems.push(`${m.sizeMismatch} size mismatches`);
    const detail = `${m.count} packets, ${m.bytes ?? 0} bytes${problems.length ? `; ${problems.join('; ')}` : ''}`;
    return problems.length ? fail(clean(ctx, detail)) : pass(detail);
  };
}

export default {
  name: 'core',
  offline: false,
  appliesTo: () => true,

  spec: (ctx) => ({
    scenario: 'core',
    media: ctx.features?.CHAT ? MEDIA : MEDIA.filter((m) => m !== 'chat'),
    events: EVENTS,
    subscribe: [EVENT_FIRST_PACKET_TIMESTAMP],
    logLevel: 'trace',
  }),

  async drive(ctx) {
    const st = state(ctx);
    const wait = (ms) => ctx.sleep(ctx.timeouts(ms));
    st.nonce = `rtms-probe-chat-${randomBytes(6).toString('hex')}`;

    await bot(ctx, 'ensureJoined(1)', ctx.bots.ensureJoined(1));
    await ctx.startStream();
    ctx.mark('joined');
    try {
      // Bot B joins after join confirm → participant join events.
      await bot(ctx, 'ensureJoined(2)', ctx.bots.ensureJoined(2));
      await wait(20000);

      ctx.mark('chat');
      await bot(ctx, 'sendChat(0)', ctx.bots.sendChat(0, st.nonce));
      await wait(8000);

      await bot(ctx, 'startShare(0)', ctx.bots.startShare(0));
      await wait(10000);
      await bot(ctx, 'stopShare(0)', ctx.bots.stopShare(0));

      await bot(ctx, 'cameraOff(1)', ctx.bots.cameraOff(1));
      await wait(5000);
      await bot(ctx, 'cameraOn(1)', ctx.bots.cameraOn(1));
      await wait(5000);

      // Local video disable/enable on the live client.
      await tryCall(ctx, 'enableVideo(false)', 'enableVideo', false);
      ctx.mark('video-off');
      await wait(6000);
      ctx.mark('video-off-end');
      await tryCall(ctx, 'enableVideo(true)', 'enableVideo', true);
      ctx.mark('video-on');
      await wait(6000);
      ctx.mark('video-on-end');

      // RTMS pause/resume through the REST API. Start the quiet window once
      // the SDK reports the pause (or after 10 s without it).
      const pauseT = Date.now();
      await ctx.rtms.pause();
      await waitTimeline(ctx, (e) => e.ev === 'cb' && e.name === 'sessionUpdate' && e.args?.[0] === SESSION_EVENT_PAUSE,
        ctx.timeouts(10000), pauseT);
      ctx.mark('paused');
      await wait(8000);
      ctx.mark('paused-end');
      await ctx.rtms.resume();
      ctx.mark('resumed');
      await wait(8000);
      ctx.mark('resumed-end');

      // Bot B leaves (participant leave), then rejoins for later scenarios.
      await bot(ctx, 'leave(1)', ctx.bots.leave(1));
      await wait(6000);
      await bot(ctx, 'rejoin(1)', ctx.bots.rejoin(1));
    } finally {
      // Read subscriptions while the client is live: Python releases the
      // native client shortly after the leave callback.
      try {
        st.introspection = (await ctx.subject.snapshot())?.introspection ?? null;
      } catch (err) {
        ctx.note('pre-stop snapshot failed', clean(ctx, err?.message ?? String(err)));
      }
      ctx.mark('stop');
      await ctx.stopStream();
    }
    const leave = await waitTimeline(ctx, (e) => e.ev === 'cb' && e.name === 'leave', ctx.timeouts(5000), markT(ctx, 'stop'));
    if (leave) ctx.note('leave reason', leave.args?.[0]);
  },

  expectations: [
    {
      id: 'webhook-delivered',
      level: 'required',
      check: (snap, ctx) => {
        const hooks = timeline(ctx).filter((e) => e.ev === 'webhook' && e.event === 'meeting.rtms_started');
        return hooks.length
          ? pass(`${hooks.length} verified meeting.rtms_started deliveries`)
          : fail('subject never accepted a meeting.rtms_started webhook');
      },
    },
    {
      id: 'join-confirm-ok',
      level: 'required',
      check: (snap) => {
        const reasons = callbacks(snap, 'joinConfirm').map((a) => a[0]);
        if (!reasons.length) return fail('no joinConfirm callback');
        return reasons.includes(JOIN_OK) ? pass(`reasons ${reasons.join(',')}`) : fail(`reasons ${reasons.join(',')}`);
      },
    },
    { id: 'audio-received', level: 'required', check: mediaCheck('audio') },
    { id: 'video-received', level: 'required', check: mediaCheck('video') },
    { id: 'transcript-received', level: 'required', check: mediaCheck('transcript') },
    {
      id: 'chat-received',
      level: 'required',
      check: (snap, ctx) => {
        if (!ctx.features?.CHAT) return na('platform has no chat');
        const st = state(ctx);
        const m = media(snap, 'chat');
        const sent = st.bots['sendChat(0)'];
        if (!(m.count > 0)) {
          return sent?.ok === false
            ? notExercised(clean(ctx, `bot could not send chat: ${sent.detail}`))
            : fail('no chat packets');
        }
        const found = (m.texts ?? []).some((t) => String(t).includes(st.nonce));
        return found ? pass(`${m.count} packets; nonce received`) : fail(`${m.count} packets; nonce not in chat texts`);
      },
    },
    {
      // Partially initialized chat metadata is the known SDK regression case.
      id: 'chat-metadata',
      level: 'required',
      check: (snap, ctx) => {
        if (!ctx.features?.CHAT) return na('platform has no chat');
        const m = media(snap, 'chat');
        if (!(m.count > 0)) return notExercised('no chat packets to check');
        const problems = [];
        if (m.violations?.length) problems.push(`${m.violations.length} metadata violations: ${JSON.stringify(m.violations.slice(0, 3))}`);
        if (m.sizeMismatch) problems.push(`${m.sizeMismatch} size mismatches`);
        return problems.length ? fail(clean(ctx, problems.join('; '))) : pass(`${m.count} packets, metadata valid`);
      },
    },
    { id: 'deskshare-received', level: 'best-effort', check: mediaCheck('deskshare') },
    {
      id: 'transcript-keywords',
      level: 'best-effort',
      check: (snap, ctx) => {
        const words = (ctx.bots?.speechKeywords ?? []).map((w) => String(w).toLowerCase());
        if (!words.length) return notExercised('no speech keywords configured');
        const text = (media(snap, 'transcript').texts ?? []).join(' ').toLowerCase();
        const hits = words.filter((w) => text.includes(w));
        return hits.length ? pass(`matched: ${hits.join(', ')}`) : fail('no speech keyword in transcript texts');
      },
    },
    {
      id: 'active-speaker',
      level: 'required',
      check: (snap) => {
        const ids = new Set(callbacks(snap, 'activeSpeaker').map((a) => a[1]));
        return ids.size >= 1 ? pass(`${ids.size} distinct speakers`) : fail('no activeSpeaker callback');
      },
    },
    {
      id: 'active-speaker-two-bots',
      level: 'best-effort',
      check: (snap) => {
        const ids = new Set(callbacks(snap, 'activeSpeaker').map((a) => a[1]));
        return ids.size >= 2 ? pass(`${ids.size} distinct speakers`) : fail(`${ids.size} distinct speakers (want ≥ 2)`);
      },
    },
    {
      id: 'participant-events',
      level: 'required',
      check: (snap) => {
        const kinds = new Set(callbacks(snap, 'participantEvent').map((a) => a[0]));
        const missing = ['join', 'leave'].filter((k) => !kinds.has(k));
        return missing.length ? fail(`missing participantEvent ${missing.join(', ')}`) : pass('join and leave seen');
      },
    },
    {
      id: 'user-update',
      level: 'required',
      check: (snap) => {
        const ops = new Set(callbacks(snap, 'userUpdate').map((a) => a[0]));
        const missing = [[USER_EVENT_JOIN, 'join'], [USER_EVENT_LEAVE, 'leave']].filter(([op]) => !ops.has(op)).map(([, n]) => n);
        return missing.length ? fail(`missing userUpdate ${missing.join(', ')}`) : pass('USER_JOIN and USER_LEAVE seen');
      },
    },
    {
      id: 'sharing-events',
      level: 'best-effort',
      check: (snap, ctx) => {
        const kinds = new Set(callbacks(snap, 'sharing').map((a) => a[0]));
        const missing = ['start', 'stop'].filter((k) => !kinds.has(k));
        if (!missing.length) return pass('start and stop seen');
        const share = state(ctx).bots['startShare(0)'];
        return share?.ok === false
          ? notExercised(clean(ctx, `bot could not share: ${share.detail}`))
          : fail(`missing sharing ${missing.join(', ')}`);
      },
    },
    {
      id: 'participant-video',
      level: 'best-effort',
      check: (snap) => {
        const states = new Set(callbacks(snap, 'participantVideo').map((a) => Boolean(a[1])));
        const missing = [[true, 'on'], [false, 'off']].filter(([v]) => !states.has(v)).map(([, n]) => n);
        return missing.length ? fail(`missing participantVideo ${missing.join(', ')}`) : pass('on and off seen');
      },
    },
    {
      id: 'enable-video-toggle',
      level: 'required',
      check: (snap, ctx) => {
        const st = state(ctx);
        const err = st.errors['enableVideo(false)'] || st.errors['enableVideo(true)'];
        if (err) return fail(`enableVideo threw: ${err}`);
        const [off, offEnd, on, onEnd] = ['video-off', 'video-off-end', 'video-on', 'video-on-end'].map((n) => markT(ctx, n));
        if ([off, offEnd, on, onEnd].some((t) => t === undefined)) return notExercised('video toggle marks missing');
        const early = mediaBetween(timeline(ctx), 'video', off, off + GRACE_MS);
        const during = mediaBetween(timeline(ctx), 'video', off + GRACE_MS, offEnd);
        const after = mediaBetween(timeline(ctx), 'video', on, onEnd);
        const detail = `disabled: ${early} packets in first ${GRACE_MS} ms, ${during} after; re-enabled: ${after}`;
        return during <= STOPPED_TOLERANCE && after > 0 ? pass(detail) : fail(detail);
      },
    },
    {
      id: 'pause-stops-media',
      level: 'required',
      check: (snap, ctx) => {
        const [t0, t1] = [markT(ctx, 'paused'), markT(ctx, 'paused-end')];
        if (t0 === undefined || t1 === undefined) return notExercised('pause marks missing');
        // Silence only means something if media was flowing right before the pause.
        const before = sumBetween(ctx, MEDIA, markT(ctx, 'video-on') ?? t0 - 6000, t0);
        if (!(before > 0)) return notExercised('no media flowed before the pause');
        const during = sumBetween(ctx, MEDIA, t0 + GRACE_MS, t1);
        const detail = `${before} packets before the pause, ${during} while paused (after ${GRACE_MS} ms grace)`;
        return during <= STOPPED_TOLERANCE ? pass(detail) : fail(detail);
      },
    },
    {
      id: 'resume-restores-media',
      level: 'required',
      check: (snap, ctx) => {
        const [t0, t1] = [markT(ctx, 'resumed'), markT(ctx, 'resumed-end')];
        if (t0 === undefined || t1 === undefined) return notExercised('resume marks missing');
        const audio = mediaBetween(timeline(ctx), 'audio', t0, t1);
        return audio > 0 ? pass(`${audio} audio packets after resume`) : fail('no audio after resume');
      },
    },
    {
      id: 'session-pause-resume',
      level: 'required',
      check: (snap, ctx) => {
        const ops = cbEvents(ctx, 'sessionUpdate').map((e) => ({ op: e.args?.[0], t: e.t }));
        const pause = ops.find((o) => o.op === SESSION_EVENT_PAUSE);
        const resume = pause && ops.find((o) => o.op === SESSION_EVENT_RESUME && o.t >= pause.t);
        const seen = ops.map((o) => o.op).join(',') || 'none';
        return pause && resume ? pass(`sessionUpdate ops: ${seen}`) : fail(`want PAUSE then RESUME; ops: ${seen}`);
      },
    },
    {
      id: 'event-ex-json',
      level: 'required',
      check: (snap) => {
        const entries = callbacks(snap, 'eventEx').map((a) => String(a[0]));
        if (!entries.length) return notExercised('no eventEx callbacks');
        const complete = entries.filter((s) => s.length < EVENT_EX_TRUNCATE);
        const bad = complete.filter((s) => { try { JSON.parse(s); return false; } catch { return true; } });
        const detail = `${entries.length} entries (${entries.length - complete.length} truncated), ${bad.length} unparseable`;
        return bad.length ? fail(`${detail}: ${bad[0].slice(0, 200)}`) : pass(detail);
      },
    },
    {
      id: 'event-subscriptions',
      level: 'required',
      check: (snap, ctx) => {
        const intro = state(ctx).introspection ?? snap?.introspection;
        if (!intro) return notExercised('no introspection data');
        const want = [EVENT_ACTIVE_SPEAKER_CHANGE, EVENT_PARTICIPANT_JOIN, EVENT_PARTICIPANT_LEAVE];
        const missing = want.filter((e) => !(intro.subscribed ?? []).includes(e));
        const failed = intro.failed ?? [];
        const detail = `subscribed [${intro.subscribed}], pending [${intro.pending ?? []}], failed [${failed}]`;
        return !missing.length && !failed.length ? pass(detail) : fail(detail);
      },
    },
    {
      id: 'native-logs',
      level: 'required',
      check: (snap) => {
        const native = snap?.logs?.native ?? 0;
        // Subscriptions made before join are logged as a flush after join confirm.
        const m = snap?.logs?.matches ?? {};
        const subs = (m.subscribe_event ?? 0) + (m['flush pending subscriptions'] ?? 0);
        const detail = `${native} native records, ${subs} subscription flush/subscribe_event`;
        return native > 0 && subs > 0 ? pass(detail) : fail(detail);
      },
    },
    {
      id: 'leave-after-stop',
      level: 'required',
      check: (snap, ctx) => {
        const stop = markT(ctx, 'stop');
        if (stop === undefined) return notExercised('stream was not stopped');
        const leave = cbEvents(ctx, 'leave', stop)[0];
        if (!leave) return fail('no leave callback after stopStream');
        const reason = leave.args?.[0];
        return typeof reason === 'number' ? pass(`StopReason ${reason}`) : fail(`non-numeric leave reason ${reason}`);
      },
    },
  ],
};
