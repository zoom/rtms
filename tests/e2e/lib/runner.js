// Orchestrates a probe run: meeting setup, builds, subjects × scenarios,
// expectations, cleanup and the report. See tests/e2e/PROTOCOL.md.

import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { join, resolve, delimiter } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertConfig } from './config.js';
import { redact } from './redact.js';
import { Feed } from './feed.js';
import { MeetingState, MeetingEndedEarly } from './meeting-state.js';
import { ZoomApi } from './zoom-api.js';
import { startHost, HOST_HELP } from './host.js';
import { ConnectProxy } from './proxy.js';
import { Subject, ROOT } from './subject.js';
import { evaluate } from './expect.js';
import { writeReport } from './report.js';

const SCENARIO_DIR = join(ROOT, 'tests', 'e2e', 'scenarios');
const PLATFORM_ORDER = { darwin: 0, linux: 1 };
const LANGS = ['node', 'python'];
const DRIVE_TIMEOUT_MS = 10 * 60_000;
const HOST_START_TIMEOUT_MS = 3 * 60_000;
const AUTO_START_WAIT_MS = 20_000;   // after the host started: does RTMS start with the meeting?
const LEARN_AFTER_START_MS = 120_000;
const STARTED_TIMEOUT_MS = 90_000;
// A start sent right after a stop is occasionally accepted (204) without a
// meeting.rtms_started ever arriving, so leave a gap after each stop.
const START_AFTER_STOP_MS = 2_000;
const JOIN_TIMEOUT_MS = 60_000;
const STOP_WAIT_MS = 20_000;
const MEDIA_WAIT_MS = 45_000;
const SESSION_UPDATE_WAIT_MS = 15_000;
const SESSION_EVENT_PAUSE = 3;   // SESSION_PAUSE
const SESSION_EVENT_RESUME = 4;  // SESSION_RESUME
const LAST_SCENARIO = 'end-meeting';
const BOT_METHODS = ['ensureJoined', 'leave', 'rejoin', 'sendChat', 'startShare', 'stopShare', 'cameraOff', 'cameraOn'];
export const WAITING_ROOM_MESSAGE = 'the meeting was created with the waiting room on (account or group setting ' +
  'enforces it): turn off Waiting Room for the host user';

// What the first subject is prepared with before the host starts the meeting:
// if RTMS starts with the meeting, it joins that stream as an app would.
const STANDBY_SPEC = { scenario: 'auto-start', media: ['audio'], events: ['joinConfirm', 'leave', 'sessionUpdate'], logLevel: 'debug' };
const PREFLIGHT_SPEC = {
  scenario: 'preflight', media: ['audio', 'video', 'transcript'], events: ['joinConfirm', 'leave', 'sessionUpdate'], logLevel: 'debug',
};

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(signal.reason ?? new Error('aborted'));
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => {
    clearTimeout(timer);
    reject(signal.reason ?? new Error('aborted'));
  }, { once: true });
});

const message = (err) => (err?.message ?? String(err));
const isStart = (r) => r.event === 'meeting.rtms_started' && r.ours;

function once(fn) {
  let promise = null;
  return (...args) => (promise ??= Promise.resolve().then(() => fn(...args)));
}

// --- scenarios ---------------------------------------------------------------

function availableScenarios() {
  if (!existsSync(SCENARIO_DIR)) return [];
  return readdirSync(SCENARIO_DIR).filter((f) => f.endsWith('.js')).map((f) => f.slice(0, -3)).sort();
}

export async function loadScenarios(names) {
  const available = availableScenarios();
  const scenarios = [];
  for (const name of names) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(name) || !available.includes(name)) {
      throw new Error(`Unknown scenario "${name}" (from RTMS_E2E_SCENARIOS / RTMS_E2E_SUITE). ` +
        `Available: ${available.join(', ') || 'none'}`);
    }
    const mod = await import(pathToFileURL(join(SCENARIO_DIR, `${name}.js`)).href);
    const scenario = mod.default;
    if (!scenario || typeof scenario !== 'object') throw new Error(`tests/e2e/scenarios/${name}.js has no default export`);
    if (typeof scenario.drive !== 'function') throw new Error(`scenario ${name}: drive(ctx) is missing`);
    if (!Array.isArray(scenario.expectations)) throw new Error(`scenario ${name}: expectations must be an array`);
    scenarios.push({ ...scenario, name: scenario.name || name });
  }
  // end-meeting ends the shared meeting, so it always runs last.
  return [...scenarios.filter((s) => s.name !== LAST_SCENARIO), ...scenarios.filter((s) => s.name === LAST_SCENARIO)];
}

// --- helpers -----------------------------------------------------------------

