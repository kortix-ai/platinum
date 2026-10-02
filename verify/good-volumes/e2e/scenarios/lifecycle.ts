// Volumes around sandbox lifecycle edges: a restore that moves the sandbox,
// a delete, a detach that outlives the request, and the refusals a detach or
// attach can meet. Every resource is named st-life-* so a rig shared with
// other runs can tell them apart.
import { ApiError, type Volume } from '../lib/api';
import { Sandbox, type Ctx, type Scenario } from '../lib/harness';
import { sha256 } from '../lib/util';

const D = '/data';
const PREFIX = 'st-life';

async function volume(ctx: Ctx, suffix: string, mode: 'git' | 'drive'): Promise<Volume> {
  const v = await ctx.api.createVolume(`${PREFIX}-${suffix}-${Date.now().toString(36)}`, mode);
  ctx.defer(() => ctx.deleteVolumeWhenFree(v.id, 180_000));
  return v;
}

/** A sandbox named st-life-*, on rig host `host`, deleted at cleanup unless it already was. */
async function sandbox(ctx: Ctx, host: number, volumes: Record<string, { volume: string; read_only?: boolean }>): Promise<Sandbox> {
  const s = await ctx.api.createSandbox({ template: ctx.template(host), cpu: 2, ram_mb: 1024, volumes, name: `${PREFIX}-${Date.now().toString(36)}` } as any);
  ctx.defer(async () => { try { await ctx.api.deleteSandbox(s.id); } catch (e) { if (!(e instanceof ApiError && e.status === 404)) throw e; } });
  await ctx.waitState(s.id, 'running', 180_000);
  return new Sandbox(ctx, s.id, ctx.rig.hosts[host % ctx.rig.hosts.length]?.alias ?? '?');
}

/** Random bytes written in the guest and NOT synced: they sit in the guest page cache. Returns their sha256. */
async function dirtyWrite(s: Sandbox, path: string, mib: number): Promise<string> {
  return (await s.out(`head -c ${mib * 1048576} /dev/urandom > ${path} && sha256sum ${path} | cut -d' ' -f1`)).trim();
}

async function volumeSha(ctx: Ctx, v: string, path: string): Promise<string | null> {
  try { return sha256((await ctx.api.read(v, path)).body); } catch (e) {
    if (e instanceof ApiError && e.status === 404) return null;
    throw e;
  }
}

async function liveMounts(ctx: Ctx, v: string) {
  return (await ctx.api.volumeMounts(v)).mounts.filter((m: any) => !m.unmounted_at && m.state !== 'unmounted');
}

// ---------------------------------------------------------------- bug: restore_from_backup lost the last writes
const restoreFromBackup: Scenario = {
  id: 'lc01-restore-backup-keeps-last-write',
  title: 'restore-from-backup of a running sandbox keeps the writes it had not synced, on the same host and on another',
  tags: ['guest', 'multi-host'], minHosts: 2,
  async run(ctx) {
    const v = await volume(ctx, 'rb', 'drive');
    // Start on the busier host (h2), so the scheduler's re-pick tends to move it.
    const s = await sandbox(ctx, 1, { [D]: { volume: v.name } });
    await s.sh(`echo seed > ${D}/seed.txt && sync`);
    await ctx.until('the seed reaches the volume', async () => (await volumeSha(ctx, v.id, '/seed.txt')) !== null, 30_000, 500);
    await ctx.api.http.json('POST', `/v1/sandboxes/${s.id}/backup`, { body: {} });
    await ctx.until('the backup completes', async () => {
      const r = await ctx.api.getSandbox(s.id);
      const st = r.backup_state ?? r.backupState;
      if (st === 'failed') throw new Error(`backup failed: ${JSON.stringify(r).slice(0, 300)}`);
      return st === 'completed';
    }, 300_000, 2000);
    let moved = 0;
    for (let i = 1; i <= 4 && moved === 0; i++) {
      const path = `/rb-${i}.bin`;
      const want = await dirtyWrite(s, `${D}${path}`, 2);
      const r = await ctx.api.http.json<any>('POST', `/v1/sandboxes/${s.id}/restore-from-backup`, { body: {} });
      const crossHost = r.host_id !== r.prev_host_id;
      if (crossHost) moved++;
      ctx.log(`   restore ${i}: ${r.prev_host_id} -> ${r.host_id}${crossHost ? ' (cross-host)' : ' (same host)'}`);
      await ctx.waitState(s.id, 'running', 300_000);
      const got = await ctx.until(`${path} reaches the volume after the restore`, () => volumeSha(ctx, v.id, path), 90_000, 1000)
        .catch(() => null);
      ctx.eq(got, want, `the unsynced write ${path} survives a ${crossHost ? 'cross-host' : 'same-host'} restore-from-backup`);
      // The restored guest sees the volume at head, its own last write included.
      const inGuest = await ctx.until(`${path} is visible in the restored guest`, async () => {
        const out = await s.out(`sha256sum ${D}${path} 2>/dev/null | cut -d' ' -f1 || true`);
        return out === want ? out : null;
      }, 60_000, 1000).catch(() => null);
      ctx.eq(inGuest, want, `the restored guest reads ${path}`);
    }
    if (!moved) ctx.log('   note: the scheduler kept the sandbox on its host every time; the cross-host path was not exercised');
  },
};

