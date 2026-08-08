// S3 CAS chunk garbage collection — the global-bucket counterpart to the
// host-agent's LOCAL cas-chunk GC (hosts/host-agent/cmd/host-agent/gc.go).
//
// The host GC only reclaims a host's local /var/platinum/data/cas-chunks dir.
// Nothing reclaimed the CHUNKS IN S3: the reconciler deletes a deleted
// sandbox's manifest/archive/backup objects but DELIBERATELY never touches
// chunks — they're content-addressed and shared across every template / snap /
// org that ever produced the same plaintext page, so a per-sandbox delete can't
// know whether a chunk is still referenced elsewhere. Net effect: S3 chunk
// bytes grew monotonically. A slow leak (dedup keeps it sub-linear, never a
// correctness or availability problem) — but a leak.
//
// This is the missing refcount sweep. It runs CP-side, leader-gated, because it
// is a single GLOBAL operation over one bucket — exactly one CP should ever run
// it, and the CP already owns the live-manifest set that backs
// /internal/gc/chunk-manifests. A chunk is an orphan iff NO live manifest
// references its SHA. Live = active templates (ready/building, not the
// __deleted rebuild leftovers) + every non-deleted sandbox's stop-snap
// rootfs+memory manifest. Identical predicate to the route at server.ts.
//
// ── SAFETY ──────────────────────────────────────────────────────────────────
// Unlike the local GC (where a wrong delete is merely a re-fetch from S3), here
// S3 *is* the backing store: a wrongly-deleted chunk that is actually
// referenced = PERMANENT data loss (a template/snapshot becomes unrestorable).
// So every guard below is load-bearing:
//
//   1. FAIL-CLOSED. If the manifest list, ANY single manifest fetch, or ANY
//      bucket LIST page errors, we ABORT the whole run without deleting one
//      byte. A partial live set would mis-classify in-use chunks as orphans.
//   2. NON-EMPTY GUARD. If the computed live set is empty (0 live manifests or
//      0 live chunks) we abort — the fleet always has active templates, so an
//      empty set means the live-set computation is broken, not that everything
//      is garbage.
//   3. SAFETY WINDOW. Skip any chunk whose S3 LastModified is younger than 48h.
//      Covers a just-built snapshot whose chunks are PUT but whose DB snap_refs
//      row hasn't committed yet (so its manifest isn't in this cycle's live
//      set). Snapshots complete in seconds; 48h is enormous head-room.
//   4. WHITELIST IS SHA-KEYED, BUCKET-AGNOSTIC. liveChunks is the union of SHAs
//      across ALL live manifests regardless of which bucket the manifest sits
//      in, so a chunk in our swept prefix that's referenced by a manifest in a
//      different bucket is still protected. We only ever DELETE from the single
//      configured chunk store (PT_S3_BUCKET/<PT_S3_PREFIX>/chunks/) — the
//      authoritative location every host writes to. Chunks in any other
//      bucket/prefix are left untouched (logged, never deleted).
//
// Operability: runCasChunkGc({ dryRun:true }) reports exactly what it WOULD
// delete (count + bytes) without touching anything. Wired to a manual admin
// trigger (POST /internal/gc/cas-sweep?dryRun=1) and run dry-run-first before
// the daily real loop is trusted.

import { capabilityLost } from './capabilityLoss';
import { hostname } from 'node:os';
import { randomBytes } from 'node:crypto';
import { sql } from './db/client';
import { isLeader } from './leader';
import { myDatacenters } from './regions';

// Mirror the host GC's 24h, doubled for the S3 path because the stakes are
// permanent loss rather than a re-fetch. No env knob — this is a safety floor,
// not a tunable.
const SAFETY_WINDOW_MS = 48 * 60 * 60 * 1000;
// Bounded delete fan-out. Scaleway Object Storage rate-limits per-bucket
// request rate; 64-wide tripped "You're being rate limited!" on the initial
// 320k-object cleanup. 24-wide stays under the throttle while still draining a
// large backlog in a couple of minutes. Steady-state daily runs delete only a
// handful, so this is never the bottleneck.
const DELETE_CONCURRENCY = 24;
// A quarantine costs four requests where a delete cost one, so it gets its own,
// lower bound against the same per-bucket throttle.
const QUARANTINE_CONCURRENCY = 8;
// Daily — the leak is slow; there is nothing to gain from running it hotter,
// and a destructive global sweep should be infrequent + observable.
const RUN_INTERVAL_MS = 24 * 60 * 60 * 1000;
// Let a freshly-elected leader settle (and let an operator catch a bad deploy)
// before the first destructive run fires.
const FIRST_RUN_DELAY_MS = 15 * 60 * 1000;

// The quarantine namespace's wire version: the reader contract a host must
// implement before this sweep is allowed to move a byte into it. Bump only if
// the trash key layout changes, and only together with cas.TrashChunkKey.
export const CAS_TRASH_WIRE_VERSION = 1;

