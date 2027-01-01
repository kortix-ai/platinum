// Thin, spec-aware HTTP client. Every command (porcelain + `pt api`) goes
// through this one authed fetch wrapper, so retries/errors/debug-logging live in
// one place. Errors surface as ApiError with the server's { error, code }.
import { termSafe } from './output';
import { VERSION } from './version';

export class ApiError extends Error {
  constructor(public status: number, message: string, public code?: string, public body?: unknown, public path?: string) {
    super(message);
    this.name = 'ApiError';
  }
}

export interface RequestOpts {
  query?: Record<string, unknown>;
  body?: unknown;
  raw?: boolean | 'buffer' | 'response';
  /** Deliberately narrow: porcelain commands may pass the lifecycle replay
   * key, but users cannot override auth/routing/framing headers. */
  headers?: Record<string, string | undefined>;
  /** false: answer a 429 at once. For a request whose 429 is a cap that a retry cannot lift (an app's domain limit). */
  retry429?: boolean;
}

export interface Client {
  apiUrl: string;
  request(method: string, path: string, opts?: RequestOpts): Promise<any>;
  get(path: string, query?: Record<string, unknown>): Promise<any>;
  post(path: string, body?: unknown, query?: Record<string, unknown>): Promise<any>;
  put(path: string, body?: unknown, query?: Record<string, unknown>): Promise<any>;
  patch(path: string, body?: unknown): Promise<any>;
  del(path: string, query?: Record<string, unknown>): Promise<any>;
  // Binary-safe download (raw bytes) — used by `pt sandbox cp/fs read`.
  getBuffer(path: string, query?: Record<string, unknown>): Promise<Buffer>;
  // Streaming download — the caller owns consumption and must not call
  // arrayBuffer/text for large files.
  getResponse(path: string, query?: Record<string, unknown>): Promise<Response>;
}

const redact = (t?: string) => (t ? t.slice(0, 12) + '…' : '(none)');

// `--debug` echoes request bodies, and bodies carry credentials: `pt sandbox
// create --env K=V` (envVars), `pt template build --token`, `pt api -d
// '{"value":…}'`, app runtime_env, a log target's address and headers. Security review 2026-10-22 reproduced the
// first three in plaintext on stderr. Values under a credential-shaped key, and every
// value of an env map or of headers, are replaced, and of a `url` all but its host is; key names stay, since they are the
// debugging signal. A body that is not JSON cannot be inspected, so only its
// size is logged.
const REDACTED = '[redacted]';

/** A pattern for `text` in a path, plain or with any of its characters URL-encoded, once or more. */
const inPath = (text: string) => [...text].map((c) => `(?:${c}|%(?:25)*${c.charCodeAt(0).toString(16)})`).join('');
/** Where the API serves invitations, behind whatever prefix: /v1/orgs is redirected to /v1/auth/orgs. */
const INVITES = `${inPath('/v1')}(?:${inPath('/auth')})?${inPath('/orgs/invites')}(?:${inPath('/')})+`;
// What follows is one segment: up to a plain delimiter, or an encoded / ? # " ' or space when it is not the first.
const INVITE_ID = new RegExp(`(${INVITES})(?!(?:${inPath('received')}|${inPath('accept')})(?![\\w-]))[^/?#\\s"'\`<>()[\\],;](?:(?!%(?:25)*(?:2f|3f|23|22|27|20))[^/?#\\s"'\`<>()[\\],;])*`, 'gi');
const ACCEPTS_INVITE = new RegExp(`${INVITES}${inPath('accept')}(?:${inPath('/')})*$`, 'i');

/** Takes the id of an invitation out of any path in `s`: the id is the code that accepts the invitation, and what a
 *  server, a proxy or fetch says can repeat the path. */
const hideInviteIds = (s: string) => s.replace(INVITE_ID, `$1${REDACTED}`);
const ENV_MAP_KEYS = new Set(['env', 'envs', 'envvars', 'runtimeenv', 'environment', 'headers']);
const SECRET_KEY = /token|secret|password|passwd|passphrase|apikey|privatekey|accesskey|credential|cookie|authorization/;
const IDENTIFIER_KEY = /(id|ids|name|names)$/;