// ---------------------------------------------------------------- bug: orphan mount row after a sandbox delete
const deleteFreesVolume: Scenario = {
  id: 'lc02-delete-sandbox-frees-volume',
  title: 'deleting a sandbox mid-sync ends its mount within seconds, keeps its unsynced write, and the volume deletes',
  tags: ['guest'],
  async run(ctx) {
    const v = await ctx.api.createVolume(`${PREFIX}-del-${Date.now().toString(36)}`, 'drive');
    let deleted = false;
    ctx.defer(async () => { if (!deleted) await ctx.deleteVolumeWhenFree(v.id, 300_000); });
    for (let i = 0; i < 4; i++) {
      const s = await sandbox(ctx, i, { [D]: { volume: v.name } });
      const want = await dirtyWrite(s, `${D}/e${i}.bin`, 3);
      // API writes move head: each one sends the mount a drive sync, so the
      // delete lands while syncs are queued or running on the sandbox.
      const puts = (async () => { for (let k = 0; k < 5; k++) await ctx.api.write(v.id, `/pd-${i}-${k}.txt`, `x${k}`).catch(() => {}); })();
      // The last round deletes under a backup: the host defers the delete
      // while the backup runs, and the heartbeat reaps the VM meanwhile.
      if (i === 3) await ctx.api.http.json('POST', `/v1/sandboxes/${s.id}/backup`, { body: {} });
      await Bun.sleep(300);
      const t0 = performance.now();
      await ctx.api.deleteSandbox(s.id);
      await ctx.until('the deleted sandbox\'s mount ends', async () => (await liveMounts(ctx, v.id)).length === 0, 60_000, 250);
      const endedMs = performance.now() - t0;
      ctx.metric('mount_ended_after_delete_ms', endedMs);
      ctx.log(`   iteration ${i}: mount ended ${endedMs.toFixed(0)} ms after the delete`);
      ctx.check(endedMs < 20_000, `the mount ended ${endedMs.toFixed(0)} ms after the sandbox delete (bar 20 s)`);
      await puts;
      ctx.eq(await volumeSha(ctx, v.id, `/e${i}.bin`), want, `the write the guest had not synced (e${i}.bin) is in the volume`);
    }
    const t1 = performance.now();
    await ctx.api.deleteVolume(v.id);
    deleted = true;
    ctx.metric('volume_delete_ms', performance.now() - t1);
  },
};

// ---------------------------------------------------------------- bug: a long detach 502'd and could stay 'unmounting'
const slowDetach: Scenario = {
  id: 'lc03-slow-detach-202',
  title: 'a detach whose final commit runs long answers 202 with a command id well before the proxy timeout, and the mount settles',
  tags: ['guest'],
  async run(ctx) {
    const v = await volume(ctx, 'det', 'git');
    const s = await sandbox(ctx, 0, {});
    await ctx.api.attach(s.id, '/big', { volume: v.name });
    const mib = Number(process.env.GV_DETACH_MIB ?? 3072);
    // Incompressible and unsynced: the detach's final commit uploads all of it.
    await s.sh(`head -c ${mib * 1048576} /dev/urandom > /big/blob.bin`, { timeoutMs: 180_000 });
    const t0 = performance.now();
    const res = await ctx.api.http.fetch('DELETE', `/v1/sandboxes/${s.id}/volumes/${encodeURIComponent('/big')}`, { query: { commit: true }, timeoutMs: 180_000 });
    const ms = performance.now() - t0;
    const body: any = await res.json().catch(() => null);
    ctx.metric('detach_response_ms', ms);
    ctx.log(`   detach answered ${res.status} after ${ms.toFixed(0)} ms: ${JSON.stringify(body).slice(0, 200)}`);
    ctx.check(res.status === 200 || res.status === 202, `the detach answers 200 or 202 (got ${res.status})`);
    ctx.check(ms < 45_000, `the detach answered in ${ms.toFixed(0)} ms, well inside the 60 s proxy limit`);
    if (res.status === 202) ctx.check(typeof body?.command_id === 'string', 'a 202 names the command to poll');
    // Settles: the row ends and stops counting toward the mount cap.
    await ctx.until('the detached mount ends', async () => (await ctx.api.sandboxMounts(s.id)).mounts.length === 0, 240_000, 1000);
    ctx.eq(await liveMounts(ctx, v.id), [], 'no live mount of the volume is left');
  },
};

