import { describe, expect, test } from 'bun:test';
import {
  STORAGE_NODE_ADMIN_SETTABLE_STATES,
  STORAGE_NODE_STATES,
  isStorageNodeState,
  storageNodeAcceptsPlacement,
  storageNodeCanTransition,
  storageNodeNextStates,
  storageNodeShouldServeData,
} from './storageNodeState';

describe('storage node state machine', () => {
  test('the alphabet matches the CHECK constraint in migration 0103', () => {
    // Deliberately written out rather than imported: this asserts the two
    // copies agree, and importing one of them would assert nothing at all.
    expect([...STORAGE_NODE_STATES]).toEqual([
      'registering', 'joining', 'ready', 'degraded', 'draining', 'offline', 'disabled', 'removed',
    ]);
  });

  test('registration joins, it does not go straight to serving', () => {
    expect(storageNodeCanTransition('registering', 'joining')).toBe(true);
    expect(storageNodeCanTransition('registering', 'ready')).toBe(false);
    expect(storageNodeCanTransition('joining', 'ready')).toBe(true);
  });

  test('ready and degraded are reversible in both directions', () => {
    expect(storageNodeCanTransition('ready', 'degraded')).toBe(true);
    expect(storageNodeCanTransition('degraded', 'ready')).toBe(true);
  });

  test('draining is reversible; disabled is not', () => {
    expect(storageNodeCanTransition('ready', 'draining')).toBe(true);
    expect(storageNodeCanTransition('draining', 'ready')).toBe(true);
    // /disable revoked every credential the node had, so any edge out of it
    // except retirement would produce a row that looks live and can never beat.
    for (const to of STORAGE_NODE_STATES) {
      if (to === 'disabled' || to === 'removed') continue;
      expect(storageNodeCanTransition('disabled', to)).toBe(false);
    }
    expect(storageNodeCanTransition('disabled', 'removed')).toBe(true);
  });

  test('removed is absorbing — a retired id is never reanimated', () => {
    expect(storageNodeNextStates('removed')).toEqual([]);
    for (const to of STORAGE_NODE_STATES) {
      if (to === 'removed') continue;
      expect(storageNodeCanTransition('removed', to)).toBe(false);
    }
  });

  test('an offline box comes back through joining, never straight to ready', () => {
    expect(storageNodeCanTransition('offline', 'joining')).toBe(true);
    expect(storageNodeCanTransition('offline', 'ready')).toBe(false);
    expect(storageNodeCanTransition('offline', 'degraded')).toBe(false);
  });

  test('every state may be re-asserted, so a retry is idempotent not a 409', () => {
    for (const s of STORAGE_NODE_STATES) expect(storageNodeCanTransition(s, s)).toBe(true);
  });

  test('an unknown state on either side is refused, never assumed', () => {
    expect(storageNodeCanTransition('ready', 'retired')).toBe(false);
    expect(storageNodeCanTransition('zombie', 'ready')).toBe(false);
    expect(isStorageNodeState('ready')).toBe(true);
    expect(isStorageNodeState('zombie')).toBe(false);
    expect(isStorageNodeState(undefined)).toBe(false);
  });

  test('every state an admin may PATCH into is a real state, and none is terminal', () => {
    const settable: readonly string[] = STORAGE_NODE_ADMIN_SETTABLE_STATES;
    for (const s of settable) {
      expect(isStorageNodeState(s)).toBe(true);
      // Retirement has its own routes and its own audit actions; a PATCH that
      // could reach it would make the trail ambiguous about how a node went.
      expect(s === 'disabled' || s === 'removed').toBe(false);
    }
  });

  test('serving and placement are different questions', () => {
    // Nothing is at risk either way — object storage holds every byte (ADR-002)
    // — so this is about not failing requests already in flight. A draining or
    // degraded node that hung up mid-response would turn an orderly withdrawal
    // into errors for callers who could simply have been served.
    expect(storageNodeShouldServeData('ready')).toBe(true);
    expect(storageNodeShouldServeData('degraded')).toBe(true);
    expect(storageNodeShouldServeData('draining')).toBe(true);
    expect(storageNodeShouldServeData('joining')).toBe(false);
    expect(storageNodeShouldServeData('disabled')).toBe(false);

    expect(storageNodeAcceptsPlacement('ready')).toBe(true);
    for (const s of STORAGE_NODE_STATES) {
      if (s === 'ready') continue;
      expect(storageNodeAcceptsPlacement(s)).toBe(false);
    }
  });
});
