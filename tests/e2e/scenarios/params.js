// Media parameters: each step joins a fresh stream with that step's audio,
// video, deskshare or transcript parameters and checks what arrives. The SDK
// takes media parameters only before join (config() is rejected once the
// session is up), so a step is one stream. The full matrix runs on node/linux;
// other subjects run one step per codec family. Invalid combinations must be
// rejected client-side by both bindings.

import { pass, fail, notExercised, na, mediaBetween } from '../lib/expect.js';
import { redact } from '../lib/redact.js';

// Values from src/rtms.h.
const CONTENT_RAW_AUDIO = 2;
const CONTENT_RAW_VIDEO = 3;
const CODEC = { L16: 1, G711: 2, G722: 3, OPUS: 4, JPG: 5, PNG: 6, H264: 7 };
const SAMPLE_RATE_8K = 0;
const SAMPLE_RATE_16K = 1;
const SAMPLE_RATE_48K = 3;
const CHANNEL_MONO = 1;
const CHANNEL_STEREO = 2;
const AUDIO_MIXED_STREAM = 1;
const AUDIO_MULTI_STREAMS = 2;
const VIDEO_SINGLE_ACTIVE_STREAM = 3;
const RESOLUTION_SD = 1;
const RESOLUTION_HD = 2;
const LANGUAGE_ENGLISH = 9;
const LANGUAGE_SPANISH = 28;
const FRAME_MS = 20;

// How long each step's stream is held after the join.
const HOLD_MS = { audio: 5000, video: 5000, deskshare: 5000, transcript: 15000 };   // transcript: at least one full turn of the bots' speech loop

// G.711 is an 8 kHz codec (the server rejects other rates); the others here run at 16 kHz.
const audio = (codec, dataOpt) => {
  const hz = codec === CODEC.G711 ? 8000 : 16000;
  return {
    contentType: CONTENT_RAW_AUDIO, codec, sampleRate: hz === 8000 ? SAMPLE_RATE_8K : SAMPLE_RATE_16K, channel: CHANNEL_MONO,
    dataOpt, duration: FRAME_MS, frameSize: (hz * FRAME_MS) / 1000,
  };
};
const video = (codec, resolution, fps) => ({
  contentType: CONTENT_RAW_VIDEO, codec, resolution, dataOpt: VIDEO_SINGLE_ACTIVE_STREAM, fps,
});

const OPUS_STEREO = {
  contentType: CONTENT_RAW_AUDIO, codec: CODEC.OPUS, sampleRate: SAMPLE_RATE_48K, channel: CHANNEL_STEREO,
  dataOpt: AUDIO_MULTI_STREAMS, duration: FRAME_MS, frameSize: (48000 * FRAME_MS) / 1000,
};

// `baseline` steps are the binding defaults' families, so their media must
// arrive; the other combinations are best-effort. `reduced` steps form the
// one-per-codec-family set.
const STEPS = [
  { id: 'audio-l16-multi', kind: 'audio', params: audio(CODEC.L16, AUDIO_MULTI_STREAMS), baseline: true, reduced: true },
  { id: 'audio-l16-mixed', kind: 'audio', params: audio(CODEC.L16, AUDIO_MIXED_STREAM) },
  { id: 'audio-g711-mixed', kind: 'audio', params: audio(CODEC.G711, AUDIO_MIXED_STREAM), reduced: true },
  { id: 'audio-g711-multi', kind: 'audio', params: audio(CODEC.G711, AUDIO_MULTI_STREAMS) },
  { id: 'audio-g722-mixed', kind: 'audio', params: audio(CODEC.G722, AUDIO_MIXED_STREAM) },
  { id: 'audio-g722-multi', kind: 'audio', params: audio(CODEC.G722, AUDIO_MULTI_STREAMS), reduced: true },
  { id: 'audio-opus-48k-stereo', kind: 'audio', params: OPUS_STEREO, reduced: true },
  { id: 'video-h264-hd-30', kind: 'video', params: video(CODEC.H264, RESOLUTION_HD, 30), baseline: true, reduced: true },
  { id: 'video-jpg-sd-5', kind: 'video', params: video(CODEC.JPG, RESOLUTION_SD, 5), reduced: true },
  { id: 'video-png-sd-5', kind: 'video', params: video(CODEC.PNG, RESOLUTION_SD, 5), reduced: true },
  { id: 'deskshare-jpg', kind: 'deskshare', reduced: true,
    params: { contentType: CONTENT_RAW_VIDEO, codec: CODEC.JPG, resolution: RESOLUTION_SD, fps: 5 } },
  { id: 'transcript-en', kind: 'transcript', params: { srcLanguage: LANGUAGE_ENGLISH, enableLid: false }, baseline: true, reduced: true },
  { id: 'transcript-en-lid', kind: 'transcript', params: { srcLanguage: LANGUAGE_ENGLISH, enableLid: true } },
  { id: 'transcript-es', kind: 'transcript', params: { srcLanguage: LANGUAGE_SPANISH, enableLid: false } },
  { id: 'transcript-es-lid', kind: 'transcript', params: { srcLanguage: LANGUAGE_SPANISH, enableLid: true }, reduced: true },
];

