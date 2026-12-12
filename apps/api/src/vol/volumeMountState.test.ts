// The mount state machine's tables agree with the column's CHECK, and the
// guarded write refuses a move the machine has no edge for.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { canMoveMount, guardedMountUpdate, MOUNT_STATES, MOUNT_TRANSITIONS, type MountState } from './volumeMountState';

test('the state set is the CHECK volume_mounts_state_ck, and every edge lands on a state', () => {
  const schema = readFileSync(new URL('../db/schema.ts', import.meta.url), 'utf8');
  const ck = schema.match(/volume_mounts_state_ck', sql`\$\{t\.state\} in \(([^)]*)\)/);
  expect(ck).not.toBeNull();
  expect(ck![1]!.split(',').map((s) => s.trim().replace(/'/g, '')).sort()).toEqual([...MOUNT_STATES].sort());
  for (const [from, tos] of Object.entries(MOUNT_TRANSITIONS)) {
    expect(MOUNT_STATES).toContain(from as MountState);
    for (const to of tos) expect(MOUNT_STATES).toContain(to);
  }
  expect(MOUNT_TRANSITIONS.unmounted).toEqual([]);
});

test('a guarded write refuses a move the machine has no edge for, before it reaches the database', () => {
  expect(canMoveMount('parked', 'pending')).toBe(true);
  expect(canMoveMount('unmounted', 'mounted')).toBe(false);
  const ex = { update: () => { throw new Error('reached the database'); } };
  expect(() => guardedMountUpdate(ex, 'vm_x', ['unmounted'], { state: 'mounted' })).toThrow('may not move');
  expect(() => guardedMountUpdate(ex, 'vm_x', [], { state: 'mounted' })).toThrow('no from-state');
});
