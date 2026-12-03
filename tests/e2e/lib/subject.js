// One language subject (Node or Python probe) speaking JSON lines on
// stdin/stdout. See tests/e2e/PROTOCOL.md "Subject protocol" and "Subject processes".

import { spawn, execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { closeSync, createWriteStream, existsSync, mkdirSync, openSync, readSync } from 'node:fs';
import net from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LineReader, encode } from './protocol.js';
import { redact } from './redact.js';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

const READY_TIMEOUT_MS = { darwin: 60_000, linux: 15 * 60_000 };
const STDERR_TAIL = 40;
const EXIT_GRACE_MS = 5_000;
const PORT_FREE_WAIT_MS = 15_000;   // a container that just exited may hold the port briefly
const NODE_ADDON = 'build/Release/rtms.node';

const DARWIN_CMD = {
  node: ['node', ['tests/e2e/probes/node-probe.js']],
  python: ['.venv/bin/python', ['tests/e2e/probes/python_probe.py']],
};

// Builds run inside the container with output on stderr; then exec the subject.
// --find-links lets pip pick the wheel matching the container's Python when
// dist/py holds several (cibuildwheel); rtms has no runtime dependencies.
const PY_INSTALL = 'pip install --force-reinstall --quiet --no-index --find-links=dist/py rtms 1>&2';
const LINUX_CMD = {
  node: ['test-js', 'task build:js 1>&2 && exec node tests/e2e/probes/node-probe.js'],
  python: ['test-py', `task build:py 1>&2 && task repair:py 1>&2 && ${PY_INSTALL} && ` +
    'exec python3 tests/e2e/probes/python_probe.py'],
};
// RTMS_E2E_SKIP_BUILD: reuse build/Release and dist/py (the container still
// needs the wheel installed).
const LINUX_CMD_NO_BUILD = {
  node: ['test-js', 'exec node tests/e2e/probes/node-probe.js'],
  python: ['test-py', `${PY_INSTALL} && exec python3 tests/e2e/probes/python_probe.py`],
};

const QUIET_COMMANDS = new Set(['selftest', 'lifecycle']);

const SUBJECT_ENV = ['ZM_RTMS_CLIENT', 'ZM_RTMS_SECRET', 'ZM_RTMS_WEBHOOK_SECRET', 'ZM_RTMS_PORT',
  'ZM_RTMS_PATH', 'ZM_RTMS_LOG_LEVEL', 'PYTHONUNBUFFERED'];

function remoteError(error = {}) {
  const err = new Error(error.message || 'subject request failed');
  err.name = error.name || 'Error';
  if (error.code !== undefined) err.code = error.code;
  err.remote = true;
  return err;
}

// Binary format of a native addon: 'Mach-O', 'ELF', or null when missing/unknown.
export function binaryFormat(file) {
  if (!existsSync(file)) return null;
  const head = Buffer.alloc(4);
  const fd = openSync(file, 'r');
  try {
    readSync(fd, head, 0, 4, 0);
  } finally {
    closeSync(fd);
  }
  if (head.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) return 'ELF';
  const magic = head.readUInt32BE(0);
  if ([0xcffaedfe, 0xcefaedfe, 0xfeedfacf, 0xfeedface, 0xcafebabe].includes(magic)) return 'Mach-O';
  return null;
}

