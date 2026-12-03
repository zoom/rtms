// Connection options: SRT transport, protobuf message format, both together,
// and application-layer encryption (ALE), each on its own stream. Also checks
// the documented rejections: SRT + proxy everywhere, and SRT/protobuf on the
// legacy SDK (no set_option, darwin).

import { pass, fail, notExercised, na } from '../lib/expect.js';
import { redact } from '../lib/redact.js';

const MEDIA = ['audio', 'video', 'transcript'];
// Typed event callbacks too: SRT and protobuf run on signalling protocol V2,
// which identifies events by event_code instead of event_type.
const EVENTS = ['joinConfirm', 'leave', 'sessionUpdate', 'participantEvent', 'activeSpeaker',
  'userUpdate', 'eventEx'];
const RAW_EVENT_SAMPLES = 6;
const STREAM_MS = 15000;
const ERROR_WAIT_MS = 20000;

const VARIANTS = {
  srt: { transport: 'srt' },
  protobuf: { format: 'protobuf' },
  'srt-protobuf': { transport: 'srt', format: 'protobuf' },
  ale: { ale: true },
};

const runs = new WeakMap();
const state = (ctx) => {
  if (!runs.has(ctx)) runs.set(ctx, { variants: {}, rejections: {} });
  return runs.get(ctx);
};
const clean = (ctx, value) => redact(value, ctx.cfg?.secrets ?? []);
const timeline = (ctx) => ctx.subject?.timeline ?? [];
const count = (snap, kind) => snap?.media?.[kind]?.count ?? 0;
const errorText = (e) => (typeof e === 'string' ? e : `${e?.where ?? ''} ${e?.message ?? JSON.stringify(e)}`);

function specFor(options, scenario = 'options') {
  return { scenario, media: MEDIA, events: EVENTS, options, logLevel: 'trace' };
}

// Streams one variant and records its snapshot.
async function streamVariant(ctx, id, options) {
  const st = state(ctx);
  const result = { options };
  st.variants[id] = result;
  try {
    await ctx.subject.request('reset');
    await ctx.subject.request('prepare', { spec: specFor(options) });
    const since = Date.now();
    const { streamId } = await ctx.startStream();
    result.streamId = streamId;
    await ctx.sleep(ctx.timeouts(STREAM_MS));
    result.snap = await ctx.subject.snapshot();
    const cbs = timeline(ctx).filter((e) => e.ev === 'cb' && e.t >= since);
    const named = (name) => cbs.filter((e) => e.name === name);
    result.events = {
      participantJoin: named('participantEvent').filter((e) => e.args?.[0] === 'join').length,
      // Nobody leaves during a variant: any leave is a misread event.
      participantLeave: named('participantEvent').filter((e) => e.args?.[0] === 'leave').length,
      userUpdateLeave: named('userUpdate').filter((e) => e.args?.[0] === 1).length,
      activeSpeaker: named('activeSpeaker').length,
      userUpdateJoin: named('userUpdate').filter((e) => e.args?.[0] === 0).length,
      eventEx: named('eventEx').length,
      rawSamples: named('eventEx').slice(0, RAW_EVENT_SAMPLES).map((e) => String(e.args?.[0] ?? '').slice(0, 300)),
    };
  } catch (err) {
    result.error = clean(ctx, err?.message ?? String(err));
  } finally {
    await stopQuietly(ctx, result);
  }
  ctx.note(`variant ${id}`, clean(ctx, {
    streamId: result.streamId,
    error: result.error,
    audio: count(result.snap, 'audio'),
    video: count(result.snap, 'video'),
    transcript: count(result.snap, 'transcript'),
    setOptionLogs: result.snap?.logs?.matches?.set_option ?? 0,
    events: result.events,
  }));
}

// Option setters that threw, as recorded in snapshot.options by the subject.
const optionErrors = (snap) => (snap?.options ?? []).filter((o) => o && o.ok === false && o.error)
  .map((o) => `option:${o.option} ${o.error.message ?? ''}`);

