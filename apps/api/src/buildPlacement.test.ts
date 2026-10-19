// Template build placement (buildPlacement.ts).
//
// giga L10 on the load lane, 2026-10-18: 8 concurrent builds all went to one of
// two ready hosts, because the pick was "newest heartbeat" and the whole burst
// arrived inside one heartbeat window. Each build's own work was unchanged
// (buildActiveMs 10.0-11.0 s vs 10.0 s solo); the 3x was the wait for that
// host's 2 build slots, in four waves of ~8 s.
import { test, expect, describe, beforeEach } from 'bun:test';
import {
  BUILD_RESERVATION_SETTLE_MS,
  BUILD_RESERVATION_TTL_MS,
  type BuildHostCandidate,
  chooseAndReserveBuildHost,
  chooseBuildHost,
  reservedBuilds,
  resetBuildReservations,
  settleBuild,
} from './buildPlacement';

const host = (id: string, o: Partial<BuildHostCandidate> = {}): BuildHostCandidate => ({
  id, region: 'fr-par-1', fresh: true, cordoned: false, liveBuilds: 0, heartbeatMs: 1_000, ...o,
});

beforeEach(() => resetBuildReservations());

describe('the L10 burst', () => {
  test('8 simultaneous picks over 2 idle hosts split 4/4, not 8/0', () => {
    // Every request read the same counts (0, 0) before any of them enqueued:
    // that is what a burst looks like. .228 heartbeated last, so the old
    // ordering sent all eight there.
    const fleet = [host('h228', { heartbeatMs: 2_000 }), host('h233', { heartbeatMs: 1_000 })];
    const now = 10_000;
    const got = Array.from({ length: 8 }, () => chooseAndReserveBuildHost(fleet, now)!.id);
    expect(got.filter((h) => h === 'h228').length).toBe(4);
    expect(got.filter((h) => h === 'h233').length).toBe(4);
  });

  test('a burst over prod-shaped 5 hosts never stacks a host past ceil(n/5)', () => {
    const fleet = ['a', 'b', 'c', 'd', 'e'].map((id, i) => host(id, { heartbeatMs: 1_000 + i }));
    for (const n of [5, 8, 23, 40]) {
      resetBuildReservations();
      const per = new Map<string, number>();
      for (let i = 0; i < n; i++) {
        const id = chooseAndReserveBuildHost(fleet, 10_000)!.id;
        per.set(id, (per.get(id) ?? 0) + 1);
      }
      expect(Math.max(...per.values())).toBe(Math.ceil(n / 5));
      expect(Math.min(...per.values())).toBe(Math.floor(n / 5));
    }
  });

  test('committed builds count: a host already running builds is filled last', () => {
    const fleet = [host('busy', { liveBuilds: 3, heartbeatMs: 9_000 }), host('idle', { liveBuilds: 0 })];
    const got = Array.from({ length: 4 }, () => chooseAndReserveBuildHost(fleet, 10_000)!.id);
    // idle takes three before the two are level, then the newer heartbeat breaks the tie.
    expect(got).toEqual(['idle', 'idle', 'idle', 'busy']);
  });
});

describe('the older preferences still come first', () => {
  test('a cordoned host loses to a busier healthy one', () => {
    const pick = chooseBuildHost([
      host('cordoned', { cordoned: true, liveBuilds: 0, heartbeatMs: 9_000 }),
      host('healthy', { liveBuilds: 6 }),
    ]);
    expect(pick!.id).toBe('healthy');
  });

  test('a cordoned host is still used when it is the only one', () => {
    expect(chooseBuildHost([host('only', { cordoned: true })])!.id).toBe('only');
  });

  test('a fresh heartbeat beats an idle tolerated-stale host', () => {
    const pick = chooseBuildHost([
      host('stale', { fresh: false, liveBuilds: 0 }),
      host('fresh', { fresh: true, liveBuilds: 5 }),
    ]);
    expect(pick!.id).toBe('fresh');
  });

  test('equal load: the newest heartbeat wins, as before', () => {
    const pick = chooseBuildHost([host('old', { heartbeatMs: 1_000 }), host('new', { heartbeatMs: 2_000 })]);
    expect(pick!.id).toBe('new');
  });

  test('no candidates: null, and nothing is reserved', () => {
    expect(chooseAndReserveBuildHost([], 10_000)).toBeNull();
  });
});

describe('reservations', () => {
  test('a pick that never enqueues (dedup, quota, error) stops counting after the TTL', () => {
    chooseAndReserveBuildHost([host('h')], 0);
    expect(reservedBuilds('h', BUILD_RESERVATION_TTL_MS - 1)).toBe(1);
    expect(reservedBuilds('h', BUILD_RESERVATION_TTL_MS)).toBe(0);
  });

  test('once the command is committed, the reservation lasts only the settle window', () => {
    chooseAndReserveBuildHost([host('h')], 0);
    chooseAndReserveBuildHost([host('h')], 0);
    settleBuild('h', 100);
    // One of the two now ends at 100 + settle; the other keeps its TTL.
    expect(reservedBuilds('h', 100 + BUILD_RESERVATION_SETTLE_MS - 1)).toBe(2);
    expect(reservedBuilds('h', 100 + BUILD_RESERVATION_SETTLE_MS)).toBe(1);
    settleBuild('h', 200);
    expect(reservedBuilds('h', 200 + BUILD_RESERVATION_SETTLE_MS)).toBe(0);
  });

  test('settling a host with nothing reserved is a no-op', () => {
    settleBuild('nobody', 0);
    expect(reservedBuilds('nobody', 0)).toBe(0);
  });

  test('the settle window is short next to the TTL, or committed builds would be double-counted', () => {
    expect(BUILD_RESERVATION_SETTLE_MS * 10).toBeLessThanOrEqual(BUILD_RESERVATION_TTL_MS);
  });
});
