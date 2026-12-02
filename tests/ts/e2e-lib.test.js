/**
 * Unit tests for the live probe's shared helpers (e2e/lib/*.js).
 *
 * The helpers are ES modules and this jest setup transforms to CommonJS, so
 * each check runs in a `node --input-type=module` child process (as in
 * rtms.v12.test.ts). No network access and no native build are needed.
 */

const { execFileSync } = require('child_process');
const { readFileSync } = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const LIB = path.resolve(__dirname, '../../e2e/lib');
const VECTORS_PATH = path.resolve(__dirname, '../fixtures/webhook_vectors.json');
const VECTORS = JSON.parse(readFileSync(VECTORS_PATH, 'utf8'));

const moduleUrl = (name) => JSON.stringify(pathToFileURL(path.join(LIB, name)).href);

/** Run an async ESM snippet with the e2e helpers in scope; it must call `out(value)`. */
function evalLib(body) {
  const script = `
    import * as webhook from ${moduleUrl('webhook.js')};
    import * as config from ${moduleUrl('config.js')};
    import * as protocol from ${moduleUrl('protocol.js')};
    import { redact } from ${moduleUrl('redact.js')};
    const out = (v) => { process.stdout.write('__RESULT__' + JSON.stringify(v) + '\\n'); process.exit(0); };
    try {
      await (async () => { ${body} })();
    } catch (e) {
      out({ __error: e && e.message });
    }
  `;
  const stdout = execFileSync(process.execPath, ['--input-type=module', '--eval', script], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 30000,
  });
  const line = stdout.split('\n').find((l) => l.startsWith('__RESULT__'));
  if (!line) throw new Error(`no result from child:\n${stdout}`);
  return JSON.parse(line.slice('__RESULT__'.length));
}

describe('e2e/lib/webhook.js', () => {
  test('sign() output verifies; wrong secret or modified body does not', () => {
    const r = evalLib(`
      const body = JSON.stringify({ event: 'meeting.rtms_started', payload: { rtms_stream_id: 'abc' } });
      const { timestamp, signature } = webhook.sign('forward-secret-1', body);
      out({
        format: /^v0=[0-9a-f]{64}$/.test(signature) && /^[0-9]+$/.test(timestamp),
        ok: webhook.verify('forward-secret-1', body, timestamp, signature),
        buffer: webhook.verify('forward-secret-1', Buffer.from(body), timestamp, signature),
        wrongSecret: webhook.verify('other-secret-2', body, timestamp, signature),
        tampered: webhook.verify('forward-secret-1', body + ' ', timestamp, signature),
        noSecret: webhook.verify('', body, timestamp, signature),
        noSignature: webhook.verify('forward-secret-1', body, timestamp, ''),
      });
    `);
    expect(r).toEqual({
      format: true, ok: true, buffer: true,
      wrongSecret: false, tampered: false, noSecret: false, noSignature: false,
    });
  });

  test('rejects stale and far-future timestamps', () => {
    const r = evalLib(`
      const body = '{"event":"meeting.rtms_started"}';
      const now = Math.floor(Date.now() / 1000);
      const check = (ts) => {
        const { signature } = webhook.sign('forward-secret-1', body, ts);
        return webhook.verify('forward-secret-1', body, String(ts), signature);
      };
      out({ stale: check(now - 600), future: check(now + 600), fresh: check(now - 10), notNumber: webhook.verify('forward-secret-1', body, 'abc', 'v0=00') });
    `);
    expect(r).toEqual({ stale: false, future: false, fresh: true, notNumber: false });
  });

  test('signedHeaders() carries a verifiable signature', () => {
    const r = evalLib(`
      const body = '{"event":"meeting.rtms_stopped"}';
      const h = webhook.signedHeaders('forward-secret-1', body);
      out({ type: h['content-type'], ok: webhook.verify('forward-secret-1', body, h['x-zm-request-timestamp'], h['x-zm-signature']) });
    `);
    expect(r).toEqual({ type: 'application/json', ok: true });
  });

  test.each(VECTORS.signatures.map((v) => [v.name, v]))('golden vector %s matches sign() and verifies', (_name, v) => {
    const r = evalLib(`
      const v = ${JSON.stringify(v)};
      const secret = ${JSON.stringify(VECTORS.secret)};
      out({
        signature: webhook.sign(secret, v.body, v.timestamp).signature,
        // Fixed timestamp: disable the freshness window for the vector check.
        verified: webhook.verify(secret, v.body, v.timestamp, v.signature, Infinity),
      });
    `);
    expect(r.signature).toBe(v.signature);
    expect(r.verified).toBe(true);
  });

  test('validationResponse() matches the url_validation vector', () => {
    const { plainToken, encryptedToken } = VECTORS.url_validation;
    const r = evalLib(`out(webhook.validationResponse(${JSON.stringify(VECTORS.secret)}, ${JSON.stringify(plainToken)}));`);
    expect(r).toEqual({ plainToken, encryptedToken });
  });
});