// Run a command from the repo root with its output going to fileLog only.
function runCommand(cmd, args, { fileLog, log, env = process.env }) {
  log(`$ ${cmd} ${args.join(' ')}`);
  fileLog(`$ ${cmd} ${args.join(' ')}`);
  return new Promise((resolve, reject) => {
    const tail = [];
    const child = spawn(cmd, args, { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const onData = (chunk) => {
      const text = chunk.toString('utf8');
      fileLog(text.replace(/\n$/, ''));
      tail.push(...text.split('\n').filter(Boolean));
      if (tail.length > 30) tail.splice(0, tail.length - 30);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', (err) => reject(new Error(`${cmd} could not be started: ${err.message}`)));
    child.on('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${cmd} ${args.join(' ')} exited with ${code}\n${tail.join('\n')}`));
    });
  });
}

async function buildDarwin(langs, io) {
  const failed = {};
  if (langs.includes('node')) {
    await runCommand('task', ['build:js'], io).catch((err) => { failed.node = message(err); });
  }
  if (langs.includes('python')) {
    try {
      // Build with the venv's python3 so the wheel tag matches the interpreter
      // that installs it; --no-index keeps pip from falling back to PyPI.
      const venvEnv = { ...process.env, PATH: `${join(ROOT, '.venv', 'bin')}${delimiter}${process.env.PATH ?? ''}` };
      await runCommand('task', ['build:py'], { ...io, env: venvEnv });
      await runCommand('.venv/bin/pip', ['install', '--force-reinstall', '--quiet', '--no-index', '--find-links=dist/py', 'rtms'], io);
    } catch (err) {
      failed.python = message(err);
    }
  }
  return failed;
}

function orderPlatforms(platforms) {
  for (const p of platforms) {
    if (!(p in PLATFORM_ORDER)) throw new Error(`RTMS_E2E_PLATFORMS: unknown platform "${p}" (darwin, linux)`);
  }
  if (platforms.includes('darwin') && process.platform !== 'darwin') {
    throw new Error('The darwin platform needs a macOS host (set RTMS_E2E_PLATFORMS=linux)');
  }
  return [...new Set(platforms)].sort((a, b) => PLATFORM_ORDER[a] - PLATFORM_ORDER[b]);
}

function checkLangs(langs) {
  for (const l of langs) {
    if (!LANGS.includes(l)) throw new Error(`RTMS_E2E_LANGS: unknown language "${l}" (node, python)`);
  }
  return [...new Set(langs)];
}

// Lazy bots: created (and their module's browser started) on first use.
function lazyBots(factory) {
  let instance = null;
  const get = () => (instance ??= factory());
  const facade = {
    get started() { return instance !== null; },
    get names() { return instance ? instance.names : []; },
    get speechKeywords() { return instance ? instance.speechKeywords : []; },
    instance: () => instance,
  };
  for (const name of BOT_METHODS) {
    facade[name] = async (...args) => {
      try {
        return await get()[name](...args);
      } catch (err) {
        return { ok: false, detail: `bots.${name} threw: ${message(err)}` };
      }
    };
  }
  return facade;
}

// bots.js needs Playwright; offline runs (webhook-selftest only) work without it.
async function loadBotsModule() {
  try {
    return { botsModule: await import('./bots.js'), botsError: null };
  } catch (err) {
    return { botsModule: null, botsError: message(err) };
  }
}

function makeBots(mods, cfg, meeting, outDir, log) {
  if (!mods?.botsModule) throw new Error(`tests/e2e/lib/bots.js could not be loaded: ${mods?.botsError}`);
  const Bots = mods.botsModule.Bots ?? mods.botsModule.default;
  if (typeof Bots !== 'function') throw new Error('tests/e2e/lib/bots.js does not export class Bots');
  return new Bots(cfg, { meeting, log, outDir: join(outDir, 'bots') });
}

async function closeBots(bots, log) {
  const inst = bots?.instance?.();
  if (!inst) return;
  try {
    await (inst.close?.() ?? inst.stop?.());
  } catch (err) {
    log(`bots: close failed: ${message(err)}`);
  }
}

// --- orphaned meetings ---------------------------------------------------------
// Each created meeting is recorded under <outDir>/pending-meetings/ until it is
// deleted, so a run that was killed (SIGKILL, crash, sleep) is cleaned up by the
// next one. Only ids recorded here are ever touched.

function pendingDir(cfg) {
  return resolve(ROOT, cfg.run.outDir, 'pending-meetings');
}

function recordPendingMeeting(cfg, runId, meeting) {
  const dir = pendingDir(cfg);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${runId}.json`);
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ id: meeting.id, createdAt: new Date().toISOString(), runId })}\n`);
  renameSync(tmp, file);
  return file;
}

function forgetPendingMeeting(file) {
  if (file) rmSync(file, { force: true });
}

// End and delete meetings left behind by earlier runs. A file is removed only
// when the meeting is gone; on any other error it stays for the next run.
async function sweepPendingMeetings(cfg, api, log) {
  const dir = pendingDir(cfg);
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir).filter((f) => f.endsWith('.json'))) {
    const file = join(dir, name);
    let id;
    try {
      id = JSON.parse(readFileSync(file, 'utf8'))?.id;
    } catch {
      id = undefined;
    }
    if (id === undefined || id === null || !/^\d+$/.test(String(id))) {
      log(`pending-meetings: removing unreadable record ${name}`);
      forgetPendingMeeting(file);
      continue;
    }
    try {
      await api.endMeeting(id);
      await api.deleteMeeting(id);
      forgetPendingMeeting(file);
      log(redact(`pending-meetings: cleaned up meeting ${id} left by an earlier run`, cfg.secrets));
    } catch (err) {
      log(redact(`pending-meetings: could not clean up meeting ${id}: ${message(err)} (will retry next run)`, cfg.secrets));
    }
  }
}

// --- the live meeting ------------------------------------------------------------

// Point the feed at a meeting; it confirms unknown uuids through REST.
function watchMeeting(feed, api, meeting) {
  feed.setMeeting({
    id: meeting.id,
    uuid: meeting.raw?.uuid,
    confirm: async (uuid) => String((await api.getMeetingByUuid(uuid))?.id) === String(meeting.id),
  });
}

// Read the meeting back: an account or group setting can keep the waiting room
// on although the probe asked for waiting_room: false.
async function checkWaitingRoom(api, meeting) {
  const readBack = await api.getMeeting(meeting.id);
  const on = readBack?.settings?.waiting_room === true;
  return { ok: !on, detail: on ? WAITING_ROOM_MESSAGE : 'settings.waiting_room is false' };
}

// Open the start_url in the desktop client and wait until Zoom reports the
// meeting as started, printing HOST_HELP while waiting.
async function startMeetingAsHost({ api, meeting, cfg, log }) {
  await startHost(meeting.startUrl, { log, secrets: cfg.secrets });
  let helped = false;
  let lastStatusLog = 0;
  const live = await api.waitForStarted(meeting.id, {
    timeoutMs: HOST_START_TIMEOUT_MS * cfg.run.timeoutScale,
    intervalMs: 3000,
    onWait: ({ status, elapsedMs }) => {
      if (!helped && elapsedMs > 15_000) {
        helped = true;
        log(`waiting for the host to start the meeting (status "${status}")\n${HOST_HELP}`);
      } else if (elapsedMs - lastStatusLog > 30_000) {
        lastStatusLog = elapsedMs;
        log(`still waiting for the meeting to start (status "${status}", ${Math.round(elapsedMs / 1000)} s)`);
      }
    },
  });
  log(`meeting ${meeting.id} started by the host`);
  return live;
}

function signatureNote(cfg) {
  return cfg.webhook.zoomSecret
    ? 'signature verified by the SDK webhook server'
    : 'signature NOT verified (ZM_RTMS_WEBHOOK_SECRET not set)';
}

const REJECT_REASONS = {
  mismatch: 'the signature did not match ZM_RTMS_WEBHOOK_SECRET (set it to the RTMS app\'s Secret Token)',
  'stale-timestamp': 'x-zm-request-timestamp was outside the allowed window (check this computer\'s clock)',
  'missing-headers': 'the request had no x-zm-signature / x-zm-request-timestamp headers (something between Zoom and the probe removed them)',
};

