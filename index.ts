import * as fs from 'fs';
import * as http from 'http';
import * as https from 'https';
import { createHash, createHmac, timingSafeEqual } from 'crypto';
import { createRequire } from 'module';
import { IncomingMessage, Server, ServerResponse } from 'http';

import type {
  JoinParams, SignatureParams, WebhookCallback, RawWebhookCallback,
  VideoParams, AudioParams, DeskshareParams, TranscriptParams
} from "./rtms.d.ts";

const require = createRequire(import.meta.url);
const nativeRtms = require('bindings')('rtms');

let isInitialized = false;
let webhookServer: Server | undefined;

/**
 * Available log levels for the RTMS SDK
 */
export enum LogLevel {
  /** No logging at all (also silences the native core) */
  OFF = -1,
  /** Error messages only */
  ERROR = 0,
  /** Error and warning messages */
  WARN = 1,
  /** Error, warning, and informational messages (default) */
  INFO = 2,
  /** All messages including debug information */
  DEBUG = 3,
  /** All messages including detailed trace information */
  TRACE = 4
}

/**
 * Available log formats for the RTMS SDK
 */
export enum LogFormat {
  /** Human-readable progressive format for console output */
  PROGRESSIVE = 'progressive',
  /** Machine-readable JSON format for log processing */
  JSON = 'json'
}

/**
 * A structured log record, as delivered to a custom {@link LoggerConfig.sink}.
 */
export interface LogRecord {
  /** ISO-8601 UTC timestamp */
  timestamp: string;
  /** Numeric level (see {@link LogLevel}) */
  level: LogLevel;
  /** Lower-case level name: 'error' | 'warn' | 'info' | 'debug' | 'trace' */
  levelName: 'error' | 'warn' | 'info' | 'debug' | 'trace';
  /** Component that produced the record (e.g. 'client', 'webhook', 'events', 'core') */
  component: string;
  /** Log message */
  message: string;
  /** Optional structured details */
  details?: any;
  /** RTMS stream id, for records produced by the native core */
  streamId?: string;
  /** 'js' for wrapper records, 'native' for records from the C++ core */
  source: 'js' | 'native';
}

/**
 * Configuration options for the logger
 */
export interface LoggerConfig {
  /**
   * The minimum log level to display (also applied to the native core).
   * Level names ('off' | 'error' | 'warn' | 'info' | 'debug' | 'trace') are accepted too.
   */
  level: LogLevel | 'off' | 'error' | 'warn' | 'info' | 'debug' | 'trace';
  /** The format for log output */
  format: LogFormat;
  /** Whether logging is enabled */
  enabled: boolean;
  /**
   * Optional custom sink. When set, records are passed to this function instead
   * of being written to the console, so they can be routed to pino, winston,
   * OpenTelemetry, etc. Set to `null` to restore console output.
   *
   * @example
   * ```typescript
   * import pino from 'pino';
   * const log = pino();
   * rtms.configureLogger({
   *   level: rtms.LogLevel.DEBUG,
   *   sink: (r) => log[r.levelName]({ component: r.component, streamId: r.streamId, ...r.details }, r.message),
   * });
   * ```
   */
  sink?: ((record: LogRecord) => void) | null;
}

/**
 * Logger for the RTMS SDK
 * 
 * This namespace provides logging functionality with support for different
 * formats and levels. It can be configured via environment variables or
 * programmatically using the configure function.
 * 
 * Environment variables:
 * - ZM_RTMS_LOG_LEVEL: Set log level (off, error, warn, info, debug, trace)
 * - ZM_RTMS_LOG_FORMAT: Set log format (progressive, json)
 * - ZM_RTMS_LOG_ENABLED: Enable/disable logging (true, false)
 *
 * The level also applies to the native C++ core (event subscriptions, SDK
 * return codes, join/leave lifecycle), whose records are forwarded here.
 */
namespace Logger {
  /** Resolved configuration: the level is always numeric */
  type ResolvedConfig = Omit<LoggerConfig, 'level'> & { level: LogLevel };

  // Default configuration
  let config: ResolvedConfig = {
    level: LogLevel.INFO,
    format: LogFormat.PROGRESSIVE,
    enabled: true,
    sink: null
  };

  const LEVEL_NAMES = ['ERROR', 'WARN', 'INFO', 'DEBUG', 'TRACE'];

  const LEVEL_BY_NAME: Record<string, LogLevel> = {
    off: LogLevel.OFF, none: LogLevel.OFF, error: LogLevel.ERROR, warn: LogLevel.WARN,
    warning: LogLevel.WARN, info: LogLevel.INFO, debug: LogLevel.DEBUG, trace: LogLevel.TRACE,
  };

  /**
   * Accept LogLevel values and level names ('debug', ...), like Python's
   * configure_logger.
   */
  export function parseLevel(value: unknown): LogLevel {
    if (typeof value === 'number' && Number.isFinite(value)) {
      return Math.max(LogLevel.OFF, Math.min(LogLevel.TRACE, Math.trunc(value))) as LogLevel;
    }
    if (typeof value === 'string') {
      return LEVEL_BY_NAME[value.toLowerCase()] ?? LogLevel.INFO;
    }
    return LogLevel.INFO;
  }

  /** Effective level for the native core (-1 = off) */
  export function effectiveLevel(): number {
    return config.enabled ? config.level : LogLevel.OFF;
  }

  /** Push the current level to the native core so both layers filter alike */
  function syncNativeLevel(): void {
    try {
      if (typeof nativeRtms?._setLogLevel === 'function') {
        nativeRtms._setLogLevel(effectiveLevel());
      }
    } catch {
      // Older native module without log plumbing: ignore
    }
  }

  /** Whether a record at this level would be emitted */
  export function isEnabled(level: LogLevel): boolean {
    return config.enabled && level !== LogLevel.OFF && config.level >= level;
  }
  
  /**
   * Initialize logger from environment variables
   */
  export function init(): void {
    // Read from environment variables
    const envLevel = process.env.ZM_RTMS_LOG_LEVEL;
    const envFormat = process.env.ZM_RTMS_LOG_FORMAT;
    const envEnabled = process.env.ZM_RTMS_LOG_ENABLED;
    
    if (envLevel) {
      config.level = parseLevel(envLevel);
    }
    
    if (envFormat) {
      switch (envFormat.toLowerCase()) {
        case 'json': config.format = LogFormat.JSON; break;
        case 'progressive': config.format = LogFormat.PROGRESSIVE; break;
      }
    }
    
    if (envEnabled) {
      config.enabled = envEnabled.toLowerCase() !== 'false';
    }
    syncNativeLevel();
  }
  
  /**
   * Configure logger programmatically
   * 
   * @param options Configuration options to apply
   */
  export function configure(options: Partial<LoggerConfig>): void {
    const { level, ...rest } = options;
    config = { ...config, ...rest };
    if (level !== undefined) config.level = parseLevel(level);
    syncNativeLevel();
  }

  /**
   * Emit a record (shared by the JS helpers below and native core records)
   */
  export function emit(level: LogLevel, component: string, message: string, details?: any,
                       extra?: { timestamp?: string; streamId?: string; source?: 'js' | 'native' }): void {
    if (!isEnabled(level)) return;
    const timestamp = extra?.timestamp ?? new Date().toISOString();
    const sink = config.sink;
    if (sink) {
      try {
        sink({
          timestamp,
          level,
          levelName: LEVEL_NAMES[level].toLowerCase() as LogRecord['levelName'],
          component,
          message,
          details: details || undefined,
          streamId: extra?.streamId || undefined,
          source: extra?.source ?? 'js'
        });
      } catch {
        // A failing custom sink must never break the SDK
      }
      return;
    }
    const line = formatLog(level, component, message, details, timestamp, extra?.streamId);
    switch (level) {
      case LogLevel.ERROR: console.error(line); break;
      case LogLevel.WARN: console.warn(line); break;
      default: console.log(line); break;
    }
  }
  
  /**
   * Format and return log message string
   */
  function formatLog(level: LogLevel, component: string, message: string, details?: any,
                     timestamp: string = new Date().toISOString(), streamId?: string): string {
    const levelNames = LEVEL_NAMES;
    
    if (config.format === LogFormat.JSON) {
      return JSON.stringify({
        timestamp,
        level: levelNames[level].toLowerCase(),
        component,
        message,
        stream_id: streamId || undefined,
        details: details || undefined
      });
    } else {
      // Progressive format. Control characters from untrusted values (e.g.
      // webhook event names) are escaped so they cannot forge log lines.
      const paddedComponent = component.padEnd(8);
      const paddedLevel = levelNames[level].padEnd(5);
      const safeMessage = escapeControlChars(message);
      const prefix = streamId ? `[${streamId}] ` : '';

      return `${paddedComponent} | ${timestamp} | ${paddedLevel} | ${prefix}${safeMessage}`;
    }
  }
  
  /** Log an error message */
  export function error(component: string, message: string, details?: any): void {
    emit(LogLevel.ERROR, component, message, details);
  }

  /** Log a warning message */
  export function warn(component: string, message: string, details?: any): void {
    emit(LogLevel.WARN, component, message, details);
  }

  /** Log an informational message */
  export function info(component: string, message: string, details?: any): void {
    emit(LogLevel.INFO, component, message, details);
  }

