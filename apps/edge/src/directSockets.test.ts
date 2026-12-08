// What the direct listener reports to its control plane (directSockets.ts): every open socket in
// every round, paged, so none loses its lease for being one too many; and every request served,
// carried past the per-sync limit instead of dropped (security review of #4305).
import { test, expect } from 'bun:test';
import { makeDirectSockets, SYNC_MAX_GROUPS, SYNC_MAX_SERVED_PER_SANDBOX } from './directSockets';

const sock = (fullId: string, token: string) => {
  const s = { data: { direct: { fullId, port: 3000, token, leaseUntil: 0 } }, closed: 0, close() { this.closed++; } };
  return s as typeof s & { data: { direct: { leaseUntil: number } } };
};

test('more open sockets than one report holds: paged, every one confirmed, none expired', () => {
  let t = 1_000;
  const reg = makeDirectSockets({ leaseMs: 30_000, now: () => t, log: () => {} });
  const all = Array.from({ length: SYNC_MAX_GROUPS + 500 }, (_, i) => sock('sbx_A', `tok-${i}`));
  for (const s of all) expect(reg.register(s as any)).toBe(true);
  t += 20_000;
  const pages = reg.takeReports();
  expect(pages.length).toBe(2);
  expect(pages.map((p) => p.report.sockets.length)).toEqual([SYNC_MAX_GROUPS, 500]);
  for (const p of pages) reg.applySync(p, []);
  t += 20_000; // 40 s after registering: only a report could have kept them
  expect(reg.expireLeases()).toBe(0);
  expect(all.every((s) => s.closed === 0)).toBe(true);
});

test('requests served past the per-sync limit are carried to the next report, never dropped', () => {
  const reg = makeDirectSockets({ leaseMs: 30_000, log: () => {} });
  reg.noteServed('sbx_A', 2.5 * SYNC_MAX_SERVED_PER_SANDBOX);
  const sent: number[] = [];
  for (let i = 0; i < 4; i++) sent.push(reg.takeReports()[0]?.report.served['sbx_A'] ?? 0);
  expect(sent).toEqual([SYNC_MAX_SERVED_PER_SANDBOX, SYNC_MAX_SERVED_PER_SANDBOX, SYNC_MAX_SERVED_PER_SANDBOX / 2, 0]);
  // A failed report gives its counts back.
  reg.noteServed('sbx_B', 7);
  const p = reg.takeReports()[0]!;
  reg.failSync(p);
  expect(reg.takeReports()[0]!.report.served).toEqual({ sbx_B: 7 });
});
