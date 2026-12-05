/**
 * v1.2 feature tests against the real built module (build/Release/index.js).
 *
 * Covers: SDK capability flags, connection options (SRT/protobuf/ALE),
 * chat registration, new constants, polling lifecycle (#131/#103), event
 * subscription diagnostics + native log forwarding (ZSEE-210961), and webhook
 * verification / hardening (#113 #114 #117 #118 #120, ZOOM-1487312).
 *
 * Each test runs a small ESM script in a child node process and parses the
 * JSON it prints, so failures in index.ts or the native addon surface here.
 *
 * Requires build/Release/index.js (task build:js).
 */

import { execFileSync } from 'child_process';
import { existsSync, readFileSync } from 'fs';
import * as path from 'path';

const BUILD = path.resolve(__dirname, '../../../build/Release/index.js');
const VECTORS = JSON.parse(readFileSync(path.resolve(__dirname, '../../fixtures/webhook_vectors.json'), 'utf8'));
const SIGNATURE_CASES: Array<[string, any]> = VECTORS.signatures.map((v: any) => [v.name, v]);

/** Run an async ESM snippet with `rtms` in scope; it must call `out(value)`. */
function evalModule(body: string, env: Record<string, string> = {}): any {
  const script = `
    import * as _mod from ${JSON.stringify(BUILD)};
    const rtms = _mod.default;
    const out = (v) => { process.stdout.write('__RESULT__' + JSON.stringify(v) + '\\n'); process.exit(0); };
    try {
      await (async () => { ${body} })();
    } catch (e) {
      process.stdout.write('__RESULT__' + JSON.stringify({ __error: e && e.message }) + '\\n');
      process.exit(0);
    }
  `;
  const stdout = execFileSync(process.execPath, ['--input-type=module', '--eval', script], {
    env: { ...process.env, ZM_RTMS_LOG_LEVEL: 'error', ...env },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 30000,
  });
  const line = stdout.split('\n').find((l) => l.startsWith('__RESULT__'));
  if (!line) throw new Error(`no result from child:\n${stdout}`);
  return JSON.parse(line.slice('__RESULT__'.length));
}