function redactValue(key: string, v: unknown): unknown {
  const k = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (ENV_MAP_KEYS.has(k) && v && typeof v === 'object') {
    return Array.isArray(v)
      ? v.map(() => REDACTED)
      : Object.fromEntries(Object.keys(v).map((name) => [name, REDACTED]));
  }
  if (k === 'value' || (SECRET_KEY.test(k) && !IDENTIFIER_KEY.test(k))) return v === null || v === undefined ? v : REDACTED;
  if (k === 'url' && typeof v === 'string') return hostOf(v);
  return redactTree(v);
}
/** The path or the user of an address can be a token. */
function hostOf(url: string): string {
  try { const u = new URL(url); return u.href === `${u.origin}/` ? url : `${u.origin}/${REDACTED}`; } catch { return REDACTED; }
}

function redactTree(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(redactTree);
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, redactValue(k, x)]));
  }
  return v;
}

/** What `--debug` may print for a JSON-or-string request body. Exported for tests. */
export function debugBody(body: unknown, path = ''): string {
  let tree: unknown = body;
  if (typeof body === 'string') {
    try { tree = JSON.parse(body); } catch { return `<${body.length} chars, not JSON>`; }
  }
  const shown = redactTree(tree) as any;
  if (ACCEPTS_INVITE.test(path) && shown && typeof shown === 'object' && 'code' in shown) shown.code = REDACTED;
  return JSON.stringify(shown).slice(0, 500);
}
const SAFE_CUSTOM_HEADERS = new Set(['idempotency-key', 'x-pt-operator']);

function safeHeaders(input?: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(input ?? {})) {
    if (value === undefined) continue;
    const normalized = name.toLowerCase();
    if (!SAFE_CUSTOM_HEADERS.has(normalized)) throw new Error(`unsafe custom request header: ${name}`);
    if (!value.trim() || value.length > 128 || /[\r\n]/.test(value)) throw new Error(`invalid ${name} header`);
    out[normalized] = value;
  }
  return out;
}

/** Retries a 429 gets: the org's rate limiter refuses a request before running it, so sending it again is safe
 *  for a write too. The TS and Python SDKs retry it the same way (sdk-ts index.ts, `retries`, default 3). Before,
 *  the CLI failed at once: 2026-11-17 the lane's own-clients check died on `pt sandbox exec` → "429 too many
 *  write requests for this org (20/s sustained) — retry shortly" while the org's other writes were in flight. */
export const RATE_LIMIT_RETRIES = 3;
/** Wait before retry n (1-based): Retry-After when the server sent one, capped; else 0.5 s, 1 s, 2 s. */
export function rateLimitWaitMs(attempt: number, retryAfter: string | null): number {
  const secs = retryAfter !== null && /^\d+(\.\d+)?$/.test(retryAfter.trim()) ? Number(retryAfter) : NaN;
  if (Number.isFinite(secs)) return Math.min(Math.max(secs * 1000, 100), 10_000);
  return 500 * 2 ** (attempt - 1);
}