// Why no meeting.rtms_started for this meeting arrived since `since`.
export function missingStartDetail(feed, cfg, since, waitedMs) {
  const rejected = feed.rejected.filter((r) => r.receivedAt >= since);
  if (rejected.length) {
    const reasons = [...new Set(rejected.map((r) => r.reason || 'unknown'))];
    return `Zoom delivered ${rejected.length} webhook(s) but the SDK webhook server rejected them with 401: ` +
      reasons.map((r) => REJECT_REASONS[r] || r).join('; ');
  }
  const seen = feed.history.filter((r) => r.receivedAt >= since);
  const foreign = seen.filter((r) => r.event === 'meeting.rtms_started' && !r.ours);
  if (foreign.length) {
    return `${foreign.length} meeting.rtms_started arrived, none confirmed to be meeting ${feed.meetingId} ` +
      '(another meeting of the RTMS app, or GET /meetings/{uuid} failed)';
  }
  if (seen.length) {
    return `webhooks arrived (${[...new Set(seen.map((r) => r.event))].join(', ')}) but no meeting.rtms_started ` +
      `for this meeting within ${Math.round(waitedMs / 1000)} s`;
  }
  return `nothing arrived within ${Math.round(waitedMs / 1000)} s: check that the RTMS app's event subscription ` +
    `(meeting.rtms_started/stopped) points at your tunnel and that it forwards to localhost:${cfg.webhook.port}${cfg.webhook.path}`;
}

// Connects the feed, the meeting state and the active subject (one at a time
// holds the webhook port).
class Live {
  constructor({ feed, meetingState, log }) {
    this.feed = feed;
    this.meetingState = meetingState;
    this.log = log;
    this.subject = null;
    feed.on('meeting', () => { this.pushIdentity(); });
    feed.on('event', (record) => {
      meetingState.noteStopped(record);
      this.#joinHeld(record);
    });
    meetingState.on('ended', (ended) => {
      feed.clearRunning();
      if (!ended.expected) log(`${meetingState.message()}`);
    });
  }

  async use(subject) {
    this.subject = subject;
    this.feed.attach(subject);
    subject.on('message', (e) => {
      if (e.ev === 'cb' && e.name === 'leave') {
        this.meetingState.noteLeave(e.args?.[0], { t: e.rt, source: `${subject.label} SDK client` });
      }
    });
    await this.pushIdentity();
  }

  // Send this meeting's identity (id and known uuids) to the active subject.
  async pushIdentity() {
    const subject = this.subject;
    const meeting = this.feed.identity();
    if (!subject || subject.exited || !meeting) return;
    await subject.request('meeting', { meeting }).catch((err) => this.log(`${subject.label}: meeting update failed: ${message(err)}`));
  }

  // The subject kept an rtms_started it could not match yet; the feed has now
  // confirmed it is this meeting's: ask the subject to join it.
  async #joinHeld(record) {
    const subject = this.subject;
    if (!isStart(record) || record.action !== 'held' || record.joinRequested || !subject || subject.exited) return;
    if (record.source !== subject.label || !this.feed.isRunning(record.streamId)) return;
    record.joinRequested = true;
    await this.pushIdentity();
    try {
      await subject.request('join', { streamId: record.streamId });
      this.log(`${subject.label}: joining stream ${record.streamId} (its rtms_started was confirmed to be this meeting)`);
    } catch (err) {
      this.log(`${subject.label}: did not join stored stream ${record.streamId}: ${message(err)}`);
    }
  }
}

// REST stop of a running stream; waits (best-effort) for rtms_stopped and the subject's leave.
async function stopRunningStream({ api, meeting, feed, meetingState, subject, streamId, timeouts, log }) {
  const since = Date.now();
  try {
    await api.rtmsStatus(meeting.id, 'stop', meeting.hostId);
  } catch (err) {
    meetingState.noteApiError(err);
    if (Number(err.code) === 13277 && streamId) feed.forgetStream(streamId);   // it had already stopped
    throw err;
  }
  const [stopped, left] = await Promise.all([
    feed.waitFor((r) => r.event === 'meeting.rtms_stopped' && r.ours && (!streamId || r.streamId === streamId),
      timeouts(STOP_WAIT_MS), 'meeting.rtms_stopped', { since })
      .catch((err) => { log(message(err)); return null; }),
    subject
      ? subject.waitFor((e) => e.ev === 'cb' && e.name === 'leave', timeouts(STOP_WAIT_MS), 'leave callback', { since })
        .catch((err) => { log(message(err)); return null; })
      : null,
  ]);
  return { streamId, stopped, left };
}

// --- runAll ------------------------------------------------------------------

