// Webhook self-test: the subject sends crafted requests to its own webhook
// server (signed with the real ZM_RTMS_WEBHOOK_SECRET) and checks the
// binding's signature helpers against tests/fixtures/webhook_vectors.json.
// Offline: needs no meeting and never triggers a join. Without a Secret Token
// the signature checks are N/A: the server does not verify then.

import { pass, fail, notExercised, na } from '../lib/expect.js';
import { redact } from '../lib/redact.js';

const VECTORS_PATH = 'tests/fixtures/webhook_vectors.json';

// Selftest items are grouped by what they check. Each item is assigned to the
// first group whose pattern matches its name, so every item is reported once;
// items that match no group are covered by 'selftest-other'.
const GROUPS = [
  { id: 'selftest-vectors', label: 'golden vectors (verifyWebhookSignature / webhookValidationResponse)',
    re: /vector|verify_?webhook_?signature|webhook_?validation_?response/i },
  { id: 'selftest-url-validation', label: 'endpoint.url_validation → encryptedToken',
    re: /url[-_\s]?validation|encrypted[-_\s]?token/i },
  { id: 'selftest-forged-signature', label: 'forged signature → 401',
    re: /forg|tamper|(bad|invalid|wrong|missing)[-_\s]?sig/i },
  { id: 'selftest-stale-timestamp', label: 'stale timestamp → 401',
    re: /stale|expired|replay|old[-_\s]?timestamp|tolerance/i },
  { id: 'selftest-bad-json', label: 'malformed JSON → 400',
    re: /(bad|invalid|malformed)[-_\s]?json|malformed|unparse/i },
  { id: 'selftest-missing-event', label: 'missing event → 400',
    re: /missing[-_\s]?event|no[-_\s]?event/i },
  { id: 'selftest-oversize', label: 'oversize body → 413 (where supported)', optional: true,
    re: /oversize|too[-_\s]?large|413|body[-_\s]?size|max[-_\s]?body/i },
  { id: 'selftest-method-not-allowed', label: 'PUT → 405',
    re: /\bput\b|405|method/i },
  { id: 'selftest-health-check', label: 'GET/HEAD → 200',
    re: /\bget\b|\bhead\b|health/i },
  { id: 'selftest-valid-delivery', label: 'valid signed delivery → 200',
    re: /valid|signed|accept|200/i },
];

const runs = new WeakMap();
const state = (ctx) => {
  if (!runs.has(ctx)) runs.set(ctx, {});
  return runs.get(ctx);
};
const clean = (ctx, value) => redact(value, ctx.cfg?.secrets ?? []);

function groupOf(item) {
  const name = String(item?.name ?? '');
  const group = GROUPS.find((g) => g.re.test(name));
  return group ? group.id : 'selftest-other';
}

function describe(item) {
  const status = item.na ? `N/A: ${item.na}` : item.ok ? 'ok' : 'FAILED';
  return `${item.name}: ${status}${item.detail ? ` (${item.detail})` : ''}`;
}

// Builds the check for one group: PASS when every item in it passed.
function groupCheck(group) {
  return (snap, ctx) => {
    const st = state(ctx);
    if (st.error) return fail(clean(ctx, `selftest request failed: ${st.error}`));
    if (!Array.isArray(st.items)) return notExercised('selftest did not run');
    const items = st.items.filter((item) => groupOf(item) === group.id);
    if (items.length === 0) {
      if (group.optional) return na(`${group.label} not supported by this subject`);
      if (group.id === 'selftest-other') return pass('no unclassified items');
      return notExercised(clean(ctx, `no selftest item matched ${group.re}; items: ${st.items.map((i) => i.name).join(', ')}`));
    }
    const detail = clean(ctx, items.map(describe).join('; '));
    const run = items.filter((item) => !item.na);
    if (run.length === 0) return na(clean(ctx, [...new Set(items.map((item) => item.na))].join('; ')));
    return run.every((item) => item.ok === true) ? pass(detail) : fail(detail);
  };
}

export default {
  name: 'webhook-selftest',
  offline: true,
  appliesTo: () => true,
  spec: () => ({ scenario: 'webhook-selftest', media: [], events: [] }),

  async drive(ctx) {
    const st = state(ctx);
    try {
      const items = await ctx.subject.request('selftest', { vectorsPath: VECTORS_PATH });
      st.items = Array.isArray(items) ? items : [];
      ctx.note('selftest', clean(ctx, st.items));
    } catch (err) {
      st.error = err?.message ?? String(err);
    }
  },

  expectations: [
    {
      id: 'selftest-ran',
      level: 'required',
      check: (snap, ctx) => {
        const st = state(ctx);
        if (st.error) return fail(clean(ctx, `selftest request failed: ${st.error}`));
        if (!Array.isArray(st.items) || st.items.length === 0) return fail('selftest returned no items');
        const notApplicable = st.items.filter((item) => item.na);
        const failed = st.items.filter((item) => !item.na && item.ok !== true);
        return pass(`${st.items.length} items, ${failed.length} failed` +
          `${notApplicable.length ? `, ${notApplicable.length} N/A (${notApplicable[0].na})` : ''}`);
      },
    },
    ...[...GROUPS, { id: 'selftest-other', label: 'other selftest items' }].map((group) => ({
      id: group.id,
      level: 'required',
      check: groupCheck(group),
    })),
  ],
};
