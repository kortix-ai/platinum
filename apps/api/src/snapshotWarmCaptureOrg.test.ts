// flags.snapshot_warm_capture per org (config.ts snapshotWarmCaptureEnabled, host-agent snapshot_warm.go): the org's own
// snapshotWarmCapture override wins over the flag both ways, and the heartbeat's any-org answer covers the flag and
// every org with it on. Against a real database (the commands and the heartbeat):
// api/sandboxes.snapshotWarmCaptureOrg.int.test.ts, api/hosts.snapshot-warm-capture.int.test.ts.
//
// Run: cd apps/api && bun test ./src/snapshotWarmCaptureOrg.test.ts
import { afterEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  __setConfigValueForTest, K, ORG_OVERRIDE_PATCH_FIELDS, REGISTRY, snapshotWarmCaptureAnyOrg, snapshotWarmCaptureEnabled,
  validateOrgOverrides,
} from './config';

afterEach(() => {
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
  __setConfigValueForTest(K.SNAPSHOT_WARM_CAPTURE, undefined);
});

test('off by default: no org has it, and nothing claims a builder address', () => {
  expect(REGISTRY[K.SNAPSHOT_WARM_CAPTURE]?.default).toBe(false);
  expect(snapshotWarmCaptureEnabled('org_a')).toBe(false);
  expect(snapshotWarmCaptureEnabled(null)).toBe(false);
  expect(snapshotWarmCaptureEnabled(undefined)).toBe(false);
  expect(snapshotWarmCaptureAnyOrg()).toBe(false);
});

test('an org with the field on gets it while the flag stays off; no other org does', () => {
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { snapshotWarmCapture: true }, org_b: { snapshotWarmCapture: false }, org_c: {} });
  expect(snapshotWarmCaptureEnabled('org_a')).toBe(true);
  expect(snapshotWarmCaptureEnabled('org_b')).toBe(false);
  expect(snapshotWarmCaptureEnabled('org_c')).toBe(false);
  expect(snapshotWarmCaptureEnabled('org_d')).toBe(false);
  expect(snapshotWarmCaptureAnyOrg()).toBe(true);
});

test('the flag on: every org has it but one whose own override is false', () => {
  __setConfigValueForTest(K.SNAPSHOT_WARM_CAPTURE, true);
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_b: { snapshotWarmCapture: false } });
  expect(snapshotWarmCaptureEnabled('org_a')).toBe(true);
  expect(snapshotWarmCaptureEnabled('org_b')).toBe(false);
  expect(snapshotWarmCaptureAnyOrg()).toBe(true);
});

test('only an org override of true counts for the any-org answer', () => {
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_b: { snapshotWarmCapture: false }, org_c: { hotResumeFast: true } });
  expect(snapshotWarmCaptureAnyOrg()).toBe(false);
});

test('patchable per org, a boolean only', () => {
  expect(ORG_OVERRIDE_PATCH_FIELDS.has('snapshotWarmCapture')).toBe(true);
  expect(validateOrgOverrides({ o: { snapshotWarmCapture: true } })).toBeNull();
  expect(validateOrgOverrides({ o: { snapshotWarmCapture: false } })).toBeNull();
  expect(validateOrgOverrides({ o: { snapshotWarmCapture: 'yes' } })).toContain('snapshotWarmCapture');
});

// Every place that read the flag reads the snapshot's org's answer now, and says it on the command.
test('the snapshot command and every disk copy carry the snapshot org\'s answer; the flag decides nothing else', () => {
  const src = readFileSync(join(import.meta.dir, 'api/sandboxes.ts'), 'utf8');
  // The flag is read once more, only for the RAM an older agent captures at (it captures by the flag alone).
  expect(src.split('cfgBool(K.SNAPSHOT_WARM_CAPTURE)').length - 1).toBe(1);
  expect(src).toContain('const copyRamMb = (warmCapture || cfgBool(K.SNAPSHOT_WARM_CAPTURE)) && sbx.hostId');
  expect(src).toContain('const warmCapture = snapshotWarmCaptureEnabled(sbx.orgId);');
  expect(src).toMatch(/snapshotKind: 'user',[\s\S]{0,200}warmCapture,\n\s*copyRamMb,/);
  // The shared tail of /:id/clone and /from-snapshot: sbx is the snapshot's sandbox.
  const tail = src.slice(src.indexOf('async function restoreSnapshotAsNewSandbox('), src.indexOf('\nasync function forkRootVolumeSandbox('));
  expect(tail).toContain('const warmRestore = snapshotWarmCaptureEnabled(sbx.orgId);');
  expect(tail).toMatch(/const clonePayload = [^;]*warmRestore \}\);/);
  // A fork's own snapshot is never captured: its copy says no.
  expect(src).toMatch(/const forkPayload = [^;]*warmRestore: false \}\);/);
  const hosts = readFileSync(join(import.meta.dir, 'api/hosts.ts'), 'utf8');
  expect(hosts).toContain('snapshotWarmCaptureAny: snapshotWarmCaptureAnyOrg(),');
});
