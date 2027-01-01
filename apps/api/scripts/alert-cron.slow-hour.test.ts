// One hour of the 2 min timer (30 runs): each slow check is SENT 10 times, every
// other check 30 times (kortix-ai/platinum#3290). Uses only run(), gather() and
// readConfig(), which main also exports, so the same file runs against main's
// alert-cron.ts and fails there: main sends every slow check on all 30 runs.
import { test, expect } from 'bun:test';
import { gather, run, readConfig } from './alert-cron';

/** A postgres.js stand-in: a check query counts as sent only when awaited, and
 *  the alert.last_good_metrics row survives between runs, as region_state does. */
function hourDb() {
  const sent: string[] = [];
  let lastGood: unknown;
  const sqlFor = (keys: string[] | undefined) => {
    let i = 0;
    const lazy = (key: string) => {
      let done = false;
      const p: any = {
        execute() { if (!done) { done = true; sent.push(key); } return p; },
        then(res: any, rej: any) { p.execute(); return Promise.resolve([{ n: 0 }]).then(res, rej); },
        catch(rej: any) { return p.then(undefined, rej); },
        finally(f: any) { return p.then((v: any) => { f(); return v; }, (e: any) => { f(); throw e; }); },
        cancel() {},
      };
      return p;
    };
    const fn: any = (strings: TemplateStringsArray, ...v: any[]) => {
      if (!Array.isArray((strings as any)?.raw)) return { __fragment: strings };
      const q = strings.join('?').replace(/\s+/g, ' ').trim();
      if (q === 'select 1') return Promise.resolve([{ ok: 1 }]);
      if (q.startsWith('WITH marker AS')) return Promise.resolve([]);
      if (q.startsWith("SELECT value FROM region_state WHERE key = 'alert.last_good_metrics'"))
        return Promise.resolve(lastGood ? [{ value: lastGood }] : []);
      if (q.includes("'alert.last_good_metrics'")) { lastGood = v[0]; return Promise.resolve([]); }
      const key = keys?.[i++];
      return key === undefined ? Promise.resolve([]) : lazy(key);
    };
    fn.json = (x: unknown) => x;
    return fn;
  };
  return { sent, sqlFor };
}

test('an hour of 2 min runs sends each slow check 10 times, every other check 30 times', async () => {
  const cfg = readConfig({});
  const db = hourDb();
  const keys: string[] = (await gather(db.sqlFor(undefined), cfg)).keys;
  const t0 = Date.parse('2026-11-13T00:00:00Z');
  for (let r = 0; r < 30; r++) {
    const now = new Date(t0 + r * 120_000);
    await run(db.sqlFor(keys), cfg, { now: () => now, host: () => 'cp-test', sleep: async () => {}, post: async () => {} });
  }
  const sends = (k: string) => db.sent.filter((s) => s === k).length;
  expect(sends('billingSampleCeilingPct')).toBe(10);
  expect(sends('segmentInvariantBreaches')).toBe(10);
  expect(sends('billingUnsettledStorageSec')).toBe(10);
  expect(sends('billingUnsettledComputeSec')).toBe(30);   // the cheap arm (18-57 ms on prod) stays every run
  expect(sends('silentHosts')).toBe(30);
});
