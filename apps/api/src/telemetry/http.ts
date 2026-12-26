// One statement to the telemetry store, over its HTTP interface with plain fetch.
//
// The connection is a URL: http(s)://user:password@host:port/database. The user and password travel as headers, so
// neither an address in an error nor a proxy's access log carries them, and no error made here repeats the SQL, a
// parameter or the URL.

/** The store answered with an error (`code` is its own number), or did not answer (`code` null). */
export class StoreError extends Error {
  constructor(message: string, readonly code: number | null) { super(message); this.name = 'StoreError'; }
}

export type Param = string | number | Date | readonly string[] | readonly number[];

const escaped = (s: string) => s.replace(/\\/g, '\\\\').replace(/\t/g, '\\t').replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\0/g, '\\0');
const quoted = (s: string) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

/** A bound value as the store reads it: `param_x` is parsed like a field of a tab-separated file. A Date is for
 *  DateTime('UTC') (whole seconds) and DateTime64(3, 'UTC'). */
export function paramText(v: Param): string {
  if (v instanceof Date) { const ms = v.getTime(); return ms % 1000 ? (ms / 1000).toFixed(3) : String(ms / 1000); }
  if (Array.isArray(v)) return escaped(`[${v.map((x) => (typeof x === 'number' ? String(x) : quoted(x))).join(',')}]`);
  return escaped(String(v));
}

export type StatementOptions = {
  params?: Record<string, Param>;
  settings?: Record<string, string | number>;
  /** Rows to insert, already encoded: `sql` is then the INSERT ... FORMAT part. */
  body?: BodyInit;
  gzip?: boolean;
  signal?: AbortSignal;
  timeoutMs: number;
};

export function storeUrl(raw: string): { origin: string; database: string; user: string; password: string } {
  let u: URL;
  // The URL carries a password: say which part is wrong, never the text.
  try { u = new URL(raw); } catch { throw new StoreError('the telemetry store URL cannot be read', null); }
  const database = decodeURIComponent(u.pathname.replace(/^\/+|\/+$/g, ''));
  if (!/^https?:$/.test(u.protocol) || !u.username || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(database)) {
    throw new StoreError('the telemetry store URL needs http(s)://user:password@host/database', null);
  }
  return { origin: u.origin, database, user: decodeURIComponent(u.username), password: decodeURIComponent(u.password) };
}

/** Runs one statement and returns the answer's text. Throws StoreError, or the caller's abort reason. */
export async function statement(url: string, sql: string, o: StatementOptions): Promise<string> {
  const { origin, database, user, password } = storeUrl(url);
  // The answer is held back until the statement ended, so a failure half way is a failed answer, never a cut one.
  const q = new URLSearchParams({ database, wait_end_of_query: '1' });
  for (const [k, v] of Object.entries(o.settings ?? {})) q.set(k, String(v));
  for (const [k, v] of Object.entries(o.params ?? {})) q.set(`param_${k}`, paramText(v));
  if (o.body !== undefined) q.set('query', sql);
  const headers: Record<string, string> = { 'X-ClickHouse-User': user, 'X-ClickHouse-Key': password };
  if (o.gzip) headers['Content-Encoding'] = 'gzip';
  const timeout = AbortSignal.timeout(o.timeoutMs);
  let res: Response, text: string;
  try {
    res = await fetch(`${origin}/?${q}`, {
      method: 'POST', headers, body: o.body ?? sql, redirect: 'error',
      signal: o.signal ? AbortSignal.any([o.signal, timeout]) : timeout,
    });
    text = await res.text();
  } catch (e: any) {
    if (o.signal?.aborted) throw o.signal.reason;
    throw new StoreError(timeout.aborted ? `the telemetry store did not answer in ${o.timeoutMs} ms` : `the telemetry store cannot be reached (${e?.code ?? e?.name ?? 'error'})`, null);
  }
  const code = Number(res.headers.get('x-clickhouse-exception-code') ?? (res.ok ? 0 : /^Code: (\d+)/.exec(text)?.[1] ?? 0));
  if (res.ok && !code) return text;
  const name = /\(([A-Z][A-Z0-9_]+)\)\s*(?:\(version|$)/.exec(text)?.[1];
  throw new StoreError(`the telemetry store refused a statement (HTTP ${res.status}${code ? `, code ${code}` : ''}${name ? ` ${name}` : ''})`, code || null);
}