// Host states that can still need to READ a chunk, now or shortly.
//
// Materialization happens on start/resume, so any host that can hold a running
// VM can demand any chunk its manifests name. `draining` is in for the same
// reason it is in LEASEABLE_HOST_STATES: it is still running every VM it holds.
//
// `quarantined` and `verifying` are in because BOTH CAN BECOME ACTIVE AGAIN
// without any new information reaching this sweep. `quarantined` is an
// operator-set sticky state (hosts.ts: "operator-set states and stay sticky"),
// so it is one dashboard click from `ready`. `verifying` is the state a host
// registers into, and nothing guarantees it registered on a current binary — a
// rollback lands exactly there. Excluding them meant a host could sit out the
// gate at v0, get flipped to ready, and immediately be asked to materialize
// something whose chunks were moved while it was not being counted.
//
// `lost` and `gone` are deliberately OUT. Waiting on a box that is not
// answering would wedge the sweep behind a dead machine forever, and this file
// has learned twice now that a sweep which silently never runs is its own
// outage. A `lost` host that comes back re-registers into `verifying`, which is
// gated above, so it cannot slip in unnoticed either.
//
// `installing` is OUT because there is no agent yet to have an opinion: it has
// never heartbeaten, so counting it would gate the sweep on every install in
// progress. It becomes `verifying` before it can serve anything.
export const QUARANTINE_READER_STATES = ['ready', 'draining', 'quarantined', 'verifying'] as const;

// How many chunks move between gate re-checks. The gate is a statement about
// the fleet AT AN INSTANT, and a sweep is not an instant — prod's took long
// enough to move 118,837 objects across two days. A single check up front
// licenses every move that follows it, including the ones that happen after an
// agent rolls back or an operator un-quarantines a host still on an old build.
//
// 500 is ~a minute of moving at QUARANTINE_CONCURRENCY, so a fleet that
// regresses is noticed in about that, against one extra host query per batch.
const QUARANTINE_BATCH = 500;

type S3Cfg = { bucket: string; endpoint: string; access: string; secret: string; region: string; prefix: string };

function s3Cfg(): S3Cfg | null {
  const bucket = process.env.PT_S3_BUCKET;
  const endpoint = process.env.PT_S3_ENDPOINT;
  const access = process.env.PT_S3_ACCESS_KEY;
  const secret = process.env.PT_S3_SECRET_KEY;
  if (!bucket || !endpoint || !access || !secret) return null;
  return {
    bucket,
    endpoint: endpoint.startsWith('http') ? endpoint : `https://${endpoint}`,
    access,
    secret,
    region: process.env.PT_S3_REGION ?? 'us-east-1',
    prefix: (process.env.PT_S3_PREFIX ?? '').replace(/\/+$/, ''),
  };
}

function makeClient(cfg: S3Cfg): any {
  return new (Bun as any).S3Client({
    bucket: cfg.bucket,
    endpoint: cfg.endpoint,
    region: cfg.region,
    accessKeyId: cfg.access,
    secretAccessKey: cfg.secret,
  });
}

// THE live-manifest set, shared by both sweeps. This used to exist twice —
// here and inline in the /internal/gc/chunk-manifests route — under a comment
// asserting the two predicates were identical. They now differ on purpose, so
// they get one definition rather than a comment promising they match.
//
// bucket is null for template manifests (→ default bucket).
//
// pinLocal answers "must a HOST keep these chunks on its disk?", and only the
// host sweep reads it:
//
//   S3 sweep (below)      — ignores pinLocal and protects EVERY entry. S3 is
//                           the backing store; a wrong delete is permanent
//                           loss of a template or snapshot.
//   host sweep (gc.go)    — keeps only pinLocal entries. Its chunk dir is a
//                           cache in front of S3 (materialize.go: "correctness
//                           comes from S3"), so a wrong delete is a re-fetch.
//
// ARCHIVED sandboxes are the one class with no local presence — archiving
// uploads the chunks and deletes the VM dir. Pinning them locally anyway meant
// archiving freed a VM dir and left the same bytes in cas-chunks forever:
// 1976 GiB of a 5.57 TiB host, measured on prod node-1. Exactly 'archived' is
// unpinned; 'archiving' is mid-upload and stays pinned.
export type LiveManifest = { bucket: string | null; key: string; pinLocal: boolean };

export async function liveManifestKeys(): Promise<LiveManifest[]> {
  // Region-scoped. A template built in another region has its manifest in THAT
  // region's bucket, so this CP can neither read it nor is it responsible for
  // the chunks it references. Without this filter the sweep tries to fetch a
  // US manifest key out of the EU bucket, 404s, and — being fail-closed —
  // ABORTS THE ENTIRE FLEET-WIDE SWEEP, permanently, from the day the first US
  // template exists. No-op today: regionScope() is `true` until PT_REGION is set.
  // PT_REGION IS ALREADY SET in both prod and dev (eu-west), so this filter is
  // ACTIVE — not dormant. It matches everything today only because every host
  // and sandbox sits in an eu-west datacenter.
  //
  // A NULL or empty region MUST be treated as ours. This is a GC live set: an
  // over-inclusive set merely fails to reclaim something, while an
  // under-inclusive one DELETES DATA. `'' = ANY(ARRAY[...])` is false, so
  // without this clause an unregioned row drops out of the live set and the S3
  // sweep frees its chunks — permanently, because for an ARCHIVED sandbox S3 is
  // the only copy.
  //
  // Not hypothetical: prod carries sbx_01KYK6HNFFXRJR0ZGWZY6XR26C, archived,
  // region '', WITH snap refs. Caught before this shipped. Fail-open here is
  // the same discipline the rest of the module already applies (the non-empty
  // guard, the 48h safety window, the abort on any unreadable manifest).
  const dcs = myDatacenters();
  const tpls = (await sql`
    SELECT manifest_s3_key AS key FROM templates
     WHERE manifest_s3_key IS NOT NULL AND state IN ('ready','building')
       AND name NOT LIKE '%__deleted%'
       AND (${dcs === null} OR region IS NULL OR region = ''
            OR region = ANY(${dcs ?? []}::text[]))`) as any[];
  const snaps = (await sql`
    SELECT snap_refs_bucket AS bucket, snap_refs_rootfs_key AS rootfs, snap_refs_mem_key AS mem,
           (state <> 'archived') AS pin_local
      FROM sandboxes
     WHERE deleted_at IS NULL
       AND (snap_refs_rootfs_key IS NOT NULL OR snap_refs_mem_key IS NOT NULL)
       AND (${dcs === null} OR region IS NULL OR region = ''
            OR region = ANY(${dcs ?? []}::text[]))`) as any[];
  const out: LiveManifest[] = [];
  for (const t of tpls) out.push({ bucket: null, key: t.key, pinLocal: true });
  for (const s of snaps) {
    const pinLocal = s.pin_local !== false;
    if (s.rootfs) out.push({ bucket: s.bucket ?? null, key: s.rootfs, pinLocal });
    if (s.mem) out.push({ bucket: s.bucket ?? null, key: s.mem, pinLocal });
  }
  return out;
}

