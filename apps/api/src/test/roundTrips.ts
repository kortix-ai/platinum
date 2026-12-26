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
// The count must not depend on how fast the machine is, so a reply also waits
// for every statement of its depth or lower that has not answered yet: a slow
// one (its connection still opening) would else let a parallel branch run ahead
// and push the count up. The wait ends after MAX_HOLD_MS, for a statement that
// can only answer once a held one's caller goes on (a row lock, a full pool).
// The driver's own type lookup on a new connection is not the call's: not counted.
//
//   const { result, rt } = await roundTrips(() => volMountsForCommand(db, ...));
//   expect(rt).toBe(2);
//
// Only statements issued inside `fn` (its AsyncLocalStorage context) count.
import { AsyncLocalStorage } from 'node:async_hooks';
import { dirname, join } from 'node:path';

type Stmt = { sql: string; depth: number };
type Trace = { clock: number; stmts: Stmt[]; latencyMs: number; unanswered: Set<Stmt>; held: Set<() => void> };
const MAX_HOLD_MS = 1000;
/** postgres.js fetchArrayTypes, sent by the driver on each connection it opens. */
const DRIVER_TYPES = /^select b\.oid, b\.typarray from pg_catalog\.pg_type /;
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
        const sql = t ? text(this) : '';
        if (t && !DRIVER_TYPES.test(sql)) {
          const s: Stmt = { sql, depth: t.clock + 1 };
          t.stmts.push(s);
          t.unanswered.add(s);
          const resolve = this.resolve, reject = this.reject;
          const settle = (fn: (x: unknown) => void, x: unknown) => {
            t.unanswered.delete(s);
            const release = () => {
              clearTimeout(cap);
              t.held.delete(tryRelease);
              setTimeout(() => {
                if (s.depth > t.clock) t.clock = s.depth;
                fn(x);
              }, t.latencyMs);
            };
            const tryRelease = () => { if (![...t.unanswered].some((u) => u.depth <= s.depth)) release(); };
            const cap = setTimeout(release, MAX_HOLD_MS);
            t.held.add(tryRelease);
            for (const f of [...t.held]) f();
          };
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
  const t: Trace = { clock: 0, stmts: [], latencyMs, unanswered: new Set(), held: new Set() };
  const result = await als.run(t, fn);
  return { result, rt: t.clock, stmts: t.stmts };
}