  /** Log a debug message */
  export function debug(component: string, message: string, details?: any): void {
    emit(LogLevel.DEBUG, component, message, details);
  }

  /** Log a trace message */
  export function trace(component: string, message: string, details?: any): void {
    emit(LogLevel.TRACE, component, message, details);
  }
}

/**
 * Escape ASCII control characters so untrusted input cannot
 * inject newlines or terminal escapes into progressive-format logs.
 * @private
 */
function escapeControlChars(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]/g, (c) => {
    if (c === '\n') return '\\n';
    if (c === '\r') return '\\r';
    if (c === '\t') return '\\t';
    return '\\x' + c.charCodeAt(0).toString(16).padStart(2, '0');
  });
}

/**
 * Forward records buffered by the native C++ core to the JS Logger.
 * Called after every poll(), after key API calls and on a background timer.
 * @private
 */
function drainNativeLogs(): void {
  if (typeof nativeRtms?._drainLogs !== 'function') return;
  let records: Array<{ timestamp: number; level: number; component: string; message: string; streamId: string }>;
  try {
    records = nativeRtms._drainLogs();
  } catch {
    return;
  }
  for (const r of records) {
    Logger.emit(r.level as LogLevel, r.component, r.message, undefined, {
      timestamp: new Date(r.timestamp).toISOString(),
      streamId: r.streamId,
      source: 'native'
    });
  }
}

// Route native core logs through the JS Logger (instead of stderr) and pick up
// configuration from environment variables.
try {
  if (typeof nativeRtms?._attachLogQueue === 'function') nativeRtms._attachLogQueue();
} catch {
  // Older native module: core logs stay on stderr
}
Logger.init();
// Background drain for records produced outside poll() (unref'd: never keeps
// the process alive on its own).
setInterval(drainNativeLogs, 250).unref();


/**
 * Expose all constant objects from the native module (dictionaries like AudioCodec, VideoResolution)
 * @param nativeModule the rtms .node module
 * @returns all native constant objects ready for export
 */
function exposeNativeConstants(nativeModule: any): Record<string, any> {
  const constants: Record<string, any> = {};

  // Check if the object has properties and isn't a function or primitive
  function isConstantObject(obj: any): boolean {
    return obj !== null &&
           typeof obj === 'object' &&
           !Array.isArray(obj) &&
           Object.keys(obj).length > 0 &&
           Object.values(obj).every(val => typeof val === 'number' || typeof val === 'string');
  }

  // Identify and collect all constant objects
  for (const key in nativeModule) {
    const value = nativeModule[key];
    if (isConstantObject(value)) {
      constants[key] = value;
    }
  }

  return constants;
}

/**
 * Expose individual number constants from the native module
 * @param nativeModule the rtms .node module
 * @returns all native number constants ready for export
 */
function exposeNumberConstants(nativeModule: any): Record<string, number> {
  const numberConstants: Record<string, number> = {};

  // List of known number constants to export
  const knownConstants = [
    // Media types
    'MEDIA_TYPE_AUDIO', 'MEDIA_TYPE_VIDEO', 'MEDIA_TYPE_DESKSHARE',
    'MEDIA_TYPE_TRANSCRIPT', 'MEDIA_TYPE_CHAT', 'MEDIA_TYPE_ALL',
    // Session events
    'SESSION_EVENT_ADD', 'SESSION_EVENT_STOP', 'SESSION_EVENT_PAUSE', 'SESSION_EVENT_RESUME',
    // User events
    'USER_JOIN', 'USER_LEAVE',
    // Event types (for subscribeEvent/onEventEx)
    'EVENT_UNDEFINED', 'EVENT_FIRST_PACKET_TIMESTAMP', 'EVENT_ACTIVE_SPEAKER_CHANGE',
    'EVENT_PARTICIPANT_JOIN', 'EVENT_PARTICIPANT_LEAVE',
    'EVENT_SHARING_START', 'EVENT_SHARING_STOP', 'EVENT_MEDIA_CONNECTION_INTERRUPTED',
    'EVENT_PARTICIPANT_VIDEO_ON', 'EVENT_PARTICIPANT_VIDEO_OFF',
    'EVENT_CONSUMER_ANSWERED', 'EVENT_CONSUMER_END',
    'EVENT_USER_ANSWERED', 'EVENT_USER_END', 'EVENT_USER_HOLD', 'EVENT_USER_UNHOLD',
    'EVENT_CHAT_GROUP_CREATE', 'EVENT_CHAT_GROUP_DELETE', 'EVENT_CHAT_GROUP_MEMBERS_ADD',
    'EVENT_CHAT_GROUP_MEMBERS_DELETE', 'EVENT_CHAT_GROUP_MEMBER_STATUS_UPDATE',
    // SDK status codes
    'RTMS_SDK_OK', 'RTMS_SDK_FAILURE', 'RTMS_SDK_TIMEOUT',
    'RTMS_SDK_NOT_EXIST', 'RTMS_SDK_WRONG_TYPE', 'RTMS_SDK_INVALID_STATUS', 'RTMS_SDK_INVALID_ARGS',
    // Session status
    'SESS_STATUS_ACTIVE', 'SESS_STATUS_PAUSED'
  ];

  for (const name of knownConstants) {
    if (typeof nativeModule[name] === 'number') {
      numberConstants[name] = nativeModule[name];
    }
  }

  return numberConstants;
}

/**
 * Finds a suitable CA certificate file for SSL verification
 * 
 * This function tries to locate a CA certificate file in the following order:
 * 1. User-specified path
 * 2. ZM_RTMS_CA environment variable
 * 3. Common system locations on Linux and macOS
 * 
 * @private
 * @param specifiedPath Optional explicit path to a CA certificate
 * @returns Path to a CA certificate or empty string if none found
 */
function findCACertificate(specifiedPath?: string): string {
  // Use explicit path if provided
  if (specifiedPath && fs.existsSync(specifiedPath)) {
    Logger.debug('rtms', `Using specified CA certificate: ${specifiedPath}`);
    return specifiedPath;
  }
  
  // Check environment variable
  const envPath = process.env['ZM_RTMS_CA'] || '';
  if (envPath && fs.existsSync(envPath)) {
    Logger.debug('rtms', `Using CA certificate from environment variable: ${envPath}`);
    return envPath;
  }
  
  // Try common system certificate locations
  const commonLocations = [
    // Linux locations
    '/etc/ssl/certs/ca-certificates.crt',  // Debian/Ubuntu
    '/etc/pki/tls/certs/ca-bundle.crt',    // Fedora/RHEL
    '/etc/ssl/ca-bundle.pem',              // OpenSUSE
    '/etc/pki/tls/cacert.pem',             // CentOS
    '/etc/ssl/cert.pem',                   // Alpine
    // macOS locations
    '/etc/ssl/cert.pem',                  // macOS
    '/usr/local/etc/openssl/cert.pem',    // Homebrew OpenSSL
    '/opt/homebrew/etc/openssl/cert.pem'  // Apple Silicon Homebrew
  ];
  
  for (const location of commonLocations) {
    if (fs.existsSync(location)) {
      Logger.debug('rtms', `Found system CA certificate: ${location}`);
      return location;
    }
  }
  
  Logger.warn('rtms', 'No CA certificate found, operation may fail');
  return '';  // No CA certificate found
}

/**
 * Ensures the RTMS SDK is initialized
 * 
 * This function handles initializing the RTMS SDK if it hasn't been already.
 * It automatically locates an appropriate CA certificate file for SSL verification.
 * 
 * @private
 * @param caPath Optional explicit path to a CA certificate
 * @param isVerifyCert Whether to verify TLS certificates (1 = verify, 0 = don't verify)
 * @param agent User agent string to send in requests
 * @returns true if initialization succeeded
 * @throws Error if initialization failed
 */
// Signalling protocol V2 (used by SRT and protobuf) identifies events by
// event_code instead of event_type. Meeting event codes with an event_type
// equivalent; other codes have no typed handler.
const EVENT_TYPE_FOR_CODE: Record<number, number> = {
  1: 1,       // FIRST_PACKET_TIMESTAMP
  2: 7,       // MEDIA_CONNECTION_INTERRUPTED
  1000: 2,    // ACTIVE_SPEAKER_CHANGE
  1001: 3,    // PARTICIPANT_JOIN
  1002: 4,    // PARTICIPANT_LEAVE
  1003: 5,    // SHARING_START
  1004: 6,    // SHARING_STOP
  1005: 8,    // PARTICIPANT_VIDEO_ON
  1006: 9,    // PARTICIPANT_VIDEO_OFF
};

// event_code is authoritative when present: with protobuf the SDK also fills
// event_type, with the same (V2) number.
function eventTypeOf(data: any): number | undefined {
  if (typeof data?.event_code === 'number') return EVENT_TYPE_FOR_CODE[data.event_code];
  if (typeof data?.event_type === 'number') return data.event_type;
  return undefined;
}

// On Linux, the RTMS SDK's OpenSSL calls bind to the OpenSSL that Node.js
// provides. With OpenSSL older than 3.5 (Node.js before 22.20.0 / 24.5.0, or a
// Node.js linked to an older system OpenSSL) the SDK crashes the process while
// initializing, so refuse with an error instead.
const MIN_LINUX_OPENSSL = { major: 3, minor: 5 };

