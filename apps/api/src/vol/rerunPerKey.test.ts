// N flush reports for one volume cost at most two recomputes in a row, and each
// report still waits for a recompute that started after its own delete
// (fastack.ts rerunPerKey). Prod 2026-11-10: every report of a busy Kortix
// volume ran its own ~14 s recompute, queued on the volume's row lock while
// holding a request-pool connection.
import { expect, test } from 'bun:test';
import { rerunPerKey } from './fastack';

function gate() {
  let open!: () => void;
  const p = new Promise<void>((r) => { open = r; });
  return { p, open };
}

test('calls during a run share one rerun; the rerun starts after the run ends', async () => {
  const once = rerunPerKey();
  const starts: number[] = [];
  const gates = [gate(), gate()];
  let runs = 0;
  const fn = () => { const i = runs++; starts.push(i); return gates[i]!.p; };

  const first = once('vol_a', fn);
  await new Promise((r) => setTimeout(r, 5));
  expect(runs).toBe(1);

  const joined = Array.from({ length: 10 }, () => once('vol_a', fn));
  await new Promise((r) => setTimeout(r, 5));
  expect(runs).toBe(1); // nothing new starts while the first runs

  let firstDone = false, joinedDone = false;
  first.then(() => { firstDone = true; });
  Promise.all(joined).then(() => { joinedDone = true; });
  gates[0]!.open();
  await first;
  await new Promise((r) => setTimeout(r, 5));
  expect(firstDone).toBe(true);
  expect(runs).toBe(2);       // one rerun for all ten
  expect(joinedDone).toBe(false); // the ten wait for the rerun, which started after them
  gates[1]!.open();
  await Promise.all(joined);
  expect(runs).toBe(2);
});

test('a call after the rerun started gets a new one; keys are independent', async () => {
  const once = rerunPerKey();
  let runs = 0;
  const g = [gate(), gate(), gate()];
  const fn = () => g[runs++]!.p;
  const a1 = once('a', fn);
  const b1 = once('b', fn);
  await new Promise((r) => setTimeout(r, 5));
  expect(runs).toBe(2); // a and b run side by side
  g[0]!.open(); g[1]!.open();
  await Promise.all([a1, b1]);
  const a2 = once('a', fn);
  await new Promise((r) => setTimeout(r, 5));
  expect(runs).toBe(3); // idle again: a later call runs at once
  g[2]!.open();
  await a2;
});

test('a failed run rejects its callers and does not block the next', async () => {
  const once = rerunPerKey();
  let n = 0;
  const failing = once('k', async () => { n++; throw new Error('boom'); });
  await expect(failing).rejects.toThrow('boom');
  await once('k', async () => { n++; });
  expect(n).toBe(2);
});