// Combinations the bindings must reject before anything reaches the SDK.
const INVALID = [
  { id: 'invalid-opus-16k', kind: 'audio', pattern: /OPUS.*48/i,
    params: { ...OPUS_STEREO, sampleRate: SAMPLE_RATE_16K, frameSize: (16000 * FRAME_MS) / 1000 } },
  { id: 'invalid-jpg-30fps', kind: 'video', pattern: /fps/i,
    params: video(CODEC.JPG, RESOLUTION_SD, 30) },
];

const EXPECTED_MAGIC = { [CODEC.JPG]: 'ffd8', [CODEC.PNG]: 'png', [CODEC.H264]: 'h264' };

const runs = new WeakMap();
const state = (ctx) => {
  if (!runs.has(ctx)) runs.set(ctx, { steps: {}, invalid: {} });
  return runs.get(ctx);
};
const clean = (ctx, value) => redact(value, ctx.cfg?.secrets ?? []);
const fullMatrix = (ctx) => ctx.lang === 'node' && ctx.platform === 'linux';
const stepsFor = (ctx) => (fullMatrix(ctx) ? STEPS : STEPS.filter((s) => s.reduced));

// The spec for one step: only that media type, with the step's parameters.
function stepSpec(step) {
  return {
    scenario: 'params',
    media: [step.kind],
    events: ['joinConfirm', 'leave'],
    params: { [step.kind]: step.params },
    logLevel: 'debug',
  };
}

async function runStep(ctx, step, during) {
  const result = {};
  state(ctx).steps[step.id] = result;
  ctx.mark(`step:${step.id}`);
  try {
    await ctx.subject.request('reset');
    await ctx.subject.request('prepare', { spec: stepSpec(step) });
    await ctx.startStream();
  } catch (err) {
    result.error = clean(ctx, err?.message ?? String(err));
  }
  result.t0 = Date.now();
  if (during && !result.error) await during();
  await ctx.sleep(ctx.timeouts(HOLD_MS[step.kind]));
  result.t1 = Date.now();
  const snap = await ctx.subject.snapshot();
  try {
    await ctx.stopStream();
  } catch (err) {
    result.stopError = clean(ctx, err?.message ?? String(err));
  }
  result.media = snap?.media?.[step.kind] ?? { count: 0 };
  const m = result.media;
  ctx.note(`step ${step.id}`, clean(ctx, {
    error: result.error,
    count: m.count,
    avgBytes: m.count ? Math.round((m.bytes ?? 0) / m.count) : 0,
    userIds: m.userIds,
    magic: m.magic,
    text: m.texts?.at?.(-1),
  }));
}

