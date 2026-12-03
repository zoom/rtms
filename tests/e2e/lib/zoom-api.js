// Zoom REST API client for the probe: Server-to-Server OAuth, meeting
// lifecycle, and RTMS app start/pause/resume/stop.
// Request/response bodies are never logged (they contain start_url/password).

import { redact } from './redact.js';

const OAUTH_URL = 'https://zoom.us/oauth/token';
const API_BASE = 'https://api.zoom.us/v2';
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_RETRIES = 3;          // 429 / 5xx / network errors in request()
const TOKEN_SKEW_MS = 60_000;   // refresh the token this long before it expires

// Known Zoom error codes → what they usually mean for the probe.
const EXPLANATIONS = {
  104: 'the access token is missing required scopes',
  124: 'invalid or expired access token (check the S2S app credentials and that the app is activated)',
  300: 'invalid meeting ID',
  429: 'rate limited by Zoom; slow down or retry later',
  2308: 'the caller is not the host/alternative host or is not on the invite list (the host may still be joining)',
  2309: 'the caller is not the host/alternative host or is not on the invite list',
  2310: 'RTMS app operation failed: the account or app is not enabled for RTMS (needs the Developer Pack / a Pro plan or higher)',
  2312: 'the user does not exist (check RTMS_E2E_HOST_USER and participant_user_id)',
  3000: 'the meeting has not started yet (open the start_url in the Zoom desktop client)',
  3001: 'the meeting does not exist or has expired',
  4711: 'the access token is missing required scopes',
  13262: "the RTMS app is not in the account's 'Apps that access content in meetings' allow list",
  13267: "'Share realtime meeting content with apps' is disabled for this account/user/meeting",
  13273: 'this meeting does not support RTMS (host it from the Zoom desktop client)',
  13277: 'RTMS has not been started for this meeting (stop/pause/resume need a running stream)',
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// "…does not contain scopes:[meeting:write:meeting:admin, meeting:write]" → list.
function missingScopes(message) {
  const m = /scopes?\s*:?\s*\[([^\]]*)\]/i.exec(message || '');
  return m ? m[1].split(',').map((s) => s.trim()).filter(Boolean) : [];
}

// Human explanation for a Zoom error, or '' when the code is unknown.
export function explainZoomError(code, status, message) {
  const numeric = Number(code);
  let text = EXPLANATIONS[numeric] || (status === 429 ? EXPLANATIONS[429] : '');
  if (numeric === 4711 || numeric === 104 || /scope/i.test(message || '')) {
    const scopes = missingScopes(message);
    text = scopes.length
      ? `the S2S app is missing scope(s): ${scopes.join(', ')} (add them in the Marketplace app and re-activate)`
      : (text || EXPLANATIONS[4711]);
  }
  return text;
}

// Hide the host user's email in logged/reported paths.
function safePath(path) {
  return path.replace(/^\/users\/[^/]+/, '/users/{host}');
}

// Code 3000 ("Meeting has not started") after the host started the meeting:
// the meeting has ended. Not retried.
export class MeetingEndedError extends Error {
  constructor({ meetingId, action, cause }) {
    const where = `${cause?.method || ''} ${safePath(cause?.path || '')}`.trim();
    super(`meeting ${meetingId} has ended: Zoom answered ${where} with HTTP ${cause?.status ?? 400}, code 3000 ` +
      `("${cause?.zoomMessage || 'Meeting has not started'}"), which after the host started the meeting means it is over`);
    this.name = 'MeetingEndedError';
    this.meetingId = meetingId;
    this.action = action;
    this.code = 3000;
    this.status = cause?.status;
    this.zoomMessage = cause?.zoomMessage;
    this.at = Date.now();
    this.cause = cause;
  }
}

export class ZoomApiError extends Error {
  constructor({ status, code, message, path, method }) {
    const explanation = explainZoomError(code, status, message);
    const where = `${method || ''} ${safePath(path || '')}`.trim();
    const codeText = code !== undefined && code !== null && code !== '' ? `, code ${code}` : '';
    super(`Zoom API ${where} failed: HTTP ${status}${codeText}: ${message || 'no message'}` +
      (explanation ? ` (${explanation})` : ''));
    this.name = 'ZoomApiError';
    this.status = status;
    this.code = code;
    this.zoomMessage = message;
    this.explanation = explanation;
    this.path = path;
    this.method = method;
  }
}

function backoff(attempt, retryAfter) {
  const header = Number(retryAfter);
  if (Number.isFinite(header) && header > 0) return Math.min(header * 1000, 30_000);
  return Math.min(1000 * 2 ** attempt, 10_000) + Math.floor(Math.random() * 250);
}

async function readJson(res) {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { message: text.slice(0, 300) };
  }
}

export class ZoomApi {
  #cfg;
  #log;
  #token = null;       // { value, expiresAt }
  #tokenPending = null;
  #hosts = new Map();  // meetingId → host_id from createMeeting
  #started = new Set(); // meetings the host has started (waitForStarted saw 'started')

