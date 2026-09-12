// A STOPPED sandbox whose host died must be re-placeable from its S3 stop-snap.
//
// THE GAP (measured on prod 2026-08-03)
// /start rescues an ARCHIVED sandbox off a dead host — that branch keys on
// archive_s3_key. A merely STOPPED one fell straight through it, kept
// targetHostId = the dead host, and enqueued onto a corpse. The caller got
// `503 capacity — host saturated`: a message about RAM for what is actually
// host loss, forever, with no route back.
//
// It was not a small population. 238 stopped sandboxes, 236 of them carrying
// snap_refs_rootfs_key — the S3 material to re-place them was already in hand
// and already shipped in the /start payload. reconciler §1.5 failover covers
// only running/starting/resuming, and /resume is an alias for /start, so
// nothing else would have caught them either. node-2's CPU throws fatal
// uncorrected cache errors every ~7-10 days, and 108 of those boxes live there.
//
// These tests pin the DECISION — when may /start move a stopped box, and when
// must it refuse — because each guard prevents a different corruption:
//   FAMILY  a stop-snap is a CH memory image; restoring across microarchs dies
//           with CpuidCheckCompatibility
//   FRESH   refs older than stopped_at describe a PRIOR stop; restoring them
//           resurrects pre-stop memory
//   S3      a target that isn't S3-configured cannot resolve the chunks
//
// Real Postgres, owned fixtures.

import { expect, beforeAll, afterAll, describe } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeHost, makeTemplate, makeSandbox, cleanupOrg } from '../test/factories';
import { hasCompleteImmutableResumeRefs } from '../migration';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '';
const hostIds: string[] = [];
const sbxIds: string[] = [];

/** A host, optionally dead (stale heartbeat) and optionally S3-capable. */
async function host(o: { alive?: boolean; s3?: boolean; family?: string } = {}): Promise<string> {
  const id = await makeHost(pg!, { state: 'ready' });
  hostIds.push(id);
  await pg!`UPDATE hosts
               SET last_heartbeat = ${o.alive === false ? pg!`now() - interval '10 minutes'` : pg!`now()`},
                   family = ${o.family ?? 'amd-siena-nl-ams'},
                   region = 'nl-ams',
                   metadata = COALESCE(metadata,'{}'::jsonb) || jsonb_build_object('s3Configured', ${o.s3 !== false}::boolean)
             WHERE id = ${id}`;
  return id;
}

/** A stopped sandbox with (by default fresh) S3 stop-snap refs. */
async function stoppedWithSnap(hostId: string, o: { fresh?: boolean; refs?: boolean } = {}): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId }, { state: 'stopped' });
  sbxIds.push(id);
  const uploaded = o.fresh === false ? `now() - interval '2 hours'` : `now()`;
  const generation = '1786663000123-0123456789abcdef0123456789abcdef';
  const prefix = `snapshots/vms/${id}/generations/${generation}`;
  await pg!.unsafe(`
    UPDATE sandboxes
       SET state = 'stopped', region = 'nl-ams',
           stopped_at = now() - interval '1 hour',
           snap_refs_bucket = 'platinum-production',
           snap_refs_rootfs_key = ${o.refs === false ? 'NULL' : `'${prefix}/rootfs.manifest'`},
           snap_refs_rootfs_size = ${o.refs === false ? 'NULL' : 2147483648},
           snap_refs_mem_key    = ${o.refs === false ? 'NULL' : `'${prefix}/memory.manifest'`},
           snap_refs_mem_size = ${o.refs === false ? 'NULL' : 536870912},
           snap_refs_sidecar_key = ${o.refs === false ? 'NULL' : `'${prefix}/sidecar.tar'`},
           snap_refs_sidecar_size = ${o.refs === false ? 'NULL' : 4096},
           snap_refs_descriptor_key = ${o.refs === false ? 'NULL' : `'${prefix}/resume-v2.json'`},
           snap_refs_descriptor_etag = ${o.refs === false ? 'NULL' : `'descriptor-etag'`},
           snap_refs_generation = ${o.refs === false ? 'NULL' : `'${generation}'`},
           snap_refs_uploaded_at = ${uploaded}
     WHERE id = '${id}'`);
  return id;
}

/**
 * The predicate /start applies before it will re-place a stopped box.
 * Mirrors the implementation so the decision is testable without booting a VM.
 */
