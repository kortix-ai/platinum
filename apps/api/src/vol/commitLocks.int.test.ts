// Lock order on the volume commit path, against a real schema. A head move
// (submit, merge dispatch and completion, durable_seq) locks the volume row
// FOR NO KEY UPDATE: it still serializes head movers, but no longer blocks the
// FK KEY SHARE every child-row insert takes on the volume. With FOR UPDATE, a
// transaction that held a mount row and then inserted a child of the volume
// deadlocked with a submit waiting on that mount row. The heartbeat's volSave
// locks mount rows by id and skips busy ones, so two overlapping beats never
// deadlock. And the create of a single-writer mount takes the volume lock
// itself, so a commit racing it still waits and is refused. A submit or merge
// completion that does lose a deadlock is run again in-process. The start of a
// stopped sandbox re-points its root disk and its exclusive mounts under the
// same FOR NO KEY UPDATE.
import { afterAll, beforeAll, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg } from '../test/factories';
import { newCommitId, newMountId, newVolumeId } from './paths';

const pg = intPg();
let orgId = '';
let hostId = '';
const vols: string[] = [];
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'd'.repeat(64);

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET vol_v = 1, vol_config_fingerprint = ${FP}, internal_ip = '127.0.0.1' WHERE id = ${hostId}`;
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  for (const v of vols) {
    await pg`DELETE FROM volume_tags WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_merge_jobs WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_commit_intents WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_mounts WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
    await pg`DELETE FROM volumes WHERE id = ${v}`;
  }
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

async function volume(): Promise<{ id: string; head: string; name: string }> {
  const id = newVolumeId();
  const head = newCommitId();
  vols.push(id);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq)
           VALUES (${id}, ${orgId}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${hostId}, 1, 1)`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${head}, ${id}, ${orgId}, 1, true, 'init', 'system', ${sha('1')}, ${sha('2')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${id}`;
  return { id, head, name: id.toLowerCase() };
}

async function mountOf(vid: string, head: string): Promise<string> {
  const m = newMountId();
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state)
           VALUES (${m}, ${vid}, ${orgId}, ${'sbx_' + m.slice(3)}, ${hostId}, '/data', 1, ${head}, ${head}, 'mounted')`;
  return m;
}

/** Until some backend of this database waits on a lock while running a statement matching `re`. */
async function lockWaitOn(re: RegExp, ms = 5000): Promise<void> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const rows = await pg`SELECT query FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    if (rows.some((r: any) => re.test(String(r.query)))) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`no backend waited on a lock for ${re}`);
}

