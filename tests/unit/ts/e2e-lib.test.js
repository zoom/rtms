/**
 * Unit tests for the live probe's shared helpers (tests/e2e/lib/*.js).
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
const VECTORS_PATH = path.resolve(__dirname, '../../fixtures/webhook_vectors.json');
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

describe('tests/e2e/lib/webhook.js', () => {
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

describe('tests/e2e/lib/redact.js', () => {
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

describe('tests/e2e/lib/config.js', () => {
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
    // No Secret Token: the subjects' webhook servers run unverified, as an app without one would.
    expect(cfg.webhook).toEqual({ port: 8080, path: '/', zoomSecret: '' });
    // Meeting SDK credentials fall back to the RTMS app.
    expect(cfg.sdk).toEqual({ key: 'rtms-client-id', secret: 'rtms-client-secret', version: '6.10.5' });
    expect(cfg.secrets).toEqual(expect.arrayContaining(['rtms-client-secret']));
  });

  test('webhook endpoint follows ZM_RTMS_PORT / ZM_RTMS_PATH and the Secret Token is a secret', () => {
    const r = evalLib(`out(config.loadConfig({ ZM_RTMS_WEBHOOK_SECRET: 'zoom-secret-token', ZM_RTMS_PORT: '9090', ZM_RTMS_PATH: '/zoom' }));`);
    expect(r.webhook).toEqual({ port: 9090, path: '/zoom', zoomSecret: 'zoom-secret-token' });
    expect(r.secrets).toContain('zoom-secret-token');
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

  test('assertConfig() lists missing variables and points to .env.test', () => {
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
    expect(r.all).toContain('.env.test');
    expect(r.none).toBeUndefined();
    expect(r.partial).not.toContain('RTMS_E2E_S2S_ACCOUNT_ID');
    expect(r.partial).toContain('RTMS_E2E_S2S_CLIENT_ID');
  });
});

describe('tests/e2e/lib/protocol.js', () => {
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

describe('tests/e2e/lib/feed.js', () => {
  // Feeds subject `webhook` events (as lib/subject.js delivers them) into a Feed
  // and reports what it decided. `confirm` stands for GET /meetings/{uuid}.
  function runFeed(steps) {
    return evalLib(`
      const { Feed } = await import(${moduleUrl('feed.js')});
      const feed = new Feed({ secrets: [] });
      let rt = 1000;
      const deliver = (fields) => feed.ingest({ ev: 'webhook', accepted: true, rt: rt++, ...fields }, 'node-darwin');
      const started = (uuid, stream, bodyHash = 'h1', extra = {}) =>
        deliver({ event: 'meeting.rtms_started', meeting_uuid: uuid, streamId: stream, bodyHash, action: 'join', ...extra });
      const stopped = (uuid, stream, stop_reason = 1) =>
        deliver({ event: 'meeting.rtms_stopped', meeting_uuid: uuid, streamId: stream, stop_reason });
      const seen = () => feed.history.map((h) => [h.event.split('.')[1], h.meetingUuid, h.streamId, h.ours]);
      ${steps}
    `);
  }

  test("a known uuid is never replaced by another meeting's rtms_started", () => {
    const r = runFeed(`
      feed.setMeeting({ id: 123, uuid: 'ours' });
      feed.expectStart();
      await started('ours', 's1');
      await started('other', 's2');     // learning stopped once our start arrived
      feed.expectStart();
      await started('stranger', 's3');  // no confirm(): unknown uuids are never adopted
      out({ seen: seen(), identity: feed.identity() });
    `);
    expect(r.seen).toEqual([
      ['rtms_started', 'ours', 's1', true],
      ['rtms_started', 'other', 's2', false],
      ['rtms_started', 'stranger', 's3', false],
    ]);
    expect(r.identity).toEqual({ id: '123', uuids: ['ours'] });
  });

  test('an unknown live uuid is adopted only when confirm() says it is this meeting, within the window', () => {
    const r = runFeed(`
      const asked = [];
      const identities = [];
      feed.on('meeting', (m) => identities.push(m.uuids.slice().sort()));
      feed.setMeeting({ id: 123, uuid: 'scheduled', confirm: async (uuid) => { asked.push(uuid); return uuid === 'live'; } });
      await started('foreign', 's1');   // expectStart() not called: no lookup
      feed.expectStart();
      await started('foreign', 's2');
      await started('live', 's3');
      await started('later', 's4');     // learning ended with the adoption
      feed.expectStart({ windowMs: -1 });
      await started('expired', 's5');   // window already over
      out({ seen: seen().map((x) => x[3]), asked, identities });
    `);
    expect(r.asked).toEqual(['foreign', 'live']);
    expect(r.seen).toEqual([false, false, true, false, false]);
    expect(r.identities).toEqual([['scheduled'], ['live', 'scheduled']]);
  });

  test('meeting_id matches without a uuid; addMeetingUuid() adopts earlier deliveries', () => {
    const r = runFeed(`
      feed.setMeeting({ id: 123 });
      await deliver({ event: 'meeting.rtms_started', meeting_id: 123, meeting_uuid: 'u0', streamId: 's0', bodyHash: 'a' });
      await started('u1', 's1', 'b', { action: 'held', reason: "not this run's meeting" });
      const reemitted = [];
      feed.on('event', (rec) => reemitted.push([rec.streamId, rec.ours, rec.action]));
      feed.addMeetingUuid('u1');
      out({ seen: seen().map((x) => x[3]), reemitted, current: feed.currentStream()?.streamId });
    `);
    expect(r.seen).toEqual([true, true]);
    expect(r.reemitted).toEqual([['s1', true, 'held']]);
    expect(r.current).toBe('s1');
  });

  test('retries and failovers are classified; a stopped stream id may start again', () => {
    const r = runFeed(`
      feed.setMeeting({ id: 123, uuid: 'ours' });
      await started('ours', 's1', 'h1');
      await started('ours', 's1', 'h1');   // same body: retry
      await started('ours', 's1', 'h2');   // new body: failover
      await started('ours', 's1', 'h2');   // the failover body again: retry
      const running = feed.isRunning('s1');
      await stopped('ours', 's1');
      const afterStop = feed.currentStream();
      await started('ours', 's1', 'h1');   // reused id after stop: a new start
      out({ duplicates: feed.duplicates.map((d) => d.kind), running, afterStop, current: feed.currentStream()?.streamId });
    `);
    expect(r.duplicates).toEqual(['retry', 'failover', 'retry']);
    expect(r.running).toBe(true);
    expect(r.afterStop).toBeNull();
    expect(r.current).toBe('s1');
  });

  test('currentStream() is the latest start without a stop; other meetings do not count', () => {
    const r = runFeed(`
      feed.setMeeting({ id: 123, uuid: 'ours' });
      await started('ours', 'a');
      await started('ours', 'b');
      await started('other', 'c');
      const both = feed.currentStream()?.streamId;
      await stopped('other', 'b');       // another meeting's stop does not stop ours
      const still = feed.currentStream()?.streamId;
      await stopped('ours', 'b');
      const left = feed.currentStream()?.streamId;
      feed.clearRunning();
      out({ both, still, left, none: feed.currentStream() });
    `);
    expect(r).toEqual({ both: 'b', still: 'b', left: 'a', none: null });
  });

  test('waitFor() sees earlier records with since, later arrivals, and times out', () => {
    const r = runFeed(`
      feed.setMeeting({ id: 123, uuid: 'ours' });
      await started('ours', 's1');
      const early = await feed.waitFor((x) => x.event === 'meeting.rtms_started' && x.ours, 50, 'start', { since: 0 });
      const later = feed.waitFor((x) => x.event === 'meeting.rtms_stopped', 1000, 'stop');
      await stopped('ours', 's1', 6);
      const stop = await later;
      let timeout;
      try { await feed.waitFor(() => false, 10, 'nothing'); } catch (e) { timeout = e.message; }
      out({ early: early.streamId, stop: [stop.streamId, stop.stopReason], timeout });
    `);
    expect(r.early).toBe('s1');
    expect(r.stop).toEqual(['s1', 6]);
    expect(r.timeout).toMatch(/timed out .* waiting for nothing/);
  });

  test('rejected deliveries are listed separately; selftest traffic is ignored', () => {
    const r = runFeed(`
      feed.setMeeting({ id: 123, uuid: 'ours' });
      await feed.ingest({ ev: 'webhook', accepted: false, status: 401, reason: 'mismatch', rt: 5 }, 'python-linux');
      await feed.ingest({ ev: 'webhook', accepted: false, status: 401, reason: 'mismatch', selftest: true, rt: 6 });
      await feed.ingest({ ev: 'webhook', accepted: true, event: 'probe.selftest', selftest: true, rt: 7 });
      out({ rejected: feed.rejected.map((x) => [x.status, x.reason, x.source]), history: feed.history.length });
    `);
    expect(r.rejected).toEqual([[401, 'mismatch', 'python-linux']]);
    expect(r.history).toBe(0);
  });
});

describe('tests/e2e/lib/meeting-state.js', () => {
  function runState(steps) {
    return evalLib(`
      const { MeetingState, utcTime } = await import(${moduleUrl('meeting-state.js')});
      const st = new MeetingState();
      ${steps}
    `);
  }

  test('nothing counts as an end before the host started the meeting', () => {
    const r = runState(`
      const before = st.noteLeave(6);
      st.hostStarted(Date.UTC(2026, 11, 2, 23, 22, 9));
      const other = st.noteLeave(1);
      const leave = st.noteLeave(6, { t: Date.UTC(2026, 11, 2, 23, 23, 27), source: 'node-darwin SDK client' });
      const again = st.noteStopped({ ours: true, event: 'meeting.rtms_stopped', stopReason: 6 });
      out({ before, other, leave, again, early: st.endedEarly, message: st.message(), time: utcTime(Date.UTC(2026, 0, 1, 1, 2, 3)) });
    `);
    expect(r).toMatchObject({ before: false, other: false, leave: true, again: false, early: true, time: '01:02:03 UTC' });
    expect(r.message).toBe('meeting ended at 23:23:27 UTC (onLeave reason 6 MEETING_ENDED in the node-darwin SDK client); ' +
      'the host ended or left the meeting');
  });

  test('rtms_stopped stop_reason 6 and REST code 3000 mark the end; a deliberate end is not early', () => {
    const r = runState(`
      st.hostStarted();
      const foreign = st.noteStopped({ ours: false, event: 'meeting.rtms_stopped', stopReason: 6 });
      const stop = st.noteStopped({ ours: true, event: 'meeting.rtms_stopped', stopReason: 6, receivedAt: 0 });
      const rest = new MeetingState();
      rest.hostStarted();
      const api = rest.noteApiError({ name: 'MeetingEndedError', action: 'pause', zoomMessage: 'Meeting has not started.', at: 0 });
      const plain = new MeetingState();
      plain.hostStarted();
      const otherError = plain.noteApiError(new Error('HTTP 500'));
      const deliberate = new MeetingState();
      deliberate.hostStarted();
      deliberate.expectEnd();
      deliberate.noteLeave(6);
      const early = await Promise.race([deliberate.whenEndedEarly().then(() => 'early'), new Promise((r) => setTimeout(() => r('none'), 20))]);
      out({ foreign, stop, stopMsg: st.ended.reason, api, apiMsg: rest.ended.reason, otherError, deliberateEnded: !!deliberate.ended,
        deliberateEarly: deliberate.endedEarly, early });
    `);
    expect(r).toMatchObject({ foreign: false, stop: true, api: true, otherError: false, deliberateEnded: true,
      deliberateEarly: false, early: 'none' });
    expect(r.stopMsg).toBe('meeting.rtms_stopped stop_reason 6 MEETING_ENDED');
    expect(r.apiMsg).toBe('REST RTMS pause answered code 3000 "Meeting has not started."');
  });
});

describe('tests/e2e/lib/zoom-api.js errors', () => {
  test('code 3000 after the start reads as an ended meeting, without start_url advice', () => {
    const r = evalLib(`
      const { ZoomApiError, MeetingEndedError } = await import(${moduleUrl('zoom-api.js')});
      const cause = new ZoomApiError({ status: 400, code: 3000, message: 'Meeting has not started.',
        path: '/live_meetings/123/rtms_app/status', method: 'PATCH' });
      const ended = new MeetingEndedError({ meetingId: 123, action: 'stop', cause });
      out({ before: cause.message, ended: ended.message, name: ended.name, code: ended.code, action: ended.action });
    `);
    expect(r.before).toMatch(/open the start_url/);
    expect(r.ended).toMatch(/^meeting 123 has ended: Zoom answered PATCH \/live_meetings\/123\/rtms_app\/status with HTTP 400, code 3000/);
    expect(r.ended).not.toMatch(/start_url/);
    expect(r).toMatchObject({ name: 'MeetingEndedError', code: 3000, action: 'stop' });
  });
});

describe('tests/e2e/lib/runner.js missingStartDetail()', () => {
  function detail(steps) {
    return evalLib(`
      const { Feed } = await import(${moduleUrl('feed.js')});
      const { missingStartDetail } = await import(${moduleUrl('runner.js')});
      const cfg = { secrets: [], webhook: { port: 8080, path: '/', zoomSecret: 'x' } };
      const feed = new Feed(cfg);
      feed.setMeeting({ id: 123, uuid: 'ours' });
      ${steps}
      out(missingStartDetail(feed, cfg, 0, 90000));
    `);
  }

  test('a delivery rejected for its signature names ZM_RTMS_WEBHOOK_SECRET', () => {
    const r = detail(`await feed.ingest({ ev: 'webhook', accepted: false, status: 401, reason: 'mismatch', rt: 1 }, 'node-darwin');`);
    expect(r).toMatch(/^Zoom delivered 1 webhook\(s\) but the SDK webhook server rejected them with 401: the signature did not match ZM_RTMS_WEBHOOK_SECRET/);
  });

  test('another meeting, other events, or nothing at all', () => {
    const foreign = detail(`await feed.ingest({ ev: 'webhook', accepted: true, event: 'meeting.rtms_started', meeting_uuid: 'x', streamId: 's', rt: 1 });`);
    const other = detail(`await feed.ingest({ ev: 'webhook', accepted: true, event: 'meeting.rtms_stopped', meeting_uuid: 'ours', streamId: 's', rt: 1 });`);
    const nothing = detail('');
    expect(foreign).toMatch(/none confirmed to be meeting 123/);
    expect(other).toMatch(/webhooks arrived \(meeting\.rtms_stopped\) but no meeting\.rtms_started for this meeting within 90 s/);
    expect(nothing).toMatch(/nothing arrived within 90 s: .*localhost:8080\//);
  });
});

describe('tests/e2e/lib/subject.js binaryFormat()', () => {
  test('tells Mach-O and ELF addons apart (stale cross-platform builds are refused)', () => {
    const r = evalLib(`
      const { binaryFormat } = await import(${moduleUrl('subject.js')});
      const { mkdtempSync, writeFileSync } = await import('node:fs');
      const { join } = await import('node:path');
      const { tmpdir } = await import('node:os');
      const dir = mkdtempSync(join(tmpdir(), 'rtms-e2e-'));
      const file = (name, bytes) => { const p = join(dir, name); writeFileSync(p, Buffer.from(bytes)); return p; };
      out({
        elf: binaryFormat(file('elf', [0x7f, 0x45, 0x4c, 0x46, 2, 1])),
        macho: binaryFormat(file('macho', [0xcf, 0xfa, 0xed, 0xfe, 0x0c, 0x00])),
        other: binaryFormat(file('text', [0x23, 0x21, 0x2f, 0x62])),
        missing: binaryFormat(join(dir, 'missing.node')),
      });
    `);
    expect(r).toEqual({ elf: 'ELF', macho: 'Mach-O', other: null, missing: null });
  });
});
