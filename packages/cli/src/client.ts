// Thin, spec-aware HTTP client. Every command (porcelain + `pt api`) goes
// through this one authed fetch wrapper, so retries/errors/debug-logging live in
// one place. Errors surface as ApiError with the server's { error, code }.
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
const SAFE_CUSTOM_HEADERS = new Set(['idempotency-key']);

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

export function makeClient(opts: { apiUrl: string; token?: string; debug?: boolean; fetch?: typeof fetch }): Client {
  const base = opts.apiUrl.replace(/\/+$/, '');
  const debug = opts.debug ?? !!process.env.PLATINUM_DEBUG;

  async function request(method: string, path: string, o: RequestOpts = {}) {
    const url = new URL(/^https?:\/\//.test(path) ? path : base + (path.startsWith('/') ? path : '/' + path));
    for (const [k, v] of Object.entries(o.query ?? {})) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    const headers: Record<string, string> = { 'user-agent': `platinum-cli/${VERSION}`, accept: o.raw === 'buffer' ? '*/*' : 'application/json' };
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
        bodyLog = bodyInit.slice(0, 500);
      }
    }
    if (debug) process.stderr.write(`\x1b[2m[debug] → ${method} ${url}  auth=${redact(opts.token)}${bodyLog ? `  body=${bodyLog}` : ''}\x1b[0m\n`);
    const t0 = Date.now();
    let res: Response;
    try {
      res = await (opts.fetch ?? fetch)(url, { method, headers, body: bodyInit });
    } catch (e: any) {
      throw new ApiError(0, `network error reaching ${base}: ${e?.message ?? e}`, 'network');
    }
    if (debug) process.stderr.write(`\x1b[2m[debug] ← ${res.status} ${res.statusText} (${Date.now() - t0}ms)\x1b[0m\n`);

    if (o.raw === 'response') {
      if (!res.ok) {
        const text = await res.text();
        let msg = `HTTP ${res.status} ${res.statusText}`, code: string | undefined;
        try { const j = JSON.parse(text); msg = j.error || j.message || msg; code = j.code; } catch {}
        throw new ApiError(res.status, String(msg), code, undefined, url.pathname);
      }
      return res;
    }

    if (o.raw === 'buffer') {
      const buf = Buffer.from(await res.arrayBuffer());
      if (!res.ok) {
        let msg = `HTTP ${res.status} ${res.statusText}`, code: string | undefined;
        try { const j = JSON.parse(buf.toString('utf8')); msg = j.error || j.message || msg; code = j.code; } catch {}
        throw new ApiError(res.status, String(msg), code, undefined, url.pathname);
      }
      return buf;
    }

    const text = await res.text();
    let json: any;
    try { json = text ? JSON.parse(text) : undefined; } catch { json = text; }
    if (!res.ok) {
      const msg = (json && typeof json === 'object' && (json.error || json.message)) || `HTTP ${res.status} ${res.statusText}`;
      throw new ApiError(res.status, String(msg), json?.code, json, url.pathname);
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
