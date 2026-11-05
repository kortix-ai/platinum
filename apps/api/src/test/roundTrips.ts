// SEQUENTIAL DATABASE ROUND TRIPS OF ONE CALL, for a test to pin.
//
// The same clock as scripts/cp-roundtrips.ts, for a single function instead of
// a whole route: every statement the call issues (postgres.js Query, so tagged
// templates, unsafe and every drizzle query) gets depth 1 + the highest depth
// among the call's statements that had already COMPLETED when it was sent.
// Statements sent together share a depth; one awaited after another is one
// deeper. Each reply is held back `latencyMs`, so "sent together" means sent
// before any of them could answer, as on prod (~14 ms a round trip).
//
//   const { result, rt } = await roundTrips(() => volMountsForCommand(db, ...));
//   expect(rt).toBe(2);
//
// Only statements issued inside `fn` (its AsyncLocalStorage context) count.
import { AsyncLocalStorage } from 'node:async_hooks';
import { dirname, join } from 'node:path';

type Stmt = { sql: string; depth: number };
type Trace = { clock: number; stmts: Stmt[]; latencyMs: number };
const als = new AsyncLocalStorage<Trace>();
let installed: Promise<void> | null = null;

function text(q: any): string {
  const parts: string[] = Array.isArray(q.strings) ? [...q.strings] : [String(q.strings ?? '')];
  return parts.map((p, i) => (i ? `$${i}` : '') + p).join('').replace(/\s+/g, ' ').trim().slice(0, 160);
}

function install(): Promise<void> {
  installed ??= (async () => {
    const queryModule = join(dirname(Bun.resolveSync('postgres', import.meta.dir)), 'query.js');
    const { Query } = await import(queryModule);
    const original = Query.prototype.handle;
    Query.prototype.handle = function (this: any) {
      if (!this.executed) {
        const t = als.getStore();
        if (t) {
          const s: Stmt = { sql: text(this), depth: t.clock + 1 };
          t.stmts.push(s);
          const resolve = this.resolve, reject = this.reject;
          const settle = (fn: (x: unknown) => void, x: unknown) => setTimeout(() => {
            if (s.depth > t.clock) t.clock = s.depth;
            fn(x);
          }, t.latencyMs);
          this.resolve = (x: unknown) => settle(resolve, x);
          this.reject = (x: unknown) => settle(reject, x);
        }
      }
      return original.call(this);
    };
  })();
  return installed;
}

/** Run `fn` and count the sequential round trips it waited for. */
export async function roundTrips<R>(fn: () => Promise<R>, latencyMs = 10): Promise<{ result: R; rt: number; stmts: Stmt[] }> {
  await install();
  const t: Trace = { clock: 0, stmts: [], latencyMs };
  const result = await als.run(t, fn);
  return { result, rt: t.clock, stmts: t.stmts };
}