function checkLinuxOpenSSL(): void {
  if (process.platform !== 'linux') return;
  const version = process.versions.openssl ?? '';
  const match = /^(\d+)\.(\d+)/.exec(version);
  if (!match) return;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (major > MIN_LINUX_OPENSSL.major || (major === MIN_LINUX_OPENSSL.major && minor >= MIN_LINUX_OPENSSL.minor)) return;
  throw new Error(`The RTMS SDK on Linux requires Node.js 22.20.0+ or 24.5.0+ (OpenSSL ` +
    `${MIN_LINUX_OPENSSL.major}.${MIN_LINUX_OPENSSL.minor} or newer); Node.js ${process.version} uses OpenSSL ${version}`);
}

function ensureInitialized(caPath?: string, isVerifyCert?: number, agent?: string): boolean {
  if (isInitialized) {
    Logger.debug('rtms', 'SDK already initialized');
    return true;
  }
  checkLinuxOpenSSL();
  
  const certPath = findCACertificate(caPath);
  
  try {
    Logger.debug('rtms', `Initializing RTMS SDK with CA certificate: ${certPath || 'none'}`);
    // Handle undefined values by providing defaults
    nativeRtms.Client.initialize(
      certPath, 
      isVerifyCert ?? 1,  // Use nullish coalescing to provide default
      agent ?? undefined
    );
    isInitialized = true;
    Logger.debug('rtms', 'RTMS SDK initialized successfully');
    return true;
  } catch (error: unknown) {
    isInitialized = false;
    if (error instanceof Error) {
      Logger.error('rtms', `Failed to initialize RTMS SDK: ${error.message}`);
      throw new Error(`Failed to initialize RTMS SDK: ${error.message}`);
    } else {
      Logger.error('rtms', 'Failed to initialize RTMS SDK: Unknown error');
      throw new Error("Failed to initialize RTMS SDK: Unknown error");
    }
  }
}

/**
 * Generates an HMAC-SHA256 signature for RTMS authentication
 * 
 * This function creates a signature required for authenticating with Zoom RTMS servers.
 * It uses HMAC-SHA256 with the client secret as the key and a concatenated string of
 * client ID, meeting UUID, and stream ID as the message.
 * 
 * @param params Parameters for signature generation
 * @returns Hex-encoded HMAC-SHA256 signature
 * @throws ReferenceError if client ID or secret is empty
 */
function generateSignature({ client, secret, uuid, streamId }: SignatureParams): string {
  const clientId = process.env['ZM_RTMS_CLIENT'] || client;
  const clientSecret = process.env['ZM_RTMS_SECRET'] || secret;

  if (!clientId) throw new ReferenceError('ZM_RTMS_CLIENT cannot be empty');
  if (!clientSecret) throw new ReferenceError('ZM_RTMS_SECRET cannot be empty');

  Logger.debug('rtms', `Generating signature for client: ${clientId}, uuid: ${uuid}, streamId: ${streamId}`);
  return createHmac('sha256', clientSecret)
    .update(`${clientId},${uuid},${streamId}`)
    .digest('hex');
}

/**
 * Helper type to detect callback type
 */
type WebhookCallbackUnion = WebhookCallback | RawWebhookCallback;

/**
 * Type guard to check if callback is RawWebhookCallback
 * 
 * @private
 */
function isRawWebhookCallback(callback: WebhookCallbackUnion): callback is RawWebhookCallback {
  return callback.length >= 3;
}

/**
 * Options for {@link createWebhookHandler} and {@link onWebhookEvent}
 */
export interface WebhookHandlerOptions {
  /**
   * Webhook **Secret Token** of your Zoom app (Marketplace → your app → Features →
   * Access → Secret Token). Defaults to the `ZM_RTMS_WEBHOOK_SECRET` environment
   * variable. This is NOT the OAuth client secret (`ZM_RTMS_SECRET`).
   */
  secret?: string;
  /**
   * Verify the `x-zm-signature` header before invoking the callback (responds
   * 401 on failure). Defaults to `true` when a secret is available. Without a
   * secret, requests are not verified and a warning is logged.
   */
  verify?: boolean;
  /** Maximum accepted request body in bytes (default 1 MiB). Larger bodies get 413. */
  maxBodySize?: number;
  /**
   * Reject signatures whose `x-zm-request-timestamp` is further than this many
   * seconds from now (replay protection). Default 300. `0` disables the check.
   */
  toleranceSeconds?: number;
}

/**
 * Options for {@link verifyWebhookSignature}
 */
export interface VerifyWebhookSignatureOptions {
  /** Max allowed |now - timestamp| in seconds (default 300, `0` disables) */
  toleranceSeconds?: number;
}

const DEFAULT_WEBHOOK_MAX_BODY = 1024 * 1024;
const DEFAULT_SIGNATURE_TOLERANCE_S = 300;
/** Allowed plainToken characters. Excluding ':' prevents signature forgery via the validation endpoint. */
const PLAIN_TOKEN_PATTERN = /^[A-Za-z0-9._~-]{8,128}$/;

/** @private */
function resolveWebhookSecret(secret?: string): string | undefined {
  return secret || process.env['ZM_RTMS_WEBHOOK_SECRET'] || undefined;
}

/** @private */
function webhookBodyToString(body: string | Buffer | object): string {
  if (typeof body === 'string') return body;
  if (Buffer.isBuffer(body)) return body.toString('utf8');
  // Parsed object: re-serialize as compact JSON.
  return JSON.stringify(body);
}

/**
 * Keep only a short prefix of an HMAC for logs: enough to compare by eye, but
 * a logged full signature would be a valid signature for an attacker-chosen
 * body.
 * @private
 */
function redactSignature(sig?: string): string | undefined {
  return sig ? `${sig.slice(0, 3 + 12)}…` : sig;
}

/** @private */
function secretFingerprint(secret: string): string {
  return createHash('sha256').update(secret).digest('hex').slice(0, 8);
}

interface SignatureCheck {
  valid: boolean;
  reason?: 'missing-headers' | 'stale-timestamp' | 'mismatch';
  expected?: string;
  skewSeconds?: number;
  bodyLength: number;
}

/** @private */
function checkWebhookSignature(bodyText: string, timestamp: string | undefined, signature: string | undefined,
                               secret: string, toleranceSeconds: number): SignatureCheck {
  if (!timestamp || !signature) {
    return { valid: false, reason: 'missing-headers', bodyLength: bodyText.length };
  }
  let skewSeconds: number | undefined;
  const ts = Number(timestamp);
  if (toleranceSeconds > 0) {
    // x-zm-request-timestamp is in seconds; tolerate milliseconds as well.
    const tsSeconds = Number.isFinite(ts) ? (ts > 1e12 ? ts / 1000 : ts) : NaN;
    skewSeconds = Number.isFinite(tsSeconds) ? Math.round(Date.now() / 1000 - tsSeconds) : undefined;
    if (skewSeconds === undefined || Math.abs(skewSeconds) > toleranceSeconds) {
      return { valid: false, reason: 'stale-timestamp', skewSeconds, bodyLength: bodyText.length };
    }
  }
  const expected = 'v0=' + createHmac('sha256', secret).update(`v0:${timestamp}:${bodyText}`).digest('hex');
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(signature, 'utf8');
  const valid = a.length === b.length && timingSafeEqual(a, b);   // length check first: timingSafeEqual throws on mismatch
  return { valid, reason: valid ? undefined : 'mismatch', expected, skewSeconds, bodyLength: bodyText.length };
}

/** @private */
function logSignatureFailure(check: SignatureCheck, bodyText: string, timestamp: string | undefined,
                             signature: string | undefined, secret: string): void {
  if ((process.env['ZM_RTMS_DEBUG_SIGNATURES'] || '').toLowerCase() === 'true') {
    Logger.warn('webhook', `Webhook signature verification failed (${check.reason})`, {
      reason: check.reason,
      received: redactSignature(signature),
      computedPrefix: redactSignature(check.expected),
      prefixesMatch: !!signature && !!check.expected && signature.slice(0, 15) === check.expected.slice(0, 15),
      timestamp,
      now: Math.floor(Date.now() / 1000),
      skewSeconds: check.skewSeconds,
      bodyLength: check.bodyLength,
      bodyHead: bodyText.slice(0, 100),
      bodyTail: bodyText.length > 100 ? bodyText.slice(-100) : undefined,
      secretLength: secret.length,
      secretSha256Prefix: secretFingerprint(secret)
    });
  } else {
    Logger.warn('webhook', `Webhook signature verification failed (${check.reason}); set ZM_RTMS_DEBUG_SIGNATURES=true for details`);
  }
}

/**
 * Verify a Zoom webhook request signature (`x-zm-signature`).
 *
 * Pass the raw request body (string or Buffer) whenever possible; a parsed
 * object is re-serialized with `JSON.stringify`.
 *
 * @param body Raw request body (preferred) or the parsed payload
 * @param timestamp Value of the `x-zm-request-timestamp` header
 * @param signature Value of the `x-zm-signature` header
 * @param secret Webhook Secret Token (defaults to `ZM_RTMS_WEBHOOK_SECRET`)
 * @param options Replay window settings
 * @returns true when the signature is valid (and the timestamp is fresh)
 * @throws Error if no secret is available
 *
 * @example
 * ```typescript
 * app.post('/zoom', express.raw({ type: 'application/json' }), (req, res) => {
 *   if (!rtms.verifyWebhookSignature(req.body, req.get('x-zm-request-timestamp'), req.get('x-zm-signature'))) {
 *     return res.sendStatus(401);
 *   }
 *   // ...
 * });
 * ```
 *
 * @category Common Functions
 */
