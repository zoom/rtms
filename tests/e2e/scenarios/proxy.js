// HTTP proxy: stream over websocket through the probe's local CONNECT proxy,
// then inject the two connection failures an app sees
// (https://developers.zoom.us/docs/rtms/meetings/work-with-streams/#failover-and-reconnection):
//   1. media only: drop the media connections, keep signaling. Zoom reports
//      MEDIA_CONNECTION_INTERRUPTED (event 7) on the signaling connection.
//   2. signaling: drop every connection. Zoom sends meeting.rtms_interrupted.

import { pass, fail, notExercised, mediaBetween } from '../lib/expect.js';
import { redact } from '../lib/redact.js';

const MEDIA = ['audio', 'video', 'transcript'];
const STREAM_MS = 15000;
const AFTER_DROP_MS = 30000;
// Zoom waits about 30 s for the media connections to come back.
const AFTER_MEDIA_DROP_MS = 20000;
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

      // 1. Media connections only.
      ctx.mark('drop-media');
      const mediaDropT = Date.now();
      const { dropped, kept } = ctx.proxy.dropAllButOldest();
      await ctx.sleep(ctx.timeouts(AFTER_MEDIA_DROP_MS));
      const mediaEndT = Date.now();
      {
        const after = timeline(ctx).filter((e) => e.t >= mediaDropT && e.t < mediaEndT);
        const cb = (name) => after.filter((e) => e.ev === 'cb' && e.name === name);
        st.media = {
          dropped,
          kept: clean(ctx, kept),
          mediaInterrupted: cb('mediaInterrupted').length,
          rtmsInterrupted: after.filter((e) => e.ev === 'webhook' && e.event === 'meeting.rtms_interrupted').length,
          leave: cb('leave').map((e) => e.args?.[0]),
          audioAfter: mediaBetween(timeline(ctx), 'audio', mediaDropT + RECOVERY_OFFSET_MS, mediaEndT),
          liveAfter: clean(ctx, ctx.proxy.liveTargets()),
        };
        ctx.note('proxy after media-only drop', st.media);
      }

      // 2. Every connection, signaling included, on a new stream: a second
      // drop on the same stream would land while the SDK is still rejoining
      // after the first one.
      started = false;
      await ctx.stopStream();
      await ctx.subject.request('prepare', { spec: specFor(ctx, url) });
      await ctx.startStream();
      started = true;
      await ctx.sleep(ctx.timeouts(STREAM_MS));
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
        // rtms_started re-sent for a running stream, as the feed classified it ('retry': same body, 'failover': new body).
        failoverStarts: (ctx.feed?.duplicates ?? []).filter((d) => d.receivedAt >= st.dropT).map((d) => d.kind),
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
      // Known gap: when a media connection closes, the C++ SDK stops the whole
      // session (signaling included) and rejoins, so Zoom reports a signaling
      // interruption (meeting.rtms_interrupted) and has no signaling connection
      // left to send MEDIA_CONNECTION_INTERRUPTED on.
      id: 'media-drop-interrupted',
      level: 'best-effort',
      check: (snap, ctx) => {
        const m = state(ctx).media;
        if (!m) return notExercised('media connections were not dropped');
        if (!m.dropped) return notExercised(`only one proxied connection was live (${m.kept ?? 'none'})`);
        return m.mediaInterrupted > 0
          ? pass(`${m.mediaInterrupted} mediaInterrupted callback(s) after dropping ${m.dropped} media connection(s)`)
          : fail(`no mediaInterrupted callback after dropping ${m.dropped} media connection(s): the SDK rejoins the ` +
            `whole session on a media drop (rtms_interrupted webhooks ${m.rtmsInterrupted})`);
      },
    },
    {
      id: 'media-drop-recovery',
      level: 'required',
      check: (snap, ctx) => {
        const m = state(ctx).media;
        if (!m) return notExercised('media connections were not dropped');
        const detail = `audio after drop ${m.audioAfter}; leave [${m.leave.join(',')}]; ` +
          `rtms_interrupted webhooks ${m.rtmsInterrupted}; live connections ${m.liveAfter.length}`;
        return m.audioAfter > 0 && m.leave.length === 0 ? pass(detail) : fail(detail);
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
