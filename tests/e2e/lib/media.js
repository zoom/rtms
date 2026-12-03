// Fake microphone input for the bots. Chrome loops the file given to
// --use-file-for-fake-audio-capture, so every bot gets a WAV of the same
// length in which it speaks only during its own time slot: with two bots,
// A speaks, then B, then A again, which gives alternating active speakers.
//
// Speech is synthesized with macOS built-ins (`say`, `afconvert`). Files are
// cached in outDir; prepareSpeech() is idempotent.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

export const SAMPLE_RATE = 16000;
const GAP_SECONDS = 1.5;    // silence after each speaker's phrase
const MIN_SLOT_SECONDS = 5; // keeps the loop long enough for speaker changes
const FORMAT_VERSION = 1;   // bump when the output layout changes

// Each phrase carries distinctive words the transcript check can look for.
export const PHRASES = [
  {
    text: 'The quick brown fox jumps over the lazy dog. The fox and the dog are friends.',
    keywords: ['fox', 'dog'],
  },
  {
    text: 'A zebra plays the violin at the museum. The zebra loves the violin.',
    keywords: ['zebra', 'violin'],
  },
  {
    text: 'Purple elephants enjoy pineapple pizza on Saturday. Elephants love pizza.',
    keywords: ['elephants', 'pizza'],
  },
  {
    text: 'The astronaut packed a banjo and a kangaroo. The astronaut plays the banjo.',
    keywords: ['astronaut', 'banjo'],
  },
];

// Keywords of the default two bots (A, B).
export const SPEECH_KEYWORDS = [...PHRASES[0].keywords, ...PHRASES[1].keywords];

export function phraseFor(index) {
  return PHRASES[index % PHRASES.length];
}

export function keywordsFor(bots) {
  const words = [];
  for (let i = 0; i < Math.min(bots, PHRASES.length); i += 1) words.push(...PHRASES[i].keywords);
  return words;
}

// Extract mono 16-bit PCM samples from a RIFF/WAVE buffer.
export function parseWav(buf) {
  if (buf.length < 12 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('not a RIFF/WAVE file');
  }
  let fmt = null;
  let data = null;
  let off = 12;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    const body = off + 8;
    if (id === 'fmt ') {
      fmt = {
        format: buf.readUInt16LE(body),
        channels: buf.readUInt16LE(body + 2),
        sampleRate: buf.readUInt32LE(body + 4),
        bitsPerSample: buf.readUInt16LE(body + 14),
      };
    } else if (id === 'data') {
      data = buf.subarray(body, Math.min(body + size, buf.length));
    }
    off = body + size + (size % 2); // chunks are word-aligned
  }
  if (!fmt || !data) throw new Error('WAV is missing fmt or data chunk');
  if (fmt.format !== 1 || fmt.bitsPerSample !== 16 || fmt.channels !== 1) {
    throw new Error(`unsupported WAV format ${JSON.stringify(fmt)} (need 16-bit PCM mono)`);
  }
  const samples = new Int16Array(Math.floor(data.length / 2));
  for (let i = 0; i < samples.length; i += 1) samples[i] = data.readInt16LE(i * 2);
  return { sampleRate: fmt.sampleRate, samples };
}

// Encode mono 16-bit PCM as a canonical 44-byte-header WAV.
export function encodeWav(samples, sampleRate = SAMPLE_RATE) {
  const dataBytes = samples.length * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);             // fmt chunk size
  buf.writeUInt16LE(1, 20);              // PCM
  buf.writeUInt16LE(1, 22);              // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); // byte rate
  buf.writeUInt16LE(2, 32);              // block align
  buf.writeUInt16LE(16, 34);             // bits per sample
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < samples.length; i += 1) buf.writeInt16LE(samples[i], 44 + i * 2);
  return buf;
}