export async function runAll(cfg, { log = (m) => console.error(m), outDir, runId = String(Date.now()) } = {}) {
  const startedAt = Date.now();
  const fileLog = log.file ?? (() => {});
  const scale = cfg.run.timeoutScale || 1;
  const timeouts = (ms) => Math.round(ms * scale);
  outDir ??= join(ROOT, cfg.run.outDir, runId);
  const logDir = join(outDir, 'subjects');

  const results = [];
  const subjects = [];        // environment summary per subject
  const runNotes = {};
  const feed = new Feed(cfg, { log });
  const meetingState = new MeetingState();
  const live = new Live({ feed, meetingState, log });
  const res = { feed, meetingState, live, api: null, meeting: null, meetingEnded: false, bots: null, proxy: null, subject: null, pendingFile: null };
  let crash = null;

  const cleanup = once(async () => {
    if (res.subject) await res.subject.close().catch((err) => log(`subject close failed: ${message(err)}`));
    res.subject = null;
    await closeBots(res.bots, log);
    if (res.proxy) await res.proxy.stop().catch(() => {});
    if (res.api && res.meeting) {
      if (cfg.run.keepMeeting) {
        log(`RTMS_E2E_KEEP_MEETING: leaving meeting ${res.meeting.id} running`);
      } else {
        if (!res.meetingEnded && !meetingState.ended) {
          meetingState.expectEnd();
          await res.api.endMeeting(res.meeting.id).then(
            (ended) => log(ended ? `ended meeting ${res.meeting.id}` : `meeting ${res.meeting.id} was not running`),
            (err) => log(`endMeeting failed: ${message(err)}`));
        }
        await res.api.deleteMeeting(res.meeting.id).then(
          (deleted) => {
            log(deleted ? `deleted meeting ${res.meeting.id}` : `meeting ${res.meeting.id} already gone`);
            forgetPendingMeeting(res.pendingFile);
          },
          (err) => log(`deleteMeeting failed: ${message(err)} (the next run retries it)`));
      }
    }
  });

  const finish = once(async () => {
    await cleanup();
    if (meetingState.endedEarly) runNotes.meetingEnded = meetingState.message();
    return writeReport({ cfg, runId, outDir, startedAt, results, subjects, meeting: res.meeting, crash, notes: runNotes });
  });

  const removeSignals = installSignalHandlers(log, async (signal) => {
    crash ??= `interrupted by ${signal}`;
    await finish();
  });

  // Create the meeting and have the host start it while a subject holds the
  // webhook port, so a stream that starts with the meeting is seen and joined.
  // The first live scenario's spec is prepared before the host starts the
  // meeting, so a stream that starts with the meeting is joined as that
  // scenario needs and the scenario uses it instead of starting another.
  const setupMeeting = async (subject, botsMods, firstLive, combo) => {
    res.meeting = await res.api.createMeeting({ topic: `RTMS probe ${runId}` });
    res.pendingFile = recordPendingMeeting(cfg, runId, res.meeting);
    log(`created meeting ${res.meeting.id}`);
    const room = await checkWaitingRoom(res.api, res.meeting);
    if (!room.ok) throw new Error(room.detail);
    watchMeeting(feed, res.api, res.meeting);
    let firstSpec = null;
    try {
      firstSpec = firstLive?.spec ? firstLive.spec({ cfg, ...combo, features: subject.features, subject }) : null;
    } catch (err) {
      log(`[${firstLive.name}] spec() failed before the meeting: ${message(err)}; preparing a standby client`);
    }
    await subject.request('prepare', { spec: firstSpec ?? STANDBY_SPEC, meeting: feed.identity() });

    const opened = Date.now();
    feed.expectStart({ windowMs: timeouts(HOST_START_TIMEOUT_MS + LEARN_AFTER_START_MS) });
    const liveMeeting = await startMeetingAsHost({ api: res.api, meeting: res.meeting, cfg, log });
    meetingState.hostStarted();
    feed.addMeetingUuid(liveMeeting?.uuid);

    const auto = await feed.waitFor(isStart, timeouts(AUTO_START_WAIT_MS), 'an RTMS stream started with the meeting',
      { since: opened }).catch(() => null);
    if (auto) {
      runNotes.autoStart = { streamId: auto.streamId, secondsAfterStartUrl: Math.round((auto.receivedAt - opened) / 1000), subject: auto.action };
      if (firstSpec) {
        res.adoptable = { streamId: auto.streamId, scenario: firstLive.name, since: opened };
        log(`RTMS auto-started with the meeting (stream ${auto.streamId}); ${firstLive.name} uses it`);
      } else {
        log(`RTMS auto-started with the meeting (stream ${auto.streamId}); the first scenario starts its own stream`);
      }
    } else {
      log(`no RTMS stream started with the meeting within ${Math.round(timeouts(AUTO_START_WAIT_MS) / 1000)} s; ` +
        'scenarios start streams through the REST API');
    }
    // Started on demand by the proxy scenario, so it only listens while needed.
    res.proxy = new ConnectProxy({ log });
    res.bots = lazyBots(() => makeBots(botsMods, cfg, res.meeting, outDir, log));
  };

  try {
    const scenarios = await loadScenarios(cfg.run.scenarios);
    const platforms = orderPlatforms(cfg.run.platforms);
    const langs = checkLangs(cfg.run.langs);
    const needsMeeting = scenarios.some((s) => !s.offline);
    log(`run ${runId}: scenarios ${scenarios.map((s) => s.name).join(', ')} · ` +
      `langs ${langs.join(', ')} · platforms ${platforms.join(', ')}`);

    let botsMods = null;
    if (needsMeeting) {
      assertConfig(cfg, ['zoomApi', 'rtms', 'bots']);
      res.api = new ZoomApi(cfg, { log });
      await res.api.token();
      await sweepPendingMeetings(cfg, res.api, log);
      botsMods = await loadBotsModule();
    }

    // Latest code every run: darwin bindings are built here (before any subject
    // starts, and before the meeting); Linux subjects build inside their container.
    const buildFailed = { darwin: {}, linux: {} };
    if (cfg.run.skipBuild) {
      log('RTMS_E2E_SKIP_BUILD: reusing build/Release, dist/py and the .venv install (each subject still checks its platform)');
    } else if (platforms.includes('darwin')) {
      log('building darwin bindings (output in run.log)');
      buildFailed.darwin = await buildDarwin(langs, { fileLog, log });
    }

    const combos = platforms.flatMap((platform) => langs.map((lang) => ({ platform, lang })));
    const lastCombo = combos[combos.length - 1];

    for (const platform of platforms) {
      for (const lang of langs) {
        const combo = { lang, platform };
        const isLast = lastCombo.lang === lang && lastCombo.platform === platform;
        const record = (scenario, fields) => results.push({
          scenario: scenario.name, lang, platform, expectations: [], marks: [], notes: {}, streams: [], durationMs: 0, ...fields,
        });

        const failedBuild = buildFailed[platform][lang];
        if (failedBuild) {
          log(`${lang}/${platform}: build failed; skipping its scenarios`);
          subjects.push({ ...combo, error: `build failed: ${failedBuild}` });
          for (const s of scenarios) record(s, { status: 'ERROR', error: `build failed: ${failedBuild.split('\n')[0]}` });
          continue;
        }

        // Every subject listens on the tunnel's port; they run one at a time.
        const spawnSubject = async () => {
          const subject = await Subject.spawn(cfg, {
            lang, platform, port: cfg.webhook.port, logDir, log, skipBuild: cfg.run.skipBuild,
          });
          await live.use(subject);
          return subject;
        };
        try {
          res.subject = await spawnSubject();
          subjects.push({ ...combo, version: res.subject.info?.version, features: res.subject.features,
            subjectPlatform: res.subject.info?.platform, log: res.subject.logPath });
        } catch (err) {
          log(message(err));
          subjects.push({ ...combo, error: message(err) });
          for (const s of scenarios) record(s, { status: 'ERROR', error: `subject failed to start: ${message(err).split('\n')[0]}` });
          continue;
        }
        res.restartSubject = async () => {
          await res.subject.close().catch((err) => log(`subject close failed: ${message(err)}`));
          res.subject = await spawnSubject();
        };

        // Fails the run before any scenario (e.g. the waiting room is enforced).
        if (needsMeeting && !res.meeting) {
          const firstLive = scenarios.find((s) => !s.offline && s.name !== LAST_SCENARIO &&
            (!s.appliesTo || s.appliesTo({ ...combo, features: res.subject.features }) === true));
          await setupMeeting(res.subject, botsMods, firstLive, combo);
        }

        for (const scenario of scenarios) {
          if (scenario.name === LAST_SCENARIO && !isLast) {
            record(scenario, { status: 'N/A', reason: 'meeting ended once at the end of the run' });
            continue;
          }
          if (!scenario.offline && meetingState.endedEarly) {
            record(scenario, { status: 'ERROR', error: meetingState.message() });
            continue;
          }
          if (!scenario.offline && res.meetingEnded) {
            record(scenario, { status: 'N/A', reason: 'the meeting has already ended' });
            continue;
          }
          let applies = true;
          try {
            applies = scenario.appliesTo ? scenario.appliesTo({ ...combo, features: res.subject.features }) : true;
          } catch (err) {
            applies = `appliesTo threw: ${message(err)}`;
          }
          if (applies !== true) {
            record(scenario, { status: 'N/A', reason: typeof applies === 'string' ? applies : 'not applicable' });
            continue;
          }

          if (res.subject.exited || res.subject.unresponsive) {
            log(`${lang}/${platform}: subject ${res.subject.exited
              ? `exited (${JSON.stringify(res.subject.exitInfo)})` : 'stopped answering'}; restarting`);
            try {
              await res.restartSubject();
            } catch (err) {
              record(scenario, { status: 'ERROR', error: `subject restart failed: ${message(err).split('\n')[0]}` });
              continue;
            }
          }

          log(`▶ ${scenario.name} · ${lang}/${platform}`);
          const result = await runScenario({ scenario, combo, cfg, res, timeouts, log });
          results.push(result);
          log(`■ ${scenario.name} · ${lang}/${platform}: ${summarize(result)} (${Math.round(result.durationMs / 1000)} s)`);
        }

        await res.subject.close().catch((err) => log(`subject close failed: ${message(err)}`));
        res.subject = null;
      }
    }
  } catch (err) {
    crash = message(err);
    log(`run aborted: ${crash}`);
  } finally {
    removeSignals();
  }
  return finish();
}

