// Orchestrates a probe run: meeting setup, builds, subjects × scenarios,
// expectations, cleanup and the report. See e2e/PROTOCOL.md.

import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { join, resolve, delimiter } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertConfig } from './config.js';
import { redact } from './redact.js';
import { Receiver } from './receiver.js';
import { ConnectProxy } from './proxy.js';
import { Subject, ROOT } from './subject.js';
import { evaluate } from './expect.js';
import { writeReport } from './report.js';

const SCENARIO_DIR = join(ROOT, 'e2e', 'scenarios');
const SUBJECT_PORTS = { node: 18081, python: 18082 };
const PLATFORM_ORDER = { darwin: 0, linux: 1 };
const LANGS = ['node', 'python'];
const DRIVE_TIMEOUT_MS = 10 * 60_000;
const HOST_START_TIMEOUT_MS = 3 * 60_000;
const STARTED_TIMEOUT_MS = 90_000;
const JOIN_TIMEOUT_MS = 60_000;
const STOP_WAIT_MS = 20_000;
const LAST_SCENARIO = 'end-meeting';
const BOT_METHODS = ['ensureJoined', 'leave', 'rejoin', 'sendChat', 'startShare', 'stopShare', 'cameraOff', 'cameraOn'];

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(signal.reason ?? new Error('aborted'));
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => {
    clearTimeout(timer);
    reject(signal.reason ?? new Error('aborted'));
  }, { once: true });
});

const message = (err) => (err?.message ?? String(err));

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
    if (!scenario || typeof scenario !== 'object') throw new Error(`e2e/scenarios/${name}.js has no default export`);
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

// `overrides` ({ ZoomApi, startHost, HOST_HELP, botsModule }) replaces the live
// modules, so the runner and scenarios can be exercised offline against fakes.
async function loadMeetingModules(overrides = null) {
  if (overrides) return { HOST_HELP: '', botsError: 'no bots module given', ...overrides };
  const [zoomApi, host] = await Promise.all([import('./zoom-api.js'), import('./host.js')]);
  let botsModule = null;
  let botsError = null;
  try {
    botsModule = await import('./bots.js');
  } catch (err) {
    botsError = message(err);
  }
  return { ZoomApi: zoomApi.ZoomApi, startHost: host.startHost, HOST_HELP: host.HOST_HELP, botsModule, botsError };
}

