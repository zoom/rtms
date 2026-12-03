// Metadata and payload checks shared by the Node subject (Python mirror:
// checks.py). Rules are defined in tests/e2e/PROTOCOL.md ("snapshot value").
// Pure functions: no SDK import, safe to load anywhere.

const MAX_STRING = 512;
const MAX_AI_TARGETS = 100;
const DAY_MS = 24 * 60 * 60 * 1000;
// U+FFFD means the native layer decoded invalid UTF-8. Control characters are
// C0 and DEL, as in checks.py.
const BAD_CHARS = /[\uFFFD\u0000-\u001f\u007f]/;

function checkString(name, value, problems, { optional = false } = {}) {
  if (value === undefined || value === null) {
    if (!optional) problems.push(`${name} is missing`);
    return;
  }
  if (typeof value !== 'string') {
    problems.push(`${name} is not a string (${typeof value})`);
    return;
  }
  if (value.length > MAX_STRING) problems.push(`${name} is longer than ${MAX_STRING} chars (${value.length})`);
  if (BAD_CHARS.test(value)) problems.push(`${name} contains U+FFFD or control characters`);
}

function checkTimestamp(name, value, now, problems) {
  if (!Number.isInteger(value)) {
    problems.push(`${name} is not an integer (${typeof value === 'number' ? value : typeof value})`);
    return false;
  }
  if (value !== 0 && Math.abs(now - value) > DAY_MS) {
    problems.push(`${name} is neither 0 nor within 24 h of now (${value})`);
  }
  return true;
}

// Returns a list of human-readable problems; empty when the metadata is sane.
// startTs/endTs mark an utterance's bounds and are only set for transcript
// packets; for other media the SDK leaves them unset.
export function validateMetadata(md, now = Date.now(), kind = 'transcript') {
  if (md === null || typeof md !== 'object' || Array.isArray(md)) {
    return [`metadata is not an object (${md === null ? 'null' : typeof md})`];
  }
  const problems = [];

  checkString('userName', md.userName, problems);
  // channelId is a 2026-11 SDK field: undefined or '' on darwin.
  checkString('channelId', md.channelId, problems, { optional: true });

  if (!Number.isInteger(md.userId)) problems.push(`userId is not an integer (${md.userId})`);

  if (kind === 'transcript') {
    const startOk = checkTimestamp('startTs', md.startTs, now, problems);
    const endOk = checkTimestamp('endTs', md.endTs, now, problems);
    if (startOk && endOk && md.endTs < md.startTs) {
      problems.push(`endTs < startTs (${md.endTs} < ${md.startTs})`);
    }
  }

  const ai = md.aiInterpreter;
  if (ai !== undefined && ai !== null) {
    if (typeof ai !== 'object') {
      problems.push(`aiInterpreter is not an object (${typeof ai})`);
    } else {
      if (ai.targets !== undefined && ai.targets !== null) {
        if (!Array.isArray(ai.targets)) problems.push('aiInterpreter.targets is not an array');
        else if (ai.targets.length > MAX_AI_TARGETS) {
          problems.push(`aiInterpreter.targets has ${ai.targets.length} entries (max ${MAX_AI_TARGETS})`);
        }
      }
      if (ai.voiceCloneConsent !== undefined && ai.voiceCloneConsent !== 0 && ai.voiceCloneConsent !== 1) {
        problems.push(`aiInterpreter.voiceCloneConsent is not 0 or 1 (${ai.voiceCloneConsent})`);
      }
    }
  }
  return problems;
}

// Classify a video/deskshare payload by its first bytes.
export function payloadMagic(buf) {
  if (!buf || typeof buf.length !== 'number' || buf.length < 2) return 'other';
  const b = buf;
  if (b[0] === 0xff && b[1] === 0xd8) return 'ffd8';
  if (b.length >= 4 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'png';
  if (b.length >= 4 && b[0] === 0 && b[1] === 0 && b[2] === 0 && b[3] === 1) return 'h264';
  if (b.length >= 3 && b[0] === 0 && b[1] === 0 && b[2] === 1) return 'h264';
  return 'other';
}

function clip(value, max) {
  return typeof value === 'string' && value.length > max ? `${value.slice(0, max)}…` : value;
}

// Compact, JSON-safe copy of metadata for violation reports (bounded size
// even when the native layer hands over garbage).
export function summarizeMetadata(md) {
  if (md === null || typeof md !== 'object') return { value: String(md) };
  const ai = md.aiInterpreter && typeof md.aiInterpreter === 'object' ? md.aiInterpreter : null;
  return {
    userId: md.userId,
    userName: clip(md.userName, 600),
    channelId: clip(md.channelId, 600),
    startTs: md.startTs,
    endTs: md.endTs,
    aiInterpreter: ai && {
      lid: ai.lid,
      timestamp: ai.timestamp,
      channelNum: ai.channelNum,
      sampleRate: ai.sampleRate,
      voiceCloneConsent: ai.voiceCloneConsent,
      targetCount: Array.isArray(ai.targets) ? ai.targets.length : null,
    },
  };
}