export function makeClient(opts: { apiUrl: string; token?: string; debug?: boolean; fetch?: typeof fetch; sleep?: (ms: number) => Promise<void> }): Client {
  const base = opts.apiUrl.replace(/\/+$/, '');
  const debug = opts.debug ?? !!process.env.PLATINUM_DEBUG;

  async function request(method: string, path: string, o: RequestOpts = {}) {
    const absolute = /^https?:\/\//.test(path);
    const url = new URL(absolute ? path : base + (path.startsWith('/') ? path : '/' + path));
    // An absolute URL (only `pt api` passes one) used to get the org bearer
    // whatever its origin, so `pt api https://other.host/…` handed the key to
    // that host (security review 2026-10-22, reproduced). The credential is
    // only ever sent to the API the profile points at; targeting another
    // control plane is an explicit `--api-url`, which also picks its origin.
    if (absolute && opts.token && url.origin !== new URL(base).origin) {
      throw new Error(`refusing to send your Platinum credential to ${url.origin} — the configured API is ${new URL(base).origin}. `
        + `Pass a path (pt api /v1/…), or point the CLI at that control plane with --api-url ${url.origin}.`);
    }
    for (const [k, v] of Object.entries(o.query ?? {})) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    const headers: Record<string, string> = { 'user-agent': `platinum-cli/${VERSION}`, accept: typeof o.raw === 'string' ? '*/*' : 'application/json' };
    if (opts.token) headers.authorization = `Bearer ${opts.token}`;
    Object.assign(headers, safeHeaders(o.headers));

    // Body: raw bytes go up as octet-stream (file uploads); everything else JSON.
    let bodyInit: any;
    let bodyLog = '';
    if (o.body !== undefined && o.body !== null) {
      const isBlob = typeof Blob !== 'undefined' && o.body instanceof Blob;
      const isRaw = o.body instanceof Uint8Array || o.body instanceof ArrayBuffer || isBlob;
      if (isRaw) {
        headers['content-type'] = 'application/octet-stream';
        bodyInit = o.body;
        const byteLength = o.body instanceof ArrayBuffer ? o.body.byteLength
          : o.body instanceof Uint8Array ? o.body.byteLength
          : (o.body as Blob).size;
        bodyLog = `<${byteLength} bytes>`;
      } else {
        headers['content-type'] = 'application/json';
        bodyInit = typeof o.body === 'string' ? o.body : JSON.stringify(o.body);
        if (debug) bodyLog = debugBody(o.body, url.pathname);
      }
    }
    if (debug) process.stderr.write(`\x1b[2m[debug] → ${termSafe(`${method} ${hideInviteIds(String(url))}  auth=${redact(opts.token)}${bodyLog ? `  body=${bodyLog}` : ''}`)}\x1b[0m\n`);
    const t0 = Date.now();
    let res: Response;
    const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    for (let attempt = 0; ; attempt++) {
      try {
        res = await (opts.fetch ?? fetch)(url, { method, headers, body: bodyInit });
      } catch (e: any) {
        throw new ApiError(0, hideInviteIds(`network error reaching ${base}: ${e?.message ?? e}`), 'network');
      }
      if (res.status !== 429 || o.retry429 === false || attempt >= RATE_LIMIT_RETRIES) break;
      const wait = rateLimitWaitMs(attempt + 1, res.headers.get('retry-after'));
      await res.body?.cancel().catch(() => {});
      if (debug) process.stderr.write(`\x1b[2m[debug] ← 429, retry ${attempt + 1}/${RATE_LIMIT_RETRIES} in ${wait}ms\x1b[0m\n`);
      await sleep(wait);
    }
    if (debug) process.stderr.write(`\x1b[2m[debug] ← ${res.status} ${termSafe(hideInviteIds(res.statusText))} (${Date.now() - t0}ms)\x1b[0m\n`);

    if (o.raw === 'response') {
      if (!res.ok) {
        const text = await res.text();
        let msg = `HTTP ${res.status} ${res.statusText}`, code: string | undefined;
        try { const j = JSON.parse(text); msg = j.error || j.message || msg; code = j.code; } catch {}
        throw new ApiError(res.status, hideInviteIds(String(msg)), code, undefined, hideInviteIds(url.pathname));
      }
      return res;
    }

    if (o.raw === 'buffer') {
      const buf = Buffer.from(await res.arrayBuffer());
      if (!res.ok) {
        let msg = `HTTP ${res.status} ${res.statusText}`, code: string | undefined;
        try { const j = JSON.parse(buf.toString('utf8')); msg = j.error || j.message || msg; code = j.code; } catch {}
        throw new ApiError(res.status, hideInviteIds(String(msg)), code, undefined, hideInviteIds(url.pathname));
      }
      return buf;
    }

    const text = await res.text();
    let json: any;
    try { json = text ? JSON.parse(text) : undefined; } catch { json = text; }
    if (!res.ok) {
      const msg = (json && typeof json === 'object' && (json.error || json.message)) || `HTTP ${res.status} ${res.statusText}`;
      throw new ApiError(res.status, hideInviteIds(String(msg)), json?.code, json, hideInviteIds(url.pathname));
    }
    return o.raw ? text : json;
  }

  return {
    apiUrl: base,
    request,
    get: (p, q) => request('GET', p, { query: q }),
    post: (p, b, q) => request('POST', p, { body: b, query: q }),
    put: (p, b, q) => request('PUT', p, { body: b, query: q }),
    patch: (p, b) => request('PATCH', p, { body: b }),
    del: (p, q) => request('DELETE', p, { query: q }),
    getBuffer: (p, q) => request('GET', p, { query: q, raw: 'buffer' }),
    getResponse: (p, q) => request('GET', p, { query: q, raw: 'response' }),
  };
}
