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
import { archiveReapGate, DISK_ONLY_UNARCHIVE_WIRE_VERSION, UNARCHIVE_REFS_WIRE_VERSION } from './archiveTarballReap';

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

test('the CP constants and the host-agent constant must be bumped together', () => {
  // A CP that requires more than any shipped agent advertises stalls the reaper
  // for ever; one that requires less deletes against a reader that is not there.
  //
  // Two CP requirements read the one host constant. v2 (disk-only restores,
  // archiveMemoryDrop.ts) is a superset of v1 (refs restores, this reaper), so
  // the host advertises the highest one and the reaper keeps asking for 1: a
  // reaper that asked for 2 would refuse, and the skip-tarball path stop
  // skipping, on the day this CP deployed and until every host rolled.
  expect(UNARCHIVE_REFS_WIRE_VERSION).toBe(1);
  expect(DISK_ONLY_UNARCHIVE_WIRE_VERSION).toBe(2);
  const go = Bun.file(`${import.meta.dir}/../../../hosts/host-agent/cmd/host-agent/snapshot_s3.go`);
  return go.text().then((src) => {
    const m = src.match(/const UnarchiveRefsWireVersion = (\d+)/);
    expect(m).not.toBeNull();
    expect(Number(m![1])).toBe(Math.max(UNARCHIVE_REFS_WIRE_VERSION, DISK_ONLY_UNARCHIVE_WIRE_VERSION));
  });
});

test('the archive memory drop asks the fleet for disk-only restores, not for refs restores', () => {
  const v1 = [host('a', 1), host('b', 1)];
  const mixed = [host('a', 2), host('b', 1)];
  const v2 = [host('a', 2), host('b', 2)];
  // The tarball reaper's question is unchanged by the v2 roll...
  expect(archiveReapGate(v1).ok).toBe(true);
  expect(archiveReapGate(mixed).ok).toBe(true);
  // ...while the drop waits for the last host.
  expect(archiveReapGate(v1, DISK_ONLY_UNARCHIVE_WIRE_VERSION).ok).toBe(false);
  const g = archiveReapGate(mixed, DISK_ONLY_UNARCHIVE_WIRE_VERSION);
  expect(g.ok).toBe(false);
  expect((g as any).reason).toContain('need unarchiveRefsV>=2');
  expect((g as any).reason).toContain('b(v1');
  expect(archiveReapGate(v2, DISK_ONLY_UNARCHIVE_WIRE_VERSION).ok).toBe(true);
  expect(archiveReapGate([], DISK_ONLY_UNARCHIVE_WIRE_VERSION).ok).toBe(false);
});
