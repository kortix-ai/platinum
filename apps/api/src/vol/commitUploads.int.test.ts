// The stored-bytes measure reads each commit's uploaded bytes from
// volume_commit_uploads, kept by triggers on volume_commits (0166), instead of
// one wide volume_commits row per commit (GET /v1/volumes/limits timed out on
// prod 2026-11-01). The table must hold exactly what the measure summed from
// volume_commits through every kind of write, or a budget drifts.
import { afterAll, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';

const pg = intPg();
let org = '';
afterAll(async () => {
  if (DB_READY && org) {
    await pg`DELETE FROM volumes WHERE org_id = ${org}`;
    await pg`DELETE FROM volume_org_usage WHERE org_id = ${org}`;
    await cleanupOrg(pg, org);
  }
  await pg.end();
});

const HOUR = 3_600_000;
const vol = (i: number) => `vol_cu_${String(i).padStart(23, '0')}`;

// The measure as it read volume_commits before 0166, per volume, since its sweep.
const fromCommits = async () => pg`SELECT v.id, COALESCE(sum(COALESCE((c.stats->>'uploadedBytes')::bigint, (c.stats->>'uploaded_bytes')::bigint, 0)), 0)::bigint AS b
  FROM volumes v LEFT JOIN volume_commits c ON c.volume_id = v.id AND c.created_at > COALESCE(v.swept_at, '-infinity'::timestamptz)
 WHERE v.org_id = ${org} GROUP BY v.id ORDER BY v.id`.then((r) => r.map((x) => [x.id, Number(x.b)]));
const fromUploads = async () => pg`SELECT v.id, COALESCE(sum(cu.uploaded_bytes), 0)::bigint AS b
  FROM volumes v LEFT JOIN volume_commit_uploads cu ON cu.volume_id = v.id AND cu.created_at > COALESCE(v.swept_at, '-infinity'::timestamptz)
 WHERE v.org_id = ${org} GROUP BY v.id ORDER BY v.id`.then((r) => r.map((x) => [x.id, Number(x.b)]));

async function commit(id: string, v: string, stats: Record<string, unknown>, agoMs: number) {
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, kind, author_kind, image_sha, size_bytes, stats, created_at)
           VALUES (${id}, ${v}, ${org}, 'fast', 'sandbox', ${'img_' + id}, 1, ${pg.json(stats as any)},
                   ${new Date(Date.now() - agoMs).toISOString()}::timestamptz)`;
}

dbTest('volume_commit_uploads equals the uploads summed from volume_commits through inserts, updates and deletes', async () => {
  org = await makeOrg(pg);
  // 1 and 2 swept two hours ago, 3 never swept.
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, unique_bytes, swept_at)
           SELECT 'vol_cu_' || lpad(g::text, 23, '0'), ${org}, 'cu' || g, 'vol', 'vold', 'volume', 'available', 1, 0,
                  CASE WHEN g < 3 THEN now() - interval '2 hours' END
             FROM generate_series(1, 3) g`;
  const c = (n: number) => `vc_cu_${org}_${n}`.slice(0, 60);
  await commit(c(1), vol(1), { uploadedBytes: 1000 }, HOUR);
  await commit(c(2), vol(1), { uploaded_bytes: 200 }, HOUR); // the older key
  await commit(c(3), vol(1), { uploadedBytes: 5000 }, 3 * HOUR); // before the sweep
  await commit(c(4), vol(2), { changedPaths: 3 }, HOUR); // uploaded nothing: no row
  await commit(c(5), vol(3), { uploadedBytes: 70 }, 30 * 24 * HOUR);
  await commit(c(6), vol(3), { uploadedBytes: 0 }, HOUR);
  expect(await fromUploads()).toEqual(await fromCommits());
  expect(await fromUploads()).toEqual([[vol(1), 1200], [vol(2), 0], [vol(3), 70]]);
  expect(Number((await pg`SELECT count(*)::int AS n FROM volume_commit_uploads WHERE volume_id = ANY(${[vol(1), vol(2), vol(3)]})`)[0]!.n)).toBe(4);

  // A stats rewrite that keeps the uploads (the late index report) changes
  // nothing; one that changes them, or moves the commit in time, follows.
  await pg`UPDATE volume_commits SET stats = stats || '{"changed_paths": 9, "index_late": true}'::jsonb WHERE id = ${c(1)}`;
  await pg`UPDATE volume_commits SET stats = '{"uploadedBytes": 40}'::jsonb WHERE id = ${c(4)}`;
  await pg`UPDATE volume_commits SET stats = '{}'::jsonb WHERE id = ${c(2)}`;
  await pg`UPDATE volume_commits SET created_at = now() - interval '3 hours' WHERE id = ${c(1)}`;
  await pg`UPDATE volume_commits SET created_at = now() WHERE id = ${c(3)}`;
  await pg`UPDATE volume_commits SET s3_written = true WHERE org_id = ${org}`;
  expect(await fromUploads()).toEqual(await fromCommits());
  expect(await fromUploads()).toEqual([[vol(1), 5000], [vol(2), 40], [vol(3), 70]]);

  // The reaper's delete and a volume's hard delete take the rows with them.
  await pg`DELETE FROM volume_commits WHERE id = ${c(3)}`;
  await pg`DELETE FROM volumes WHERE id = ${vol(3)}`;
  expect(await fromUploads()).toEqual(await fromCommits());
  // Left: c1 (now before the sweep, so not counted) and c4.
  expect(Number((await pg`SELECT count(*)::int AS n FROM volume_commit_uploads WHERE volume_id = ANY(${[vol(1), vol(2), vol(3)]})`)[0]!.n)).toBe(2);

  // A value that is not an integer counts as absent and never fails the commit.
  await commit(c(7), vol(1), { uploadedBytes: 'many', uploaded_bytes: 9 }, HOUR);
  expect(Number((await pg`SELECT uploaded_bytes FROM volume_commit_uploads WHERE commit_id = ${c(7)}`)[0]!.uploaded_bytes)).toBe(9);

  // And the org's stored bytes count them (unique_bytes 0, no reservations).
  const { orgStoredBytes } = await import('./service');
  expect(await orgStoredBytes(org)).toBe(40 + 9);
});

