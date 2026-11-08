// A START'S MOUNT QUESTIONS IN ONE STATEMENT (vol/nodeShareMove.ts startMountPins).
//
// /start asks how many node attachments a box has and how many of its private
// mounts pin it to its source host. It asked with three statements, two of them
// in a row, and read the source host's WHOLE metadata (26-28 KB compressed on
// prod's general hosts) to look at one list. Prod 2026-11-05, Kortix starts:
// p50 64 ms / p90 100 ms in that phase.
//
// Here: startMountPins answers exactly what nodeAttachmentsOf +
// privateMountsPinningSource answer, over every case the pin rule reads, in
// ONE statement that never selects hosts.metadata whole; and /start uses it.
import { afterAll, beforeAll, expect } from 'bun:test';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { newCommitId, newMountId, newVolumeId } from './paths';
import { nodeAttachmentsOf, privateMountsPinningSource, startMountPins } from './nodeShareMove';

const pg = intPg();
let ORG = '', TPL = '', HOST = '', SBX = '';
const vols: string[] = [];
const mounts: Record<string, string> = {};
const FP = 'f'.repeat(64);

async function mount(name: string, o: {
  state?: string; dirty?: number; unsaved?: boolean; updatedAgoS?: number; share?: string | null; unmounted?: boolean;
} = {}): Promise<void> {
  const v = newVolumeId();
  vols.push(v);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, vol_format, commit_seq, storage_config_fingerprint)
           VALUES (${v}, ${ORG}, ${v.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, 2, 1, ${FP})`;
  const c = newCommitId();
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, merged_from, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${c}, ${v}, ${ORG}, 1, true, 'init', ${pg.json([])}, 'system', ${'a'.repeat(64)}, ${'e'.repeat(64)}, 1, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${c} WHERE id = ${v}`;
  const id = newMountId();
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, read_only, generation, mounted_commit_id,
                                      state, dirty_bytes, unsaved_since, updated_at, share_effective, unmounted_at)
           VALUES (${id}, ${v}, ${ORG}, ${SBX}, ${HOST}, ${'/m/' + name}, false, 1, ${c}, ${o.state ?? 'parked'}, ${o.dirty ?? 0},
                   ${o.unsaved ? pg`now() - interval '3 minutes'` : null},
                   now() - make_interval(secs => ${o.updatedAgoS ?? 120}), ${o.share ?? null},
                   ${o.unmounted ? pg`now()` : null})`;
  mounts[name] = id;
}

beforeAll(async () => {
  if (!DB_READY) return;
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
  HOST = await makeHost(pg, { state: 'ready' });
  SBX = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'stopped' });
  await mount('clean');                                   // parked, clean, before the beat: free
  await mount('dirty', { dirty: 4096 });                  // pins
  await mount('unsaved', { unsaved: true });              // pins
  await mount('listed');                                  // on the host's unflushed list: pins
  await mount('afterBeat', { updatedAgoS: -30 });         // parked after the last heartbeat: pins
  await mount('mounted', { state: 'mounted' });           // not parked: pins
  await mount('nullShare', { share: null });              // NULL share_effective is private
  await mount('node', { share: 'node' });                 // a node attachment
  await mount('gone', { unmounted: true });               // ended: counted nowhere
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  await pg`DELETE FROM volume_mounts WHERE sandbox_id = ${SBX}`;
  await pg`UPDATE volumes SET head_commit_id = NULL WHERE id IN ${pg(vols)}`;
  await pg`DELETE FROM volume_commits WHERE volume_id IN ${pg(vols)}`;
  await pg`DELETE FROM volumes WHERE id IN ${pg(vols)}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${SBX}`;
  await pg`DELETE FROM sandboxes WHERE id = ${SBX}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

const old = async (host: string | null) => ({
  nodeAttachments: (await nodeAttachmentsOf(SBX)).length,
  privateMounts: await privateMountsPinningSource(SBX, host),
});

// The source host's report, case by case: a fresh heartbeat with a short list,
// no list at all, a full list (it may have dropped entries), a stale heartbeat,
// and no source host.
const HOSTS: Array<{ name: string; set: () => Promise<unknown>; host: () => string | null; private: number }> = [
  { name: 'fresh beat, list names one mount', host: () => HOST, private: 5,
    set: () => pg`UPDATE hosts SET last_heartbeat = now(), metadata = ${pg.json({ volChunkV: 3, volUnflushed: [{ mountId: mounts.listed }], other: 'x'.repeat(4000) })} WHERE id = ${HOST}` },
  { name: 'no list (an agent that does not send it)', host: () => HOST, private: 7,
    set: () => pg`UPDATE hosts SET last_heartbeat = now(), metadata = ${pg.json({ volChunkV: 3, other: 1 })} WHERE id = ${HOST}` },
  { name: 'a full list proves nothing', host: () => HOST, private: 7,
    set: () => pg`UPDATE hosts SET last_heartbeat = now(), metadata = ${pg.json({ volChunkV: 3, volUnflushed: Array.from({ length: 256 }, (_, i) => ({ mountId: `vm_x${i}` })) })} WHERE id = ${HOST}` },
  { name: 'a heartbeat older than every park', host: () => HOST, private: 7,
    set: () => pg`UPDATE hosts SET last_heartbeat = now() - interval '1 hour', metadata = ${pg.json({ volChunkV: 3, volUnflushed: [] })} WHERE id = ${HOST}` },
  { name: 'no source host', host: () => null, private: 7, set: async () => null },
];

for (const c of HOSTS) {
  dbTest(`startMountPins answers what the two old reads answer: ${c.name}`, async () => {
    await c.set();
    const got = await startMountPins(SBX, c.host());
    expect(got).toEqual(await old(c.host()));
    expect(got).toEqual({ nodeAttachments: 1, privateMounts: c.private });
  });
}

dbTest('one statement, and the host row is read for its unflushed list only, never its whole metadata', async () => {
  const texts: string[] = [];
  const counted = postgres(process.env.DATABASE_URL!, { max: 1, debug: (_c: number, q: string) => { texts.push(q); } });
  try {
    const ex = drizzle(counted) as any;
    await pg`UPDATE hosts SET last_heartbeat = now(), metadata = ${pg.json({ volChunkV: 3, volUnflushed: [] })} WHERE id = ${HOST}`;
    texts.length = 0;
    await startMountPins(SBX, HOST, ex);
    const mine = texts.filter((t) => !/pg_catalog\./i.test(t));   // postgres.js's one-time type fetch on a new connection
    expect(mine.length, mine.join('\n---\n').slice(0, 2000)).toBe(1);
    expect(mine[0]).toContain("metadata->'volUnflushed'");
    expect(mine[0]).not.toMatch(/"metadata"\s*(,|from)/i);
    // The reads it replaces: three statements, one of them the whole metadata.
    texts.length = 0;
    await Promise.all([nodeAttachmentsOf(SBX, ex), privateMountsPinningSource(SBX, HOST, ex)]);
    expect(texts.length).toBe(3);
  } finally {
    await counted.end();
  }
});

dbTest('/start asks its mount questions through startMountPins', async () => {
  const src = await Bun.file(new URL('../api/sandboxes.ts', import.meta.url)).text();
  expect(src).toContain('nsm.startMountPins(id, sbx.hostId)');
  expect(src).not.toContain('nsm.privateMountsPinningSource(id, sbx.hostId)');
});
