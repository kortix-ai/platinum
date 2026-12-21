// Burst RAM (limits.org_overrides[org].sandboxBurstRamMb, off for every org until granted): the grant's reader and
// range, which captures the seed baker takes for a granted org and how they are named, which creates get it (the
// storm gate, browsers, GPUs), and that every host and pool sum counts a burst sandbox at its guest RAM. The create
// route itself, against Postgres, is api/sandboxes.burstRamMb.int.test.ts's; the host's drop of these captures with
// their template is hosts/host-agent cpu_burst_test.go's.
//
// Run: cd apps/api && bun test ./src/sandboxBurstRamMb.test.ts
import { afterEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  __setConfigValueForTest, burstRamOf, configValidationError, K, ORG_OVERRIDE_PATCH_FIELDS, REGISTRY,
  SANDBOX_BURST_RAM_MB_MAX, SANDBOX_BURST_RAM_MB_MIN, sandboxBurstOrgs, sandboxBurstRamDefaultTemplateOnly, sandboxBurstRamMbFor,
} from './config';
import {
  BURST_UNLISTED_REBAKE_MS, burstRamMbForCreate, burstSnapshotConfigs, burstSnapshotFor, burstSnapshotName, forgetUnlistedBurst,
  hostBootsDiskCopyAtRam, hostHasBurstCapture, isBurstCapture, isBurstCaptureOf, isOrgDefaultTemplate, pruneUnlistedBurst,
  snapshotDropNames, staleBurstNames, statefulCfgFor, __isBuiltForTests, __setBuiltForTests,
} from './seedBaker';
import { guestRamMb } from './scheduler';
import { ALL_BROWSER_TEMPLATE_PREFIXES } from './browsers/image';

afterEach(() => {
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
});

const read = (...p: string[]) => readFileSync(join(import.meta.dir, ...p), 'utf8');

test('off for every org until granted; only a whole number of MiB in [2048, 16384] is a grant', () => {
  expect([SANDBOX_BURST_RAM_MB_MIN, SANDBOX_BURST_RAM_MB_MAX]).toEqual([2048, 16384]);
  expect(sandboxBurstRamMbFor('org_a')).toBe(0);
  expect(sandboxBurstRamMbFor(null)).toBe(0);
  __setConfigValueForTest(K.ORG_OVERRIDES, {
    org_on: { sandboxBurstRamMb: 16384, defaultTemplate: 'node22-us' },
    org_min: { sandboxBurstRamMb: 2048 },
    org_both: { sandboxBurstRamMb: 8192, sandboxBurstVcpus: 8 },
    org_low: { sandboxBurstRamMb: 2047 },
    org_high: { sandboxBurstRamMb: 16385 },
    org_vcpu: { sandboxBurstVcpus: 4 },
  });
  expect(sandboxBurstRamMbFor('org_on')).toBe(16384);
  expect(sandboxBurstRamMbFor('org_min')).toBe(2048);
  for (const o of ['org_low', 'org_high', 'org_vcpu', 'org_x']) expect([o, sandboxBurstRamMbFor(o)]).toEqual([o, 0]);
  // The seed baker's list: every org with either grant, the other read as 0.
  expect(sandboxBurstOrgs()).toEqual([
    { orgId: 'org_on', vcpus: 0, ramMb: 16384, defaultTemplate: 'node22-us' },
    { orgId: 'org_min', vcpus: 0, ramMb: 2048, defaultTemplate: null },
    { orgId: 'org_both', vcpus: 8, ramMb: 8192, defaultTemplate: null },
    { orgId: 'org_vcpu', vcpus: 4, ramMb: 0, defaultTemplate: null },
  ]);
});

