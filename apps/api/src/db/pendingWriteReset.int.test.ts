// A socket that closes with a write still queued must not leave that write
// behind for the next socket (patches/postgres@3.4.9.patch, closed()/terminate()).
//
// postgres.js sends a small payload on the next setImmediate. closed() cancels
// that immediate but kept both the bytes and the timer handle, and write() only
// schedules a flush when the handle is null. So every later connect on that
// Connection queued its StartupMessage (or SSLRequest) behind the dead socket's
// bytes and sent nothing: CONNECT_TIMEOUT after connect_timeout, again and
// again, one pool slot at a time. Prod 2026-10-30: serial
// `write CONNECT_TIMEOUT ...:5432` about five seconds apart, for hours, against
// a database that answered fresh connects in 150 ms.
import { expect } from 'bun:test';
import net from 'node:net';
import postgres from 'postgres';
import { dbTest } from '../test/integration';
import { url } from './client';

dbTest('a close that lands before the deferred flush does not stall the next connect', async () => {
  const u = new URL(url);
  let last: net.Socket | null = null;
  const pg = postgres(url, {
    max: 1, connect_timeout: 2, onnotice() {},
    // Our own socket, so the test can deliver the close inside the window. In
    // production the server's FIN does this when it is read in the same poll
    // phase as the callback that issued the statement.
    socket: () => new Promise<net.Socket>((resolve, reject) => {
      const s = net.connect(Number(u.port || 5432), u.hostname, () => resolve(s));
      s.once('error', reject);
      last = s;
    }),
  } as any); // `socket` is a runtime option the 3.4.9 typings omit
  try {
    await pg`SELECT 1`;
    for (let round = 0; round < 3; round++) {
      const inflight = pg`SELECT ${round}::int AS r`.then(() => 'resolved', (e) => String(e?.code));
      // The statement is written after a microtask; its bytes now wait on the
      // setImmediate flush.
      await null; await null; await null;
      const s = last!;
      s.emit('close', false);
      s.destroy();
      expect(await inflight).toBe('CONNECTION_CLOSED');
      const t = performance.now();
      expect(await pg`SELECT ${round}::int AS x`).toEqual([{ x: round }] as any);
      expect(performance.now() - t).toBeLessThan(1000);
    }
  } finally {
    await pg.end({ timeout: 1 });
  }
}, 30_000);
