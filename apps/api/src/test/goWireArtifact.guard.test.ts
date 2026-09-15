import { expect, test } from 'bun:test';
import { readdirSync, readFileSync, mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { GO_WIRE_EMITTER_AVAILABLE, runGoWireTest } from './goWireArtifact';

// The invariant over the SET of Go→TS wire suites, not over any one of them.
//
// Three of them shipped gated on `test.skipIf(!process.env.PT_..._WIRE_ARTIFACT)`
// with nothing in the repository ever setting that variable — no workflow, no
// script, no other test. They skipped on every machine and in every CI run from
// the day they were added, so three host↔control-plane payload contracts had a
// test file, a Go emitter, and no coverage anywhere. Each file read as correct
// on its own; only the set was wrong, so the guard has to be over the set.
//
// Two rules, and they are the ones that were broken:
//   1. A wire suite gates on the shared emitter, never on its own artifact
//      variable. The variable stays an override for a runner that emitted the
//      document elsewhere; it must not be what decides whether to run.
//   2. On Linux — where CI runs and where the host-agent package compiles —
//      the gate is open. A skip there is a contract nobody is checking.

const srcDir = join(import.meta.dir, '..');

// The family is "a suite whose artifact is EMITTED by a Go test", identified by
// the artifact/directory variables that emitter protocol uses. Deliberately not
// every *.wire.test.ts: peerGroups.wire.test.ts pins a committed JSON fixture
// that both sides read, which has no emitter and needs no gate.
const EMITTED_ARTIFACT = /PT_[A-Z0-9_]*_WIRE_(ARTIFACT|DIR)\b/;

test('every Go-emitted wire suite runs where it can, and gates on the shared emitter', () => {
  const suites = readdirSync(srcDir)
    .filter((f) => f.endsWith('.wire.test.ts'))
    .filter((f) => EMITTED_ARTIFACT.test(readFileSync(join(srcDir, f), 'utf8')));
  // If the naming convention or the emitter protocol changes this guard would
  // pass over an empty set and defend nothing — the exact failure mode it
  // exists to prevent.
  expect(suites.length).toBeGreaterThanOrEqual(6);

  for (const name of suites) {
    const src = readFileSync(join(srcDir, name), 'utf8');
    expect(src, `${name} must gate on GO_WIRE_EMITTER_AVAILABLE`).toContain('GO_WIRE_EMITTER_AVAILABLE');
    // The dead pattern, spelled out so it cannot come back by copy-paste.
    expect(src, `${name} gates on its own PT_*_WIRE_ARTIFACT variable, which nothing sets — it would never run`)
      .not.toMatch(/skipIf\(\s*!\s*(supplied|suppliedArtifact)\b/);
  }
});

test('the emitter gate is open on Linux', () => {
  if (process.platform !== 'linux') return;
  expect(GO_WIRE_EMITTER_AVAILABLE).toBe(true);
});

test('a compiled emitter executes the requested test in the Go package directory', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pt-wire-command-'));
  const previous = process.env.PT_GO_WIRE_TEST_BINARY;
  try {
    mkdirSync(join(dir, 'cmd/host-agent'), { recursive: true });
    const binary = join(dir, 'emitter');
    writeFileSync(binary, '#!/bin/sh\nprintf "%s\\n" "$PWD" "$@"\n');
    chmodSync(binary, 0o700);
    process.env.PT_GO_WIRE_TEST_BINARY = binary;
    const result = runGoWireTest(dir, '^TestExactWireFixture$', process.env);
    expect(result.exitCode).toBe(0);
    expect(new TextDecoder().decode(result.stdout).trim().split('\n')).toEqual([
      realpathSync(join(dir, 'cmd/host-agent')), '-test.run=^TestExactWireFixture$', '-test.count=1',
    ]);
  } finally {
    if (previous === undefined) delete process.env.PT_GO_WIRE_TEST_BINARY;
    else process.env.PT_GO_WIRE_TEST_BINARY = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a missing supplied emitter fails instead of skipping or using a different build', () => {
  const previous = process.env.PT_GO_WIRE_TEST_BINARY;
  try {
    process.env.PT_GO_WIRE_TEST_BINARY = '/nonexistent-platinum-wire-emitter';
    let failed = false;
    try {
      failed = runGoWireTest(join(srcDir, '../../../hosts/host-agent'), '^TestMissing$', process.env).exitCode !== 0;
    } catch { failed = true; }
    expect(failed).toBe(true);
  } finally {
    if (previous === undefined) delete process.env.PT_GO_WIRE_TEST_BINARY;
    else process.env.PT_GO_WIRE_TEST_BINARY = previous;
  }
});
