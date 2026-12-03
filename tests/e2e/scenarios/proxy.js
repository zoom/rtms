// HTTP proxy: stream over websocket through the probe's local CONNECT proxy,
// then drop every proxied connection and observe how the SDK and Zoom react.

import { pass, fail, notExercised, mediaBetween } from '../lib/expect.js';
import { redact } from '../lib/redact.js';

const MEDIA = ['audio', 'video', 'transcript'];
const STREAM_MS = 15000;
const AFTER_DROP_MS = 30000;
// Media counted as "resumed" only after the drop has had time to take effect.
const RECOVERY_OFFSET_MS = 5000;

const runs = new WeakMap();
const state = (ctx) => {
  if (!runs.has(ctx)) runs.set(ctx, {});
  return runs.get(ctx);
};
const clean = (ctx, value) => redact(value, ctx.cfg?.secrets ?? []);
const timeline = (ctx) => ctx.subject?.timeline ?? [];

// ctx.proxy.connections may be a number, a collection, or a getter function.
function connectionCount(proxy) {
  const c = typeof proxy?.connections === 'function' ? proxy.connections() : proxy?.connections;
  if (Array.isArray(c)) return c.length;
  if (c instanceof Set || c instanceof Map) return c.size;
  if (c && typeof c === 'object') return Number(c.total ?? c.count ?? 0);
  return Number(c) || 0;
}

function specFor(ctx, proxyUrl) {
  const options = { transport: 'websocket' };
  if (proxyUrl) options.proxy = { type: 'http', url: proxyUrl };
  return {
    scenario: 'proxy',
    media: MEDIA,
    events: ['joinConfirm', 'leave', 'sessionUpdate', 'mediaInterrupted'],
    options,
    logLevel: 'debug',
  };
}

export default {
  name: 'proxy',
  offline: false,
  appliesTo: () => true,
  // The proxy URL is only known once the proxy is listening, so drive
  // prepares the real spec after ctx.proxy.start().
  spec: (ctx) => specFor(ctx, null),

  async drive(ctx) {
    const st = state(ctx);
    // Do not rely on an earlier scenario having left the bots in the meeting.
    ctx.note('bot ensureJoined', clean(ctx, await ctx.bots.ensureJoined(ctx.cfg.run.bots)));
    await ctx.proxy.start();
    let started = false;
    try {
      const url = ctx.proxy.url(ctx.platform);
      st.proxyUrl = clean(ctx, url);
      await ctx.subject.request('prepare', { spec: specFor(ctx, url) });
      await ctx.startStream();
      started = true;
      await ctx.sleep(ctx.timeouts(STREAM_MS));
      st.connections = connectionCount(ctx.proxy);
      const snap = await ctx.subject.snapshot();
      st.before = Object.fromEntries(MEDIA.map((m) => [m, snap?.media?.[m]?.count ?? 0]));
      ctx.note('proxy before drop', { connections: st.connections, media: st.before });

      ctx.mark('drop');
      st.dropT = Date.now();
      await ctx.proxy.dropAll();
      await ctx.sleep(ctx.timeouts(AFTER_DROP_MS));
      st.endT = Date.now();

      const after = timeline(ctx).filter((e) => e.t >= st.dropT);
      const cb = (name) => after.filter((e) => e.ev === 'cb' && e.name === name);
      st.observed = {
        mediaInterrupted: cb('mediaInterrupted').length,
        rtmsInterrupted: after.filter((e) => e.ev === 'webhook' && e.event === 'meeting.rtms_interrupted').length,
        rejoinWebhook: after.filter((e) => e.ev === 'webhook' && e.event === 'meeting.rtms_started').length,
        rejoinConfirm: cb('joinConfirm').length,
        leave: cb('leave').map((e) => e.args?.[0]),
        audioAfter: mediaBetween(timeline(ctx), 'audio', st.dropT + RECOVERY_OFFSET_MS, st.endT),
        connectionsAfter: connectionCount(ctx.proxy),
        // Re-sent rtms_started for a known stream: 'retry' is dropped, 'failover' is forwarded.
        failoverStarts: (ctx.receiver?.duplicates ?? []).filter((d) => d.receivedAt >= st.dropT).map((d) => d.kind),
      };
      ctx.note('proxy after drop', st.observed);
    } catch (err) {
      st.error = clean(ctx, err?.message ?? String(err));
      throw err;
    } finally {
      try {
        if (started) await ctx.stopStream();
      } finally {
        await ctx.proxy.stop();
      }
    }
  },

  expectations: [
    {
      id: 'proxy-used',
      level: 'required',
      check: (snap, ctx) => {
        const st = state(ctx);
        if (st.connections === undefined) return notExercised(st.error ? `drive failed: ${st.error}` : 'stream did not start');
        return st.connections > 0 ? pass(`${st.connections} proxied connections`) : fail('no connection went through the proxy');
      },
    },
    {
      id: 'media-through-proxy',
      level: 'required',
      check: (snap, ctx) => {
        const b = state(ctx).before;
        if (!b) return notExercised('stream did not start');
        const detail = MEDIA.map((m) => `${m} ${b[m]}`).join(', ');
        return b.audio > 0 ? pass(detail) : fail(detail);
      },
    },
    {
      id: 'drop-media-interrupted',
      level: 'best-effort',
      check: (snap, ctx) => {
        const o = state(ctx).observed;
        if (!o) return notExercised('connections were not dropped');
        return o.mediaInterrupted > 0
          ? pass(`${o.mediaInterrupted} mediaInterrupted callbacks`)
          : fail('no mediaInterrupted callback after the drop');
      },
    },
    {
      id: 'drop-rtms-interrupted-webhook',
      level: 'best-effort',
      check: (snap, ctx) => {
        const o = state(ctx).observed;
        if (!o) return notExercised('connections were not dropped');
        return o.rtmsInterrupted > 0 ? pass('meeting.rtms_interrupted delivered') : fail('no meeting.rtms_interrupted webhook');
      },
    },
    {
      id: 'drop-recovery',
      level: 'best-effort',
      check: (snap, ctx) => {
        const o = state(ctx).observed;
        if (!o) return notExercised('connections were not dropped');
        const detail = `audio after drop ${o.audioAfter}, rejoin webhooks ${o.rejoinWebhook}, ` +
          `joinConfirm ${o.rejoinConfirm}, leave [${o.leave.join(',')}], proxied connections ${o.connectionsAfter}, ` +
          `re-sent rtms_started [${o.failoverStarts.join(',') || 'none'}]`;
        return o.audioAfter > 0 || o.rejoinConfirm > 0 ? pass(detail) : fail(detail);
      },
    },
  ],
};