/** The backends of this database waiting on a lock while running a statement matching `re`, with who blocks each. */
async function lockWaitersOn(re: RegExp, ms = 5000): Promise<Array<{ pid: number; blockedBy: number[] }>> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const rows = await pg`SELECT pid, query, pg_blocking_pids(pid) AS blocked_by FROM pg_stat_activity
                          WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    const hit = rows.filter((r: any) => re.test(String(r.query)));
    if (hit.length) return hit.map((r: any) => ({ pid: Number(r.pid), blockedBy: (r.blocked_by as any[]).map(Number) }));
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`no backend waited on a lock for ${re}`);
}

const settle = async <T>(p: Promise<T>) => p.then((v) => ({ ok: true as const, v }), (e: any) => ({ ok: false as const, code: e?.code ?? String(e) }));

dbTest('a submit waiting on a mount row does not deadlock the holder that then inserts a child of the volume', async () => {
  const { submitCommit } = await import('./commits');
  const v = await volume();
  const m = await mountOf(v.id, v.head);
  let submit!: Promise<{ ok: boolean; code?: string }>;
  // The start's shape: a mount row first (the generation bump), then a row
  // whose FK points at the volume (a node replica, a tag, a merge job).
  const holder = settle(pg.begin(async (t) => {
    await t`UPDATE volume_mounts SET updated_at = now() WHERE id = ${m}`;
    submit = settle(submitCommit({
      volumeId: v.id, commitId: newCommitId(), baseCommitId: v.head, mountId: m, hostId, imageSha: sha('3'), indexSha: sha('4'),
      sizeBytes: 1073741824, logicalBytes: 0, fileCount: 0, authorKind: 'sandbox',
    }));
    // The submit holds the volume and waits on this mount row.
    await lockWaitOn(/update "volume_mounts"/i);
    await t`INSERT INTO volume_tags (volume_id, name, commit_id) VALUES (${v.id}, 'lockorder', ${v.head})`;
  }));
  const h = await holder;
  const s = await submit;
  expect(h).toMatchObject({ ok: true });
  expect(s).toMatchObject({ ok: true });
  const [row] = await pg`SELECT head_commit_id, commit_seq FROM volumes WHERE id = ${v.id}`;
  expect(Number(row!.commit_seq)).toBe(2);
});

dbTest('a submit that loses a deadlock is run again in-process: the host gets its outcome, not a 500', async () => {
  const { hostSubmitCommit } = await import('./hostApi');
  const v = await volume();
  const m = await mountOf(v.id, v.head);
  const commitId = newCommitId();
  let submit!: Promise<{ ok: boolean; v?: any; code?: string }>;
  // No path of the API takes these two in this order; the test does, so a
  // real deadlock with the submit is certain.
  const holder = settle(pg.begin(async (t) => {
    await t`UPDATE volume_mounts SET updated_at = now() WHERE id = ${m}`;
    submit = settle(hostSubmitCommit(hostId, {
      volumeId: v.id, mountId: m, commitId, baseCommitId: v.head, imageSha: sha('9'), indexSha: sha('a'), sizeBytes: 1073741824,
    }));
    await lockWaitOn(/update "volume_mounts"/i);
    await t`SELECT 1 FROM volumes WHERE id = ${v.id} FOR NO KEY UPDATE`;
  }));
  const h = await holder;
  const s = await submit;
  // One of the two was the victim; whichever it was, the submit landed once.
  expect(h.ok || s.ok).toBe(true);
  expect(s).toMatchObject({ ok: true, v: { status: 200, body: { outcome: 'fast', headCommitId: commitId } } });
  expect(await pg`SELECT 1 FROM volume_commits WHERE id = ${commitId}`).toHaveLength(1);
}, 15000);

dbTest('two overlapping heartbeat volSaves on the same mount rows in opposite order do not deadlock', async () => {
  const { hostVolSave } = await import('./hostApi');
  const v = await volume();
  const a = await mountOf(v.id, v.head);
  const b = await mountOf(v.id, v.head);
  let save!: Promise<{ ok: boolean; v?: number; code?: string }>;
  // An earlier beat (or the other CP) that has row b and next wants row a,
  // while this beat lists a before b.
  const other = settle(pg.begin(async (t) => {
    await t`UPDATE volume_mounts SET dirty_bytes = 7 WHERE id = ${b}`;
    save = settle(hostVolSave(hostId, [{ mountId: a, generation: 1, dirtyBytes: 5 }, { mountId: b, generation: 1, dirtyBytes: 5 }]));
    // Lets this beat take row a (or, on the fixed path, finish without b).
    await new Promise((r) => setTimeout(r, 200));
    await t`UPDATE volume_mounts SET dirty_bytes = 7 WHERE id = ${a}`;
  }));
  const o = await other;
  const s = await save;
  expect(o).toMatchObject({ ok: true });
  expect(s).toMatchObject({ ok: true });
});

dbTest('volSave skips a mount row another transaction holds and refreshes it on the next beat', async () => {
  const { hostVolSave } = await import('./hostApi');
  const v = await volume();
  const a = await mountOf(v.id, v.head);
  const b = await mountOf(v.id, v.head);
  const list = [{ mountId: a, generation: 1, dirtyBytes: 11, unsavedSince: new Date().toISOString() }, { mountId: b, generation: 1, dirtyBytes: 12 }];
  let n = -1;
  await pg.begin(async (t) => {
    await t`SELECT 1 FROM volume_mounts WHERE id = ${b} FOR UPDATE`;
    n = await hostVolSave(hostId, list, true);
  });
  expect(n).toBe(1);
  const rows = await pg`SELECT id, dirty_bytes FROM volume_mounts WHERE id IN (${a}, ${b})`;
  const by = new Map(rows.map((r: any) => [r.id, Number(r.dirty_bytes)]));
  expect([by.get(a), by.get(b)]).toEqual([11, 0]);
  expect(await hostVolSave(hostId, list, true)).toBe(1);
  expect(Number((await pg`SELECT dirty_bytes FROM volume_mounts WHERE id = ${b}`)[0]!.dirty_bytes)).toBe(12);
});

dbTest('one volSave per host at a time: a beat that arrives while one runs is skipped', async () => {
  const { startHostVolSave } = await import('./hostApi');
  const v = await volume();
  const a = await mountOf(v.id, v.head);
  const first = startHostVolSave(hostId, [{ mountId: a, generation: 1, dirtyBytes: 9 }]);
  expect(first).toBeTruthy();
  expect(startHostVolSave(hostId, [{ mountId: a, generation: 1, dirtyBytes: 10 }])).toBeNull();
  expect(await first).toBe(1);
  expect(startHostVolSave(hostId, [{ mountId: a, generation: 1, dirtyBytes: 10 }])).toBeTruthy();
});

dbTest('a gateway commit racing the create of an exclusive mount: the create holds the volume, so the commit is refused', async () => {
  const { submitCommit } = await import('./commits');
  const { insertMountRows, prepareMounts } = await import('./mounts');
  const { assertSingleWriter } = await import('./rootVolume');
  const { db } = await import('../db/client');
  const { sql } = await import('drizzle-orm');
  const v = await volume();
  // A side commit for the gateway's write: it would queue a merge onto the
  // head the new sole writer is opening at.
  const side = newCommitId();
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${side}, ${v.id}, ${orgId}, null, false, 'side', 'system', ${sha('5')}, ${sha('6')}, 1073741824, true)`;
  const prepared = await prepareMounts(orgId, [{ mountPath: '/work', volume: v.id, readOnly: false, subdir: '', exclusive: true }],
    { subimageWaitMs: 1000, mayCreateSubdirs: false });
  const sbx = 'sbx_' + newMountId().slice(3);
  let commit!: Promise<{ ok: boolean; code?: string; v?: any }>;
  const create = settle(db.transaction(async (tx: any) => {
    const [{ pid }] = await tx.execute(sql`SELECT pg_backend_pid() AS pid`);
    await insertMountRows(tx, sbx, orgId, hostId, prepared);
    await assertSingleWriter(tx, prepared);
    // Every check of the create is behind it; the commit arrives now.
    commit = settle(submitCommit({
      volumeId: v.id, commitId: newCommitId(), baseCommitId: side, mountId: null, hostId, imageSha: sha('7'), indexSha: sha('8'),
      sizeBytes: 1073741824, logicalBytes: 0, fileCount: 0, authorKind: 'system',
    }));
    // The commit waits on the volume row, and on this create: its own lock
    // statement (the select of every volumes column; pg_stat_activity cuts
    // it before FOR NO KEY UPDATE), not any lock waiter of the database.
    const waiters = await lockWaitersOn(/^select "id", "org_id", "name", "type", "driver", "kind", "host_id"/, 1500).catch(() => []);
    expect(waiters.some((w) => w.blockedBy.includes(Number(pid)))).toBe(true);
  }));
  const c = await create;
  const s = await commit;
  expect(c).toMatchObject({ ok: true });
  expect(s).toMatchObject({ ok: false, code: 'volume_in_use' });
  expect(await pg`SELECT 1 FROM volume_merge_jobs WHERE volume_id = ${v.id}`).toHaveLength(0);
});