export function verifyWebhookSignature(body: string | Buffer | object, timestamp: string | undefined,
                                       signature: string | undefined, secret?: string,
                                       options: VerifyWebhookSignatureOptions = {}): boolean {
  const key = resolveWebhookSecret(secret);
  if (!key) {
    throw new Error('Webhook secret is required: pass the Secret Token or set ZM_RTMS_WEBHOOK_SECRET');
  }
  const bodyText = webhookBodyToString(body);
  const check = checkWebhookSignature(bodyText, timestamp, signature, key,
    options.toleranceSeconds ?? DEFAULT_SIGNATURE_TOLERANCE_S);
  if (!check.valid && (process.env['ZM_RTMS_DEBUG_SIGNATURES'] || '').toLowerCase() === 'true') {
    logSignatureFailure(check, bodyText, timestamp, signature, key);
  }
  return check.valid;
}

/**
 * Build the response body for Zoom's `endpoint.url_validation` challenge.
 *
 * Only call this for requests whose signature you have verified.
 *
 * @param plainToken `payload.plainToken` from the validation event
 * @param secret Webhook Secret Token (defaults to `ZM_RTMS_WEBHOOK_SECRET`)
 * @returns `{ plainToken, encryptedToken }` to send back with status 200
 * @throws Error if the secret is missing or the token is malformed
 *
 * @category Common Functions
 */
export function webhookValidationResponse(plainToken: string, secret?: string): { plainToken: string; encryptedToken: string } {
  const key = resolveWebhookSecret(secret);
  if (!key) {
    throw new Error('Webhook secret is required: pass the Secret Token or set ZM_RTMS_WEBHOOK_SECRET');
  }
  if (typeof plainToken !== 'string' || !PLAIN_TOKEN_PATTERN.test(plainToken)) {
    throw new Error('Invalid plainToken');
  }
  return { plainToken, encryptedToken: createHmac('sha256', key).update(plainToken).digest('hex') };
}

/** @private */
function requestPathname(url: string | undefined): string {
  if (!url) return '';
  const q = url.indexOf('?');
  return q >= 0 ? url.slice(0, q) : url;
}

/**
 * Creates a request handler for webhook events that can be mounted on existing HTTP servers
 *
 * This function returns a Node.js request handler compatible with Express, Fastify,
 * and other HTTP frameworks. It allows you to integrate Zoom webhook handling with
 * your existing application routes on a shared port.
 *
 * The handler accepts POST requests to the specified path, parses JSON
 * payloads, and invokes your callback with the webhook data. GET/HEAD on the
 * path return `200 {"status":"ok"}` for load-balancer and Kubernetes health
 * checks.
 *
 * When a webhook secret is configured (`options.secret` or
 * `ZM_RTMS_WEBHOOK_SECRET`), the handler also verifies `x-zm-signature`
 * (401 on failure) and answers Zoom's `endpoint.url_validation` challenge
 * automatically.
 *
 * @param callback Function to call when webhook events are received
 * @param path The URL path to listen on (e.g., '/zoom/webhook')
 * @param options Signature verification and request limits
 * @returns A request handler function compatible with http.Server
 *
 * @example
 * ```typescript
 * import express from 'express';
 * import rtms from '@zoom/rtms';
 *
 * const app = express();
 *
 * // Your application routes
 * app.get('/health', (req, res) => res.json({ status: 'ok' }));
 *
 * // Mount Zoom webhook handler on the same server
 * const webhookHandler = rtms.createWebhookHandler(
 *   (payload) => {
 *     console.log(`Received: ${payload.event}`);
 *   },
 *   '/zoom/webhook',
 *   { secret: process.env.ZM_RTMS_WEBHOOK_SECRET }
 * );
 *
 * // Use the handler directly with Express
 * app.post('/zoom/webhook', webhookHandler);
 *
 * // Single port for all routes
 * app.listen(8080);
 * ```
 *
 * @category Common Functions
 */
export function createWebhookHandler(callback: WebhookCallbackUnion, path: string, options: WebhookHandlerOptions = {}) {
  const secret = resolveWebhookSecret(options.secret);
  const verify = options.verify ?? !!secret;
  const maxBodySize = options.maxBodySize ?? DEFAULT_WEBHOOK_MAX_BODY;
  const toleranceSeconds = options.toleranceSeconds ?? DEFAULT_SIGNATURE_TOLERANCE_S;

  if (verify && !secret) {
    throw new Error('Webhook signature verification requires a secret: pass options.secret or set ZM_RTMS_WEBHOOK_SECRET');
  }
  if (!verify) {
    Logger.warn('webhook', 'Webhook signature verification is DISABLED: anyone who can reach this endpoint can send ' +
      'forged events. Set ZM_RTMS_WEBHOOK_SECRET to your Zoom app Secret Token.');
  }

  return (req: IncomingMessage, res: ServerResponse) => {
    const headers = { 'Content-Type': 'application/json' };
    const pathMatches = requestPathname(req.url) === path || requestPathname((req as any).originalUrl) === path;

    if (!pathMatches) {
      Logger.debug('webhook', `Rejected request: ${req.method} ${req.url} (expected: POST ${path})`);
      res.writeHead(404, headers);
      res.end(JSON.stringify({ error: 'Not Found' }));
      return;
    }

    // Health checks (ALB, Kubernetes, GCP) probe the webhook path with GET/HEAD
    if (req.method === 'GET' || req.method === 'HEAD') {
      res.writeHead(200, headers);
      res.end(req.method === 'HEAD' ? undefined : JSON.stringify({ status: 'ok' }));
      return;
    }

    if (req.method !== 'POST') {
      res.writeHead(405, { ...headers, Allow: 'GET, HEAD, POST' });
      res.end(JSON.stringify({ error: 'Method Not Allowed' }));
      return;
    }

    const processPayload = (body: string) => {
      let payload: any;
      try {
        Logger.debug('webhook', `Received webhook request: ${req.url}`);
        payload = JSON.parse(body);
      } catch (e) {
        Logger.error('webhook', `Error parsing webhook JSON: ${e instanceof Error ? e.message : 'Unknown error'}`);
        res.writeHead(400, headers);
        res.end(JSON.stringify({ error: 'Invalid JSON received' }));
        return;
      }

      if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
        res.writeHead(400, headers);
        res.end(JSON.stringify({ error: 'Invalid webhook payload: expected a JSON object' }));
        return;
      }

      // Validate required webhook fields
      if (!payload.event || typeof payload.event !== 'string') {
        Logger.warn('webhook', 'Received webhook payload missing required "event" field');
        res.writeHead(400, headers);
        res.end(JSON.stringify({ error: 'Invalid webhook payload: missing required "event" field' }));
        return;
      }

      if (verify && secret) {
        const timestamp = req.headers['x-zm-request-timestamp'] as string | undefined;
        const signature = req.headers['x-zm-signature'] as string | undefined;
        const check = checkWebhookSignature(body, timestamp, signature, secret, toleranceSeconds);
        if (!check.valid) {
          logSignatureFailure(check, body, timestamp, signature, secret);
          res.writeHead(401, headers);
          res.end(JSON.stringify({ error: 'Unauthorized' }));
          return;
        }
      }

      // Answer Zoom's URL validation challenge, but only for verified requests:
      // hashing an unverified plainToken with the secret is a signing oracle.
      // With verify disabled the event reaches the callback.
      if (payload.event === 'endpoint.url_validation' && verify && secret) {
        try {
          const response = webhookValidationResponse(payload.payload?.plainToken, secret);
          Logger.info('webhook', 'Answered endpoint.url_validation challenge');
          res.writeHead(200, headers);
          res.end(JSON.stringify(response));
        } catch (e) {
          Logger.warn('webhook', `Rejected endpoint.url_validation: ${e instanceof Error ? e.message : 'invalid request'}`);
          res.writeHead(400, headers);
          res.end(JSON.stringify({ error: 'Invalid validation request' }));
        }
        return;
      }

      // Log the webhook event
      Logger.info('webhook', `Received event: ${payload.event || 'unknown'}`, {
        eventType: payload.event,
        payloadSize: body.length
      });

      // Check if this is a raw webhook callback
      const isRawCallback = isRawWebhookCallback(callback);

      if (isRawCallback) {
        // For raw callbacks, pass req and res objects
        process.nextTick(() => {
          try {
            (callback as RawWebhookCallback)(payload, req, res);
          } catch (err) {
            Logger.error('webhook', `Error in webhook callback: ${err instanceof Error ? err.message : 'Unknown error'}`);
            // Send error response if not already sent
            if (!res.headersSent) {
              res.writeHead(500, headers);
              res.end(JSON.stringify({ error: 'Internal Server Error' }));
            }
          }
        });
      } else {
        // For basic callbacks, only pass payload and auto-respond
        process.nextTick(() => {
          try {
            (callback as WebhookCallback)(payload);
          } catch (err) {
            Logger.error('webhook', `Error in webhook callback: ${err instanceof Error ? err.message : 'Unknown error'}`);
          }
        });

        res.writeHead(200, headers);
        res.end(JSON.stringify({ status: 'ok' }));
      }
    };

    // Body already read by middleware (express.json(), express.raw(), ...).
    // Prefer the raw bytes when a verify hook captured them: HMAC must be
    // computed over exactly what Zoom sent.
    const anyReq = req as any;
    if (anyReq.rawBody !== undefined || anyReq.body !== undefined) {
      const source = anyReq.rawBody !== undefined ? anyReq.rawBody : anyReq.body;
      processPayload(webhookBodyToString(source));
      return;
    }

    // Read the body ourselves as Buffers (multi-byte UTF-8 characters can be
    // split across chunks) with a size cap.
    const chunks: Buffer[] = [];
    const DRAIN_CAP = 64 * 1024;   // same as the Python server's _discard_body
    let received = 0;
    let drained = 0;
    let aborted = false;
    // Reply 413 but keep reading (and discarding) a bounded amount: closing
    // with unread request bytes makes the kernel send a reset and the client
    // never sees the status code.
    const reject413 = () => {
      aborted = true;
      chunks.length = 0;
      Logger.warn('webhook', `Rejected webhook body larger than ${maxBodySize} bytes`);
      res.writeHead(413, { ...headers, Connection: 'close' });
      res.end(JSON.stringify({ error: 'Payload Too Large' }));
      const timer = setTimeout(() => req.destroy(), 1000);
      timer.unref();
      req.once('end', () => clearTimeout(timer));
      req.once('close', () => clearTimeout(timer));
    };
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > maxBodySize) reject413();
    req.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (aborted) {
        drained += buf.length;
        if (drained > DRAIN_CAP) req.destroy();
        return;
      }
      received += buf.length;
      if (received > maxBodySize) {
        reject413();
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (!aborted) processPayload(Buffer.concat(chunks).toString('utf8'));
    });
  };
}

