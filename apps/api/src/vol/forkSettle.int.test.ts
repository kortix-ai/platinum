// A fork at head of a single-writer volume (a root disk, a work volume) whose
// box just stopped waits for that box's last save: a stop answers once the VM
// is down and the final commit lands with the device's close. Forked before
// it, `ptxp save` copied the save before the last one and then deleted the
// box whose writes were still draining.
import { afterAll, beforeAll, expect } from 'bun:test';

const { dbTest, intPg, DB_READY } = await import('../test/integration');
const { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } = await import('../test/factories');
const { newCommitId, newVolumeId } = await import('./paths');

const pg = intPg();
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'd'.repeat(64);
let orgId = '';
let hostId = '';
let templateId = '';
const vols: string[] = [];

async function makeVolume(): Promise<{ volId: string; headId: string }> {
  const volId = newVolumeId();
  const headId = newCommitId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, commit_seq, sync_mode)
           VALUES (${volId}, ${orgId}, ${volId.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, 1, 1, 'drive')`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${headId}, ${volId}, ${orgId}, 1, true, 'init', 'system', ${sha('1')}, ${sha('e')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${headId} WHERE id = ${volId}`;
  vols.push(volId);
  return { volId, headId };
}

async function rootMount(volId: string, commitId: string, sandboxId: string, state: string, opts: { exclusive?: boolean; error?: string } = {}): Promise<string> {
  const id = `vm_fs_${Math.random().toString(36).slice(2, 12)}`;
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state, exclusive, error, dirty_bytes)
           VALUES (${id}, ${volId}, ${orgId}, ${sandboxId}, ${hostId}, ${opts.exclusive ? '/work' : '/'}, 1, ${commitId}, ${commitId}, ${state},
                   ${opts.exclusive ?? false}, ${opts.error ?? null}, 1000000000)`;
  return id;
}

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  templateId = await makeTemplate(pg);
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  for (const v of vols) {
    await pg`DELETE FROM volume_mounts WHERE volume_id = ${v}`;
    await pg`UPDATE volumes SET head_commit_id = NULL WHERE id = ${v}`;
    await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
    await pg`DELETE FROM volumes WHERE id = ${v}`;
  }
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${orgId})`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${orgId}`;
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await cleanupOrg(pg, orgId);
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await pg.end();
});

dbTest('a stopped box whose close has not landed holds a fork at head until it parks', async () => {
  const { singleWriterState, awaitSingleWriterSettled } = await import('./rootVolume');
  const { volId, headId } = await makeVolume();
  const sbx = await makeSandbox(pg, { orgId, templateId, hostId }, { state: 'stopped' });
  const m = await rootMount(volId, headId, sbx, 'mounted');
  expect(await singleWriterState(volId)).toBe('closing');
  // The close lands (and with it the last commit) while the fork waits.
  const last = newCommitId();
  setTimeout(async () => {
    await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
             VALUES (${last}, ${volId}, ${orgId}, 2, true, 'fast', 'system', ${sha('2')}, ${sha('e')}, 1073741824, true)`;
    await pg`UPDATE volumes SET head_commit_id = ${last}, commit_seq = 2 WHERE id = ${volId}`;
    await pg`UPDATE volume_mounts SET state = 'parked', last_commit_id = ${last}, dirty_bytes = 0 WHERE id = ${m}`;
  }, 300);
  await awaitSingleWriterSettled(volId, { waitMs: 5_000, pollMs: 50 });
  const [v] = await pg`SELECT head_commit_id FROM volumes WHERE id = ${volId}`;
  expect(v.head_commit_id).toBe(last);
  expect(await singleWriterState(volId)).toBe('settled');
});

dbTest('a fork at head is refused while the last session is still being saved', async () => {
  const { singleWriterState, awaitSingleWriterSettled } = await import('./rootVolume');
  const { volId, headId } = await makeVolume();
  const sbx = await makeSandbox(pg, { orgId, templateId, hostId }, { state: 'stopped' });
  await rootMount(volId, headId, sbx, 'unflushed');
  expect(await singleWriterState(volId)).toBe('flushing');
  const e = await awaitSingleWriterSettled(volId, { waitMs: 200, pollMs: 50 }).catch((x) => x);
  expect(e?.status).toBe(409);
  expect(e?.code).toBe('root_volume_flushing');
});

dbTest('a work volume is held like a root disk; a closing one past the wait is refused busy', async () => {
  const { awaitSingleWriterSettled } = await import('./rootVolume');
  const { volId, headId } = await makeVolume();
  const sbx = await makeSandbox(pg, { orgId, templateId, hostId }, { state: 'stopping' });
  await rootMount(volId, headId, sbx, 'mounted', { exclusive: true });
  const e = await awaitSingleWriterSettled(volId, { waitMs: 200, pollMs: 50 }).catch((x) => x);
  expect(e?.code).toBe('root_volume_busy');
});

dbTest('a tree too large to index is refused at once with what is unsaved', async () => {
  const { awaitSingleWriterSettled } = await import('./rootVolume');
  const { volId, headId } = await makeVolume();
  const sbx = await makeSandbox(pg, { orgId, templateId, hostId }, { state: 'stopped' });
  await rootMount(volId, headId, sbx, 'unflushed', { error: 'tree_too_large: 4200000 files' });
  const t0 = Date.now();
  const e = await awaitSingleWriterSettled(volId, { waitMs: 5_000, pollMs: 50 }).catch((x) => x);
  expect(e?.code).toBe('root_volume_unsaved');
  expect(Date.now() - t0).toBeLessThan(2_000);
});

dbTest('a running box, a parked one, or no writer at all: a fork at head goes at once', async () => {
  const { singleWriterState } = await import('./rootVolume');
  const running = await makeVolume();
  await rootMount(running.volId, running.headId, await makeSandbox(pg, { orgId, templateId, hostId }, { state: 'running' }), 'mounted');
  expect(await singleWriterState(running.volId)).toBe('settled');
  const parked = await makeVolume();
  await rootMount(parked.volId, parked.headId, await makeSandbox(pg, { orgId, templateId, hostId }, { state: 'stopped' }), 'parked');
  expect(await singleWriterState(parked.volId)).toBe('settled');
  const none = await makeVolume();
  expect(await singleWriterState(none.volId)).toBe('settled');
});
