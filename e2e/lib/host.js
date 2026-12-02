// Starts the meeting as host in the developer's Zoom desktop client by
// opening its start_url. RTMS only runs in desktop-hosted meetings.
// The start_url carries the host's ZAK: never log it unredacted.

import { execFile } from 'node:child_process';
import { redact } from './redact.js';

export const HOST_HELP = [
  'If the meeting does not start in the Zoom desktop client:',
  '  1. The browser opens a Zoom launch page and asks "Open zoom.us?". Tick',
  '     "Always allow zoom.us to open links of this type" (once) and click Open.',
  '     If no prompt appears, click "Launch Meeting" on the page.',
  '  2. Make sure the desktop client is installed and signed in as RTMS_E2E_HOST_USER.',
  '  3. The client must not already be in another meeting; leave it first.',
].join('\n');

export async function startHost(startUrl, { log = () => {}, secrets = [] } = {}) {
  if (process.platform !== 'darwin') {
    throw new Error(`Starting the host needs macOS with the Zoom desktop client (platform is ${process.platform}). ` +
      'RTMS only runs in meetings hosted from the desktop client.');
  }
  if (typeof startUrl !== 'string' || !/^https:\/\/[^\s]+$/.test(startUrl)) {
    throw new Error('startHost: start_url is missing or not an https URL');
  }
  await new Promise((resolve, reject) => {
    execFile('open', [startUrl], { timeout: 15_000 }, (err, _stdout, stderr) => {
      if (!err) return resolve();
      const detail = String(stderr || '').trim() || err.message;
      reject(new Error(redact(`Could not open the meeting start_url: ${detail}`, secrets)));
    });
  });
  log(redact('host: opened the meeting start_url; the Zoom desktop client should start the meeting', secrets));
}
