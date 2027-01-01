import { drizzle } from 'drizzle-orm/postgres-js';
import type { PostgresJsTransaction } from 'drizzle-orm/postgres-js';
import postgres, { type Sql } from 'postgres';
import * as schema from './db/schema';
import { egressOption } from './db/egressMeter';
import { REQUEST_SETTLEMENT_DB_MAX } from './db/poolSize';

type DrizzleTx = PostgresJsTransaction<typeof schema, any>;

/** A private, max-one connection for request settlement.
 *
 * This deliberately does not share the application pool: when a database or
 * network path black-holes a transaction, its deadline destroys only this
 * client's socket. The next flush lazily gets a new connection.
 */
export class RequestSettlementDeadlineError extends Error {
  readonly code = 'REQUEST_SETTLEMENT_DEADLINE';
  constructor(readonly timeoutMs: number) {
    super(`request settlement transaction deadline exceeded (${timeoutMs}ms)`);
    this.name = 'RequestSettlementDeadlineError';
  }
}

export class RequestSettlementDatabaseClosedError extends Error {
  readonly code = 'REQUEST_SETTLEMENT_CLOSED';
  constructor() {
    super('request settlement database is closed');
    this.name = 'RequestSettlementDatabaseClosedError';
  }
}

export class RequestSettlementDatabase {
  private client: Sql | undefined;
  private database: ReturnType<typeof drizzle<typeof schema>> | undefined;
  private closed = false;

  constructor(private readonly url: string, readonly timeoutMs = 3_000) {}

  private current(): { client: Sql; database: ReturnType<typeof drizzle<typeof schema>> } {
    if (this.closed) throw new RequestSettlementDatabaseClosedError();
    if (!this.client || !this.database) {
      const client = postgres(this.url, {
        max: REQUEST_SETTLEMENT_DB_MAX, connect_timeout: Math.ceil(this.timeoutMs / 1000), idle_timeout: 30,
        max_lifetime: 1800, prepare: false, ...egressOption('requests'),
        connection: { application_name: `platinum-cp-requests-${process.pid}` } as any,
      });
      this.client = client;
      this.database = drizzle(client, { schema });
    }
    return { client: this.client, database: this.database };
  }

  private invalidate(client: Sql): void {
    if (this.client === client) {
      this.client = undefined;
      this.database = undefined;
    }
  }

  async transaction<T>(callback: (tx: DrizzleTx) => Promise<T>): Promise<T> {
    const { client, database } = this.current();
    let expired = false;
    let rejectDeadline!: (reason: Error) => void;
    const deadline = new Promise<never>((_, reject) => { rejectDeadline = reject; });
    const timer = setTimeout(async () => {
      expired = true;
      this.invalidate(client);
      // postgres-js treats timeout:0 as an immediate transport destroy. It
      // rejects the active transaction and all requests queued on this owned
      // max-one client, rather than leaving a hidden hung checkout behind.
      try { await client.end({ timeout: 0 }); } catch {}
      rejectDeadline(new RequestSettlementDeadlineError(this.timeoutMs));
    }, this.timeoutMs);
    const work = database.transaction(callback as any);
    // A deadline can win the race before postgres-js delivers its socket error.
    // Observe the late rejection so it cannot become an unhandled rejection.
    void work.catch(() => {});
    try {
      return await Promise.race([work, deadline]) as T;
    } catch (error) {
      if (expired) throw new RequestSettlementDeadlineError(this.timeoutMs);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    const client = this.client;
    this.client = undefined;
    this.database = undefined;
    if (client) await client.end({ timeout: 0 });
  }
}
