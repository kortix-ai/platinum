// postgres.js over TLS must not keep a copy of what it reads (patches/postgres@3.4.9.patch).
//
// Prod 2026-09-26: the control plane's memory climbed ~130 MB/min to its 3.5 GB
// handover line every half hour. A forced collection freed <5%, and the heap
// snapshot put all 2.09 GB in Socket._readableState of the 23 pool connections
// to the TLS database. postgres.js upgrades its plain socket with
// tls.connect({ socket }); Bun still hands every byte to the plain socket's
// readable buffer, which nothing reads after the upgrade.
//
// Hermetic: a minimal Postgres speaking direct TLS (no SSLRequest, so the server
// is a plain tls.createServer), one simple query streaming QUERY_MB of rows. The
// real postgres.js reads it; external memory must not keep a copy.

import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import tls from 'node:tls';
import postgres from 'postgres';

const QUERY_MB = 64;
const ROW = Buffer.alloc(64 * 1024, 'x');
let dir = '';
let server: tls.Server | null = null;
let port = 0;

function msg(type: string, body: Buffer): Buffer {
  const head = Buffer.alloc(5);
  head.write(type, 0);
  head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
}
const int16 = (n: number) => { const b = Buffer.alloc(2); b.writeInt16BE(n); return b; };
const int32 = (n: number) => { const b = Buffer.alloc(4); b.writeInt32BE(n); return b; };
const READY = msg('Z', Buffer.from('I'));

/** Startup -> AuthenticationOk; any 'Q' -> QUERY_MB of one text column; 'X' -> close. */
function fakePostgres(sock: tls.TLSSocket) {
  let buf = Buffer.alloc(0);
  let started = false;
  sock.on('data', async (d: Buffer) => {
    buf = Buffer.concat([buf, d]);
    for (;;) {
      if (!started) {
        if (buf.length < 4 || buf.length < buf.readInt32BE(0)) return;
        buf = buf.subarray(buf.readInt32BE(0));
        started = true;
        sock.write(Buffer.concat([msg('R', int32(0)), msg('K', Buffer.concat([int32(1), int32(2)])), READY]));
        continue;
      }
      if (buf.length < 5 || buf.length < 1 + buf.readInt32BE(1)) return;
      const type = String.fromCharCode(buf[0]!);
      buf = buf.subarray(1 + buf.readInt32BE(1));
      if (type === 'X') return void sock.end();
      if (type !== 'Q') continue;
      sock.write(msg('T', Buffer.concat([int16(1), Buffer.from('x\0'), int32(0), int16(0), int32(25), int16(-1), int32(-1), int16(0)])));
      const row = msg('D', Buffer.concat([int16(1), int32(ROW.length), ROW]));
      const rows = (QUERY_MB * 1024 * 1024) / ROW.length;
      for (let i = 0; i < rows; i++) {
        if (!sock.write(row)) await new Promise((r) => sock.once('drain', r));
      }
      sock.write(Buffer.concat([msg('C', Buffer.from(`SELECT ${rows}\0`)), READY]));
    }
  });
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'pg-tls-'));
  const gen = Bun.spawnSync(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
    '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem')]);
  if (gen.exitCode !== 0) throw new Error(`openssl: ${gen.stderr.toString()}`);
  server = tls.createServer({ key: readFileSync(join(dir, 'key.pem')), cert: readFileSync(join(dir, 'cert.pem')) }, fakePostgres);
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  port = (server!.address() as { port: number }).port;
});

afterAll(() => {
  server?.close();
  rmSync(dir, { recursive: true, force: true });
});

test('TLS query traffic is not retained a second time in the upgraded socket', async () => {
  const sql = postgres({
    host: '127.0.0.1', port, database: 'd', username: 'u', max: 1,
    ssl: { rejectUnauthorized: false }, sslnegotiation: 'direct', fetch_types: false,
  } as postgres.Options<{}>);
  const rowsPerQuery = (QUERY_MB * 1024 * 1024) / ROW.length;
  const query = async () => expect((await sql`select x`.simple()).length).toBe(rowsPerQuery);
  // Steady state, not a single read: postgres.js keeps the latest result until
  // the next query, so only what a further query ADDS is the socket's copy.
  await query();
  Bun.gc(true);
  const settled = process.memoryUsage().external;
  for (let i = 0; i < 4; i++) await query();
  Bun.gc(true);
  const grewMb = (process.memoryUsage().external - settled) / 1024 ** 2;
  await sql.end();
  // Without the drain every query leaves its full QUERY_MB behind in the plain
  // socket: 4 x QUERY_MB here. JSC's conservative stack scan can keep one stale
  // result alive (one QUERY_MB, seen 1 in 5 runs), so the line sits at two.
  expect(grewMb).toBeLessThan(2 * QUERY_MB);
}, 60_000);
