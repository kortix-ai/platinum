// Burst vCPUs (limits.org_overrides[org].sandboxBurstVcpus, off for every org until granted): which captures
// the seed baker takes for a granted org, and what the create sends the host. The host side (the scope
// weighted as the charge and capped at the threads, the record an adopted VM is charged from) is
// hosts/host-agent cpu_burst_test.go's.
//
// Run: cd apps/api && bun test ./src/sandboxBurstVcpus.test.ts
import { afterEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  __setConfigValueForTest, configValidationError, K, ORG_OVERRIDE_PATCH_FIELDS, REGISTRY,
  SANDBOX_BURST_VCPUS_MAX, SANDBOX_BURST_VCPUS_MIN, sandboxBurstColdPayload, sandboxBurstOrgs, sandboxBurstStormed, sandboxBurstVcpusFor,
} from './config';
import { burstSnapshotConfigs, burstSnapshotFor, burstSnapshotName, hostCanBurst, staleBurstNames, statefulCfgFor } from './seedBaker';

afterEach(() => {
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
  __setConfigValueForTest(K.SANDBOX_BURST_STORM_CREATES, undefined);
});

test('off for every org until granted; only a whole number in range is a grant', () => {
  expect(sandboxBurstVcpusFor('org_a')).toBe(0);
  expect(sandboxBurstVcpusFor(null)).toBe(0);
  expect(sandboxBurstOrgs()).toEqual([]);
  __setConfigValueForTest(K.ORG_OVERRIDES, {
    org_on: { sandboxBurstVcpus: 4, defaultTemplate: 'node22-us' },
    org_max: { sandboxBurstVcpus: SANDBOX_BURST_VCPUS_MAX },
    org_one: { sandboxBurstVcpus: 1 },
    org_big: { sandboxBurstVcpus: SANDBOX_BURST_VCPUS_MAX + 1 },
    org_plain: { tier: 'pro' },
  });
  expect(sandboxBurstVcpusFor('org_on')).toBe(4);
  expect(sandboxBurstVcpusFor('org_max')).toBe(SANDBOX_BURST_VCPUS_MAX);
  for (const o of ['org_one', 'org_big', 'org_plain', 'org_x']) expect(sandboxBurstVcpusFor(o)).toBe(0);
  expect(sandboxBurstOrgs()).toEqual([
    { orgId: 'org_on', vcpus: 4, ramMb: 0, defaultTemplate: 'node22-us' },
    { orgId: 'org_max', vcpus: SANDBOX_BURST_VCPUS_MAX, ramMb: 0, defaultTemplate: null },
  ]);
});

test('the override is a patchable whole number', () => {
  expect(ORG_OVERRIDE_PATCH_FIELDS.has('sandboxBurstVcpus')).toBe(true);
  expect(SANDBOX_BURST_VCPUS_MIN).toBe(2);
  const def = REGISTRY[K.ORG_OVERRIDES];
  expect(configValidationError(def, { org_a: { sandboxBurstVcpus: 4 } })).toBeNull();
  expect(configValidationError(def, { org_a: { sandboxBurstVcpus: -1 } })).toContain('sandboxBurstVcpus must be a whole number');
  expect(configValidationError(def, { org_a: { sandboxBurstVcpus: 'four' } })).toContain('sandboxBurstVcpus must be a whole number');
  expect(configValidationError(def, { org_a: { sandboxBurstVcpus: 2.5 } })).toContain('sandboxBurstVcpus must be a whole number');
  // The admin PATCH refuses a value the resolver would read as off.
  const src = readFileSync(join(import.meta.dir, 'config.ts'), 'utf8');
  const patch = src.slice(src.indexOf('export async function patchOrgOverride('));
  expect(patch).toContain('v < SANDBOX_BURST_VCPUS_MIN || v > SANDBOX_BURST_VCPUS_MAX');
});

const tpl = (id: string, name: string, orgId: string | null, defaultCpu = 1) =>
  ({ id, name, orgId, defaultCpu, defaultRamMb: 2048, defaultDiskGb: 10, captureCondition: { cmd: 'true' } });