function makeBots(mods, cfg, meeting, outDir, log) {
  if (!mods.botsModule) throw new Error(`e2e/lib/bots.js could not be loaded: ${mods.botsError}`);
  const Bots = mods.botsModule.Bots ?? mods.botsModule.default;
  if (typeof Bots !== 'function') throw new Error('e2e/lib/bots.js does not export class Bots');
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

// Point the receiver at a meeting; it may confirm unknown uuids through REST.
function watchMeeting(receiver, api, meeting) {
  const confirm = typeof api.getMeetingByUuid === 'function'
    ? async (uuid) => String((await api.getMeetingByUuid(uuid))?.id) === String(meeting.id)
    : undefined;
  receiver.setMeeting({ id: meeting.id, uuid: meeting.raw?.uuid, confirm });
}

// Open the start_url in the desktop client and wait until Zoom reports the
// meeting as started, printing HOST_HELP while waiting.
async function startMeetingAsHost({ api, mods, meeting, cfg, log }) {
  await mods.startHost(meeting.startUrl, { log, secrets: cfg.secrets });
  let helped = false;
  let lastStatusLog = 0;
  const live = await api.waitForStarted(meeting.id, {
    timeoutMs: HOST_START_TIMEOUT_MS * cfg.run.timeoutScale,
    intervalMs: 3000,
    onWait: ({ status, elapsedMs }) => {
      if (!helped && elapsedMs > 15_000) {
        helped = true;
        log(`waiting for the host to start the meeting (status "${status}")\n${mods.HOST_HELP}`);
      } else if (elapsedMs - lastStatusLog > 30_000) {
        lastStatusLog = elapsedMs;
        log(`still waiting for the meeting to start (status "${status}", ${Math.round(elapsedMs / 1000)} s)`);
      }
    },
  });
  log(`meeting ${meeting.id} started by the host`);
  return live;
}

// --- runAll ------------------------------------------------------------------

export async function runAll(cfg, { log = (m) => console.error(m), outDir, runId = String(Date.now()), modules } = {}) {
  const startedAt = Date.now();
  const fileLog = log.file ?? (() => {});
  const scale = cfg.run.timeoutScale || 1;
  const timeouts = (ms) => Math.round(ms * scale);
  outDir ??= join(ROOT, cfg.run.outDir, runId);
  const logDir = join(outDir, 'subjects');

  const results = [];
  const subjects = [];        // environment summary per subject
  const runNotes = {};
  const res = { receiver: null, api: null, meeting: null, meetingEnded: false, bots: null, proxy: null, subject: null, pendingFile: null };
  let crash = null;

  const cleanup = once(async () => {
    if (res.subject) await res.subject.close().catch((err) => log(`subject close failed: ${message(err)}`));
    res.subject = null;
    await closeBots(res.bots, log);
    if (res.proxy) await res.proxy.stop().catch(() => {});
    if (res.receiver) {
      res.receiver.setForwardTarget(null);
      await res.receiver.stop().catch(() => {});
    }
    if (res.api && res.meeting) {
      if (cfg.run.keepMeeting) {
        log(`RTMS_E2E_KEEP_MEETING: leaving meeting ${res.meeting.id} running`);
      } else {
        if (!res.meetingEnded) {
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
    return writeReport({ cfg, runId, outDir, startedAt, results, subjects, meeting: res.meeting, crash, notes: runNotes });
  });

  const removeSignals = installSignalHandlers(log, async (signal) => {
    crash ??= `interrupted by ${signal}`;
    await finish();
  });

  try {
    const scenarios = await loadScenarios(cfg.run.scenarios);
    const platforms = orderPlatforms(cfg.run.platforms);
    const langs = checkLangs(cfg.run.langs);
    const needsMeeting = scenarios.some((s) => !s.offline);
    log(`run ${runId}: scenarios ${scenarios.map((s) => s.name).join(', ')} · ` +
      `langs ${langs.join(', ')} · platforms ${platforms.join(', ')}`);

    let mods = null;
    if (needsMeeting) {
      assertConfig(cfg, ['zoomApi', 'rtms', 'bots']);
      mods = await loadMeetingModules(modules);
      res.receiver = new Receiver(cfg, { log });
      await res.receiver.start();
      res.api = new mods.ZoomApi(cfg, { log });
      await sweepPendingMeetings(cfg, res.api, log);
      res.meeting = await res.api.createMeeting({ topic: `RTMS probe ${runId}` });
      res.pendingFile = recordPendingMeeting(cfg, runId, res.meeting);
      log(`created meeting ${res.meeting.id}`);
      watchMeeting(res.receiver, res.api, res.meeting);
      const live = await startMeetingAsHost({ api: res.api, mods, meeting: res.meeting, cfg, log });
      res.receiver.addMeetingUuid(live?.uuid);
      // Started on demand by the proxy scenario, so it only listens while needed.
      res.proxy = new ConnectProxy({ log });
      res.bots = lazyBots(() => makeBots(mods, cfg, res.meeting, outDir, log));
    }

    const combos = platforms.flatMap((platform) => langs.map((lang) => ({ platform, lang })));
    const lastCombo = combos[combos.length - 1];

    for (const platform of platforms) {
      let buildFailed = {};
      if (platform === 'darwin' && !cfg.run.skipBuild) {
        log('building darwin bindings (output in run.log)');
        buildFailed = await buildDarwin(langs, { fileLog, log });
      }

      for (const lang of langs) {
        const combo = { lang, platform };
        const isLast = lastCombo.lang === lang && lastCombo.platform === platform;
        const record = (scenario, fields) => results.push({
          scenario: scenario.name, lang, platform, expectations: [], marks: [], notes: {}, streams: [], durationMs: 0, ...fields,
        });

        if (buildFailed[lang]) {
          log(`${lang}/${platform}: build failed; skipping its scenarios`);
          subjects.push({ ...combo, error: `build failed: ${buildFailed[lang]}` });
          for (const s of scenarios) record(s, { status: 'ERROR', error: `build failed: ${buildFailed[lang].split('\n')[0]}` });
          continue;
        }

        const spawnSubject = () => Subject.spawn(cfg, {
          lang, platform, port: SUBJECT_PORTS[lang], logDir, log, skipBuild: cfg.run.skipBuild,
        });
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
        res.receiver?.setForwardTarget(res.subject.port);
        res.restartSubject = async () => {
          res.receiver?.setForwardTarget(null);
          await res.subject.close().catch((err) => log(`subject close failed: ${message(err)}`));
          res.subject = await spawnSubject();
          res.receiver?.setForwardTarget(res.subject.port);
        };

        for (const scenario of scenarios) {
          if (scenario.name === LAST_SCENARIO && !isLast) {
            record(scenario, { status: 'N/A', reason: 'meeting ended once at the end of the run' });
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

        res.receiver?.setForwardTarget(null);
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
  const { receiver, api, meeting } = res;
  // ctx.restartSubject() can replace the subject mid-scenario: always use res.subject.
  const subject = () => res.subject;
  const t0 = Date.now();
  const marks = [];
  const notes = {};
  const streams = [];
  const abort = new AbortController();
  let rtmsRunning = false;
  let currentStream = null;

  const rtmsAction = async (action) => {
    if (!api || !meeting) throw new Error('no meeting in this run (offline scenario)');
    if (action === 'start') receiver.expectStart();
    const out = await api.rtmsStatus(meeting.id, action, meeting.hostId);
    if (action === 'start' || action === 'resume') rtmsRunning = true;
    if (action === 'stop') rtmsRunning = false;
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
    receiver,
    zoom: api,
    proxy: res.proxy,
    bots: res.bots,
    marks,
    notes,
    signal: abort.signal,
    get stream() { return currentStream; },
    rtms: {
      start: () => rtmsAction('start'),
      pause: () => rtmsAction('pause'),
      resume: () => rtmsAction('resume'),
      stop: () => rtmsAction('stop'),
    },
    async startStream({ expectJoin = true } = {}) {
      const since = Date.now();
      await rtmsAction('start');
      const started = await receiver.waitFor(
        (r) => r.event === 'meeting.rtms_started' && r.ours && r.receivedAt >= since,
        timeouts(STARTED_TIMEOUT_MS), 'meeting.rtms_started webhook (check the tunnel and event subscription)',
        { since });  // the webhook can arrive before the REST call returns
      currentStream = started.streamId;
      streams.push(currentStream);
      const status = await started.forwarded;
      if (status !== 200) log(`subject webhook answered ${status ?? started.forwardError ?? 'nothing'} for rtms_started`);
      if (expectJoin) {
        await subject().waitFor((e) => e.ev === 'cb' && e.name === 'joinConfirm', timeouts(JOIN_TIMEOUT_MS),
          'joinConfirm callback', { since });
      }
      return { streamId: currentStream, payload: started.payload, forwardStatus: status };
    },
    async stopStream() {
      const since = Date.now();
      const streamId = currentStream;
      await rtmsAction('stop');
      currentStream = null;
      const [stopped] = await Promise.all([
        receiver.waitFor((r) => r.event === 'meeting.rtms_stopped' && r.ours && (!streamId || r.streamId === streamId),
          timeouts(STOP_WAIT_MS), 'meeting.rtms_stopped', { since })
          .catch((err) => { log(message(err)); return null; }),
        subject().waitFor((e) => e.ev === 'cb' && e.name === 'leave', timeouts(STOP_WAIT_MS), 'leave callback', { since })
          .catch((err) => { log(message(err)); return null; }),
      ]);
      return { streamId, stopped: stopped?.payload ?? null };
    },
    // Replace a crashed or hung subject with a fresh process (its timeline starts empty).
    async restartSubject() {
      log(`[${scenario.name}] restarting the ${combo.lang}/${combo.platform} subject`);
      await res.restartSubject();
    },
    async endMeeting() {
      if (!api || !meeting) throw new Error('no meeting in this run');
      const ended = await api.endMeeting(meeting.id);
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
    await subject().request('reset');
    const spec = scenario.spec ? scenario.spec(ctx) : undefined;
    if (spec) await subject().request('prepare', { spec });

    const limit = timeouts(scenario.timeoutMs ?? DRIVE_TIMEOUT_MS);
    let timer;
    try {
      await Promise.race([
        Promise.resolve().then(() => scenario.drive(ctx)),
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
    expectations.push({ id: 'drive', level: 'required', status: 'FAIL', detail: redact(message(err), cfg.secrets) });
    log(`[${scenario.name}] drive failed: ${message(err)}`);
  }

  try {
    snap = await subject().snapshot();
  } catch (err) {
    log(`[${scenario.name}] snapshot failed: ${message(err)}`);
  }
  expectations.push(...evaluate(scenario, snap, ctx).map((e) => ({ ...e, detail: redact(e.detail, cfg.secrets) })));

  // Leave no stream running for the next scenario.
  if (rtmsRunning && !res.meetingEnded) {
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

// Check each live assumption once and print a capability table.
export async function preflight(cfg, { log = (m) => console.error(m), outDir, runId = String(Date.now()),
  print = (s) => process.stdout.write(`${s}\n`), modules } = {}) {
  const rows = [];
  const row = (step, status, detail = '') => {
    const r = { step, status, detail: redact(String(detail), cfg.secrets) };
    rows.push(r);
    log(`preflight: ${step}: ${status}${detail ? ` (${r.detail.split('\n')[0]})` : ''}`);
    return r;
  };
  const res = { receiver: null, api: null, meeting: null, bots: null, pendingFile: null };
  let meetingStarted = false;

  const cleanup = once(async () => {
    await closeBots(res.bots, log);
    if (res.receiver) await res.receiver.stop().catch(() => {});
    if (res.api && res.meeting) {
      if (cfg.run.keepMeeting) {
        row('cleanup', 'SKIP', `RTMS_E2E_KEEP_MEETING: meeting ${res.meeting.id} left running`);
        return;
      }
      try {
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
      cfg.webhook.zoomSecret ? 'Zoom signatures will be verified'
        : 'ZM_RTMS_WEBHOOK_SECRET not set: Zoom deliveries accepted unverified');
    if (!configOk) return done();

    const mods = await loadMeetingModules(modules);

    // 2. Receiver
    try {
      res.receiver = new Receiver(cfg, { log });
      await res.receiver.start();
      row('webhook receiver', 'OK', `listening on :${res.receiver.port}${res.receiver.path}`);
    } catch (err) {
      row('webhook receiver', 'FAIL', message(err));
      return done();
    }

    // 3. Token and meeting
    res.api = new mods.ZoomApi(cfg, { log });
    try {
      await res.api.token();
      row('S2S OAuth token', 'OK');
    } catch (err) {
      row('S2S OAuth token', 'FAIL', message(err));
      return done();
    }
    await sweepPendingMeetings(cfg, res.api, log);
    try {
      res.meeting = await res.api.createMeeting({ topic: `RTMS probe preflight ${runId}` });
      res.pendingFile = recordPendingMeeting(cfg, `${runId}-preflight`, res.meeting);
      watchMeeting(res.receiver, res.api, res.meeting);
      row('create meeting', 'OK', `meeting ${res.meeting.id}`);
    } catch (err) {
      row('create meeting', 'FAIL', message(err));
      return done();
    }

    // 4. Host starts the meeting from the desktop client
    try {
      const live = await startMeetingAsHost({ api: res.api, mods, meeting: res.meeting, cfg, log });
      res.receiver.addMeetingUuid(live?.uuid);
      meetingStarted = true;
      row('host starts meeting (desktop client)', 'OK');
    } catch (err) {
      row('host starts meeting (desktop client)', 'FAIL', `${message(err)}\n${mods.HOST_HELP}`);
    }

    // 5. RTMS start -> webhook, then pause/resume/stop
    if (meetingStarted) {
      const since = Date.now();
      let rtmsStarted = false;
      try {
        res.receiver.expectStart();
        await res.api.rtmsStatus(res.meeting.id, 'start', res.meeting.hostId);
        rtmsStarted = true;
        row('RTMS start (REST)', 'OK');
      } catch (err) {
        row('RTMS start (REST)', 'FAIL', message(err));
      }
      if (rtmsStarted) {
        try {
          const started = await res.receiver.waitFor(
            (r) => r.event === 'meeting.rtms_started' && r.ours && r.receivedAt >= since,
            STARTED_TIMEOUT_MS * cfg.run.timeoutScale, 'meeting.rtms_started', { since });
          row('meeting.rtms_started webhook', 'OK',
            `stream ${started.streamId}; signature ${started.verified ? 'verified' : 'NOT verified (no ZM_RTMS_WEBHOOK_SECRET)'}`);
        } catch {
          const rejected = res.receiver.rejected;
          row('meeting.rtms_started webhook', 'FAIL', rejected
            ? `${rejected} delivery(ies) rejected with 401: ZM_RTMS_WEBHOOK_SECRET does not match the RTMS app's Secret Token`
            : `nothing arrived within ${STARTED_TIMEOUT_MS / 1000} s: check that the RTMS app's event subscription ` +
              `(meeting.rtms_started/stopped) points at your tunnel and that it forwards to localhost:${cfg.webhook.port}${cfg.webhook.path}`);
        }
        for (const action of ['pause', 'resume', 'stop']) {
          await sleep(3000);
          try {
            await res.api.rtmsStatus(res.meeting.id, action, res.meeting.hostId);
            row(`RTMS ${action} (REST)`, 'OK');
          } catch (err) {
            row(`RTMS ${action} (REST)`, 'FAIL', message(err));
          }
        }
        try {
          const stopped = await res.receiver.waitFor((r) => r.event === 'meeting.rtms_stopped' && r.ours,
            STOP_WAIT_MS * cfg.run.timeoutScale, 'meeting.rtms_stopped', { since });
          row('meeting.rtms_stopped webhook', 'OK', `stop_reason ${stopped.payload?.stop_reason ?? '?'}`);
        } catch {
          row('meeting.rtms_stopped webhook', 'WARN', 'not received within 20 s (subscribe the app to meeting.rtms_stopped)');
        }
      } else {
        row('meeting.rtms_started webhook', 'SKIP', 'RTMS did not start');
      }

      // 6. One bot joins and chats
      try {
        res.bots = lazyBots(() => makeBots(mods, cfg, res.meeting, outDir, log));
        const joined = await res.bots.ensureJoined(1);
        row('bot joins (audio/video)', joined?.ok ? 'OK' : 'FAIL', joined?.detail ?? '');
        if (joined?.ok) {
          const chat = await res.bots.sendChat(0, `rtms preflight ${runId}`);
          row('bot sends chat', chat?.ok ? 'OK' : 'WARN', chat?.detail ?? '');
        }
      } catch (err) {
        row('bot joins (audio/video)', 'FAIL', message(err));
      }
    }
  } catch (err) {
    row('preflight', 'FAIL', message(err));
  } finally {
    removeSignals();
  }
  return done();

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
