// The snapshot-compatibility predicate, exhaustively — because every one of its
// answers commits the fleet to something expensive.
//
// migrationCompatReason is consulted by /migrate, by drain target selection
// (reconciler + the drain endpoint's dry-run) and by the rebalance planner. A
// false "compatible" is not a warning: it ships gigabytes of CAS chunks to a
// host that then fails CH /restore at first VCPU init with
// CpuidCheckCompatibility, arriving as a host_command failure, which pages.
//
// The case this file was written for is the UNKNOWN one. `hosts.family` is ''
// for a host whose agent predates the column, and an empty family used to be
// read as "compatible with everything" — the widest possible answer for the
// least possible information. That reading permits exactly the migration the
// column was added to stop (waw-3 Haswell → pt-h1 Epyc, 2026-05-28): before the
// column existed, BOTH of those hosts were empty-family.

import { test, expect, describe } from 'bun:test';
import { migrationCompatReason, type CompatHost } from './migration';

const host = (id: string, family: string, region = 'fr-par'): CompatHost =>
  ({ id, family, region, metadata: {} });

describe('a pair that is provably the same silicon', () => {
  test('same microarch, same DC', () => {
    expect(migrationCompatReason(
      host('node-1', 'amd-siena-fr-par'),
      host('node-2', 'amd-siena-fr-par'),
    )).toBeNull();
  });

  test('same microarch across DCs — the EVC layer covers TSC and phys-bits', () => {
    // intel-haswell-fr-par ↔ intel-haswell-waw-3 must stay migratable: the
    // region suffix is stripped by the host's OWN region, never by splitting on
    // '-', because microarchs contain dashes too (skylake-sp, icelake-sp).
    expect(migrationCompatReason(
      host('h-par', 'intel-haswell-fr-par', 'fr-par'),
      host('h-waw', 'intel-haswell-waw-3', 'waw-3'),
    )).toBeNull();
  });

  test('a dashed microarch is not mistaken for a region', () => {
    expect(migrationCompatReason(
      host('a', 'intel-skylake-sp-nl-ams', 'nl-ams'),
      host('b', 'intel-skylake-sp-waw-3', 'waw-3'),
    )).toBeNull();
    // …and the same microarch string against a DIFFERENT one still refuses,
    // which is what proves the strip above didn't just eat the whole family.
    expect(migrationCompatReason(
      host('a', 'intel-skylake-sp-nl-ams', 'nl-ams'),
      host('b', 'intel-icelake-sp-nl-ams', 'nl-ams'),
    )).not.toBeNull();
  });

  test('case and surrounding whitespace do not split a family', () => {
    expect(migrationCompatReason(
      host('a', 'AMD-Siena-fr-par'),
      host('b', ' amd-siena-fr-par '),
    )).toBeNull();
  });
});

describe('a real vendor/microarch mismatch', () => {
  test('intel ↔ amd is refused, naming both sides and the fix', () => {
    const r = migrationCompatReason(
      host('waw-3', 'intel-haswell-waw-3', 'waw-3'),
      host('pt-h1', 'amd-epyc-waw-3', 'waw-3'),
    )!;
    expect(r).toContain('cross-microarch migration refused');
    expect(r).toContain('waw-3');
    expect(r).toContain('pt-h1');
    expect(r).toContain('intel-haswell');
    expect(r).toContain('amd-epyc');
    // An operator reading this needs to know what to pick instead.
    expect(r).toContain('Pick a intel-haswell target');
  });
});

describe('an UNCLASSIFIED host is not a wildcard', () => {
  const known = host('node-1', 'amd-siena-fr-par');
  const unknown = host('legacy-1', '');

  test('target unclassified — refused, and says it is the TARGET', () => {
    const r = migrationCompatReason(known, unknown)!;
    expect(r).toContain('unclassified-host migration refused');
    expect(r).toContain('target legacy-1 has');
    expect(r).not.toContain('source legacy-1');
  });

  test('source unclassified — refused, and says it is the SOURCE', () => {
    const r = migrationCompatReason(unknown, known)!;
    expect(r).toContain('unclassified-host migration refused');
    expect(r).toContain('source legacy-1 has');
  });

  test('BOTH unclassified — still refused', () => {
    // The tempting exception, and the wrong one. Two hosts that have not been
    // classified are not thereby the same CPU; pre-column Haswell and Epyc were
    // this exact pair. Nothing depends on it either: the scheduler's family pin
    // already excludes empty-family hosts, and every caller here degrades to
    // "wait" (drain with no target waits, rebalance reports no move).
    const r = migrationCompatReason(unknown, host('legacy-2', ''))!;
    expect(r).toContain('unclassified-host migration refused');
    expect(r).toContain('neither source legacy-1 nor target legacy-2 has');
  });

  test('the refusal quotes the raw family values and points at the upgrade path', () => {
    const r = migrationCompatReason(known, unknown)!;
    expect(r).toContain("src family='amd-siena-fr-par'");
    expect(r).toContain("tgt family=''");
    // Self-clearing: the heartbeat adopts a reported family whenever the stored
    // one is empty, so the remedy is an agent upgrade, not a schema edit.
    expect(r).toContain('heartbeat');
  });

  test('a NULL family is the same unknown as an empty string', () => {
    expect(migrationCompatReason(known, { id: 'null-1', family: null, region: 'fr-par', metadata: {} }))
      .toContain('unclassified-host migration refused');
  });

  test('whitespace-only family is unknown, not a microarch two hosts share', () => {
    // Previously ' ' was truthy, so two blank-family hosts compared EQUAL and
    // were declared compatible on the strength of nothing at all.
    const r = migrationCompatReason(host('a', '   '), host('b', '   '))!;
    expect(r).toContain('unclassified-host migration refused');
  });

  test('a family that is only its own region suffix strips to unknown', () => {
    // family='-fr-par' on a host in fr-par leaves nothing behind after the
    // suffix strip. That is no more identifying than '' and is refused as such;
    // the quoted raw value is how an operator sees it happened.
    const r = migrationCompatReason(host('a', '-fr-par'), known)!;
    expect(r).toContain('unclassified-host migration refused');
    expect(r).toContain("src family='-fr-par'");
  });
});

