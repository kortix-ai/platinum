// The host pool a runner VM's create asks for, and whether it may spill onto the
// general fleet (runners.host_pool_fallback): sandboxSpec's pool and pool_fallback.
import { afterEach, describe, expect, test } from 'bun:test';
import { __setConfigValueForTest, cfgBool, K } from '../config';
import { runnerPoolFallback, sandboxSpec } from './image';
import { parseLabel } from './labels';

const label = parseLabel('platinum-4vcpu-ubuntu-2404')!;
const spec = (pool: string | null) => sandboxSpec('tpl_1', label, 'runner-1', 'acme/app', pool);

afterEach(() => { __setConfigValueForTest(K.RUNNERS_HOST_POOL_FALLBACK, undefined); });

describe('runner VM pool fallback (runners.host_pool_fallback)', () => {
  test('defaults to on: a pooled runner VM may spill onto the general fleet, as before', () => {
    expect(cfgBool(K.RUNNERS_HOST_POOL_FALLBACK)).toBe(true);
    expect(runnerPoolFallback()).toBe('any');
    expect(spec('fast')).toMatchObject({ pool: 'fast', pool_fallback: 'any' });
  });

  test('off: the create asks for the pool with no fallback, so a full pool is a 503 the controller paces', () => {
    __setConfigValueForTest(K.RUNNERS_HOST_POOL_FALLBACK, false);
    expect(runnerPoolFallback()).toBe('none');
    expect(spec('fast')).toMatchObject({ pool: 'fast', pool_fallback: 'none' });
  });

  test('no pool: neither pool nor pool_fallback is sent, whatever the knob (the API refuses a fallback without a pool)', () => {
    for (const v of [true, false]) {
      __setConfigValueForTest(K.RUNNERS_HOST_POOL_FALLBACK, v);
      const s = spec(null) as Record<string, unknown>;
      expect('pool' in s).toBe(false);
      expect('pool_fallback' in s).toBe(false);
    }
  });

  test('the knob is a boolean: anything else is refused', () => {
    expect(() => __setConfigValueForTest(K.RUNNERS_HOST_POOL_FALLBACK, 'none')).toThrow();
  });
});
