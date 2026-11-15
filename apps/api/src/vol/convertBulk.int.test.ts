// Bulk format 1 -> 2 conversion runner (vol/convertBulk.ts): the plan, the
// priority order, the per-host / global / hourly limits, failure handling and
// resume, against a real Postgres with the hosts played by the test.
import { afterAll, beforeAll, expect } from 'bun:test';

const { dbTest, intPg, DB_READY } = await import('../test/integration');
const { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } = await import('../test/factories');
const { newCommitId, newVolumeId } = await import('./paths');

const pg = intPg();
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'c'.repeat(64);
const GIB = 2 ** 30;
const orgs: string[] = [];
const hosts: string[] = [];
const vols: string[] = [];
let templateId = '';

type MakeOpts = { org: string; bytes?: number; fork?: boolean; mountPath?: string | null; syncMode?: string; durable?: boolean; format?: number };
async function makeVolume(o: MakeOpts): Promise<{ volId: string; imageSha: string }> {
  const volId = newVolumeId();
  const headId = newCommitId();
  const imageSha = sha(Math.floor(Math.random() * 16).toString(16));
  const bytes = o.bytes ?? GIB;
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, commit_seq, durable_seq, sync_mode, mount_path, forked_from_volume_id)
           VALUES (${volId}, ${o.org}, ${volId.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, ${bytes}, ${FP}, ${o.format ?? 1},
                   1, ${o.durable === false ? 0 : 1}, ${o.syncMode ?? 'git'}, ${o.mountPath ?? null}, ${o.fork ? 'vol_parent' : null})`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${headId}, ${volId}, ${o.org}, 1, true, 'init', 'system', ${imageSha}, ${sha('e')}, ${bytes}, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${headId} WHERE id = ${volId}`;
  vols.push(volId);
  return { volId, imageSha };
}

async function newOrg(): Promise<string> { const id = await makeOrg(pg); orgs.push(id); return id; }
async function formatOf(volId: string): Promise<number> { const [v] = await pg`SELECT vol_format FROM volumes WHERE id = ${volId}`; return Number(v.vol_format); }

async function capableHosts() {
  for (const h of hosts) {
    await pg`UPDATE hosts SET state = 'ready', vol_v = 14, vol_config_fingerprint = ${FP}, last_heartbeat = now(),
             metadata = ${pg.json({ volChunkV: 2, volConvertV: 1 })} WHERE id = ${h}`;
  }
}

async function convertCommands(volId: string) {
  return await pg`SELECT id, host_id, status, payload FROM host_commands WHERE op = 'volume.gateway.convert' AND payload->>'volumeId' = ${volId} ORDER BY created_at`;
}

beforeAll(async () => {
  if (!DB_READY) return;
  hosts.push(await makeHost(pg, { state: 'ready' }), await makeHost(pg, { state: 'ready' }));
  templateId = await makeTemplate(pg);
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  for (const v of vols) {
    await pg`DELETE FROM host_commands WHERE payload->>'volumeId' = ${v}`;
    await pg`DELETE FROM volume_mounts WHERE volume_id = ${v}`;
    await pg`UPDATE volumes SET head_commit_id = NULL WHERE id = ${v}`;
    await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
    await pg`DELETE FROM volumes WHERE id = ${v}`;
  }
  for (const o of orgs) {
    await pg`DELETE FROM sandboxes WHERE org_id = ${o}`;
    await cleanupOrg(pg, o);
  }
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  for (const h of hosts) await pg`DELETE FROM hosts WHERE id = ${h}`;
  await pg.end();
});

