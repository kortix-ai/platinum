// THE GATE THAT STANDS BETWEEN A ROLLED-BACK HOST AND A DELETED SANDBOX.
//
// prod/archives has no lifecycle rule and the bucket was never versioned, so
// the tarball is the only copy unless the refs restore — and only a host
// running the reader can restore from refs. If this gate says yes while one
// host still knows nothing but `tar -xf`, every sandbox that lands on that host
// after its tarball is gone is simply lost.
//
// Stated as a fleet rather than arranged as one, the same split casGC uses for
// quarantineGate, because a safety decision should be testable without a fleet.
import { test, expect } from 'bun:test';
import { archiveReapGate, UNARCHIVE_REFS_WIRE_VERSION } from './archiveTarballReap';

const host = (id: string, v: number | null) => ({ id, agentVersion: 'git:abc1234', unarchiveRefsV: v });
const CUR = UNARCHIVE_REFS_WIRE_VERSION;

test('a fleet where every host can read refs is allowed', () => {
  expect(archiveReapGate([host('h1', CUR), host('h2', CUR), host('h3', CUR + 1)])).toEqual({ ok: true });
});

test('AN EMPTY FLEET IS NOT A GREEN LIGHT', () => {
  // Either every host is down — no hurry to reclaim — or this CP cannot see
  // the fleet, which is when it is least entitled to delete the only copy.
  const g = archiveReapGate([]);
  expect(g.ok).toBe(false);
  expect((g as any).reason).toContain('no ready/draining hosts');
});

test('ONE lagging host refuses the whole fleet, and is named', () => {
  const g = archiveReapGate([host('h1', CUR), host('h-old', CUR - 1), host('h3', CUR)]);
  expect(g.ok).toBe(false);
  // A refusal an operator cannot act on becomes noise they learn to skip.
  expect((g as any).reason).toContain('h-old');
  expect((g as any).reason).toContain(`need unarchiveRefsV>=${CUR}`);
  expect((g as any).reason).toContain('roll the host-agent');
});

test('ABSENT reads as 0 — a rolled-back agent loses the capability', () => {
  // hosts.unarchive_refs_v is REPLACED from every beat with absent => 0
  // precisely so this is reachable. Treating null as "probably fine" is how a
  // reaper keeps deleting after the fleet has rolled backwards.
  const g = archiveReapGate([host('h1', CUR), host('h-null', null)]);
  expect(g.ok).toBe(false);
  expect((g as any).reason).toContain('h-null');
  expect((g as any).reason).toContain('v0');
});

test('the refusal names at most five hosts, then elides', () => {
  const many = Array.from({ length: 9 }, (_, i) => host(`h${i}`, 0));
  const g = archiveReapGate(many);
  expect(g.ok).toBe(false);
  expect((g as any).reason).toContain('9 of 9');
  expect((g as any).reason).toContain('…');
});

test('the CP constant and the host-agent constant must be bumped together', () => {
  // A CP that requires more than any shipped agent advertises stalls the reaper
  // for ever; one that requires less deletes against a reader that is not there.
  expect(UNARCHIVE_REFS_WIRE_VERSION).toBeGreaterThanOrEqual(1);
  const go = Bun.file(`${import.meta.dir}/../../../hosts/host-agent/cmd/host-agent/snapshot_s3.go`);
  return go.text().then((src) => {
    const m = src.match(/const UnarchiveRefsWireVersion = (\d+)/);
    expect(m).not.toBeNull();
    expect(Number(m![1])).toBe(UNARCHIVE_REFS_WIRE_VERSION);
  });
});