test('the override is a patchable whole number; the admin PATCH refuses one outside the range', () => {
  expect(ORG_OVERRIDE_PATCH_FIELDS.has('sandboxBurstRamMb')).toBe(true);
  const def = REGISTRY[K.ORG_OVERRIDES];
  expect(configValidationError(def, { org_a: { sandboxBurstRamMb: 16384 } })).toBeNull();
  for (const bad of [-1, 'big', 4096.5, null]) {
    expect(configValidationError(def, { org_a: { sandboxBurstRamMb: bad } })).toContain('sandboxBurstRamMb must be a whole number of MiB');
  }
  const src = read('config.ts');
  const patch = src.slice(src.indexOf('export async function patchOrgOverride('));
  expect(patch).toContain('v < SANDBOX_BURST_RAM_MB_MIN || v > SANDBOX_BURST_RAM_MB_MAX');
});

test('a create gets the grant only above its ask, for a microVM without GPUs, never for a platform browser', () => {
  expect(burstRamOf(16384, 1024, 0)).toBe(16384);
  expect(burstRamOf(16384, 16384, 0)).toBe(0);
  expect(burstRamOf(16384, 32768, 0)).toBe(0);
  expect(burstRamOf(16384, 1024, 1)).toBe(0);
  expect(burstRamOf(16384, 1024, null, 'cell')).toBe(0);
  expect(burstRamOf(0, 1024, 0)).toBe(0);
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_on: { sandboxBurstRamMb: 16384 } });
  expect(burstRamMbForCreate('org_on', { name: 'node22-us', orgId: null }, 1024, 0)).toBe(16384);
  expect(burstRamMbForCreate('org_on', { name: 'mine', orgId: 'org_on' }, 1024, 0, 'microvm')).toBe(16384);
  expect(burstRamMbForCreate('org_on', { name: `${ALL_BROWSER_TEMPLATE_PREFIXES[0]}-v9`, orgId: null }, 2048, 0)).toBe(0);
  expect(burstRamMbForCreate('org_off', { name: 'node22-us', orgId: null }, 1024, 0)).toBe(0);
});

test('the create wants burst RAM once, before any gate, under the burst vCPUs\' storm gate, only to restore its capture, and never for a service or a warm-pool fill', () => {
  const src = read('api', 'sandboxes.ts');
  expect(src).toContain('const ramGrantMb = serviceMeta || poolMark ? 0 : burstRamMbForCreate(auth.orgId, tpl, body.ram_mb, body.gpus, runtime);');
  expect(src).toContain("&& !sandboxBurstStormed(c.get('createsInFlight') ?? 0)");
  expect(src).toContain('const placeRamMb = ramBurst?.ramMb ?? body.ram_mb;');
  const decided = src.indexOf('const placeRamMb = ramBurst?.ramMb ?? body.ram_mb;');
  // Before the org admission, the early reservation and the placement request that use it.
  for (const use of ['cpu: body.cpu, ramMb: placeRamMb, diskGb: placeDiskGb,', 'cpu: body.cpu, ramMb: placeRamMb, diskGb: body.disk_gb,']) {
    expect(src.indexOf(use)).toBeGreaterThan(decided);
  }
  // The row keeps the ask and records a landed burst's RAM; the host is told the guest's RAM.
  expect(src).toContain('const createRamMb = landedRam?.ramMb ?? body.ram_mb;');
  expect(src).toContain('templateName: burst?.snapshotName ?? cfg!.snapshotName, cpu: body.cpu, ramMb: createRamMb,');
  expect(src).toContain(': { sandboxId: sbxId, cpu: body.cpu, ramMb: createRamMb, diskGb: body.disk_gb, gpus: body.gpus,');
  // A landed burst restores the capture taken at its RAM; the reservation's surplus of one that did not land goes back.
  expect(src).toContain('const burstWant = landedRam ? landedRam.snapshotName : cfg ? burstSnapshotFor(cfg.snapshotName, body.cpu, burstN) : null;');
  expect(src).toContain('ramReleaseMb: early === undefined ? 0 : ramSurplusMb };');
  expect(src).toContain('if (ramSurplusMb > 0 && early === undefined) {');
  expect(src).toContain("fireForget('burst-ram release', releaseRamAboveLive(outcome.placement.hostId, outcome.ramReleaseMb));");
  // A cpu or ram_mb resize of a burst RAM sandbox is refused; its disk-only resize books and boots the guest's RAM.
  expect(src).toContain("'burst_ram_resize_unsupported'");
  expect(src).toContain('const bootRam = guestRamMb({ ramMb: newRam, burstRamMb: sbx.burstRamMb });');
  expect(src).toContain('sandboxId: id, cpu: newCpu, ramMb: bootRam, diskGb: newDisk,');
  // A resident /resume, which books nothing more before the start is queued, judges the host at the guest's RAM.
  expect(src).toContain('|| !residentStartFits(srcHost, { cpu: sbx.cpu, ramMb: guestRamMb(sbx), diskGb: sbx.diskGb })');
  // A stop's deadline is sized from the guest's memory image.
  expect(read('sandboxStopAdmission.ts')).toContain('GREATEST(${sandboxes.ramMb}, COALESCE(${sandboxes.burstRamMb}, 0)) AS ram_mb');
});

