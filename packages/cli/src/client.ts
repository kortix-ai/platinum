// Thin, spec-aware HTTP client. Every command (porcelain + `pt api`) goes
// through this one authed fetch wrapper, so retries/errors/debug-logging live in
// one place. Errors surface as ApiError with the server's { error, code }.
import { VERSION } from './version';

export class ApiError extends Error {
  constructor(public status: number, message: string, public code?: string, public body?: unknown) {
    super(message);
    this.name = 'ApiError';
  }
}

export interface Client {
  apiUrl: string;
  request(method: string, path: string, opts?: { query?: Record<string, unknown>; body?: unknown; raw?: boolean }): Promise<any>;
  get(path: string, query?: Record<string, unknown>): Promise<any>;
  post(path: string, body?: unknown, query?: Record<string, unknown>): Promise<any>;
  patch(path: string, body?: unknown): Promise<any>;
  del(path: string, query?: Record<string, unknown>): Promise<any>;
}

const redact = (t?: string) => (t ? t.slice(0, 12) + '…' : '(none)');

export function makeClient(opts: { apiUrl: string; token?: string; debug?: boolean }): Client {
  const base = opts.apiUrl.replace(/\/+$/, '');
  const debug = opts.debug ?? !!process.env.PLATINUM_DEBUG;

  async function request(method: string, path: string, o: { query?: Record<string, unknown>; body?: unknown; raw?: boolean } = {}) {
    const url = new URL(/^https?:\/\//.test(path) ? path : base + (path.startsWith('/') ? path : '/' + path));
    for (const [k, v] of Object.entries(o.query ?? {})) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    const headers: Record<string, string> = { 'user-agent': `platinum-cli/${VERSION}`, accept: 'application/json' };
    if (opts.token) headers.authorization = `Bearer ${opts.token}`;
    let bodyStr: string | undefined;
    if (o.body !== undefined && o.body !== null) {
      headers['content-type'] = 'application/json';
      bodyStr = typeof o.body === 'string' ? o.body : JSON.stringify(o.body);
    }
    if (debug) process.stderr.write(`\x1b[2m[debug] → ${method} ${url}  auth=${redact(opts.token)}${bodyStr ? `  body=${bodyStr.slice(0, 500)}` : ''}\x1b[0m\n`);
    const t0 = Date.now();
    let res: Response;
    try {
      res = await fetch(url, { method, headers, body: bodyStr });
    } catch (e: any) {
      throw new ApiError(0, `network error reaching ${base}: ${e?.message ?? e}`, 'network');
    }
    if (debug) process.stderr.write(`\x1b[2m[debug] ← ${res.status} ${res.statusText} (${Date.now() - t0}ms)\x1b[0m\n`);
    const text = await res.text();
    let json: any;
    try { json = text ? JSON.parse(text) : undefined; } catch { json = text; }
    if (!res.ok) {
      const msg = (json && typeof json === 'object' && (json.error || json.message)) || `HTTP ${res.status} ${res.statusText}`;
      throw new ApiError(res.status, String(msg), json?.code, json);
    }
    return o.raw ? text : json;
  }

  return {
    apiUrl: base,
    request,
    get: (p, q) => request('GET', p, { query: q }),
    post: (p, b, q) => request('POST', p, { body: b, query: q }),
    patch: (p, b) => request('PATCH', p, { body: b }),
    del: (p, q) => request('DELETE', p, { query: q }),
  };
}