test('a granted org gets a burst capture of its own stateful templates and of its default template only', () => {
  const rows = [
    tpl('tpl_own', 'mine', 'org_b'),
    tpl('tpl_glob', 'node22-us', null),
    tpl('tpl_other', 'node22-us', 'org_c'), // another org's template with the default's name: never
    tpl('tpl_unrelated', 'other', null),
    tpl('tpl_big', 'big', 'org_b', 4), // already 4 vCPUs: no burst at 4
  ];
  const got = burstSnapshotConfigs(rows, [{ orgId: 'org_b', vcpus: 4, defaultTemplate: 'node22-us' }], statefulCfgFor);
  expect([...got.keys()].sort()).toEqual(['stateful-tpl_glob-vcpu4', 'stateful-tpl_own-vcpu4']);
  const c = got.get('stateful-tpl_glob-vcpu4')!;
  // Captured at 4, matched and charged at the template's own size, the same template id (no cross-org image).
  expect(c.vcpus).toBe(4);
  expect(c.cpu).toBe(1);
  expect(c.templateId).toBe('tpl_glob');
  expect(c.stateful).toBe(true);
  // No grant, no capture; two orgs with the same N share one capture of a global template.
  expect(burstSnapshotConfigs(rows, [], statefulCfgFor).size).toBe(0);
  const two = burstSnapshotConfigs(rows, [
    { orgId: 'org_b', vcpus: 4, defaultTemplate: 'node22-us' },
    { orgId: 'org_d', vcpus: 4, defaultTemplate: 'node22-us' },
    { orgId: 'org_e', vcpus: 2, defaultTemplate: 'node22-us' },
  ], statefulCfgFor);
  expect([...two.keys()].sort()).toEqual(['stateful-tpl_glob-vcpu2', 'stateful-tpl_glob-vcpu4', 'stateful-tpl_own-vcpu4']);
});

test('a create restores a burst capture only of a stateful capture, only below the grant', () => {
  expect(burstSnapshotName('stateful-tpl_x', 4)).toBe('stateful-tpl_x-vcpu4');
  expect(burstSnapshotFor('stateful-tpl_x', 1, 4)).toBe('stateful-tpl_x-vcpu4');
  expect(burstSnapshotFor('stateful-tpl_x', 4, 4)).toBeNull();
  expect(burstSnapshotFor('stateful-tpl_x', 8, 4)).toBeNull();
  expect(burstSnapshotFor('stateful-tpl_x', 1, 0)).toBeNull();
  expect(burstSnapshotFor('warm-kortix-16g', 1, 4)).toBeNull();
});

test('a template rebuild drops every burst capture of it a host reports, and nothing else', () => {
  const snaps = [
    { name: 'stateful-tpl_x' }, { name: 'stateful-tpl_x-vcpu4' }, { name: 'stateful-tpl_x-vcpu8' },
    { name: 'stateful-tpl_xy-vcpu4' }, { name: 'stateful-tpl_x-vcpu' }, { name: 'stateful-tpl_x-vcpu4x' }, 'stateful-tpl_x-vcpu2',
  ];
  expect(staleBurstNames('stateful-tpl_x', snaps).sort()).toEqual(['stateful-tpl_x-vcpu2', 'stateful-tpl_x-vcpu4', 'stateful-tpl_x-vcpu8']);
  expect(staleBurstNames('stateful-tpl_x', null)).toEqual([]);
  const src = readFileSync(join(import.meta.dir, 'seedBaker.ts'), 'utf8');
  const inv = src.slice(src.indexOf('export async function invalidateStatefulSnapshot('), src.indexOf('export function staleBurstNames('));
  expect(inv).toContain('staleBurstNames(snapshotName, h.snaps)');
});

test('the keep-list and the bake loop carry the burst captures; the builder boots at their vCPUs', () => {
  const src = readFileSync(join(import.meta.dir, 'seedBaker.ts'), 'utf8');
  const desired = src.slice(src.indexOf('export async function desiredSnapshotNames('));
  expect(desired.slice(0, 1500)).toContain('allBurstSnapshotConfigs(rows,');
  const all = src.slice(src.indexOf('export function allBurstSnapshotConfigs('), src.indexOf('export function allBurstSnapshotConfigs(') + 500);
  expect(all).toContain('burstSnapshotConfigs(rows, sandboxBurstOrgs(), cfgOf)');
  expect(all).toContain('browserBurstSnapshotConfigs(rows, browserBurstOrgs(), cfgOf)');
  // The read both the baker's refresh and a follower's pass use (readStatefulTemplates).
  const refresh = src.slice(src.indexOf('async function readStatefulTemplates('));
  expect(refresh.slice(0, refresh.indexOf('export async function invalidateStatefulSnapshot('))).toContain('burstNotGivenUp(allBurstSnapshotConfigs(rows, statefulCfgFor))');
  expect(src.slice(src.indexOf('export async function refreshStatefulTemplates(')).slice(0, 200)).toContain('await readStatefulTemplates()');
  expect(src).toContain('...statefulResolved.values(), ...burstResolved.values()]');
  const build = src.slice(src.indexOf('async function buildSnapshotTemplate('));
  expect(build).toContain('const builderCpu = cfg.vcpus ?? cfg.cpu;');
  expect(build.slice(0, 9000)).not.toMatch(/\bcpu: cfg\.cpu\b/);
});