test('a template delete, purge or org erasure drops its burst captures by name, on any agent', () => {
  const snaps = [{ name: 'stateful-tpl_x' }, { name: 'stateful-tpl_x-vcpu8' }, { name: 'stateful-tpl_x-ram16384' },
    { name: 'stateful-tpl_x-vcpu8-ram16384' }, { name: 'stateful-tpl_xy-ram16384' }, { name: 'stateful-tpl_z' }];
  expect(snapshotDropNames('stateful-tpl_x', snaps).sort())
    .toEqual(['stateful-tpl_x', 'stateful-tpl_x-ram16384', 'stateful-tpl_x-vcpu8', 'stateful-tpl_x-vcpu8-ram16384']);
  expect(snapshotDropNames('stateful-tpl_x', null)).toEqual(['stateful-tpl_x']);
  for (const [file, call] of [
    [['api', 'templates.ts'], 'snapshotDropNames(`stateful-${t}`, h.snaps)'],
    [['orgErasure.ts'], 'snapshotDropNames(`stateful-${id}`, snaps.get(hid))'],
    [['api', 'admin.ts'], 'snapshotDropNames(`stateful-${t.id}`, h.snaps)'],
  ] as const) expect([file.join('/'), read(...file).includes(call)]).toEqual([file.join('/'), true]);
});

test('burst captures are named for their vCPUs, their RAM or both, and a template\'s are found by that name only', () => {
  expect(burstSnapshotName('stateful-tpl_x', 4)).toBe('stateful-tpl_x-vcpu4');
  expect(burstSnapshotName('stateful-tpl_x', 0, 16384)).toBe('stateful-tpl_x-ram16384');
  expect(burstSnapshotName('stateful-tpl_x', 8, 16384)).toBe('stateful-tpl_x-vcpu8-ram16384');
  expect(burstSnapshotFor('stateful-tpl_x', 1, 8, 16384)).toBe('stateful-tpl_x-vcpu8-ram16384');
  expect(burstSnapshotFor('stateful-tpl_x', 1, 0, 16384)).toBe('stateful-tpl_x-ram16384');
  expect(burstSnapshotFor('stateful-tpl_x', 8, 8, 16384)).toBe('stateful-tpl_x-ram16384');
  expect(burstSnapshotFor('stateful-tpl_x', 1, 8)).toBe('stateful-tpl_x-vcpu8');
  expect(burstSnapshotFor('stateful-tpl_x', 1, 0, 0)).toBeNull();
  expect(burstSnapshotFor('warm-kortix-16g', 1, 0, 16384)).toBeNull();
  for (const n of ['stateful-tpl_x-vcpu4', 'stateful-tpl_x-ram16384', 'stateful-tpl_x-vcpu8-ram16384']) expect([n, isBurstCaptureOf(n, 'stateful-tpl_x')]).toEqual([n, true]);
  for (const n of ['stateful-tpl_x', 'stateful-tpl_xy-ram16384', 'stateful-tpl_x-ram', 'stateful-tpl_x-ram16g', 'stateful-tpl_x-vcpu8-ram',
    'stateful-tpl_x-ram16384-vcpu8', 'stateful-tpl_x-other']) expect([n, isBurstCaptureOf(n, 'stateful-tpl_x')]).toEqual([n, false]);
  // A rebuild drops every burst capture of the template a host reports, RAM ones included.
  expect(staleBurstNames('stateful-tpl_x', [{ name: 'stateful-tpl_x' }, { name: 'stateful-tpl_x-vcpu8-ram16384' }, 'stateful-tpl_x-ram16384', { name: 'stateful-tpl_xy-ram16384' }]).sort())
    .toEqual(['stateful-tpl_x-ram16384', 'stateful-tpl_x-vcpu8-ram16384']);
  // The host agent drops the same names with their template (template delete, purge, org erasure).
  const go = read('..', '..', '..', 'hosts', 'host-agent', 'cmd', 'host-agent', 'cpu_burst.go');
  expect(go).toContain('"vcpu<N>", "vcpu<N>-ram<M>" or "ram<M>"');
});

