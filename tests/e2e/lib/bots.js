// Browser bots: guests that join the desktop-hosted meeting with the Zoom
// Meeting SDK for Web (Client View, tests/e2e/web/bot.html) and send media into it.
// RTMS needs the host on the desktop client; the bots only produce audio
// (scripted speech from a fake microphone file), video (Chrome's fake
// camera), chat and screen share for RTMS to stream.
//
// One Chromium process per bot, because the fake-audio file is a
// process-wide flag. Every action returns { ok, detail } and never throws,
// except ensureJoined(), which throws when no bot could join.

import { chromium } from 'playwright';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { redact } from './redact.js';
import { meetingSdkSignature } from './sdk-jwt.js';
import { startStaticServer } from './static-server.js';
import { keywordsFor, prepareSpeech } from './media.js';
import { SELECTORS } from './selectors.js';

const WEB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'web');
export const SHARE_TITLE = 'rtms-e2e-share';

export function botName(i) {
  return i < 26 ? `RTMS Probe ${String.fromCharCode(65 + i)}` : `RTMS Probe ${i + 1}`;
}

function botSlug(i) {
  return i < 26 ? `bot-${String.fromCharCode(97 + i)}` : `bot-${i + 1}`;
}

function bool(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
}

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)} s`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Navigation (e.g. to leaveUrl) destroys the page's JS context mid-call.
function isNavigationError(err) {
  return /Execution context was destroyed|navigation|Target page, context or browser has been closed/i.test(String(err?.message || err));
}

export class Bots {
  constructor(cfg, { outDir, log, meeting } = {}) {
    this.cfg = cfg;
    this.outDir = outDir || path.join(cfg.run.outDir, 'bots');
    this.meeting = meeting || {};
    this.count = Math.max(1, Number(cfg.run.bots) || 1);
    this.scale = Number(cfg.run.timeoutScale) > 0 ? Number(cfg.run.timeoutScale) : 1;
    this.secrets = cfg.secrets || [];
    const sink = typeof log === 'function' ? log : (log && typeof log.info === 'function' ? log.info.bind(log) : (m) => console.error(m));
    this.log = (msg) => sink(redact(`[bots] ${msg}`, this.secrets));
    // Optional overrides (not part of cfg): browser channel, page isolation.
    this.channel = cfg.run.browserChannel || process.env.RTMS_E2E_BROWSER_CHANNEL || 'chromium';
    this.isolate = bool(cfg.run.webIsolation ?? process.env.RTMS_E2E_WEB_ISOLATION, true);
    this.slots = [];
    this.server = null;
    this.speech = null;
  }

  get names() {
    return Array.from({ length: Math.max(this.count, this.slots.length) }, (_, i) => botName(i));
  }

  // Words the transcript should contain. Empty when speech synthesis was
  // unavailable (the bots then send tones), so callers can report N/A.
  get speechKeywords() {
    if (this.speech && this.speech.synthesized === false) return [];
    return keywordsFor(Math.max(this.count, this.slots.length));
  }

  ms(base) {
    return Math.round(base * this.scale);
  }

  // ---- setup ----

  async startServer() {
    if (!this.server) {
      this.server = await startStaticServer(WEB_DIR, { isolate: this.isolate });
      this.log(`bot pages at ${this.server.url} (cross-origin isolation ${this.isolate ? 'on' : 'off'})`);
    }
    return this.server;
  }

  async prepareSpeech(n) {
    if (this.speech && this.speech.length >= n) return this.speech;
    this.speech = await prepareSpeech(this.outDir, { bots: n });
    if (this.speech.synthesized === false) this.log('WARN speech synthesis unavailable; bots send tones (transcript keywords not exercised)');
    return this.speech;
  }

  async launch(i) {
    const slot = this.slots[i];
    if (slot.browser?.isConnected()) return slot;
    const args = [
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      `--use-file-for-fake-audio-capture=${slot.wav}`,
      '--autoplay-policy=no-user-gesture-required',
      `--auto-select-tab-capture-source-by-title=${SHARE_TITLE}`,
      `--auto-select-desktop-capture-source=${SHARE_TITLE}`,
      '--enable-usermedia-screen-capturing',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
    ];
    slot.browser = await chromium.launch({
      headless: !this.cfg.run.headed,
      channel: this.channel,
      args,
    });
    slot.context = await slot.browser.newContext({ viewport: { width: 1280, height: 800 } });
    await slot.context.grantPermissions(['camera', 'microphone'], { origin: this.server.url });
    return slot;
  }

  async newBotPage(slot) {
    const page = await slot.context.newPage();
    slot.console = [];
    const remember = (line) => {
      if (/telemetry\.zoom\.us/i.test(line)) return;   // analytics beacons blocked by CORS: not bot errors
      slot.console.push(line.slice(0, 300));
      if (slot.console.length > 30) slot.console.shift();
    };
    page.on('console', (msg) => { if (msg.type() === 'error') remember(`console.error: ${msg.text()}`); });
    page.on('pageerror', (err) => remember(`pageerror: ${err.message}`));
    await page.goto(`${this.server.url}/bot.html?v=${encodeURIComponent(this.cfg.sdk.version)}`, {
      waitUntil: 'load',
      timeout: this.ms(30000),
    });
    slot.page = page;
    return page;
  }

  // ---- helpers ----

  slot(i) {
    const slot = this.slots[i];
    if (!slot) throw new Error(`no bot ${i} (ensureJoined first)`);
    return slot;
  }

  async evaluate(slot, fn, arg, ms, label) {
    return withTimeout(slot.page.evaluate(fn, arg), ms, label);
  }

  async pageState(slot) {
    try {
      if (!slot.page || slot.page.isClosed()) return null;
      return await withTimeout(slot.page.evaluate(() => window.e2eBot?.state() ?? null), 5000, 'state');
    } catch {
      return null;
    }
  }

  // The bot page's state and SDK event log, for diagnosing joins.
  async saveEvents(i, action) {
    const st = await this.pageState(this.slots[i]);
    if (!st) return null;
    try {
      const dir = path.join(this.outDir, 'screenshots');
      await mkdir(dir, { recursive: true });
      const file = path.join(dir, `${botSlug(i)}-${action}-state.json`);
      await writeFile(file, `${JSON.stringify(redact(st, this.secrets), null, 2)}\n`);
      return file;
    } catch {
      return null;
    }
  }

  async screenshot(i, action) {
    const slot = this.slots[i];
    if (!slot?.page || slot.page.isClosed()) return null;
    try {
      const dir = path.join(this.outDir, 'screenshots');
      await mkdir(dir, { recursive: true });
      const file = path.join(dir, `${botSlug(i)}-${action}.png`);
      await slot.page.screenshot({ path: file, timeout: 10000 });
      return file;
    } catch {
      return null;
    }
  }

  // Click the first visible match of any selector in the list.
  async clickFirst(page, selectors, timeout = 3000) {
    for (const sel of selectors) {
      try {
        const loc = page.locator(sel).first();
        if (await loc.isVisible({ timeout: 500 })) {
          await loc.click({ timeout });
          return sel;
        }
      } catch {
        // try the next selector
      }
    }
    return null;
  }

  async waitState(slot, pred, ms) {
    const end = Date.now() + ms;
    let st = await this.pageState(slot);
    while (!(st && pred(st)) && Date.now() < end) {
      await sleep(500);
      st = await this.pageState(slot);
    }
    return st && pred(st) ? st : null;
  }

  // Run an action on bot i: serialized per bot, never throws, screenshots and
  // redacts on failure.
  run(i, action, fn) {
    const slot = this.slots[i];
    if (!slot) return Promise.resolve({ ok: false, detail: `no bot ${i} (ensureJoined first)` });
    const task = slot.queue.then(async () => {
      try {
        const res = await fn(slot);
        if (!res.ok) await this.screenshot(i, action);
        return { ok: !!res.ok, detail: redact(`${slot.name}: ${res.detail}`, this.secrets) };
      } catch (err) {
        const shot = await this.screenshot(i, action);
        const st = await this.pageState(slot);
        const extra = st?.error && !String(err.message).includes(st.error) ? ` (bot error: ${st.error})` : '';
        const detail = `${slot.name}: ${action} failed: ${err.message}${extra}${shot ? ` [screenshot ${shot}]` : ''}`;
        this.log(detail);
        return { ok: false, detail: redact(detail, this.secrets) };
      }
    });
    slot.queue = task.catch(() => {});
    return task;
  }

  // ---- join / leave ----

  async joinBot(i) {
    const slot = this.slots[i];
    await this.launch(i);
    if (slot.page && !slot.page.isClosed()) await slot.page.close().catch(() => {});
    const page = await this.newBotPage(slot);

    const signature = meetingSdkSignature({
      sdkKey: this.cfg.sdk.key,
      sdkSecret: this.cfg.sdk.secret,
      meetingNumber: this.meeting.id,
      role: 0,
    });
    const opts = {
      signature,
      meetingNumber: String(this.meeting.id),
      passWord: this.meeting.password || '',
      userName: slot.name,
      leaveUrl: `${this.server.url}/bot.html?left=1`,
      joinAudio: true,
      startVideo: true,
      timeoutMs: this.ms(90000),
    };
    const result = await this.evaluate(slot, (o) => window.e2eBot.join(o), opts, this.ms(240000), 'join');

    // UI fallbacks with real clicks if the page could not connect media itself.
    let st = await this.pageState(slot);
    if (st?.audio === 'none') {
      await this.clickFirst(page, SELECTORS.footerJoinAudio);
      await this.clickFirst(page, SELECTORS.joinComputerAudio);
    }
    if (st?.audio === 'muted' || st?.audio === 'none') await this.clickFirst(page, SELECTORS.unmute);
    if (st?.video !== 'on') await this.clickFirst(page, SELECTORS.startVideo);
    st = (await this.waitState(slot, (s) => s.audio === 'unmuted' && s.video === 'on', this.ms(8000))) || (await this.pageState(slot)) || st;

    slot.userId = result?.userId ?? st?.userId ?? null;
    await this.saveEvents(i, 'join');
    // A guest in the waiting room is not in the meeting: it sends no media and RTMS does not see it.
    if (st?.waitingRoom) {
      slot.joined = false;
      return {
        ok: false,
        detail: 'was placed in the waiting room, so it is not in the meeting ' +
          '(Waiting Room is on for this meeting: turn off Waiting Room for the host user)',
      };
    }
    slot.joined = true;
    const media = `audio ${st?.audio ?? 'unknown'}, video ${st?.video ?? 'unknown'}`;
    const problems = [];
    if (st?.audio !== 'unmuted') problems.push('audio not unmuted');
    if (st?.video !== 'on') problems.push('video not on');
    if (problems.length) await this.screenshot(i, 'join-media');
    return {
      ok: true,
      detail: `joined as userId ${slot.userId ?? '?'} (${media})${problems.length ? `; ${problems.join(', ')}` : ''}`,
    };
  }

  // Start bots 0..n-1 that are not in the meeting. Throws if none is joined.
  async ensureJoined(n = this.count) {
    const want = Math.max(1, Number(n) || 1);
    if (!this.cfg.sdk.key || !this.cfg.sdk.secret) {
      throw new Error('bots need RTMS_E2E_SDK_KEY / RTMS_E2E_SDK_SECRET (or ZM_RTMS_CLIENT / ZM_RTMS_SECRET)');
    }
    if (!this.meeting.id) throw new Error('bots need meeting.id');
    await this.startServer();
    const wavs = await this.prepareSpeech(Math.max(want, this.count));

    for (let i = this.slots.length; i < want; i += 1) {
      this.slots.push({ index: i, name: botName(i), wav: wavs[i], queue: Promise.resolve(), joined: false, console: [] });
    }

    const results = await Promise.all(this.slots.slice(0, want).map(async (slot, i) => {
      if (slot.joined) {
        const st = await this.pageState(slot);
        if (st?.joined && !st.waitingRoom) return { ok: true, detail: `${slot.name}: already joined` };
        slot.joined = false;
      }
      return this.run(i, 'join', () => this.joinBot(i));
    }));

    const joined = this.slots.slice(0, want).filter((s) => s.joined).length;
    for (const r of results) this.log(r.detail);
    if (joined === 0) {
      const errors = await Promise.all(this.slots.slice(0, want).map(async (s) => {
        const st = await this.pageState(s);
        const tail = s.console.slice(-3).join(' | ');
        return `${s.name}: ${st?.error || 'no error reported'}${st?.waitingRoom ? ' (waiting room)' : ''}${tail ? ` [${tail}]` : ''}`;
      }));
      const detail = results.map((r) => r.detail).join('; ');
      throw new Error(redact(`no bot could join the meeting: ${detail}. Bot errors: ${errors.join('; ')}`, this.secrets));
    }
    return {
      ok: joined === want,
      detail: redact(`${joined}/${want} bots joined. ${results.map((r) => r.detail).join('; ')}`, this.secrets),
      joined,
    };
  }

  async leaveBot(slot) {
    if (!slot.page || slot.page.isClosed()) {
      slot.joined = false;
      return { ok: true, detail: 'not in the meeting' };
    }
    let how = 'leaveMeeting';
    try {
      await this.evaluate(slot, () => window.e2eBot.leave(), undefined, this.ms(20000), 'leaveMeeting');
    } catch (err) {
      if (!isNavigationError(err)) {
        // Fall back to the toolbar, then to closing the page (drops the connection).
        how = `UI (${err.message})`;
        const clicked = await this.clickFirst(slot.page, SELECTORS.leave);
        if (clicked) await this.clickFirst(slot.page, SELECTORS.leaveConfirm);
        const gone = await this.waitState(slot, (s) => !s.joined || s.left, this.ms(8000));
        if (!gone) {
          how = 'closing the page';
          await slot.page.close().catch(() => {});
        }
      }
    }
    if (slot.sharePage && !slot.sharePage.isClosed()) await slot.sharePage.close().catch(() => {});
    slot.sharePage = null;
    slot.joined = false;
    return { ok: true, detail: `left via ${how}` };
  }

  leave(i) {
    return this.run(i, 'leave', (slot) => this.leaveBot(slot));
  }

  rejoin(i) {
    return this.run(i, 'rejoin', async (slot) => {
      const left = slot.joined ? await this.leaveBot(slot) : { detail: 'was not joined' };
      await sleep(this.ms(2000));
      const joined = await this.joinBot(i);
      return { ok: joined.ok, detail: `${left.detail}; ${joined.ok ? `re${joined.detail}` : `rejoin: ${joined.detail}`}` };
    });
  }

  // ---- in-meeting actions ----

  sendChat(i, text) {
    return this.run(i, 'chat', async (slot) => {
      await this.evaluate(slot, (t) => window.e2eBot.sendChat(t), String(text), this.ms(15000), 'sendChat');
      return { ok: true, detail: `sent chat (${String(text).length} chars)` };
    });
  }

  async openShareSource(slot) {
    if (slot.sharePage && !slot.sharePage.isClosed()) return slot.sharePage;
    slot.sharePage = await slot.context.newPage();
    await slot.sharePage.goto(`${this.server.url}/share.html`, { waitUntil: 'load', timeout: this.ms(15000) });
    const title = await slot.sharePage.title();
    if (title !== SHARE_TITLE) throw new Error(`share page title is "${title}", expected "${SHARE_TITLE}"`);
    return slot.sharePage;
  }

  startShare(i) {
    return this.run(i, 'share', async (slot) => {
      if (!slot.joined) return { ok: false, detail: 'cannot share: not joined' };
      await this.openShareSource(slot);
      await slot.page.bringToFront();
      // A real click gives the page user activation for getDisplayMedia.
      await slot.page.locator('#e2e-gesture').click({ force: true, timeout: 3000 }).catch(() => {});
      try {
        await this.evaluate(slot, () => window.e2eBot.startShare(), undefined, this.ms(45000), 'startScreenShare');
      } catch (err) {
        const st = await this.pageState(slot);
        const hint = this.cfg.run.headed ? '' : ' (headless; try RTMS_E2E_HEADED=true)';
        return { ok: false, detail: `screen share did not start: ${err.message}${st?.error ? ` / ${st.error}` : ''}${hint}. Check that participants may share (meeting setting "Who can share").` };
      }
      return { ok: true, detail: `sharing tab "${SHARE_TITLE}"` };
    });
  }

  stopShare(i) {
    return this.run(i, 'stop-share', async (slot) => {
      let st = await this.pageState(slot);
      if (st && !st.sharing) return { ok: true, detail: 'was not sharing' };

      // 1. The sharer control bar's Stop Share button.
      const clicked = await this.clickFirst(slot.page, SELECTORS.stopShare);
      st = clicked ? await this.waitState(slot, (s) => !s.sharing, this.ms(8000)) : null;
      if (st) return { ok: true, detail: 'stopped share via the toolbar' };

      // 2. Close the captured tab: the capture track ends and the SDK stops sharing.
      if (slot.sharePage && !slot.sharePage.isClosed()) {
        await slot.sharePage.close().catch(() => {});
        slot.sharePage = null;
        st = await this.waitState(slot, (s) => !s.sharing, this.ms(8000));
        if (st) return { ok: true, detail: 'stopped share by closing the shared tab' };
      }

      // 3. Leave and rejoin.
      await this.leaveBot(slot);
      await sleep(this.ms(2000));
      const joined = await this.joinBot(i);
      return { ok: joined.ok, detail: `stopped share by leaving and rejoining (UI stop failed); re${joined.detail}` };
    });
  }

  camera(i, on) {
    const action = on ? 'camera-on' : 'camera-off';
    return this.run(i, action, async (slot) => {
      if (!slot.joined) return { ok: false, detail: `cannot turn camera ${on ? 'on' : 'off'}: not joined` };
      // Stop the page's setup loop from reverting the change.
      await this.evaluate(slot, (v) => window.e2eBot.setWant({ video: v }), on, 5000, 'setWant');
      const target = on ? 'on' : 'off';
      let st = await this.pageState(slot);
      if (st?.video === target) return { ok: true, detail: `camera already ${target}` };
      const clicked = await this.clickFirst(slot.page, on ? SELECTORS.startVideo : SELECTORS.stopVideo);
      if (clicked) {
        st = await this.waitState(slot, (s) => s.video === target, this.ms(6000));
        if (st) return { ok: true, detail: `camera ${target} (toolbar)` };
      }
      // The web client's start/stop video shortcut.
      await slot.page.bringToFront().catch(() => {});
      await slot.page.keyboard.press('Alt+V').catch(() => {});
      st = await this.waitState(slot, (s) => s.video === target, this.ms(6000));
      if (st) return { ok: true, detail: `camera ${target} (Alt+V)` };
      await this.screenshot(i, action);
      return { ok: false, detail: `camera ${target}: neither the toolbar button${clicked ? '' : ' (not found)'} nor Alt+V changed the camera state` };
    });
  }

  cameraOff(i) {
    return this.camera(i, false);
  }

  cameraOn(i) {
    return this.camera(i, true);
  }

  // Leave the meeting and close every browser. Never throws.
  async close() {
    await Promise.all(this.slots.map(async (slot) => {
      try {
        if (slot.joined) await withTimeout(this.leaveBot(slot), 15000, 'leave');
      } catch {
        // closing the browser below drops the connection anyway
      }
      await slot.browser?.close().catch(() => {});
      slot.browser = null;
      slot.joined = false;
    }));
    if (this.server) {
      await this.server.close().catch(() => {});
      this.server = null;
    }
  }
}