  constructor(cfg, { log = () => {} } = {}) {
    this.#cfg = cfg;
    this.#log = (msg) => log(redact(String(msg), cfg.secrets || []));
  }

  // After this, code 3000 for the meeting means it has ended (MeetingEndedError).
  markStarted(meetingId) {
    this.#started.add(String(meetingId));
  }

  hasStarted(meetingId) {
    return this.#started.has(String(meetingId));
  }

  // Server-to-Server OAuth access token, cached until shortly before expiry.
  async token() {
    if (this.#token && Date.now() < this.#token.expiresAt) return this.#token.value;
    if (!this.#tokenPending) {
      this.#tokenPending = this.#fetchToken().finally(() => { this.#tokenPending = null; });
    }
    return this.#tokenPending;
  }

  async #fetchToken() {
    const { accountId, clientId, clientSecret } = this.#cfg.s2s;
    const url = `${OAUTH_URL}?grant_type=account_credentials&account_id=${encodeURIComponent(accountId)}`;
    const basic = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { authorization: `Basic ${basic}`, 'content-type': 'application/x-www-form-urlencoded' },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      throw new Error(redact(`Zoom OAuth request failed: ${err.cause?.message || err.message} ` +
        '(network error: check connectivity, VPN or proxy settings)', this.#cfg.secrets));
    }
    const json = await readJson(res);
    if (!res.ok || !json?.access_token) {
      throw new ZoomApiError({
        status: res.status,
        code: json?.error ?? json?.code,
        message: `${json?.reason || json?.message || 'token request rejected'}` +
          ' (check RTMS_E2E_S2S_ACCOUNT_ID / CLIENT_ID / CLIENT_SECRET and that the S2S app is activated)',
        path: '/oauth/token',
        method: 'POST',
      });
    }
    const ttlMs = Number(json.expires_in || 3600) * 1000;
    this.#token = { value: json.access_token, expiresAt: Date.now() + Math.max(ttlMs - TOKEN_SKEW_MS, 0) };
    this.#log(`zoom-api: S2S token acquired (expires in ${Math.round(ttlMs / 1000)} s)`);
    return json.access_token;
  }

  // Authenticated call against /v2. Returns parsed JSON (or null for empty
  // bodies). Retries 429, 5xx and network errors with backoff.
  async request(method, path, body, { retries = MAX_RETRIES } = {}) {
    let refreshedToken = false;
    for (let attempt = 0; ; attempt++) {
      const token = await this.token();
      const started = Date.now();
      let res;
      try {
        res = await fetch(`${API_BASE}${path}`, {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch (err) {
        const reason = err.cause?.message || err.message;
        if (attempt < retries) {
          const delay = backoff(attempt);
          this.#log(`zoom-api: ${method} ${safePath(path)} network error (${reason}); retrying in ${delay} ms`);
          await sleep(delay);
          continue;
        }
        throw new Error(redact(`Zoom API ${method} ${safePath(path)} failed: ${reason} ` +
          '(network error: check connectivity, VPN or proxy settings)', this.#cfg.secrets));
      }

      const json = await readJson(res);
      const failure = res.ok ? '' : ` code ${json?.code ?? 'none'} "${redact(String(json?.message ?? res.statusText ?? ''), this.#cfg.secrets)}"`;
      this.#log(`zoom-api: ${method} ${safePath(path)} → ${res.status}${failure} (${Date.now() - started} ms)`);
      if (res.ok) return json;

      // Expired/revoked token: refresh once and retry.
      if (res.status === 401 && Number(json?.code) === 124 && !refreshedToken) {
        refreshedToken = true;
        this.#token = null;
        attempt--;
        continue;
      }
      if ((res.status === 429 || res.status >= 500) && attempt < retries) {
        const delay = backoff(attempt, res.headers.get('retry-after'));
        this.#log(`zoom-api: ${method} ${safePath(path)} HTTP ${res.status}; retrying in ${delay} ms`);
        await sleep(delay);
        continue;
      }
      throw new ZoomApiError({
        status: res.status,
        code: json?.code,
        message: redact(json?.message || res.statusText, this.#cfg.secrets),
        path,
        method,
      });
    }
  }

  // Scheduled meeting that guests can join without the host or a waiting room.
  async createMeeting({ topic }) {
    const raw = await this.request('POST', `/users/${encodeURIComponent(this.#cfg.hostUser)}/meetings`, {
      topic,
      type: 2,
      start_time: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      duration: 60,
      settings: {
        waiting_room: false,
        join_before_host: true,
        jbh_time: 0,
        meeting_authentication: false,
        host_video: false,
        participant_video: true,
        mute_upon_entry: false,
        auto_recording: 'none',
        approval_type: 2,
        private_meeting: false,
      },
    });
    this.#hosts.set(String(raw.id), raw.host_id);
    return {
      id: raw.id,
      hostId: raw.host_id,
      startUrl: raw.start_url,
      password: raw.password,
      joinUrl: raw.join_url,
      topic: raw.topic,
      raw,
    };
  }

  // Raw meeting JSON; `status` is 'waiting' | 'started' | 'finished'.
  async getMeeting(id) {
    return this.request('GET', `/meetings/${encodeURIComponent(String(id))}`);
  }

  // Meeting JSON for a meeting instance uuid. Zoom requires uuids that start
  // with '/' or contain '//' to be double-encoded.
  async getMeetingByUuid(uuid) {
    const value = String(uuid);
    const id = value.startsWith('/') || value.includes('//') ? encodeURIComponent(value) : value;
    return this.getMeeting(id);
  }

  // Poll until the host has started the meeting. onWait({ status, elapsedMs })
  // is called after each poll that is not yet 'started'.
  async waitForStarted(id, { timeoutMs = 120_000, intervalMs = 2000, onWait } = {}) {
    const started = Date.now();
    let status = 'unknown';
    while (true) {
      const meeting = await this.getMeeting(id);
      status = meeting?.status || 'unknown';
      if (status === 'started') {
        this.markStarted(id);
        return meeting;
      }
      const elapsedMs = Date.now() - started;
      if (elapsedMs >= timeoutMs) {
        throw new Error(`Meeting ${id} did not start within ${Math.round(timeoutMs / 1000)} s (status "${status}")`);
      }
      if (onWait) await onWait({ status, elapsedMs });
      await sleep(Math.min(intervalMs, Math.max(timeoutMs - elapsedMs, 0)));
    }
  }

  // RTMS app control: action ∈ start | pause | resume | stop. Expects 204.
  // Retries while the host is still joining (2308, and 3000 until the host
  // start is confirmed), on 5xx, and on 13277 for start (a preceding stop may
  // still be settling). Code 3000 after the start throws MeetingEndedError.
  async rtmsStatus(meetingId, action, hostId, { retries = 5, onRetry } = {}) {
    let participant = hostId ?? this.#hosts.get(String(meetingId));
    if (!participant) {
      participant = (await this.getMeeting(meetingId))?.host_id;
      if (participant) this.#hosts.set(String(meetingId), participant);
    }
    const body = {
      action,
      settings: { client_id: this.#cfg.rtmsApp.clientId, participant_user_id: participant },
    };
    const path = `/live_meetings/${encodeURIComponent(String(meetingId))}/rtms_app/status`;

    for (let attempt = 0; ; attempt++) {
      try {
        // This loop owns retries (429/5xx included) so they do not multiply.
        await this.request('PATCH', path, body, { retries: 0 });
        return { action, attempts: attempt + 1 };
      } catch (err) {
        const code = Number(err.code);
        if (err instanceof ZoomApiError && code === 3000 && this.hasStarted(meetingId)) {
          throw new MeetingEndedError({ meetingId, action, cause: err });
        }
        const retryable = err instanceof ZoomApiError && (
          code === 2308 || code === 3000 || err.status >= 500 || err.status === 429 ||
          (code === 13277 && action === 'start'));
        if (!retryable || attempt >= retries) throw err;
        const delayMs = Math.min(2000 * (attempt + 1), 10_000);
        this.#log(`zoom-api: rtms ${action} not accepted yet (${err.code ?? err.status}); retry ${attempt + 1}/${retries} in ${delayMs} ms`);
        if (onRetry) await onRetry({ attempt: attempt + 1, error: err, delayMs });
        await sleep(delayMs);
      }
    }
  }

  // End a live meeting. Returns false when it was not running / no longer exists.
  async endMeeting(id) {
    try {
      await this.request('PUT', `/meetings/${encodeURIComponent(String(id))}/status`, { action: 'end' });
      return true;
    } catch (err) {
      if (err instanceof ZoomApiError && (Number(err.code) === 3001 || Number(err.code) === 3000 ||
          err.status === 404 || /not started|not in progress/i.test(err.zoomMessage || ''))) {
        return false;
      }
      throw err;
    }
  }

  // Delete the meeting. Returns false when it no longer exists.
  // Ending a meeting is asynchronous: until Zoom finishes, DELETE answers 3002
  // ("in progress"), so that code is retried for up to inProgressMs.
  async deleteMeeting(id, { inProgressMs = 60_000, intervalMs = 3000 } = {}) {
    const deadline = Date.now() + inProgressMs;
    for (;;) {
      try {
        await this.request('DELETE', `/meetings/${encodeURIComponent(String(id))}`);
        this.#hosts.delete(String(id));
        return true;
      } catch (err) {
        if (err instanceof ZoomApiError && (Number(err.code) === 3001 || err.status === 404)) return false;
        if (err instanceof ZoomApiError && Number(err.code) === 3002 && Date.now() + intervalMs < deadline) {
          await new Promise((resolve) => setTimeout(resolve, intervalMs));
          continue;
        }
        throw err;
      }
    }
  }
}
