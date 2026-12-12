// The sandbox state module is the one alphabet: these pin it against the
// places that publish or interpret it (the OpenAPI enum, the compat mapping,
// the host agent's reports) and pin the transition map's shape.

import { describe, expect, test } from 'bun:test';
import {
  API_ONLY_SANDBOX_STATES, API_SANDBOX_STATES, HOST_REPORTED_SANDBOX_STATES, SANDBOX_STATES,
  SANDBOX_TRANSITIONS, START_JOINABLE_STATES, START_TRANSIENT_STATES, TERMINAL_API_SANDBOX_STATES,
  canTransition, hostReportFromStates, isSandboxState,
} from './sandboxState';
import { toNeutralState } from './compat/core/state';

describe('the alphabet', () => {
  test('the public enum is every written state plus the three kept for clients, nothing else', () => {
    expect(new Set(API_SANDBOX_STATES)).toEqual(new Set([...SANDBOX_STATES, ...API_ONLY_SANDBOX_STATES]));
    expect(API_SANDBOX_STATES.length as number).toBe(SANDBOX_STATES.length + API_ONLY_SANDBOX_STATES.length);
    for (const s of API_ONLY_SANDBOX_STATES) expect(isSandboxState(s)).toBe(false);
  });

  test('the OpenAPI document publishes it, in its published order', async () => {
    const { COMPONENTS } = await import('./openapi/registry');
    expect((COMPONENTS.SandboxState as any).properties.state.enum).toEqual([
      'pending', 'provisioning', 'starting', 'running', 'stopping',
      'stopped', 'resuming', 'restoring', 'migrating', 'archiving',
      'archived', 'unarchiving', 'failed-provision',
      'failed-start', 'lost', 'deleted',
    ]);
  });

  test('every state the host agent reports is a written state', () => {
    for (const s of HOST_REPORTED_SANDBOX_STATES) expect(isSandboxState(s)).toBe(true);
    expect(isSandboxState('paused')).toBe(false);
    expect(isSandboxState('')).toBe(false);
  });

  test('a /start joins or waits on states it knows', () => {
    for (const s of [...START_JOINABLE_STATES, ...START_TRANSIENT_STATES]) expect(isSandboxState(s)).toBe(true);
  });
});

describe('the transition map', () => {
  test('every state has an entry; DELETE and restore-from-backup reach every state', () => {
    for (const s of SANDBOX_STATES) {
      expect(SANDBOX_TRANSITIONS[s]).toBeDefined();
      expect(canTransition(s, 'deleted')).toBe(true);
      expect(canTransition(s, 'restoring')).toBe(true);
    }
  });

  test('the claim give-backs are edges', () => {
    expect(canTransition('starting', 'stopped')).toBe(true);
    expect(canTransition('starting', 'failed-start')).toBe(true);
    expect(canTransition('unarchiving', 'archived')).toBe(true);
    expect(canTransition('unarchiving', 'stopped')).toBe(true);
  });

  test('an archive cannot be booted or failed without being unarchived', () => {
    expect(canTransition('archived', 'running')).toBe(false);
    expect(canTransition('archived', 'failed-start')).toBe(false);
    expect(canTransition('archived', 'stopped')).toBe(false);
    expect(canTransition('nonsense', 'stopped')).toBe(false);
  });

  test('a host report may not move a row out of an archive, and only archive completions end archiving', () => {
    for (const to of ['running', 'stopped', 'failed-start'] as const) {
      const from = hostReportFromStates(to)!;
      expect(from).not.toContain('archived');
      expect(from).not.toContain('archiving');
      expect(from).not.toContain('deleted');
      // The fenced paths a host legitimately lands on.
      expect(from).toContain('starting');
    }
    expect(hostReportFromStates('running')).toContain('stopping'); // a failed stop leaves it running
    expect(hostReportFromStates('stopped')).toContain('migrating');
    expect(hostReportFromStates('archived')).toEqual(['archiving']);
    expect(hostReportFromStates('deleted')).toEqual([...SANDBOX_STATES]);
    expect(hostReportFromStates('paused')).toBeNull();
    expect(hostReportFromStates('starting')).toBeNull();
  });
});

describe('compat: a client polling a box never waits on a state that will not move', () => {
  test('every failure state maps to error', () => {
    for (const s of TERMINAL_API_SANDBOX_STATES) {
      expect(toNeutralState(s)).toBe(s === 'deleted' ? 'deleted' : 'error');
    }
  });

  test('every written state has a mapping of its own', () => {
    // 'provisioning' is the default for unknown states, so only provisioning
    // itself may land there.
    for (const s of SANDBOX_STATES) {
      if (s !== 'provisioning') expect(toNeutralState(s)).not.toBe('provisioning');
    }
    expect(toNeutralState('unarchiving')).toBe('starting');
    expect(toNeutralState('migrating')).toBe('starting');
  });
});
