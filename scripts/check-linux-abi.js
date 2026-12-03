#!/usr/bin/env node
/**
 * Fails if a Linux prebuild needs a newer glibc or libstdc++ than the RTMS SDK
 * itself (glibc 2.34, GLIBCXX 3.4.29), so the prebuild loads everywhere the
 * SDK does: Ubuntu 22.04+, Debian 12+, RHEL 9+.
 *
 *   node scripts/check-linux-abi.js prebuilds/@zoom/*-linux-x64.tar.gz
 *   node scripts/check-linux-abi.js build/Release/rtms.node
 *
 * Needs objdump (binutils) and tar.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const LIMITS = { GLIBC: '2.34', GLIBCXX: '3.4.29' };

function compare(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}

function addonsIn(file) {
  if (file.endsWith('.node')) return [file];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rtms-abi-'));
  execFileSync('tar', ['-xzf', file, '-C', dir]);
  const found = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.node')) found.push(p);
    }
  };
  walk(dir);
  return found;
}

function requiredVersions(addon) {
  const symbols = execFileSync('objdump', ['-T', addon], { encoding: 'utf8' });
  const max = {};
  for (const [, lib, version] of symbols.matchAll(/\b(GLIBC|GLIBCXX)_(\d+(?:\.\d+)+)\b/g)) {
    if (!max[lib] || compare(version, max[lib]) > 0) max[lib] = version;
  }
  return max;
}

const inputs = process.argv.slice(2);
if (!inputs.length) {
  console.error('usage: check-linux-abi.js <prebuild.tar.gz | rtms.node> ...');
  process.exit(2);
}

let failed = false;
for (const input of inputs) {
  const addons = addonsIn(input);
  if (!addons.length) {
    console.error(`✗ ${input}: no .node file found`);
    failed = true;
    continue;
  }
  for (const addon of addons) {
    const max = requiredVersions(addon);
    const over = Object.entries(LIMITS).filter(([lib, limit]) => max[lib] && compare(max[lib], limit) > 0);
    const summary = Object.keys(LIMITS).map((lib) => `${lib} ${max[lib] || '-'} (max ${LIMITS[lib]})`).join(', ');
    if (over.length) {
      console.error(`✗ ${input}: ${summary}`);
      failed = true;
    } else {
      console.log(`✓ ${input}: ${summary}`);
    }
  }
}
process.exit(failed ? 1 : 0);
