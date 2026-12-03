// Expectation helpers for scenarios. Checks are evaluated in the orchestrator
// so both bindings are judged by the same rules. See tests/e2e/PROTOCOL.md.

export const STATUSES = ['PASS', 'FAIL', 'NOT_EXERCISED', 'N/A'];

export const pass = (detail = '') => ({ status: 'PASS', detail });
export const fail = (detail = '') => ({ status: 'FAIL', detail });
export const notExercised = (detail = '') => ({ status: 'NOT_EXERCISED', detail });
export const na = (detail = '') => ({ status: 'N/A', detail });

// Argument lists recorded for a callback, e.g. callbacks(snap, 'joinConfirm') -> [[0]].
export function callbacks(snap, name) {
  const list = snap?.callbacks?.[name];
  return Array.isArray(list) ? list : [];
}

function inWindow(e, t0, t1) {
  const t = typeof e.t === 'number' ? e.t : e.rt;
  return t >= (t0 ?? -Infinity) && t <= (t1 ?? Infinity);
}

// { count, bytes, events } summed over `media` timeline events in [t0, t1].
export function mediaStatsBetween(timeline, media, t0, t1) {
  const out = { count: 0, bytes: 0, events: 0 };
  for (const e of timeline || []) {
    if (e.ev !== 'media' || e.media !== media || !inWindow(e, t0, t1)) continue;
    out.count += Number(e.count) || 0;
    out.bytes += Number(e.bytes) || 0;
    out.events += 1;
  }
  return out;
}

// Number of `media` packets reported in [t0, t1] (epoch ms; either bound may be omitted).
export function mediaBetween(timeline, media, t0, t1) {
  return mediaStatsBetween(timeline, media, t0, t1).count;
}

// Timeline events of a kind (`ev`), optionally filtered by callback name.
export function eventsBetween(timeline, ev, t0, t1, name) {
  return (timeline || []).filter((e) => e.ev === ev && inWindow(e, t0, t1) && (name === undefined || e.name === name));
}

// True if the subject saw a native log record containing substring: counted
// in snap.logs.matches (keys the probe tracks) or among snap.logs.warnings.
export function hasLog(snap, substring) {
  const matches = snap?.logs?.matches || {};
  if (Object.hasOwn(matches, substring)) return Number(matches[substring]) > 0;
  const warnings = snap?.logs?.warnings || [];
  return warnings.some((w) => (typeof w === 'string' ? w : JSON.stringify(w)).includes(substring));
}

function normalize(result) {
  if (result === true) return pass();
  if (result === false) return fail('check returned false');
  if (result && typeof result.then === 'function') {
    return fail('check returned a Promise; expectation checks must be synchronous');
  }
  if (!result || typeof result !== 'object' || !STATUSES.includes(result.status)) {
    return fail(`check returned an invalid result: ${safeString(result)}`);
  }
  return { status: result.status, detail: result.detail === undefined ? '' : String(result.detail) };
}

function safeString(value) {
  try {
    return JSON.stringify(value)?.slice(0, 200) ?? String(value);
  } catch {
    return String(value);
  }
}

// Run every expectation of a scenario against a snapshot. A throwing check
// becomes FAIL with the error message.
export function evaluate(scenario, snap, ctx) {
  const results = [];
  for (const exp of scenario?.expectations || []) {
    const id = exp.id || '(unnamed)';
    const level = exp.level === 'best-effort' ? 'best-effort' : 'required';
    let outcome;
    try {
      outcome = normalize(exp.check(snap, ctx));
    } catch (err) {
      outcome = fail(`check threw: ${err?.message ?? String(err)}`);
    }
    results.push({ id, level, ...outcome });
  }
  return results;
}

// True if the results should fail the run.
export function isFailing(results) {
  return (results || []).some((r) => r.level === 'required' && (r.status === 'FAIL' || r.status === 'NOT_EXERCISED'));
}