describe('e2e/lib/redact.js', () => {
  test('removes configured secrets and ignores short ones', () => {
    const r = evalLib(`
      out({
        long: redact('token=xyz secret-value-123 and secret-value-123 again', ['secret-value-123']),
        short: redact('abc stays', ['abc']),
        nullish: [redact(null, []), redact(undefined, []) === undefined],
      });
    `);
    expect(r.long).not.toContain('secret-value-123');
    expect(r.long).toContain('[redacted]');
    expect(r.short).toBe('abc stays');
    expect(r.nullish).toEqual([null, true]);
  });

  test('removes zak= and token query parameters', () => {
    const r = evalLib(`out(redact('https://zoom.us/s/123?zak=eyAbc.def-ghi&pwd=1 next https://x/?a=1&token=s3cr3t', []));`);
    expect(r).not.toContain('eyAbc.def-ghi');
    expect(r).not.toContain('s3cr3t');
    expect(r).toContain('zak=[redacted]');
    expect(r).toContain('&pwd=1');
  });

  test('removes JWTs and bearer tokens', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlLXBhcnQ';
    const r = evalLib(`out(redact('jwt ${jwt} / Authorization: Bearer abc.DEF_123-xyz', []));`);
    expect(r).not.toContain(jwt);
    expect(r).toContain('[redacted-jwt]');
    expect(r).not.toContain('abc.DEF_123-xyz');
  });

  test('removes start_url and password fields from JSON strings and objects', () => {
    const r = evalLib(`
      const meeting = { id: 123, start_url: 'https://zoom.us/s/123?zak=abc', password: 'pw123456', topic: 'probe' };
      out({ text: redact(JSON.stringify(meeting), []), obj: redact(meeting, []) });
    `);
    expect(r.text).toContain('"start_url":"[redacted]"');
    expect(r.text).toContain('"password":"[redacted]"');
    expect(r.obj).toEqual({ id: 123, start_url: '[redacted]', password: '[redacted]', topic: 'probe' });
  });
});