// Is anything accepting connections on this port on the loopback addresses?
function listening(port, host) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host });
    const done = (value) => {
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(1000, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

async function assertPortFree(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const busy = (await listening(port, '127.0.0.1')) || (await listening(port, '::1'));
    if (!busy) return;
    if (Date.now() >= deadline) {
      throw new Error(`Port ${port} (ZM_RTMS_PORT) is in use. The subject's webhook server must listen there, ` +
        'because your tunnel forwards Zoom\'s webhooks to it: stop whatever listens on it (e.g. test.js or a ' +
        `leftover rtms-e2e container: docker ps) and run again.`);
    }
    await delay(1000);
  }
}

export class Subject extends EventEmitter {
  constructor(cfg, { lang, platform, port, logDir, log = () => {}, logLevel = 'debug', skipBuild = false }) {
    super();
    this.setMaxListeners(100);
    if (!DARWIN_CMD[lang]) throw new Error(`unknown subject language "${lang}" (node or python)`);
    if (platform !== 'darwin' && platform !== 'linux') throw new Error(`unknown platform "${platform}" (darwin or linux)`);
    this.cfg = cfg;
    this.lang = lang;
    this.platform = platform;
    this.port = port;
    this.label = `${lang}-${platform}`;
    this.logLevel = logLevel;
    this.skipBuild = skipBuild;
    this.log = (msg) => log(redact(`[${this.label}] ${msg}`, cfg.secrets));
    this.logPath = join(logDir, `${this.label}.log`);
    this.containerName = platform === 'linux' ? `rtms-e2e-${lang}-${process.pid}` : null;
    this.info = null;           // hello value from the ready event
    this.timeline = [];         // non-reply events of the current scenario
    this.events = [];           // non-reply events since spawn (bounded)
    this.pending = new Map();
    this.nextId = 1;
    this.stderrTail = [];
    this.stderrBuf = '';
    this.exited = false;
    this.exitInfo = null;
    this.quiet = 0;             // > 0 while a selftest/lifecycle request is in flight
    this.unresponsive = false;  // a request timed out: the runner replaces the subject
    mkdirSync(logDir, { recursive: true });
    this.logFile = createWriteStream(this.logPath, { flags: 'a' });
  }

  static async spawn(cfg, opts) {
    const subject = new Subject(cfg, opts);
    try {
      subject.#checkArtifacts();
      await assertPortFree(subject.port, PORT_FREE_WAIT_MS);
    } catch (err) {
      await new Promise((r) => subject.logFile.end(r));
      throw new Error(`${subject.label} subject not started: ${err.message}`);
    }
    await subject.#start();
    return subject;
  }

  // Never run a subject against a binding built for the other platform.
  // Builds inside the Linux container produce their own artifacts.
  #checkArtifacts() {
    if (this.lang !== 'node' || (this.platform === 'linux' && !this.skipBuild)) return;
    const want = this.platform === 'darwin' ? 'Mach-O' : 'ELF';
    const found = binaryFormat(join(ROOT, NODE_ADDON));
    if (found === null) {
      throw new Error(`${NODE_ADDON} is missing or not a native addon: build it with task build:js` +
        `${this.platform === 'linux' ? ' inside the container (unset RTMS_E2E_SKIP_BUILD)' : ''}`);
    }
    if (found !== want) {
      throw new Error(`${NODE_ADDON} is a ${found === 'ELF' ? 'Linux' : 'macOS'} build (${found}), but this subject runs on ` +
        `${this.platform}. ${this.platform === 'darwin'
          ? 'A Linux run left it there: rebuild with task build:js (or unset RTMS_E2E_SKIP_BUILD so the probe builds it).'
          : 'Unset RTMS_E2E_SKIP_BUILD so the container builds it.'}`);
    }
  }

  get features() {
    return this.info?.features ?? {};
  }

  #env() {
    const base = {};
    for (const [name, value] of Object.entries(process.env)) {
      // Orchestrator-only settings (S2S/Meeting SDK credentials, host user) stay out of subjects.
      if (!name.startsWith('RTMS_E2E_')) base[name] = value;
    }
    const env = {
      ...base,
      ZM_RTMS_CLIENT: this.cfg.rtmsApp.clientId,
      ZM_RTMS_SECRET: this.cfg.rtmsApp.clientSecret,
      // The real Secret Token; unset when not configured (the SDK then accepts unverified and warns).
      ZM_RTMS_WEBHOOK_SECRET: this.cfg.webhook.zoomSecret,
      ZM_RTMS_PORT: String(this.port),
      ZM_RTMS_PATH: this.cfg.webhook.path,
      ZM_RTMS_LOG_LEVEL: this.logLevel,
      PYTHONUNBUFFERED: '1',
    };
    // Unset rather than empty: the bindings treat an empty ZM_RTMS_CLIENT /
    // ZM_RTMS_SECRET differently (Python's generate_signature uses it as is).
    for (const name of SUBJECT_ENV) if (env[name] === '') delete env[name];
    return env;
  }

  #command() {
    if (this.platform === 'darwin') return DARWIN_CMD[this.lang];
    const [service, script] = (this.skipBuild ? LINUX_CMD_NO_BUILD : LINUX_CMD)[this.lang];
    const envFlags = SUBJECT_ENV.flatMap((name) => ['-e', name]);
    return ['docker', ['compose', 'run', '--rm', '-T', '--name', this.containerName,
      '-p', `${this.port}:${this.port}`, ...envFlags, service, 'sh', '-c', script]];
  }

  async #start() {
    const [cmd, args] = this.#command();
    this.log(`starting: ${cmd} ${args.join(' ')}`);
    this.#writeLog(`--- ${new Date().toISOString()} ${cmd} ${args.join(' ')}`);
    this.child = spawn(cmd, args, { cwd: ROOT, env: this.#env(), stdio: ['pipe', 'pipe', 'pipe'] });

    const reader = new LineReader((msg) => this.#onMessage(msg), (text) => this.#writeLog(`[stdout] ${text}`));
    this.child.stdout.on('data', (chunk) => reader.push(chunk));
    this.child.stderr.on('data', (chunk) => this.#onStderr(chunk));
    this.child.stdin.on('error', () => {});

    const ready = new Promise((resolveReady, rejectReady) => {
      this.once('ready', resolveReady);
      this.child.once('error', rejectReady);
      this.once('exit', ({ code, signal }) =>
        rejectReady(new Error(`exited before ready (code ${code}, signal ${signal})`)));
    });
    this.child.once('exit', (code, signal) => this.#onExit(code, signal));

    const timeoutMs = READY_TIMEOUT_MS[this.platform] * (this.cfg.run.timeoutScale || 1);
    let timer;
    const timeout = new Promise((_, rejectTimeout) => {
      timer = setTimeout(() => rejectTimeout(new Error(`not ready after ${Math.round(timeoutMs / 1000)} s`)), timeoutMs);
    });
    try {
      await Promise.race([ready, timeout]);
    } catch (err) {
      const tail = redact(this.stderrTail.join('\n'), this.cfg.secrets);
      await this.close().catch(() => {});
      const e = new Error(`${this.label} subject failed to start: ${err.message}\n` +
        `--- last ${STDERR_TAIL} stderr lines (${this.logPath}) ---\n${tail}`);
      e.stderrTail = tail;
      throw e;
    } finally {
      clearTimeout(timer);
    }
    // The binding reports the platform it was built for (SDK_PLATFORM).
    const reported = String(this.info?.platform ?? '');
    if (!reported.startsWith(`${this.platform}-`)) {
      await this.close().catch(() => {});
      throw new Error(`${this.label} subject loaded a binding for "${reported || 'unknown'}", not ${this.platform}: ` +
        `rebuild it (unset RTMS_E2E_SKIP_BUILD)`);
    }
    this.log(`ready: ${this.info?.version ?? '?'} pid ${this.info?.pid ?? '?'}; webhook server on :${this.port}${this.cfg.webhook.path}`);
  }

  #writeLog(line) {
    if (!this.logFile.writableEnded) this.logFile.write(`${redact(line, this.cfg.secrets)}\n`);
  }

  #onStderr(chunk) {
    this.stderrBuf += chunk.toString('utf8');
    let nl;
    while ((nl = this.stderrBuf.indexOf('\n')) >= 0) {
      const line = this.stderrBuf.slice(0, nl).replace(/\r$/, '');
      this.stderrBuf = this.stderrBuf.slice(nl + 1);
      this.#writeLog(line);
      this.stderrTail.push(line);
      if (this.stderrTail.length > STDERR_TAIL) this.stderrTail.shift();
      if (!this.quiet && /ERROR|Traceback/.test(line)) this.#logOnce(line);
    }
  }

  // Console-log a subject error unless the same message was just logged (an
  // ERROR record can arrive both as an ev:"log" event and on stderr).
  #logOnce(line, key = line) {
    const now = Date.now();
    this.recentErrors = (this.recentErrors ?? []).filter((e) => now - e.t < 2000);
    if (this.recentErrors.some((e) => line.includes(e.key) || e.key.includes(String(key)))) return;
    this.recentErrors.push({ key: String(key), t: now });
    this.log(line);
  }

  #onMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.ev === 'reply') {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.ok) entry.resolve(msg.value);
      else entry.reject(remoteError(msg.error));
      return;
    }
    const event = { ...msg, rt: Date.now() };
    if (typeof event.t !== 'number') event.t = event.rt;
    if (msg.ev === 'ready') {
      const { ev, t, rt, ...info } = event;
      this.info = info;
      this.emit('ready', info);
      return;
    }
    this.timeline.push(event);
    this.events.push(event);
    if (this.events.length > 20_000) this.events.splice(0, 5_000);
    if (msg.ev === 'error') this.log(`callback error in ${msg.where}: ${msg.message}`);
    // Records provoked by selftest/lifecycle checks are expected; they stay in the timeline and log file.
    if (msg.ev === 'log' && msg.level === 'ERROR' && !msg.context && !this.quiet) {
      this.#logOnce(`${msg.source ?? 'sdk'} ERROR ${msg.component ?? ''}: ${msg.message}`, msg.message);
    }
    this.emit('message', event);
  }

  #onExit(code, signal) {
    this.exited = true;
    this.exitInfo = { code, signal };
    if (this.stderrBuf) this.#writeLog(this.stderrBuf);
    this.#writeLog(`--- exited (code ${code}, signal ${signal})`);
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`${this.label} subject exited (code ${code}, signal ${signal})`));
    }
    this.pending.clear();
    this.emit('exit', this.exitInfo);
  }

  resetTimeline() {
    this.timeline = [];
  }

  // Send one request; resolves with the reply value, rejects on ok:false.
  request(cmd, payload = {}, timeoutMs = 30_000) {
    if (this.exited || !this.child?.stdin.writable) {
      return Promise.reject(new Error(`${this.label} subject is not running`));
    }
    const id = this.nextId++;
    const promise = new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        // Commands run one at a time, so later requests would queue behind this one.
        if (cmd !== 'exit') this.unresponsive = true;
        this.log(`no reply to "${cmd}" within ${Math.round(timeoutMs / 1000)} s; marking the subject unresponsive`);
        rejectReq(new Error(`${this.label}: no reply to "${cmd}" within ${Math.round(timeoutMs / 1000)} s`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolveReq, reject: rejectReq, timer });
      this.child.stdin.write(encode({ ...payload, id, cmd }));
    });
    // selftest and lifecycle provoke ERROR logs on purpose: keep them off the console.
    if (QUIET_COMMANDS.has(cmd)) {
      this.quiet = (this.quiet ?? 0) + 1;
      const done = () => { this.quiet -= 1; };
      promise.then(done, done);
    }
    return promise;
  }

  call(method, ...args) {
    return this.request('call', { method, args });
  }

  snapshot() {
    return this.request('snapshot');
  }

  // First stdout event matching pred after now; with since (epoch ms), events
  // already received at or after since are checked first.
  waitFor(pred, timeoutMs, label = 'subject event', { since } = {}) {
    if (since !== undefined) {
      const hit = this.events.find((e) => e.rt >= since && safe(pred, e));
      if (hit) return Promise.resolve(hit);
    }
    return new Promise((resolveWait, rejectWait) => {
      const onMessage = (e) => {
        if (!safe(pred, e)) return;
        cleanup();
        resolveWait(e);
      };
      const onExit = ({ code, signal }) => {
        cleanup();
        rejectWait(new Error(`${this.label} subject exited (code ${code}, signal ${signal}) while waiting for ${label}`));
      };
      const timer = setTimeout(() => {
        cleanup();
        rejectWait(new Error(`${this.label}: timed out after ${Math.round(timeoutMs / 1000)} s waiting for ${label}`));
      }, timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        this.off('message', onMessage);
        this.off('exit', onExit);
      };
      if (this.exited) {
        onExit(this.exitInfo);
        return;
      }
      this.on('message', onMessage);
      this.on('exit', onExit);
    });
  }

  // Ask the subject to exit; kill it (and its container) if it does not.
  async close() {
    if (this.child && !this.exited) {
      const exited = new Promise((r) => this.once('exit', r));
      this.request('exit', {}, EXIT_GRACE_MS).catch(() => {});
      const graceful = await Promise.race([exited.then(() => true), delay(EXIT_GRACE_MS).then(() => false)]);
      if (!graceful) {
        this.log('did not exit in time; killing');
        this.child.kill('SIGTERM');
        if (this.containerName) await removeContainer(this.containerName);
        const gone = await Promise.race([exited.then(() => true), delay(3000).then(() => false)]);
        if (!gone) this.child.kill('SIGKILL');
      }
    }
    if (this.containerName) await removeContainer(this.containerName);
    if (!this.logFile.writableEnded) await new Promise((r) => this.logFile.end(r));
  }
}

function safe(pred, e) {
  try {
    return Boolean(pred(e));
  } catch {
    return false;
  }
}

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// `docker compose run --rm` normally removes the container; this covers kills.
function removeContainer(name) {
  return new Promise((r) => {
    execFile('docker', ['rm', '-f', name], { timeout: 20_000 }, () => r());
  });
}
