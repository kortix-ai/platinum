// Every write that moves a volume_mounts row after deciding from a read
// re-checks, in its own WHERE, what it read (vol/volumeMountState.ts): the
// state, and the host, generation or command that fence it. Each race below
// holds the row's lock while the code under test reads it, moves the row the
// way a concurrent start, detach or stop would, and lets the write through:
// the write must find the row moved and leave it alone.
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeHostCommand, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { newCommitId, newMountId, newVolumeId } from './paths';
import { objectStorageForFile } from '../test/objectStorage';
// Volumes follow object storage; a placeholder bucket turns them on.
objectStorageForFile();

const pg = intPg();
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'd'.repeat(64);
let orgId = '';
let hostA = '';
let hostB = '';
let templateId = '';
const vols: string[] = [];
const sbxs: string[] = [];

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  hostA = await makeHost(pg, { state: 'ready' });
  hostB = await makeHost(pg, { state: 'ready' });
  templateId = await makeTemplate(pg);
  await pg`UPDATE hosts SET vol_v = 11, vol_config_fingerprint = ${FP} WHERE id IN (${hostA}, ${hostB})`;
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  for (const v of vols) {
    await pg`DELETE FROM volume_mounts WHERE volume_id = ${v}`;
    await pg`UPDATE volumes SET head_commit_id = NULL WHERE id = ${v}`;
    await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_billing_intervals WHERE resource_id = ${v}`;
    await pg`DELETE FROM volumes WHERE id = ${v}`;
  }
  await pg`DELETE FROM host_commands WHERE host_id IN (${hostA}, ${hostB})`;
  for (const s of sbxs) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${s}`;
    await pg`DELETE FROM sandboxes WHERE id = ${s}`;
  }
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await pg`DELETE FROM hosts WHERE id IN (${hostA}, ${hostB})`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

