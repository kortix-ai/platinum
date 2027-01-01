// flags.agent_profiles hides the whole feature: off by default, granted org by org.
import { afterEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { __setConfigValueForTest, AGENT_PROFILES, agentProfilesEnabled, agentRunsEnabled, configValidationError, K, ORG_OVERRIDE_PATCH_FIELDS, REGISTRY } from '../config';

const overrides = (v: unknown) => __setConfigValueForTest(K.ORG_OVERRIDES, v);
afterEach(() => { __setConfigValueForTest(AGENT_PROFILES, false); overrides({}); });

test('off by default; an org override wins over the flag both ways', () => {
  expect(REGISTRY[AGENT_PROFILES]).toMatchObject({ type: 'boolean', default: false, category: 'flags' });
  expect(agentProfilesEnabled('org_a')).toBe(false);
  expect(agentProfilesEnabled(null)).toBe(false);
  overrides({ org_a: { agentProfiles: true } });
  expect([agentProfilesEnabled('org_a'), agentProfilesEnabled('org_b')]).toEqual([true, false]);
  __setConfigValueForTest(AGENT_PROFILES, true);
  overrides({ org_a: { agentProfiles: false } });
  expect([agentProfilesEnabled('org_a'), agentProfilesEnabled('org_b')]).toEqual([false, true]);
});

test('the override is patchable and boolean only', () => {
  expect(ORG_OVERRIDE_PATCH_FIELDS.has('agentProfiles')).toBe(true);
  expect(configValidationError(REGISTRY[K.ORG_OVERRIDES]!, { org_a: { agentProfiles: true } })).toBeNull();
  expect(configValidationError(REGISTRY[K.ORG_OVERRIDES]!, { org_a: { agentProfiles: 'yes' } })).toContain('agentProfiles must be a boolean');
});

test('the public spec leaves profiles out unless they are on for everyone, and the create body never names them', () => {
  const server = readFileSync(join(import.meta.dir, '../server.ts'), 'utf8');
  expect(server).toContain("...(cfgBool(AGENT_PROFILES) ? [] : ['/v1/secrets/profiles'])");
  expect(readFileSync(join(import.meta.dir, '../../openapi.codegen.json'), 'utf8')).not.toMatch(/agent profile/i);
});

test('agent runs need both agents and agent profiles, for an admin too', () => {
  const both = (agents: boolean, agentProfiles: boolean) => {
    overrides({ org_a: { agents, agentProfiles } });
    return [agentRunsEnabled('org_a', false), agentRunsEnabled('org_a', true)];
  };
  expect(both(true, true)).toEqual([true, true]);
  expect(both(true, false)).toEqual([false, false]);
  expect(both(false, true)).toEqual([false, false]);
});
