// A DURABLE OBJECT NAMESPACE, over node:sqlite.
//
// Small on purpose: enough of the runtime for a binding to be exercised as the
// real one would be — idFromName gives a stable id, one object per name, each
// with its OWN SQLite — and nothing more.
import { DatabaseSync } from "node:sqlite";

export function makeNamespace(Class, env = {}) {
  const objects = new Map();
  const ns = {
    idFromName: (name) => ({ name, toString: () => name }),
    idFromString: (s) => ({ name: s, toString: () => s }),
    newUniqueId: () => ({ name: `u${Math.random().toString(36).slice(2)}`, toString() { return this.name; } }),
    get(id) {
      const name = String(id);
      if (!objects.has(name)) {
        const db = new DatabaseSync(":memory:");
        const sql = {
          exec: (q, ...a) => {
            const st = db.prepare(q);
            return /^\s*SELECT/i.test(q) ? st.all(...a) : (st.run(...a), []);
          },
        };
        const state = { storage: { sql }, id };
        objects.set(name, { instance: new Class(state, { ...env, SELF: ns }), db });
      }
      const held = objects.get(name);
      return { fetch: (url, init) => held.instance.fetch(new Request(url, init)) };
    },
  };
  return ns;
}
