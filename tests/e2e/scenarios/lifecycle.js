// Client lifecycle: offline release/uninitialize checks, a stream restart on a
// fresh client, and (Python) one stream per threading tier.

import { pass, fail, notExercised, na } from '../lib/expect.js';
import { redact } from '../lib/redact.js';

const JOIN_OK = 0;
const OFFLINE_CHECKS = ['release-idempotent', 'call-after-release-throws', 'uninitialize-reinitialize'];
// Run last, in its own request: if uninitialize() blocks, only this check is
// lost and the runner replaces the unresponsive subject before the next scenario.
const LAST_CHECK = 'uninitialize-reinitialize';
const TIERS = [
  { tier: 'eventloop', required: true },
  { tier: 'pool', required: false },
  { tier: 'executor', required: true },
  { tier: 'async', required: true },
];
// Thread names the Python subject's tiers deliver audio callbacks on
// (see e2e/probes/python_probe.py).
const TIER_THREADS = {
  eventloop: /^rtms-eventloop$/,
  pool: /^rtms-pool-\d+$/,
  executor: /^rtms-executor_\d+$/,
  async: /^rtms-asyncio$/,
};
// Needs a joined client, so it runs while stream A is live.
const JOINED_CHECK = 'options-after-join-throws';
const TIER_STREAM_MS = 12000;
// The Python subject may only switch tiers in a fresh process.
const NEEDS_FRESH_SUBJECT = /fresh|restart|new (subject|process)|already (running|initiali[sz]ed|started)|cannot (change|switch)/i;

const runs = new WeakMap();
const state = (ctx) => {
  if (!runs.has(ctx)) runs.set(ctx, { tiers: {} });
  return runs.get(ctx);
};
const clean = (ctx, value) => redact(value, ctx.cfg?.secrets ?? []);
const message = (err) => err?.message ?? String(err);
const timeline = (ctx) => ctx.subject?.timeline ?? [];

function streamSpec(scenario, extra = {}) {
  return { scenario, media: ['audio'], events: ['joinConfirm', 'leave'], logLevel: 'debug', ...extra };
}

async function stopQuietly(ctx, record) {
  try {
    await ctx.stopStream();
  } catch (err) {
    record.stopError = clean(ctx, message(err));
  }
}

// Starts a stream on a freshly prepared client and records its stream id and
// the joinConfirm reason seen after the start. `during` runs while it is live.
async function restartStream(ctx, label, during) {
  const record = {};
  const since = Date.now();
  try {
    await ensureSubject(ctx, `stream ${label}`);
    await ctx.subject.request('prepare', { spec: streamSpec('lifecycle') });
    const { streamId } = await ctx.startStream();
    record.streamId = streamId;
    const confirm = timeline(ctx).find((e) => e.ev === 'cb' && e.name === 'joinConfirm' && e.t >= since);
    record.joinReason = confirm?.args?.[0];
    if (during) await during();
  } catch (err) {
    record.error = clean(ctx, message(err));
  }
  await stopQuietly(ctx, record);
  ctx.note(`stream ${label}`, clean(ctx, record));
  return record;
}

// A tier that crashes or hangs the subject is recorded by its own check; give
// the next step a fresh subject so it is still exercised.
async function ensureSubject(ctx, label) {
  const { exited, unresponsive, exitInfo } = ctx.subject;
  if (!exited && !unresponsive) return;
  const why = exited ? `exited (${JSON.stringify(exitInfo)})` : 'stopped answering';
  (state(ctx).restarts ??= []).push(`before ${label}: subject ${why}`);
  await ctx.restartSubject();
}

async function tierStream(ctx, tier) {
  const record = {};
  state(ctx).tiers[tier] = record;
  try {
    await ensureSubject(ctx, `tier ${tier}`);
    await ctx.subject.request('reset');
    await ctx.subject.request('prepare', { spec: streamSpec('lifecycle', { tier }) });
  } catch (err) {
    const text = clean(ctx, message(err));
    if (NEEDS_FRESH_SUBJECT.test(text)) record.declined = text;
    else record.error = text;
    ctx.note(`tier ${tier}`, record);
    return;
  }
  let started = false;
  try {
    await ctx.startStream();
    started = true;
    await ctx.sleep(ctx.timeouts(TIER_STREAM_MS));
    const snap = await ctx.subject.snapshot();
    record.audio = snap?.media?.audio?.count ?? 0;
    record.threads = snap?.threads ?? {};
    record.errors = (snap?.errors ?? []).length;
  } catch (err) {
    record.error = clean(ctx, message(err));
  }
  if (ctx.subject.exited) record.error = `subject crashed: ${JSON.stringify(ctx.subject.exitInfo)}; ${record.error ?? ''}`;
  // Stop RTMS even if the subject died, so the next tier can start a stream.
  if (started) await stopQuietly(ctx, record);
  ctx.note(`tier ${tier}`, clean(ctx, record));
}

function offlineCheck(name) {
  return (snap, ctx) => {
    const st = state(ctx);
    const error = st.lifecycleErrors?.[name];
    if (error) return fail(`lifecycle request failed: ${error}`);
    const item = (st.lifecycle ?? []).find((r) => r.name === name);
    if (!item) return notExercised('subject did not report this check');
    const detail = clean(ctx, item.detail ?? '');
    return item.ok ? pass(detail || 'ok') : fail(detail || 'failed');
  };
}

