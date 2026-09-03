// A DURABLE OBJECT NAMESPACE, over node:sqlite.
//
// Small on purpose: enough of the runtime for a binding to be exercised as the
// real one would be — idFromName gives a stable id, one object per name, each
// with its OWN SQLite — and nothing more.
import { DatabaseSync } from "node:sqlite";

export function makeNamespace(Class, env = {}) {
  const objects = new Map();
  const all = () => [...objects.keys()];
  const ns = {
    idFromName: (name) => ({ name, toString: () => name }),
    idFromString: (s) => ({ name: s, toString: () => s }),
    newUniqueId: () => ({ name: `u${Math.random().toString(36).slice(2)}`, toString() { return this.name; } }),
    get(id) {
      const name = String(id);
      if (!objects.has(name)) {
        const db = new DatabaseSync(":memory:");
        // A CURSOR, NOT AN ARRAY.
        //
        // celld hands a Durable Object a SqlStorageCursor: iterable, with
        // toArray(), consumed ONCE, and with none of an array's methods. This
        // double used to return a plain array, which is permissive in three
        // ways at once — a store could call .map() on a result, or read it
        // twice, and pass every claim here while returning nothing (or
        // throwing) in a real cell.
        //
        // Same class of gap as the agent harness had. Fixed here before it
        // costs anything rather than after.
        const cursor = (rows, q) => {
          let spent = false;
          const consume = (how) => {
            if (spent) throw new Error(`SQL cursor consumed twice (${how}) — a real cell returns nothing the second time: ${String(q).slice(0, 70)}`);
            spent = true;
            return rows;
          };
          return { toArray: () => consume("toArray"), [Symbol.iterator]: function* () { yield* consume("iteration"); } };
        };
        const sql = {
          exec: (q, ...a) => {
            const st = db.prepare(q);
            return /^\s*SELECT/i.test(q) ? cursor(st.all(...a), q) : (st.run(...a), cursor([], q));
          },
        };
        // Alarms, because a queue's delivery is alarm-driven and a harness
        // without them can only test the parts that do not move.
        const held = { db, alarmAt: null };
        const state = {
          storage: {
            sql,
            setAlarm: async (at) => { held.alarmAt = at; },
            getAlarm: async () => held.alarmAt,
            deleteAlarm: async () => { held.alarmAt = null; },
          },
          id,
        };
        // SELF defaults to the namespace itself, but never overrides one the caller
        // supplied — a queue's store reaches its CONSUMER through SELF, and
        // clobbering it here made every delivery a 404 that looked like a
        // consumer that was never called.
        held.instance = new Class(state, { SELF: ns, ...env });
        objects.set(name, held);
      }
      const held = objects.get(name);
      return {
        fetch: (url, init) => held.instance.fetch(new Request(url, init)),
        /** Fire any alarm that is due, the way the runtime would. */
        async tick(now = Date.now()) {
          if (held.alarmAt === null || held.alarmAt > now) return false;
          held.alarmAt = null;
          await held.instance.alarm?.();
          return true;
        },
        get alarmAt() { return held.alarmAt; },
      };
    },
  };
  // Run every due alarm until nothing is left to fire, so a test can settle a
  // queue rather than guess how many ticks it needs. Bounded: an alarm that
  // re-arms itself forever is a bug, and a harness that loops forever hides it.
  ns.settle = async (rounds = 50, now = () => Date.now()) => {
    let fired = 0;
    for (let i = 0; i < rounds; i++) {
      let any = false;
      for (const name of all()) if (await ns.get({ toString: () => name }).tick(now())) { any = true; fired++; }
      if (!any) return fired;
    }
    throw new Error(`alarms never settled after ${rounds} rounds`);
  };
  return ns;
}
