// Webhook receiver for Zoom deliveries (developer tunnel -> localhost:ZM_RTMS_PORT).
//
// Verifies x-zm-signature when ZM_RTMS_WEBHOOK_SECRET is set, answers
// endpoint.url_validation, and forwards this run's meeting.rtms_* events,
// re-signed with cfg.webhook.forwardSecret, to the active language subject.
// See e2e/PROTOCOL.md "Webhook path".

import http from 'node:http';
import { EventEmitter } from 'node:events';
import { verify, validationResponse, signedHeaders } from './webhook.js';
import { redact } from './redact.js';

const MAX_BODY = 1024 * 1024;
const RTMS_EVENTS = new Set(['meeting.rtms_started', 'meeting.rtms_stopped', 'meeting.rtms_interrupted']);
const FORWARD_TIMEOUT_MS = 10_000;
const LEARN_WINDOW_MS = 120_000;   // how long after expectStart() an unknown uuid may be adopted
// Loopback by default: tunnel agents (ngrok, cloudflared) reach localhost:<port> over 127.0.0.1.
const DEFAULT_HOST = '127.0.0.1';
const ZOOM_HOST_SUFFIXES = ['.zoom.us', '.zoomgov.com'];

// True if every entry of a comma-separated server_urls value is wss:// on a Zoom host.
export function zoomServerUrls(value) {
  const list = String(value || '').split(',').map((s) => s.trim()).filter(Boolean);
  return list.length > 0 && list.every((u) => {
    try {
      const url = new URL(u);
      const host = url.hostname.toLowerCase();
      return url.protocol === 'wss:' && ZOOM_HOST_SUFFIXES.some((sfx) => host === sfx.slice(1) || host.endsWith(sfx));
    } catch {
      return false;
    }
  });
}

function normalizePath(p) {
  const s = (p || '/').replace(/\/+$/, '');
  return s === '' ? '/' : s;
}