describe('the predicate is symmetric in its verdict', () => {
  test('every pair answers the same both ways round', () => {
    const fleet = [
      host('n1', 'amd-siena-fr-par'),
      host('n2', 'amd-siena-fr-par'),
      host('n3', 'intel-haswell-fr-par'),
      host('n4', ''),
    ];
    for (const a of fleet) {
      for (const b of fleet) {
        if (a.id === b.id) continue;
        expect([a.id, b.id, migrationCompatReason(a, b) === null])
          .toEqual([a.id, b.id, migrationCompatReason(b, a) === null]);
      }
    }
  });
});

// The gap this closes: family and cpuModel both stop at the SKU, but CH's
// --restore requires the target's CPUID to be a bitwise SUPERSET of the
// source's. Two hosts were observed reporting an identical model string AND an
// identical microcode revision while differing in `rdseed` — CPUID leaf 7, EBX
// bit 18, which is exactly the leaf and register CH names when it refuses.
// Before this gate the pair looked compatible and the restore was scheduled,
// killing the hypervisor ~2 ms in and surfacing as a downstream symptom in
// whatever layer asked the missing guest a question.
describe('same microarch, different CPU feature bits', () => {
  const withFeats = (id: string, digest: string): CompatHost =>
    ({ id, family: 'amd-siena-fr-par', region: 'fr-par', metadata: { cpuFeatures: digest } });

  test('a differing feature digest is refused even within one microarch', () => {
    const reason = migrationCompatReason(withFeats('src', 'aaaaaaaaaaaaaaaa'), withFeats('tgt', 'bbbbbbbbbbbbbbbb'));
    expect(reason).toContain('cpu-feature migration refused');
    expect(reason).toContain('aaaaaaaaaaaaaaaa');
    expect(reason).toContain('bbbbbbbbbbbbbbbb');
  });

  test('a matching digest still migrates', () => {
    expect(migrationCompatReason(withFeats('src', 'aaaaaaaaaaaaaaaa'), withFeats('tgt', 'aaaaaaaaaaaaaaaa'))).toBeNull();
  });

  // Unknown is NOT treated as a refusal here, unlike family. This digest is new;
  // reading absence as incompatibility would ground every stopped sandbox on a
  // fleet the moment it ships, before any agent has reported one. Unknown must
  // therefore be exactly as permissive as the day before it existed.
  test('an unreported digest on either side falls through to the family gate', () => {
    expect(migrationCompatReason(host('src', 'amd-siena-fr-par'), withFeats('tgt', 'aaaaaaaaaaaaaaaa'))).toBeNull();
    expect(migrationCompatReason(withFeats('src', 'aaaaaaaaaaaaaaaa'), host('tgt', 'amd-siena-fr-par'))).toBeNull();
    expect(migrationCompatReason(host('src', 'amd-siena-fr-par'), host('tgt', 'amd-siena-fr-par'))).toBeNull();
  });

  // A cross-microarch pair must still fail on microarch, not silently pass into
  // the feature check and produce the wrong remediation.
  test('a cross-microarch pair is still refused on microarch first', () => {
    const reason = migrationCompatReason(
      { id: 'src', family: 'intel-haswell-fr-par', region: 'fr-par', metadata: { cpuFeatures: 'aaaaaaaaaaaaaaaa' } },
      { id: 'tgt', family: 'amd-siena-fr-par', region: 'fr-par', metadata: { cpuFeatures: 'aaaaaaaaaaaaaaaa' } },
    );
    expect(reason).toContain('cross-microarch migration refused');
  });
});