const transientS3Err = (msg: string) =>
  /rate limit|throttl|timeout|temporar|503|500|reset/i.test(msg);

/**
 * May this sweep move chunks into the quarantine namespace yet?
 *
 * The quarantine is only half a mechanism. Moving a chunk to chunks-trash/ is
 * safe BECAUSE a reader that still needs it looks there and finds it
 * (cas/materialize.go, "served from quarantine"). That reader ships in the
 * host-agent, on its own rollout, days after the control plane that sweeps.
 * Between the two the sweep is not reversible at all: a chunk it misjudges is,
 * for every host on the old binary, exactly as gone as if it had been deleted —
 * the failure the quarantine was built to remove.
 *
 * Nothing checked. The ordering held in prod on 2026-08-07 because a person
 * remembered it, and the same person's runbook opens with "after the host
 * rollout". A precondition that only a human enforces is one a new host
 * install, a rollback, or a second region will eventually violate quietly. So
 * it becomes a gate, on the same wire-version channel the org-secret datapath
 * already uses (hosts.secret_policy_v).
 *
 * Fail CLOSED, and note WHICH hosts: not knowing what the fleet can read is not
 * a licence to move data out from under it.
 */
export async function fleetCanReadQuarantine(): Promise<QuarantineGate> {
  try {
    const rows = (await sql`
      SELECT id, agent_version, cas_trash_v
        FROM hosts
       WHERE state = ANY(${[...QUARANTINE_READER_STATES]}::text[])`) as any[];
    return quarantineGate(rows.map(r => ({
      id: r.id, agentVersion: r.agent_version, casTrashV: r.cas_trash_v,
    })));
  } catch (e: any) {
    return { ok: false, reason: `host capability query failed (abort): ${e?.message ?? e}` };
  }
}

/** Exactly the columns the decision needs — nothing else is read. */
export type QuarantineReaderRow = { id: string; agentVersion: string | null; casTrashV: number | null };
export type QuarantineGate = { ok: boolean; reason?: string };

/**
 * The policy half, pure, over the rows fleetCanReadQuarantine() fetched. Split
 * out for the same reason orgSecrets/lease.ts splits hostLeaseGate from its
 * query: this is a safety decision, so it should be testable by stating a fleet
 * rather than by arranging one.
 */
export function quarantineGate(rows: QuarantineReaderRow[]): QuarantineGate {
  // An empty fleet is not a green light. Either every host is down — in which
  // case there is no hurry to reclaim — or this CP cannot see the fleet, and
  // that is the state in which it is least entitled to move anything.
  if (rows.length === 0) return { ok: false, reason: 'no ready/draining hosts — refusing to quarantine' };
  const lagging = rows.filter(h => (h.casTrashV ?? 0) < CAS_TRASH_WIRE_VERSION);
  if (lagging.length === 0) return { ok: true };
  // Name the hosts. A refusal an operator cannot act on just becomes noise they
  // learn to skip, and the action here is specific: roll THESE boxes.
  const named = lagging.slice(0, 5)
    .map(h => `${h.id}(v${h.casTrashV ?? 0}, agent ${h.agentVersion ?? '?'})`).join(', ');
  return {
    ok: false,
    reason: `${lagging.length} of ${rows.length} hosts cannot read the quarantine namespace `
      + `(need casTrashV>=${CAS_TRASH_WIRE_VERSION}): ${named}${lagging.length > 5 ? ', …' : ''}`
      + ' — roll the host-agent before sweeping',
  };
}

/** Where a chunk key's quarantined twin lives. */
export function trashKeyFor(chunkKey: string, trashPrefix: string): string {
  const sha = chunkKey.slice(chunkKey.lastIndexOf('/') + 1);
  return `${trashPrefix}${sha.slice(0, 2)}/${sha}`;
}

/**
 * Move one chunk out of the live namespace, reversibly.
 *
 * Copy first, PROVE the copy landed with the same byte count, and only then drop
 * the original. The size check is the whole safety argument: if the read is
 * short, the write fails, or the landed object is the wrong size, the source is
 * left exactly where it was and the chunk is simply swept again next run. There
 * is no ordering here that can end with zero copies.
 *
 * Idempotent: a trash object of the right size already present means a previous
 * run got as far as the copy, so it goes straight to dropping the source.
 *
 * Exported so this can be exercised against a real bucket — it is the only part
 * of the sweep that destroys anything.
 */
