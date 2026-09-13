// THE ONE LIMITER THAT NEEDED A RESTART TO RETUNE.
//
// rateLimit.ts states the contract in its own words:
//
//   "Env knobs are read PER CALL, never cached at module load. Every number here
//    is an incident dial: an operator who has to restart the CP to loosen a
//    limiter that is mis-tuned during a flood has no escape hatch at all."
//
// The per-IP spawn bucket was the sole exception, and it was the worst possible
// one — the limiter most likely to be mis-tuned during a spawn flood was the one
// that needed a control-plane restart to fix, and restarting a control plane
// mid-flood is precisely what an operator cannot afford. The asymmetry was also
// invisible: the per-ORG axis sitting beside it in the same call
// (limits.spawn_org_*) was already live config, so the pair looked uniform.
//
//     const SPAWN_RATE_PER_S = parseFloat(process.env.PT_SPAWN_RATE_PER_S ?? '5');
//     const SPAWN_BURST      = parseInt(process.env.PT_SPAWN_BURST       ?? '20');
//
// A second, quieter consequence of the bare parse: a garbage value became NaN,
// and a bucket asked to admit NaN per second at a NaN burst behaves according to
// arithmetic nobody chose.

import { expect, test, beforeEach, afterEach } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { envFloat, envInt } from './rateLimit';

const SAVED = { r: process.env.PT_SPAWN_RATE_PER_S, b: process.env.PT_SPAWN_BURST };
beforeEach(() => { delete process.env.PT_SPAWN_RATE_PER_S; delete process.env.PT_SPAWN_BURST; });
afterEach(() => {
  for (const [k, v] of [['PT_SPAWN_RATE_PER_S', SAVED.r], ['PT_SPAWN_BURST', SAVED.b]] as const) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});

// The accessors as api/sandboxes.ts defines them. Restated here rather than
// imported because they are module-private there; the source guard below is what
// keeps the two in step.
const spawnRatePerS = () => envFloat('PT_SPAWN_RATE_PER_S', 5);
const spawnBurst = () => envInt('PT_SPAWN_BURST', 20);

test('both spawn knobs are read per call, so a flood can be retuned without a restart', () => {
  expect(spawnRatePerS()).toBe(5);
  expect(spawnBurst()).toBe(20);

  // The operator loosens both, mid-incident, with no restart.
  process.env.PT_SPAWN_RATE_PER_S = '250.5';
  process.env.PT_SPAWN_BURST = '4000';
  expect(spawnRatePerS()).toBe(250.5);
  expect(spawnBurst()).toBe(4000);

  // …and tightens them again, still with no restart.
  process.env.PT_SPAWN_RATE_PER_S = '0.5';
  process.env.PT_SPAWN_BURST = '1';
  expect(spawnRatePerS()).toBe(0.5);
  expect(spawnBurst()).toBe(1);
});

test('zero still disables the per-IP bucket specifically', () => {
  // Documented behaviour worth keeping: behind a NAT every client shares one
  // source IP, so the operator zeroes the IP axis and leaves the org axis doing
  // the useful work. Zero must survive the per-call read as zero, not be
  // mistaken for "unset, use the default".
  process.env.PT_SPAWN_RATE_PER_S = '0';
  process.env.PT_SPAWN_BURST = '0';
  expect(spawnRatePerS()).toBe(0);
  expect(spawnBurst()).toBe(0);
});

test('a garbage value falls back to the default instead of becoming NaN', () => {
  // `parseFloat('banana')` is NaN, and a token bucket given NaN per second at a
  // NaN burst admits or refuses by accident.
  process.env.PT_SPAWN_RATE_PER_S = 'banana';
  process.env.PT_SPAWN_BURST = '';
  expect(Number.isNaN(spawnRatePerS())).toBe(false);
  expect(spawnRatePerS()).toBe(5);
  expect(spawnBurst()).toBe(20);
  // A negative rate is not a looser limit, it is a broken one.
  process.env.PT_SPAWN_RATE_PER_S = '-3';
  expect(spawnRatePerS()).toBe(5);
});

test('envFloat keeps fractional rates, which envInt would silently truncate', () => {
  // The per-IP rate is a rate, not a count: 0.5/s is a legitimate setting and
  // parseInt would make it 0 — which reads as "disabled", the opposite.
  process.env.PT_SPAWN_RATE_PER_S = '0.5';
  expect(envFloat('PT_SPAWN_RATE_PER_S', 5)).toBe(0.5);
  expect(envInt('PT_SPAWN_RATE_PER_S', 5)).toBe(0);
});

// ── source guard ────────────────────────────────────────────────────────────
// The accessors live in api/sandboxes.ts, a module that cannot be imported
// without the whole route tree. Pin the shape that matters: no module-load
// capture of either knob.
test('neither spawn knob is captured at module load', () => {
  const SRC = readFileSync(join(import.meta.dir, 'api/sandboxes.ts'), 'utf8');
  // The exact defect, pinned so it cannot return: a top-level const assigned
  // from process.env for either knob.
  expect(SRC, 'PT_SPAWN_RATE_PER_S must not be captured in a module-load const')
    .not.toMatch(/^const\s+\w+\s*=\s*parse(Float|Int)\(process\.env\.PT_SPAWN_RATE_PER_S/m);
  expect(SRC, 'PT_SPAWN_BURST must not be captured in a module-load const')
    .not.toMatch(/^const\s+\w+\s*=\s*parse(Float|Int)\(process\.env\.PT_SPAWN_BURST/m);
  // And they are read through rateLimit.ts's own helpers, so the contract lives
  // in one place rather than being re-derived per call site.
  expect(SRC).toContain("envFloat('PT_SPAWN_RATE_PER_S'");
  expect(SRC).toContain("envInt('PT_SPAWN_BURST'");
  // The call site passes the accessors, not captured values.
  expect(SRC).toContain('spawnRatePerS(), spawnBurst()');
});

test('the contract rateLimit.ts states is still stated there', () => {
  // The reason these are functions is written down in that file. If the comment
  // goes, the next author has no way to know the rule existed.
  const RL = readFileSync(join(import.meta.dir, 'rateLimit.ts'), 'utf8');
  expect(RL).toContain('read PER CALL');
  expect(RL).toContain('no escape hatch');
  expect(RL).toContain('export function envFloat');
  expect(RL).toContain('export function envInt');
});