function tierCheck({ tier }) {
  return (snap, ctx) => {
    if (ctx.lang !== 'python') return na('threading tiers are Python-only');
    const r = state(ctx).tiers[tier];
    if (!r) return notExercised('tier did not run');
    // The tier was not run, so its routing is unverified ('tiers-exercised' lists why).
    if (r.declined) return notExercised(`subject needs a fresh process for this tier (${r.declined})`);
    if (r.error) return fail(r.error);
    const threads = Object.entries(r.threads ?? {}).map(([k, v]) => `${k}: ${[].concat(v).join('|')}`).join('; ');
    const detail = `audio ${r.audio}; threads ${threads || 'none recorded'}`;
    if (!(r.audio > 0)) return fail(clean(ctx, detail));
    // Only audio is checked: joinConfirm/leave are not routed through the executor or async bridge.
    const audioThreads = [].concat(r.threads?.audio ?? []);
    if (audioThreads.length === 0) return fail(clean(ctx, `no audio callback thread recorded; ${detail}`));
    const wrong = audioThreads.filter((n) => !TIER_THREADS[tier].test(n));
    if (wrong.length) return fail(clean(ctx, `audio callbacks on unexpected thread(s) ${wrong.join('|')} for tier ${tier}; ${detail}`));
    return pass(clean(ctx, detail));
  };
}

export default {
  name: 'lifecycle',
  offline: false,
  appliesTo: () => true,
  spec: () => streamSpec('lifecycle'),

  async drive(ctx) {
    const st = state(ctx);
    // Do not rely on an earlier scenario having left the bots in the meeting.
    ctx.note('bot ensureJoined', clean(ctx, await ctx.bots.ensureJoined(ctx.cfg.run.bots)));
    st.lifecycle = [];
    st.lifecycleErrors = {};
    const runChecks = async (checks) => {
      try {
        st.lifecycle.push(...await ctx.subject.request('lifecycle', { checks }));
      } catch (err) {
        for (const name of checks) st.lifecycleErrors[name] = clean(ctx, message(err));
      }
    };
    // Offline checks on fresh clients, each group on a subject with no client.
    const offline = async (checks) => {
      try {
        await ensureSubject(ctx, checks.join(', '));
        await ctx.subject.request('reset');
      } catch (err) {
        for (const name of checks) st.lifecycleErrors[name] = clean(ctx, message(err));
        return;
      }
      await runChecks(checks);
    };

    // Streams and tiers first. The Python offline checks use clients on a side
    // thread, and a later join on another thread can crash the darwin SDK;
    // tier-eventloop is the check that covers that case.
    st.streamA = await restartStream(ctx, 'A', () => runChecks([JOINED_CHECK]));
    st.streamB = await restartStream(ctx, 'B');

    if (ctx.lang === 'python') {
      for (const { tier } of TIERS) await tierStream(ctx, tier);
    }

    await offline(OFFLINE_CHECKS.filter((name) => name !== LAST_CHECK));
    await offline([LAST_CHECK]);
    ctx.note('lifecycle checks', clean(ctx, { results: st.lifecycle, errors: st.lifecycleErrors, restarts: st.restarts }));
  },

  expectations: [
    ...OFFLINE_CHECKS.map((name) => ({ id: name, level: 'required', check: offlineCheck(name) })),
    { id: JOINED_CHECK, level: 'required', check: offlineCheck(JOINED_CHECK) },
    {
      id: 'restart-new-stream-id',
      level: 'required',
      check: (snap, ctx) => {
        const { streamA: a, streamB: b } = state(ctx);
        if (!a || !b) return notExercised('restart did not run');
        if (a.error || b.error) return fail(`stream A: ${a.error ?? 'ok'}; stream B: ${b.error ?? 'ok'}`);
        if (!a.streamId || !b.streamId) return fail('a stream id is missing');
        return a.streamId !== b.streamId ? pass('stream ids differ') : fail('both streams reported the same id');
      },
    },
    {
      id: 'restart-join-confirm',
      level: 'required',
      check: (snap, ctx) => {
        const b = state(ctx).streamB;
        if (!b) return notExercised('restart did not run');
        if (b.error) return fail(b.error);
        return b.joinReason === JOIN_OK ? pass('stream B joinConfirm 0') : fail(`stream B joinConfirm ${b.joinReason}`);
      },
    },
    ...TIERS.map((t) => ({ id: `tier-${t.tier}`, level: t.required ? 'required' : 'best-effort', check: tierCheck(t) })),
    {
      id: 'tiers-exercised',
      level: 'best-effort',
      check: (snap, ctx) => {
        if (ctx.lang !== 'python') return na('threading tiers are Python-only');
        const declined = Object.entries(state(ctx).tiers).filter(([, r]) => r.declined);
        return declined.length
          ? notExercised(declined.map(([tier, r]) => `${tier}: ${r.declined}`).join('; '))
          : pass('every tier ran in this subject');
      },
    },
  ],
};