export async function quarantineChunk(
  client: any, key: string, size: number, trashPrefix: string,
): Promise<boolean> {
  const trashKey = trashKeyFor(key, trashPrefix);
  const expect = typeof size === 'number' && size > 0 ? size : null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const already = await client.file(trashKey).stat().catch(() => null);
      if (!already || (expect !== null && already.size !== expect)) {
        const bytes = await client.file(key).arrayBuffer();
        if (expect !== null && bytes.byteLength !== expect) {
          console.warn(`[cas-gc-s3] ${key}: read ${bytes.byteLength} bytes, LIST said ${expect} — not quarantining`);
          return false;
        }
        await client.file(trashKey).write(bytes);
        const landed = await client.file(trashKey).stat();
        if (landed.size !== bytes.byteLength) {
          console.warn(`[cas-gc-s3] ${trashKey}: copy landed ${landed.size} of ${bytes.byteLength} — not deleting source`);
          return false;
        }
      }
      await client.delete(key);
      return true;
    } catch (e: any) {
      const msg = String(e?.message ?? e);
      if (!transientS3Err(msg) || attempt === 2) {
        console.warn(`[cas-gc-s3] quarantine ${key} (attempt ${attempt + 1}): ${msg}`);
        if (!transientS3Err(msg)) return false;
      }
      await Bun.sleep(250 * (attempt + 1) ** 2); // 250ms, 1s
    }
  }
  return false;
}

export type CasGcResult = {
  ran: boolean;
  reason?: string; // set when ran=false (aborted)
  dryRun: boolean;
  liveManifests: number;
  liveChunks: number;
  scanned: number;
  orphans: number;
  skippedFresh: number;
  freed: number; // chunks actually deleted (0 in dry-run)
  bytesOrphan: number;
  bytesFreed: number;
  otherBuckets: string[]; // snap buckets != configured bucket, left unswept
  ms: number;
};

/**
 * One global S3 CAS chunk sweep. Fail-closed: any enumeration error aborts with
 * ran=false and deletes nothing. Pass dryRun to classify without deleting.
 */
export async function runCasChunkGc(opts: { dryRun: boolean }): Promise<CasGcResult> {
  const t0 = Date.now();
  // Single holder, fleet-wide. The daily tick is leader-gated but the manual
  // trigger (POST /internal/gc/cas-sweep) is not, and two sweeps overlapping is
  // not the harmless duplicate it was when this only issued DELETEs: one run can
  // be moving a chunk to trash while the other reads chunks/ and concludes it is
  // already gone.
  //
  // A LEASE ROW, not pg_advisory_lock. A session-level advisory lock needs the
  // connection pinned for the whole sweep, and it is pinned for neither hop:
  // postgres-js hands each query whichever pooled connection is free, and prod
  // sits behind a transaction pooler on top of that (db/client.ts). So the
  // unlock runs on a backend that does not hold the lock, returns false, and the
  // lock stays on the backend that took it — after which every later sweep that
  // draws a different connection reports "already running" and the GC is off for
  // good, silently, which is the exact failure this file's own abort logging was
  // just added to catch. leader.ts spells the same reasoning out at line 3 and
  // is why leader_lease exists; this is a second scope in that table.
  const holder = `cas-sweep-${hostname()}-${process.pid}-${randomBytes(4).toString('hex')}`;
  let renew: ReturnType<typeof setInterval> | undefined;
  if (!opts.dryRun) {
    if (!(await claimSweepLease(holder))) {
      return { ran: false, dryRun: false, liveManifests: 0, liveChunks: 0, scanned: 0, orphans: 0,
        skippedFresh: 0, freed: 0, bytesOrphan: 0, bytesFreed: 0, otherBuckets: [],
        reason: 'another cas sweep is already running', ms: Date.now() - t0 };
    }
    // The sweep is O(objects in the bucket) and a quarantine is four requests
    // where a delete was one, so its runtime has no useful upper bound to pick a
    // TTL from. Renewing on a timer keeps the lease alive for exactly as long as
    // this process is alive to renew it: a CP killed mid-sweep stops renewing
    // and the next run takes over one TTL later, while a slow-but-healthy sweep
    // is never stolen from. unref'd so it cannot hold the process open.
    renew = setInterval(() => { void claimSweepLease(holder); }, SWEEP_LEASE_RENEW_MS);
    renew.unref?.();
  }
  try {
    return await runCasChunkGcInner(opts, t0);
  } finally {
    if (!opts.dryRun) {
      if (renew) clearInterval(renew);
      // Scoped to `holder`, so a run that already lost its lease to a takeover
      // cannot delete the row belonging to the sweep that supplanted it.
      await sql`DELETE FROM leader_lease WHERE scope = ${SWEEP_LEASE_SCOPE} AND holder = ${holder}`
        .catch((e: any) => console.warn(`[cas-gc-s3] lease release failed (expires in ${
          Math.round(SWEEP_LEASE_MS / 1000)}s regardless): ${e?.message ?? e}`));
    }
  }
}

// Scope key in leader_lease. Distinct from leader.ts's 'global' / 'region:<dc>'
// rows, which is the whole reason that table keys on an opaque scope string.
export const SWEEP_LEASE_SCOPE = 'cas-sweep';
const SWEEP_LEASE_MS = 10 * 60 * 1000;
const SWEEP_LEASE_RENEW_MS = 2 * 60 * 1000; // 5× headroom against the TTL

/**
 * Claim or renew the sweep lease. True iff we hold it afterwards.
 *
 * One atomic statement, the same shape leader.ts uses: the row is taken only
 * when it is ours already (a renew) or the previous holder's lease has lapsed.
 * `holder` is minted per RUN rather than per process, so two sweeps started in
 * one CP contend with each other exactly as two CPs would.
 */