// ---------------------------------------------------------------- bugs: truthful and clean detach/attach refusals
const refusals: Scenario = {
  id: 'lc04-detach-attach-refusals',
  title: 'attach at a busy guest path is a 4xx, a pull racing a detach fails clean, commit=false discards',
  tags: ['guest'],
  async run(ctx) {
    const v = await volume(ctx, 'ref', 'git');
    const s = await sandbox(ctx, 0, {});

    // /tmp is already a mount point in the guest: the path is the problem, not the service.
    let e: unknown = null;
    try { await ctx.api.attach(s.id, '/tmp', { volume: v.name }); } catch (x) { e = x; }
    ctx.check(e instanceof ApiError && e.status === 409 && e.code === 'path_exists' && !/mount_path_in_use:/.test(e.message), `attach at /tmp is refused with 409 path_exists (got ${e instanceof ApiError ? `${e.status} ${e.code}` : String(e)})`);
    if (e instanceof ApiError) ctx.log(`   attach /tmp: ${e.status} ${JSON.stringify(e.body).slice(0, 200)}`);
    ctx.eq((await ctx.api.sandboxMounts(s.id)).mounts.length, 0, 'the refused attach left no mount row');

    // A pull racing a detach: whichever loses answers without host internals.
    for (let i = 0; i < 3; i++) {
      await ctx.api.attach(s.id, '/g', { volume: v.name });
      await s.sh(`echo ${i} > /g/race-${i}.txt`);
      const [pull, det] = await Promise.allSettled([ctx.api.mountPull(s.id, '/g'), ctx.api.detach(s.id, '/g', true)]);
      ctx.log(`   race ${i}: pull ${pull.status === 'fulfilled' ? 'ok' : (pull.reason as ApiError).status + ' ' + (pull.reason as ApiError).code}, detach ${det.status === 'fulfilled' ? 'ok' : (det.reason as ApiError).status + ' ' + (det.reason as ApiError).code}`);
      for (const [what, r] of [['pull', pull], ['detach', det]] as const) {
        if (r.status === 'fulfilled') continue;
        const err = r.reason;
        const text = err instanceof ApiError ? JSON.stringify(err.body) : String(err);
        ctx.check(!/cloud.?hypervisor|ch remove-device|ch add-disk|HttpApiClient|exit status/i.test(text), `the ${what} error names no host internals: ${text.slice(0, 300)}`);
        ctx.check(err instanceof ApiError && err.status < 500, `the losing ${what} is a 4xx, not a 5xx (${err instanceof ApiError ? `${err.status} ${err.code}` : ''})`);
      }
      await ctx.until('the race settles', async () => (await ctx.api.sandboxMounts(s.id)).mounts.length === 0 ? true : (await ctx.api.detach(s.id, '/g', true).catch(() => null), false), 60_000, 1000);
    }

    // commit=false discards what the guest had not committed: nothing of the
    // mount lands after the answer, and a commit that landed while the detach
    // ran (one already in flight) is reported, not hidden behind commit:null.
    for (let i = 0; i < 4; i++) {
      await ctx.api.attach(s.id, '/d', { volume: v.name });
      await s.sh(`echo discard-${i} > /d/discard-${i}.txt`);
      await Bun.sleep(i * 700);
      const before = await volumeSha(ctx, v.id, `/discard-${i}.txt`);
      const r = await ctx.api.detach(s.id, '/d', false);
      const atAnswer = await volumeSha(ctx, v.id, `/discard-${i}.txt`);
      await Bun.sleep(6_000);
      const later = await volumeSha(ctx, v.id, `/discard-${i}.txt`);
      ctx.log(`   discard ${i}: before=${before ? 'present' : 'absent'} at-answer=${atAnswer ? 'present' : 'absent'} later=${later ? 'present' : 'absent'} commit=${r.commit ? r.commit.commit_id : 'null'}`);
      ctx.eq(later, atAnswer, `nothing of the discarded mount lands after the detach answered (round ${i})`);
      // A commit the guest's own sync had already queued can land while the
      // detach runs (or just before it, between the read above and the
      // request); when the detach saw it land, it names it.
      if (r.commit !== null) ctx.check(atAnswer !== null, `a reported commit holds the write (round ${i}: ${JSON.stringify(r)})`);
    }

    // Discarded at once, in a drive volume (its commits land on head): the
    // only flush is the guest unmount's own writeback, which the hold keeps
    // from committing even while the device stops. Nothing lands, nothing is
    // reported.
    const dv = await volume(ctx, 'dis', 'drive');
    for (let i = 0; i < 10; i++) {
      await ctx.api.attach(s.id, '/q', { volume: dv.name });
      await s.sh(`echo now-${i} > /q/now-${i}.txt`);
      const r = await ctx.api.detach(s.id, '/q', false);
      await Bun.sleep(1_500);
      const sha = await volumeSha(ctx, dv.id, `/now-${i}.txt`);
      ctx.check(r.commit === null && sha === null, `an immediate discard lands nothing (round ${i}: commit=${r.commit ? r.commit.commit_id : 'null'}, file ${sha ? 'present' : 'absent'})`);
    }
  },
};

export const lifecycleScenarios: Scenario[] = [restoreFromBackup, deleteFreesVolume, slowDetach, refusals];