const tpl = (id: string, name: string, orgId: string | null, defaultCpu = 1, defaultRamMb = 1024) =>
  ({ id, name, orgId, defaultCpu, defaultRamMb, defaultDiskGb: 10, captureCondition: { cmd: 'true' } });

test('a granted org gets one burst capture per template, taken at its RAM (and its vCPUs), baked at both', () => {
  const rows = [
    tpl('tpl_own', 'mine', 'org_b'),
    tpl('tpl_glob', 'node22-us', null),
    tpl('tpl_big', 'big', 'org_b', 1, 16384), // already 16 GiB: no RAM burst, and no vCPU grant either
    tpl('tpl_other', 'node22-us', 'org_c'),
  ];
  const ramOnly = burstSnapshotConfigs(rows, [{ orgId: 'org_b', vcpus: 0, ramMb: 16384, defaultTemplate: 'node22-us' }], statefulCfgFor);
  expect([...ramOnly.keys()].sort()).toEqual(['stateful-tpl_glob-ram16384', 'stateful-tpl_own-ram16384']);
  const c = ramOnly.get('stateful-tpl_glob-ram16384')!;
  // Captured at 16 GiB, matched against (and charged at) the template's own size.
  expect([c.burstRamMb, c.ramMb, c.cpu, c.vcpus, c.templateId, isBurstCapture(c)]).toEqual([16384, 1024, 1, undefined, 'tpl_glob', true]);
  const both = burstSnapshotConfigs(rows, [{ orgId: 'org_b', vcpus: 8, ramMb: 16384, defaultTemplate: 'node22-us' }], statefulCfgFor);
  // With both grants, the capture at the vCPUs alone too: what a create whose burst RAM does not land restores.
  expect([...both.keys()].sort()).toEqual(['stateful-tpl_big-vcpu8', 'stateful-tpl_glob-vcpu8', 'stateful-tpl_glob-vcpu8-ram16384', 'stateful-tpl_own-vcpu8', 'stateful-tpl_own-vcpu8-ram16384']);
  expect([both.get('stateful-tpl_glob-vcpu8')!.vcpus, both.get('stateful-tpl_glob-vcpu8')!.burstRamMb]).toEqual([8, undefined]);
  expect([both.get('stateful-tpl_glob-vcpu8-ram16384')!.vcpus, both.get('stateful-tpl_glob-vcpu8-ram16384')!.burstRamMb]).toEqual([8, 16384]);
  expect(both.get('stateful-tpl_big-vcpu8')!.burstRamMb).toBeUndefined();
  // The keep-list names captures from rows alone (no template sizes in its cfgOf): the row's RAM decides.
  const keep = burstSnapshotConfigs(rows, [{ orgId: 'org_b', vcpus: 0, ramMb: 16384, defaultTemplate: null }], (t) => ({ snapshotName: `stateful-${t.id}` }) as any);
  expect([...keep.keys()]).toEqual(['stateful-tpl_own-ram16384']);
  expect(isBurstCapture({})).toBe(false);
  // The builder boots, is placed and is charged at the capture's RAM.
  const baker = read('seedBaker.ts');
  const build = baker.slice(baker.indexOf('async function buildSnapshotTemplate('));
  expect(build).toContain('const builderRamMb = cfg.burstRamMb ?? cfg.ramMb;');
  expect(build.slice(0, 9000)).not.toMatch(/\bramMb: cfg\.ramMb\b/);
  expect(baker).toContain('desiredSnapshotNames');
  const desired = baker.slice(baker.indexOf('export async function desiredSnapshotNames('));
  expect(desired.slice(0, 800)).toContain('defaultRamMb: templates.defaultRamMb');
});