function stepCheck(step) {
  return (snap, ctx) => {
    if (!stepsFor(ctx).includes(step)) return na('reduced matrix (the full matrix runs on node/linux)');
    const r = state(ctx).steps[step.id];
    if (!r) return notExercised('step did not run');
    if (r.error) return fail(`stream with these parameters failed: ${r.error}`);
    const m = r.media ?? {};
    // The timeline is a cross-check in case the snapshot was cleared early.
    const seen = Math.max(m.count ?? 0, mediaBetween(ctx.subject?.timeline ?? [], step.kind, r.t0, r.t1));
    if (!(seen > 0)) return fail(`no ${step.kind} packets on the stream joined with these parameters`);
    const problems = [];
    if (step.kind === 'audio') {
      const ids = [...(m.userIds ?? []), ...(m.samples ?? []).map((s) => s.userId)];
      // A mixed stream identifies no speaker (userId 0 or -1); multi streams carry participants' userIds.
      const noSpeaker = (id) => id === 0 || id === -1;
      if (step.params.dataOpt === AUDIO_MIXED_STREAM && ids.some((id) => !noSpeaker(id))) {
        problems.push(`mixed stream should not identify a speaker, saw userId ${[...new Set(ids)].join(',')}`);
      }
      if (step.params.dataOpt === AUDIO_MULTI_STREAMS && ids.length && ids.every(noSpeaker)) {
        problems.push(`multi streams should carry participant userIds, saw only ${[...new Set(ids)].join(',')}`);
      }
    }
    if (step.kind === 'video' || step.kind === 'deskshare') {
      const want = EXPECTED_MAGIC[step.params.codec];
      if (want && !((m.magic ?? {})[want] > 0)) problems.push(`no ${want} payloads (magic ${JSON.stringify(m.magic ?? {})})`);
    }
    const detail = `${seen} packets${problems.length ? `; ${problems.join('; ')}` : ''}`;
    if (problems.length) return fail(clean(ctx, detail));
    return pass(detail);
  };
}

function invalidCheck(combo) {
  return (snap, ctx) => {
    const r = state(ctx).invalid[combo.id];
    if (!r) return notExercised('check did not run');
    if (!r.error) return fail('setParams accepted an invalid combination');
    return combo.pattern.test(r.error) ? pass(r.error) : fail(`unexpected error: ${r.error}`);
  };
}

export default {
  name: 'params',
  offline: false,
  appliesTo: () => true,

  // The first step's spec: the invalid-combination checks need a client.
  spec: () => stepSpec(STEPS[0]),

  async drive(ctx) {
    const st = state(ctx);
    // Do not rely on an earlier scenario having left the bots in the meeting.
    ctx.note('bot ensureJoined', clean(ctx, await ctx.bots.ensureJoined(ctx.cfg.run.bots)));
    // Invalid combinations are rejected by the binding's own validation, before anything reaches
    // the SDK. The calls need a client, so they run on the first step's stream.
    const checkInvalid = async () => {
      for (const combo of INVALID) {
        try {
          await ctx.subject.call('setParams', combo.kind, combo.params);
          st.invalid[combo.id] = {};
        } catch (err) {
          st.invalid[combo.id] = { error: clean(ctx, err?.message ?? String(err)) };
        }
        ctx.note(combo.id, st.invalid[combo.id]);
      }
    };

    let first = true;
    for (const step of stepsFor(ctx)) {
      const sharing = step.kind === 'deskshare';
      if (sharing) {
        const share = await ctx.bots.startShare(0);
        ctx.note('bot startShare(0)', clean(ctx, share));
        await ctx.sleep(ctx.timeouts(3000));
      }
      await runStep(ctx, step, first ? checkInvalid : null);
      first = false;
      if (sharing) ctx.note('bot stopShare(0)', clean(ctx, await ctx.bots.stopShare(0)));
    }
  },

  expectations: [
    ...INVALID.map((combo) => ({ id: combo.id, level: 'required', check: invalidCheck(combo) })),
    ...STEPS.map((step) => ({
      id: `step-${step.id}`,
      level: step.baseline ? 'required' : 'best-effort',
      check: stepCheck(step),
    })),
  ],
};
