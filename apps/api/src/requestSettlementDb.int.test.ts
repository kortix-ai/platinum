import { afterAll, beforeAll, expect } from 'bun:test';
import { sql } from 'drizzle-orm';
import postgres from 'postgres';
import { RequestSettlementDatabase, RequestSettlementDeadlineError, RequestSettlementDatabaseClosedError } from './requestSettlementDb';
import { DB_READY, dbTest } from './test/integration';
import { url } from './db/client';

// A real TCP relay: after a successful Postgres handshake it can black-hole
// server packets while leaving the client socket established. This reproduces
// the failure a connect timeout cannot cover.
function postgresRelay(target: URL) {
  let blackhole = false;
  let accepted = 0;
  const peers = new WeakMap<any, any>();
  const pending = new WeakMap<any, Uint8Array[]>();
  const listener = Bun.listen({
    hostname: '127.0.0.1', port: 0,
    socket: {
      open(client) {
        accepted++;
        pending.set(client, []);
        Promise.resolve(Bun.connect({
          hostname: target.hostname, port: Number(target.port || 5432),
          socket: {
            open(upstream) {
              peers.set(client, upstream);
              for (const chunk of pending.get(client) ?? []) upstream.write(chunk);
              pending.delete(client);
            },
            data(_upstream, chunk) { if (!blackhole) client.write(chunk); },
            close() { try { client.end(); } catch {} },
            error() { try { client.end(); } catch {} },
          },
        })).catch(() => { try { client.end(); } catch {} });
      },
      data(client, chunk) {
        const upstream = peers.get(client);
        if (upstream) upstream.write(chunk);
        else pending.get(client)?.push(new Uint8Array(chunk));
      },
      close(client) { try { peers.get(client)?.end(); } catch {} },
      error(client) { try { peers.get(client)?.end(); } catch {} },
    },
  });
  return { port: listener.port, stop: () => listener.stop(true), setBlackhole: (v: boolean) => { blackhole = v; }, accepted: () => accepted };
}

let relay: ReturnType<typeof postgresRelay> | undefined;
let settlement: RequestSettlementDatabase | undefined;

beforeAll(() => {
  if (!DB_READY) return;
  const target = new URL(url);
  relay = postgresRelay(target);
  const relayUrl = new URL(url);
  relayUrl.hostname = '127.0.0.1'; relayUrl.port = String(relay.port);
  settlement = new RequestSettlementDatabase(relayUrl.toString(), 300);
});
afterAll(async () => { await settlement?.close(); relay?.stop(); });

dbTest('a black-holed established settlement transaction destroys its owned socket and the next transaction gets a fresh connection', async () => {
  // Establish a real authenticated Postgres connection through the relay.
  await settlement!.transaction(tx => tx.execute(sql`SELECT 1`).then(() => undefined));
  const before = relay!.accepted();
  relay!.setBlackhole(true);
  const started = Date.now();
  await expect(settlement!.transaction(tx => tx.execute(sql`SELECT 1`).then(() => undefined)))
    .rejects.toBeInstanceOf(RequestSettlementDeadlineError);
  expect(Date.now() - started).toBeLessThan(1_500);
  // The timer killed the *actual* backend socket, not merely our promise: no
  // transaction from this owned pool remains open on the real Postgres server.
  const inspect = postgres(url, { max: 1, prepare: false });
  try {
    const [row] = await inspect`SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE application_name = ${`platinum-cp-requests-${process.pid}`}
        AND state IN ('active', 'idle in transaction')`;
    expect(Number(row.n)).toBe(0);
  } finally { await inspect.end({ timeout: 0 }); }
  relay!.setBlackhole(false);
  await settlement!.transaction(tx => tx.execute(sql`SELECT 1`).then(() => undefined));
  expect(relay!.accepted()).toBeGreaterThan(before);
  await settlement!.close();
  await expect(settlement!.transaction(tx => tx.execute(sql`SELECT 1`).then(() => undefined)))
    .rejects.toBeInstanceOf(RequestSettlementDatabaseClosedError);
});