dbTest('the plan puts runner sources first, then Kortix drive volumes, and skips what cannot convert, with reasons', async () => {
  const { listBulkCandidates, buildPlan, bulkDefaults, renderPlan } = await import('./convertBulk');
  const runners = await newOrg();
  const kortix = await newOrg();
  const other = await newOrg();
  const sbx = await makeSandbox(pg, { orgId: runners, templateId, hostId: hosts[0] }, { state: 'running' });
  const src2 = await makeVolume({ org: runners, bytes: 2 * GIB });
  const src1 = await makeVolume({ org: runners, bytes: GIB });
  const fork = await makeVolume({ org: runners, fork: true });
  const drive = await makeVolume({ org: kortix, syncMode: 'drive', bytes: GIB });
  const git = await makeVolume({ org: kortix, syncMode: 'git' });
  const elsewhere = await makeVolume({ org: other });
  const root = await makeVolume({ org: runners, mountPath: '/' });
  const notDurable = await makeVolume({ org: runners, durable: false });
  const mounted = await makeVolume({ org: runners });
  const done = await makeVolume({ org: runners, format: 2 });
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state)
           SELECT ${`vm_bk_${Math.random().toString(36).slice(2, 10)}`}, ${mounted.volId}, ${runners}, ${sbx}, ${hosts[0]}, '/data', 1, head_commit_id, head_commit_id, 'mounted' FROM volumes WHERE id = ${mounted.volId}`;

  const opts = bulkDefaults({ runnerOrgs: [runners], kortixOrgs: [kortix] });
  const rows = (await listBulkCandidates(opts)).filter((r) => [runners, kortix, other].includes(r.orgId));
  const plan = buildPlan(rows, opts);
  expect(plan.eligible.map((r) => r.volumeId)).toEqual([src1.volId, src2.volId, drive.volId]);
  expect(plan.eligible.map((r) => r.cls)).toEqual(['runner_source', 'runner_source', 'kortix_drive']);
  const by = Object.fromEntries(rows.map((r) => [r.volumeId, r.skip]));
  expect(by[fork.volId]).toBe('out_of_scope');
  expect(by[git.volId]).toBe('out_of_scope');
  expect(by[elsewhere.volId]).toBe('out_of_scope');
  expect(by[root.volId]).toBe('root_disk');
  expect(by[notDurable.volId]).toBe('head_not_durable');
  expect(by[mounted.volId]).toBe('mounted');
  expect(by[done.volId]).toBeUndefined();   // format 2 is not a candidate at all
  expect(plan.perClass.runner_source).toEqual({ volumes: 2, bytes: 3 * GIB });
  expect(plan.totalBytes).toBe(4 * GIB);

  // The budget splits the schedule into hours; a volume bigger than the budget still gets its own hour.
  const small = buildPlan(rows, { budgetBytesPerHour: 2 * GIB });
  expect(small.schedule.map((s) => s.volumes)).toEqual([1, 1, 1]);
  expect(small.hours).toBe(3);
  expect(buildPlan(rows, { budgetBytesPerHour: 0 }).hours).toBeNull();
  const text = renderPlan(plan, opts);
  expect(text).toContain('3 volumes, 4.00 GiB');
  expect(text).toContain(src1.volId);

  // Opting in widens the scope, nothing else.
  const wide = buildPlan(rows.length ? await listBulkCandidates({ ...opts, include: ['runner_source', 'kortix_drive', 'runner_fork', 'kortix_other', 'other'] }) : rows, opts);
  expect(wide.eligible.map((r) => r.volumeId)).toContain(fork.volId);
  expect(wide.eligible.map((r) => r.volumeId)).toContain(git.volId);
  // An unknown org is an error, not an empty scope.
  await expect(listBulkCandidates(bulkDefaults({ runnerOrgs: ['org_nope_xyz'] }))).rejects.toThrow('unknown org');
  // Dry-run planning wrote nothing.
  for (const v of [src1, src2, drive]) expect(await convertCommands(v.volId)).toHaveLength(0);
});

/** Plays the hosts: answers every pending conversion, flipping through the control plane's own completion hook. */
function hostPlayer(fail: Set<string> = new Set()) {
  const seen = { maxInFlight: 0, maxPerHost: 0, passes: 0, startedPerPass: [] as number[] };
  const sleep = async () => {
    const { onConvertCommandComplete } = await import('./convert');
    const pending = await pg`SELECT id, host_id, payload FROM host_commands WHERE op = 'volume.gateway.convert' AND status IN ('pending', 'in_progress') AND payload->>'orgId' = ANY(${orgs})`;
    seen.passes++;
    seen.startedPerPass.push(pending.length);
    seen.maxInFlight = Math.max(seen.maxInFlight, pending.length);
    const per: Record<string, number> = {};
    for (const p of pending) per[p.host_id] = (per[p.host_id] ?? 0) + 1;
    seen.maxPerHost = Math.max(seen.maxPerHost, ...Object.values(per), 0);
    for (const p of pending) {
      if (fail.has(p.payload.volumeId)) {
        await pg`UPDATE host_commands SET status = 'failed', finished_at = now() - interval '1 minute', error_message = 'disk read error' WHERE id = ${p.id}`;
        await onConvertCommandComplete({ id: p.id, hostId: p.host_id, payload: p.payload }, 'failed', null, 'disk read error');
      } else {
        const result = { imageSha: p.payload.commit.imageSha, verified: true, blocks: 4, distinct: 4, converted: 4, failed: 0 };
        await pg`UPDATE host_commands SET status = 'done', finished_at = now() - interval '1 minute', result = ${pg.json(result)} WHERE id = ${p.id}`;
        await onConvertCommandComplete({ id: p.id, hostId: p.host_id, payload: p.payload }, 'done', result, null);
      }
    }
    // An hour passes: the budget window is empty again.
    await pg`UPDATE host_commands SET created_at = created_at - interval '2 hours' WHERE op = 'volume.gateway.convert' AND payload->>'orgId' = ANY(${orgs})`;
  };
  return { seen, sleep };
}

dbTest('the runner converts everything eligible within the per-host and global caps, runner sources before Kortix drives', async () => {
  const { runBulkConvert, bulkDefaults } = await import('./convertBulk');
  await capableHosts();
  const runners = await newOrg();
  const kortix = await newOrg();
  const drives = [await makeVolume({ org: kortix, syncMode: 'drive' }), await makeVolume({ org: kortix, syncMode: 'drive' })];
  const sources = [] as Array<{ volId: string }>;
  for (let i = 0; i < 5; i++) sources.push(await makeVolume({ org: runners }));
  const fork = await makeVolume({ org: runners, fork: true });
  const mounted = await makeVolume({ org: kortix, syncMode: 'drive' });
  const sbx = await makeSandbox(pg, { orgId: kortix, templateId, hostId: hosts[0] }, { state: 'running' });
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state)
           SELECT ${`vm_bk_${Math.random().toString(36).slice(2, 10)}`}, ${mounted.volId}, ${kortix}, ${sbx}, ${hosts[0]}, '/data', 1, head_commit_id, head_commit_id, 'mounted' FROM volumes WHERE id = ${mounted.volId}`;

  const player = hostPlayer();
  const p = await runBulkConvert(bulkDefaults({ runnerOrgs: [runners], kortixOrgs: [kortix], maxPerHost: 1, maxInFlight: 2, budgetBytesPerHour: 0, pollMs: 1 }), {
    sleep: player.sleep, settleMs: 0, log: () => {},
  });
  expect(p.done).toBe(true);
  expect(p.converted).toBe(7);
  expect(p.failed).toEqual([]);
  expect(p.deferred).toEqual({});   // a mounted volume is not a candidate at all
  expect(player.seen.maxInFlight).toBeLessThanOrEqual(2);
  expect(player.seen.maxPerHost).toBeLessThanOrEqual(1);
  expect(player.seen.maxInFlight).toBe(2);
  for (const s of sources) expect(await formatOf(s.volId)).toBe(2);
  for (const d of drives) expect(await formatOf(d.volId)).toBe(2);
  expect(await formatOf(fork.volId)).toBe(1);
  expect(await formatOf(mounted.volId)).toBe(1);
  // runner sources were all queued before the first Kortix drive.
  const order = await pg`SELECT payload->>'volumeId' AS v FROM host_commands WHERE op = 'volume.gateway.convert' AND payload->>'orgId' = ANY(${[runners, kortix]}) ORDER BY created_at, id`;
  const ids = order.map((r) => r.v);
  const lastSource = Math.max(...sources.map((s) => ids.indexOf(s.volId)));
  const firstDrive = Math.min(...drives.map((d) => ids.indexOf(d.volId)));
  expect(lastSource).toBeLessThan(firstDrive);
  // A second run has nothing to do and queues nothing.
  const before = (await pg`SELECT count(*)::int AS n FROM host_commands WHERE op = 'volume.gateway.convert' AND payload->>'orgId' = ANY(${[runners, kortix]})`)[0].n;
  const again = await runBulkConvert(bulkDefaults({ runnerOrgs: [runners], kortixOrgs: [kortix], pollMs: 1 }), { sleep: player.sleep, settleMs: 0, log: () => {} });
  expect(again.started).toBe(0);
  expect((await pg`SELECT count(*)::int AS n FROM host_commands WHERE op = 'volume.gateway.convert' AND payload->>'orgId' = ANY(${[runners, kortix]})`)[0].n).toBe(before);
});

