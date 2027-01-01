// A Postgres URL -> libpq environment, with the password in a 0600 pgpass
// file, so pg_dump / pg_restore / psql get no connection string in argv
// (argv is readable by every local user through /proc).
//
//   bun lib/pgurl.ts --var DATABASE_URL --dir WORKDIR   (prints KEY=value lines)
//
// The printed lines are non-secret (PGHOST, PGPORT, PGUSER, PGDATABASE,
// PGSSLMODE, ..., PGPASSFILE); the URL is read from the named environment
// variable, never from argv.
import { writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';

const PARAMS: Record<string, string> = {
  sslmode: 'PGSSLMODE', sslrootcert: 'PGSSLROOTCERT', sslcert: 'PGSSLCERT', sslkey: 'PGSSLKEY', sslnegotiation: 'PGSSLNEGOTIATION',
  application_name: 'PGAPPNAME', connect_timeout: 'PGCONNECT_TIMEOUT', options: 'PGOPTIONS', target_session_attrs: 'PGTARGETSESSIONATTRS',
};

export type PgConn = { env: Record<string, string>; password: string | null; host: string; port: string; database: string; user: string };

export function parsePgUrl(url: string): PgConn {
  let u: URL;
  try { u = new URL(url); } catch { throw new Error('database URL does not parse (expected postgres://user:pass@host:port/db?...)'); }
  if (u.protocol !== 'postgres:' && u.protocol !== 'postgresql:') throw new Error(`database URL scheme must be postgres:// or postgresql:// (got ${u.protocol})`);
  const host = decodeURIComponent(u.hostname).replace(/^\[|\]$/g, '');
  if (!host) throw new Error('database URL has no host');
  const port = u.port || '5432';
  const database = decodeURIComponent(u.pathname.replace(/^\//, '')) || 'postgres';
  const user = decodeURIComponent(u.username);
  if (!user) throw new Error('database URL has no user');
  const password = u.password ? decodeURIComponent(u.password) : null;
  const env: Record<string, string> = { PGHOST: host, PGPORT: port, PGDATABASE: database, PGUSER: user };
  for (const [k, v] of u.searchParams) {
    const name = PARAMS[k];
    if (!name) throw new Error(`database URL parameter '${k}' is not supported here (known: ${Object.keys(PARAMS).join(', ')})`);
    env[name] = v;
  }
  for (const [k, v] of Object.entries(env)) if (/[\r\n]/.test(v)) throw new Error(`${k} contains a newline`);
  return { env, password, host, port, database, user };
}

/** pgpass escaping: backslash and colon are escaped with a backslash. */
const pgpassEsc = (s: string) => s.replace(/\\/g, '\\\\').replace(/:/g, '\\:');

/** Writes DIR/pgpass (0600) when the URL has a password; returns the env for libpq tools. */
export function pgEnv(url: string, dir: string): Record<string, string> {
  const c = parsePgUrl(url);
  const env = { ...c.env };
  if (c.password !== null) {
    const f = join(dir, 'pgpass');
    // A dedicated file, so wildcards are safe and match however libpq spells the host.
    writeFileSync(f, `*:*:*:${pgpassEsc(c.user)}:${pgpassEsc(c.password)}\n`, { mode: 0o600 });
    chmodSync(f, 0o600);
    env.PGPASSFILE = f;
  }
  return env;
}

/** The URL's non-secret identity, for logs and sidecars. */
export function describePg(url: string) {
  const c = parsePgUrl(url);
  return { host: c.host, port: c.port, database: c.database };
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const opt = (f: string) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
  const v = opt('--var'), dir = opt('--dir');
  if (!v || !dir) { console.error('usage: pgurl.ts --var ENV_NAME --dir DIR'); process.exit(2); }
  const url = process.env[v];
  if (!url) { console.error(`pgurl: ${v} is not set`); process.exit(2); }
  try {
    for (const [k, val] of Object.entries(pgEnv(url, dir))) console.log(`${k}=${val}`);
  } catch (e: any) { console.error(`pgurl: ${e.message}`); process.exit(2); }
}