describe('e2e/lib/config.js', () => {
  test('defaults', () => {
    const r = evalLib(`
      const cfg = config.loadConfig({ ZM_RTMS_CLIENT: 'rtms-client-id', ZM_RTMS_SECRET: 'rtms-client-secret' });
      out({ cfg, full: config.SUITES.full });
    `);
    const { cfg, full } = r;
    expect(cfg.run.suite).toBe('full');
    expect(cfg.run.scenarios).toEqual(full);
    expect(cfg.run.langs).toEqual(['node', 'python']);
    expect(cfg.run.platforms).toEqual(['darwin', 'linux']);
    expect(cfg.run).toMatchObject({ bots: 2, headed: false, keepMeeting: false, timeoutScale: 1, skipBuild: false, outDir: 'test-results/e2e' });
    expect(cfg.webhook).toMatchObject({ port: 8080, path: '/', zoomSecret: '' });
    // No Secret Token: a random per-run forward secret keeps the forwarded hop signed.
    expect(cfg.webhook.forwardSecret).toMatch(/^[0-9a-f]{48}$/);
    // Meeting SDK credentials fall back to the RTMS app.
    expect(cfg.sdk).toEqual({ key: 'rtms-client-id', secret: 'rtms-client-secret', version: '6.10.5' });
    expect(cfg.secrets).toEqual(expect.arrayContaining(['rtms-client-secret', cfg.webhook.forwardSecret]));
  });

  test('webhook Secret Token is reused as the forward secret', () => {
    const r = evalLib(`out(config.loadConfig({ ZM_RTMS_WEBHOOK_SECRET: 'zoom-secret-token' }).webhook);`);
    expect(r).toMatchObject({ zoomSecret: 'zoom-secret-token', forwardSecret: 'zoom-secret-token' });
  });

  test('suite selection and overrides', () => {
    const r = evalLib(`
      const smoke = config.loadConfig({ RTMS_E2E_SUITE: 'SMOKE' }).run;
      const picked = config.loadConfig({ RTMS_E2E_SCENARIOS: ' core , proxy ,', RTMS_E2E_PLATFORMS: 'darwin', RTMS_E2E_LANGS: 'python',
        RTMS_E2E_BOTS: '3', RTMS_E2E_HEADED: 'yes', RTMS_E2E_TIMEOUT_SCALE: '2.5' }).run;
      let invalid;
      try { config.loadConfig({ RTMS_E2E_SUITE: 'nightly' }); } catch (e) { invalid = e.message; }
      out({ smoke, picked, invalid });
    `);
    expect(r.smoke).toMatchObject({ suite: 'smoke', scenarios: ['webhook-selftest', 'core'], platforms: ['linux'] });
    expect(r.picked).toMatchObject({ scenarios: ['core', 'proxy'], platforms: ['darwin'], langs: ['python'], bots: 3, headed: true, timeoutScale: 2.5 });
    expect(r.invalid).toMatch(/RTMS_E2E_SUITE must be one of smoke, full/);
  });

  test('assertConfig() lists missing variables and points to .env.development', () => {
    const r = evalLib(`
      const errors = {};
      try { config.assertConfig(config.loadConfig({})); } catch (e) { errors.all = e.message; }
      try { config.assertConfig(config.loadConfig({ ZM_RTMS_CLIENT: 'id', ZM_RTMS_SECRET: 'secret' }), ['rtms', 'bots']); } catch (e) { errors.none = e.message; }
      try { config.assertConfig(config.loadConfig({ RTMS_E2E_S2S_ACCOUNT_ID: 'acct' }), ['zoomApi']); } catch (e) { errors.partial = e.message; }
      out(errors);
    `);
    for (const name of ['RTMS_E2E_S2S_ACCOUNT_ID', 'RTMS_E2E_S2S_CLIENT_ID', 'RTMS_E2E_S2S_CLIENT_SECRET',
      'RTMS_E2E_HOST_USER', 'ZM_RTMS_CLIENT', 'ZM_RTMS_SECRET', 'RTMS_E2E_SDK_KEY', 'RTMS_E2E_SDK_SECRET']) {
      expect(r.all).toContain(name);
    }
    expect(r.all).toContain('.env.development');
    expect(r.none).toBeUndefined();
    expect(r.partial).not.toContain('RTMS_E2E_S2S_ACCOUNT_ID');
    expect(r.partial).toContain('RTMS_E2E_S2S_CLIENT_ID');
  });
});

describe('e2e/lib/protocol.js', () => {
  test('encode() writes one JSON line', () => {
    const r = evalLib(`out(protocol.encode({ id: 1, cmd: 'hello' }));`);
    expect(r).toBe('{"id":1,"cmd":"hello"}\n');
  });

  test('LineReader splits, merges chunks and routes non-JSON text', () => {
    const r = evalLib(`
      const messages = [];
      const texts = [];
      const reader = new protocol.LineReader((m) => messages.push(m), (t) => texts.push(t));
      reader.push(Buffer.from('{"ev":"ready"}\\n{"ev":"re'));
      const afterFirst = messages.length;
      reader.push('ply","id":1}\\n\\n  \\n-- Build files written --\\n{"ev":"cb","name":"leave"}\\n{"partial"');
      out({ afterFirst, messages, texts, pending: reader.buffer });
    `);
    expect(r.afterFirst).toBe(1);
    expect(r.messages).toEqual([{ ev: 'ready' }, { ev: 'reply', id: 1 }, { ev: 'cb', name: 'leave' }]);
    expect(r.texts).toEqual(['-- Build files written --']);
    expect(r.pending).toBe('{"partial"');
  });
});