// What a start does to the mount of a stopped sandbox, for both kinds (rootVolume.ts).
for (const [kind, path, refusal] of [['root disk', '/', 'root_volume_in_use'], ['exclusive mount', '/work', 'volume_in_use']] as const) {
  const stopped = async (v: { id: string; head: string }) => {
    const m = newMountId();
    await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, exclusive, generation, base_commit_id, mounted_commit_id, state)
             VALUES (${m}, ${v.id}, ${orgId}, ${'sbx_' + m.slice(3)}, ${hostId}, ${path}, ${path !== '/'}, 1, ${v.head}, ${v.head}, 'parked')`;
    return m;
  };
  const startOf = async (m: string) => {
    const { repointExclusiveMounts, repointRootMount } = await import('./rootVolume');
    const { db } = await import('../db/client');
    return settle(db.transaction(async (tx: any) => void await (path === '/' ? repointRootMount : repointExclusiveMounts)(tx, 'sbx_' + m.slice(3), hostId)));
  };
  // How a start, a delete and a commit ask for the volume (pg_stat_activity cuts the statement before its FOR).
  const LOCKS_VOLUME = /^select "id", "org_id", "name", "type", "driver", "kind", "host_id"/;
  const waiting = async (n: number) => {
    for (const until = Date.now() + 5000; Date.now() < until; await new Promise((r) => setTimeout(r, 10))) {
      if ((await lockWaitersOn(LOCKS_VOLUME)).length >= n) return;
    }
    throw new Error(`never ${n} backends waiting for a volume`);
  };

  // FOR UPDATE in the start waited for the create's row (its foreign key), the
  // delete queued behind the start, and the create waited for the lock the
  // delete took first (rootVolume.ts assertSingleWriter).
  dbTest(`a start that re-points its ${kind} does not deadlock with a create and a delete of the volume`, async () => {
    const { insertMountRows, prepareMounts } = await import('./mounts');
    const { assertSingleWriter } = await import('./rootVolume');
    const { deleteVolume } = await import('./service');
    const { db } = await import('../db/client');
    const v = await volume();
    // Prepared before the other sandbox had its row: a create refuses the volume otherwise.
    const prepared = await prepareMounts(orgId, [{ mountPath: '/work', volume: v.id, readOnly: false, subdir: '', exclusive: true }],
      { subimageWaitMs: 1000, mayCreateSubdirs: false });
    const m = await stopped(v);
    let inserted!: () => void, goOn!: () => void;
    const rowIn = new Promise<void>((r) => { inserted = r; }), allQueued = new Promise<void>((r) => { goOn = r; });
    const create = settle(db.transaction(async (tx: any) => {
      await insertMountRows(tx, 'sbx_' + newMountId().slice(3), orgId, hostId, prepared);
      inserted();
      await allQueued;
      await assertSingleWriter(tx, prepared);
    }));
    await rowIn;
    let start!: ReturnType<typeof startOf>, del!: Promise<{ ok: boolean; code?: string }>;
    // A commit has the volume when the start and then the delete ask for it.
    await pg.begin(async (t) => {
      await t`SELECT 1 FROM volumes WHERE id = ${v.id} FOR NO KEY UPDATE`;
      start = startOf(m);
      await waiting(1);
      del = settle(deleteVolume({ id: v.id, orgId, name: v.name } as any));
      await waiting(2);
    });
    goOn();
    expect(await Promise.all([start, del, create])).toMatchObject([{ ok: true }, { ok: false, code: refusal }, { ok: false, code: refusal }]);
    const [row] = await pg`SELECT generation, state, mounted_commit_id FROM volume_mounts WHERE id = ${m}`;
    expect(row).toMatchObject({ generation: 2, state: 'pending', mounted_commit_id: v.head });
  }, 15000);

  dbTest(`a start that re-points its ${kind} waits for a commit that is moving the head, and opens what it saved`, async () => {
    const v = await volume();
    const m = await stopped(v);
    const saved = newCommitId();
    let start!: Promise<{ ok: boolean; code?: string }>;
    await pg.begin(async (t) => {
      const [{ pid }] = await t`SELECT pg_backend_pid() AS pid`;
      // A commit's own order (commits.ts submitCommit): the volume, the version, the head.
      await t`SELECT 1 FROM volumes WHERE id = ${v.id} FOR NO KEY UPDATE`;
      start = startOf(m);
      expect((await lockWaitersOn(LOCKS_VOLUME, 1500).catch(() => [])).some((w) => w.blockedBy.includes(Number(pid)))).toBe(true);
      await t`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
              VALUES (${saved}, ${v.id}, ${orgId}, 2, true, 'fast', 'sandbox', ${sha('3')}, ${sha('4')}, 1073741824, true)`;
      await t`UPDATE volumes SET head_commit_id = ${saved}, commit_seq = 2 WHERE id = ${v.id}`;
    });
    expect(await start).toMatchObject({ ok: true });
    const [row] = await pg`SELECT generation, base_commit_id, mounted_commit_id FROM volume_mounts WHERE id = ${m}`;
    expect(row).toMatchObject({ generation: 2, base_commit_id: saved, mounted_commit_id: saved });
  });
}
