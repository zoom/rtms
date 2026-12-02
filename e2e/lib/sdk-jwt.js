// Meeting SDK join signature (HS256 JWT) for the browser bots.
// https://developers.zoom.us/docs/meeting-sdk/auth/

import { createHmac } from 'node:crypto';

function base64url(input) {
  return Buffer.from(input).toString('base64url');
}

// role 0 = attendee (guest join). The SDK requires appKey (>= 5.0) and
// accepts a token lifetime between 30 minutes and 48 hours.
export function meetingSdkSignature({ sdkKey, sdkSecret, meetingNumber, role = 0, ttlSeconds = 7200 }) {
  if (!sdkKey || !sdkSecret) throw new Error('meetingSdkSignature: sdkKey and sdkSecret are required');
  if (meetingNumber === undefined || meetingNumber === null || meetingNumber === '') {
    throw new Error('meetingSdkSignature: meetingNumber is required');
  }
  const ttl = Math.min(Math.max(Number(ttlSeconds) || 7200, 1800), 172800);
  const iat = Math.floor(Date.now() / 1000) - 30; // tolerate small clock skew
  const exp = iat + ttl;

  const header = { alg: 'HS256', typ: 'JWT' };
  const payload = {
    appKey: sdkKey,
    sdkKey,
    mn: String(meetingNumber).replace(/\s+/g, ''),
    role: Number(role),
    iat,
    exp,
    tokenExp: exp,
  };
  const unsigned = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(payload))}`;
  const signature = createHmac('sha256', sdkSecret).update(unsigned).digest('base64url');
  return `${unsigned}.${signature}`;
}