// Prepares a spec the client must reject and captures the error, whether it
// comes from prepare itself or from client setup when the stream starts.
// expectThrow tells the subject not to join once an option setter throws.
async function expectRejection(ctx, id, options, pattern) {
  const st = state(ctx);
  const result = { options, pattern: String(pattern) };
  st.rejections[id] = result;
  const since = Date.now();
  try {
    await ctx.subject.request('reset');
    try {
      await ctx.subject.request('prepare', { spec: specFor({ ...options, expectThrow: true }) });
    } catch (err) {
      const text = clean(ctx, err?.message ?? String(err));
      if (!pattern.test(text)) throw err;
      result.message = text;
      result.where = 'prepare';
      return;
    }
    await ctx.startStream({ expectJoin: false });
    result.started = true;
    const deadline = Date.now() + ctx.timeouts(ERROR_WAIT_MS);
    while (!result.message && Date.now() < deadline) {
      const ev = timeline(ctx).find((e) => e.ev === 'error' && e.t >= since && pattern.test(errorText(e)));
      if (ev) {
        result.message = clean(ctx, errorText(ev));
        result.where = 'subject error event';
        break;
      }
      const snap = await ctx.subject.snapshot();
      const err = (snap?.errors ?? []).map(errorText).find((t) => pattern.test(t));
      if (err) {
        result.message = clean(ctx, err);
        result.where = 'snapshot errors';
        break;
      }
      const opt = optionErrors(snap).find((t) => pattern.test(t));
      if (opt) {
        result.message = clean(ctx, opt);
        result.where = 'option setter';
        break;
      }
      await ctx.sleep(500);
    }
    result.joined = timeline(ctx).some((e) => e.ev === 'cb' && e.name === 'joinConfirm' && e.t >= since && e.args?.[0] === 0);
  } catch (err) {
    result.driveError = clean(ctx, err?.message ?? String(err));
  } finally {
    if (result.started) await stopQuietly(ctx, result);
    ctx.note(`rejection ${id}`, clean(ctx, result));
  }
}

// Runs a subject lifecycle check that expects a rejection, and records it in
// the same shape as expectRejection.
async function offlineRejection(ctx, id, check) {
  const st = state(ctx);
  const result = { pattern: check };
  st.rejections[id] = result;
  try {
    const [reply] = await ctx.subject.request('lifecycle', { checks: [check] });
    if (reply?.ok) {
      result.message = clean(ctx, reply.detail);
      result.where = 'option setters (no stream)';
    } else {
      result.driveError = clean(ctx, reply?.detail ?? 'no result');
    }
  } catch (err) {
    result.driveError = clean(ctx, err?.message ?? String(err));
  }
  ctx.note(`rejection ${id}`, clean(ctx, result));
}

async function stopQuietly(ctx, result) {
  try {
    await ctx.stopStream();
  } catch (err) {
    result.stopError = clean(ctx, err?.message ?? String(err));
  }
}

function variantMedia(id, { needsOptions }) {
  return (snap, ctx) => {
    if (needsOptions && !ctx.features?.SET_OPTION) return na(`${id} is not supported by this platform's SDK`);
    const v = state(ctx).variants[id];
    if (!v) return notExercised(`${id} variant did not run`);
    if (v.error) return fail(`${id}: ${v.error}`);
    const audio = count(v.snap, 'audio');
    const transcript = count(v.snap, 'transcript');
    const detail = `${id}: audio ${audio}, transcript ${transcript}, video ${count(v.snap, 'video')}`;
    return audio > 0 && transcript > 0 ? pass(detail) : fail(detail);
  };
}

function variantEvents(id, { needsOptions }) {
  return (snap, ctx) => {
    if (needsOptions && !ctx.features?.SET_OPTION) return na(`${id} is not supported by this platform's SDK`);
    const v = state(ctx).variants[id];
    if (!v) return notExercised(`${id} variant did not run`);
    if (v.error) return fail(`${id}: ${v.error}`);
    const e = v.events ?? {};
    const detail = `${id}: participantEvent join ${e.participantJoin ?? 0} leave ${e.participantLeave ?? 0}, ` +
      `userUpdate join ${e.userUpdateJoin ?? 0} leave ${e.userUpdateLeave ?? 0}, ` +
      `activeSpeaker ${e.activeSpeaker ?? 0}, raw events ${e.eventEx ?? 0}`;
    const spurious = (e.participantLeave ?? 0) + (e.userUpdateLeave ?? 0);
    return e.participantJoin > 0 && e.userUpdateJoin > 0 && e.activeSpeaker > 0 && spurious === 0
      ? pass(detail) : fail(detail);
  };
}

