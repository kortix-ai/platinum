// Credentials, S3 clients, retry policy and key order for the DR tools.
// Ported from the s3-migrate tooling (lib/creds.ts there) with its safety
// properties: credential files must be 0600 and owned by the caller, files are
// parsed and never sourced, nothing here prints a secret (errors name the file
// and the variable, never the value), and logs show the last 4 characters of
// an access key at most.
//
// A side (source or DR target) comes from ONE of:
//   environment   source: PT_S3_{ENDPOINT,REGION,BUCKET,ACCESS_KEY,SECRET_KEY,PREFIX}
//                 target: PT_DR_S3_{ENDPOINT,REGION,BUCKET,ACCESS_KEY,SECRET_KEY,PREFIX}
//   a file        --source-env FILE / --target-env FILE: KEY=value lines, either
//                 the same PT_* names or the short S3_{ENDPOINT,...,PREFIX} names.
//
// Secrets never go to argv. Child processes get them through their environment.
import { statSync, readFileSync } from 'node:fs';
import { S3Client } from '@aws-sdk/client-s3';

export type Cred = {
  /** Where the credential came from: a file path or "env:PT_S3_". Never a secret. */
  origin: string;
  endpoint: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  /** Key prefix inside the bucket, no leading or trailing '/' ('' = none). */
  prefix: string;
  forcePathStyle: boolean;
};

export function checkSecretFileMode(path: string): void {
  let st;
  try { st = statSync(path); } catch (e: any) { throw new Error(`credential file ${path}: ${e.code ?? e.message}`); }
  if (!st.isFile()) throw new Error(`credential file ${path}: not a regular file`);
  const mode = st.mode & 0o777;
  if (mode & 0o077) {
    throw new Error(`refusing credential file ${path}: mode ${mode.toString(8).padStart(4, '0')} grants group/other access (chmod 600 ${path})`);
  }
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
    throw new Error(`refusing credential file ${path}: owned by uid ${st.uid}, not by the current user (${process.getuid()})`);
  }
}

export function parseEnvFile(path: string): Record<string, string> {
  checkSecretFileMode(path);
  const out: Record<string, string> = {};
  let n = 0;
  for (const raw of readFileSync(path, 'utf8').split('\n')) {
    n++;
    const line = raw.replace(/\r$/, '').trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (!m) throw new Error(`credential file ${path}: line ${n} is not KEY=value`);
    let v = m[2]!;
    if (v.length >= 2 && ((v[0] === '"' && v.at(-1) === '"') || (v[0] === "'" && v.at(-1) === "'"))) v = v.slice(1, -1);
    out[m[1]!] = v;
  }
  return out;
}

const normEndpoint = (ep: string) => {
  const e = ep.trim().replace(/\/+$/, '');
  return /^https?:\/\//.test(e) ? e : `https://${e}`;
};
export const normPrefix = (p: string | undefined) => (p ?? '').replace(/^\/+|\/+$/g, '');

/**
 * Builds a Cred from a variable map. `names` is the long prefix ("PT_S3_" or
 * "PT_DR_S3_"); the short "S3_" names are accepted too (s3-migrate files).
 */
export function credFromVars(vars: Record<string, string | undefined>, names: 'PT_S3_' | 'PT_DR_S3_', origin: string): Cred {
  const get = (k: string) => vars[`${names}${k}`] ?? vars[`S3_${k}`];
  for (const k of ['ENDPOINT', 'ACCESS_KEY', 'SECRET_KEY', 'BUCKET']) {
    if (!get(k)) throw new Error(`${origin}: ${names}${k} (or S3_${k}) is missing or empty`);
  }
  return {
    origin,
    endpoint: normEndpoint(get('ENDPOINT')!),
    region: get('REGION') || 'us-east-1',
    accessKeyId: get('ACCESS_KEY')!,
    secretAccessKey: get('SECRET_KEY')!,
    bucket: get('BUCKET')!,
    prefix: normPrefix(get('PREFIX')),
    forcePathStyle: !/^(0|false|no)$/i.test(get('FORCE_PATH_STYLE') ?? 'true'),
  };
}

/** A side from a 0600 file when given, else from the process environment. */
export function loadSide(names: 'PT_S3_' | 'PT_DR_S3_', file?: string): Cred {
  if (file) return credFromVars(parseEnvFile(file), names, file);
  return credFromVars(process.env, names, `env:${names}*`);
}

