// A statement the connection lost BEFORE it ran is marked `unsent` by the
// postgres.js patch (patches/postgres@3.4.9.patch, unsent()) and re-run by
// withReadOnlyRetry, writes included; the statement a dying session was running
// is not marked. Against a real server ending sessions with
// pg_terminate_backend. The socket's close is held back so the order of events
// is the one under test, not whichever the scheduler picked.
import { expect } from 'bun:test';
import net from 'node:net';
import postgres from 'postgres';
import { dbTest } from '../test/integration';
import { url } from './client';
import { withReadOnlyRetry } from './readOnlyRetry';

/** A client on max:1 whose socket's close/end/error can be held and replayed. */
function heldClient(app: string) {
  const u = new URL(url);
  let sock: net.Socket | null = null;
  let held: Array<[string, unknown[]]> | null = null;
  const pg = postgres(url, {
    max: 1, prepare: true, onnotice() {}, connection: { application_name: app } as any,
    // Typed in postgres.js's own docs but not in its .d.ts.
    ...({ socket: () => new Promise<net.Socket>((res, rej) => {
      const s = net.connect(Number(u.port || 5432), u.hostname, () => res(s));
      s.once('error', rej);
      const emit = s.emit.bind(s);
      s.emit = ((ev: string, ...a: unknown[]) => {
        if (held && (ev === 'close' || ev === 'end' || ev === 'error')) { held.push([ev, a]); return true; }
        return emit(ev, ...a);
      }) as any;
      sock = s;
    }) } as any),
  });
  return {
    pg,
    hold() { held = []; },
    release() { const q = held ?? []; held = null; for (const [ev, a] of q) sock!.emit(ev, ...a); },
    socket: () => sock!,
  };
}

async function setup(admin: postgres.Sql, table: string) {
  await admin.unsafe(`CREATE TABLE IF NOT EXISTS ${table} (id text PRIMARY KEY)`);
  await admin.unsafe(`TRUNCATE ${table}`);
}

async function waitFor(admin: postgres.Sql, app: string, where: string) {
  for (let i = 0; ; i++) {
    const [r] = await admin.unsafe(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1 AND ${where}`, [app]);
    if (r!.n > 0) return;
    if (i > 200) throw new Error(`no backend of ${app} where ${where}`);
    await Bun.sleep(25);
  }
}

const ids = async (admin: postgres.Sql, table: string) =>
  (await admin.unsafe(`SELECT id FROM ${table} ORDER BY id`)).map((r: any) => r.id);

const settle = (p: PromiseLike<unknown>) => Promise.resolve(p).then(() => null, (e) => e);

dbTest('a write sent after the server ended the session is marked unsent, did not run, and is re-run', async () => {
  const app = `unsent-idle-${process.pid}`;
  const table = `unsent_idle_${process.pid}`;
  const admin = postgres(url, { max: 1, onnotice() {} });
  const c = heldClient(app);
  try {
    await setup(admin, table);
    await c.pg`SELECT 1`;
    c.hold();
    await admin`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = ${app}`;
    await Bun.sleep(200); // the FATAL is read; the close behind it is held
    const raw = settle(c.pg.unsafe(`INSERT INTO ${table} (id) VALUES ('a')`));
    await Bun.sleep(100);
    c.release();
    const e: any = await raw;
    expect(e?.unsent).toBe(true);
    expect(await ids(admin, table)).toEqual([]);

    // Through the retry wrapper the same race ends in exactly one row.
    c.hold();
    await admin`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = ${app}`;
    await Bun.sleep(200);
    const sql = withReadOnlyRetry(c.pg);
    const write = sql.unsafe(`INSERT INTO ${table} (id) VALUES ('b')`);
    const done = settle(write);
    await Bun.sleep(100);
    c.release();
    expect(await done).toBeNull();
    expect(await ids(admin, table)).toEqual(['b']);
  } finally {
    await c.pg.end({ timeout: 1 });
    await admin.unsafe(`DROP TABLE IF EXISTS ${table}`);
    await admin.end({ timeout: 1 });
  }
}, 30_000);

dbTest('a write pipelined behind the statement a session died under is unsent; that statement is not', async () => {
  const app = `unsent-pipe-${process.pid}`;
  const table = `unsent_pipe_${process.pid}`;
  const admin = postgres(url, { max: 1, onnotice() {} });
  const c = heldClient(app);
  try {
    await setup(admin, table);
    await c.pg`SELECT 1`;
    const running = settle(c.pg`SELECT pg_sleep(30)`);
    const behind = settle(c.pg.unsafe(`INSERT INTO ${table} (id) VALUES ('p')`));
    await waitFor(admin, app, `wait_event = 'PgSleep'`);
    await admin`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = ${app}`;
    const [a, b]: any[] = await Promise.all([running, behind]);
    expect(a?.code).toBe('CONNECTION_CLOSED');
    expect(a?.unsent).toBeUndefined();
    expect(b?.unsent).toBe(true);
    expect(await ids(admin, table)).toEqual([]);
  } finally {
    await c.pg.end({ timeout: 1 });
    await admin.unsafe(`DROP TABLE IF EXISTS ${table}`);
    await admin.end({ timeout: 1 });
  }
}, 30_000);

dbTest('a write still queued for the next flush when the socket closes is unsent', async () => {
  const app = `unsent-flush-${process.pid}`;
  const table = `unsent_flush_${process.pid}`;
  const admin = postgres(url, { max: 1, onnotice() {} });
  const c = heldClient(app);
  try {
    await setup(admin, table);
    await c.pg`SELECT 1`;
    const p = settle(c.pg.unsafe(`INSERT INTO ${table} (id) VALUES ('f')`));
    await null; await null; await null; // queued, its flush not yet run
    const s = c.socket();
    s.emit('close', false);
    s.destroy();
    const e: any = await p;
    expect(e?.code).toBe('CONNECTION_CLOSED');
    expect(e?.unsent).toBe(true);
    expect(await ids(admin, table)).toEqual([]);
    // The connection is usable afterwards.
    expect(await c.pg`SELECT 2 AS x`).toEqual([{ x: 2 }] as any);
  } finally {
    await c.pg.end({ timeout: 1 });
    await admin.unsafe(`DROP TABLE IF EXISTS ${table}`);
    await admin.end({ timeout: 1 });
  }
}, 30_000);
