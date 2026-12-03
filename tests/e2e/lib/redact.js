// Remove secrets from anything the probe prints or writes to test-results/.

const PATTERNS = [
  [/([?&](?:zak|token|tk|signature|access_token)=)[^&\s"']+/gi, '$1[redacted]'],
  [/(Bearer\s+)[A-Za-z0-9._~+/=-]+/g, '$1[redacted]'],
  [/("(?:signature|access_token|zak|start_url|password|encrypted_password|pstn_password|h323_password|secret)"\s*:\s*")[^"]*(")/gi, '$1[redacted]$2'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[redacted-jwt]'],
];

export function redact(value, secrets = []) {
  if (value === null || value === undefined) return value;
  if (typeof value !== 'string') {
    return JSON.parse(redact(JSON.stringify(value), secrets));
  }
  let out = value;
  for (const secret of secrets) {
    if (secret && secret.length >= 6) out = out.split(secret).join('[redacted]');
  }
  for (const [re, rep] of PATTERNS) out = out.replace(re, rep);
  return out;
}
