// Run report: report.json, report.md, junit.xml and a console matrix.
// Everything written or printed passes through redact().
//
// A result is one scenario on one lang/platform:
//   { scenario, lang, platform, status: 'RAN'|'N/A'|'ERROR', reason?, error?,
//     durationMs, expectations: [{id, level, status, detail}], marks, notes, streams }

import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { redact } from './redact.js';

const column = (r) => `${r.lang}/${r.platform}`;

// Cell status for one result.
export function cellStatus(r) {
  if (r.status === 'N/A') return 'N/A';
  if (r.status === 'ERROR') return 'FAIL';
  const req = r.expectations.filter((e) => e.level === 'required');
  if (req.some((e) => e.status === 'FAIL')) return 'FAIL';
  if (req.some((e) => e.status === 'NOT_EXERCISED')) return 'NOT_EXERCISED';
  if (r.expectations.some((e) => e.status === 'FAIL' || e.status === 'NOT_EXERCISED')) return 'PASS*';
  return 'PASS';
}

function counts(expectations) {
  const c = { PASS: 0, FAIL: 0, 'N/A': 0, NOT_EXERCISED: 0 };
  for (const e of expectations) c[e.status] = (c[e.status] || 0) + 1;
  return c;
}

function cellText(r) {
  if (!r) return '-';
  const status = cellStatus(r);
  if (status === 'N/A' || r.status === 'ERROR') return status;
  const c = counts(r.expectations);
  const parts = [`${c.PASS}✓`];
  if (c.FAIL) parts.push(`${c.FAIL}✗`);
  if (c.NOT_EXERCISED) parts.push(`${c.NOT_EXERCISED}?`);
  if (c['N/A']) parts.push(`${c['N/A']} n/a`);
  return `${status} ${parts.join(' ')}`;
}

export function exitCode({ results, crash }) {
  if (crash) return 1;
  return results.some((r) => ['FAIL', 'NOT_EXERCISED'].includes(cellStatus(r))) ? 1 : 0;
}

function matrix(results) {
  const scenarios = [...new Set(results.map((r) => r.scenario))];
  const columns = [...new Set(results.map(column))];
  const at = (s, c) => results.find((r) => r.scenario === s && column(r) === c);
  return { scenarios, columns, at };
}

function consoleMatrix(results) {
  const { scenarios, columns, at } = matrix(results);
  const rows = [['scenario', ...columns], ...scenarios.map((s) => [s, ...columns.map((c) => cellText(at(s, c)))])];
  const widths = rows[0].map((_, i) => Math.max(...rows.map((row) => [...row[i]].length)));
  const fmt = (row) => row.map((cell, i) => cell + ' '.repeat(widths[i] - [...cell].length)).join('  ');
  return [fmt(rows[0]), widths.map((w) => '-'.repeat(w)).join('  '), ...rows.slice(1).map(fmt)].join('\n');
}

const mdCell = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>');

function markdown(report) {
  const { results, environment } = report;
  const { scenarios, columns, at } = matrix(results);
  const lines = [];
  lines.push(`# RTMS live probe: ${report.runId}`, '');
  lines.push(`Result: **${report.exitCode === 0 ? 'PASS' : 'FAIL'}** · duration ${Math.round(report.durationMs / 1000)} s · suite \`${environment.suite}\``, '');
  if (report.crash) lines.push(`**Crash:** ${mdCell(report.crash)}`, '');

  lines.push('## Matrix', '');
  lines.push(`| scenario | ${columns.join(' | ')} |`);
  lines.push(`|---|${columns.map(() => '---').join('|')}|`);
  for (const s of scenarios) lines.push(`| ${s} | ${columns.map((c) => mdCell(cellText(at(s, c)))).join(' | ')} |`);
  lines.push('', '✓ pass · ✗ fail · ? not exercised · PASS* = only best-effort failures', '');

  lines.push('## Environment', '');
  lines.push(`- Host: ${environment.host}`);
  lines.push(`- Platforms: ${environment.platforms.join(', ')} · languages: ${environment.langs.join(', ')}`);
  if (environment.meeting) lines.push(`- Meeting: ${environment.meeting.id} (${environment.meeting.topic})`);
  for (const s of environment.subjects) {
    lines.push(`- ${s.lang}/${s.platform}: rtms ${s.version ?? '?'} · features ${JSON.stringify(s.features ?? {})}` +
      (s.error ? ` · **failed to start**: ${mdCell(s.error.split('\n')[0])}` : ''));
  }
  lines.push('');

  const problems = [];
  for (const r of results) {
    if (r.status === 'N/A') continue;
    if (r.status === 'ERROR') problems.push([r.scenario, column(r), '(scenario)', 'required', 'FAIL', r.error]);
    for (const e of r.expectations) {
      if (e.status !== 'PASS') problems.push([r.scenario, column(r), e.id, e.level, e.status, e.detail]);
    }
  }
  lines.push('## Non-passing expectations', '');
  if (!problems.length) {
    lines.push('None.', '');
  } else {
    lines.push('| scenario | run | expectation | level | status | detail |', '|---|---|---|---|---|---|');
    for (const p of problems) lines.push(`| ${p.map(mdCell).join(' | ')} |`);
    lines.push('');
  }

  const na = results.filter((r) => r.status === 'N/A');
  if (na.length) {
    lines.push('## Not applicable', '');
    for (const r of na) lines.push(`- ${r.scenario} on ${column(r)}: ${mdCell(r.reason)}`);
    lines.push('');
  }

  const noted = results.filter((r) => r.notes && Object.keys(r.notes).length);
  if (noted.length) {
    lines.push('## Notes', '');
    for (const r of noted) {
      lines.push(`### ${r.scenario} · ${column(r)}`, '', '```json', JSON.stringify(r.notes, null, 2), '```', '');
    }
  }
  if (report.notes && Object.keys(report.notes).length) {
    lines.push('## Run notes', '', '```json', JSON.stringify(report.notes, null, 2), '```', '');
  }
  return lines.join('\n');
}