/** Non-secret description of a credential, safe to log or write to JSON. */
export function describeCred(c: Cred) {
  return { origin: c.origin, endpoint: c.endpoint, region: c.region, bucket: c.bucket, prefix: c.prefix, accessKeyIdSuffix: `…${c.accessKeyId.slice(-4)}` };
}

export function makeS3(c: Cred, opts: { maxSockets?: number; timeoutMs?: number } = {}): S3Client {
  return new S3Client({
    endpoint: c.endpoint,
    region: c.region,
    credentials: { accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey },
    forcePathStyle: c.forcePathStyle,
    // Retries are ours (withRetry) so they are counted and jittered.
    maxAttempts: 1,
    // Content-MD5 is sent explicitly where it matters (every PUT and part);
    // no SDK default checksums, which some S3-compatible stores reject.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
    requestHandler: {
      requestTimeout: opts.timeoutMs ?? 300_000,
      connectionTimeout: 15_000,
      httpsAgent: { keepAlive: true, maxSockets: opts.maxSockets ?? 256 },
      httpAgent: { keepAlive: true, maxSockets: opts.maxSockets ?? 256 },
    } as any,
  });
}

// ---------------------------------------------------------------- guarded clients

/**
 * Commands each side may send. The source is READ-ONLY: a DR tool must never
 * write to, copy within, or delete from production. The target may add
 * objects but never delete one (v1): no DeleteObject(s), no lifecycle or
 * bucket-policy calls. AbortMultipartUpload only discards our own unfinished
 * upload, never an object.
 */
export const SOURCE_COMMANDS = new Set(['ListObjectsV2Command', 'HeadObjectCommand', 'GetObjectCommand', 'HeadBucketCommand', 'ListObjectVersionsCommand']);
export const TARGET_COMMANDS = new Set([
  'ListObjectsV2Command', 'ListObjectVersionsCommand', 'HeadObjectCommand', 'GetObjectCommand', 'HeadBucketCommand',
  'GetBucketVersioningCommand', 'GetObjectLockConfigurationCommand',
  'PutObjectCommand', 'CreateMultipartUploadCommand', 'UploadPartCommand', 'CompleteMultipartUploadCommand', 'AbortMultipartUploadCommand',
]);

export class GuardedS3 {
  constructor(readonly client: S3Client, readonly allow: Set<string>, readonly side: string) {}
  send<T = any>(cmd: { constructor: { name: string } }, opts?: { abortSignal?: AbortSignal }): Promise<T> {
    const name = cmd.constructor.name;
    if (!this.allow.has(name)) {
      return Promise.reject(Object.assign(new Error(`refused: ${name} is not allowed on the ${this.side} (the DR tools never ${this.side === 'source' ? 'write to the source' : 'delete from the target'})`), { noRetry: true }));
    }
    return (this.client as any).send(cmd, opts);
  }
}

// ---------------------------------------------------------------- retries

export type RetryStats = { total: number; s503: number; s429: number; s5xx: number; net: number; giveUps: number };
export const newRetryStats = (): RetryStats => ({ total: 0, s503: 0, s429: 0, s5xx: 0, net: 0, giveUps: 0 });

const NET_CODES = new Set(['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'EPIPE', 'EAI_AGAIN', 'ENOTFOUND', 'ECONNABORTED', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_SOCKET', 'ConnectionRefused', 'ConnectionClosed', 'FailedToOpenSocket']);
const THROTTLE_NAMES = new Set(['SlowDown', 'ServiceUnavailable', 'Throttling', 'ThrottlingException', 'TooManyRequests', 'RequestLimitExceeded']);

export const httpStatus = (e: any): number | undefined => e?.$metadata?.httpStatusCode ?? e?.status;

/** 's503' | 's429' | 's5xx' | 'net' when the error is worth retrying, else null. */
export function classifyRetryable(e: any): keyof RetryStats | null {
  if (e?.noRetry) return null;
  const status = httpStatus(e);
  if (status === 503 || THROTTLE_NAMES.has(e?.name)) return status === 429 ? 's429' : 's503';
  if (status === 429) return 's429';
  if (status === 408) return 'net';
  if (status && status >= 500) return 's5xx';
  if (status && status < 500) return null;
  if (e?.name === 'TimeoutError' || e?.name === 'RequestTimeout' || e?.name === 'AbortError') return 'net';
  if (NET_CODES.has(e?.code) || NET_CODES.has(e?.name) || NET_CODES.has(e?.errno)) return 'net';
  // No HTTP status and not one of ours: a transport failure. Retry it.
  if (!status) return 'net';
  return null;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Full-jitter exponential backoff: uniform(0, min(cap, base*2^attempt)). */
export function backoffMs(attempt: number, baseMs = 250, capMs = 20_000): number {
  return Math.floor(Math.random() * Math.min(capMs, baseMs * 2 ** attempt));
}

export async function withRetry<T>(fn: () => Promise<T>, stats: RetryStats, maxAttempts = 10): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (e: any) {
      const k = classifyRetryable(e);
      if (!k || attempt + 1 >= maxAttempts) {
        if (k) stats.giveUps++;
        throw e;
      }
      stats.total++;
      (stats as any)[k]++;
      await sleep(backoffMs(attempt));
    }
  }
}

