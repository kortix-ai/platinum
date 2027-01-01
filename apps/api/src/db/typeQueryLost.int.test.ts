// A new socket fetches the array types on a query no caller holds. A backend
// ended just as the socket opens (FATAL right behind the startup's
// ReadyForQuery) fails that query with nobody to tell: it must not surface as
// an unhandled rejection, which bun's runner fails a file for. The statement
// that opened the socket hears the FATAL itself.
import { expect } from 'bun:test';
import postgres from 'postgres';
import { connect, createServer } from 'node:net';
import { dbTest } from '../test/integration';
import { url } from './client';

const startupDone = Buffer.from([0x5a, 0, 0, 0, 5, 0x49]); // ReadyForQuery, idle
function fatal(): Buffer {
  const body = Buffer.from('SFATAL\0C57P01\0Mterminating connection due to administrator command\0\0');
  const head = Buffer.alloc(5);
  head[0] = 0x45; // ErrorResponse
  head.writeUInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
}

dbTest('a backend ended as its socket opens rejects nothing no one holds', async () => {
  const target = new URL(url);
  let ended = 0;
  const proxy = createServer((client) => {
    const server = connect(Number(target.port || 5432), target.hostname);
    client.on('data', (b) => { server.write(b); });
    server.on('data', (b: Buffer) => {
      if (ended === 0 && b.subarray(-6).equals(startupDone)) {
        ended++;
        client.end(Buffer.concat([b, fatal()]));
        server.destroy();
        return;
      }
      client.write(b);
    });
    client.on('error', () => server.destroy());
    server.on('error', () => client.destroy());
    client.on('close', () => server.destroy());
    server.on('close', () => client.destroy());
  });
  await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
  const via = new URL(url);
  via.hostname = '127.0.0.1';
  via.port = String((proxy.address() as { port: number }).port);
  const pg = postgres(via.toString(), { max: 1, ssl: false, onnotice() {} });
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => { unhandled.push(e); };
  process.on('unhandledRejection', onUnhandled);
  try {
    const e: any = await pg.begin((t) => t`SELECT 1`).catch((err) => err);
    expect(ended).toBe(1);
    expect(e?.code).toBe('57P01');
    await Bun.sleep(100);
    expect(unhandled).toEqual([]);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    await pg.end({ timeout: 1 });
    proxy.close();
  }
}, 15_000);
