// Which writers a new mount waits for (departingWriterIds), case by case: the answer must be the
// same whichever side the read is driven from. Each case is its own volume, so its expected set is
// exact: every departing mount listed, and nothing else.
import { afterAll, beforeAll, describe, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeOrg, makeTemplate } from '../test/factories';
import { departingWriterIds } from './mounts';
import { newCommitId, newMountId, newVolumeId } from './paths';

const pg = intPg();
const tag = `${process.pid}_${Date.now().toString(36)}`;
let org = '', tpl = '';
const H = { a: `host_dwc_${tag}_a`, b: `host_dwc_${tag}_b`, lost: `host_dwc_${tag}_lost`, silent: `host_dwc_${tag}_silent` };
const vols: string[] = [];
let seq = 0;

beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg); tpl = await makeTemplate(pg);
  for (const [k, id] of Object.entries(H)) {
    await pg`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb, last_heartbeat, created_at)
      VALUES (${id}, 'test-dc', 'tz', '203.0.113.97', ${k === 'lost' ? 'lost' : 'draining'}, 0, 0, 0,
              ${k === 'silent' ? new Date(Date.now() - 600_000) : new Date()}, now())`;
  }
});

afterAll(async () => {
  if (DB_READY) {
    await pg`DELETE FROM host_commands WHERE id LIKE ${`cmd_dwc_${tag}_%`}`;
    for (const v of vols) {
      await pg`DELETE FROM volume_mounts WHERE volume_id = ${v}`;
      await pg`UPDATE volumes SET head_commit_id = NULL WHERE id = ${v}`;
      await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
      await pg`DELETE FROM volumes WHERE id = ${v}`;
    }
    await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
    await pg`DELETE FROM hosts WHERE id LIKE ${`host_dwc_${tag}_%`}`;
    await pg`DELETE FROM templates WHERE id = ${tpl}`;
    await pg`DELETE FROM volume_billing_intervals WHERE org_id = ${org}`;
    await cleanupOrg(pg, org);
  }
  await pg.end();
});

async function volume() {
  const v = newVolumeId(); vols.push(v);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, commit_seq)
    VALUES (${v}, ${org}, ${v.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${'c'.repeat(64)}, 2, 1)`;
  const h = newCommitId();
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
    VALUES (${h}, ${v}, ${org}, 1, true, 'init', 'system', ${'1'.repeat(64)}, ${'e'.repeat(64)}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${h} WHERE id = ${v}`;
  return { v, h };
}

type Box = { state?: string; deletedAgoS?: number | null; gone?: boolean };
type Cmd = { op: string; status?: string; host?: keyof typeof H; pickedAgoS?: number; visibilityS?: number };
type Mount = {
  host?: keyof typeof H | null; state?: string; readOnly?: boolean; share?: string | null; retry?: boolean;
  subPath?: string; error?: string | null; exclusive?: boolean; path?: string; ended?: boolean;
  box?: Box; cmd?: Cmd;
};

