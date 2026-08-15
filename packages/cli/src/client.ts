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

export interface RequestOpts { query?: Record<string, unknown>; body?: unknown; raw?: boolean | 'buffer' }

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
}

const redact = (t?: string) => (t ? t.slice(0, 12) + '…' : '(none)');

export function resolveClientUrl(base: string, path: string): URL {
  const baseUrl = new URL(base);
  if (!['http:', 'https:'].includes(baseUrl.protocol) || baseUrl.username || baseUrl.password) {
    throw new Error('API URL must be credential-free HTTP(S)');
  }
  const absolute = /^[A-Za-z][A-Za-z0-9+.-]*:/.test(path) || path.startsWith('//') || path.startsWith('\\\\');
  const url = new URL(absolute ? path : base + (path.startsWith('/') ? path : '/' + path), baseUrl);
  if (url.origin !== baseUrl.origin) {
    throw new Error(`request URL must stay on the same origin as the configured API (${baseUrl.origin})`);
  }
  if (url.username || url.password) throw new Error('request URL must not contain credentials');
  return url;
}

export function makeClient(opts: { apiUrl: string; token?: string; debug?: boolean }): Client {
  const base = opts.apiUrl.replace(/\/+$/, '');
  const debug = opts.debug ?? !!process.env.PLATINUM_DEBUG;

  async function request(method: string, path: string, o: RequestOpts = {}) {
    const url = resolveClientUrl(base, path);
    for (const [k, v] of Object.entries(o.query ?? {})) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    const headers: Record<string, string> = { 'user-agent': `platinum-cli/${VERSION}`, accept: o.raw === 'buffer' ? '*/*' : 'application/json' };
    if (opts.token) headers.authorization = `Bearer ${opts.token}`;

    // Body: raw bytes go up as octet-stream (file uploads); everything else JSON.
    let bodyInit: string | Uint8Array | undefined;
    let bodyLog = '';
    if (o.body !== undefined && o.body !== null) {
      if (o.body instanceof Uint8Array) {
        headers['content-type'] = 'application/octet-stream';
        bodyInit = o.body;
        bodyLog = `<${o.body.byteLength} bytes>`;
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
      res = await fetch(url, { method, headers, body: bodyInit });
    } catch (e: any) {
      throw new ApiError(0, `network error reaching ${base}: ${e?.message ?? e}`, 'network');
    }
    if (debug) process.stderr.write(`\x1b[2m[debug] ← ${res.status} ${res.statusText} (${Date.now() - t0}ms)\x1b[0m\n`);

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
  };
}