/**
 * Sets up a webhook server to receive events from Zoom
 * 
 * This function creates an HTTP or HTTPS server that listens for webhook events from Zoom.
 * When a webhook event is received, it parses the JSON payload and passes it to
 * the provided callback function.
 * 
 * For secure HTTPS connections, provide the following environment variables:
 * - ZM_RTMS_CERT: Path to SSL certificate file
 * - ZM_RTMS_KEY: Path to SSL certificate key file
 * - ZM_RTMS_CA_WEBHOOK: (Optional) Path to CA certificate for client verification
 *
 * Set ZM_RTMS_WEBHOOK_SECRET (your Zoom app's Secret Token) to verify
 * `x-zm-signature` on every request and answer `endpoint.url_validation`.
 * 
 * @param callback Function to call when webhook events are received
 * @param options Signature verification and request limits (see {@link WebhookHandlerOptions})
 * 
 */
export function onWebhookEvent(callback: WebhookCallback | RawWebhookCallback, options: WebhookHandlerOptions = {}): void {
  if (webhookServer?.listening) {
    Logger.warn('webhook', 'Webhook server is already running');
    return;
  }

  const port = parseInt(process.env['ZM_RTMS_PORT'] || '8080');
  const path = process.env['ZM_RTMS_PATH'] || '/';
  
  // Check for TLS certificate configuration
  const certPath = process.env['ZM_RTMS_CERT'] || '';
  const keyPath = process.env['ZM_RTMS_KEY'] || '';
  const caPath = process.env['ZM_RTMS_CA_WEBHOOK'] || '';
  
  // Validate that both cert and key exist if either is provided
  const hasCert = certPath && fs.existsSync(certPath);
  const hasKey = keyPath && fs.existsSync(keyPath);
  
  if ((hasCert && !hasKey) || (!hasCert && hasKey)) {
    Logger.error('webhook', 'Both certificate and key must be provided for HTTPS', {
      certExists: hasCert,
      keyExists: hasKey
    });
    throw new Error('Both certificate and key must be provided for HTTPS');
  }
  
  const useSecureServer = hasCert && hasKey;
  
  // Create the request handler (works with both WebhookCallback and RawWebhookCallback)
  const requestHandler = createWebhookHandler(callback as WebhookCallbackUnion, path, options);
  
  if (useSecureServer) {
    // Set up HTTPS server with the provided certificates
    Logger.debug('webhook', 'Creating secure HTTPS webhook server', {
      port,
      path,
      cert: certPath,
      clientVerification: !!caPath
    });
    
    try {
      const options: https.ServerOptions = {
        cert: fs.readFileSync(certPath),
        key: fs.readFileSync(keyPath)
      };
      
      // Optional: Add CA certificate for client verification if provided
      if (caPath && fs.existsSync(caPath)) {
        options.ca = fs.readFileSync(caPath);
        options.requestCert = true;
        options.rejectUnauthorized = true;
        Logger.debug('webhook', `Using CA certificate for client verification: ${caPath}`);
      }
      
      webhookServer = https.createServer(options, requestHandler);
    } catch (error) {
      Logger.error('webhook', `Failed to create HTTPS server: ${error instanceof Error ? error.message : 'Unknown error'}`);
      throw error;
    }
  } else {
    // Fall back to regular HTTP server
    Logger.debug('webhook', 'Creating standard HTTP webhook server', { port, path });
    webhookServer = http.createServer(requestHandler);
  }

  webhookServer.on('error', (err) => {
    Logger.error('webhook', `Server error: ${err.message}`);
  });

  webhookServer.listen(port, () => {
    const protocol = useSecureServer ? 'https' : 'http';
    Logger.info('webhook', `Listening for webhook events at ${protocol}://localhost:${port}${path}`);
  });
}

/**
 * Validates audio parameters and throws helpful errors
 * 
 * @private
 * @param params Audio parameters to validate
 */
function validateAudioParams(params: AudioParams): void {
  // Validate contentType
  if (params.contentType !== undefined) {
    const validValues = Object.values(nativeRtms.AudioContentType || {});
    if (!validValues.includes(params.contentType)) {
      throw new Error(
        `Invalid audio contentType: ${params.contentType}. ` +
        `Use rtms.AudioContentType constants (e.g., rtms.AudioContentType.RAW_AUDIO)`
      );
    }
  }
  
  // Validate codec
  if (params.codec !== undefined) {
    const validValues = Object.values(nativeRtms.AudioCodec || {});
    if (!validValues.includes(params.codec)) {
      throw new Error(
        `Invalid audio codec: ${params.codec}. ` +
        `Use rtms.AudioCodec constants (e.g., rtms.AudioCodec.OPUS)`
      );
    }
  }
  
  // Validate sampleRate
  if (params.sampleRate !== undefined) {
    const validValues = Object.values(nativeRtms.AudioSampleRate || {});
    if (!validValues.includes(params.sampleRate)) {
      throw new Error(
        `Invalid audio sampleRate: ${params.sampleRate}. ` +
        `Use rtms.AudioSampleRate constants (e.g., rtms.AudioSampleRate.SR_48K)`
      );
    }
  }
  
  // Validate channel
  if (params.channel !== undefined) {
    const validValues = Object.values(nativeRtms.AudioChannel || {});
    if (!validValues.includes(params.channel)) {
      throw new Error(
        `Invalid audio channel: ${params.channel}. ` +
        `Use rtms.AudioChannel constants (e.g., rtms.AudioChannel.STEREO)`
      );
    }
  }
  
  // Validate dataOpt
  if (params.dataOpt !== undefined) {
    const validValues = Object.values(nativeRtms.AudioDataOption || {});
    if (!validValues.includes(params.dataOpt)) {
      throw new Error(
        `Invalid audio dataOpt: ${params.dataOpt}. ` +
        `Use rtms.AudioDataOption constants (e.g., rtms.AudioDataOption.AUDIO_MIXED_STREAM)`
      );
    }
  }
  
  // Validate numeric ranges
  if (params.duration !== undefined && (params.duration < 0 || params.duration > 10000)) {
    Logger.warn(
      'validation',
      `Audio duration ${params.duration}ms is outside typical range (0-10000ms)`
    );
  }
  
  if (params.frameSize !== undefined && (params.frameSize < 0 || params.frameSize > 100000)) {
    Logger.warn(
      'validation',
      `Audio frameSize ${params.frameSize} is outside typical range (0-100000)`
    );
  }
}

/**
 * Validates video parameters and throws helpful errors
 * 
 * @private
 * @param params Video parameters to validate
 */