dbTest('the hourly byte budget holds back starts until the window clears', async () => {
  const { runBulkConvert, bulkDefaults, currentLoad } = await import('./convertBulk');
  await capableHosts();
  const runners = await newOrg();
  for (let i = 0; i < 4; i++) await makeVolume({ org: runners, bytes: GIB });
  const player = hostPlayer();
  const p = await runBulkConvert(bulkDefaults({ runnerOrgs: [runners], maxPerHost: 4, maxInFlight: 8, budgetBytesPerHour: 2 * GIB, pollMs: 1 }), {
    sleep: player.sleep, settleMs: 0, log: () => {},
  });
  expect(p.converted).toBe(4);
  // 2 GiB per hour with 1 GiB volumes: never more than 2 in the same hour.
  expect(player.seen.maxInFlight).toBe(2);
  expect(player.seen.startedPerPass.filter((n) => n > 0)).toEqual([2, 2]);
  expect((await currentLoad()).usedBytes).toBe(0);   // all aged out
});

dbTest('a failing volume is reported and skipped; the rest finish; after maxAttempts it leaves the plan', async () => {
  const { runBulkConvert, bulkDefaults, listBulkCandidates } = await import('./convertBulk');
  await capableHosts();
  const runners = await newOrg();
  const bad = await makeVolume({ org: runners, bytes: GIB });
  const good = await makeVolume({ org: runners, bytes: 2 * GIB });
  const player = hostPlayer(new Set([bad.volId]));
  const opts = bulkDefaults({ runnerOrgs: [runners], maxAttempts: 1, budgetBytesPerHour: 0, pollMs: 1 });
  const p = await runBulkConvert(opts, { sleep: player.sleep, settleMs: 0, log: () => {} });
  expect(p.converted).toBe(1);
  expect(p.failed).toHaveLength(1);
  expect(p.failed[0]).toMatchObject({ volumeId: bad.volId, code: 'host_failed', error: 'disk read error' });
  expect(await formatOf(good.volId)).toBe(2);
  expect(await formatOf(bad.volId)).toBe(1);
  // The failure is on record in host_commands, so a fresh run (or a restart) skips it.
  const rows = await listBulkCandidates(opts);
  expect(rows.find((r) => r.volumeId === bad.volId)?.skip).toBe('retry_limit');
  const second = await runBulkConvert(opts, { sleep: player.sleep, settleMs: 0, log: () => {} });
  expect(second.started).toBe(0);
  expect(await convertCommands(bad.volId)).toHaveLength(1);
});

