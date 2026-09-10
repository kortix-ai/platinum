// The scheduler's runner-kind gate — the SQL twin of hostSupportsRuntime().
//
// Two implementations of one rule ("can this host execute this runtime") is a
// drift hazard, and drift here means a sandbox placed on a host that cannot run
// it. These tests hold the two together, and hold the gate INERT for microVMs:
// it ships before the backend that needs it, so "changes nothing today" is a
// property to prove, not an intention.
import { test, expect } from 'bun:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { hostRunnerKindGate } from './scheduler';
import { RUNTIMES, RUNNER_KINDS, DEFAULT_RUNTIME, DEFAULT_RUNNER_KINDS, hostSupportsRuntime } from './runtimes';

const render = (frag: any) => new PgDialect().sqlToQuery(frag).sql;

test('microvm falls to the default branch — the gate is inert on every host today', () => {
  const s = render(hostRunnerKindGate('microvm'));
  expect(s).toContain('runnerKinds');
  expect(s).toContain('jsonb_typeof');
  expect(s).toContain('jsonb_array_length');
  // A host that advertises nothing must still take microVM work.
  expect(s).toContain('ELSE true');
  // And that is exactly what the TS twin says about the same host.
  expect(hostSupportsRuntime({ metadata: null }, 'microvm')).toBe(true);
  expect(hostSupportsRuntime({ metadata: {} }, 'microvm')).toBe(true);
  expect(hostSupportsRuntime({ metadata: { runnerKinds: [] } }, 'microvm')).toBe(true);
});


test('an unknown runtime belongs on no host, in both implementations', () => {
  expect(render(hostRunnerKindGate('nonsense'))).toBe('false');
  expect(hostSupportsRuntime({ metadata: { runnerKinds: ['microvm'] } }, 'nonsense')).toBe(false);
});

test('the SQL and TS defaults come from the same constant, so they cannot drift', () => {
  // Every registered runtime: the gate's ELSE branch must agree with what
  // hostRunnerKinds() decides for a host that advertises nothing.
  for (const key of Object.keys(RUNTIMES)) {
    const kind = RUNTIMES[key].runnerKind;
    const expected = DEFAULT_RUNNER_KINDS.includes(kind) ? 'ELSE true' : 'ELSE false';
    expect(render(hostRunnerKindGate(key)), `${key} (runner ${kind})`).toContain(expected);
    expect(hostSupportsRuntime({ metadata: null }, key)).toBe(DEFAULT_RUNNER_KINDS.includes(kind));
  }
});


// ── the flip fence ──────────────────────────────────────────────────────────
//
// schedule() defaults runtime to microvm, and the relocation callers (failover,
// phantom-restore, auto-migrate) still rely on that default. That is harmless
// only while no non-microvm sandbox can exist — create 501s a 'planned'
// runtime. This test turns "remember to wire the rest" into a build break at
// the exact moment it stops being harmless.
const RELOCATION_SOURCES = ['reconciler.ts', join('api', 'sandboxes.ts')];
// seedBaker's placement builds a snapshot TEMPLATE, which is a microVM by
// construction — there is no sandbox row and no runtime to carry. Excluded on
// purpose rather than by omission.
const EXEMPT = ['seedBaker.ts'];

test('FENCE: flipping a second runtime to available requires the relocation callers to pass runtime', () => {
  const nonDefaultAvailable = Object.values(RUNTIMES)
    .filter((r) => r.key !== DEFAULT_RUNTIME && r.status === 'available');
  if (nonDefaultAvailable.length === 0) {
    // Nothing to enforce yet — but assert the premise itself, so this test
    // cannot quietly become a no-op if the registry is restructured.
    expect(Object.values(RUNTIMES).some((r) => r.key === DEFAULT_RUNTIME && r.status === 'available')).toBe(true);
    return;
  }
  const missing: string[] = [];
  for (const rel of RELOCATION_SOURCES) {
    const src = readFileSync(join(import.meta.dir, rel), 'utf8');
    const lines = src.split('\n');
    for (const marker of ['schedule({', 'scheduleOnHost(']) {
      let i = src.indexOf(marker);
      while (i >= 0) {
        const lineNo = src.slice(0, i).split('\n').length;
        // PROSE IS NOT A CALL SITE. These files explain themselves at length,
        // and several comments name scheduleOnHost() while describing what it
        // already did. Flagging those trains the reader to ignore this test,
        // which is worse than not having it. Narrow on purpose — only a line
        // that STARTS as a comment is skipped, so a real call with a trailing
        // comment is still caught.
        const trimmed = (lines[lineNo - 1] ?? '').trimStart();
        if (trimmed.startsWith('//') || trimmed.startsWith('*')) {
          i = src.indexOf(marker, i + 1);
          continue;
        }
        // The call's argument object: enough of it to see the fields listed.
        const window = src.slice(i, i + 600);
        if (!/\bruntime\b/.test(window)) {
          missing.push(`${rel}:${lineNo} (${marker})`);
        }
        i = src.indexOf(marker, i + 1);
      }
    }
  }
  expect(missing, `runtime '${nonDefaultAvailable.map((r) => r.key).join(', ')}' is bootable, but these `
    + `placement call sites still default to '${DEFAULT_RUNTIME}' — a non-microvm sandbox would be `
    + `relocated onto a host that cannot run it. Exempt by design: ${EXEMPT.join(', ')}.`).toEqual([]);
});

// ── the advertised-kinds contract ───────────────────────────────────────────

test('every registered runtime names a runner the heartbeat can actually advertise', () => {
  // A runtime whose runnerKind is not in RUNNER_KINDS could never be satisfied:
  // the heartbeat's zod enum would reject a host claiming it, so the gate would
  // refuse every host forever and the runtime would be unplaceable with no
  // error anywhere saying why.
  for (const [key, def] of Object.entries(RUNTIMES)) {
    expect(RUNNER_KINDS, `${key} names runner '${def.runnerKind}'`).toContain(def.runnerKind);
  }
});


test('DEFAULT_RUNNER_KINDS is what an unadvertised host gets, and it is a real kind', () => {
  for (const k of DEFAULT_RUNNER_KINDS) expect(RUNNER_KINDS).toContain(k);
  expect(DEFAULT_RUNNER_KINDS).toEqual(['microvm']);
});

// COVERAGE THAT LEFT WITH THE CELL RUNTIME. The cases removed here asserted on
// the cell runtime or its backend, neither of which this release ships. They are
// inapplicable rather than weakened, and are recoverable verbatim from the commit
// that removed them, and from main.