test('every host allocation and org pool sum counts a burst sandbox at its guest RAM', () => {
  expect(guestRamMb({ ramMb: 1024, burstRamMb: 16384 })).toBe(16384);
  expect(guestRamMb({ ramMb: 1024, burstRamMb: null })).toBe(1024);
  expect(guestRamMb({ ramMb: 32768, burstRamMb: 16384 })).toBe(32768);
  const sched = read('scheduler.ts');
  expect(sched).toContain('export const GUEST_RAM_SQL = sql`GREATEST(ram_mb, COALESCE(burst_ram_mb, 0))`;');
  // The one live sum: the recompute, on demand and in the reconciler's cycle, and a release's floor read it.
  const live = sched.slice(sched.indexOf('function liveHoldings('));
  expect(live.slice(0, 700)).toContain('COALESCE(SUM(${GUEST_RAM_SQL}), 0)::int   AS ram_mb');
  expect(sched.match(/\$\{liveHoldings\(/g)?.length).toBe(2);
  expect(read('reconciler.ts')).toContain('await reconcileHostCapacity(null, regionScope(sql`h.region`));');
  expect(read('orgPool.ts')).toContain('SUM(GREATEST(b.burst_ram_mb - b.ram_mb, 0))');
  expect(read('sandboxStartClaim.ts')).toContain('sum(GREATEST(ram_mb, coalesce(burst_ram_mb, 0)))');
  expect(read('sandboxStartTerminal.ts')).toContain('sum(GREATEST(ram_mb, coalesce(burst_ram_mb, 0)))');
  // The admission function, and the partial index it reads the burst rows from.
  const mig = read('..', 'drizzle', 'migrations', '0262_sandbox_burst_ram.sql');
  expect(mig).toContain('ALTER TABLE "sandboxes" ADD COLUMN IF NOT EXISTS "burst_ram_mb" integer;');
  expect(mig).toContain('(SELECT COALESCE(sum(ram_mb), 0) FROM box) + (SELECT extra FROM burst)');
  const idx = read('..', 'migrations', '2026-12-16-sandboxes-burst-ram-index.sql');
  expect(idx).toContain('CREATE INDEX CONCURRENTLY IF NOT EXISTS sandboxes_burst_ram_idx');
  expect(idx).toContain('WHERE burst_ram_mb IS NOT NULL');
  // A stop's deadline and a start's recovered shape size the guest's memory image.
  const hcp = read('hostCommandPolicy.ts');
  expect(hcp).toContain('SELECT ram_mb AS "ramMb", burst_ram_mb AS "burstRamMb",');
  expect(hcp).toContain('if (row && Number(row.burstRamMb) > Number(row.ramMb)) row.ramMb = Number(row.burstRamMb);');
});

// The burst lands only by restoring the capture taken at it: on a host that lists that capture and runs burst VMs.
// A disk copy of a burst sandbox is booked at its source's ask only on a host whose agent boots it there.
test('a burst capture is restored only from a host that holds it and runs burst VMs; a disk copy at the ask only where the agent says so', () => {
  const cap = 'stateful-tpl_x-vcpu8-ram16384';
  expect(hostHasBurstCapture({ cpuBurstV: 1, snapshotTemplates: [{ name: 'stateful-tpl_x' }, { name: cap }] }, cap)).toBe(true);
  expect(hostHasBurstCapture({ cpuBurstV: 1, snapshotTemplates: [{ name: 'stateful-tpl_x' }] }, cap)).toBe(false);
  expect(hostHasBurstCapture({ snapshotTemplates: [{ name: cap }] }, cap)).toBe(false);
  expect(hostHasBurstCapture(null, cap)).toBe(false);
  expect(hostBootsDiskCopyAtRam({ diskCloneRamV: 1 })).toBe(true);
  for (const m of [{}, { diskCloneRamV: 0 }, { diskCloneRamV: '1' }, null]) expect(hostBootsDiskCopyAtRam(m)).toBe(false);
  // A capability that has to be able to fall: every register drops it before the agent's own body is merged.
  const hosts = read('api', 'hosts.ts');
  const reg = hosts.slice(hosts.indexOf('const registrationMetadataUpdate'), hosts.indexOf('const id = body.id ?? `host_${ulid()}`;'));
  expect(reg.match(/- 'diskCloneRamV'/g)?.length).toBe(2);
  // The create wants the burst before admission only when it would restore its stateful capture, and lands it only
  // where the placed host holds that capture.
  const sbx = read('api', 'sandboxes.ts');
  expect(sbx).toContain('const ramBurst = ramGrantMb > 0 && statefulMatch && !body.skipWarmPool && preparedMounts.length === 0 && heldMounts.length === 0');
  expect(sbx).toContain('const landedRam = ramBurst && hostHasBurstCapture(hostRow?.metadata, ramBurst.snapshotName) ? ramBurst : null;');
  expect(sbx).toContain('...(landedRam ? { burstRamMb: landedRam.ramMb } : {}),');
});

// limits.org_overrides[org].sandboxBurstRamDefaultTemplateOnly: the org's burst RAM for its default template's creates
// only. Prod us-east 2026-12-17: an org granted 16384 MiB for a build bench on its default template had its image
// creates (its own inline templates) restored at 16 GiB too, create to first exec 240 -> 297 ms.
test('scoped to the default template: a patchable boolean, read as on only when true, carried to the seed baker', () => {
  expect(ORG_OVERRIDE_PATCH_FIELDS.has('sandboxBurstRamDefaultTemplateOnly')).toBe(true);
  const def = REGISTRY[K.ORG_OVERRIDES];
  expect(configValidationError(def, { org_a: { sandboxBurstRamDefaultTemplateOnly: true } })).toBeNull();
  expect(configValidationError(def, { org_a: { sandboxBurstRamDefaultTemplateOnly: 'yes' } })).toContain('sandboxBurstRamDefaultTemplateOnly must be a boolean');
  __setConfigValueForTest(K.ORG_OVERRIDES, {
    org_scoped: { sandboxBurstRamMb: 16384, sandboxBurstVcpus: 8, sandboxBurstRamDefaultTemplateOnly: true, defaultTemplate: 'node22-us' },
    org_off: { sandboxBurstRamMb: 16384, sandboxBurstRamDefaultTemplateOnly: false },
    org_vcpu: { sandboxBurstVcpus: 8, sandboxBurstRamDefaultTemplateOnly: true },
  });
  expect(sandboxBurstRamDefaultTemplateOnly('org_scoped')).toBe(true);
  for (const o of ['org_off', 'org_x', null]) expect([o, sandboxBurstRamDefaultTemplateOnly(o)]).toEqual([o, false]);
  // Carried only beside a RAM grant: a vCPU-only org has no burst RAM to scope.
  expect(sandboxBurstOrgs()).toEqual([
    { orgId: 'org_scoped', vcpus: 8, ramMb: 16384, defaultTemplate: 'node22-us', ramDefaultOnly: true },
    { orgId: 'org_off', vcpus: 0, ramMb: 16384, defaultTemplate: null },
    { orgId: 'org_vcpu', vcpus: 8, ramMb: 0, defaultTemplate: null },
  ]);
});

test('scoped to the default template: only a create of the template its defaultTemplate names gets the burst RAM', () => {
  const glob = { name: 'node22-us', orgId: null }, mine = { name: 'node22-us', orgId: 'org_s' };
  const image = { name: 'img-3f9a1c', orgId: 'org_s' }, theirs = { name: 'node22-us', orgId: 'org_c' };
  expect([isOrgDefaultTemplate('org_s', 'node22-us', glob), isOrgDefaultTemplate('org_s', 'node22-us', mine),
    isOrgDefaultTemplate('org_s', 'node22-us', image), isOrgDefaultTemplate('org_s', 'node22-us', theirs),
    isOrgDefaultTemplate('org_s', null, glob), isOrgDefaultTemplate(null, 'node22-us', glob)]).toEqual([true, true, false, false, false, false]);
  // As a create naming no template looks its default up (templateLookup.ts): the name in any case, or the id.
  expect([isOrgDefaultTemplate('org_s', 'Node22-US', glob), isOrgDefaultTemplate('org_s', 'tpl_g', { ...glob, id: 'tpl_g' }),
    isOrgDefaultTemplate('org_s', 'tpl_g', { ...theirs, id: 'tpl_g' })]).toEqual([true, true, false]);
  __setConfigValueForTest(K.ORG_OVERRIDES, {
    org_s: { sandboxBurstRamMb: 16384, sandboxBurstRamDefaultTemplateOnly: true, defaultTemplate: 'node22-us' },
    org_nodefault: { sandboxBurstRamMb: 16384, sandboxBurstRamDefaultTemplateOnly: true },
    org_all: { sandboxBurstRamMb: 16384, defaultTemplate: 'node22-us' },
  });
  const got = (org: string, t: { name: string; orgId: string | null } | null) => burstRamMbForCreate(org, t, 1024, 0);
  expect([got('org_s', glob), got('org_s', mine), got('org_s', image), got('org_s', theirs), got('org_s', null)])
    .toEqual([16384, 16384, 0, 0, 0]);
  // No default template named: no template is the default, so none bursts its RAM.
  expect(got('org_nodefault', glob)).toBe(0);
  // Unscoped (the default): every template the grant covers, as before.
  expect([got('org_all', glob), got('org_all', { ...image, orgId: 'org_all' })]).toEqual([16384, 16384]);
});

test('scoped to the default template: the seed baker takes no capture at the burst RAM of the org\'s other templates', () => {
  const rows = [tpl('tpl_glob', 'node22-us', null), tpl('tpl_img', 'img-3f9a1c', 'org_b'), tpl('tpl_own', 'mine', 'org_b')];
  const scoped = burstSnapshotConfigs(rows, [{ orgId: 'org_b', vcpus: 8, ramMb: 16384, defaultTemplate: 'node22-us', ramDefaultOnly: true }], statefulCfgFor);
  // Its default template at both, and at its vCPUs alone; every other of its templates at its vCPUs only.
  expect([...scoped.keys()].sort()).toEqual(['stateful-tpl_glob-vcpu8', 'stateful-tpl_glob-vcpu8-ram16384', 'stateful-tpl_img-vcpu8', 'stateful-tpl_own-vcpu8']);
  expect(scoped.get('stateful-tpl_img-vcpu8')!.burstRamMb).toBeUndefined();
  // RAM alone, scoped: the default template's capture at the RAM, nothing for the others.
  const ramOnly = burstSnapshotConfigs(rows, [{ orgId: 'org_b', vcpus: 0, ramMb: 16384, defaultTemplate: 'node22-us', ramDefaultOnly: true }], statefulCfgFor);
  expect([...ramOnly.keys()]).toEqual(['stateful-tpl_glob-ram16384']);
  // Its own default template (not a global one) is its default too.
  const ownDefault = burstSnapshotConfigs(rows, [{ orgId: 'org_b', vcpus: 0, ramMb: 16384, defaultTemplate: 'mine', ramDefaultOnly: true }], statefulCfgFor);
  expect([...ownDefault.keys()]).toEqual(['stateful-tpl_own-ram16384']);
  // Unscoped, as before: every template the grant covers at both.
  const all = burstSnapshotConfigs(rows, [{ orgId: 'org_b', vcpus: 0, ramMb: 16384, defaultTemplate: 'node22-us' }], statefulCfgFor);
  expect([...all.keys()].sort()).toEqual(['stateful-tpl_glob-ram16384', 'stateful-tpl_img-ram16384', 'stateful-tpl_own-ram16384']);
});

// A manual re-capture drops a template's burst captures on its host (seedBaker.ts dropBurstCapturesOn, the int test
// seedBaker.recaptureBurst.int.test.ts) on whichever control plane took the request; only the region leader bakes, and
// it holds each capture it baked or adopted as built for its life. One it holds whose host stops listing it is baked
// again once it has stayed off the list for BURST_UNLISTED_REBAKE_MS, never on one beat's gap.
test('a burst capture held as built but off its host\'s list for long enough is baked again; a brief gap is not', () => {
  const k = 'host_u|stateful-tpl_x-vcpu8-ram16384';
  expect(BURST_UNLISTED_REBAKE_MS).toBeGreaterThanOrEqual(120_000);
  __setBuiltForTests(k, true);
  const t0 = 1_000_000;
  expect(forgetUnlistedBurst(k, false, t0)).toBe(false);
  // Listed again within the window (a beat from before a bake overwrote its presence update): the clock restarts.
  expect(forgetUnlistedBurst(k, true, t0 + 10_000)).toBe(false);
  expect(forgetUnlistedBurst(k, false, t0 + BURST_UNLISTED_REBAKE_MS)).toBe(false);
  expect(forgetUnlistedBurst(k, false, t0 + 2 * BURST_UNLISTED_REBAKE_MS - 1)).toBe(false);
  expect(__isBuiltForTests(k)).toBe(true);
  expect(forgetUnlistedBurst(k, false, t0 + 2 * BURST_UNLISTED_REBAKE_MS)).toBe(true);
  expect(__isBuiltForTests(k)).toBe(false);
  // Not held as built: nothing to forget, and no clock kept.
  expect(forgetUnlistedBurst(k, false, t0 + 10 * BURST_UNLISTED_REBAKE_MS)).toBe(false);
  // A clock of a key a tick did not look at (owner held, host gone, capture no longer wanted) is dropped: a later
  // look after a long pause starts its own, and one beat's gap then never re-bakes a capture that is there.
  __setBuiltForTests(k, true);
  expect(forgetUnlistedBurst(k, false, t0)).toBe(false);
  pruneUnlistedBurst(new Set());
  expect(forgetUnlistedBurst(k, false, t0 + 10 * BURST_UNLISTED_REBAKE_MS)).toBe(false);
  pruneUnlistedBurst(new Set([k]));
  expect(forgetUnlistedBurst(k, false, t0 + 11 * BURST_UNLISTED_REBAKE_MS)).toBe(true);
  // The maintain loop asks it of every burst capture at the tick's host read, before it adopts the host's report or
  // bakes, and prunes the clocks after the tick.
  const baker = read('seedBaker.ts');
  const loop = baker.slice(baker.indexOf('const maintainCfg = async'));
  const at = (x: string) => { const i = loop.indexOf(x); expect(i, x).toBeGreaterThan(0); return i; };
  expect(at('forgetUnlistedBurst(k, !!hostSnaps.get(hostId)?.has(cfg.snapshotName), tickAt)'))
    .toBeLessThan(at('snapshotsBuiltPerHost.set(k, true);'));
  expect(at('pruneUnlistedBurst(burstLooked);')).toBeGreaterThan(at('await maintainCfg(cfg);'));
});