function validateVideoParams(params: VideoParams): void {
  // Validate contentType
  if (params.contentType !== undefined) {
    const validValues = Object.values(nativeRtms.VideoContentType || {});
    if (!validValues.includes(params.contentType)) {
      throw new Error(
        `Invalid video contentType: ${params.contentType}. ` +
        `Use rtms.VideoContentType constants (e.g., rtms.VideoContentType.RAW_VIDEO)`
      );
    }
  }
  
  // Validate codec
  if (params.codec !== undefined) {
    const validValues = Object.values(nativeRtms.VideoCodec || {});
    if (!validValues.includes(params.codec)) {
      throw new Error(
        `Invalid video codec: ${params.codec}. ` +
        `Use rtms.VideoCodec constants (e.g., rtms.VideoCodec.H264)`
      );
    }
  }
  
  // Validate resolution
  if (params.resolution !== undefined) {
    const validValues = Object.values(nativeRtms.VideoResolution || {});
    if (!validValues.includes(params.resolution)) {
      throw new Error(
        `Invalid video resolution: ${params.resolution}. ` +
        `Use rtms.VideoResolution constants (e.g., rtms.VideoResolution.HD)`
      );
    }
  }
  
  // Validate dataOpt
  if (params.dataOpt !== undefined) {
    const validValues = Object.values(nativeRtms.VideoDataOption || {});
    if (!validValues.includes(params.dataOpt)) {
      throw new Error(
        `Invalid video dataOpt: ${params.dataOpt}. ` +
        `Use rtms.VideoDataOption constants (e.g., rtms.VideoDataOption.VIDEO_SINGLE_ACTIVE_STREAM)`
      );
    }
  }
  
  // Validate numeric ranges
  if (params.fps !== undefined && (params.fps < 1 || params.fps > 120)) {
    Logger.warn(
      'validation',
      `Video fps ${params.fps} is outside typical range (1-120)`
    );
  }
}

/**
 * Validates deskshare parameters and throws helpful errors
 * 
 * @private
 * @param params Deskshare parameters to validate
 */
function validateDeskshareParams(params: DeskshareParams): void {
  // Validate contentType
  if (params.contentType !== undefined) {
    const validValues = Object.values(nativeRtms.VideoContentType || {});
    if (!validValues.includes(params.contentType)) {
      throw new Error(
        `Invalid deskshare contentType: ${params.contentType}. ` +
        `Use rtms.VideoContentType constants (e.g., rtms.VideoContentType.RAW_VIDEO)`
      );
    }
  }
  
  // Validate codec
  if (params.codec !== undefined) {
    const validValues = Object.values(nativeRtms.VideoCodec || {});
    if (!validValues.includes(params.codec)) {
      throw new Error(
        `Invalid deskshare codec: ${params.codec}. ` +
        `Use rtms.VideoCodec constants (e.g., rtms.VideoCodec.H264)`
      );
    }
  }
  
  // Validate resolution
  if (params.resolution !== undefined) {
    const validValues = Object.values(nativeRtms.VideoResolution || {});
    if (!validValues.includes(params.resolution)) {
      throw new Error(
        `Invalid deskshare resolution: ${params.resolution}. ` +
        `Use rtms.VideoResolution constants (e.g., rtms.VideoResolution.HD)`
      );
    }
  }
  
  // Validate numeric ranges
  if (params.fps !== undefined && (params.fps < 1 || params.fps > 120)) {
    Logger.warn(
      'validation',
      `Deskshare fps ${params.fps} is outside typical range (1-120)`
    );
  }
}

/**
 * Generic function to set media parameters with consistent logging
 * 
 * @param context Context identifier for logging (client/global)
 * @param operation Function name for parameter setting 
 * @param type Parameter type (audio/video/deskshare)
 * @param params Parameter object to pass to the operation
 * @param operation Function to call with the parameters
 * @returns Result of the operation
 */
function setParameters<T>(
  context: string,
  type: string, 
  params: T, 
  operation: (params: T) => boolean
): boolean {
  Logger.debug(context, `Setting ${type} parameters: ${JSON.stringify(params)}`);
  
  // Validate parameters based on type
  try {
    if (type === 'audio' && 'codec' in (params as any)) {
      validateAudioParams(params as unknown as AudioParams);
    } else if (type === 'video' && 'codec' in (params as any)) {
      validateVideoParams(params as unknown as VideoParams);
    } else if (type === 'deskshare' && 'codec' in (params as any)) {
      validateDeskshareParams(params as unknown as DeskshareParams);
    }
  } catch (validationError) {
    Logger.error(context, `Parameter validation failed: ${validationError instanceof Error ? validationError.message : 'Unknown error'}`);
    throw validationError;
  }
  
  try {
    const result = operation(params);
    if (result) {
      Logger.debug(context, `${type} parameters set successfully`);
    } else {
      Logger.warn(context, `Setting ${type} parameters returned false`);
    }
    return result;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    Logger.error(context, `Error setting ${type} parameters: ${errorMessage}`);
    throw error;
  }
}

/**
 * Client class for connecting to Zoom RTMS streams
 * 
 * This class provides an object-oriented interface for connecting to and
 * processing Zoom RTMS streams. Use this approach when you need to connect
 * to multiple meetings simultaneously.
 * 
 */
/**
 * Options for the {@link Client} constructor
 */
export interface ClientOptions {
  /**
   * Interval in milliseconds between native poll() calls once joined.
   * Defaults to 10ms. `0` polls on every event-loop tick.
   */
  pollInterval?: number;
}

/** Default poll interval (ms). */
const DEFAULT_POLL_INTERVAL_MS = 10;

/**
 * Hosts RTMS media servers are expected on. Used for a warn-only sanity check
 * of `server_urls` (a forged webhook could otherwise point the SDK anywhere).
 * @private
 */
const ZOOM_MEDIA_HOST_SUFFIXES = ['.zoom.us', '.zoomgov.com'];

/**
 * Validate join() identifiers: non-empty strings without control characters.
 * @private
 */
function validateJoinIdentifier(name: string, value: unknown): void {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${name} must be a non-empty string`);
  }
  if (value.length > 1024) {
    throw new TypeError(`${name} is too long (${value.length} characters)`);
  }
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    throw new TypeError(`${name} contains control characters`);
  }
}

/**
 * Warn (do not fail) when server_urls does not look like a Zoom media server.
 * Set ZM_RTMS_ALLOW_ANY_SERVER_URL=true to silence (proxies, test servers).
 * @private
 */
function checkServerUrls(serverUrls: string): void {
  if ((process.env['ZM_RTMS_ALLOW_ANY_SERVER_URL'] || '').toLowerCase() === 'true') return;
  for (const raw of serverUrls.split(',').map((u) => u.trim()).filter(Boolean)) {
    try {
      const url = new URL(raw);
      const host = url.hostname.toLowerCase();
      const zoomHost = ZOOM_MEDIA_HOST_SUFFIXES.some((suffix) => host === suffix.slice(1) || host.endsWith(suffix));
      if (url.protocol !== 'wss:' || !zoomHost) {
        Logger.warn('client', `server_urls entry "${raw}" is not a wss:// Zoom media server (*.zoom.us / *.zoomgov.com). ` +
          'Verify webhook signatures so forged events cannot redirect the SDK. Set ZM_RTMS_ALLOW_ANY_SERVER_URL=true to silence.');
      }
    } catch {
      Logger.warn('client', `server_urls entry "${raw}" is not a valid URL`);
    }
  }
}

class Client extends nativeRtms.Client {
  private pollingInterval: NodeJS.Timeout | null = null;
  private pollRate: number = DEFAULT_POLL_INTERVAL_MS;
  private userLeaveCallback: ((reason: number) => void) | null = null;
  private leaveHandlerRegistered: boolean = false;
  private participantEventCallback: ((event: 'join' | 'leave', timestamp: number, participants: Array<{ userId: number; userName?: string }>) => void) | null = null;
  private activeSpeakerEventCallback: ((timestamp: number, userId: number, userName: string) => void) | null = null;
  private sharingEventCallback: ((event: 'start' | 'stop', timestamp: number, userId?: number, userName?: string) => void) | null = null;
  private rawEventCallback: ((eventData: string) => void) | null = null;
  private mediaConnectionInterruptedCallback: ((timestamp: number) => void) | null = null;
  private eventHandlerRegistered: boolean = false;

  /**
   * @param options Optional client settings (e.g. `{ pollInterval: 10 }`)
   */
  constructor(options: ClientOptions = {}) {
    super();
    if (options.pollInterval !== undefined) {
      this.pollRate = Client.normalizePollInterval(options.pollInterval);
    }
  }