export async function claimSweepLease(holder: string): Promise<boolean> {
  const ttl = `${Math.round(SWEEP_LEASE_MS / 1000)} seconds`;
  try {
    const rows = await sql<{ holder: string }[]>`
      INSERT INTO leader_lease (scope, holder, acquired_at, renewed_at, expires_at)
      VALUES (${SWEEP_LEASE_SCOPE}, ${holder}, now(), now(), now() + ${ttl}::interval)
      ON CONFLICT (scope) DO UPDATE
        SET holder      = ${holder},
            acquired_at = CASE WHEN leader_lease.holder = ${holder}
                               THEN leader_lease.acquired_at ELSE now() END,
            renewed_at  = now(),
            expires_at  = now() + ${ttl}::interval
        WHERE leader_lease.holder = ${holder}
           OR leader_lease.expires_at < now()
      RETURNING holder
    `;
    return rows.length > 0 && rows[0]!.holder === holder;
  } catch (e: any) {
    // Fail CLOSED. Not knowing whether anyone else is sweeping is not a licence
    // to sweep: the sweep moves objects, and it runs again tomorrow anyway.
    console.warn(`[cas-gc-s3] lease claim failed (not sweeping this run): ${e?.message ?? e}`);
    return false;
  }
}

/**
 * Move the orphan set in batches, re-asking the gate before each one.
 *
 * Takes its gate and its mover as functions so the stop behaviour can be tested
 * against a fleet that regresses mid-sweep — the case that matters and the one
 * that is impossible to arrange against a real bucket.
 *
 * Stopping early is deliberately NOT a failure. Every batch that ran was
 * licensed by a gate that was open when it ran, and those moves are safe and
 * reversible; the run reports how far it got and the next one resumes, because
 * a chunk that is still an orphan is still an orphan tomorrow.
 */
export async function quarantineInBatches(args: {
  keys: string[];
  sizes: number[];
  gate: () => Promise<QuarantineGate>;
  move: (key: string, size: number) => Promise<boolean>;
  batchSize?: number;
  concurrency?: number;
}): Promise<{ moved: number; stoppedBy?: string }> {
  const batchSize = args.batchSize ?? QUARANTINE_BATCH;
  const concurrency = args.concurrency ?? QUARANTINE_CONCURRENCY;
  let moved = 0;
  for (let start = 0; start < args.keys.length; start += batchSize) {
    const gate = await args.gate();
    if (!gate.ok) {
      if (moved) {
        console.warn(`[cas-gc-s3] stopping after ${moved} of ${args.keys.length}: ${gate.reason}`);
      }
      return { moved, stoppedBy: gate.reason };
    }
    const end = Math.min(start + batchSize, args.keys.length);
    let i = start;
    const worker = async () => {
      while (i < end) {
        const idx = i++;
        if (await args.move(args.keys[idx]!, args.sizes[idx] ?? 0)) moved++;
      }
    };
    // Lower than the delete concurrency: a quarantine is a GET + PUT + stat +
    // DELETE rather than one DELETE, and 64-wide already tripped Scaleway's
    // per-bucket throttle on the original cleanup.
    await Promise.all(Array.from({ length: Math.min(concurrency, end - start) }, worker));
  }
  return { moved };
}