const xmlEscape = (s) => String(s ?? '')
  // eslint-disable-next-line no-control-regex
  .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&apos;');

function junit(report) {
  const suites = [];
  let total = 0;
  let failures = 0;
  let skipped = 0;
  for (const r of report.results) {
    const classname = xmlEscape(`e2e.${r.scenario}.${r.lang}-${r.platform}`);
    const cases = [];
    if (r.status === 'N/A') {
      cases.push(`    <testcase classname="${classname}" name="${xmlEscape(r.scenario)}"><skipped message="${xmlEscape(r.reason)}"/></testcase>`);
      skipped += 1;
    } else {
      if (r.status === 'ERROR') {
        cases.push(`    <testcase classname="${classname}" name="scenario"><failure message="${xmlEscape(r.error)}"/></testcase>`);
        failures += 1;
      }
      for (const e of r.expectations) {
        const name = xmlEscape(`${e.id} [${e.level}]`);
        let body = '';
        if (e.status === 'N/A') {
          body = `<skipped message="${xmlEscape(e.detail)}"/>`;
          skipped += 1;
        } else if (e.status !== 'PASS' && e.level === 'required') {
          body = `<failure type="${e.status}" message="${xmlEscape(e.detail)}"/>`;
          failures += 1;
        } else if (e.status !== 'PASS') {
          body = `<system-out>${xmlEscape(`best-effort ${e.status}: ${e.detail}`)}</system-out>`;
        }
        cases.push(`    <testcase classname="${classname}" name="${name}">${body}</testcase>`);
      }
    }
    total += cases.length;
    suites.push(`  <testsuite name="${classname}" tests="${cases.length}" time="${((r.durationMs || 0) / 1000).toFixed(3)}">\n${cases.join('\n')}\n  </testsuite>`);
  }
  if (report.crash) {
    suites.push(`  <testsuite name="e2e.run" tests="1"><testcase classname="e2e.run" name="run"><failure message="${xmlEscape(report.crash)}"/></testcase></testsuite>`);
    total += 1;
    failures += 1;
  }
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="rtms-e2e" tests="${total}" failures="${failures}" skipped="${skipped}">\n${suites.join('\n')}\n</testsuites>\n`;
}

// Write all outputs and print the console matrix. Returns the process exit code.
export function writeReport({
  cfg, runId, outDir, startedAt, finishedAt = Date.now(), results = [], subjects = [],
  meeting = null, crash = null, notes = {}, print = (s) => process.stdout.write(`${s}\n`),
}) {
  const secrets = cfg.secrets || [];
  const report = redact({
    runId,
    startedAt: new Date(startedAt).toISOString(),
    finishedAt: new Date(finishedAt).toISOString(),
    durationMs: finishedAt - startedAt,
    exitCode: exitCode({ results, crash }),
    crash: crash ? String(crash) : null,
    environment: {
      host: `${process.platform}-${process.arch} node ${process.version}`,
      suite: cfg.run.suite,
      platforms: cfg.run.platforms,
      langs: cfg.run.langs,
      scenarios: cfg.run.scenarios,
      meeting: meeting ? { id: meeting.id, topic: meeting.topic } : null,
      subjects,
    },
    results: results.map((r) => ({ ...r, expectations: r.expectations || [] })),
    notes,
  }, secrets);

  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(join(outDir, 'report.md'), `${redact(markdown(report), secrets)}\n`);
  writeFileSync(join(outDir, 'junit.xml'), redact(junit(report), secrets));

  const summary = [''];
  if (report.results.length) summary.push(consoleMatrix(report.results));
  if (report.crash) summary.push('', `CRASH: ${report.crash}`);
  summary.push('', `${report.exitCode === 0 ? 'PASS' : 'FAIL'} · report: ${join(outDir, 'report.md')}`);
  print(redact(summary.join('\n'), secrets));
  return report.exitCode;
}
