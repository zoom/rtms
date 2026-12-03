#!/usr/bin/env node
// Live RTMS probe entry point.
//   node --env-file-if-exists=.env --env-file-if-exists=.env.test tests/e2e/run.js [--preflight]
// See tests/e2e/README.md for setup and tests/e2e/PROTOCOL.md for internals.

import { appendFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { loadConfig } from './lib/config.js';
import { redact } from './lib/redact.js';
import { ROOT } from './lib/subject.js';
import { runAll, preflight } from './lib/runner.js';

const USAGE = 'usage: node tests/e2e/run.js [--preflight]';

function parseArgs(argv) {
  const opts = { preflight: false };
  for (const arg of argv) {
    if (arg === '--preflight') opts.preflight = true;
    else if (arg === '-h' || arg === '--help') {
      process.stdout.write(`${USAGE}\n`);
      process.exit(0);
    } else {
      process.stderr.write(`unknown argument: ${arg}\n${USAGE}\n`);
      process.exit(2);
    }
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  let cfg;
  try {
    cfg = loadConfig();
  } catch (err) {
    process.stderr.write(`configuration error: ${err.message}\n`);
    process.exitCode = 2;
    return;
  }

  const runId = new Date().toISOString().replace(/[:.]/g, '-');
  const outDir = resolve(ROOT, cfg.run.outDir, opts.preflight ? `${runId}-preflight` : runId);
  mkdirSync(outDir, { recursive: true });
  const runLog = join(outDir, 'run.log');

  const writeFile = (text) => {
    try {
      appendFileSync(runLog, `${redact(String(text), cfg.secrets)}\n`);
    } catch {
      // The run log is best-effort; the console still has the message.
    }
  };
  const log = (msg) => {
    const line = `[${new Date().toISOString().slice(11, 23)}] ${redact(String(msg), cfg.secrets)}`;
    process.stderr.write(`${line}\n`);
    writeFile(line);
  };
  // File-only output (build logs).
  log.file = writeFile;

  process.on('unhandledRejection', (err) => {
    log(`unhandled rejection: ${err?.stack ?? err}`);
  });

  log(`${opts.preflight ? 'preflight' : 'run'} ${runId} → ${outDir}`);
  try {
    process.exitCode = opts.preflight
      ? await preflight(cfg, { log, outDir, runId })
      : await runAll(cfg, { log, outDir, runId });
  } catch (err) {
    log(`fatal: ${err?.stack ?? err}`);
    process.exitCode = 1;
  }
}

await main();

// A scenario drive that timed out may still hold timers or sockets; don't hang.
setTimeout(() => process.exit(process.exitCode ?? 0), 5000).unref();
