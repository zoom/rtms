// Probe configuration. Values come from the environment; `task e2e` loads
// .env first and then .env.development (which overrides it), via
// `node --env-file-if-exists=.env --env-file-if-exists=.env.development`.
// Never log a config object directly: use redact() with cfg.secrets.

import { randomBytes } from 'node:crypto';

const SUITES = {
  smoke: ['webhook-selftest', 'core'],
  full: ['webhook-selftest', 'core', 'options', 'params', 'individual-video', 'proxy', 'lifecycle', 'end-meeting'],
};

function list(value, fallback) {
  const v = (value ?? '').trim();
  return (v ? v : fallback).split(',').map((s) => s.trim()).filter(Boolean);
}

function bool(value, fallback = false) {
  if (value === undefined || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
}

export function loadConfig(env = process.env) {
  const suite = (env.RTMS_E2E_SUITE || 'full').toLowerCase();
  if (!SUITES[suite]) throw new Error(`RTMS_E2E_SUITE must be one of ${Object.keys(SUITES).join(', ')} (got "${suite}")`);

  // Secret used to sign webhooks forwarded to the language subjects. If the
  // RTMS app's Secret Token is configured we reuse it (and verify Zoom's
  // deliveries with it); otherwise a per-run secret keeps the hop verified.
  const zoomWebhookSecret = env.ZM_RTMS_WEBHOOK_SECRET || '';
  const forwardSecret = zoomWebhookSecret || randomBytes(24).toString('hex');

  const cfg = {
    s2s: {
      accountId: env.RTMS_E2E_S2S_ACCOUNT_ID || '',
      clientId: env.RTMS_E2E_S2S_CLIENT_ID || '',
      clientSecret: env.RTMS_E2E_S2S_CLIENT_SECRET || '',
    },
    hostUser: env.RTMS_E2E_HOST_USER || '',
    rtmsApp: {
      clientId: env.ZM_RTMS_CLIENT || '',
      clientSecret: env.ZM_RTMS_SECRET || '',
    },
    sdk: {
      key: env.RTMS_E2E_SDK_KEY || env.ZM_RTMS_CLIENT || '',
      secret: env.RTMS_E2E_SDK_SECRET || env.ZM_RTMS_SECRET || '',
      version: env.RTMS_E2E_SDK_VERSION || '6.10.5',
    },
    webhook: {
      port: Number(env.ZM_RTMS_PORT || 8080),
      path: env.ZM_RTMS_PATH || '/',
      zoomSecret: zoomWebhookSecret,     // '' => Zoom deliveries accepted unverified (warned)
      forwardSecret,
    },
    run: {
      suite,
      scenarios: list(env.RTMS_E2E_SCENARIOS, SUITES[suite].join(',')),
      langs: list(env.RTMS_E2E_LANGS, 'node,python'),
      platforms: list(env.RTMS_E2E_PLATFORMS, suite === 'smoke' ? 'linux' : 'darwin,linux'),
      bots: Number(env.RTMS_E2E_BOTS || 2),
      headed: bool(env.RTMS_E2E_HEADED, false),
      keepMeeting: bool(env.RTMS_E2E_KEEP_MEETING, false),
      timeoutScale: Number(env.RTMS_E2E_TIMEOUT_SCALE || 1),
      skipBuild: bool(env.RTMS_E2E_SKIP_BUILD, false),
      outDir: env.RTMS_E2E_OUT || 'test-results/e2e',
    },
  };

  cfg.secrets = [
    cfg.s2s.clientSecret, cfg.s2s.clientId, cfg.rtmsApp.clientSecret, cfg.sdk.secret,
    cfg.webhook.zoomSecret, cfg.webhook.forwardSecret,
  ].filter((s) => s && s.length >= 6);
  return cfg;
}

// Variables each part of the probe needs, with where to put them.
const NEEDS = {
  zoomApi: [
    ['s2s.accountId', 'RTMS_E2E_S2S_ACCOUNT_ID'],
    ['s2s.clientId', 'RTMS_E2E_S2S_CLIENT_ID'],
    ['s2s.clientSecret', 'RTMS_E2E_S2S_CLIENT_SECRET'],
    ['hostUser', 'RTMS_E2E_HOST_USER'],
  ],
  rtms: [
    ['rtmsApp.clientId', 'ZM_RTMS_CLIENT'],
    ['rtmsApp.clientSecret', 'ZM_RTMS_SECRET'],
  ],
  bots: [
    ['sdk.key', 'RTMS_E2E_SDK_KEY (or ZM_RTMS_CLIENT)'],
    ['sdk.secret', 'RTMS_E2E_SDK_SECRET (or ZM_RTMS_SECRET)'],
  ],
};

export function assertConfig(cfg, parts = Object.keys(NEEDS)) {
  const missing = [];
  for (const part of parts) {
    for (const [path, name] of NEEDS[part] || []) {
      const value = path.split('.').reduce((o, k) => (o ? o[k] : undefined), cfg);
      if (!value) missing.push(name);
    }
  }
  if (missing.length) {
    throw new Error(`Missing configuration: ${[...new Set(missing)].join(', ')}.\n` +
      'Put probe settings in .env.development (see e2e/env.development.example); it overrides .env.');
  }
}

export { SUITES };