describe('e2e/lib/receiver.js', () => {
  // Posts unsigned deliveries (no ZM_RTMS_WEBHOOK_SECRET) to a receiver on an
  // ephemeral loopback port and reports what it decided for each.
  function runReceiver(steps) {
    return evalLib(`
      const { Receiver } = await import(${moduleUrl('receiver.js')});
      const cfg = { secrets: [], webhook: { port: 0, path: '/', zoomSecret: '', forwardSecret: 'fwd' } };
      const r = new Receiver(cfg);
      await r.start();
      const post = async (event, payload) => {
        const res = await fetch('http://127.0.0.1:' + r.port + '/', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ event, payload }),
        });
        await res.arrayBuffer();
        await r.queue;   // dispatch (and any uuid confirmation) has finished
      };
      const zoom = 'wss://rtms-sjc1.zoom.us:443';
      const started = (uuid, stream, urls = zoom) => post('meeting.rtms_started',
        { meeting_uuid: uuid, rtms_stream_id: stream, server_urls: urls });
      const stopped = (uuid, stream) => post('meeting.rtms_stopped', { meeting_uuid: uuid, rtms_stream_id: stream });
      const seen = () => r.history.map((h) => [h.event.split('.')[1], h.payload.meeting_uuid, h.streamId, h.ours]);
      try {
        ${steps}
      } finally {
        await r.stop();
      }
    `);
  }

  test('zoomServerUrls() accepts only wss:// on Zoom hosts', () => {
    const r = evalLib(`
      const { zoomServerUrls } = await import(${moduleUrl('receiver.js')});
      out([
        zoomServerUrls('wss://rtms.zoom.us'),
        zoomServerUrls('wss://a.zoom.us:443,wss://b.zoomgov.com'),
        zoomServerUrls('wss://zoom.us.evil.example'),
        zoomServerUrls('ws://rtms.zoom.us'),
        zoomServerUrls('wss://rtms.zoom.us,wss://evil.example'),
        zoomServerUrls(''),
      ]);
    `);
    expect(r).toEqual([true, true, false, false, false, false]);
  });

  test('a known uuid is never replaced by another meeting\'s rtms_started', () => {
    const r = runReceiver(`
      r.setMeeting({ id: 123, uuid: 'ours' });
      r.expectStart();
      await started('ours', 's1');
      await started('other', 's2');   // learning stopped once our start arrived
      r.expectStart();
      await started('stranger', 's3'); // uuid known and no confirm(): not adopted
      out({ seen: seen(), uuids: [...r.meetingUuids] });
    `);
    expect(r.seen).toEqual([
      ['rtms_started', 'ours', 's1', true],
      ['rtms_started', 'other', 's2', false],
      ['rtms_started', 'stranger', 's3', false],
    ]);
    expect(r.uuids).toEqual(['ours']);
  });

  test('an unknown live uuid is adopted only when confirm() says it is this meeting', () => {
    const r = runReceiver(`
      const asked = [];
      r.setMeeting({ id: 123, uuid: 'scheduled', confirm: async (uuid) => { asked.push(uuid); return uuid === 'live'; } });
      r.expectStart();
      await started('foreign', 's1');
      await started('live', 's2');
      await started('later', 's3');    // learning ended with the adoption
      out({ seen: seen(), asked, uuids: [...r.meetingUuids].sort() });
    `);
    expect(r.asked).toEqual(['foreign', 'live']);
    expect(r.seen.map((s) => s[3])).toEqual([false, true, false]);
    expect(r.uuids).toEqual(['live', 'scheduled']);
  });

  test('retries are dropped, failovers forwarded, and a stopped stream id may start again', () => {
    const r = runReceiver(`
      r.setMeeting({ id: 123, uuid: 'ours' });
      await started('ours', 's1');
      await started('ours', 's1');                       // exact retry
      await started('ours', 's1', 'wss://b.zoom.us');    // new body: failover
      await stopped('ours', 's1');
      await started('ours', 's1');                       // reused id after stop
      out({ seen: seen(), duplicates: r.duplicates.map((d) => d.kind) });
    `);
    expect(r.duplicates).toEqual(['retry', 'failover']);
    expect(r.seen).toEqual([
      ['rtms_started', 'ours', 's1', true],
      ['rtms_started', 'ours', 's1', true],
      ['rtms_stopped', 'ours', 's1', true],
      ['rtms_started', 'ours', 's1', true],
    ]);
  });

  test('unverified rtms_started pointing at a non-Zoom server is refused', () => {
    const r = runReceiver(`
      r.setMeeting({ id: 123, uuid: 'ours' });
      await started('ours', 's1', 'wss://attacker.example');
      out({ seen: seen(), host: r.host });
    `);
    expect(r.seen).toEqual([['rtms_started', 'ours', 's1', false]]);
    expect(r.host).toBe('127.0.0.1');
  });
});