function rejection(id, { onlyLegacy = false, onlyOptions = false } = {}) {
  return (snap, ctx) => {
    if (onlyLegacy && ctx.features?.SET_OPTION) return na(`${id} is supported by this platform's SDK`);
    if (onlyOptions && !ctx.features?.SET_OPTION) return na(`${id} needs the options SDK`);
    const r = state(ctx).rejections[id];
    if (!r) return notExercised(`${id} check did not run`);
    if (r.message) return pass(`rejected at ${r.where}: ${r.message}`);
    if (r.driveError) return fail(`no rejection recorded; drive error: ${r.driveError}`);
    return fail(`no error matching ${r.pattern} was recorded${r.joined ? ' and the client joined' : ''}`);
  };
}

export default {
  name: 'options',
  offline: false,
  appliesTo: () => true,
  spec: (ctx) => specFor(ctx.features?.SET_OPTION ? VARIANTS.srt : VARIANTS.ale),

  async drive(ctx) {
    // Do not rely on an earlier scenario having left the bots in the meeting.
    ctx.note('bot ensureJoined', clean(ctx, await ctx.bots.ensureJoined(ctx.cfg.run.bots)));
    if (ctx.features?.SET_OPTION) {
      for (const [id, options] of Object.entries(VARIANTS)) await streamVariant(ctx, id, options);
      // The combination is rejected before any connection, so it is checked on
      // clients that never join: a started stream that no client joins makes
      // the next join in the meeting fail with reason 16.
      await offlineRejection(ctx, 'srt+proxy', 'srt-proxy-rejected');
    } else {
      await expectRejection(ctx, 'srt', VARIANTS.srt, /SRT transport is not supported/i);
      await expectRejection(ctx, 'protobuf', VARIANTS.protobuf, /protobuf message format is not supported/i);
      await streamVariant(ctx, 'ale', VARIANTS.ale);
    }
  },

  expectations: [
    { id: 'srt-media', level: 'required', check: variantMedia('srt', { needsOptions: true }) },
    { id: 'protobuf-media', level: 'required', check: variantMedia('protobuf', { needsOptions: true }) },
    { id: 'srt-protobuf-media', level: 'required', check: variantMedia('srt-protobuf', { needsOptions: true }) },
    { id: 'ale-media', level: 'required', check: variantMedia('ale', { needsOptions: false }) },
    { id: 'srt-events', level: 'required', check: variantEvents('srt', { needsOptions: true }) },
    { id: 'protobuf-events', level: 'required', check: variantEvents('protobuf', { needsOptions: true }) },
    { id: 'srt-protobuf-events', level: 'required', check: variantEvents('srt-protobuf', { needsOptions: true }) },
    { id: 'ale-events', level: 'required', check: variantEvents('ale', { needsOptions: false }) },
    {
      id: 'variants-video',
      level: 'best-effort',
      check: (snap, ctx) => {
        const runsDone = Object.entries(state(ctx).variants).filter(([, v]) => v.snap);
        if (!runsDone.length) return notExercised('no variant streamed');
        const detail = runsDone.map(([id, v]) => `${id}: ${count(v.snap, 'video')}`).join(', ');
        return runsDone.every(([, v]) => count(v.snap, 'video') > 0) ? pass(detail) : fail(detail);
      },
    },
    {
      id: 'set-option-log',
      level: 'best-effort',
      check: (snap, ctx) => {
        if (!ctx.features?.SET_OPTION) return na('legacy SDK has no set_option');
        const runsDone = Object.entries(state(ctx).variants).filter(([, v]) => v.snap);
        if (!runsDone.length) return notExercised('no variant streamed');
        const detail = runsDone.map(([id, v]) => `${id}: ${v.snap?.logs?.matches?.set_option ?? 0}`).join(', ');
        return runsDone.every(([, v]) => (v.snap?.logs?.matches?.set_option ?? 0) > 0) ? pass(detail) : fail(detail);
      },
    },
    { id: 'srt-proxy-rejected', level: 'required', check: rejection('srt+proxy', { onlyOptions: true }) },
    { id: 'srt-not-supported', level: 'required', check: rejection('srt', { onlyLegacy: true }) },
    { id: 'protobuf-not-supported', level: 'required', check: rejection('protobuf', { onlyLegacy: true }) },
  ],
};