async function runCasChunkGcInner(opts: { dryRun: boolean }, t0: number): Promise<CasGcResult> {
  const base: CasGcResult = {
    ran: false, dryRun: opts.dryRun, liveManifests: 0, liveChunks: 0, scanned: 0,
    orphans: 0, skippedFresh: 0, freed: 0, bytesOrphan: 0, bytesFreed: 0, otherBuckets: [], ms: 0,
  };
  const cfg = s3Cfg();
  if (!cfg) return { ...base, reason: 'S3 not configured (PT_S3_* unset)', ms: Date.now() - t0 };

  // 1) Live manifest keys.
  let manifests: { bucket: string | null; key: string }[];
  try {
    manifests = await liveManifestKeys();
  } catch (e: any) {
    return { ...base, reason: `live-manifest query failed (abort): ${e?.message ?? e}`, ms: Date.now() - t0 };
  }
  if (manifests.length === 0) {
    // Zero live manifests has two completely different meanings, and until now
    // both raised the same alarm.
    //
    //   the live-set query is broken   → every chunk in the store would
    //                                    classify as an orphan. Catastrophic,
    //                                    and exactly what this guard is for.
    //   the environment is empty       → nothing has ever built a chunked
    //                                    template here. Zero is the TRUTH, and
    //                                    there is nothing to reclaim.
    //
    // The store tells them apart: no manifests AND no chunks is the second one.
    // A fresh dev or staging namespace sits there permanently, so alerting on it
    // produced a daily page about a system with nothing in it — noise that
    // teaches people to ignore this alert, which is the one alert that must not
    // be ignored.
    //
    // The refusal to sweep is UNCHANGED in both cases. Only the reporting
    // differs. If the LIST fails we cannot tell the two apart, so we keep the
    // loud reason — not knowing is not a reason to relax.
    const emptyChunkStore = await chunkStoreIsEmpty(cfg);
    if (emptyChunkStore === true) {
      return { ...base, reason: EMPTY_NAMESPACE_REASON, ms: Date.now() - t0 };
    }
    return { ...base, reason: 'live set empty (0 manifests) — refusing to sweep', ms: Date.now() - t0 };
  }

  // 2) Union every live manifest's chunk SHAs. ANY fetch/parse failure aborts.
  const live = new Set<string>();
  const otherBuckets = new Set<string>();
  const defClient = makeClient(cfg);
  const clientFor = (bucket: string | null): any =>
    !bucket || bucket === cfg.bucket ? defClient : makeClient({ ...cfg, bucket });
  for (const m of manifests) {
    // A manifest in ANOTHER region's bucket is not ours to read, and not ours
    // to protect: with region-local storage its chunks live in that bucket too,
    // so nothing it references can be in the prefix we delete from. Skip it and
    // record the bucket. Previously we fetched it and a failure aborted the
    // whole sweep — which is precisely how a second region would have silently
    // stopped all garbage collection fleet-wide.
    if (m.bucket && m.bucket !== cfg.bucket) { otherBuckets.add(m.bucket); continue; }
    let text: string;
    try {
      text = await clientFor(m.bucket).file(m.key).text();
    } catch (e: any) {
      // A manifest in OUR OWN bucket that we cannot read still aborts: the live
      // set would be incomplete and we would delete chunks that are in use.
      return { ...base, reason: `manifest fetch ${m.bucket ?? cfg.bucket}/${m.key} failed (abort, fail-closed): ${e?.message ?? e}`, ms: Date.now() - t0 };
    }
    let chunks: unknown;
    try {
      chunks = JSON.parse(text)?.chunks;
    } catch (e: any) {
      return { ...base, reason: `manifest parse ${m.key} failed (abort): ${e?.message ?? e}`, ms: Date.now() - t0 };
    }
    if (!Array.isArray(chunks)) {
      return { ...base, reason: `manifest ${m.key} has no chunks[] (abort)`, ms: Date.now() - t0 };
    }
    for (const sha of chunks) if (typeof sha === 'string') live.add(sha);
  }
  if (live.size === 0) {
    return { ...base, liveManifests: manifests.length, reason: 'live chunk set empty — refusing to sweep', ms: Date.now() - t0 };
  }

  // 3) List the single configured chunk store and classify orphans. Sweep ONLY
  //    PT_S3_BUCKET/<prefix>/chunks/ — the authoritative location every host
  //    writes to. The whitelist is SHA-keyed, so a chunk here referenced by a
  //    manifest in any OTHER bucket is still protected.
  const chunkPrefix = (cfg.prefix ? `${cfg.prefix}/chunks/` : 'chunks/');
  // Sibling of chunks/, deliberately OUTSIDE the namespace a writer's dedup HEAD
  // can see (cas/upload.go builds its key as <prefix>/chunks/<sha[:2]>/<sha>).
  // That invisibility is what makes the quarantine unraceable.
  const trashPrefix = (cfg.prefix ? `${cfg.prefix}/chunks-trash/` : 'chunks-trash/');
  const cutoff = Date.now() - SAFETY_WINDOW_MS;
  const orphanKeys: string[] = [];
  const orphanSizes: number[] = [];
  let scanned = 0, skippedFresh = 0, bytesOrphan = 0;
  let token: string | undefined;
  try {
    do {
      const page: any = await defClient.list({ prefix: chunkPrefix, maxKeys: 1000, continuationToken: token });
      const contents: any[] = page?.contents ?? [];
      for (const obj of contents) {
        const key: string = obj.key;
        scanned++;
        const sha = key.slice(key.lastIndexOf('/') + 1);
        if (live.has(sha)) continue; // referenced — keep
        const lm = obj.lastModified ? new Date(obj.lastModified).getTime() : NaN;
        // Unknown/parse-failed mtime → treat as fresh (keep). Never delete on
        // missing metadata.
        if (!Number.isFinite(lm) || lm > cutoff) { skippedFresh++; continue; }
        orphanKeys.push(key);
        orphanSizes.push(typeof obj.size === 'number' ? obj.size : 0);
        bytesOrphan += typeof obj.size === 'number' ? obj.size : 0;
      }
      token = page?.isTruncated ? page?.nextContinuationToken : undefined;
    } while (token);
  } catch (e: any) {
    return { ...base, liveManifests: manifests.length, liveChunks: live.size, scanned, reason: `bucket LIST failed (abort, fail-closed): ${e?.message ?? e}`, ms: Date.now() - t0 };
  }

  // 4) QUARANTINE (unless dry-run), bounded concurrency.
  //
  // Not a delete. The orphan set was computed BEFORE this phase, and it cannot
  // be revalidated into correctness: a build or stop-snapshot running right now
  // may DEDUP onto one of these chunks, and dedup is a HEAD
  // (cas/upload.go ChunkAndUpload), which does not move LastModified. So the
  // 48h window gives a re-referenced chunk exactly zero protection, and any
  // amount of re-checking still loses to "classify, writer references, delete".
  //
  // What breaks the race is the NAMESPACE, not the timing. The writer's dedup
  // gate only ever HEADs <prefix>/chunks/<sha[:2]>/<sha>; it never looks
  // anywhere else, and on a miss it re-PUTs from its still-open local source.
  // So moving a candidate to the sibling <prefix>/chunks-trash/ cannot be raced:
  // a concurrent writer HEAD-misses and simply re-uploads, restoring a live copy
  // under chunks/, and the manifest it publishes is correct. The move is
  // reversible, which is the whole point — the irreversible step is deleting
  // from chunks-trash/, and that is deliberately NOT done here.
  //
  // Reclaiming the trash needs one more thing to be true first: readers must
  // fall back to chunks-trash/ on a miss, so that a chunk quarantined while
  // still referenced is served rather than failing the materialize. That lands
  // with the host-agent, and the fleet has to carry it BEFORE anything expires
  // trash. Until then this sweep is monotonic: it moves bytes out of the way and
  // never destroys them.
  //
  // Monotonic is not the same as harmless, which is why the gate below exists.
  // "The bytes still exist somewhere" only helps a host that knows to look
  // there. On a host still running the previous binary the fallback is absent,
  // so a chunk quarantined while referenced fails its materialize exactly as a
  // deleted one would — with the added insult that the data was right there.
  // The reader has to be fleet-wide BEFORE the writer starts moving things, and
  // that ordering is now enforced here instead of being remembered.
  // Re-checked PER BATCH, not once. The gate answers a question about the fleet
  // at an instant, and a sweep is not an instant — prod's has been moving
  // objects across two days. A single check up front licenses every move that
  // follows it, including the ones after an agent rolls back mid-sweep or an
  // operator returns a quarantined host to service on an old build.
  let freed = 0, bytesFreed = 0, gateStop: string | undefined;
  if (!opts.dryRun && orphanKeys.length) {
    const res = await quarantineInBatches({
      keys: orphanKeys, sizes: orphanSizes,
      gate: fleetCanReadQuarantine,
      move: (key, size) => quarantineChunk(defClient, key, size, trashPrefix),
    });
    freed = res.moved;
    gateStop = res.stoppedBy;
    // Approximate freed bytes from orphan average (per-object size already summed).
    bytesFreed = orphanKeys.length ? Math.round((bytesOrphan * freed) / orphanKeys.length) : 0;
    // Refused before moving anything: nothing happened, so it is an abort with a
    // reason, exactly as a bad credential is. Stopping PART WAY is not an abort —
    // the batches that ran were licensed by a gate that was open at the time, and
    // the run reports what it did.
    if (gateStop && freed === 0) {
      return {
        ...base, liveManifests: manifests.length, liveChunks: live.size, scanned,
        orphans: orphanKeys.length, skippedFresh, bytesOrphan,
        otherBuckets: [...otherBuckets],
        reason: `quarantine gate closed: ${gateStop}`, ms: Date.now() - t0,
      };
    }
  }

  const result: CasGcResult = {
    ran: true,
    dryRun: opts.dryRun,
    liveManifests: manifests.length,
    liveChunks: live.size,
    scanned,
    orphans: orphanKeys.length,
    skippedFresh,
    freed,
    bytesOrphan,
    bytesFreed,
    otherBuckets: [...otherBuckets],
    ms: Date.now() - t0,
  };
  console.log(
    `[cas-gc-s3] ${opts.dryRun ? 'DRY-RUN (nothing deleted)' : 'swept'}: ` +
    `liveManifests=${result.liveManifests} liveChunks=${result.liveChunks} | ` +
    `scanned=${scanned} orphans=${result.orphans} (${(bytesOrphan / 1 / (1 << 30)).toFixed(2)} GiB) ` +
    `deleted=${freed} skippedFresh=${skippedFresh} | ${result.ms}ms` +
    (gateStop ? ` | STOPPED EARLY: ${gateStop}` : '') +
    (otherBuckets.size ? ` | NOTE unswept other-bucket manifests: ${[...otherBuckets].join(',')}` : ''),
  );
  // A run that moved some and then stopped is not an abort — it did real work —
  // but the fleet regressed under it, and that is the same thing an operator has
  // to go fix. Reported here because the ran=true path never reaches reportAbort.
  if (gateStop) {
    capabilityLost('cas.gc.gated',
      `the S3 chunk sweep stopped part way (${freed} of ${orphanKeys.length} moved): ${gateStop}. `
      + 'A host stopped being able to read the quarantine namespace while the sweep was running.',
      { reason: gateStop, moved: freed, planned: orphanKeys.length });
  }
  return result;
}