describe('v1.2 features — real built module', () => {
  beforeAll(() => {
    if (!existsSync(BUILD)) {
      throw new Error(`Build output not found: ${BUILD}\nRun 'task build:js' first.`);
    }
  });

  // --------------------------------------------------------------------------
  describe('SDK capabilities and new constants', () => {
    test('SdkFeatures and SDK_PLATFORM are exported and consistent', () => {
      const r = evalModule(`out({ f: rtms.SdkFeatures, p: rtms.SDK_PLATFORM })`);
      expect(typeof r.p).toBe('string');
      expect(Object.keys(r.f).sort()).toEqual(['CHANNEL_ID', 'CHAT', 'PROTOBUF', 'SET_OPTION', 'SRT']);
      // All features ship together with the 2026-11 SDK
      const values = new Set(Object.values(r.f));
      expect(values.size).toBe(1);
      if (r.p.startsWith('linux')) expect(r.f.SRT).toBe(1);
    });

    test('TransportProtocol / MessageFormat values', () => {
      const r = evalModule(`out({ t: rtms.TransportProtocol, m: rtms.MessageFormat })`);
      expect(r.t).toEqual({ WEBSOCKET: 1, SRT: 5 });
      expect(r.m).toEqual({ JSON: 1, PROTOBUF: 2 });
    });

    test('EventCode and ZccVoiceEventType (#115, additive)', () => {
      const r = evalModule(`out({ c: rtms.EventCode, z: rtms.ZccVoiceEventType, e: rtms.EventType })`);
      expect(r.c.MEETING_ACTIVE_SPEAKER_CHANGE).toBe(1000);
      expect(r.c.ZCC_VOICE_CONFERENCE_PARTICIPANT_LEFT).toBe(2021);
      expect(r.c.ZP_CALL_TRANSFER_COMPLETED).toBe(3003);
      expect(r.z.CONFERENCE_PARTICIPANT_LEFT).toBe(29);
      expect(r.z.QUEUE_WAITING).toBe(34);
      expect(r.c.ZCC_VOICE_QUEUE_WAITING).toBe(r.z.QUEUE_WAITING + 1992);
      // Legacy entries kept (non-breaking)
      expect(r.e.CONSUMER_ANSWERED).toBe(8);
      expect(r.e.USER_UNHOLD).toBe(13);
      expect(r.e.CHAT_GROUP_MEMBER_STATUS_UPDATE).toBe(14);
      expect(r.e.PARTICIPANT_VIDEO_ON).toBe(8);
    });

    test('flat EVENT_* constants include video on/off and chat groups', () => {
      const r = evalModule(`out([rtms.EVENT_PARTICIPANT_VIDEO_ON, rtms.EVENT_PARTICIPANT_VIDEO_OFF,
        rtms.EVENT_CHAT_GROUP_CREATE, rtms.EVENT_CHAT_GROUP_MEMBER_STATUS_UPDATE])`);
      expect(r).toEqual([8, 9, 10, 14]);
    });

    test('LogLevel.OFF exists', () => {
      expect(evalModule(`out(rtms.LogLevel.OFF)`)).toBe(-1);
    });
  });

  // --------------------------------------------------------------------------
  describe('Connection options', () => {
    test('invalid transport / format values are rejected', () => {
      const r = evalModule(`
        const c = new rtms.Client();
        const errs = [];
        for (const [fn, v] of [['setTransportProtocol', 3], ['setMessageFormat', 9]]) {
          try { c[fn](v); errs.push(null); } catch (e) { errs.push(e.message); }
        }
        out(errs);
      `);
      expect(r[0]).toMatch(/Invalid transport protocol 3/);
      expect(r[1]).toMatch(/Invalid message format 9/);
    });

    test('defaults are accepted everywhere; SRT/PROTOBUF follow SdkFeatures', () => {
      const r = evalModule(`
        const c = new rtms.Client();
        const res = { ws: c.setTransportProtocol(rtms.TransportProtocol.WEBSOCKET),
                      json: c.setMessageFormat(rtms.MessageFormat.JSON),
                      ale: c.setApplicationLayerEncryption(true) };
        try { c.setTransportProtocol(rtms.TransportProtocol.SRT); res.srt = 'ok'; } catch (e) { res.srt = e.message; }
        try { new rtms.Client().setMessageFormat(rtms.MessageFormat.PROTOBUF); res.pb = 'ok'; } catch (e) { res.pb = e.message; }
        res.features = rtms.SdkFeatures;
        out(res);
      `);
      expect(r.ws).toBe(true);
      expect(r.json).toBe(true);
      expect(r.ale).toBe(true);
      if (r.features.SRT) {
        expect(r.srt).toBe('ok');
        expect(r.pb).toBe('ok');
      } else {
        expect(r.srt).toMatch(/not supported by the RTMS SDK on this platform/);
        expect(r.pb).toMatch(/not supported by the RTMS SDK on this platform/);
      }
    });

    test('SRT cannot be combined with a proxy (when SRT is supported)', () => {
      const r = evalModule(`
        if (!rtms.SdkFeatures.SRT) return out('skip');
        const c = new rtms.Client();
        c.setProxy('http', 'http://proxy.local:3128');
        try { c.setTransportProtocol(rtms.TransportProtocol.SRT); out('no error'); } catch (e) { out(e.message); }
      `);
      if (r !== 'skip') expect(r).toMatch(/cannot be combined with a proxy/);
    });
  });

  // --------------------------------------------------------------------------
  describe('Chat', () => {
    test('onChatData/enableChat report platform support', () => {
      const r = evalModule(`
        const c = new rtms.Client();
        out({ on: c.onChatData(() => {}), en: c.enableChat(true), f: rtms.SdkFeatures.CHAT });
      `);
      expect(r.on).toBe(r.f === 1);
      expect(r.en).toBe(r.f === 1);
    });

    test('enableDeskshare exists (Node/Python parity)', () => {
      expect(evalModule(`out(new rtms.Client().enableDeskshare(true))`)).toBe(true);
    });
  });

  describe('JSON mode', () => {
    test('setJsonMode(false) is accepted everywhere; setJsonMode(true) follows SdkFeatures', () => {
      const r = evalModule(`
        const c = new rtms.Client();
        const res = { off: c.setJsonMode(false), f: rtms.SdkFeatures.SET_OPTION };
        try { res.on = c.setJsonMode(true); } catch (e) { res.on = e.message; }
        out(res);
      `);
      expect(r.off).toBe(true);
      if (r.f) {
        expect(r.on).toBe(true);
      } else {
        expect(r.on).toMatch(/not supported by the RTMS SDK on this platform/);
      }
    });

    test('setJsonMode rejects non-boolean arguments', () => {
      const r = evalModule(`
        try { new rtms.Client().setJsonMode(1); out('no error'); } catch (e) { out(e.message); }
      `);
      expect(r).toMatch(/Boolean argument expected/);
    });

    test('onAudioDataJson/onChatDataJson report platform support', () => {
      const r = evalModule(`
        const c = new rtms.Client();
        out({ audio: c.onAudioDataJson(() => {}), chat: c.onChatDataJson(() => {}), f: rtms.SdkFeatures.SET_OPTION });
      `);
      expect(r.audio).toBe(r.f === 1);
      expect(r.chat).toBe(r.f === 1);
    });
  });

  // --------------------------------------------------------------------------
  describe('Polling lifecycle (#131, #103)', () => {
    test('Client accepts { pollInterval } and rejects invalid values', () => {
      const r = evalModule(`
        new rtms.Client({ pollInterval: 25 });
        try { new rtms.Client({ pollInterval: -1 }); out('no error'); } catch (e) { out(e.message); }
      `);
      expect(r).toMatch(/pollInterval must be a non-negative number/);
    });

    test('stopPolling is public; release() is idempotent; poll after release is a no-op', () => {
      const r = evalModule(`
        const c = new rtms.Client();
        c.stopPolling();
        const a = c.release();
        const b = c.release();
        c.poll();
        let joinErr = null;
        try { c.join({ meeting_uuid: 'u', rtms_stream_id: 's', server_urls: 'wss://x.zoom.us', signature: 'sig' }); }
        catch (e) { joinErr = e.message; }
        out({ a, b, joinErr });
      `);
      expect(r.a).toBe(true);
      expect(r.b).toBe(true);
      expect(r.joinErr).toMatch(/client has been released/);
    });

    test('uninitialize() resets initialization state', () => {
      const r = evalModule(`
        const before = rtms.isInitialized();
        rtms.uninitialize();
        out({ before, after: rtms.isInitialized() });
      `);
      expect(r.after).toBe(false);
    });

    test('join() validates identifiers', () => {
      const r = evalModule(`
        const c = new rtms.Client();
        try { c.join({ meeting_uuid: 'u', server_urls: 'wss://x.zoom.us', signature: 'sig' }); out('no error'); }
        catch (e) { out(e.message); }
      `);
      expect(r).toMatch(/rtms_stream_id must be a non-empty string/);
    });

    test('on Linux, join() refuses a Node.js whose OpenSSL is older than 3.5 instead of crashing', () => {
      const r = evalModule(`
        Object.defineProperty(process.versions, 'openssl', { value: '3.0.13+quic' });
        const c = new rtms.Client();
        try { c.join({ meeting_uuid: 'u', server_urls: 'wss://x.zoom.us', signature: 'sig' }); out('no error'); }
        catch (e) { out(e.message); }
      `);
      if (process.platform === 'linux') {
        expect(r).toMatch(/requires Node\.js 22\.20\.0\+ or 24\.5\.0\+ \(OpenSSL 3\.5 or newer\); Node\.js v[\d.]+ uses OpenSSL 3\.0\.13\+quic/);
      } else {
        // The guard is Linux-only; the call reaches identifier validation.
        expect(r).toMatch(/rtms_stream_id must be a non-empty string/);
      }
    });

    test('positional join() declared in rtms.d.ts maps to the options form', () => {
      const r = evalModule(`
        const c = new rtms.Client();
        c.release();   // native join then fails fast without touching the network
        const errs = [];
        try { c.join('meeting-uuid', 'stream-id', 'sig', 'wss://x.zoom.us', 1000); } catch (e) { errs.push(e.message); }
        try { c.join('meeting-uuid', '', 'sig', 'wss://x.zoom.us'); } catch (e) { errs.push(e.message); }
        out(errs);
      `);
      // Got past argument mapping and validation to the native call
      expect(r[0]).toMatch(/client has been released/);
      expect(r[1]).toMatch(/rtms_stream_id must be a non-empty string/);
    });
  });

  // --------------------------------------------------------------------------
  describe('Event subscriptions and native logging (ZSEE-210961)', () => {
    test('typed helpers queue events before join; unsubscribe removes them', () => {
      const r = evalModule(`
        const c = new rtms.Client();
        c.onMediaConnectionInterrupted(() => {});
        c.onActiveSpeakerEvent(() => {});
        c.onSharingEvent(() => {});
        const pending = c.getPendingEvents();
        const subscribedBefore = c.getSubscribedEvents();
        c.unsubscribeEvent([7]);
        out({ pending, subscribedBefore, after: c.getPendingEvents(), subscribed: c.getSubscribedEvents(), failed: c.getFailedSubscriptions() });
      `);
      // Event 7 is delivered without a subscription and is never sent: the
      // server rejects a request that lists it, along with every event after it.
      expect(r.pending).toEqual([2, 5, 6]);
      expect(r.subscribedBefore).toEqual([7]);
      expect(r.after).toEqual([2, 5, 6]);
      expect(r.subscribed).toEqual([]);
      expect(r.failed).toEqual([]);
    });

    test('non-number event ids throw an actionable TypeError', () => {
      const r = evalModule(`
        try { new rtms.Client().subscribeEvent([rtms.EVENT_DOES_NOT_EXIST]); out('no error'); }
        catch (e) { out({ name: e.constructor.name, message: e.message }); }
      `);
      expect(r.name).toBe('TypeError');
      expect(r.message).toMatch(/got undefined at index 0/);
    });

    test('native TRACE records reach a custom sink with stream context', () => {
      const r = evalModule(`
        const records = [];
        rtms.configureLogger({ level: rtms.LogLevel.TRACE, sink: (rec) => records.push(rec) });
        const c = new rtms.Client();
        c.onActiveSpeakerEvent(() => {});
        c.subscribeEvent([-1]);
        await new Promise((res) => setTimeout(res, 400));
        out(records.filter((x) => x.source === 'native').map((x) => ({ l: x.levelName, m: x.message })));
      `);
      expect(r).toEqual(expect.arrayContaining([
        expect.objectContaining({ l: 'trace', m: expect.stringContaining('subscribe [2] queued until join confirm') }),
        expect.objectContaining({ l: 'warn', m: expect.stringContaining('is negative') }),
      ]));
    });

    test('string log levels are accepted (Python parity)', () => {
      const r = evalModule(`
        const records = [];
        rtms.configureLogger({ level: 'debug', sink: (rec) => records.push(rec) });
        delete process.env.ZM_RTMS_WEBHOOK_SECRET;
        rtms.createWebhookHandler(() => {}, '/x');   // logs the "DISABLED" warning
        out({ native: rtms._setLogLevel === undefined ? null : undefined, levels: records.map((x) => x.levelName) });
      `);
      expect(r.levels).toEqual(expect.arrayContaining(['warn']));
    });

    test('a released client does not keep the process alive (TSFNs released)', () => {
      const script = `
        import * as _mod from ${JSON.stringify(BUILD)};
        const rtms = _mod.default;
        const c = new rtms.Client();
        c.onAudioData(() => {}); c.onTranscriptData(() => {}); c.onLeave(() => {});
        c.onJoinConfirm(() => {}); c.onActiveSpeakerEvent(() => {});
        c.release();
        // no process.exit(): the event loop must drain on its own
      `;
      expect(() => execFileSync(process.execPath, ['--input-type=module', '--eval', script], {
        env: { ...process.env, ZM_RTMS_LOG_LEVEL: 'error' }, stdio: 'ignore', timeout: 10000,
      })).not.toThrow();
    });

    test('LogLevel.OFF silences the sink entirely', () => {
      const r = evalModule(`
        const records = [];
        rtms.configureLogger({ level: rtms.LogLevel.OFF, sink: (rec) => records.push(rec) });
        new rtms.Client().subscribeEvent([-1]);
        await new Promise((res) => setTimeout(res, 300));
        out(records.length);
      `);
      expect(r).toBe(0);
    });
  });

  // --------------------------------------------------------------------------
  describe('Webhook signature helpers (#114, #117)', () => {
    test.each(SIGNATURE_CASES)('golden vector: %s', (_name: string, v: any) => {
      const r = evalModule(`
        const v = ${JSON.stringify(v)};
        const secret = ${JSON.stringify(VECTORS.secret)};
        out({
          raw: rtms.verifyWebhookSignature(v.body, v.timestamp, v.signature, secret, { toleranceSeconds: 0 }),
          buf: rtms.verifyWebhookSignature(Buffer.from(v.body, 'utf8'), v.timestamp, v.signature, secret, { toleranceSeconds: 0 }),
          tampered: rtms.verifyWebhookSignature(v.body + ' ', v.timestamp, v.signature, secret, { toleranceSeconds: 0 }),
          wrongSecret: rtms.verifyWebhookSignature(v.body, v.timestamp, v.signature, 'nope', { toleranceSeconds: 0 }),
          stale: rtms.verifyWebhookSignature(v.body, v.timestamp, v.signature, secret),
          missing: rtms.verifyWebhookSignature(v.body, undefined, v.signature, secret, { toleranceSeconds: 0 }),
        });
      `);
      expect(r).toEqual({ raw: true, buf: true, tampered: false, wrongSecret: false, stale: false, missing: false });
    });

    test('secret falls back to ZM_RTMS_WEBHOOK_SECRET (never ZM_RTMS_SECRET)', () => {
      const v = VECTORS.signatures[0];
      const r = evalModule(`
        const v = ${JSON.stringify(v)};
        let viaOauth;
        try { delete process.env.ZM_RTMS_WEBHOOK_SECRET; process.env.ZM_RTMS_SECRET = ${JSON.stringify(VECTORS.secret)};
              rtms.verifyWebhookSignature(v.body, v.timestamp, v.signature, undefined, { toleranceSeconds: 0 }); viaOauth = 'used'; }
        catch (e) { viaOauth = e.message; }
        process.env.ZM_RTMS_WEBHOOK_SECRET = ${JSON.stringify(VECTORS.secret)};
        out({ viaOauth, viaEnv: rtms.verifyWebhookSignature(v.body, v.timestamp, v.signature, undefined, { toleranceSeconds: 0 }) });
      `);
      expect(r.viaOauth).toMatch(/Webhook secret is required/);
      expect(r.viaEnv).toBe(true);
    });

    test('debug diagnostics never log the full computed signature', () => {
      const v = VECTORS.signatures[0];
      const r = evalModule(`
        const records = [];
        rtms.configureLogger({ level: rtms.LogLevel.TRACE, sink: (rec) => records.push(rec) });
        const v = ${JSON.stringify(v)};
        rtms.verifyWebhookSignature(v.body, v.timestamp, 'v0=' + 'c'.repeat(64), ${JSON.stringify(VECTORS.secret)}, { toleranceSeconds: 0 });
        out(JSON.stringify(records));
      `, { ZM_RTMS_DEBUG_SIGNATURES: 'true' });
      expect(r).toContain('computedPrefix');
      expect(r).not.toContain(v.signature.slice(3));   // full HMAC must not appear
    });

    test('webhookValidationResponse matches vector and rejects unsafe tokens', () => {
      const r = evalModule(`
        const secret = ${JSON.stringify(VECTORS.secret)};
        const ok = rtms.webhookValidationResponse(${JSON.stringify(VECTORS.url_validation.plainToken)}, secret);
        let bad; try { rtms.webhookValidationResponse('v0:1789000000:{"event":"x"}', secret); bad = 'accepted'; } catch (e) { bad = e.message; }
        out({ ok, bad });
      `);
      expect(r.ok).toEqual(VECTORS.url_validation);
      expect(r.bad).toMatch(/Invalid plainToken/);
    });
  });

  // --------------------------------------------------------------------------
  describe('createWebhookHandler over HTTP (#118, #120, hardening)', () => {
    /** Start a handler on an ephemeral port inside the child and run requests. */
    const withServer = (options: string, requests: string) => evalModule(`
      const http = await import('http');
      const events = [];
      const handler = rtms.createWebhookHandler((p) => events.push(p.event), '/zoom', ${options});
      const server = http.createServer(handler);
      await new Promise((res) => server.listen(0, '127.0.0.1', res));
      const port = server.address().port;
      const send = (method, urlPath, body, headers = {}) => new Promise((resolve) => {
        const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers }, (res) => {
          let data = ''; res.on('data', (c) => data += c); res.on('end', () => resolve({ status: res.statusCode, body: data }));
        });
        req.on('error', (e) => resolve({ status: 0, body: e.code }));
        if (body !== undefined) req.write(body);
        req.end();
      });
      const results = {};
      ${requests}
      await new Promise((res) => setTimeout(res, 50));
      server.close();
      out({ results, events });
    `);

    test('GET/HEAD health checks, 404 elsewhere, 405 for other methods', () => {
      const r = withServer('{ verify: false }', `
        results.get = await send('GET', '/zoom');
        results.head = await send('HEAD', '/zoom');
        results.query = await send('GET', '/zoom?probe=1');
        results.other = await send('GET', '/elsewhere');
        results.put = await send('PUT', '/zoom', '{}', { 'content-type': 'application/json' });
      `);
      expect(r.results.get).toEqual({ status: 200, body: '{"status":"ok"}' });
      expect(r.results.head.status).toBe(200);
      expect(r.results.query.status).toBe(200);
      expect(r.results.other.status).toBe(404);
      expect(r.results.put.status).toBe(405);
    });

    test('verifies signatures when a secret is configured', () => {
      const v = VECTORS.signatures[1];   // unicode payload: exercises raw-body handling
      const r = withServer(`{ secret: ${JSON.stringify(VECTORS.secret)}, toleranceSeconds: 0 }`, `
        const v = ${JSON.stringify(v)};
        results.valid = await send('POST', '/zoom', v.body, { 'x-zm-request-timestamp': v.timestamp, 'x-zm-signature': v.signature });
        results.forged = await send('POST', '/zoom', v.body, { 'x-zm-request-timestamp': v.timestamp, 'x-zm-signature': 'v0=' + 'a'.repeat(64) });
        results.unsigned = await send('POST', '/zoom', v.body);
      `);
      expect(r.results.valid.status).toBe(200);
      expect(r.results.forged.status).toBe(401);
      expect(r.results.unsigned.status).toBe(401);
      expect(r.events).toEqual(['meeting.rtms_started']);   // only the verified request reached the callback
    });

    test('answers endpoint.url_validation (signed) without invoking the callback', () => {
      const body = JSON.stringify({ event: 'endpoint.url_validation', payload: { plainToken: VECTORS.url_validation.plainToken } });
      const r = withServer(`{ secret: ${JSON.stringify(VECTORS.secret)}, toleranceSeconds: 0 }`, `
        const crypto = await import('crypto');
        const body = ${JSON.stringify(body)};
        const ts = '1789000000';
        const sig = 'v0=' + crypto.createHmac('sha256', ${JSON.stringify(VECTORS.secret)}).update('v0:' + ts + ':' + body).digest('hex');
        results.validation = await send('POST', '/zoom', body, { 'x-zm-request-timestamp': ts, 'x-zm-signature': sig });
      `);
      expect(r.results.validation.status).toBe(200);
      expect(JSON.parse(r.results.validation.body)).toEqual(VECTORS.url_validation);
      expect(r.events).toEqual([]);
    });

    test('never answers url_validation for unverified requests (verify: false + secret)', () => {
      const body = JSON.stringify({ event: 'endpoint.url_validation', payload: { plainToken: VECTORS.url_validation.plainToken } });
      const r = withServer(`{ secret: ${JSON.stringify(VECTORS.secret)}, verify: false }`, `
        results.validation = await send('POST', '/zoom', ${JSON.stringify(body)});
      `);
      expect(r.results.validation.status).toBe(200);
      expect(r.results.validation.body).not.toContain('encryptedToken');
      expect(r.events).toEqual(['endpoint.url_validation']);   // v1.1 behaviour: callback decides
    });

    test('rejects oversized bodies (413) and non-object JSON (400)', () => {
      const r = withServer('{ verify: false, maxBodySize: 64 }', `
        results.big = await send('POST', '/zoom', JSON.stringify({ event: 'x', pad: 'y'.repeat(500) }));
        results.array = await send('POST', '/zoom', '[1,2]');
        results.ok = await send('POST', '/zoom', '{"event":"meeting.rtms_stopped"}');
      `);
      expect(r.results.big.status).toBe(413);   // bounded drain: the client sees the status, not a reset
      expect(r.results.array.status).toBe(400);
      expect(r.results.ok.status).toBe(200);
      expect(r.events).toEqual(['meeting.rtms_stopped']);
    });

    test('verify: true without a secret is a configuration error', () => {
      const r = evalModule(`
        delete process.env.ZM_RTMS_WEBHOOK_SECRET;
        try { rtms.createWebhookHandler(() => {}, '/zoom', { verify: true }); out('no error'); } catch (e) { out(e.message); }
      `);
      expect(r).toMatch(/requires a secret/);
    });
  });
});
