// flags.hot_resume_fast (api/sandboxes.ts, sandboxStartTerminal.ts prepareHotResidentTerminal): the setting, the
// boot hint that lets a hot resume's report commit in one round trip, and that report's eligibility. Against a real
// database: api/sandboxes.hot-resume-fast.int.test.ts.
//
// Run: cd apps/api && bun test ./src/hotResumeFast.test.ts
import { afterEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { __setConfigValueForTest, hotResumeFastEnabled, K, ORG_OVERRIDE_PATCH_FIELDS, REGISTRY, validateOrgOverrides } from './config';
import { __resetBootOrgHints, bootHintIsHot, forgetBoot, noteBoot, noteBootCommand, takeBootHint, BOOT_ORG_TTL_MS } from './bootOrgHint';
import { oneTripCompletionEligible } from './api/hosts';

afterEach(() => {
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
  __setConfigValueForTest(K.HOT_RESUME_FAST, undefined);
  __resetBootOrgHints();
});

test('off by default; the org\'s own boolean wins over the flag both ways', () => {
  expect(REGISTRY[K.HOT_RESUME_FAST]?.default).toBe(false);
  expect(hotResumeFastEnabled('org_a')).toBe(false);
  expect(hotResumeFastEnabled(null)).toBe(false);
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { hotResumeFast: true }, org_b: { hotResumeFast: false } });
  expect(hotResumeFastEnabled('org_a')).toBe(true);
  expect(hotResumeFastEnabled('org_b')).toBe(false);
  expect(hotResumeFastEnabled('org_c')).toBe(false);
  __setConfigValueForTest(K.HOT_RESUME_FAST, true);
  expect(hotResumeFastEnabled('org_b')).toBe(false);
  expect(hotResumeFastEnabled('org_c')).toBe(true);
  expect(ORG_OVERRIDE_PATCH_FIELDS.has('hotResumeFast')).toBe(true);
  expect(validateOrgOverrides({ o: { hotResumeFast: true } })).toBeNull();
  expect(validateOrgOverrides({ o: { hotResumeFast: 'yes' } })).toContain('hotResumeFast');
});

test('a boot noted as a hot resume says so for its own command only, keeps it when its command is noted, and can be forgotten', () => {
  noteBoot('sbx_a', 'org_a', null, Date.now(), true);
  noteBootCommand('sbx_a', 'sandbox.start', 'cmd_1');
  expect(bootHintIsHot('sbx_a', 'cmd_1')).toBe(true);
  expect(bootHintIsHot('sbx_a', 'cmd_2')).toBe(false);
  // Peeking leaves the entry for the one-trip path to take.
  expect(takeBootHint('sbx_a', 'cmd_1')).toEqual({ orgId: 'org_a', op: 'sandbox.start' });
  expect(bootHintIsHot('sbx_a', 'cmd_1')).toBe(false);

  noteBoot('sbx_b', 'org_a');
  noteBootCommand('sbx_b', 'sandbox.start', 'cmd_3');
  expect(bootHintIsHot('sbx_b', 'cmd_3')).toBe(false); // an ordinary boot

  noteBoot('sbx_c', 'org_a', null, Date.now(), true);
  noteBootCommand('sbx_c', 'sandbox.start', 'cmd_4');
  forgetBoot('sbx_c');
  expect(bootHintIsHot('sbx_c', 'cmd_4')).toBe(false);
  expect(takeBootHint('sbx_c', 'cmd_4')).toBeUndefined();

  noteBoot('sbx_d', 'org_a', null, Date.now(), true);
  noteBootCommand('sbx_d', 'sandbox.start', 'cmd_5');
  expect(bootHintIsHot('sbx_d', 'cmd_5', Date.now() + BOOT_ORG_TTL_MS + 1)).toBe(false); // past its life
});

test('a hot resume\'s running report may take the one-trip path only when this control plane sent it as one', () => {
  const body = (result: Record<string, unknown>) => ({ commandId: 'cmd_1', status: 'done' as const, result,
    sandboxStateUpdate: { sandboxId: 'sbx_a', state: 'running' as const } });
  expect(oneTripCompletionEligible(body({ restore: 'memory', ramRestored: true, hotPause: true }) as any)).toBe(false);
  expect(oneTripCompletionEligible(body({ restore: 'memory', ramRestored: true, hotPause: true }) as any, true)).toBe(true);
  expect(oneTripCompletionEligible(body({ restore: 'memory', ramRestored: true }) as any)).toBe(true);
  // What the path refuses for any other reason it still refuses.
  expect(oneTripCompletionEligible(body({ hotPause: true, volMounted: [{ id: 'm' }] }) as any, true)).toBe(false);
});

// The fast path is only for a client's own request (server.ts marks it), never the control plane's in-process
// starts, and its publication books nothing: the pause's hold keeps the room.
test('the fast path reads the client mark and the setting, and publishes its start unbooked', () => {
  const src = readFileSync(join(import.meta.dir, 'api/sandboxes.ts'), 'utf8');
  const at = src.indexOf('const hotFast = hotPauseHeld(sbx)');
  expect(at).toBeGreaterThan(0);
  const decl = src.slice(at, src.indexOf(';', at));
  for (const part of ["c.get('clientRequest') === true", "auth?.role !== 'host'", '!isCrossOrgActor(auth)', "!c.get('onBehalf')", '!sbx.gpus', 'hotResumeFastEnabled(sbx.orgId)']) {
    expect(decl).toContain(part);
  }
  const term = readFileSync(join(import.meta.dir, 'sandboxStartTerminal.ts'), 'utf8');
  const hot = term.slice(term.indexOf('export async function prepareHotResidentTerminal'));
  expect(hot).toContain("prepared.terminalStartSQL(sql`EXISTS (SELECT 1 FROM terminal_owner)`, null,");
  expect(hot).not.toContain('capacityReservationSQL');
});