test('the create sends the burst capture and its vCPUs on the restore_clone payload, and the grant on a cold boot', () => {
  const src = readFileSync(join(import.meta.dir, 'api', 'sandboxes.ts'), 'utf8');
  const at = src.indexOf("op: useRestore ? 'sandbox.restore_clone' : 'sandbox.create'");
  expect(at).toBeGreaterThan(0);
  const restorePayload = src.slice(at, src.indexOf('[COLD_FALLBACK_KEY]', at));
  expect(restorePayload).toContain('templateName: burst?.snapshotName ?? cfg!.snapshotName');
  expect(restorePayload).toContain('...(burst?.vcpus ? { cpuMax: burst.vcpus } : {}),');
  // The restore keeps the asked cpu (billing and placement are untouched) and the guest's RAM (a landed burst RAM's, or the ask).
  expect(restorePayload).toContain('cpu: body.cpu, ramMb: createRamMb');
  // A cold boot (the create's own, and a restore's cold fallback) asks for the grant's vCPUs.
  const cold = src.slice(src.indexOf('[COLD_FALLBACK_KEY]', at), src.indexOf('[COLD_FALLBACK_KEY]', at) + 4000);
  expect(cold).toContain('...(coldBurstN ? { cpuMax: coldBurstN } : {}),');
  const createPayload = src.slice(src.indexOf(': { sandboxId: sbxId, cpu: body.cpu, ramMb: createRamMb, diskGb: body.disk_gb, gpus: body.gpus,', at));
  expect(createPayload.slice(0, 300)).toContain('...(coldBurstN ? { cpuMax: coldBurstN } : {}),');
  expect(src).toContain("coldBurstN = burstStormed ? 0 : burstColdPayloadFor(auth.orgId, tpl, body.cpu, body.gpus, runtime).cpuMax ?? 0;");
  // A resize's restart and a failed cold boot's retry boot the grant too.
  const rb = src.slice(src.indexOf("op: 'sandbox.resize_boot'"));
  expect(rb.slice(0, 600)).toContain('...burstColdPayloadFor(sbx.orgId, tpl, newCpu, sbx.gpus, (sbx as any).runtime),');
  const rec = readFileSync(join(import.meta.dir, 'reconciler.ts'), 'utf8');
  expect(rec).toContain('...burstColdPayloadFor(row.org_id, tplRow, row.cpu, row.gpus, row.runtime),');
  // Only a restore the host has the burst capture for, decided after useRestore.
  const gate = src.slice(src.indexOf('useRestore = restoreFlag && !!cfg && (hostHasSnapshot || !!landedRam)'));
  expect(gate.slice(0, 900)).toContain('if (useRestore && burstWant && hostHasBurst) {');
});

test('only a host whose agent advertises cpuBurstV bakes or is sent a burst capture; register drops the key', () => {
  expect(hostCanBurst({ cpuBurstV: 1 })).toBe(true);
  for (const m of [{}, null, undefined, { cpuBurstV: 0 }, { cpuBurstV: '1' }]) expect(hostCanBurst(m)).toBe(false);
  const baker = readFileSync(join(import.meta.dir, 'seedBaker.ts'), 'utf8');
  expect(baker).toContain('.filter((h) => !isBurstCapture(cfg) || burstHosts.has(h))');
  // A failing burst capture is given up, never the template.
  const abort = baker.slice(baker.indexOf('const aborts = (captureAborts.get(cfg.snapshotName) ?? 0) + 1;'));
  expect(abort.indexOf('if (isBurstCapture(cfg)) {')).toBeGreaterThan(-1);
  expect(abort.indexOf('if (isBurstCapture(cfg)) {')).toBeLessThan(abort.indexOf("set({ capture: 'none'"));
  const hosts = readFileSync(join(import.meta.dir, 'api', 'hosts.ts'), 'utf8');
  const reg = hosts.slice(hosts.indexOf('const registrationMetadataUpdate'), hosts.indexOf('const registrationMetadataUpdate') + 400);
  expect(reg.match(/- 'cpuBurstV'/g)?.length).toBe(2);
});