async function mount(v: string, h: string, o: Mount = {}): Promise<string> {
  const sbx = `sbx_dwc_${tag}_${seq++}`;
  const host = o.host === null ? null : H[o.host ?? 'a'];
  if (!o.box?.gone) {
    await pg`INSERT INTO sandboxes (id, org_id, template_id, host_id, state, cpu, ram_mb, disk_gb, created_at, deleted_at)
      VALUES (${sbx}, ${org}, ${tpl}, ${host}, ${o.box?.state ?? 'running'}, 1, 512, 2, now(),
              ${o.box?.deletedAgoS == null ? null : new Date(Date.now() - o.box.deletedAgoS * 1000)})`;
  }
  if (o.cmd) {
    const picked = new Date(Date.now() - (o.cmd.pickedAgoS ?? 5) * 1000);
    await pg`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at, picked_at, visibility_timeout_s)
      VALUES (${`cmd_dwc_${tag}_${seq++}`}, ${H[o.cmd.host ?? (o.host ?? 'a') as keyof typeof H]}, ${sbx}, ${o.cmd.op}, '{}'::jsonb,
              ${o.cmd.status ?? 'in_progress'}, ${picked}, ${picked}, ${o.cmd.visibilityS ?? 1800})`;
  }
  const m = newMountId();
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id,
                                      state, read_only, share_effective, retry_at, sub_path, error, exclusive, unmounted_at)
    VALUES (${m}, ${v}, ${org}, ${sbx}, ${host}, ${o.path ?? '/data'}, 1, ${h}, ${h}, ${o.state ?? 'mounted'}, ${o.readOnly ?? false},
            ${o.share ?? null}, ${o.retry ? new Date(Date.now() + 60_000) : null}, ${o.subPath ?? ''}, ${o.error ?? null},
            ${o.exclusive ?? false}, ${o.ended ? new Date() : null})`;
  return m;
}

const stopping: Box = { state: 'stopping' };
const deletedNow: Box = { state: 'stopping', deletedAgoS: 10 };
const deletedLongAgo: Box = { state: 'deleted', deletedAgoS: 600 };

// [name, the mounts of one volume, which of them are departing ('w'), stuck ('s') or neither (-), the new mount's subdir]
const cases: Array<[string, Array<[Mount, 'w' | 's' | '-']>, string?]> = [
  ['no writer', []],
  ['a live writer on a running sandbox', [[{}, '-']]],
  ['a writer being detached', [[{ state: 'unmounting' }, 'w']]],
  ['a writer whose final commit failed (unflushed)', [[{ state: 'unflushed' }, 'w']]],
  ['a writer stopping, its stop live on its host', [[{ box: stopping, cmd: { op: 'sandbox.stop' } }, 'w']]],
  ['a writer stopping, no stop command', [[{ box: stopping }, '-']]],
  ['a writer stopping, the stop queued on another host', [[{ box: stopping, cmd: { op: 'sandbox.stop', host: 'b' } }, '-']]],
  ['a writer stopping, the stop pending (not yet picked)', [[{ box: stopping, cmd: { op: 'sandbox.stop', status: 'pending' } }, 'w']]],
  ['a writer stopping, the stop past its visibility window', [[{ box: stopping, cmd: { op: 'sandbox.stop', pickedAgoS: 2000 } }, '-']]],
  ['a writer stopping, the stop done', [[{ box: stopping, cmd: { op: 'sandbox.stop', status: 'done' } }, '-']]],
  ['a writer stopping, an unrelated command live', [[{ box: stopping, cmd: { op: 'sandbox.exec' } }, '-']]],
  ['a writer archiving, its archive live', [[{ box: { state: 'archiving' }, cmd: { op: 'sandbox.archive' } }, 'w']]],
  ['a writer deleted 10 s ago, no command', [[{ box: deletedNow }, 'w']]],
  ['a writer deleted 10 min ago, no command', [[{ box: deletedLongAgo }, '-']]],
  ['a writer deleted 10 min ago, its delete still live', [[{ box: deletedLongAgo, cmd: { op: 'sandbox.delete' } }, 'w']]],
  ['a pending and a pulling writer of a just-deleted sandbox', [[{ state: 'pending', box: deletedNow }, 'w'], [{ state: 'pulling', box: deletedNow }, 'w']]],
  ['a writer on another host', [[{ host: 'b', state: 'unmounting' }, 'w'], [{ host: 'b', box: deletedNow }, 'w']]],
  ['a writer on a lost, a silent or no host', [[{ host: 'lost', state: 'unmounting' }, '-'], [{ host: 'silent', box: deletedNow }, '-'],
    [{ host: null, state: 'unmounting' }, '-']]],
  ['an exclusive writer leaving, and one live', [[{ exclusive: true, state: 'unmounting' }, 'w'], [{ exclusive: true, path: '/w' }, '-']]],
  ['a root-volume sandbox stopping', [[{ path: '/', box: stopping, cmd: { op: 'sandbox.stop' } }, 'w']]],
  ['a writer whose sandbox row is gone', [[{ box: { gone: true } }, '-'], [{ box: { gone: true }, state: 'unmounting' }, 'w']]],
  ['read-only, node-shared and held mounts never write', [[{ readOnly: true, box: deletedNow }, '-'], [{ share: 'node', box: deletedNow }, '-'],
    [{ retry: true, state: 'unmounting' }, '-'], [{ share: 'private', box: deletedNow }, 'w']]],
  ['an ended mount', [[{ ended: true, state: 'unmounted', box: deletedNow }, '-']]],
  ['a writer whose save failed for good', [[{ state: 'unmounting', error: 'tree_too_large: 3000000 files' }, 's'],
    [{ box: deletedNow, error: 'write: scratch image over budget (9 GiB)' }, 's'], [{ state: 'unmounting', error: 'transient' }, 'w']]],
  ['folder writers: another folder, the same, above and below', [[{ subPath: 'b', state: 'unmounting' }, '-'],
    [{ subPath: 'a', state: 'unmounting' }, 'w'], [{ subPath: 'a/x', state: 'unmounting' }, 'w'], [{ subPath: '', state: 'unmounting' }, 'w']], 'a'],
  ['many readers stopping at once beside one writer', [
    ...Array.from({ length: 200 }, () => [{ readOnly: true, box: deletedNow }, '-'] as [Mount, '-']),
    ...Array.from({ length: 50 }, () => [{ readOnly: true, box: stopping, cmd: { op: 'sandbox.stop' } }, '-'] as [Mount, '-']),
    [{ box: deletedNow }, 'w'], [{}, '-']]],
];

describe('departingWriterIds lists exactly the writers a new mount must wait for', () => {
  for (const [name, mounts, subdir] of cases) {
    dbTest(name, async () => {
      const { v, h } = await volume();
      const want = { mounts: [] as string[], stuck: [] as string[] };
      for (const [m, kind] of mounts) {
        const id = await mount(v, h, m);
        if (kind === 'w') want.mounts.push(id);
        if (kind === 's') want.stuck.push(id);
      }
      const got = await departingWriterIds(v, { subdir: subdir ?? '' });
      expect([...got.mounts].sort()).toEqual(want.mounts.sort());
      expect([...(got.stuck ?? [])].sort()).toEqual(want.stuck.sort());
      expect(got.merges).toEqual([]);
    });
  }

  dbTest('a wait follows only the departures it started with (among)', async () => {
    const { v, h } = await volume();
    const one = await mount(v, h, { state: 'unmounting' });
    const two = await mount(v, h, { box: deletedNow });
    expect([...(await departingWriterIds(v)).mounts].sort()).toEqual([one, two].sort());
    expect((await departingWriterIds(v, { among: { mounts: [two], merges: [] } })).mounts).toEqual([two]);
    expect((await departingWriterIds(v, { among: { mounts: [], merges: [] } })).mounts).toEqual([]);
  });
});