  /** @private */
  private static normalizePollInterval(value: unknown): number {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new TypeError(`pollInterval must be a non-negative number of milliseconds (got ${String(value)})`);
    }
    return value;
  }

  /**
   * Uninitialize the RTMS SDK. A later join() re-initializes it.
   */
  static uninitialize(): boolean {
    const result = super.uninitialize();
    isInitialized = false;
    drainNativeLogs();
    return result;
  }

  /**
   * Route the SDK's leave notification through the wrapper so polling stops
   * when the session ends server-side (meeting ended, stream stopped, ...),
   * after the user's onLeave callback has run.
   * @private
   */
  private ensureLeaveHandler(): void {
    if (this.leaveHandlerRegistered) return;
    this.leaveHandlerRegistered = true;
    // Weak: the native layer holds this callback strongly, and a strong
    // capture of `this` would keep a finished client alive.
    const ref = new WeakRef(this);
    super.onLeave((reason: number) => {
      const self = ref.deref();
      if (!self) return;
      try {
        if (self.userLeaveCallback) self.userLeaveCallback(reason);
      } catch (err) {
        Logger.error('client', `Error in onLeave callback: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        Logger.debug('client', `Session ended (reason ${reason}); stopping polling`);
        self.stopPolling();
      }
    });
  }

  /**
   * Register a callback for when the client leaves the session.
   * Polling stops automatically after the callback returns.
   */
  onLeave(callback: (reason: number) => void): boolean {
    this.userLeaveCallback = callback;
    this.ensureLeaveHandler();
    return true;
  }

  /**
   * Internal event dispatcher that routes events to typed callbacks
   * @private
   */
  private setupEventHandler(): void {
    if (this.eventHandlerRegistered) return;
    this.eventHandlerRegistered = true;

    super.onEventEx((eventData: string) => {
      // Call raw callback if set
      if (this.rawEventCallback) {
        this.rawEventCallback(eventData);
      }

      // Parse and dispatch to typed callbacks
      try {
        const data = JSON.parse(eventData);
        const eventType = eventTypeOf(data);
        Logger.trace('events', `dispatch event_type=${eventType}`, { raw: eventData });

        switch (eventType) {
          case nativeRtms.EVENT_PARTICIPANT_JOIN:
            if (this.participantEventCallback) {
              const participants = (data.participants || []).map((p: any) => ({
                userId: p.user_id,
                userName: p.user_name
              }));
              this.participantEventCallback('join', data.timestamp || 0, participants);
            }
            break;

          case nativeRtms.EVENT_PARTICIPANT_LEAVE:
            if (this.participantEventCallback) {
              const participants = (data.participants || []).map((p: any) => ({
                userId: p.user_id,
                userName: p.user_name
              }));
              this.participantEventCallback('leave', data.timestamp || 0, participants);
            }
            break;

          case nativeRtms.EVENT_ACTIVE_SPEAKER_CHANGE:
            if (this.activeSpeakerEventCallback) {
              this.activeSpeakerEventCallback(
                data.timestamp || 0,
                data.user_id || 0,
                data.user_name || ''
              );
            }
            break;

          case nativeRtms.EVENT_SHARING_START:
            if (this.sharingEventCallback) {
              this.sharingEventCallback(
                'start',
                data.timestamp || 0,
                data.user_id,
                data.user_name
              );
            }
            break;

          case nativeRtms.EVENT_SHARING_STOP:
            if (this.sharingEventCallback) {
              this.sharingEventCallback(
                'stop',
                data.timestamp || 0
              );
            }
            break;

          case nativeRtms.EVENT_MEDIA_CONNECTION_INTERRUPTED:
            if (this.mediaConnectionInterruptedCallback) {
              this.mediaConnectionInterruptedCallback(data.timestamp || 0);
            }
            break;

          default:
            Logger.trace('events', `event_type=${eventType} has no typed handler (use onEventEx for raw events)`);
            break;
        }
      } catch (e) {
        Logger.error('client', `Failed to parse event: ${e}`);
      }
    });
  }
  
  /**
   * Join a Zoom RTMS session
   * 
   * This method establishes a connection to a Zoom RTMS stream.
   * It automatically handles initialization, signature generation,
   * and starts background polling for events.
   * 
   * Accepts either a JoinParams object or positional arguments:
   * join(meetingUuid, rtmsStreamId, signature, serverUrls, timeout?).
   *
   * @param options Object containing join parameters (or the meeting UUID)
   * @returns true if the join operation succeeds
   */
  join(options: JoinParams): boolean;
  join(meetingUuid: string, rtmsStreamId: string, signature: string, serverUrls: string, timeout?: number): boolean;
  join(optionsOrUuid: JoinParams | string, rtmsStreamId?: string, signature?: string,
       serverUrls?: string, timeout?: number): boolean {
    const options: JoinParams = typeof optionsOrUuid === 'string'
      ? {
          meeting_uuid: optionsOrUuid,
          rtms_stream_id: rtmsStreamId as string,
          server_urls: serverUrls as string,
          signature,
          ...(timeout !== undefined ? { timeout } : {}),
        }
      : optionsOrUuid;
    let ret = false;
    const caPath = options.ca || process.env['ZM_RTMS_CA'];
    const isVerifyCert = options.is_verify_cert !== undefined ? options.is_verify_cert : 1;
    const agent = options.agent;
    ret = ensureInitialized(caPath, isVerifyCert, agent);

    const {
      meeting_uuid,
      webinar_uuid,
      session_id,
      engagement_id,
      rtms_stream_id,
      server_urls,
      signature: providedSignature,
      client = process.env['ZM_RTMS_CLIENT'] || "",
      secret = process.env['ZM_RTMS_SECRET'] || "",
      timeout: providedTimeout = -1,
      pollInterval
    } = options;

    // Use meeting_uuid for Meeting SDK, webinar_uuid for Webinar,
    // session_id for Video SDK, engagement_id for ZCC
    const instance_id = meeting_uuid || webinar_uuid || session_id || engagement_id;

    if (pollInterval !== undefined) {
      this.pollRate = Client.normalizePollInterval(pollInterval);
    }

    const sessionType = meeting_uuid ? 'meeting' : webinar_uuid ? 'webinar' : engagement_id ? 'engagement' : 'session';
    Logger.info('client', `Joining ${sessionType}: ${instance_id}`, {
      streamId: rtms_stream_id,
      serverUrls: server_urls,
      timeout: providedTimeout,
      pollInterval: this.pollRate
    });

    if (!instance_id) {
      throw new Error('Either meeting_uuid, webinar_uuid, session_id, or engagement_id must be provided');
    }
    validateJoinIdentifier('meeting_uuid/webinar_uuid/session_id/engagement_id', instance_id);
    validateJoinIdentifier('rtms_stream_id', rtms_stream_id);
    validateJoinIdentifier('server_urls', server_urls);
    checkServerUrls(server_urls);

    const finalSignature = providedSignature || generateSignature({
      client,
      secret,
      uuid: instance_id,
      streamId: rtms_stream_id
    });

    try {
      ret = super.join(instance_id, rtms_stream_id, finalSignature, server_urls, providedTimeout);

      if (ret) {
        Logger.info('client', `Successfully joined: ${instance_id}`);
      } else {
        Logger.error('client', `Failed to join: ${instance_id}`);
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      Logger.error('client', `Error joining: ${errorMessage}`, { instance_id });
      drainNativeLogs();
      throw error;
    }
    drainNativeLogs();

    if (ret) {
      this.ensureLeaveHandler();
      this.startPolling();
    }


    return ret;
  }

  /**
   * Sets audio parameters for the client
   */
  setAudioParams(params: AudioParams): boolean {
    return setParameters<AudioParams>(
      'client',
      'audio',
      params,
      (p) => super.setAudioParams(p)
    );
  }

  /**
   * Sets video parameters for the client
   */
  setVideoParams(params: VideoParams): boolean {
    return setParameters<VideoParams>(
      'client',
      'video',
      params,
      (p) => super.setVideoParams(p)
    );
  }

  /**
   * Sets deskshare parameters for the client
   */
  setDeskshareParams(params: DeskshareParams): boolean {
    return setParameters<DeskshareParams>(
      'client',
      'deskshare',
      params,
      (p) => super.setDeskshareParams(p)
    );
  }

  /**
   * Sets transcript parameters for the client
   */
  setTranscriptParams(params: TranscriptParams): boolean {
    return setParameters<TranscriptParams>(
      'client',
      'transcript',
      params,
      (p) => super.setTranscriptParams(p)
    );
  }

  setProxy(proxy_type: string, proxy_url: string): boolean {
    return super.setProxy(proxy_type, proxy_url);
  }

  /**
   * Select the media transport. Must be called before join().
   *
   * On platforms where `rtms.SdkFeatures.SRT` is 0, `TransportProtocol.SRT` throws
   * "not supported by the RTMS SDK on this platform". SRT cannot be combined
   * with setProxy().
   */
  setTransportProtocol(protocol: number): boolean {
    Logger.debug('client', `Setting transport protocol: ${protocol}`);
    try {
      return super.setTransportProtocol(protocol);
    } finally {
      drainNativeLogs();
    }
  }

  /**
   * Select the SDK <-> server message format (`MessageFormat.JSON` default,
   * or `MessageFormat.PROTOBUF`). Must be called before join().
   */
  setMessageFormat(format: number): boolean {
    Logger.debug('client', `Setting message format: ${format}`);
    try {
      return super.setMessageFormat(format);
    } finally {
      drainNativeLogs();
    }
  }

  /**
   * Enable or disable application-layer encryption of media payloads
   * (off by default). Transparent to the application. Must be called before join().
   */
  setApplicationLayerEncryption(enable: boolean): boolean {
    Logger.debug('client', `Setting application-layer encryption: ${enable}`);
    return super.setApplicationLayerEncryption(enable);
  }

  setJsonMode(enable: boolean): boolean {
    Logger.debug('client', `Setting JSON mode: ${enable}`);
    try {
      return super.setJsonMode(enable);
    } finally {
      drainNativeLogs();
    }
  }

  /**
   * Register a callback for meeting chat messages.
   *
   * Returns false (and logs a warning) when the RTMS SDK on this platform does
   * not deliver chat; the callback is stored but never fires.
   */
  onChatData(callback: (buffer: Buffer, size: number, timestamp: number, metadata: any) => void): boolean {
    const supported = super.onChatData(callback);
    drainNativeLogs();
    return supported;
  }

  onAudioDataJson(callback: (buffer: Buffer, timestamp: number, json: string) => void): boolean {
    const supported = super.onAudioDataJson(callback);
    drainNativeLogs();
    return supported;
  }

  onChatDataJson(callback: (buffer: Buffer, timestamp: number, json: string) => void): boolean {
    const supported = super.onChatDataJson(callback);
    drainNativeLogs();
    return supported;
  }

  /** Event types the SDK accepted (diagnostics). */
  getSubscribedEvents(): number[] {
    return super.getSubscribedEvents();
  }

  /** Event types queued until join is confirmed (diagnostics). */
  getPendingEvents(): number[] {
    return super.getPendingEvents();
  }

  /** Event types the SDK rejected when queued subscriptions were flushed (diagnostics). */
  getFailedSubscriptions(): number[] {
    return super.getFailedSubscriptions();
  }

  subscribeVideo(userId: number, subscribe: boolean): boolean {
    return super.subscribeVideo(userId, subscribe);
  }

  onParticipantVideo(callback: (users: number[], isOn: boolean) => void): boolean {
    return super.onParticipantVideo(callback);
  }

  onVideoSubscribed(callback: (userId: number, status: number, error: string) => void): boolean {
    return super.onVideoSubscribed(callback);
  }

  /**
   * Register a callback for participant join/leave events
   *
   * This automatically subscribes to EVENT_PARTICIPANT_JOIN and EVENT_PARTICIPANT_LEAVE.
   * Events are delivered as parsed objects, not raw JSON.
   *
   * @param callback Function called when participants join or leave
   * @returns true if registration succeeds
   *
   * @example
   * ```typescript
   * client.onParticipantEvent((event, timestamp, participants) => {
   *   console.log(`Participant ${event}:`, participants);
   * });
   * ```
   */
  onParticipantEvent(callback: (event: 'join' | 'leave', timestamp: number, participants: Array<{ userId: number; userName?: string }>) => void): boolean {
    this.participantEventCallback = callback;
    this.setupEventHandler();

    // Auto-subscribe to participant events
    try {
      this.autoSubscribe('participant events', [nativeRtms.EVENT_PARTICIPANT_JOIN, nativeRtms.EVENT_PARTICIPANT_LEAVE]);
    } catch (e) {
      Logger.warn('client', `Failed to auto-subscribe to participant events: ${e}`);
    }

    return true;
  }

  /**
   * Register a callback for active speaker change events
   *
   * This automatically subscribes to EVENT_ACTIVE_SPEAKER_CHANGE.
   *
   * @param callback Function called when the active speaker changes
   * @returns true if registration succeeds
   *
   * @example
   * ```typescript
   * client.onActiveSpeakerEvent((timestamp, userId, userName) => {
   *   console.log(`Active speaker: ${userName} (${userId})`);
   * });
   * ```
   */
  onActiveSpeakerEvent(callback: (timestamp: number, userId: number, userName: string) => void): boolean {
    this.activeSpeakerEventCallback = callback;
    this.setupEventHandler();

    try {
      this.autoSubscribe('active speaker events', [nativeRtms.EVENT_ACTIVE_SPEAKER_CHANGE]);
    } catch (e) {
      Logger.warn('client', `Failed to auto-subscribe to active speaker events: ${e}`);
    }

    return true;
  }

  /**
   * Register a callback for sharing start/stop events
   *
   * This automatically subscribes to EVENT_SHARING_START and EVENT_SHARING_STOP.
   * Note: These events only work when the RTMS app has DESKSHARE scope permission.
   *
   * @param callback Function called when sharing starts or stops
   * @returns true if registration succeeds
   *
   * @example
   * ```typescript
   * client.onSharingEvent((event, timestamp, userId, userName) => {
   *   console.log(`Sharing ${event} by ${userName}`);
   * });
   * ```
   */
  onSharingEvent(callback: (event: 'start' | 'stop', timestamp: number, userId?: number, userName?: string) => void): boolean {
    this.sharingEventCallback = callback;
    this.setupEventHandler();

    try {
      this.autoSubscribe('sharing events', [nativeRtms.EVENT_SHARING_START, nativeRtms.EVENT_SHARING_STOP]);
    } catch (e) {
      Logger.warn('client', `Failed to auto-subscribe to sharing events: ${e}`);
    }

    return true;
  }

  /**
   * Register a callback for media connection interrupted events
   *
   * This automatically subscribes to EVENT_MEDIA_CONNECTION_INTERRUPTED.
   *
   * @param callback Function called when the media connection is interrupted
   * @returns true if registration succeeds
   *
   * @example
   * ```typescript
   * client.onMediaConnectionInterrupted((timestamp) => {
   *   console.log(`Media connection interrupted at ${timestamp}`);
   * });
   * ```
   */
  onMediaConnectionInterrupted(callback: (timestamp: number) => void): boolean {
    this.mediaConnectionInterruptedCallback = callback;
    this.setupEventHandler();

    try {
      this.autoSubscribe('media connection interrupted events', [nativeRtms.EVENT_MEDIA_CONNECTION_INTERRUPTED]);
    } catch (e) {
      Logger.warn('client', `Failed to auto-subscribe to media connection interrupted events: ${e}`);
    }

    return true;
  }

  /**
   * Register a callback for raw event data
   *
   * This provides access to the raw JSON event data from the SDK.
   * Use this when you need custom event handling or access to all event types.
   * This callback is called IN ADDITION to typed callbacks, not instead of.
   *
   * @param callback Function called with raw JSON event data
   * @returns true if registration succeeds
   *
   * @example
   * ```typescript
   * client.onEventEx((eventData) => {
   *   const data = JSON.parse(eventData);
   *   console.log('Raw event:', data);
   * });
   * ```
   */
  onEventEx(callback: (eventData: string) => void): boolean {
    this.rawEventCallback = callback;
    this.setupEventHandler();
    return true;
  }

  /**
   * Subscribe on behalf of a typed helper, with trace logging of the exact
   * ids.
   * @private
   */
  private autoSubscribe(helper: string, events: number[]): void {
    Logger.trace('events', `${helper}: subscribing ${JSON.stringify(events)}`);
    try {
      super.subscribeEvent(events);
    } finally {
      drainNativeLogs();
    }
  }

  /**
   * Start background polling for events
   * 
   * @private
   */
  private startPolling(): void {
    if (this.pollingInterval) {
      clearInterval(this.pollingInterval);
    }
    
    Logger.debug('client', `Starting polling with interval: ${this.pollRate}ms`);
    
    this.pollingInterval = setInterval(() => {
      try {
        super.poll();
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : 'Unknown error';
        Logger.error('client', `Error during polling: ${errorMessage}`);
        this.stopPolling();
      }
      drainNativeLogs();
    }, this.pollRate);
  }
  
  /**
   * Stop background polling.
   *
   * Polling stops automatically on leave(), release() and when the SDK reports
   * that the session ended. Call this directly if you manage the client
   * lifecycle yourself and want to stop delivering events without releasing.
   */
  stopPolling(): void {
    if (this.pollingInterval) {
      Logger.debug('client', 'Stopping polling');
      clearInterval(this.pollingInterval);
      this.pollingInterval = null;
    }
  }
  
  /**
   * Leave the current RTMS session and clean up resources
   * 
   * This method disconnects from the Zoom RTMS stream, stops
   * background polling, and releases resources.
   * 
   * @returns true if the leave operation succeeds
   */
  leave(): boolean {
    Logger.info('client', `Leaving meeting: ${this.uuid()}`);
    
    try {
      this.stopPolling();
      const result = super.release();
      
      if (result) {
        Logger.info('client', 'Successfully left meeting');
      } else {
        Logger.warn('client', 'Left meeting with warnings');
      }
      
      return result;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      Logger.error('client', `Error during leave: ${errorMessage}`);
      return false;
    } finally {
      drainNativeLogs();
    }
  }

  /**
   * Release native resources. Stops polling first, so a poll timer can never
   * call into a released SDK handle. Safe to call more than once.
   */
  release(): boolean {
    this.stopPolling();
    try {
      return super.release();
    } finally {
      drainNativeLogs();
    }
  }
}

/**
 * Uninitialize the RTMS SDK (module-level, mirrors Python `rtms.uninitialize()`).
 * A later join() re-initializes it.
 *
 * @category Common Functions
 */
function uninitialize(): boolean {
  return Client.uninitialize();
}

/**
 * Configure the RTMS logger
 * 
 * This function allows you to configure the logging behavior of the RTMS SDK.
 * You can change the log level, format, and enable/disable logging.
 * 
 * @param options Configuration options for the logger
 */
function configureLogger(options: Partial<LoggerConfig>): void {
  Logger.info('rtms', 'Configuring logger', options);
  Logger.configure(options);
}

const nativeConstants = exposeNativeConstants(nativeRtms);
const numberConstants = exposeNumberConstants(nativeRtms);

/**
 * Default export object for the RTMS module
 */
export default {
  // Class-based API
  Client,
  onWebhookEvent,
  createWebhookHandler,

  // Utility functions
  generateSignature,
  verifyWebhookSignature,
  webhookValidationResponse,
  uninitialize,
  isInitialized: () => isInitialized,

  // Platform / SDK capabilities
  SDK_PLATFORM: nativeRtms.SDK_PLATFORM as string,

  // Logger configuration
  configureLogger,
  LogLevel,
  LogFormat,

  // Native constant objects (AudioCodec, VideoResolution, etc.)
  ...nativeConstants,

  // Individual number constants (EVENT_PARTICIPANT_JOIN, RTMS_SDK_OK, etc.)
  ...numberConstants,
};