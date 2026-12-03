// Zoom webhook signing (v0 scheme), used by the Node subject's webhook
// selftest (requests to its own server) and the unit tests.
// x-zm-signature = "v0=" + hex(HMAC-SHA256(secret, `v0:${timestamp}:${rawBody}`))

import { createHmac, timingSafeEqual } from 'node:crypto';

export function sign(secret, rawBody, timestamp = Math.floor(Date.now() / 1000)) {
  const body = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody);
  const digest = createHmac('sha256', secret).update(`v0:${timestamp}:${body}`).digest('hex');
  return { timestamp: String(timestamp), signature: `v0=${digest}` };
}

export function verify(secret, rawBody, timestamp, signature, toleranceSeconds = 300) {
  if (!secret || !timestamp || !signature) return false;
  const ts = Number(timestamp);
  if (!Number.isFinite(ts)) return false;
  const seconds = ts > 1e12 ? ts / 1000 : ts;
  if (Math.abs(Date.now() / 1000 - seconds) > toleranceSeconds) return false;
  const expected = Buffer.from(sign(secret, rawBody, timestamp).signature);
  const actual = Buffer.from(String(signature));
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export function validationResponse(secret, plainToken) {
  return {
    plainToken,
    encryptedToken: createHmac('sha256', secret).update(plainToken).digest('hex'),
  };
}

export function signedHeaders(secret, rawBody) {
  const { timestamp, signature } = sign(secret, rawBody);
  return {
    'content-type': 'application/json',
    'x-zm-request-timestamp': timestamp,
    'x-zm-signature': signature,
  };
}
