// The landing's price comparison (app/_landing/economics.tsx) names competitors and prices them from their published
// rates. On 2026-11-16 two rows were stale since the 07-23 research pass: Fly Sprites had halved its CPU and RAM rates
// (fly.io/sprites: "CPU at $0.0385/CPU-hour, RAM at $0.021875/GB-hour"; the page showed $0.07 and $0.04375, twice
// Sprites' real cost), and Vercel Sandbox gives 64 GB of disk, not 32. These tests keep the table the calculator prices
// with in step with the cited comment block, and the section's "most affordable" headline true for every spec a
// reader can pick. The Platinum row is pinned to the API's prices by apps/api/src/config.policy.test.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CPU_OPTS, DISK_OPTS, PROVIDERS, RAM_OPTS, monthly } from '../app/_landing/economics';

const SRC = readFileSync(join(import.meta.dirname, '..', 'app/_landing/economics.tsx'), 'utf8');

/** The comment block's rows: name, $/vCPU·hr, $/GB RAM·hr, disk $/GB·mo, free disk. */
function commentRows() {
  const rows = new Map<string, { cpu: number; ram: number; disk: number; free: number }>();
  const re = /^\/\/ {3}([A-Z][\w]*(?: [A-Z(][\w()]*)*)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?: \(see note\))?\s+(—|[\d.]+ (?:GB|TiB))\s/gm;
  for (const m of SRC.matchAll(re)) {
    const free = m[5] === '—' ? 0 : parseFloat(m[5]) * (m[5].endsWith('TiB') ? 1024 : 1);
    rows.set(m[1].trim(), { cpu: +m[2], ram: +m[3], disk: +m[4], free });
  }
  return rows;
}

test('every provider the calculator prices has the same rates as its cited row in the comment block', () => {
  const rows = commentRows();
  for (const p of PROVIDERS) {
    const name = [...rows.keys()].find((k) => k === p.name || k.startsWith(p.name + ' '));
    assert.ok(name, `${p.name} has a row in the comment block`);
    const row = rows.get(name!)!;
    assert.deepEqual(
      { cpu: p.rates.cpu, ram: p.rates.ram, disk: p.rates.disk, free: p.rates.diskFree ?? 0 },
      { cpu: row.cpu, ram: row.ram, disk: row.disk, free: p.hero ? 0 : row.free },
      `${p.name}: code and comment block disagree`,
    );
  }
  assert.equal(rows.size, PROVIDERS.length, 'no comment row without a priced provider');
});

test('the rates read from the vendors on 2026-11-16', () => {
  const by = Object.fromEntries(PROVIDERS.map((p) => [p.name, p]));
  assert.deepEqual(by['Fly Sprites'].rates, { cpu: 0.0385, ram: 0.021875, disk: 0.52 });
  assert.equal(by['Fly Sprites'].url, 'https://fly.io/sprites', 'sprites.dev only redirects there');
  assert.equal(by['Vercel Sandbox'].rates.diskFree, 64);
  assert.match(SRC, /Published list prices · verified Nov 2026 ·/);
});

test('Platinum is the cheapest row for every vCPU, RAM and disk a reader can pick', () => {
  const [platinum, ...others] = PROVIDERS;
  assert.equal(platinum.name, 'Platinum');
  for (const cpu of CPU_OPTS) for (const ram of RAM_OPTS) for (const disk of DISK_OPTS) {
    // Every cost is linear in sandboxes × hours, so one sandbox for one hour decides the order.
    const pt = monthly(platinum.rates, cpu, ram, disk, 1, 1);
    for (const o of others) {
      const c = monthly(o.rates, cpu, ram, disk, 1, 1);
      assert.ok(pt < c, `${cpu} vCPU / ${ram} GB / ${disk} GB: ${o.name} $${c.toFixed(4)}/h ≤ Platinum $${pt.toFixed(4)}/h`);
    }
  }
});