/** Token bucket on request starts: at most `rps` per second (0 = unlimited). */
export function rateLimiter(rps: number) {
  if (!rps || rps <= 0) return async () => {};
  let next = Date.now();
  const gap = 1000 / rps;
  return async () => {
    const now = Date.now();
    const at = Math.max(now, next);
    next = at + gap;
    if (at > now) await sleep(at - now);
  };
}

/** Byte-rate limiter: `await take(n)` admits n bytes at `mbps` MB/s (0 = unlimited). */
export function byteLimiter(mbps: number) {
  if (!mbps || mbps <= 0) return async (_n: number) => {};
  let next = Date.now();
  const perByteMs = 1000 / (mbps * 1_000_000);
  return async (n: number) => {
    const now = Date.now();
    const at = Math.max(now, next);
    next = at + n * perByteMs;
    if (at > now) await sleep(at - now);
  };
}

/** Counting semaphore on bytes in flight (a copy holds what it buffers). */
export class ByteSem {
  private used = 0;
  private waiters: { n: number; go: () => void }[] = [];
  constructor(readonly cap: number) {}
  async acquire(n: number): Promise<number> {
    const want = Math.min(Math.max(1, n), this.cap);
    if (this.used + want <= this.cap && this.waiters.length === 0) { this.used += want; return want; }
    await new Promise<void>((go) => this.waiters.push({ n: want, go }));
    return want;
  }
  release(n: number) {
    this.used -= n;
    while (this.waiters.length && this.used + this.waiters[0]!.n <= this.cap) {
      const w = this.waiters.shift()!;
      this.used += w.n;
      w.go();
    }
  }
}

// ---------------------------------------------------------------- keys

/**
 * Compare two keys in UTF-8 binary order (the order ListObjectsV2 returns)
 * without encoding them. JS `<` compares UTF-16 code units, which disagrees
 * with UTF-8 byte order exactly when a surrogate meets a BMP character in
 * U+E000..U+FFFF; lifting surrogates above 0xFFFF restores code-point order.
 */
export function cmpKey(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    let x = a.charCodeAt(i), y = b.charCodeAt(i);
    if (x === y) continue;
    if (x >= 0xd800 && x <= 0xdfff) x += 0x10000;
    if (y >= 0xd800 && y <= 0xdfff) y += 0x10000;
    return x < y ? -1 : 1;
  }
  return a.length === b.length ? 0 : a.length < b.length ? -1 : 1;
}

export const normEtag = (e: string | undefined | null) => (e ?? '').replace(/^W\//, '').replace(/"/g, '').trim().toLowerCase();

/** The DR root for a region: `<PT_DR_S3_PREFIX>/<region>/` (or `<region>/` without a prefix). */
export function drRoot(target: Cred, region: string): string {
  if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(region)) throw new Error(`--region must match [a-z0-9][a-z0-9-]{0,31}: ${region}`);
  return target.prefix ? `${target.prefix}/${region}/` : `${region}/`;
}

/**
 * Names directly under the DR root that are not mirrored keys: the DB dumps,
 * the restore points and the tool's state. A source bucket with a top-level
 * prefix of one of these names would collide; dr-sync refuses to run then.
 */
export const RESERVED_ROOTS = ['db/', 'runs/', 'state/'];
export const isReserved = (logicalKey: string) => RESERVED_ROOTS.some((r) => logicalKey.startsWith(r));

export function parseDuration(v: string): number {
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/.exec(v.trim());
  if (!m) throw new Error(`not a duration (use 30s, 15m, 24h, 2d): ${v}`);
  const n = Number(m[1]);
  return Math.round(n * { ms: 1, s: 1e3, m: 6e4, h: 36e5, d: 864e5 }[m[2] as 'ms' | 's' | 'm' | 'h' | 'd']);
}

/** UTC timestamp id: 20261221T040000Z. */
export const utcId = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