/** A volume at one head commit, a running sandbox on host A, and its mount at `state`, generation 3. */
async function mountOn(state: string, o: { commandId?: string | null; prevGeneration?: number | null; required?: boolean; shared?: boolean } = {}) {
  const volId = newVolumeId();
  const head = newCommitId();
  vols.push(volId);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, commit_seq, sync_mode, fs_type)
           VALUES (${volId}, ${orgId}, ${volId.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, 1, 1, ${o.shared ? 'drive' : 'git'}, ${o.shared ? 'sharedfs' : 'block'})`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${head}, ${volId}, ${orgId}, 1, true, 'init', 'system', ${sha('1')}, ${sha('2')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${volId}`;
  const sandboxId = await makeSandbox(pg, { orgId, templateId, hostId: hostA }, { state: 'running' });
  sbxs.push(sandboxId);
  const id = newMountId();
  const at = o.shared ? null : head;
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, prev_generation, base_commit_id, mounted_commit_id, state, command_id, required, share_effective)
           VALUES (${id}, ${volId}, ${orgId}, ${sandboxId}, ${hostA}, '/data', 3, ${o.prevGeneration ?? null}, ${at}, ${at}, ${state}, ${o.commandId ?? null}, ${o.required ?? true}, ${o.shared ? 'node' : null})`;
  return { id, volId, head, sandboxId };
}

const row = async (id: string) => (await pg`
  SELECT state, generation, host_id, error, command_id, unmounted_at, dirty_bytes::int, updated_at FROM volume_mounts WHERE id = ${id}`)[0]!;

/** Wait until some statement of this database waits on a row lock. */
async function lockWaiter(): Promise<void> {
  for (let i = 0; i < 300; i++) {
    const [r] = await pg`SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()`;
    if (r!.n > 0) return;
    await Bun.sleep(10);
  }
  throw new Error('the code under test never waited on the mount row');
}

/**
 * Run `op` while the mount row is locked; once `op` waits on the lock, move
 * the row with `change` (as a concurrent writer would) and release it.
 */
async function race<T>(mountId: string, op: () => Promise<T>, change: (tx: any) => Promise<unknown>): Promise<T> {
  let p!: Promise<T>;
  await pg.begin(async (tx: any) => {
    await tx`SELECT 1 FROM volume_mounts WHERE id = ${mountId} FOR UPDATE`;
    p = op();
    p.catch(() => {});
    await lockWaiter();
    await change(tx);
  });
  return p;
}

const repointToB = (id: string) => (tx: any) => tx`
  UPDATE volume_mounts SET host_id = ${hostB}, generation = 4, prev_generation = 3, state = 'pending', error = NULL WHERE id = ${id}`;

dbTest('a lost report from the old host never overwrites a row a start re-pointed to another host meanwhile', async () => {
  const { reportMount } = await import('./mounts');
  const m = await mountOn('mounted');
  await race(m.id, () => reportMount(hostA, m.id, { state: 'lost', error: 'host restarted' }), repointToB(m.id));
  expect(await row(m.id)).toMatchObject({ state: 'pending', generation: 4, host_id: hostB, error: null, unmounted_at: null });
});

dbTest('a mounted report from the fenced host never rolls a re-pointed row back to its generation', async () => {
  const { reportMount } = await import('./mounts');
  const m = await mountOn('mounted');
  await race(m.id, () => reportMount(hostA, m.id, { state: 'mounted', generation: 3 }), repointToB(m.id));
  expect(await row(m.id)).toMatchObject({ state: 'pending', generation: 4, host_id: hostB });
});

dbTest('a late mounted report of an older generation never rolls back a generation its host confirmed', async () => {
  const { reportMount } = await import('./mounts');
  const m = await mountOn('mounted', { prevGeneration: 2 });
  await pg`UPDATE volume_mounts SET generation = 4, prev_generation = 3 WHERE id = ${m.id}`;
  expect(await reportMount(hostA, m.id, { state: 'mounted', generation: 3 })).toBe(true);
  expect(await row(m.id)).toMatchObject({ state: 'mounted', generation: 4 });
  // A row still pending is the start's guess: the memory resume's report of
  // the generation it stashed is what the host runs, and it is taken.
  await pg`UPDATE volume_mounts SET state = 'pending' WHERE id = ${m.id}`;
  expect(await reportMount(hostA, m.id, { state: 'mounted', generation: 3 })).toBe(true);
  expect(await row(m.id)).toMatchObject({ state: 'mounted', generation: 3 });
});

dbTest('a boot never re-points a mount a detach took meanwhile', async () => {
  const { volMountsForCommand } = await import('./mounts');
  const { db } = await import('../db/client');
  const m = await mountOn('mounted');
  const boot = await race(m.id, () => volMountsForCommand(db, m.sandboxId, hostA, 'sandbox.start', true),
    (tx) => tx`UPDATE volume_mounts SET state = 'unmounting', command_id = 'cmd_detach_race' WHERE id = ${m.id}`);
  expect(await row(m.id)).toMatchObject({ state: 'unmounting', generation: 3, command_id: 'cmd_detach_race', unmounted_at: null });
  expect((boot.volMounts ?? []).map((v: any) => v.mountId)).not.toContain(m.id);
});

dbTest('a boot re-points a mount it read, once it holds the row', async () => {
  const { volMountsForCommand } = await import('./mounts');
  const { db } = await import('../db/client');
  const m = await mountOn('parked');
  const boot = await volMountsForCommand(db, m.sandboxId, hostB, 'sandbox.start', true);
  expect((boot.volMounts ?? []).map((v: any) => v.mountId)).toContain(m.id);
  expect(await row(m.id)).toMatchObject({ state: 'pending', generation: 4, host_id: hostB });
});

// A host's answer that an attach failed can be late: by then the sandbox was
// stopped and started again, and the row is a newer device's. Held on that
// row (retry_at set), or ended with it, a device that writes is one nothing
// counts.
const FAILED = { state: 'failed' as const, code: 'device_open_failed', error: 'vold: open: no such device', generation: 3 };
const held = async (id: string) => (await pg`SELECT retry_at, error_code, attempts, share_effective FROM volume_mounts WHERE id = ${id}`)[0]!;

dbTest('a boot that failed to attach an optional mount, reported while the next start re-points it, never holds the newer device', async () => {
  const { reportMount, volMountsForCommand } = await import('./mounts');
  const { db } = await import('../db/client');
  for (const host of [hostA, hostB]) {
    // The boot of generation 3 went on without the mount, then the sandbox stopped.
    const m = await mountOn('parked', { required: false });
    // The start's own transaction has re-pointed the row; the report still reads generation 3, and its write waits for the start.
    let late!: Promise<boolean>;
    const boot = await db.transaction(async (tx: any) => {
      const b = await volMountsForCommand(tx, m.sandboxId, host, 'sandbox.start', true);
      late = reportMount(hostA, m.id, FAILED);
      late.catch(() => {});
      await lockWaiter();
      return b;
    });
    await late;
    expect((boot.volMounts ?? []).map((v: any) => [v.mountId, v.generation])).toEqual([[m.id, 4]]);
    expect(await row(m.id)).toMatchObject({ state: 'pending', generation: 4, host_id: host, error: null, unmounted_at: null });
    expect(await held(m.id)).toMatchObject({ retry_at: null, error_code: null, attempts: 0 });
  }
  // The same report of the row as its boot left it holds it, as before.
  const m = await mountOn('pending', { required: false });
  expect(await reportMount(hostA, m.id, FAILED)).toBe(true);
  expect(await row(m.id)).toMatchObject({ state: 'pending', generation: 3, unmounted_at: null });
  expect((await held(m.id)).retry_at).not.toBeNull();
});

dbTest('an attach that failed, written after the sandbox was stopped and started again, leaves the newer device alone; written in time it holds an optional mount and ends a required one', async () => {
  const { onSandboxState, reportMount, volMountsForCommand } = await import('./mounts');
  const { onVolCommandComplete } = await import('./hostApi');
  const { db } = await import('../db/client');
  const failed = { status: 'failed' as const, errorMessage: 'vold: open: no such device', result: { code: 'device_open_failed' } };
  for (const required of [false, true]) {
    const attach = async () => {
      const cmd = await makeHostCommand(pg, { hostId: hostA }, { op: 'volume.mount', status: 'failed' });
      const m = await mountOn('pending', { required, commandId: cmd });
      return { ...m, cmd: { id: cmd, op: 'volume.mount', hostId: hostA, sandboxId: m.sandboxId, payload: { sandboxId: m.sandboxId, mount: { mountId: m.id, generation: 3 } } } };
    };
    for (const host of [hostA, hostB]) {
      const m = await attach();
      await onSandboxState(m.sandboxId, 'stopped');
      await db.transaction((tx: any) => volMountsForCommand(tx, m.sandboxId, host, 'sandbox.start', true));
      expect(await reportMount(host, m.id, { state: 'mounted', generation: 4 })).toBe(true);
      await onVolCommandComplete(m.cmd, failed, null);
      expect(await row(m.id), `required ${required}`).toMatchObject({ state: 'mounted', generation: 4, host_id: host, error: null, unmounted_at: null });
      expect(await held(m.id), `required ${required}`).toMatchObject({ retry_at: null, error_code: null, attempts: 0 });
    }
    const m = await attach();
    await onVolCommandComplete(m.cmd, failed, null);
    const r = await row(m.id);
    expect([r.state, r.unmounted_at === null, (await held(m.id)).retry_at !== null]).toEqual(required ? ['failed', false, false] : ['pending', true, true]);
  }
});

dbTest('an attach that failed, written once its mount stopped waiting for that attach, leaves the mount as it is, at the same host and generation too', async () => {
  const { onVolCommandComplete } = await import('./hostApi');
  const failed = { status: 'failed' as const, errorMessage: 'vold: open: no such device', result: { code: 'device_open_failed' } };
  const { got, want }: Record<'got' | 'want', Record<string, unknown>> = { got: {}, want: {} };
  for (const required of [false, true]) {
    for (const [name, state, own, kept] of [
      ['the host reported it mounted', 'mounted', true, true],
      ['its sandbox was stopped', 'parked', true, true],
      ['it waits for a later attach', 'pending', false, true],
      ['its host was marked lost', 'lost', true, false],
      ['it still waits', 'pending', true, false],
    ] as const) {
      const cmd = await makeHostCommand(pg, { hostId: hostA }, { op: 'volume.mount', status: 'failed' });
      const later = own ? cmd : await makeHostCommand(pg, { hostId: hostA }, { op: 'volume.mount', status: 'in_progress' });
      const m = await mountOn(state, { required, commandId: later });
      await onVolCommandComplete({ id: cmd, op: 'volume.mount', hostId: hostA, sandboxId: m.sandboxId, payload: { sandboxId: m.sandboxId, mount: { mountId: m.id, generation: 3 } } }, failed, null);
      const r = await row(m.id), h = await held(m.id);
      got[`${name}, required ${required}`] = [r.state, r.command_id, r.unmounted_at !== null, h.retry_at !== null, h.error_code];
      want[`${name}, required ${required}`] = kept ? [state, later, false, false, null]
        : required ? ['failed', cmd, true, false, null] : ['pending', null, false, true, 'device_open_failed'];
    }
  }
  expect(got).toEqual(want);
});

dbTest('a shared volume\'s attach that failed, written after the sandbox was stopped and started again, leaves the share its guest has', async () => {
  const { onSandboxState, reportMount, volMountsForCommand } = await import('./mounts');
  const { onVolCommandComplete } = await import('./hostApi');
  const { SHARE_ATTACH_OP } = await import('./sharedfs');
  const { db } = await import('../db/client');
  await pg`UPDATE hosts SET metadata = coalesce(metadata, '{}'::jsonb) || '{"sharedfsV": 1}'::jsonb WHERE id IN (${hostA}, ${hostB})`;
  const failed = { status: 'failed' as const, errorMessage: 'guest vol_share_mount: mount_failed', result: { code: 'mount_failed' } };
  for (const required of [false, true]) {
    const attach = async () => {
      const cmd = await makeHostCommand(pg, { hostId: hostA }, { op: SHARE_ATTACH_OP, status: 'failed' });
      const m = await mountOn('pending', { required, commandId: cmd, shared: true });
      return { ...m, cmd: { id: cmd, op: SHARE_ATTACH_OP, hostId: hostA, sandboxId: m.sandboxId, payload: { sandboxId: m.sandboxId, attachmentId: m.id } } };
    };
    for (const [host, reported] of [[hostA, true], [hostA, false], [hostB, true]] as const) {
      const m = await attach();
      await onSandboxState(m.sandboxId, 'stopped');
      const boot = await db.transaction((tx: any) => volMountsForCommand(tx, m.sandboxId, host, 'sandbox.start', true));
      expect(boot.volMounts ?? []).toHaveLength(1);
      if (reported) expect(await reportMount(host, m.id, { state: 'mounted' })).toBe(true);
      await onVolCommandComplete(m.cmd, failed, null);
      // A start leaves such a row parked until its host reports the share.
      expect(await row(m.id), `required ${required}`).toMatchObject({ state: reported ? 'mounted' : 'parked', host_id: host, unmounted_at: null });
      expect(await held(m.id), `required ${required}`).toMatchObject({ retry_at: null, share_effective: 'node' });
    }
    // Held after the next boot failed it too, and attached again by the retry loop: the row is that attach's.
    const again = await attach();
    const second = await makeHostCommand(pg, { hostId: hostA }, { op: SHARE_ATTACH_OP, status: 'in_progress' });
    await pg`UPDATE volume_mounts SET command_id = ${second}, generation = 4, attempts = 2 WHERE id = ${again.id}`;
    await onVolCommandComplete(again.cmd, failed, null);
    expect(await row(again.id), `required ${required}`).toMatchObject({ state: 'pending', command_id: second, unmounted_at: null });
    expect(await held(again.id), `required ${required}`).toMatchObject({ retry_at: null, attempts: 2 });
    const m = await attach();
    await onVolCommandComplete(m.cmd, failed, null);
    const r = await row(m.id);
    expect([r.state, r.unmounted_at === null, (await held(m.id)).retry_at !== null]).toEqual(required ? ['failed', false, false] : ['pending', true, true]);
  }
});

const unmountCmd = (cmdId: string, m: { id: string; sandboxId: string }) =>
  ({ id: cmdId, op: 'volume.unmount', hostId: hostA, sandboxId: m.sandboxId, payload: { sandboxId: m.sandboxId, mountId: m.id, commit: true } });

dbTest('a detach completion ends only the row that detach still owns', async () => {
  const { onVolCommandComplete } = await import('./hostApi');
  // Re-pointed by a start since the detach was sent: the row still names the
  // old detach, but it is a new generation the detach never saw.
  const cmd = await makeHostCommand(pg, { hostId: hostA }, { op: 'volume.unmount', status: 'in_progress' });
  const repointed = await mountOn('pending', { commandId: cmd });
  await onVolCommandComplete(unmountCmd(cmd, repointed), { status: 'done' }, null);
  expect(await row(repointed.id)).toMatchObject({ state: 'pending', unmounted_at: null });
  await onVolCommandComplete(unmountCmd(cmd, repointed), { status: 'failed', result: { code: 'commit_failed' } }, null);
  expect((await row(repointed.id)).state).toBe('pending');

  // Another detach owns it now, of a Disk or of a Drive.
  const other = await mountOn('unmounting', { commandId: 'cmd_other_detach' });
  for (const late of [unmountCmd(cmd, other), { ...unmountCmd(cmd, other), op: 'volume.share.detach', payload: { attachmentId: other.id } }]) {
    for (const answer of [{ status: 'done' as const }, { status: 'failed' as const, errorMessage: 'files are open' }]) {
      await onVolCommandComplete(late, answer, null);
      expect(await row(other.id)).toMatchObject({ state: 'unmounting', command_id: 'cmd_other_detach', unmounted_at: null });
    }
  }

  // Its own detach: the row ends; a commit_failed leaves it unflushed.
  const own = await mountOn('unmounting', { commandId: cmd });
  await onVolCommandComplete(unmountCmd(cmd, own), { status: 'done' }, null);
  const ended = await row(own.id);
  expect(ended.state).toBe('unmounted');
  expect(ended.unmounted_at).not.toBeNull();
  const kept = await mountOn('unmounting', { commandId: cmd });
  await onVolCommandComplete(unmountCmd(cmd, kept), { status: 'failed', errorMessage: 'final commit failed', result: { code: 'commit_failed' } }, null);
  expect(await row(kept.id)).toMatchObject({ state: 'unflushed', command_id: cmd, unmounted_at: null });
});

dbTest('a save that lands during a detach leaves the mount to the detach', async () => {
  const { reportMount, departingWriterIds } = await import('./mounts');
  const { onVolCommandComplete } = await import('./hostApi');
  const cmd = await makeHostCommand(pg, { hostId: hostA }, { op: 'volume.unmount', status: 'in_progress' });
  const landed = { state: 'mounted' as const, generation: 3, dirtyBytes: 7 };
  const m = await mountOn('unmounting', { commandId: cmd });
  const since = new Date(Date.now() - 60_000);
  await pg`UPDATE volume_mounts SET updated_at = ${since}, error = 'why it waits' WHERE id = ${m.id}`;
  await reportMount(hostA, m.id, landed);
  const waits = await row(m.id);
  expect(waits).toMatchObject({ state: 'unmounting', command_id: cmd, dirty_bytes: 7, error: 'why it waits' });
  expect(waits.updated_at).toEqual(since);
  // A new mount of the volume still waits for its last writes.
  expect((await departingWriterIds(m.volId)).mounts).toEqual([m.id]);
  // Refused by the host, the mount is there again and a stop parks it.
  await onVolCommandComplete(unmountCmd(cmd, m), { status: 'failed', result: { code: 'volume_busy' } }, null);
  expect(await row(m.id)).toMatchObject({ state: 'mounted', command_id: null });
  await reportMount(hostA, m.id, { state: 'unmounted', generation: 3 });
  expect((await row(m.id)).state).toBe('parked');

  // Its save failed for so long that the mount was reported unflushed.
  const late = await mountOn('unmounting', { commandId: cmd });
  await reportMount(hostA, late.id, { state: 'unflushed', generation: 3, dirtyBytes: 9, error: 'the store does not answer' });
  expect((await row(late.id)).state).toBe('unflushed');
  await reportMount(hostA, late.id, landed);
  expect(await row(late.id)).toMatchObject({ state: 'unmounting', command_id: cmd, error: null });
  // Without a detach under way, a save that lands says the mount is fine.
  const over = await makeHostCommand(pg, { hostId: hostA }, { op: 'volume.unmount', status: 'failed' });
  const kept = await mountOn('unflushed', { commandId: over });
  await reportMount(hostA, kept.id, landed);
  expect((await row(kept.id)).state).toBe('mounted');
});

dbTest('a save that fails and lands while a detach waits to be sent again neither gives the mount back nor drops the detach', async () => {
  const { onSandboxState, reportMount } = await import('./mounts');
  const { onVolCommandComplete } = await import('./hostApi');
  const fails = { state: 'unflushed' as const, generation: 3, dirtyBytes: 9, error: 'the store does not answer' };
  const landed = { state: 'mounted' as const, generation: 3, dirtyBytes: 0 };
  const ended = async (code: string, ago = '0 seconds') => {
    const cmd = await makeHostCommand(pg, { hostId: hostA }, { op: 'volume.unmount', status: 'failed' });
    const m = await mountOn('unmounting', { commandId: cmd });
    await pg`UPDATE host_commands SET result = ${pg.json({ code })}, finished_at = now() - ${ago}::interval WHERE id = ${cmd}`;
    return { ...m, cmd, refused: () => onVolCommandComplete(unmountCmd(cmd, m), { status: 'failed', result: { code } }, null) };
  };
  const resent = (m: { id: string; cmd: string }) => pg`SELECT id, status FROM host_commands WHERE op = 'volume.unmount' AND payload->>'mountId' = ${m.id} AND id <> ${m.cmd}`;
  process.env.PT_DETACH_RESEND_DELAY_MS = '300';
  try {
    // The volume daemon was away: the detach goes again in a moment, whatever the mount reads by then.
    const both = await ended('volume_unavailable'), only = await ended('volume_unavailable');
    await Promise.all([both.refused(), only.refused()]);
    for (const m of [both, only]) await reportMount(hostA, m.id, fails);
    await reportMount(hostA, both.id, landed);
    expect([(await row(both.id)).state, (await row(only.id)).state]).toEqual(['unmounting', 'unflushed']);
    for (const m of [both, only]) {
      let sent = await resent(m);
      for (let i = 0; i < 100 && !sent.length; i++) { await Bun.sleep(30); sent = await resent(m); }
      expect(sent.map((c: any) => c.status)).toEqual(['pending']);
      expect(await row(m.id)).toMatchObject({ state: 'unmounting', command_id: sent[0]!.id, unmounted_at: null });
    }
  } finally { delete process.env.PT_DETACH_RESEND_DELAY_MS; }
  // Nobody sent it again: the save that lands says the mount is there.
  const over = await ended('volume_unavailable', '2 minutes');
  await reportMount(hostA, over.id, fails);
  await reportMount(hostA, over.id, landed);
  expect((await row(over.id)).state).toBe('mounted');
  // Refused while the mount read unflushed: the detach is over, and a stop parks the mount for the next start.
  const busy = await ended('volume_busy');
  await reportMount(hostA, busy.id, fails);
  await busy.refused();
  expect(await row(busy.id)).toMatchObject({ state: 'unflushed', command_id: null });
  await reportMount(hostA, busy.id, landed);
  await reportMount(hostA, busy.id, { state: 'unmounted', generation: 3 });
  expect(await row(busy.id)).toMatchObject({ state: 'parked', unmounted_at: null });
  // A final commit that failed left it unflushed: it still ends once that is saved.
  const left = await ended('commit_failed');
  await reportMount(hostA, left.id, fails);
  await left.refused();
  await onSandboxState(left.sandboxId, 'stopped');
  await reportMount(hostA, left.id, { state: 'unmounted', generation: 3 });
  expect((await row(left.id)).state).toBe('unmounted');
});

dbTest('a mount still unmounting two minutes after its own detach was done is ended, not given back', async () => {
  const { runReapers } = await import('./gc');
  const { headKey, waitUntil } = await import('./events');
  const { onVolCommandComplete } = await import('./hostApi');
  const stuck = async (op: string, o: { state?: string; status?: string; host?: string } = {}) => {
    const cmd = await makeHostCommand(pg, { hostId: o.host ?? hostA }, { op, status: o.status ?? 'done' });
    const m = await mountOn(o.state ?? 'unmounting', { commandId: cmd });
    await pg`UPDATE volume_mounts SET dirty_bytes = 5, error = 'why it waits', updated_at = now() - interval '3 minutes' WHERE id = ${m.id}`;
    return { ...m, cmd };
  };
  // The control plane went away between the completion and the write that follows it.
  const disk = await stuck('volume.unmount'), drive = await stuck('volume.share.detach');
  // A detach that failed, one on a host the mount has left, and a pull beside an old detach took nothing out.
  const kept = [await stuck('volume.unmount', { status: 'failed' }), await stuck('volume.unmount', { host: hostB }), await stuck('volume.unmount', { state: 'pulling' })];
  // Who waits for the volume to be free looks again at once.
  let woken = false;
  void waitUntil(headKey(disk.volId), 60_000, async () => (await row(disk.id)).state === 'unmounted' || null, 60_000).then(() => { woken = true; });
  await runReapers();
  await Bun.sleep(200);
  expect(woken).toBe(true);
  for (const m of [disk, drive]) {
    const r = await row(m.id);
    expect(r).toMatchObject({ state: 'unmounted', dirty_bytes: 0, error: null });
    expect(r.unmounted_at).not.toBeNull();
  }
  for (const m of kept) expect(await row(m.id)).toMatchObject({ state: 'mounted', unmounted_at: null, dirty_bytes: 5 });
  // That write comes after all, and changes nothing.
  const ended = await row(disk.id);
  await onVolCommandComplete(unmountCmd(disk.cmd, disk), { status: 'done', result: {} }, null);
  expect(await row(disk.id)).toEqual(ended);
});

const pullCmd = (m: { id: string; sandboxId: string }) =>
  ({ id: `cmd_pull_${m.id}`, op: 'volume.pull', hostId: hostA, sandboxId: m.sandboxId, payload: { sandboxId: m.sandboxId, mountId: m.id } });

dbTest('a pull completion ends only a pull still in charge: it never revives a parked, lost or unflushed mount', async () => {
  const { onVolCommandComplete } = await import('./hostApi');
  for (const state of ['parked', 'lost', 'unflushed', 'pending']) {
    const m = await mountOn(state);
    await onVolCommandComplete(pullCmd(m), { status: 'done', result: { generation: 4, mountedCommitId: m.head } }, null);
    expect((await row(m.id)).state).toBe(state);
  }
  const pulling = await mountOn('pulling');
  await onVolCommandComplete(pullCmd(pulling), { status: 'done', result: { generation: 4, mountedCommitId: pulling.head } }, null);
  expect(await row(pulling.id)).toMatchObject({ state: 'mounted', generation: 4 });
  // A detach that came in meanwhile keeps the row; the device is the pulled one.
  const detaching = await mountOn('unmounting', { commandId: 'cmd_detach_after_pull' });
  await onVolCommandComplete(pullCmd(detaching), { status: 'done', result: { generation: 4, mountedCommitId: detaching.head } }, null);
  expect(await row(detaching.id)).toMatchObject({ state: 'unmounting', generation: 4 });
  // A pull from another host (the row moved since) changes nothing.
  const moved = await mountOn('pulling');
  await pg`UPDATE volume_mounts SET host_id = ${hostB} WHERE id = ${moved.id}`;
  await onVolCommandComplete(pullCmd(moved), { status: 'done', result: { generation: 4, mountedCommitId: moved.head } }, null);
  expect(await row(moved.id)).toMatchObject({ state: 'pulling', generation: 3 });
});

dbTest('a pull that finds the mount moved before it could take it sends nothing', async () => {
  const { sandboxVolumesRoute } = await import('../api/volumes');
  const { K, setConfig, resetConfig } = await import('../config');
  const app = new Hono<{ Variables: { auth: any } }>();
  app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId, orgRole: 'owner', apiKeyId: 'key_mountfences', userId: null, scopes: null }); await next(); });
  app.route('/v1/sandboxes', sandboxVolumesRoute);
  await setConfig(K.ORG_OVERRIDES, { [orgId]: {} }, 'int-test');
  try {
  const m = await mountOn('mounted');
  const res = await race(m.id, async () => app.request(`/v1/sandboxes/${m.sandboxId}/volumes/${m.id}/pull`, { method: 'POST' }),
    (tx) => tx`UPDATE volume_mounts SET state = 'parked' WHERE id = ${m.id}`);
  expect(res.status).toBe(409);
  expect(JSON.stringify(await res.json())).toContain('mount_state_changed');
  expect((await pg`SELECT count(*)::int AS n FROM host_commands WHERE sandbox_id = ${m.sandboxId} AND op = 'volume.pull'`)[0]!.n).toBe(0);
  expect((await row(m.id)).state).toBe('parked');
  } finally {
    await resetConfig(K.ORG_OVERRIDES, 'int-test');
  }
}, 15_000);