let started = false;

/** Leader-gated daily S3 chunk GC. Safe no-op until S3 is configured. */
export function startCasChunkGc(): void {
  if (started) return;
  started = true;
  if (!s3Cfg()) {
    // Chunk GC is what keeps hosts from filling. Disabled, nothing reclaims, and
    // the first symptom is ENOSPC in a build or a boot — hours or days later,
    // looking like a host fault. See the 2026-07-21 disk-pressure incident.
    capabilityLost('cas.gc.disabled',
      'S3 is not configured, so periodic CAS chunk GC will not run. Nothing reclaims dead chunks: '
      + 'host disks fill until builds and boots fail with ENOSPC, which presents as a host fault rather '
      + 'than as missing configuration.');
    return;
  }
  console.log(`[cas-gc-s3] periodic S3 chunk GC armed (first run in ${FIRST_RUN_DELAY_MS / 60000}m, then daily)`);
  void preflightS3Access();
  const tick = async () => {
    // Re-check leadership at fire time: runAsLeader started us, but a long-lived
    // interval must not run on a CP that has since lost the lease.
    if (!isLeader()) return;
    try {
      const res = await runCasChunkGc({ dryRun: false });
      if (!res.ran) reportAbort(res.reason);
    } catch (e: any) { console.warn(`[cas-gc-s3] periodic run errored (retries next cycle): ${e?.message ?? e}`); }
  };
  setTimeout(() => { void tick(); setInterval(() => void tick(), RUN_INTERVAL_MS).unref(); }, FIRST_RUN_DELAY_MS).unref();
}

/**
 * A namespace with no manifests AND no chunks. Nothing to reclaim, nothing
 * wrong — a control plane that has never built a chunked template. Exported so
 * the abort reporter and its test agree on one string rather than two regexes.
 */
export const EMPTY_NAMESPACE_REASON =
  'nothing to sweep: no live manifests and no chunks in the store (empty namespace)';