dbTest('a failure inside the settle window is reported once, not restarted, with maxAttempts above 1', async () => {
  const { runBulkConvert, bulkDefaults } = await import('./convertBulk');
  await capableHosts();
  const runners = await newOrg();
  const bad = await makeVolume({ org: runners, bytes: GIB });
  const player = hostPlayer(new Set([bad.volId]));
  const sleep = async () => { await player.sleep(); await new Promise((r) => setTimeout(r, 20)); };
  const p = await runBulkConvert(bulkDefaults({ runnerOrgs: [runners], maxAttempts: 3, budgetBytesPerHour: 0, pollMs: 1 }), { sleep, settleMs: 150, log: () => {} });
  expect(p.started).toBe(1);
  expect(p.failed).toHaveLength(1);
  expect(p.failed[0]).toMatchObject({ volumeId: bad.volId, code: 'host_failed' });
  expect(await convertCommands(bad.volId)).toHaveLength(1);
});

dbTest('a restart joins what is in flight instead of starting it again, and counts it against the caps', async () => {
  const { runBulkConvert, bulkDefaults, currentLoad } = await import('./convertBulk');
  await capableHosts();
  const runners = await newOrg();
  const a = await makeVolume({ org: runners });
  const b = await makeVolume({ org: runners });
  // First run: one volume allowed, then it is stopped (a crash) with the conversion in flight.
  let calls = 0;
  const first = await runBulkConvert(bulkDefaults({ runnerOrgs: [runners], maxVolumes: 1, maxInFlight: 1, budgetBytesPerHour: 0, pollMs: 1 }), {
    sleep: async () => {}, settleMs: 0, log: () => {}, shouldStop: () => ++calls > 1,
  });
  expect(first.stopped).toBe('stopped by signal');
  expect(first.started).toBe(1);
  const load = await currentLoad();
  expect(load.inFlight).toBe(1);
  // Second run with a global cap of 1: the in-flight conversion occupies it, so nothing new starts until it answers.
  const player = hostPlayer();
  const second = await runBulkConvert(bulkDefaults({ runnerOrgs: [runners], maxInFlight: 1, budgetBytesPerHour: 0, pollMs: 1 }), { sleep: player.sleep, settleMs: 0, log: () => {} });
  expect(second.started).toBe(1);   // only the other volume; the first was already in flight
  expect(player.seen.maxInFlight).toBe(1);
  expect(await formatOf(a.volId)).toBe(2);
  expect(await formatOf(b.volId)).toBe(2);
  expect(await convertCommands(a.volId)).toHaveLength(1);
  expect(await convertCommands(b.volId)).toHaveLength(1);
});