function summarize(result) {
  if (result.status === 'ERROR') return `ERROR ${result.error}`;
  const c = {};
  for (const e of result.expectations) c[e.status] = (c[e.status] || 0) + 1;
  return Object.entries(c).map(([k, v]) => `${v} ${k}`).join(', ') || 'no expectations';
}

// --- one scenario on one subject ---------------------------------------------

async function runScenario({ scenario, combo, cfg, res, timeouts, log }) {
  const { feed, meetingState, api, meeting } = res;
  // ctx.restartSubject() can replace the subject mid-scenario: always use res.subject.
  const subject = () => res.subject;
  const t0 = Date.now();
  const marks = [];
  const notes = {};
  const streams = [];
  const abort = new AbortController();
  let rtmsRunning = false;
  let lastStopAt = 0;
  let currentStream = null;
  let adopted = null;   // the stream RTMS started with the meeting, if this scenario uses it

  const rtmsAction = async (action) => {
    if (!api || !meeting) throw new Error('no meeting in this run (offline scenario)');
    if (meetingState.endedEarly) throw new MeetingEndedEarly(meetingState);
    if (action === 'start') feed.expectStart();
    try {
      const out = await api.rtmsStatus(meeting.id, action, meeting.hostId);
      if (action === 'start' || action === 'resume') rtmsRunning = true;
      if (action === 'stop') {
        rtmsRunning = false;
        lastStopAt = Date.now();
      }
      return out;
    } catch (err) {
      meetingState.noteApiError(err);
      throw err;
    }
  };

  const stopStreamId = async (streamId) => {
    if (!api || !meeting) throw new Error('no meeting in this run (offline scenario)');
    if (meetingState.endedEarly) throw new MeetingEndedEarly(meetingState);
    const out = await stopRunningStream({ api, meeting, feed, meetingState, subject: subject(), streamId, timeouts, log });
    rtmsRunning = false;
    lastStopAt = Date.now();
    return out;
  };

  const ctx = {
    cfg,
    lang: combo.lang,
    platform: combo.platform,
    get features() { return subject().features; },
    meeting: meeting ? { id: meeting.id, hostId: meeting.hostId, password: meeting.password, topic: meeting.topic } : null,
    timeouts,
    get subject() { return subject(); },
    feed,
    zoom: api,
    proxy: res.proxy,
    bots: res.bots,
    marks,
    notes,
    signal: abort.signal,
    get stream() { return currentStream; },
    get streams() { return [...streams]; },   // every stream id this scenario used
    rtms: {
      start: () => rtmsAction('start'),
      pause: () => rtmsAction('pause'),
      resume: () => rtmsAction('resume'),
      stop: () => rtmsAction('stop'),
    },
    // Never waits for a second rtms_started while a stream runs: a running one is stopped first.
    async startStream({ expectJoin = true } = {}) {
      if (adopted && feed.currentStream()?.streamId === adopted.streamId) {
        const record = feed.currentStream();
        currentStream = adopted.streamId;
        streams.push(currentStream);
        adopted = null;
        if (expectJoin) {
          // joinConfirm happened before this scenario's timeline began: read it from the subject.
          const snap = await subject().snapshot();
          const reasons = (snap?.callbacks?.joinConfirm ?? []).map((a) => a?.[0]);
          if (!reasons.length) throw new Error(`the subject has no joinConfirm for the stream that started with the meeting`);
        }
        return { streamId: currentStream, record, adopted: true };
      }
      adopted = null;
      const running = feed.currentStream();
      if (running) {
        log(`[${scenario.name}] stream ${running.streamId} is still running; stopping it before starting a new one`);
        try {
          await stopStreamId(running.streamId);
        } catch (err) {
          if (Number(err.code) !== 13277) throw err;
          log(`[${scenario.name}] stream ${running.streamId} had already stopped`);   // forgotten by stopRunningStream
        }
      }
      const settle = lastStopAt + START_AFTER_STOP_MS - Date.now();
      if (settle > 0) await new Promise((r) => setTimeout(r, settle));
      let since = Date.now();
      await rtmsAction('start');
      const waitMs = timeouts(STARTED_TIMEOUT_MS);
      let started;
      try {
        // The webhook can arrive before the REST call returns.
        started = await feed.waitFor(isStart, waitMs, 'meeting.rtms_started', { since });
      } catch {
        // Accepted but never started: stop whatever Zoom holds and start once more.
        log(`[${scenario.name}] no meeting.rtms_started ${Math.round(waitMs / 1000)} s after an accepted start; ` +
          'stopping and starting again');
        try {
          await rtmsAction('stop');
        } catch (err) {
          log(`[${scenario.name}] stop before the retry: ${message(err)}`);
        }
        await new Promise((r) => setTimeout(r, START_AFTER_STOP_MS));
        since = Date.now();
        await rtmsAction('start');
        try {
          started = await feed.waitFor(isStart, waitMs, 'meeting.rtms_started', { since });
        } catch {
          throw new Error(`no meeting.rtms_started for this meeting: ${missingStartDetail(feed, cfg, since, waitMs)}`);
        }
      }
      currentStream = started.streamId;
      streams.push(currentStream);
      if (expectJoin) {
        await subject().waitFor((e) => e.ev === 'cb' && e.name === 'joinConfirm', timeouts(JOIN_TIMEOUT_MS),
          `joinConfirm callback (the subject ${started.action === 'held' ? `kept the start: ${started.reason}` : 'joined on delivery'})`,
          { since });
      }
      return { streamId: currentStream, record: started };
    },
    async stopStream() {
      const streamId = currentStream ?? feed.currentStream()?.streamId ?? null;
      currentStream = null;
      const { stopped } = await stopStreamId(streamId);
      return { streamId, stopped: stopped ? { stop_reason: stopped.stopReason, streamId: stopped.streamId } : null };
    },
    // Replace a crashed or hung subject with a fresh process (its timeline starts empty).
    async restartSubject() {
      log(`[${scenario.name}] restarting the ${combo.lang}/${combo.platform} subject`);
      await res.restartSubject();
    },
    async endMeeting() {
      if (!api || !meeting) throw new Error('no meeting in this run');
      // A deliberate end: its leave(6) / rtms_stopped(6) are expected.
      meetingState.expectEnd();
      const ended = await api.endMeeting(meeting.id);
      meetingState.markEnded({ reason: 'ended through the REST API by the end-meeting scenario', source: 'probe' });
      res.meetingEnded = true;
      rtmsRunning = false;
      currentStream = null;
      return ended;
    },
    mark(name) {
      const m = { name, t: Date.now() };
      marks.push(m);
      return m.t;
    },
    note(key, value) {
      notes[key] = redact(value, cfg.secrets);
    },
    sleep: (ms) => sleep(ms, abort.signal),
    log: (msg) => log(`[${scenario.name}] ${msg}`),
  };

  const expectations = [];
  let snap = null;
  try {
    subject().resetTimeline();
    res.proxy?.resetStats();
    res.proxy?.unstall();
    const adopt = res.adoptable && res.adoptable.scenario === scenario.name &&
      feed.currentStream()?.streamId === res.adoptable.streamId ? res.adoptable : null;
    if (!scenario.offline || adopt) res.adoptable = null;
    if (scenario.offline && res.adoptable) {
      // Leave the client that joined the stream with the meeting for the live scenario that uses it.
      log(`[${scenario.name}] keeping the subject's joined client for ${res.adoptable.scenario}`);
    } else if (adopt) {
      // The subject joined this stream with this scenario's spec when RTMS started with the meeting.
      adopted = adopt;
      log(`[${scenario.name}] using the stream RTMS started with the meeting (${adopt.streamId})`);
    } else {
      await subject().request('reset');
      const spec = scenario.spec ? scenario.spec(ctx) : undefined;
      if (spec) await subject().request('prepare', { spec, meeting: feed.identity() });
    }

    const limit = timeouts(scenario.timeoutMs ?? DRIVE_TIMEOUT_MS);
    let timer;
    // A meeting that ends under a live scenario stops its drive right away.
    const endedEarly = scenario.offline ? new Promise(() => {}) : meetingState.whenEndedEarly().then(() => {
      const err = new MeetingEndedEarly(meetingState);
      abort.abort(err);
      throw err;
    });
    try {
      await Promise.race([
        Promise.resolve().then(() => scenario.drive(ctx)),
        endedEarly,
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            const err = new Error(`drive timed out after ${Math.round(limit / 1000)} s`);
            abort.abort(err);
            reject(err);
          }, limit);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    const detail = meetingState.endedEarly && !scenario.offline ? meetingState.message() : message(err);
    expectations.push({ id: 'drive', level: 'required', status: 'FAIL', detail: redact(detail, cfg.secrets) });
    log(`[${scenario.name}] drive failed: ${detail}`);
  }

  try {
    snap = await subject().snapshot();
  } catch (err) {
    log(`[${scenario.name}] snapshot failed: ${message(err)}`);
  }
  expectations.push(...evaluate(scenario, snap, ctx).map((e) => ({ ...e, detail: redact(e.detail, cfg.secrets) })));

  // Leave no stream running for the next scenario, except the one that started
  // with the meeting and is reserved for the scenario that uses it.
  const reserved = res.adoptable && feed.currentStream()?.streamId === res.adoptable.streamId;
  if ((rtmsRunning || feed.currentStream()) && !reserved && !res.meetingEnded && !meetingState.ended) {
    try {
      await ctx.stopStream();
    } catch (err) {
      log(`[${scenario.name}] cleanup stop failed: ${message(err)}`);
    }
  }
  abort.abort(new Error('scenario finished'));

  return {
    scenario: scenario.name,
    lang: combo.lang,
    platform: combo.platform,
    status: 'RAN',
    durationMs: Date.now() - t0,
    expectations,
    marks,
    notes,
    streams,
    // The subject caps every list in a snapshot, so the whole value is kept for report.json.
    snapshot: snap ?? null,
  };
}

// --- signals -----------------------------------------------------------------

function installSignalHandlers(log, onSignal) {
  let handling = false;
  const handler = (signal) => {
    if (handling) {
      log(`${signal} again: exiting without cleanup`);
      process.exit(130);
    }
    handling = true;
    log(`${signal}: cleaning up (press Ctrl-C again to exit immediately)`);
    const hardStop = setTimeout(() => process.exit(130), 120_000);
    hardStop.unref();
    Promise.resolve(onSignal(signal)).catch((err) => log(`cleanup failed: ${message(err)}`))
      .finally(() => process.exit(130));
  };
  process.on('SIGINT', handler);
  process.on('SIGTERM', handler);
  return () => {
    process.off('SIGINT', handler);
    process.off('SIGTERM', handler);
  };
}

// --- preflight ---------------------------------------------------------------

const SKIPPED = Symbol('skipped');

// Check each live assumption once and print a capability table.
export async function preflight(cfg, { log = (m) => console.error(m), outDir, runId = String(Date.now()),
  print = (s) => process.stdout.write(`${s}\n`) } = {}) {
  const scale = cfg.run.timeoutScale || 1;
  const rows = [];
  const row = (step, status, detail = '') => {
    const r = { step, status, detail: redact(String(detail), cfg.secrets) };
    rows.push(r);
    log(`preflight: ${step}: ${status}${detail ? ` (${r.detail.split('\n')[0]})` : ''}`);
    return r;
  };
  const feed = new Feed(cfg, { log });
  const meetingState = new MeetingState();
  const live = new Live({ feed, meetingState, log });
  const res = { api: null, meeting: null, bots: null, pendingFile: null, subject: null };
  let sdkJoined = false;

  meetingState.on('ended', (ended) => {
    if (!ended.expected) row('meeting ended early', 'FAIL', `${meetingState.message()}; the live checks after that were skipped`);
  });
  // Rows of a live step: nothing more is recorded once the meeting ended under it.
  const lrow = (step, status, detail) => (meetingState.endedEarly ? null : row(step, status, detail));
  // A FAIL row, unless the error says the meeting ended (then the step is skipped).
  const failOrEnded = (step, err) => {
    meetingState.noteApiError(err);
    if (meetingState.endedEarly) throw err;
    lrow(step, 'FAIL', message(err));
  };
  // A live step: SKIP once the meeting has ended; cut short when it ends meanwhile.
  const liveStep = async (step, fn) => {
    if (meetingState.ended) {
      row(step, 'SKIP', meetingState.message());
      return SKIPPED;
    }
    const ended = meetingState.whenEndedEarly().then(() => { throw new MeetingEndedEarly(meetingState); });
    try {
      return await Promise.race([Promise.resolve().then(fn), ended]);
    } catch (err) {
      meetingState.noteApiError(err);
      if (meetingState.ended) {
        row(step, 'SKIP', meetingState.message());
        return SKIPPED;
      }
      throw err;
    }
  };
  const rtms = (action) => {
    if (action === 'start') feed.expectStart();
    return res.api.rtmsStatus(res.meeting.id, action, res.meeting.hostId);
  };

  const cleanup = once(async () => {
    await closeBots(res.bots, log);
    if (res.subject) await res.subject.close().catch((err) => log(`subject close failed: ${message(err)}`));
    if (res.api && res.meeting) {
      if (cfg.run.keepMeeting) {
        row('cleanup', 'SKIP', `RTMS_E2E_KEEP_MEETING: meeting ${res.meeting.id} left running`);
        return;
      }
      try {
        meetingState.expectEnd();
        await res.api.endMeeting(res.meeting.id);
        await res.api.deleteMeeting(res.meeting.id);
        forgetPendingMeeting(res.pendingFile);
        row('end + delete meeting', 'OK', `meeting ${res.meeting.id}`);
      } catch (err) {
        row('end + delete meeting', 'FAIL', message(err));
      }
    }
  });
  const removeSignals = installSignalHandlers(log, async () => {
    await cleanup();
    printTable(rows, print);
  });

  try {
    // 1. Configuration
    let configOk = true;
    for (const [part, label] of [['zoomApi', 'config: S2S app + host user'], ['rtms', 'config: RTMS app'], ['bots', 'config: Meeting SDK (bots)']]) {
      try {
        assertConfig(cfg, [part]);
        row(label, 'OK');
      } catch (err) {
        if (part !== 'bots') configOk = false;
        row(label, 'FAIL', message(err).split('\n')[0]);
      }
    }
    row('config: webhook secret', cfg.webhook.zoomSecret ? 'OK' : 'WARN',
      cfg.webhook.zoomSecret ? 'ZM_RTMS_WEBHOOK_SECRET set: the SDK webhook server verifies Zoom signatures'
        : 'ZM_RTMS_WEBHOOK_SECRET not set: the SDK webhook server accepts deliveries unverified (and warns)');
    if (!configOk) return done();

    // 2. Token
    res.api = new ZoomApi(cfg, { log });
    try {
      await res.api.token();
      row('S2S OAuth token', 'OK');
    } catch (err) {
      row('S2S OAuth token', 'FAIL', message(err));
      return done();
    }
    await sweepPendingMeetings(cfg, res.api, log);
    const botsMods = await loadBotsModule();

    // 3. The SDK client, whose own webhook server is the endpoint behind the tunnel.
    // Built from the current code and started before the meeting, so a stream
    // that starts with the meeting is delivered to it.
    const clientStep = 'SDK client + webhook server (node/darwin)';
    try {
      if (!cfg.run.skipBuild) {
        const failed = await buildDarwin(['node'], { fileLog: log.file ?? (() => {}), log });
        if (failed.node) throw new Error(`task build:js failed: ${failed.node.split('\n')[0]}`);
      }
      const subjectDir = join(outDir ?? join(ROOT, cfg.run.outDir, `${runId}-preflight`), 'subjects');
      res.subject = await Subject.spawn(cfg, {
        lang: 'node', platform: 'darwin', port: cfg.webhook.port, logDir: subjectDir, log, skipBuild: true,
      });
      await live.use(res.subject);
      row(clientStep, 'OK', `@zoom/rtms ${res.subject.info?.version ?? '?'}; listening on ` +
        `:${cfg.webhook.port}${cfg.webhook.path}, the endpoint behind your tunnel`);
    } catch (err) {
      row(clientStep, 'FAIL', message(err));
      return done();
    }

    // 4. Meeting, and its settings as Zoom applied them
    try {
      res.meeting = await res.api.createMeeting({ topic: `RTMS probe preflight ${runId}` });
      res.pendingFile = recordPendingMeeting(cfg, `${runId}-preflight`, res.meeting);
      row('create meeting', 'OK', `meeting ${res.meeting.id}`);
    } catch (err) {
      row('create meeting', 'FAIL', message(err));
      return done();
    }
    try {
      const room = await checkWaitingRoom(res.api, res.meeting);
      row('meeting settings: waiting room off', room.ok ? 'OK' : 'FAIL', room.detail);
      if (!room.ok) return done();
    } catch (err) {
      row('meeting settings: waiting room off', 'FAIL', message(err));
      return done();
    }
    watchMeeting(feed, res.api, res.meeting);
    await res.subject.request('prepare', { spec: PREFLIGHT_SPEC, meeting: feed.identity() });

    // 5. Host starts the meeting from the desktop client
    const opened = Date.now();
    feed.expectStart({ windowMs: (HOST_START_TIMEOUT_MS + LEARN_AFTER_START_MS) * scale });
    try {
      const liveMeeting = await startMeetingAsHost({ api: res.api, meeting: res.meeting, cfg, log });
      meetingState.hostStarted();
      feed.addMeetingUuid(liveMeeting?.uuid);
      row('host starts meeting (desktop client)', 'OK');
    } catch (err) {
      row('host starts meeting (desktop client)', 'FAIL', `${message(err)}\n${HOST_HELP}`);
      return done();
    }
    const hostStartedAt = Date.now();

    // 6. One bot joins (so there is media to stream) and chats
    await liveStep('bot joins (audio/video)', async () => {
      res.bots = lazyBots(() => makeBots(botsMods, cfg, res.meeting, outDir, log));
      const joined = await res.bots.ensureJoined(1);
      lrow('bot joins (audio/video)', joined?.ok ? 'OK' : 'FAIL', joined?.detail ?? '');
      if (joined?.ok) {
        const chat = await res.bots.sendChat(0, `rtms preflight ${runId}`);
        lrow('bot sends chat', chat?.ok ? 'OK' : 'WARN', chat?.detail ?? '');
      }
    });

    // 7. The stream: started with the meeting, or through REST. Either way an
    // rtms_started for this meeting since the start_url was opened counts.
    let started = null;
    await liveStep('RTMS stream', async () => {
      const autoWait = Math.max(0, hostStartedAt + AUTO_START_WAIT_MS * scale - Date.now());
      started = await feed.waitFor(isStart, autoWait, 'an RTMS stream started with the meeting', { since: opened })
        .catch(() => null);
      if (started) {
        lrow('RTMS started (auto-start with the meeting)', 'OK', `stream ${started.streamId}; ${signatureNote(cfg)}`);
        return;
      }
      try {
        await rtms('start');
        lrow('RTMS start (REST)', 'OK', `no stream started with the meeting within ${Math.round((AUTO_START_WAIT_MS * scale) / 1000)} s`);
      } catch (err) {
        failOrEnded('RTMS start (REST)', err);
        return;
      }
      const waitMs = STARTED_TIMEOUT_MS * scale;
      try {
        started = await feed.waitFor(isStart, waitMs, 'meeting.rtms_started', { since: opened });
        lrow('meeting.rtms_started webhook', 'OK', `stream ${started.streamId}; ${signatureNote(cfg)}`);
      } catch {
        lrow('meeting.rtms_started webhook', 'FAIL', missingStartDetail(feed, cfg, opened, waitMs));
      }
    });

    // 8. The SDK client joins that stream and media arrives
    if (started || meetingState.ended) {
      await liveStep('SDK joins stream', () => checkSdkJoin(started, opened));
    } else {
      row('SDK joins stream', 'SKIP', 'no meeting.rtms_started for this meeting');
    }

    // 9. Pause, resume and stop through REST, then the stop is seen on both sides
    if (started || meetingState.ended) {
      for (const action of ['pause', 'resume']) {
        await liveStep(`RTMS ${action} (REST)`, async () => {
          await sleep(3000);
          const actionSince = Date.now();
          try {
            await rtms(action);
            lrow(`RTMS ${action} (REST)`, 'OK');
          } catch (err) {
            failOrEnded(`RTMS ${action} (REST)`, err);
            return;
          }
          if (!sdkJoined) return;
          const op = action === 'pause' ? SESSION_EVENT_PAUSE : SESSION_EVENT_RESUME;
          const step = `SDK onSessionUpdate(${action.toUpperCase()})`;
          try {
            await res.subject.waitFor((e) => e.ev === 'cb' && e.name === 'sessionUpdate' && e.args?.[0] === op,
              SESSION_UPDATE_WAIT_MS * scale, `${action} session update`, { since: actionSince });
            lrow(step, 'OK');
          } catch {
            lrow(step, 'FAIL', `the REST call was accepted, but the SDK reported no ${action} within ` +
              `${Math.round((SESSION_UPDATE_WAIT_MS * scale) / 1000)} s`);
          }
        });
      }
      let stopSince = null;
      await liveStep('RTMS stop (REST)', async () => {
        await sleep(3000);
        try {
          stopSince = Date.now();
          await rtms('stop');
          lrow('RTMS stop (REST)', 'OK');
        } catch (err) {
          stopSince = null;
          failOrEnded('RTMS stop (REST)', err);
        }
      });
      if (stopSince !== null || meetingState.ended) {
        await liveStep('meeting.rtms_stopped webhook', async () => {
          try {
            const stopped = await feed.waitFor((r) => r.event === 'meeting.rtms_stopped' && r.ours &&
              (!started || r.streamId === started.streamId), STOP_WAIT_MS * scale, 'meeting.rtms_stopped', { since: stopSince });
            lrow('meeting.rtms_stopped webhook', 'OK', `stop_reason ${stopped.stopReason ?? '?'}`);
          } catch {
            lrow('meeting.rtms_stopped webhook', 'WARN', 'not received within 20 s (subscribe the app to meeting.rtms_stopped)');
          }
        });
        if (sdkJoined) {
          await liveStep('SDK onLeave after RTMS stop', async () => {
            try {
              const left = await res.subject.waitFor((e) => e.ev === 'cb' && e.name === 'leave',
                STOP_WAIT_MS * scale, 'leave callback', { since: stopSince });
              lrow('SDK onLeave after RTMS stop', 'OK', `reason ${left.args?.[0] ?? '?'}`);
            } catch (err) {
              lrow('SDK onLeave after RTMS stop', 'FAIL', message(err));
            }
          });
        }
      }
    } else {
      row('RTMS pause / resume / stop (REST)', 'SKIP', 'no stream for this meeting');
    }
  } catch (err) {
    row('preflight', 'FAIL', message(err));
  } finally {
    removeSignals();
  }
  return done();

  // The subject joined the stream and media arrived: only then did RTMS start for real.
  async function checkSdkJoin(started, since) {
    let confirm;
    try {
      confirm = await res.subject.waitFor((e) => e.ev === 'cb' && e.name === 'joinConfirm',
        JOIN_TIMEOUT_MS * scale, 'joinConfirm callback', { since });
    } catch (err) {
      const kept = started?.action === 'held' ? `; the SDK client kept the rtms_started (${started.reason})` : '';
      lrow('SDK joins stream', 'FAIL', `${message(err)}${kept}`);
      return;
    }
    const reason = confirm.args?.[0];
    if (reason !== 0) {
      lrow('SDK joins stream', 'FAIL', `onJoinConfirm(${reason})`);
      return;
    }
    sdkJoined = true;
    lrow('SDK joins stream', 'OK', `onJoinConfirm(0) for stream ${started.streamId}`);
    // The bot sends speech and camera video, so each media type should arrive.
    const kinds = ['audio', 'video', 'transcript'];
    const deadline = Date.now() + MEDIA_WAIT_MS * scale;
    let counts = {};
    while (Date.now() < deadline) {
      const snap = await res.subject.snapshot().catch(() => null);
      counts = Object.fromEntries(kinds.map((m) => [m, snap?.media?.[m]?.count ?? 0]));
      if (kinds.every((m) => counts[m] > 0)) break;
      await sleep(2000);
    }
    const waited = Math.round((MEDIA_WAIT_MS * scale) / 1000);
    for (const m of kinds) {
      lrow(`SDK receives ${m}`, counts[m] > 0 ? 'OK' : 'FAIL',
        counts[m] > 0 ? `${counts[m]} packets` : `no ${m} within ${waited} s of joining`);
    }
  }

  async function done() {
    await cleanup();
    printTable(rows, print);
    if (outDir) {
      mkdirSync(outDir, { recursive: true });
      writeFileSync(join(outDir, 'preflight.json'), `${JSON.stringify(redact(rows, cfg.secrets), null, 2)}\n`);
    }
    return rows.some((r) => r.status === 'FAIL') ? 1 : 0;
  }
}

function printTable(rows, print) {
  const w = Math.max(4, ...rows.map((r) => r.step.length));
  const lines = ['', `${'step'.padEnd(w)}  status  detail`, `${'-'.repeat(w)}  ------  ------`];
  for (const r of rows) {
    const [first, ...rest] = r.detail.split('\n');
    lines.push(`${r.step.padEnd(w)}  ${r.status.padEnd(6)}  ${first}`);
    for (const extra of rest) lines.push(`${' '.repeat(w + 10)}${extra}`);
  }
  print(lines.join('\n'));
}