// A regional database's application role holds per-table grants
// (docs/multi-region-db.md). The trigger writes volume_commit_uploads as its
// owner, so a role that may read and write volume_commits and nothing else
// still saves.
dbTest('a role with grants only on volume_commits can save a commit that uploaded bytes', async () => {
  const [{ can }] = await pg`SELECT rolsuper OR rolcreaterole AS can FROM pg_roles WHERE rolname = current_user` as any[];
  if (!can) return; // the integration DB's role cannot create roles: nothing to prove here
  if (!org) org = await makeOrg(pg);
  const role = `pt_cu_app_${process.pid}`;
  const v = vol(9);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb) VALUES (${v}, ${org}, 'cu9', 'vol', 'vold', 'volume', 'available', 1)`;
  await pg.unsafe(`CREATE ROLE ${role} NOLOGIN`);
  try {
    await pg.unsafe(`GRANT SELECT, INSERT, UPDATE, DELETE ON volume_commits TO ${role}`);
    const id = `vc_cu_${org}_grant`.slice(0, 60);
    await pg.begin(async (tx) => {
      await tx.unsafe(`SET LOCAL ROLE ${role}`);
      await tx`INSERT INTO volume_commits (id, volume_id, org_id, kind, author_kind, image_sha, size_bytes, stats)
               VALUES (${id}, ${v}, ${org}, 'fast', 'sandbox', 'img', 1, ${pg.json({ uploadedBytes: 123 })})`;
      await tx`UPDATE volume_commits SET stats = ${pg.json({ uploadedBytes: 456 })} WHERE id = ${id}`;
    });
    expect(Number((await pg`SELECT uploaded_bytes FROM volume_commit_uploads WHERE commit_id = ${id}`)[0]!.uploaded_bytes)).toBe(456);
  } finally {
    await pg.unsafe(`REVOKE ALL ON volume_commits FROM ${role}`);
    await pg.unsafe(`DROP ROLE ${role}`);
  }
});