dbTest('a volume held only by archived, stopped or lost rows is eligible and its plan says so; an aborted one is skipped', async () => {
  const { listBulkCandidates, buildPlan, bulkDefaults, renderPlan, abortBulk } = await import('./convertBulk');
  const { startConversion } = await import('./convert');
  await capableHosts();
  const kortix = await newOrg();
  const idle = await makeVolume({ org: kortix, syncMode: 'drive' });
  for (const [state, sbxState] of [['parked', 'archived'], ['parked', 'stopped'], ['lost', 'archived']]) {
    const sbx = await makeSandbox(pg, { orgId: kortix, templateId, hostId: hosts[0] }, { state: sbxState });
    await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state)
             SELECT ${`vm_bk_${Math.random().toString(36).slice(2, 10)}`}, ${idle.volId}, ${kortix}, ${sbx}, ${hosts[0]}, '/data', 1, head_commit_id, head_commit_id, ${state} FROM volumes WHERE id = ${idle.volId}`;
  }
  const aborted = await makeVolume({ org: kortix, syncMode: 'drive' });
  const opts = bulkDefaults({ kortixOrgs: [kortix] });
  const { resolveVolume } = await import('./service');
  expect(await startConversion((await resolveVolume(kortix, aborted.volId))!)).toMatchObject({ ok: true });
  const logs: string[] = [];
  await abortBulk([aborted.volId], (s) => logs.push(s));
  expect(logs[0]).toContain('aborted 1 conversion(s); stays format 1');

  const rows = (await listBulkCandidates(opts)).filter((r) => r.orgId === kortix);
  const by = Object.fromEntries(rows.map((r) => [r.volumeId, r]));
  expect(by[idle.volId]).toMatchObject({ skip: null, idleRows: 3 });
  expect(by[aborted.volId].skip).toBe('aborted');
  const text = renderPlan(buildPlan(rows, opts), opts);
  expect(text).toContain(`${idle.volId}`);
  expect(text).toContain('(3 parked/lost rows take format 2 at their next start)');
  expect(text).toMatch(new RegExp(`${aborted.volId}.*aborted`));
  expect(await formatOf(aborted.volId)).toBe(1);
});
