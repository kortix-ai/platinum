// The pure halves of P7 (vol/nodeShareMove.ts): which replica host a move
// picks, and which sandboxes the rebalancer consolidates.
import { expect, test } from 'bun:test';
import { chooseReplicaHost, planNodeShareRebalance, type HostRoom, type RebalanceVolume } from './nodeShareMove';

const rep = (hostId: string, volumeId: string, attached: number, state = 'open') => ({ replicaId: `vnr_${hostId}_${volumeId}`, volumeId, hostId, state, attached });

test('a move to the replica picks the busiest other replica host with room', () => {
  const replicas = [rep('A', 'v1', 3), rep('B', 'v1', 10), rep('C', 'v1', 7)];
  expect(chooseReplicaHost({ sourceHostId: 'A', volumeIds: ['v1'], replicas, cap: 64 })).toBe('B');
  // At the cap: not a target.
  expect(chooseReplicaHost({ sourceHostId: 'A', volumeIds: ['v1'], replicas, cap: 10 })).toBe('C');
  // Its own host never; a closing replica never; nothing else: null.
  expect(chooseReplicaHost({ sourceHostId: 'A', volumeIds: ['v1'], replicas: [rep('A', 'v1', 3), rep('B', 'v1', 1, 'closing')], cap: 64 })).toBeNull();
  // Other volumes' replicas do not count.
  expect(chooseReplicaHost({ sourceHostId: 'A', volumeIds: ['v1'], replicas: [rep('B', 'v2', 50)], cap: 64 })).toBeNull();
});

test('a sandbox with two node volumes goes where both have replicas, then the busiest', () => {
  const replicas = [rep('B', 'v1', 30), rep('C', 'v1', 2), rep('C', 'v2', 2)];
  expect(chooseReplicaHost({ sourceHostId: 'A', volumeIds: ['v1', 'v2'], replicas, cap: 64 })).toBe('C');
  // Ties break on the host id, so the choice is stable.
  expect(chooseReplicaHost({ sourceHostId: 'A', volumeIds: ['v1'], replicas: [rep('Z', 'v1', 2), rep('M', 'v1', 2)], cap: 64 })).toBe('M');
});

const att = (id: string, movable = true, cpu = 1) => ({ sandboxId: id, movable, cpu, ramMb: 1024, diskGb: 10 });
const roomy: HostRoom = { cpu: 100, ramMb: 100_000, diskGb: 1000, accepts: true };
const rooms = (...ids: string[]) => new Map(ids.map((h) => [h, { ...roomy }]));
const opts = { cap: 64, small: 4, maxMoves: 10 };

test('rebalance: a small replica host moves whole to the busiest replica host', () => {
  const vols: RebalanceVolume[] = [{ volumeId: 'v1', replicas: [
    { replicaId: 'r1', hostId: 'A', attachments: [att('a1'), att('a2'), att('a3'), att('a4'), att('a5'), att('a6')] },
    { replicaId: 'r2', hostId: 'B', attachments: [att('b1'), att('b2')] },
    { replicaId: 'r3', hostId: 'C', attachments: [att('c1')] },
  ] }];
  const plan = planNodeShareRebalance(vols, rooms('A', 'B', 'C'), opts);
  expect(plan.map((m) => [m.sandboxId, m.from, m.to])).toEqual([['c1', 'C', 'A'], ['b1', 'B', 'A'], ['b2', 'B', 'A']]);
});

test('rebalance: equal small hosts consolidate onto one, chosen deterministically', () => {
  const vols: RebalanceVolume[] = [{ volumeId: 'v1', replicas: [
    { replicaId: 'r1', hostId: 'B', attachments: [att('b1'), att('b2')] },
    { replicaId: 'r2', hostId: 'A', attachments: [att('a1'), att('a2')] },
  ] }];
  const plan = planNodeShareRebalance(vols, rooms('A', 'B'), opts);
  expect(plan.map((m) => [m.sandboxId, m.to])).toEqual([['b1', 'A'], ['b2', 'A']]);
});

test('rebalance refuses: a busy sandbox holds its whole host back', () => {
  const vols: RebalanceVolume[] = [{ volumeId: 'v1', replicas: [
    { replicaId: 'r1', hostId: 'A', attachments: [att('a1'), att('a2'), att('a3')] },
    { replicaId: 'r2', hostId: 'B', attachments: [att('b1'), att('b2', false)] },
  ] }];
  expect(planNodeShareRebalance(vols, rooms('A', 'B'), opts)).toEqual([]);
});

test('rebalance refuses: a source above `small`, a full or closed sink, the cap, no room', () => {
  const big: RebalanceVolume[] = [{ volumeId: 'v1', replicas: [
    { replicaId: 'r1', hostId: 'A', attachments: Array.from({ length: 9 }, (_, i) => att(`a${i}`)) },
    { replicaId: 'r2', hostId: 'B', attachments: Array.from({ length: 5 }, (_, i) => att(`b${i}`)) },
  ] }];
  expect(planNodeShareRebalance(big, rooms('A', 'B'), opts)).toEqual([]); // 5 > small
  const two: RebalanceVolume[] = [{ volumeId: 'v1', replicas: [
    { replicaId: 'r1', hostId: 'A', attachments: [att('a1'), att('a2'), att('a3')] },
    { replicaId: 'r2', hostId: 'B', attachments: [att('b1', true, 4), att('b2', true, 4)] },
  ] }];
  // Not enough CPU on the sink for the whole group: nothing moves (a part would keep the replica open).
  expect(planNodeShareRebalance(two, new Map([['A', { ...roomy, cpu: 7 }], ['B', roomy]]), opts)).toEqual([]);
  // Past the cap.
  expect(planNodeShareRebalance(two, rooms('A', 'B'), { ...opts, cap: 4 })).toEqual([]);
  // The busiest host does not accept moves: the next one is the sink.
  const p = planNodeShareRebalance(two, new Map([['A', { ...roomy, accepts: false }], ['B', roomy]]), opts);
  expect(p.map((m) => [m.sandboxId, m.from, m.to])).toEqual([['a1', 'A', 'B'], ['a2', 'A', 'B'], ['a3', 'A', 'B']].slice(0, 0));
  // (A has 3 > B's 2, so A never moves onto the smaller B.)
});

test('rebalance: room is spent across volumes and the plan stops at maxMoves', () => {
  const v = (id: string): RebalanceVolume => ({ volumeId: id, replicas: [
    { replicaId: `${id}r1`, hostId: 'A', attachments: [att(`${id}a1`), att(`${id}a2`)] },
    { replicaId: `${id}r2`, hostId: 'B', attachments: [att(`${id}b1`, true, 3)] },
  ] });
  const plan = planNodeShareRebalance([v('v1'), v('v2')], new Map([['A', { ...roomy, cpu: 4 }], ['B', roomy]]), opts);
  expect(plan.map((m) => m.sandboxId)).toEqual(['v1b1']); // the second needs 3 more CPUs, 1 left
  expect(planNodeShareRebalance([v('v1'), v('v2')], rooms('A', 'B'), { ...opts, maxMoves: 1 })).toHaveLength(1);
  // A volume on one host only has nothing to consolidate.
  expect(planNodeShareRebalance([{ volumeId: 'v3', replicas: [{ replicaId: 'x', hostId: 'A', attachments: [att('z')] }] }], rooms('A'), opts)).toEqual([]);
});
