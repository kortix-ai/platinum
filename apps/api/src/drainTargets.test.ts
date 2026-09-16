import { describe, expect, test } from 'bun:test';
import { DRAIN_TARGET_DISK_MAX_PCT, hostDiskPct, rankDrainTargets } from './drainTargets';

const host = (id: string, diskPct: number | null, cpu = 0) => ({
  id,
  metadata: {
    cpu_used_pct: cpu,
    ...(diskPct === null ? {} : { diskUsage: { fsTotalBytes: 1000, fsAvailBytes: 1000 - diskPct * 10 } }),
  },
});

describe('rankDrainTargets', () => {
  test('the emptiest disk goes first, not the idlest CPU — the node-6 pile-up', () => {
    const node1 = host('node-1', 71, 40);
    const node6 = host('node-6', 84, 5);
    const node4 = host('node-4', 81, 20);
    expect(rankDrainTargets([node6, node4, node1]).map((h) => h.id)).toEqual(['node-1', 'node-4', 'node-6']);
  });

  test('CPU breaks a disk tie', () => {
    expect(rankDrainTargets([host('busy', 70, 50), host('idle', 70, 5)]).map((h) => h.id)).toEqual(['idle', 'busy']);
  });

  test(`a host at or over ${DRAIN_TARGET_DISK_MAX_PCT} % is not a target while another host has room`, () => {
    const ranked = rankDrainTargets([host('full', DRAIN_TARGET_DISK_MAX_PCT, 0), host('fuller', 92, 0), host('room', 60, 90)]);
    expect(ranked.map((h) => h.id)).toEqual(['room']);
  });

  test('when every host is over the line, all stay, emptiest first — a drain must not stall', () => {
    expect(rankDrainTargets([host('a', 92), host('b', 88)]).map((h) => h.id)).toEqual(['b', 'a']);
  });

  test('a host that never reported disk usage counts as full: passed over while another has room, kept when none does', () => {
    expect(rankDrainTargets([host('unknown', null), host('known', 50)]).map((h) => h.id)).toEqual(['known']);
    expect(rankDrainTargets([host('unknown', null), host('full', 95)]).map((h) => h.id)).toEqual(['full', 'unknown']);
    expect(rankDrainTargets([host('unknown', null)]).map((h) => h.id)).toEqual(['unknown']);
  });

  test('hostDiskPct reads the heartbeat shape and refuses nonsense', () => {
    expect(hostDiskPct(host('h', 25))).toBeCloseTo(25);
    expect(hostDiskPct(host('h', null))).toBeNull();
    expect(hostDiskPct({ id: 'h', metadata: { diskUsage: { fsTotalBytes: 0, fsAvailBytes: 0 } } })).toBeNull();
  });

  test('does not mutate the input', () => {
    const input = [host('b', 80), host('a', 20)];
    rankDrainTargets(input);
    expect(input.map((h) => h.id)).toEqual(['b', 'a']);
  });
});