function send(res, status, body) {
  const text = body === undefined ? '' : JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

export class Receiver extends EventEmitter {
  constructor(cfg, { log = () => {} } = {}) {
    super();
    this.setMaxListeners(100);
    this.cfg = cfg;
    this.log = (msg) => log(redact(`[receiver] ${msg}`, cfg.secrets));
    this.server = null;
    this.port = null;
    this.path = normalizePath(cfg.webhook.path);
    this.history = [];          // every accepted delivery, in arrival order
    this.duplicates = [];       // re-sent meeting.rtms_started for a known stream
    this.startedStreams = new Map(); // rtms_stream_id -> raw body of the first delivery
    this.meetingId = null;
    this.meetingUuids = new Set();
    this.learnUuid = false;     // an unmatched rtms_started may be confirmed and adopted
    this.learnUntil = 0;
    this.confirmUuid = null;    // async (uuid) => boolean: does this uuid belong to meetingId?
    this.queue = Promise.resolve(); // dispatch order is preserved across async confirmations
    this.host = process.env.RTMS_E2E_RECEIVER_HOST || DEFAULT_HOST;
    this.server6 = null;        // companion listener on ::1 when bound to the default loopback
    this.forwardPort = null;
    this.warnedUnverified = false;
    this.rejected = 0;          // deliveries refused with 401
  }

  async start() {
    if (this.server) return this.port;
    this.server = http.createServer((req, res) => this.#handle(req, res));
    this.server.keepAliveTimeout = 5000;
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.cfg.webhook.port, this.host, () => {
        this.server.off('error', reject);
        resolve();
      });
    }).catch((err) => {
      this.server = null;
      if (err.code === 'EADDRINUSE') {
        throw new Error(`Port ${this.cfg.webhook.port} is in use. Stop whatever listens there ` +
          '(e.g. test.js) so the tunnel delivers webhooks to the probe.');
      }
      throw err;
    });
    this.port = this.server.address().port;
    // `localhost` may resolve to ::1 first for the tunnel agent; listen there too.
    if (this.host === DEFAULT_HOST) await this.#listenIpv6Loopback();
    this.log(`listening on ${this.host}${this.server6 ? ' and [::1]' : ''}:${this.port}${this.path} ` +
      `(${this.cfg.webhook.zoomSecret ? 'verifying Zoom signatures' : 'signature verification OFF'})`);
    return this.port;
  }

  async #listenIpv6Loopback() {
    const server = http.createServer((req, res) => this.#handle(req, res));
    server.keepAliveTimeout = 5000;
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(this.port, '::1', () => {
          server.off('error', reject);
          resolve();
        });
      });
      this.server6 = server;
    } catch (err) {
      // No IPv6 loopback, or ::1 is taken: 127.0.0.1 alone still works.
      this.log(`not listening on [::1]:${this.port} (${err.code || err.message})`);
    }
  }

  async stop() {
    const servers = [this.server, this.server6].filter(Boolean);
    this.server = null;
    this.server6 = null;
    await Promise.all(servers.map((server) => {
      server.closeAllConnections?.();
      return new Promise((resolve) => server.close(() => resolve()));
    }));
  }

  // Identify this run's meeting. uuid (from the create response) is optional.
  // confirm(uuid) -> Promise<boolean> checks through REST that a uuid belongs to
  // meeting `id`; without it, a uuid is only adopted while none is known.
  setMeeting({ id, uuid, confirm } = {}) {
    this.meetingId = id === undefined || id === null ? null : String(id);
    this.meetingUuids.clear();
    if (uuid) this.meetingUuids.add(uuid);
    this.confirmUuid = typeof confirm === 'function' ? confirm : null;
    this.learnUuid = false;
  }

  addMeetingUuid(uuid) {
    if (uuid) this.meetingUuids.add(uuid);
  }

  // Call right before a REST RTMS start. Until our own rtms_started arrives (or
  // the window ends), an rtms_started with an unknown meeting_uuid is adopted
  // if confirm() says it is this meeting's live instance, or, without
  // confirm(), if no uuid is known yet.
  expectStart({ windowMs = LEARN_WINDOW_MS } = {}) {
    this.learnUuid = true;
    this.learnUntil = Date.now() + windowMs;
  }

  // Subject port that this run's rtms_* events are forwarded to (null = none).
  setForwardTarget(port) {
    this.forwardPort = port || null;
  }

  isOurs(payload = {}) {
    if (this.meetingId !== null && payload.meeting_id !== undefined &&
        String(payload.meeting_id) === this.meetingId) return true;
    return Boolean(payload.meeting_uuid && this.meetingUuids.has(payload.meeting_uuid));
  }

  // POST a raw body to a subject's webhook server, re-signed with the forward secret.
  async forward(raw, port) {
    const res = await fetch(`http://127.0.0.1:${port}/`, {
      method: 'POST',
      headers: signedHeaders(this.cfg.webhook.forwardSecret, raw),
      body: raw,
      signal: AbortSignal.timeout(FORWARD_TIMEOUT_MS),
    });
    await res.arrayBuffer().catch(() => {});
    return res.status;
  }

  // Resolve with the first record matching pred: already received ones with
  // receivedAt >= since are checked first, then new arrivals.
  waitFor(pred, timeoutMs, label = 'webhook', { since } = {}) {
    if (since !== undefined) {
      const hit = this.history.find((r) => r.receivedAt >= since && pred(r));
      if (hit) return Promise.resolve(hit);
    }
    return new Promise((resolve, reject) => {
      const onEvent = (record) => {
        let ok = false;
        try { ok = pred(record); } catch { ok = false; }
        if (!ok) return;
        cleanup();
        resolve(record);
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`timed out after ${Math.round(timeoutMs / 1000)} s waiting for ${label}`));
      }, timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        this.off('event', onEvent);
      };
      this.on('event', onEvent);
    });
  }

  #handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'GET' || req.method === 'HEAD') {
      if (req.method === 'HEAD') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end();
      } else {
        send(res, 200, { status: 'ok' });
      }
      return;
    }
    if (normalizePath(url.pathname) !== this.path) {
      send(res, 404, { error: 'not found' });
      return;
    }
    if (req.method !== 'POST') {
      res.setHeader('allow', 'GET, HEAD, POST');
      send(res, 405, { error: 'method not allowed' });
      return;
    }

    const chunks = [];
    let size = 0;
    let aborted = false;
    req.on('data', (chunk) => {
      if (aborted) return;
      size += chunk.length;
      if (size > MAX_BODY) {
        aborted = true;
        send(res, 413, { error: 'payload too large' });
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('error', () => {});
    req.on('end', () => {
      if (aborted) return;
      this.#onBody(req, res, Buffer.concat(chunks));
    });
  }

  #onBody(req, res, raw) {
    const receivedAt = Date.now();
    let body;
    try {
      body = JSON.parse(raw.toString('utf8'));
    } catch {
      send(res, 400, { error: 'invalid JSON' });
      return;
    }
    if (!body || typeof body.event !== 'string') {
      send(res, 400, { error: 'missing event' });
      return;
    }

    const secret = this.cfg.webhook.zoomSecret;
    let verified = false;
    if (secret) {
      verified = verify(secret, raw, req.headers['x-zm-request-timestamp'], req.headers['x-zm-signature']);
      if (!verified) {
        this.rejected += 1;
        this.log(`rejected ${body.event}: invalid or stale x-zm-signature`);
        send(res, 401, { error: 'invalid signature' });
        return;
      }
    } else if (!this.warnedUnverified) {
      this.warnedUnverified = true;
      this.log('WARN ZM_RTMS_WEBHOOK_SECRET is not set: accepting Zoom webhooks without signature verification');
    }

    if (body.event === 'endpoint.url_validation') {
      const plainToken = body.payload?.plainToken;
      if (secret && plainToken) {
        this.log('answered endpoint.url_validation');
        send(res, 200, validationResponse(secret, plainToken));
      } else {
        this.log('WARN endpoint.url_validation received but ZM_RTMS_WEBHOOK_SECRET is not set; cannot answer it');
        send(res, 200, {});
      }
      return;
    }

    // Answer first: Zoom retries deliveries that are not acknowledged quickly.
    send(res, 200, {});
    const record = { event: body.event, payload: body.payload || {}, raw, receivedAt, verified, body };
    this.queue = this.queue
      .then(() => this.#dispatch(record))
      .catch((err) => this.log(`dispatch of ${record.event} failed: ${err?.message ?? String(err)}`));
  }

  // Decide whether an rtms_started with an unknown meeting_uuid is this run's
  // meeting. Never adopts after our own start arrived or the window ended.
  async #maybeLearn(payload) {
    if (!this.learnUuid || Date.now() > this.learnUntil || !payload.meeting_uuid) return;
    const uuid = payload.meeting_uuid;
    let confirmed = false;
    if (this.confirmUuid) {
      try {
        confirmed = Boolean(await this.confirmUuid(uuid));
      } catch (err) {
        this.log(`could not confirm the meeting of an rtms_started: ${err?.message ?? String(err)}`);
      }
    } else {
      confirmed = this.meetingUuids.size === 0;
    }
    if (!confirmed || !this.learnUuid) return;
    this.learnUuid = false;
    this.meetingUuids.add(uuid);
    this.log('learned the live meeting uuid from an rtms_started confirmed to be this meeting');
  }

  async #dispatch(record) {
    const { event, payload, raw } = record;
    const isRtms = RTMS_EVENTS.has(event);
    record.streamId = payload.rtms_stream_id ?? null;

    // Without signature verification, never act on a start that points the
    // subject (and its join signature) at a non-Zoom server.
    let refused = false;
    if (event === 'meeting.rtms_started' && !record.verified && !zoomServerUrls(payload.server_urls)) {
      refused = true;
      this.log('refusing unverified rtms_started with non-Zoom server_urls');
    }

    if (event === 'meeting.rtms_started' && !refused) {
      if (this.isOurs(payload)) this.learnUuid = false;   // our start arrived; stop learning
      else await this.#maybeLearn(payload);
    }
    record.ours = !refused && this.isOurs(payload);

    // A stream id counts as a duplicate only while that stream is live.
    if (event === 'meeting.rtms_stopped' && record.ours && record.streamId) {
      this.startedStreams.delete(record.streamId);
    }

    if (event === 'meeting.rtms_started' && record.streamId && record.ours) {
      const first = this.startedStreams.get(record.streamId);
      if (first) {
        record.kind = first.equals(raw) ? 'retry' : 'failover';
        this.duplicates.push(record);
        this.emit('duplicate', record);
        if (record.kind === 'retry') {
          this.log(`duplicate rtms_started for stream ${record.streamId} (retry); not forwarded`);
          return;
        }
        this.log(`rtms_started re-sent for stream ${record.streamId} with a new body (failover); forwarding`);
      }
      // Later exact retries of this body (including a failover body) are dropped.
      this.startedStreams.set(record.streamId, raw);
    }

    if (isRtms && !record.ours) {
      this.log(`ignoring ${event} for another meeting`);
      record.forwarded = Promise.resolve(null);
    } else if (isRtms && this.forwardPort) {
      const port = this.forwardPort;
      record.forwardedTo = port;
      record.forwarded = this.forward(raw, port).then(
        (status) => {
          record.forwardStatus = status;
          this.log(`${event} stream ${record.streamId} -> subject :${port} HTTP ${status}`);
          return status;
        },
        (err) => {
          record.forwardStatus = null;
          record.forwardError = err.message;
          this.log(`forwarding ${event} to subject :${port} failed: ${err.message}`);
          return null;
        },
      );
    } else {
      if (isRtms) this.log(`${event} stream ${record.streamId} received (no subject to forward to)`);
      else this.log(`received ${event}`);
      record.forwarded = Promise.resolve(null);
    }

    this.history.push(record);
    this.emit('event', record);
  }
}
