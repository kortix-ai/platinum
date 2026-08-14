// Fence for the cloud-hypervisor identity the heartbeat carries.
//
// 2026-08-14: CH patch 0004 was merged at 12:28 UTC (#654) and reached no host.
// It could not — NOTHING ROLLS CLOUD-HYPERVISOR. infra/deploy-hosts.sh has zero
// CH logic and infra/ch/install.sh runs only when a host is first provisioned,
// so all three prod boxes were still executing binaries written 2026-06-19,
// 2026-08-03 and 2026-08-05, none of which contained the patch. They had also
// drifted apart from each other (ams-1 4643976 bytes / sha 0ebb9e0c; ams-2 and
// ams-3 byte-identical at 4629384 / 7c44cefd). Nothing in this database could
// have said so, because the VMM had no identity to be stale.
//
// This suite pins the plumbing end to end, because the failure it replaces is
// a signal that exists and never arrives.
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SRC   = readFileSync(join(import.meta.dir, 'hosts.ts'), 'utf8');
const AGENT = readFileSync(
  join(import.meta.dir, '../../../../hosts/host-agent/cmd/host-agent/main.go'), 'utf8');

test('the heartbeat body accepts a CH identity, and it is optional', () => {
  const body = SRC.slice(SRC.indexOf('const HeartbeatBody'), SRC.indexOf('const CompleteBody'));
  expect(body).toContain('ch: z.object(');
  // Optional => an agent that predates the field still validates. A required
  // field here would 400 every un-rolled host's heartbeat and take the fleet
  // out mid-roll.
  expect(/ch: z\.object\(\{[\s\S]*?\}\)\.optional\(\)/.test(body)).toBe(true);
});

test('a beat carrying ONLY the CH identity still reaches the metadata write', () => {
  // The metadata block is guarded by a big disjunction. A field missing from it
  // is parsed, accepted, and silently dropped — which is the same shape as the
  // signal never existing at all. Pinned against THAT guard line specifically,
  // and without its trailing `) {`, so adding a later field to the disjunction
  // does not fail this test for a reason that has nothing to do with it.
  const guard = SRC.split('\n').find((l) => l.includes('if (body.cpuUsedPct !== undefined'));
  expect(guard).toBeDefined();
  expect(guard).toContain('|| body.ch !== undefined');
});

test('an absent identity DELETES the key rather than latching the last one', () => {
  // The load-bearing half. Every other assignment in that block only ever
  // writes, so a host rolled back to an agent that does not report this would
  // keep displaying the sha256 and patch set it last sent — a stale artifact
  // identity, i.e. exactly the failure the field exists to end. `mem_used_pct`
  // has the same treatment for the same reason, documented above it.
  expect(SRC).toMatch(/if \(body\.ch !== undefined\) md\.ch = body\.ch;\s*\n\s*else delete md\.ch;/);
});

test('the host-agent sends the key the control plane parses', () => {
  // The repo has done this exact thing before: the writer said `md.load1` and
  // the reader said `metadata->>'loadAvg1'`, so the scheduler's load gate never
  // fired for months with a test pinning the wrong side. Both halves of this
  // one are in the repo, so pin both.
  expect(AGENT).toContain('body["ch"] = map[string]any{');
  const beat = AGENT.slice(AGENT.indexOf('body["ch"] = map[string]any{'));
  const zod  = SRC.slice(SRC.indexOf('ch: z.object('));
  for (const k of ['sha256', 'patches', 'missing']) {
    expect(beat).toContain(`"${k}":`);   // Go side
    expect(zod).toContain(`${k}:`);      // zod side
  }
});

test('the identity is sent on EVERY beat, not the 30 s branch', () => {
  // The 30 s branch (tick%6) is for near-immutable bulk like templatePresence.
  // This key must not ride it: the CP deletes the key on any beat that omits
  // it, so a field sent one beat in six would spend five of them absent. It is
  // ~120 bytes and chIdent() caches against the binary's size+mtime, so the
  // cost of sending it always is one stat.
  const idx  = AGENT.indexOf('body["ch"] = map[string]any{');
  const gate = AGENT.indexOf('if tick%6 == 0 {');
  expect(idx).toBeGreaterThan(0);
  expect(gate).toBeGreaterThan(0);
  expect(idx).toBeLessThan(gate);
});