test('both reads of the placed host carry the same metadata keys, cpuBurstV included', () => {
  const keys = (src: string, from: string) => {
    const at = src.indexOf(from);
    const body = src.slice(src.indexOf('jsonb_build_object(', at), src.indexOf(')', src.indexOf('jsonb_build_object(', at) + 19));
    return [...new Set([...body.matchAll(/'(\w+)',/g)].map((m) => m[1]))].sort();
  };
  const sched = keys(readFileSync(join(import.meta.dir, 'scheduler.ts'), 'utf8'), 'const HOST_FACTS_RETURNING');
  const create = keys(readFileSync(join(import.meta.dir, 'api', 'sandboxes.ts'), 'utf8'), 'const placedReads = async');
  expect(sched).toEqual(['cpuBurstV', 'netPolicyV', 'snapshotTemplates']);
  expect(create).toEqual(sched);
});

test('a cold boot asks for the grant only below it, for a microVM without GPUs', () => {
  expect(sandboxBurstColdPayload('org_on', 1, 0)).toEqual({});
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_on: { sandboxBurstVcpus: 4 } });
  expect(sandboxBurstColdPayload('org_on', 1, 0)).toEqual({ cpuMax: 4 });
  expect(sandboxBurstColdPayload('org_on', 3, null, 'microvm')).toEqual({ cpuMax: 4 });
  expect(sandboxBurstColdPayload('org_on', 4, 0)).toEqual({});
  expect(sandboxBurstColdPayload('org_on', 8, 0)).toEqual({});
  expect(sandboxBurstColdPayload('org_on', 1, 1)).toEqual({});
  expect(sandboxBurstColdPayload('org_on', 1, 0, 'cell')).toEqual({});
  expect(sandboxBurstColdPayload('org_off', 1, 0)).toEqual({});
  expect(sandboxBurstColdPayload(null, 1, 0)).toEqual({});
});

test('a create storm: the org\'s create requests in flight here, from arrival to answer, never read from the database', async () => {
  const { noteCreateRequest, __createRequestsInFlightForTest, __createStormOrgsForTest } = await import('./createStorm');
  const t0 = 1_000_000;
  const a = noteCreateRequest('org_s', t0), b = noteCreateRequest('org_s', t0 + 10), other = noteCreateRequest('org_t', t0);
  expect([a.inFlight, b.inFlight, other.inFlight, b.storm]).toEqual([1, 2, 1, 2]);
  a.end(); a.end();
  expect(__createRequestsInFlightForTest('org_s')).toBe(1);
  // Answered requests still count by arrival inside the window: creates that do not wait are a storm too.
  b.end();
  const c3 = noteCreateRequest('org_s', t0 + 20);
  expect([c3.inFlight, c3.recent, c3.storm]).toEqual([1, 3, 3]);
  c3.end();
  // Past the window, one create at a time is never a storm.
  const late = noteCreateRequest('org_s', t0 + 10_000);
  expect([late.inFlight, late.recent, late.storm]).toEqual([1, 1, 1]);
  late.end(); other.end();
  expect(noteCreateRequest(null).storm).toBe(0);
  expect(__createStormOrgsForTest()).toBeLessThanOrEqual(2);
  expect(REGISTRY[K.SANDBOX_BURST_STORM_CREATES]?.default).toBe(8);
  expect(sandboxBurstStormed(7)).toBe(false);
  expect(sandboxBurstStormed(8)).toBe(true);
  __setConfigValueForTest(K.SANDBOX_BURST_STORM_CREATES, 3);
  expect([sandboxBurstStormed(2), sandboxBurstStormed(3)]).toEqual([false, true]);
  const src = readFileSync(join(import.meta.dir, 'api', 'sandboxes.ts'), 'utf8');
  expect(src).toContain("const burstStormed = sandboxBurstStormed(c.get('createsInFlight') ?? 0);");
  expect(src).toContain('const orgBurstN = burstStormed ? 0 : burstVcpusForTemplate(auth.orgId, tpl);');
  expect(src).toContain('coldBurstN = burstStormed ? 0 : burstColdPayloadFor(');
  expect(src).toContain('try { await next(); } finally { req.end(); }');
});
