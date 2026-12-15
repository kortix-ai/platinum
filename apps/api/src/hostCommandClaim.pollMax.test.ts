// hosts.poll_claim_max (hostCommandClaim.ts pollClaimLimit): how many commands one host poll claims. Unset = the host's
// own ?max, exactly as before; set = the knob, never more than one ack takes (a refused ack is redelivered after 3 s).
// The real route is covered by api/hosts.pollClaimMax.int.test.ts.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { HOST_COMMAND_ACK_MAX, pollClaimLimit } from './hostCommandClaim';
import { REGISTRY, K, __setConfigValueForTest } from './config';

describe('pollClaimLimit', () => {
  test('unset, 0, negative or unreadable: the host\'s ask, as before', () => {
    for (const knob of [0, -1, 0.5, 0.99, Number.NaN, Number.POSITIVE_INFINITY]) expect(pollClaimLimit(4, knob)).toBe(4);
    expect(pollClaimLimit(8, 0)).toBe(8);
  });

  test('set: the knob in place of the host\'s ask', () => {
    expect(pollClaimLimit(4, 32)).toBe(32);
    expect(pollClaimLimit(4, 2)).toBe(2);
    expect(pollClaimLimit(4, 12.7)).toBe(12);
  });

  test('never more than one ack takes', () => {
    expect(HOST_COMMAND_ACK_MAX).toBe(64);
    expect(pollClaimLimit(4, 64)).toBe(64);
    expect(pollClaimLimit(4, 65)).toBe(64);
    expect(pollClaimLimit(4, 10_000)).toBe(64);
  });

  test('the config key is off by default and bounded by the ack limit', () => {
    const def = REGISTRY[K.POLL_CLAIM_MAX] as any;
    expect(K.POLL_CLAIM_MAX).toBe('hosts.poll_claim_max');
    expect(def.type).toBe('number');
    expect(def.default).toBe(0);
    expect(def.min).toBe(0);
    expect(def.max).toBe(HOST_COMMAND_ACK_MAX);
    // An integer: 0.5 would pass min/max and floor to LIMIT 0 in a reader that did not guard it.
    expect(def.validate(16)).toBeNull();
    expect(def.validate(0)).toBeNull();
    expect(def.validate(0.5)).toContain('integer');
    expect(def.validate(12.7)).toContain('integer');
  });

  test('the admin write path refuses a fraction', () => {
    expect(() => __setConfigValueForTest(K.POLL_CLAIM_MAX, 0.5)).toThrow('integer');
    __setConfigValueForTest(K.POLL_CLAIM_MAX, undefined);
  });

  test('the poll route claims pollClaimLimit\'s count and the ack route takes HOST_COMMAND_ACK_MAX ids', () => {
    const src = readFileSync(`${import.meta.dir}/api/hosts.ts`, 'utf8');
    expect(src).toContain("const max = pollClaimLimit(parseInt(c.req.query('max') ?? '8'), pollClaimMaxKnob());");
    expect(src).toContain('ids: z.array(z.string()).max(HOST_COMMAND_ACK_MAX)');
  });
});
