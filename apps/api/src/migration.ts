// Cross-host sandbox migration.
//
// Mechanism (works for sim multi-host on same physical box and for real cluster):
//   1. If sandbox is running, queue sandbox.stop on the source host. Wait for
//      state='stopped' (existing pauseAndSave path — produces stop-snap on disk).
//   2. Copy /var/dnah/data/vms/<id>/ from source.dataRoot → target.dataRoot.
//      • Same physical box: cp -a --reflink=auto (instant on XFS).
//      • Different boxes: rsync -a -e ssh source:.../vms/<id>/ target_ip:.../vms/.
//   3. UPDATE sandboxes SET host_id = target.id.
//   4. Queue sandbox.start on the target host. Wait for state='running'.
//   5. Cleanup source's vms/<id>/ dir (best-effort).
//
// State machine: running → migrating → starting → running. (Or stopped if user
// passed `keep_stopped=true`.)

import { db } from './db/client';
import { sandboxes, hosts, hostCommands, volumes } from './db/schema';
import { eq, sql, and, isNull } from 'drizzle-orm';
import { enqueueHostCommand } from './hostCommandPolicy';

export type MigrateOpts = { targetHostId: string; keepStopped?: boolean };

export async function migrateSandbox(sandboxId: string, opts: MigrateOpts): Promise<{ ok: true; targetHostId: string; finalState: string }> {
  const [sbx] = await db.select().from(sandboxes).where(eq(sandboxes.id, sandboxId)).limit(1);
  if (!sbx || sbx.deletedAt) throw new Error('sandbox not found');
  if (sbx.hostId === opts.targetHostId) throw new Error('already on target host');
  if (!['running', 'stopped', 'migrating'].includes(sbx.state)) throw new Error(`sandbox in ${sbx.state}, can't migrate`);

  // Volume safety gate. v1 volumes are host-local ext4 files with NO cross-host
  // transfer (hosts/host-agent/.../volumes.go) — migration moves only vms/<id>/,
  // not volumes/. Moving a sandbox with an attached volume would silently leave
  // the data on the source: the VM boots on the target without it and the volume
  // row strands pointing at a sandbox that's no longer co-located. Fail closed —
  // the caller must detach first. (Host-loss failover routes through here too:
  // the volume is already gone with the dead host, so refusing surfaces that
  // honestly instead of a silent partial restore.)
  const attached = await db.select({ id: volumes.id }).from(volumes).where(and(
    eq(volumes.attachedTo, sandboxId),
    eq(volumes.state, 'attached'),
    isNull(volumes.deletedAt),
  ));
  if (attached.length) {
    const ids = attached.map((v) => v.id).join(', ');
    throw new Error(
      `cross-host move refused: sandbox has attached volume(s) [${ids}] which are ` +
      `host-local in v1 and cannot follow. Detach them first ` +
      `(POST /v1/volumes/:id/detach), then migrate.`,
    );
  }

  const [src] = await db.select().from(hosts).where(eq(hosts.id, sbx.hostId!)).limit(1);
  const [tgt] = await db.select().from(hosts).where(eq(hosts.id, opts.targetHostId)).limit(1);
  if (!src) throw new Error('source host row missing');
  if (!tgt) throw new Error('target host not found');
  // Snapshot-compatibility gate. CH's --restore performs a bitwise
  // CPUID subset check at first VCPU init; mismatched vendors or
  // distant SKU generations always fail with CpuidCheckCompatibility
  // (observed 2026-05-28: waw-3 Intel Haswell → dnah-h1 AMD Epyc
  // failed at t+130s after a full S3 fetch — the bytes had moved and
  // the user had waited two minutes for nothing). Refuse up front when
  // both sides have a known family and they disagree; an empty string
  // on either side falls through to the legacy path because the host
  // pre-dates this taxonomy and we don't have signal to refuse on.
  if (src.family && tgt.family && src.family !== tgt.family) {
    throw new Error(
      `cross-family migration refused: source host ${src.id} family=${src.family} ` +
      `but target ${tgt.id} family=${tgt.family} — CH /restore will fail at VCPU ` +
      `init (CpuidCheckCompatibility). Pick a target in family ${src.family}.`,
    );
  }
  const srcRoot = (src.metadata as any)?.dataRoot ?? '/var/dnah/data';
  const tgtRoot = (tgt.metadata as any)?.dataRoot ?? '/var/dnah/data';
  if (Date.now() - tgt.lastHeartbeat.getTime() > 30000) throw new Error('target host unhealthy (heartbeat stale)');

  console.log(`[migrate] ${sandboxId}: ${src.id} (${srcRoot}) → ${tgt.id} (${tgtRoot})`);
  const startedRunning = sbx.state === 'running';
  // Hoisted out of the try below so the post-migration summary log can read them.
  let fastPathOk = false;
  let fetchMs = 0;
  let fetchResult: any = null;

  // Wrap the byte-moving steps: any failure after we flip to a transient state
  // ('migrating'/'starting') would otherwise strand the row there forever — no
  // reconciler path repairs a stuck migration. On failure the VM is running
  // nowhere and its data is intact under host_id, so 'stopped' is the truthful,
  // /start-recoverable state.
  try {
  // Step 1: stop on source if needed.
  if (startedRunning) {
    await enqueueHostCommand({
      hostId: src.id, sandboxId, op: 'sandbox.stop',
      payload: { sandboxId },
    });
    await db.update(sandboxes).set({ state: 'migrating' }).where(eq(sandboxes.id, sandboxId));
    if (!await waitState(sandboxId, 'stopped', 30000)) throw new Error('stop on source did not complete');
  } else {
    // Stopped → cross-host transfer/fetch. The target host writes
    // partial files to its jail during the transfer; if state stays
    // 'stopped' and host_id still points at source, the target's
    // heartbeat will report the half-filled dir in diskJailDirs and
    // the CP's reap-query will tell the target to RemoveAll mid-write
    // (the query only spares host_id=this_host OR state='migrating').
    // Flip to migrating BEFORE the transfer so the reap-query keeps
    // the dir; restored to 'stopped' (or 'starting') below.
    await db.update(sandboxes).set({ state: 'migrating' }).where(eq(sandboxes.id, sandboxId));
  }

  // Step 2: get the sandbox's bytes onto the target host.
  //
  // Fast path (CAS): if the source host already uploaded S3 refs after
  // the last pause (sbx.snapRefs*Key columns populated, set via the
  // /internal/hosts/:id/sandboxes/:sbxId/snap-refs endpoint), the
  // target pulls rootfs + memory chunks from S3 in parallel. The
  // per-host /var/dnah/data/cas-chunks cache means any chunk already
  // on the target (zero pages, template-shared chunks, prior tenants)
  // is free — typical kortix-computer cross-host pull moves ~1-2 GB
  // over the wire vs. 17-25 GB for a full rsync.
  //
  // Slow path (rsync): everything else — sandbox built before the S3
  // upload feature, S3 upload still in flight, or PT_STOP_SNAP_S3
  // disabled on the source. The source host streams the bytes over
  // ssh to the target via the existing sandbox.transfer command.
  //
  // We always prefer fast path when refs exist AND the target host is
  // S3-capable. If fast path fails (S3 outage, target lacks S3 config),
  // we fall back to rsync rather than fail migration.
  // Freshness guard (defense in depth behind the host's snap-refs clear):
  // refs are only trustworthy if their upload belongs to the stop that put
  // the sandbox in its CURRENT stopped state. A disk-only stop (warm fork,
  // or the snapshot-safety gate's degrade) produces no upload, so refs from
  // a PRIOR full stop would point at stale RAM — restoring them cross-host
  // resurrects pre-stop memory. uploaded_at >= stopped_at iff the upload
  // happened for (or after) this stop; the async uploader always lands
  // after the stop transition, so legitimately-fresh refs pass. When in
  // doubt we fall back to rsync — slower, never wrong.
  const refsFresh = !!(sbx.snapRefsUploadedAt && (!sbx.stoppedAt || sbx.snapRefsUploadedAt >= sbx.stoppedAt));
  const haveS3Refs = !!(sbx.snapRefsRootfsKey && sbx.snapRefsMemKey) && refsFresh;
  const tgtS3Capable = !!(tgt.metadata as any)?.s3Configured;
  if (haveS3Refs && tgtS3Capable) {
    const fetchCmd = await enqueueHostCommand({
      hostId: tgt.id, sandboxId, op: 'sandbox.fetch_snap',
      payload: {
        sandboxId,
        refs: {
          rootfsManifestKey: sbx.snapRefsRootfsKey,
          rootfsSizeBytes:   sbx.snapRefsRootfsSize ?? 0,
          memManifestKey:    sbx.snapRefsMemKey,
          memSizeBytes:      sbx.snapRefsMemSize ?? 0,
          sidecarS3Key:      sbx.snapRefsSidecarKey ?? '',
          s3Bucket:          sbx.snapRefsBucket ?? '',
        },
      },
    });
    // 10 min cap: dominated by S3 GET throughput on the target, parallel
    // chunk fetches at default parallelism=16 — a fully cold 8 GiB pull
    // is ~30-60 s in a tight DC, way under the cap. The cap exists for
    // unhealthy target hosts where the cmd never gets picked up.
    const tFetch = Date.now();
    fastPathOk = await waitCommand(fetchCmd, 600000);
    fetchMs = Date.now() - tFetch;
    if (!fastPathOk) {
      console.warn(`[migrate] ${sandboxId}: S3 fast path failed (cmd=${fetchCmd} after=${fetchMs}ms), falling back to rsync`);
    } else {
      // Pull the fetch_snap result for the warm-vs-cold breakdown.
      // Used in the summary log line below + future Grafana panels.
      const r = await db.execute(sql`SELECT result FROM ${hostCommands} WHERE id = ${fetchCmd} LIMIT 1`);
      const row = (r as any[])[0];
      fetchResult = row?.result ?? null;
    }
  }
  if (!fastPathOk) {
    // Same-box vs cross-box decision for rsync source. Bug we hit:
    // null === null is true, so two distinct hosts both lacking
    // internalIp would have been classified as same-box. Only equate
    // when both sides actually have an internal IP set.
    const sameBox =
      src.publicIp === tgt.publicIp ||
      (!!src.internalIp && !!tgt.internalIp && src.internalIp === tgt.internalIp);
    const xferCmd = await enqueueHostCommand({
      hostId: src.id, sandboxId, op: 'sandbox.transfer',
      payload: {
        sandboxId,
        targetPath: `${tgtRoot}/vms`,
        targetHost: sameBox ? '' : tgt.publicIp,
      },
    });
    // 10 min: a 16 GB rootfs over a 200 Mbps inter-host link sits around 11
    // min uncompressed, but rsync skips empty/sparse blocks so it's normally
    // ~3 min for kortix-computer. 60s was the original default and immediately
    // tripped on any sandbox bigger than ~1 GB.
    if (!await waitCommand(xferCmd, 600000)) throw new Error('transfer to target did not complete');
  }

  // Step 3: flip the host_id pointer.
  await db.update(sandboxes).set({ hostId: tgt.id }).where(eq(sandboxes.id, sandboxId));

  // Step 4: start on target if it was running before. If the sandbox
  // entered migration in state='stopped' (we forced 'migrating' for
  // the duration), restore 'stopped' now so callers don't see a
  // permanently-stuck 'migrating' row.
  if (startedRunning && !opts.keepStopped) {
    await db.update(sandboxes).set({ state: 'starting' }).where(eq(sandboxes.id, sandboxId));
    await enqueueHostCommand({
      hostId: tgt.id, sandboxId, op: 'sandbox.start',
      payload: { sandboxId },
    });
    if (!await waitState(sandboxId, 'running', 30000)) throw new Error('start on target did not complete');
  } else if (!startedRunning) {
    await db.update(sandboxes).set({ state: 'stopped' }).where(eq(sandboxes.id, sandboxId));
  }
  } catch (e) {
    await db.update(sandboxes).set({ state: 'stopped' }).where(eq(sandboxes.id, sandboxId)).catch(() => {});
    throw e;
  }

  // Step 5: cleanup source's dir (best-effort). Queued on source host-agent
  // because it has the file perms; result not awaited.
  await enqueueHostCommand({
    hostId: src.id, sandboxId, op: 'sandbox.delete_dir',
    payload: { sandboxId },
  });

  const [final] = await db.select().from(sandboxes).where(eq(sandboxes.id, sandboxId)).limit(1);

  // FAA observability: single summary line per migration. Operator + future
  // metrics scraper can answer "is the fast path actually winning?" without
  // join-grepping host-agent + CP logs. Keys: via=fast|rsync, fetch_ms,
  // and the per-object byte breakdown for warm-vs-cold cache analysis
  // (chunks-from-S3 vs chunks-from-local-cache; the host-agent's
  // sandbox.fetch_snap result carries these).
  const fr = (fetchResult ?? {}) as any;
  const via = fastPathOk ? 'fast' : 'rsync';
  console.log(
    `[migrate] ${sandboxId}: ${src.id} → ${tgt.id} via=${via} fetch_ms=${fetchMs} ` +
    `rootfs_bytes=${fr.rootfsBytes ?? 0} mem_bytes=${fr.memBytes ?? 0} final=${final!.state}`,
  );
  return { ok: true, targetHostId: tgt.id, finalState: final!.state };
}

async function waitCommand(cmdId: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await db.execute(sql`SELECT status FROM ${hostCommands} WHERE id = ${cmdId} LIMIT 1`);
    const row = (r as any[])[0];
    if (row?.status === 'done') return true;
    if (row?.status === 'failed') return false;
    await Bun.sleep(25);
  }
  return false;
}

async function waitState(sandboxId: string, target: 'running' | 'stopped', timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await db.execute(sql`SELECT state FROM ${sandboxes} WHERE id = ${sandboxId} LIMIT 1`);
    const row = (r as any[])[0];
    if (!row) return false;
    if (row.state === target) return true;
    if (row.state === 'failed-start') return false;
    await Bun.sleep(50);
  }
  return false;
}