/**
 * True when the configured chunk store holds no objects, false when it holds
 * some, null when we could not tell (the LIST failed).
 *
 * Null is deliberately not false: a namespace we cannot read is not a namespace
 * we can call empty, and the caller keeps the loud reason on null.
 */
async function chunkStoreIsEmpty(cfg: S3Cfg): Promise<boolean | null> {
  const chunkPrefix = cfg.prefix ? `${cfg.prefix}/chunks/` : 'chunks/';
  try {
    const page: any = await makeClient(cfg).list({ prefix: chunkPrefix, maxKeys: 1 });
    return (page?.contents ?? []).length === 0;
  } catch {
    return null;
  }
}

// Aborts that are the system working, not a capability to page someone about.
// Losing the lease means another CP holds the sweep and is running it right
// now; an empty namespace means there is nothing to run it on.
const BENIGN_ABORT = new RegExp(
  `another cas sweep is already running|${EMPTY_NAMESPACE_REASON.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`,
);

/**
 * Report a sweep that did not run.
 *
 * An aborted run used to return its reason to nobody: only the success path
 * logged. Then it became a console.warn, which is the same nobody with extra
 * steps — capabilityLoss.ts opens with why ("console.log is not a signal.
 * Nobody tails a control plane at 03:00"), and a sweep that fail-closes on every
 * execution is precisely a capability the CP has silently lost.
 *
 * Not theoretical. On 2026-08-08, across the fleet: the staging namespace and
 * the local control plane were BOTH aborting on `Access Denied` on every run —
 * their S3 key could not read a single manifest — and had been since the sweep
 * shipped. Six PT_S3_* variables were set, so every check that asks "is S3
 * configured" said yes. Nothing reclaimed, and nothing said so.
 */
function reportAbort(reason: string | undefined): void {
  const why = reason ?? 'unknown';
  if (BENIGN_ABORT.test(why)) {
    console.log(`[cas-gc-s3] sweep skipped: ${why}`);
    return;
  }
  // Separate fingerprint for the gate, because it is a different job. A gated
  // sweep is waiting on a host roll somebody can finish this afternoon; an
  // aborted one is a broken credential or a bad manifest row. capabilityLost's
  // `what` is the alert's identity, so folding them together would bury the
  // actionable one under the recurring one.
  if (why.startsWith('quarantine gate closed')) {
    capabilityLost('cas.gc.gated',
      `the S3 chunk sweep is holding off because the fleet cannot read the quarantine namespace: `
      + `${why}. Nothing is being reclaimed until those hosts run an agent whose materializer falls `
      + 'back to chunks-trash/ — sweeping first would make a misjudged chunk unrecoverable on exactly '
      + 'those hosts.',
      { reason: why });
    return;
  }
  capabilityLost('cas.gc.aborted',
    `the S3 chunk sweep fail-closed and reclaimed nothing: ${why}. Dead chunks accumulate for as `
    + 'long as this persists, and because the sweep is fail-closed it will keep aborting on its own '
    + 'rather than recovering. First visible symptom is the object-storage bill or a host disk '
    + 'filling, days later.',
    { reason: why });
}

/**
 * Prove the configured credentials can actually READ the chunk store.
 *
 * s3Cfg() only checks that six environment variables are non-empty, and every
 * "is S3 configured?" test in this codebase is that same presence check. A key
 * that is set and refused looks identical to a working one from inside the
 * process — the CP logs "armed", reports full capability, and then aborts every
 * run 15 minutes later and daily after that.
 *
 * One bounded LIST at arm time collapses that gap: after this, "armed" means
 * "has read the bucket", and a credential that cannot is reported at boot,
 * beside the deploy that caused it, rather than inferred later from a bill.
 * Deliberately not fatal — a CP that cannot GC is still a CP that serves
 * traffic.
 */
async function preflightS3Access(): Promise<void> {
  const cfg = s3Cfg();
  if (!cfg) return;
  const chunkPrefix = cfg.prefix ? `${cfg.prefix}/chunks/` : 'chunks/';
  const client = makeClient(cfg);
  try {
    // LIST first, then actually FETCH one of the objects it named. ListBucket
    // and GetObject are separate grants and a policy can hold one without the
    // other, so a LIST that succeeds proves only that a LIST succeeds — while
    // the sweep spends its whole life doing GETs (every manifest, and the body
    // of every chunk it quarantines).
    const page: any = await client.list({ prefix: chunkPrefix, maxKeys: 1 });
    const first = (page?.contents ?? [])[0];
    if (!first) {
      // Nothing to fetch. Say exactly that rather than calling it verified — an
      // empty namespace is normal for a fleet that has not built anything yet.
      console.log(`[cas-gc-s3] preflight — ${cfg.bucket}/${chunkPrefix} is listable but empty (no object to read)`);
      return;
    }
    await client.file(first.key).slice(0, 1).arrayBuffer();
    console.log(`[cas-gc-s3] preflight OK — ${cfg.bucket}/${chunkPrefix} list + read verified`);
  } catch (e: any) {
    capabilityLost('cas.gc.unreadable',
      `PT_S3_* is fully configured but the credentials cannot read ${cfg.bucket}/${chunkPrefix}: `
      + `${e?.message ?? e}. Every sweep will fail-closed and reclaim nothing, and the same key is `
      + 'copied into every host installed from this control plane (/install.sh), where it silently '
      + 'breaks chunked-template materialization too. This is an IAM grant, not a code fix.',
      { bucket: cfg.bucket, prefix: chunkPrefix, endpoint: cfg.endpoint });
  }
}