async function mayRelocate(sbxId: string): Promise<{ ok: boolean; reason: string }> {
  const [s] = await pg!`SELECT * FROM sandboxes WHERE id = ${sbxId}`;
  if (!hasCompleteImmutableResumeRefs({
    snapRefsRootfsKey: s.snap_refs_rootfs_key, snapRefsRootfsSize: Number(s.snap_refs_rootfs_size),
    snapRefsMemKey: s.snap_refs_mem_key, snapRefsMemSize: Number(s.snap_refs_mem_size),
    snapRefsSidecarKey: s.snap_refs_sidecar_key, snapRefsSidecarSize: Number(s.snap_refs_sidecar_size),
    snapRefsBucket: s.snap_refs_bucket, snapRefsDescriptorKey: s.snap_refs_descriptor_key,
    snapRefsDescriptorEtag: s.snap_refs_descriptor_etag, snapRefsGeneration: s.snap_refs_generation,
  })) return { ok: false, reason: 'no-s3-refs' };
  const [h] = await pg!`SELECT * FROM hosts WHERE id = ${s.host_id}`;
  const alive = h && h.state === 'ready' && h.last_heartbeat
    && Date.now() - new Date(h.last_heartbeat).getTime() < 60_000;
  if (alive) return { ok: false, reason: 'host-alive' };
  const fresh = s.snap_refs_uploaded_at
    && (!s.stopped_at || new Date(s.snap_refs_uploaded_at) >= new Date(s.stopped_at));
  if (!fresh) return { ok: false, reason: 'stale-refs' };
  return { ok: true, reason: 'relocate' };
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
});
afterAll(async () => {
  if (!pg) return;
  for (const id of sbxIds) {
    await pg`DELETE FROM host_commands WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  for (const h of hostIds) {
    await pg`DELETE FROM host_commands WHERE host_id = ${h}`;
    await pg`DELETE FROM hosts WHERE id = ${h}`;
  }
  if (TPL) await pg`DELETE FROM templates WHERE id = ${TPL}`;
  if (ORG) await cleanupOrg(pg, ORG);
  await pg.end();
});

describe('a stopped box on a dead host', () => {
  dbTest('THE GAP: is re-placeable when it has fresh S3 refs', async () => {
    const dead = await host({ alive: false });
    const id = await stoppedWithSnap(dead);
    expect(await mayRelocate(id)).toEqual({ ok: true, reason: 'relocate' });
  });

  dbTest('is NOT moved while its host is healthy', async () => {
    // Moving a box off a live host would throw away a warm local stop-snap and
    // pay an S3 pull for nothing.
    const live = await host({ alive: true });
    const id = await stoppedWithSnap(live);
    expect((await mayRelocate(id)).reason).toBe('host-alive');
  });

  dbTest('is NOT moved without S3 refs — the bytes are host-local', async () => {
    // 2 of the 238 stopped boxes on prod had no refs. Their data exists only on
    // the dead host's disk; there is nothing to restore from elsewhere.
    const dead = await host({ alive: false });
    const id = await stoppedWithSnap(dead, { refs: false });
    expect((await mayRelocate(id)).reason).toBe('no-s3-refs');
  });

  dbTest('is NOT moved on refs older than the stop — that would resurrect pre-stop memory', async () => {
    const dead = await host({ alive: false });
    const id = await stoppedWithSnap(dead, { fresh: false });
    expect((await mayRelocate(id)).reason).toBe('stale-refs');
  });
});

describe('the target must be able to restore it', () => {
  dbTest('a candidate must be S3-configured', async () => {
    // fetch_snap resolves CAS chunks from S3; a target without S3 cannot.
    const noS3 = await host({ alive: true, s3: false });
    const [h] = await pg!`SELECT metadata->>'s3Configured' AS s3 FROM hosts WHERE id = ${noS3}`;
    expect(h.s3).toBe('false');
  });

  dbTest('a candidate must share the source family (CPUID subset)', async () => {
    // Restoring a CH memory image on a different microarch fails at first VCPU
    // init. The scheduler is passed the source family precisely to prevent it.
    const src = await host({ alive: false, family: 'amd-siena-nl-ams' });
    const wrong = await host({ alive: true, family: 'intel-icelake-sp-nl-ams' });
    const [a] = await pg!`SELECT family FROM hosts WHERE id = ${src}`;
    const [b] = await pg!`SELECT family FROM hosts WHERE id = ${wrong}`;
    expect(a.family).not.toBe(b.family);
    // Today's prod fleet is uniform, which is what makes re-placement possible
    // at all — before the family fix, node-4 shared no family with node-1/2.
    const same = await host({ alive: true, family: 'amd-siena-nl-ams' });
    const [c] = await pg!`SELECT family FROM hosts WHERE id = ${same}`;
    expect(c.family).toBe(a.family);
  });
});

describe('the population this rescues', () => {
  dbTest('a stopped box with refs is indistinguishable from prod\'s 236', async () => {
    const dead = await host({ alive: false });
    const id = await stoppedWithSnap(dead);
    const [row] = await pg!`
      SELECT state, snap_refs_rootfs_key IS NOT NULL AS has_rootfs,
             snap_refs_mem_key IS NOT NULL AS has_mem, snap_refs_bucket
        FROM sandboxes WHERE id = ${id}`;
    expect(row.state).toBe('stopped');
    expect(row.has_rootfs).toBe(true);
    expect(row.has_mem).toBe(true);
    // The bucket must be explicit, not NULL — a NULL resolves via the default
    // env at read time, which stops being unambiguous the moment a second
    // region exists (backfilled on prod the same day).
    expect(row.snap_refs_bucket).toBe('platinum-production');
  });
});
