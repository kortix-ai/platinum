// The one switch, and the thing it must never do: claim the aggregator is in
// charge when it cannot be.

import { describe, expect, test } from 'bun:test';
import {
  METERING_SOURCES, OPENMETER_CAN_BE_AUTHORITATIVE, OPENMETER_UNAVAILABLE_REASON,
  availableMeteringSources, meteringSourceStatus, resolveMeteringSource, validateMeteringSource,
} from './meteringSource';

describe('metering source', () => {
  test('the aggregator is NOT authoritative in this build, and the switch says so', () => {
    // This assertion is the point of the file. If a later phase flips the
    // constant, this test is what forces whoever did it to come here and say
    // out loud that the readers named in meteringSource.ts now exist.
    expect(OPENMETER_CAN_BE_AUTHORITATIVE).toBe(false);
    expect(availableMeteringSources()).toEqual(['native']);
  });

  test('selecting the aggregator is REFUSED at write time, with the reason', () => {
    // Refused rather than coerced: a coerced value leaves the table holding a
    // setting the fleet is not obeying, and the panel would then display
    // "openmeter" over native billing.
    const err = validateMeteringSource('openmeter');
    expect(err).not.toBeNull();
    expect(err).toContain('observe-only');
    expect(err).toContain('requests');
  });

  test('native is accepted, and anything outside the closed set is refused by name', () => {
    expect(validateMeteringSource('native')).toBeNull();
    expect(validateMeteringSource('stripe')).toContain('must be one of');
    expect(validateMeteringSource('')).toContain('must be one of');
    expect(validateMeteringSource(null)).toContain('must be one of');
    expect(validateMeteringSource(42)).toContain('must be one of');
  });

  test('an unreadable stored value resolves to native — the only safe direction', () => {
    // A row written by a future build, a hand-edited value, a truncated string:
    // every one of them must leave native billing in charge rather than
    // silently hand authority to something that cannot exercise it.
    expect(resolveMeteringSource('native')).toBe('native');
    expect(resolveMeteringSource(' native ')).toBe('native');
    expect(resolveMeteringSource('openmeter')).toBe('native');
    expect(resolveMeteringSource('nonsense')).toBe('native');
    expect(resolveMeteringSource(undefined)).toBe('native');
    expect(resolveMeteringSource(null)).toBe('native');
  });

  test('the status the panel renders is locked, carries the reason, and separates observing from billing', () => {
    const s = meteringSourceStatus({
      source: 'native', captureEnabled: true, deliveryEnabled: true,
      reconcileEnabled: false, meters: ['requests'],
    });
    expect(s.source).toBe('native');
    expect(s.locked).toBe(true);
    expect(s.lockedReason).toBe(OPENMETER_UNAVAILABLE_REASON);
    expect(s.available).toEqual(['native']);
    // Capture and delivery being ON does not make the aggregator authoritative,
    // and the shape keeps those two facts apart so the panel cannot conflate
    // them.
    expect(s.shadow.captureEnabled).toBe(true);
    expect(s.shadow.deliveryEnabled).toBe(true);
    expect(s.shadow.meters).toEqual(['requests']);
  });

  test('the declared meter set is the WIRED one, not the declarable one', () => {
    // contract.ts names four meters so the payload shape is extensible without
    // a schema change. Exactly one has a producer. The switch must advertise
    // the second number, because the first would read as coverage.
    expect(METERING_SOURCES).toEqual(['native', 'openmeter']);
    const s = meteringSourceStatus({
      source: 'native', captureEnabled: false, deliveryEnabled: false,
      reconcileEnabled: false, meters: ['requests'],
    });
    expect(s.shadow.meters.length).toBe(1);
  });
});