// Place each clip in its own slot of equal length; returns one track per clip.
export function layoutSlots(clips, sampleRate = SAMPLE_RATE) {
  const longest = Math.max(...clips.map((c) => c.length));
  const slot = Math.max(longest + Math.round(GAP_SECONDS * sampleRate), MIN_SLOT_SECONDS * sampleRate);
  const total = slot * clips.length;
  return clips.map((clip, i) => {
    const track = new Int16Array(total);
    track.set(clip, i * slot);
    return track;
  });
}

// A quiet 440 Hz tone, used when speech synthesis is unavailable so the bots
// still send audio. Each bot gets its tone only in its own slot.
export function toneClip(seconds = 3, sampleRate = SAMPLE_RATE, freq = 440) {
  const n = Math.round(seconds * sampleRate);
  const out = new Int16Array(n);
  for (let i = 0; i < n; i += 1) out[i] = Math.round(6000 * Math.sin((2 * Math.PI * freq * i) / sampleRate));
  return out;
}

async function exists(file) {
  try {
    return (await stat(file)).size > 44;
  } catch {
    return false;
  }
}

async function synthesize(text, dir, name) {
  const aiff = path.join(dir, `${name}.aiff`);
  const wav = path.join(dir, `${name}.raw.wav`);
  await run('say', ['-r', '170', '-o', aiff, text]);
  await run('afconvert', ['-f', 'WAVE', '-d', `LEI16@${SAMPLE_RATE}`, '-c', '1', aiff, wav]);
  const { sampleRate, samples } = parseWav(await readFile(wav));
  if (sampleRate !== SAMPLE_RATE) throw new Error(`afconvert produced ${sampleRate} Hz, expected ${SAMPLE_RATE}`);
  await rm(aiff, { force: true });
  await rm(wav, { force: true });
  return samples;
}

// Returns the WAV path per bot (array). The array also carries .phrases (text
// per bot), .keywords and .synthesized (false: `say` was unavailable and tones
// were used instead, so the transcript will not contain the keywords).
export async function prepareSpeech(outDir, { bots = 2 } = {}) {
  const count = Math.max(1, Number(bots) || 1);
  const dir = path.join(outDir, 'speech');
  await mkdir(dir, { recursive: true });

  const phrases = Array.from({ length: count }, (_, i) => phraseFor(i).text);
  const key = createHash('sha256')
    .update(JSON.stringify({ v: FORMAT_VERSION, rate: SAMPLE_RATE, phrases }))
    .digest('hex')
    .slice(0, 12);
  const files = phrases.map((_, i) => path.join(dir, `bot-${i}-${key}.wav`));
  const manifestPath = path.join(dir, `manifest-${key}.json`);
  const keywords = keywordsFor(count);

  if ((await Promise.all([manifestPath, ...files].map(exists))).every(Boolean)) {
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    return result(files, phrases, keywords, manifest.synthesized !== false);
  }

  let clips;
  let synthesized = true;
  try {
    // Synthesize each distinct phrase once (bots beyond PHRASES.length reuse them).
    const cache = new Map();
    clips = [];
    for (let i = 0; i < count; i += 1) {
      const p = i % PHRASES.length;
      if (!cache.has(p)) cache.set(p, await synthesize(PHRASES[p].text, dir, `phrase-${p}`));
      clips.push(cache.get(p));
    }
  } catch (err) {
    synthesized = false;
    clips = Array.from({ length: count }, (_, i) => toneClip(3, SAMPLE_RATE, 330 + 110 * i));
    process.emitWarning(`speech synthesis unavailable (${err.message}); using tones`);
  }

  const tracks = layoutSlots(clips);
  await Promise.all(tracks.map((track, i) => writeFile(files[i], encodeWav(track))));
  await writeFile(manifestPath, JSON.stringify({
    phrases, keywords, synthesized, sampleRate: SAMPLE_RATE,
    seconds: tracks[0].length / SAMPLE_RATE,
  }, null, 2));
  return result(files, phrases, keywords, synthesized);
}

function result(files, phrases, keywords, synthesized) {
  return Object.assign([...files], { phrases, keywords, synthesized });
}
