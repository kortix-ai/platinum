// The sweep must not move chunks somewhere the fleet cannot follow.
//
// THE FAILURE THIS PREVENTS
// The S3 chunk sweep stopped deleting orphans and started MOVING them into a
// sibling chunks-trash/ prefix, on the argument that a misjudged chunk is then
// recoverable: a reader that still needs it looks in the trash and is served
// (cas/materialize.go, "served from quarantine").
//
// That argument holds only where the reader exists. It ships in the host-agent,
// which rolls separately from the control plane, and until a host carries it
// "quarantined" and "deleted" are the same thing to that host — with the added
// insult that the bytes were sitting right there.
//
// Measured on the real fleet, 2026-08-08: prod had already quarantined 109,963
// objects (107 GiB), the first at 15:37 on 2026-08-07, while the host roll that
// taught hosts to read the trash landed at 19:24 that evening. Nothing enforced
// the ordering — it held because a person remembered it, and the runbook for it
// opens with the words "after the host rollout". A new host install, a
// rollback, or a second region each break that quietly.
import { describe, test, expect } from 'bun:test';
import { quarantineGate, quarantineInBatches, QUARANTINE_READER_STATES as READER_STATES, CAS_TRASH_WIRE_VERSION as V } from './casGC';

const h = (id: string, casTrashV: number | null, agentVersion = 'git:abc1234') =>
  ({ id, casTrashV, agentVersion });

describe('quarantine gate', () => {
  test('a fleet that all reads the trash may be swept', () => {
    expect(quarantineGate([h('a', V), h('b', V)]).ok).toBe(true);
  });

  test('a NEWER host does not block — only lagging ones do', () => {
    // A half-rolled fleet where some boxes are already ahead is the normal
    // steady state during a deploy, not a fault.
    expect(quarantineGate([h('a', V), h('b', V + 1)]).ok).toBe(true);
  });

  test('ONE host on an older agent closes the gate, and is named', () => {
    const g = quarantineGate([h('good', V), h('h_old', 0, 'git:deadbee')]);
    expect(g.ok).toBe(false);
    // An operator who cannot tell WHICH box to roll cannot act on the refusal.
    expect(g.reason).toContain('h_old');
    expect(g.reason).toContain('git:deadbee');
  });

  test('a host that never reported the field (NULL) counts as lagging', () => {
    // Absent ⇒ 0 is the whole rollback contract; a NULL column on a row written
    // before the migration must read the same way, not as "assume fine".
    expect(quarantineGate([h('a', null)]).ok).toBe(false);
  });

  test('an empty fleet is refused, not waved through', () => {
    // Either every host is down — no hurry to reclaim — or this CP cannot see
    // the fleet, which is when it is least entitled to move data.
    const g = quarantineGate([]);
    expect(g.ok).toBe(false);
    expect(g.reason).toContain('no ready/draining hosts');
  });

  test('the reason stays readable on a big lagging fleet', () => {
    const g = quarantineGate(Array.from({ length: 40 }, (_, i) => h(`host_${i}`, 0)));
    expect(g.ok).toBe(false);
    expect(g.reason).toContain('40 of 40');
    // Truncated, so a 200-host fleet does not produce an alert nobody reads.
    expect(g.reason!.length).toBeLessThan(500);
  });
});

// A gate check is a statement about an instant. A sweep is not an instant.
//
// Prod's has been moving objects across two days. Checking once up front
// licenses every move that follows it — including the ones after an agent rolls
// back mid-sweep, or after an operator returns a quarantined host to service on
// an old build. Both are ordinary events during a fleet roll, which is exactly
// when a sweep is most likely to be running.
describe('the gate is re-asked while the sweep runs', () => {
  const keys = Array.from({ length: 1200 }, (_, i) => `local/chunks/aa/${i}`);
  const sizes = keys.map(() => 1024);

  test('a fleet that stays healthy moves everything', async () => {
    const r = await quarantineInBatches({
      keys, sizes, batchSize: 500, concurrency: 4,
      gate: async () => ({ ok: true }),
      move: async () => true,
    });
    expect(r.moved).toBe(1200);
    expect(r.stoppedBy).toBeUndefined();
  });

  test('a host downgrading mid-sweep stops the LATER batches', async () => {
    let checks = 0;
    const r = await quarantineInBatches({
      keys, sizes, batchSize: 500, concurrency: 4,
      // Open for the first batch, closed from then on — an agent rolled back.
      gate: async () => (++checks <= 1 ? { ok: true } : { ok: false, reason: 'host_x rolled back to v0' }),
      move: async () => true,
    });
    expect(r.moved).toBe(500);          // the licensed batch, and no more
    expect(r.stoppedBy).toContain('host_x');
  });

  test('a gate closed from the start moves nothing at all', async () => {
    let moves = 0;
    const r = await quarantineInBatches({
      keys, sizes, batchSize: 500, concurrency: 4,
      gate: async () => ({ ok: false, reason: 'no ready/draining hosts' }),
      move: async () => { moves++; return true; },
    });
    expect(moves).toBe(0);
    expect(r.moved).toBe(0);
  });

  test('the gate is asked once per batch, not once per run', async () => {
    let checks = 0;
    await quarantineInBatches({
      keys, sizes, batchSize: 500, concurrency: 4,
      gate: async () => { checks++; return { ok: true }; },
      move: async () => true,
    });
    expect(checks).toBe(3); // 1200 keys / 500
  });
});

describe('states that can become active are counted', () => {
  // The SQL half is covered in the int suite; this pins the intent so nobody
  // narrows the list back to ready+draining without meeting this sentence.
  test('quarantined and verifying are reader states', () => {
    // `quarantined` is operator-set and sticky — one dashboard click from
    // ready. `verifying` is where a rollback lands: a host re-registers into
    // it, and nothing says it did so on a current binary.
    expect(READER_STATES).toContain('quarantined');
    expect(READER_STATES).toContain('verifying');
    // Still excluded: a box that is not answering must not wedge the sweep.
    expect(READER_STATES).not.toContain('lost');
    expect(READER_STATES).not.toContain('gone');
    // And one with no agent yet has no opinion to offer.
    expect(READER_STATES).not.toContain('installing');
  });
});
