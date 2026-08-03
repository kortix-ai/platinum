// A host's family must stay pinned to the region the CP considers authoritative.
//
// WHAT WENT WRONG (prod, 2026-08-03):
//
//   host-agent resolves `region = envOr("REGION", "fr-par")`. node-1 and node-2
//   had no REGION in /etc/platinum/host.env, so they classified themselves as
//   `amd-siena-fr-par` while sitting in nl-ams. A re-register overwrites family
//   but NOT region, so the mismatch stuck.
//
//   family gates the scheduler's exact-match placement filter AND
//   migrationCompatReason (which recovers the microarch by stripping the
//   trailing `-<hosts.region>`). With node-4 correctly on `amd-siena-nl-ams`,
//   three identical EPYC 8434P hosts in one rack split into two incompatible
//   families: node-4 could take fresh creates but was excluded from every
//   resume, and migrations between them were refused outright.
//
// The parsing is the subtle part: microarchs contain dashes of their own
// (skylake-sp, icelake-sp), so the family CANNOT be split on '-'. It works only
// because the agent reports which region it used, making the suffix strip exact.

import { describe, test, expect } from 'bun:test';
import { familyForRegion } from './hosts';

describe('familyForRegion', () => {
  test('THE BUG: repoints a family classified under the default region', () => {
    expect(familyForRegion('amd-siena-fr-par', 'fr-par', 'nl-ams')).toBe('amd-siena-nl-ams');
  });

  test('leaves an already-correct family alone', () => {
    expect(familyForRegion('amd-siena-nl-ams', 'nl-ams', 'nl-ams')).toBe('amd-siena-nl-ams');
  });

  test('handles a microarch that itself contains dashes', () => {
    // Splitting on '-' would mangle these; the strip is anchored on the
    // agent-reported region instead.
    expect(familyForRegion('intel-skylake-sp-fr-par', 'fr-par', 'nl-ams')).toBe('intel-skylake-sp-nl-ams');
    expect(familyForRegion('intel-icelake-sp-fr-par', 'fr-par', 'us-east')).toBe('intel-icelake-sp-us-east');
  });

  test('handles a region that itself contains dashes', () => {
    expect(familyForRegion('amd-genoa-nl-ams-2', 'nl-ams-2', 'nl-ams')).toBe('amd-genoa-nl-ams');
  });

  test('leaves an unrecognised shape untouched rather than inventing a label', () => {
    // Family does not end with the reported region — we do not know where the
    // microarch stops, so we must not guess.
    expect(familyForRegion('weird-legacy-value', 'fr-par', 'nl-ams')).toBe('weird-legacy-value');
  });

  test('an unclassified host stays unclassified', () => {
    // '' means "the agent could not classify this CPU". Turning that into
    // '-nl-ams' would create a bogus family that other hosts could match.
    expect(familyForRegion('', 'fr-par', 'nl-ams')).toBe('');
  });

  test('missing region information is a no-op, never a rewrite', () => {
    expect(familyForRegion('amd-siena-fr-par', '', 'nl-ams')).toBe('amd-siena-fr-par');
    expect(familyForRegion('amd-siena-fr-par', 'fr-par', '')).toBe('amd-siena-fr-par');
  });

  test('is idempotent — re-normalising a fixed family changes nothing', () => {
    const once = familyForRegion('amd-siena-fr-par', 'fr-par', 'nl-ams');
    expect(familyForRegion(once, 'nl-ams', 'nl-ams')).toBe(once);
  });

  test('the result matches what migrationCompatReason strips back to', () => {
    // migration.ts recovers the microarch as family minus a trailing
    // `-<hosts.region>`. That only yields a comparable value when the suffix
    // agrees with the row's region — which is exactly what this guarantees.
    const region = 'nl-ams';
    const fixed = familyForRegion('amd-siena-fr-par', 'fr-par', region);
    const microarch = fixed.endsWith(`-${region}`) ? fixed.slice(0, -(region.length + 1)) : fixed;
    expect(microarch).toBe('amd-siena');
    // And node-4, which was always correct, strips to the same thing.
    const node4 = 'amd-siena-nl-ams';
    expect(node4.slice(0, -(region.length + 1))).toBe(microarch);
  });
});
