// Format 1 to 2 conversion, control plane side (vol/convert.ts): what starts
// one, what refuses it, and the guarded flip that only a verified answer for
// the head that was converted can make.
import { afterAll, beforeAll, expect } from 'bun:test';

const { dbTest, intPg, DB_READY } = await import('../test/integration');
const { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } = await import('../test/factories');
const { newCommitId, newVolumeId } = await import('./paths');

const pg = intPg();
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'c'.repeat(64);
let orgId = '';
let hostId = '';
let templateId = '';
const vols: string[] = [];

async function makeVolume(opts: { format?: number | null; mountPath?: string | null; durable?: boolean } = {}): Promise<{ volId: string; headId: string; imageSha: string }> {
  const volId = newVolumeId();
  const headId = newCommitId();
  const imageSha = sha(Math.random().toString(16).slice(2, 3) || 'a');
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, commit_seq, durable_seq, sync_mode, mount_path)
           VALUES (${volId}, ${orgId}, ${volId.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${opts.format === undefined ? 1 : opts.format},
                   1, ${opts.durable === false ? 0 : 1}, ${opts.mountPath === '/' ? 'git' : 'drive'}, ${opts.mountPath ?? null})`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${headId}, ${volId}, ${orgId}, 1, true, 'init', 'system', ${imageSha}, ${sha('e')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${headId} WHERE id = ${volId}`;
  vols.push(volId);
  return { volId, headId, imageSha };
}

async function volOf(volId: string) {
  const { resolveVolume } = await import('./service');
  const [r] = await pg`SELECT org_id, name FROM volumes WHERE id = ${volId}`;
  return (await resolveVolume(r.org_id, r.name))!;
}

async function capable(on = true) {
  await pg`UPDATE hosts SET state = 'ready', vol_v = 14, vol_config_fingerprint = ${FP}, last_heartbeat = now(),
           metadata = ${pg.json(on ? { volChunkV: 2, volConvertV: 1 } : { volChunkV: 2 })} WHERE id = ${hostId}`;
}

async function convertCommands(volId: string) {
  return await pg`SELECT id, status, payload FROM host_commands WHERE op = 'volume.gateway.convert' AND payload->>'volumeId' = ${volId} ORDER BY created_at`;
}

const verified = (imageSha: string, extra: Record<string, unknown> = {}) => ({ imageSha, verified: true, blocks: 10, distinct: 8, converted: 8, skipped: 0, failed: 0, convertMBps: 123, ...extra });

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  templateId = await makeTemplate(pg);
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  for (const v of vols) {
    await pg`DELETE FROM host_commands WHERE payload->>'volumeId' = ${v}`;
    await pg`DELETE FROM volume_mounts WHERE volume_id = ${v}`;
    await pg`UPDATE volumes SET head_commit_id = NULL WHERE id = ${v}`;
    await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
    await pg`DELETE FROM volumes WHERE id = ${v}`;
  }
  await pg`DELETE FROM sandboxes WHERE org_id = ${orgId}`;
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await cleanupOrg(pg, orgId);
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await pg.end();
});

dbTest('a converted volume answers converted and queues nothing', async () => {
  const { startConversion } = await import('./convert');
  await capable();
  const { volId } = await makeVolume({ format: 2 });
  const out = await startConversion(await volOf(volId));
  expect(out).toMatchObject({ ok: true, state: 'converted', volFormat: 2 });
  expect(await convertCommands(volId)).toHaveLength(0);
});

dbTest('a root disk is refused unless allow_root, and stays format 1 either way until verified', async () => {
  const { startConversion } = await import('./convert');
  await capable();
  const { volId } = await makeVolume({ mountPath: '/' });
  const refused = await startConversion(await volOf(volId));
  expect(refused).toMatchObject({ ok: false, refusal: { code: 'root_disk_not_supported', status: 409 } });
  expect(await convertCommands(volId)).toHaveLength(0);
  const allowed = await startConversion(await volOf(volId), { allowRoot: true });
  expect(allowed).toMatchObject({ ok: true, state: 'queued' });
  const [v] = await pg`SELECT vol_format FROM volumes WHERE id = ${volId}`;
  expect(v.vol_format).toBe(1);
});

dbTest('a mounted volume, a head not yet in object storage and a missing host are refused', async () => {
  const { startConversion } = await import('./convert');
  await capable();
  const mounted = await makeVolume();
  const sbx = await makeSandbox(pg, { orgId, templateId, hostId }, { state: 'running' });
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state)
           VALUES (${`vm_cv_${Math.random().toString(36).slice(2, 10)}`}, ${mounted.volId}, ${orgId}, ${sbx}, ${hostId}, '/data', 1, ${mounted.headId}, ${mounted.headId}, 'mounted')`;
  expect(await startConversion(await volOf(mounted.volId))).toMatchObject({ ok: false, refusal: { code: 'volume_mounted' } });

  const pending = await makeVolume({ durable: false });
  expect(await startConversion(await volOf(pending.volId))).toMatchObject({ ok: false, refusal: { code: 'head_not_durable' } });

  await capable(false);
  const free = await makeVolume();
  expect(await startConversion(await volOf(free.volId))).toMatchObject({ ok: false, refusal: { code: 'unavailable', status: 503 } });
  expect(await convertCommands(free.volId)).toHaveLength(0);
  await capable();
});

dbTest('starting twice joins the running conversion instead of queueing another', async () => {
  const { startConversion } = await import('./convert');
  await capable();
  const { volId, headId, imageSha } = await makeVolume();
  const a = await startConversion(await volOf(volId));
  expect(a).toMatchObject({ ok: true, state: 'queued', hostId, commitId: headId });
  const b = await startConversion(await volOf(volId));
  expect(b).toMatchObject({ ok: true, state: 'running' });
  expect((b as any).commandId).toBe((a as any).commandId);
  const cmds = await convertCommands(volId);
  expect(cmds).toHaveLength(1);
  expect(cmds[0].payload).toMatchObject({ volumeId: volId, orgId, round: 1, commit: { commitId: headId, imageSha } });
});

dbTest('a verified answer for the converted head flips the volume, once', async () => {
  const { startConversion, onConvertCommandComplete } = await import('./convert');
  await capable();
  const { volId, headId, imageSha } = await makeVolume();
  const a = await startConversion(await volOf(volId));
  const [cmd] = await convertCommands(volId);
  await onConvertCommandComplete({ id: cmd.id, hostId, payload: cmd.payload }, 'done', verified(imageSha), null);
  const [v] = await pg`SELECT vol_format FROM volumes WHERE id = ${volId}`;
  expect(v.vol_format).toBe(2);
  expect(a).toMatchObject({ ok: true });
  // Asking again: converted, and nothing more is queued.
  expect(await startConversion(await volOf(volId))).toMatchObject({ ok: true, state: 'converted' });
  expect(await convertCommands(volId)).toHaveLength(1);
  void headId;
});

dbTest('the host completion flips the volume before it answers, so a caller waiting on the command reads format 2', async () => {
  const { Hono } = await import('hono');
  const { hostsRoute } = await import('../api/hosts');
  const app = new Hono<{ Variables: { auth: any } }>();
  app.use('*', async (c, next) => { c.set('auth', { role: 'host', hostId, apiKeyId: 'key_test', orgId: 'org_admin' }); await next(); });
  app.route('/h', hostsRoute);
  await capable();
  const { volId, imageSha } = await makeVolume();
  const { startConversion } = await import('./convert');
  expect(await startConversion(await volOf(volId))).toMatchObject({ ok: true });
  const [cmd] = await convertCommands(volId);
  await pg`UPDATE host_commands SET status = 'in_progress', picked_at = now() WHERE id = ${cmd.id}`;
  const res = await app.request(`/h/${hostId}/commands/complete`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ commandId: cmd.id, status: 'done', result: verified(imageSha) }),
  });
  expect(res.status).toBe(200);
  const [v] = await pg`SELECT vol_format FROM volumes WHERE id = ${volId}`;
  expect(v.vol_format).toBe(2);
});

dbTest('an unverified, failed or mismatched answer never flips', async () => {
  const { startConversion, onConvertCommandComplete } = await import('./convert');
  await capable();
  const { volId, imageSha } = await makeVolume();
  await startConversion(await volOf(volId));
  const [cmd] = await convertCommands(volId);
  const c = { id: cmd.id, hostId, payload: cmd.payload };
  await onConvertCommandComplete(c, 'done', verified(imageSha, { verified: false, failed: 3 }), null);
  await onConvertCommandComplete(c, 'failed', null, 'boom');
  // A sha that is NOT this head's. makeVolume draws the head's from one random
  // hex digit, so a fixed sha('9') WAS the head's 1 run in 16 and the "mismatched"
  // answer rightly flipped it (Dev host roll 42010697660, 2026-11-05).
  await onConvertCommandComplete(c, 'done', verified(sha(imageSha[0] === '9' ? '8' : '9')), null);
  await onConvertCommandComplete(c, 'done', { imageSha }, null);
  const [v] = await pg`SELECT vol_format FROM volumes WHERE id = ${volId}`;
  expect(v.vol_format).toBe(1);
});

dbTest('a mount that took the volume meanwhile blocks the flip', async () => {
  const { startConversion, onConvertCommandComplete } = await import('./convert');
  await capable();
  const { volId, headId, imageSha } = await makeVolume();
  await startConversion(await volOf(volId));
  const [cmd] = await convertCommands(volId);
  const sbx = await makeSandbox(pg, { orgId, templateId, hostId }, { state: 'running' });
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state)
           VALUES (${`vm_cv_${Math.random().toString(36).slice(2, 10)}`}, ${volId}, ${orgId}, ${sbx}, ${hostId}, '/data', 1, ${headId}, ${headId}, 'pending')`;
  await onConvertCommandComplete({ id: cmd.id, hostId, payload: cmd.payload }, 'done', verified(imageSha), null);
  const [v] = await pg`SELECT vol_format FROM volumes WHERE id = ${volId}`;
  expect(v.vol_format).toBe(1);
});

dbTest('a head that moved during the conversion is not flipped; the next round converts the new head', async () => {
  const { startConversion, onConvertCommandComplete, MAX_ROUNDS } = await import('./convert');
  await capable();
  const { volId, headId, imageSha } = await makeVolume();
  await startConversion(await volOf(volId));
  const [cmd] = await convertCommands(volId);
  // A write lands: a new head.
  const next = newCommitId();
  await pg`UPDATE volume_commits SET on_head = false WHERE id = ${headId}`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${next}, ${volId}, ${orgId}, 2, true, 'fast', 'system', ${sha('f')}, ${sha('e')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${next}, commit_seq = 2, durable_seq = 2 WHERE id = ${volId}`;
  // The first command is done, so the next round is not joined to it.
  await pg`UPDATE host_commands SET status = 'done', finished_at = now() WHERE id = ${cmd.id}`;
  await onConvertCommandComplete({ id: cmd.id, hostId, payload: cmd.payload }, 'done', verified(imageSha), null);
  const [v] = await pg`SELECT vol_format FROM volumes WHERE id = ${volId}`;
  expect(v.vol_format).toBe(1);
  const cmds = await convertCommands(volId);
  expect(cmds).toHaveLength(2);
  expect(cmds[1].payload).toMatchObject({ round: 2, commit: { commitId: next, imageSha: sha('f') } });
  // The last round that may run does not queue another.
  const last = { id: cmds[1].id, hostId, payload: { ...(cmds[1].payload as object), round: MAX_ROUNDS } };
  const again = newCommitId();
  await pg`UPDATE volume_commits SET on_head = false WHERE id = ${next}`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${again}, ${volId}, ${orgId}, 3, true, 'fast', 'system', ${sha('d')}, ${sha('e')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${again}, commit_seq = 3, durable_seq = 3 WHERE id = ${volId}`;
  await pg`UPDATE host_commands SET status = 'done', finished_at = now() WHERE id = ${cmds[1].id}`;
  await onConvertCommandComplete(last, 'done', verified(sha('f')), null);
  expect(await convertCommands(volId)).toHaveLength(2);
});

dbTest('a conversion that verified but was never flipped is flipped by asking again, with no new command', async () => {
  const { startConversion } = await import('./convert');
  await capable();
  const { volId, imageSha } = await makeVolume();
  await startConversion(await volOf(volId));
  const [cmd] = await convertCommands(volId);
  // The host's answer was stored; the control plane restarted before the flip.
  await pg`UPDATE host_commands SET status = 'done', finished_at = now(), result = ${pg.json(verified(imageSha))} WHERE id = ${cmd.id}`;
  const out = await startConversion(await volOf(volId));
  expect(out).toMatchObject({ ok: true, state: 'flipped', volFormat: 2 });
  expect(await convertCommands(volId)).toHaveLength(1);
});

dbTest('verify-only never flips and runs while the volume is mounted', async () => {
  const { startConversion, onConvertCommandComplete } = await import('./convert');
  await capable();
  const { volId, headId, imageSha } = await makeVolume();
  const sbx = await makeSandbox(pg, { orgId, templateId, hostId }, { state: 'running' });
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state)
           VALUES (${`vm_cv_${Math.random().toString(36).slice(2, 10)}`}, ${volId}, ${orgId}, ${sbx}, ${hostId}, '/data', 1, ${headId}, ${headId}, 'mounted')`;
  const out = await startConversion(await volOf(volId), { verifyOnly: true });
  expect(out).toMatchObject({ ok: true, state: 'queued' });
  const [cmd] = await convertCommands(volId);
  expect(cmd.payload).toMatchObject({ verifyOnly: true });
  await onConvertCommandComplete({ id: cmd.id, hostId, payload: cmd.payload }, 'done', verified(imageSha), null);
  const [v] = await pg`SELECT vol_format FROM volumes WHERE id = ${volId}`;
  expect(v.vol_format).toBe(1);
});

async function mountRow(volId: string, headId: string, state: string, sbxState: string, extra: { readOnly?: boolean } = {}) {
  const sbx = await makeSandbox(pg, { orgId, templateId, hostId }, { state: sbxState });
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state, read_only)
           VALUES (${`vm_cv_${Math.random().toString(36).slice(2, 10)}`}, ${volId}, ${orgId}, ${sbx}, ${hostId}, '/data', 1, ${headId}, ${headId}, ${state}, ${extra.readOnly === true})`;
}

dbTest('rows parked or lost by stopped or archived sandboxes, and a read-only mount, hold nothing: the volume converts and flips', async () => {
  const { startConversion, onConvertCommandComplete } = await import('./convert');
  await capable();
  const { volId, headId, imageSha } = await makeVolume();
  await mountRow(volId, headId, 'parked', 'archived');
  await mountRow(volId, headId, 'parked', 'stopped');
  await mountRow(volId, headId, 'lost', 'archived');
  await mountRow(volId, headId, 'mounted', 'running', { readOnly: true });
  expect(await startConversion(await volOf(volId))).toMatchObject({ ok: true, state: 'queued' });
  const [cmd] = await convertCommands(volId);
  await onConvertCommandComplete({ id: cmd.id, hostId, payload: cmd.payload }, 'done', verified(imageSha), null);
  const [v] = await pg`SELECT vol_format FROM volumes WHERE id = ${volId}`;
  expect(v.vol_format).toBe(2);
  // The rows are untouched: each sandbox's next start mounts format 2.
  const rows = await pg`SELECT state FROM volume_mounts WHERE volume_id = ${volId} AND unmounted_at IS NULL ORDER BY state`;
  expect(rows.map((r: any) => r.state)).toEqual(['lost', 'mounted', 'parked', 'parked']);
});

dbTest('a writer that comes back during the conversion (a start, a save still running) holds the flip', async () => {
  const { startConversion, onConvertCommandComplete } = await import('./convert');
  for (const state of ['mounted', 'unflushed', 'unmounting', 'pulling']) {
    await capable();
    const { volId, headId, imageSha } = await makeVolume();
    await mountRow(volId, headId, 'parked', 'archived');
    expect(await startConversion(await volOf(volId))).toMatchObject({ ok: true });
    await pg`UPDATE volume_mounts SET state = ${state} WHERE volume_id = ${volId}`;
    const [cmd] = await convertCommands(volId);
    await pg`UPDATE host_commands SET status = 'done', finished_at = now(), result = ${pg.json(verified(imageSha))} WHERE id = ${cmd.id}`;
    await onConvertCommandComplete({ id: cmd.id, hostId, payload: cmd.payload }, 'done', verified(imageSha), null);
    const [v] = await pg`SELECT vol_format FROM volumes WHERE id = ${volId}`;
    expect([state, v.vol_format]).toEqual([state, 1]);
    // Parked again (the sandbox stopped): asking again flips on the answer already given.
    await pg`UPDATE volume_mounts SET state = 'parked' WHERE volume_id = ${volId}`;
    expect(await startConversion(await volOf(volId))).toMatchObject({ ok: true, state: 'flipped' });
  }
});

dbTest('an aborted conversion leaves the volume format 1: a running one finishes counted and flips nothing, a queued one ends at once', async () => {
  const { startConversion, abortConversion } = await import('./convert');
  const { currentLoad } = await import('./convertBulk');
  await capable();
  const { volId, imageSha } = await makeVolume();
  const a = await startConversion(await volOf(volId));
  const [cmd] = await convertCommands(volId);
  await pg`UPDATE host_commands SET status = 'in_progress', picked_at = now() WHERE id = ${cmd.id}`;
  const before = await currentLoad();
  expect(await abortConversion(volId)).toEqual({ cancelled: 1, volFormat: 1 });
  // The host cannot be stopped mid-run: its command stays open and counted, and no second one starts.
  expect((await currentLoad()).perHost[hostId]).toBe(before.perHost[hostId]);
  expect(await startConversion(await volOf(volId))).toMatchObject({ ok: false, refusal: { code: 'conversion_aborting' } });
  // It answers verified: the answer lands and flips nothing, now or when asked again.
  const { Hono } = await import('hono');
  const { hostsRoute } = await import('../api/hosts');
  const app = new Hono<{ Variables: { auth: any } }>();
  app.use('*', async (c, next) => { c.set('auth', { role: 'host', hostId, apiKeyId: 'key_test', orgId: 'org_admin' }); await next(); });
  app.route('/h', hostsRoute);
  const res = await app.request(`/h/${hostId}/commands/complete`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ commandId: cmd.id, status: 'done', result: verified(imageSha) }),
  });
  expect(res.status).toBe(200);
  const [v] = await pg`SELECT vol_format FROM volumes WHERE id = ${volId}`;
  expect(v.vol_format).toBe(1);
  void a;
  // Asked again after it ended: a fresh conversion, not a flip on the aborted answer.
  expect(await startConversion(await volOf(volId))).toMatchObject({ ok: true, state: 'queued' });
  // A queued one no host has picked ends at once.
  expect(await abortConversion(volId)).toEqual({ cancelled: 1, volFormat: 1 });
  const cmds = await convertCommands(volId);
  expect(cmds.map((c: any) => c.status)).toEqual(['done', 'failed']);
  const [v2] = await pg`SELECT vol_format FROM volumes WHERE id = ${volId}`;
  expect(v2.vol_format).toBe(1);
});

dbTest('a lost row whose sandbox still runs is a writer: its host may come back serving it, so the flip waits', async () => {
  const { startConversion, onConvertCommandComplete } = await import('./convert');
  const { HOST_LOST_ERROR } = await import('./mounts');
  await capable();
  const { volId, headId, imageSha } = await makeVolume();
  // Lost under a stopped sandbox: no writer, the volume converts.
  await mountRow(volId, headId, 'lost', 'stopped');
  expect(await startConversion(await volOf(volId))).toMatchObject({ ok: true, state: 'queued' });
  // Lost (host stopped answering) under a running sandbox: a writer.
  const sbx = await makeSandbox(pg, { orgId, templateId, hostId }, { state: 'running' });
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state, error)
           VALUES (${`vm_cv_${Math.random().toString(36).slice(2, 10)}`}, ${volId}, ${orgId}, ${sbx}, ${hostId}, '/data2', 1, ${headId}, ${headId}, 'lost', ${HOST_LOST_ERROR})`;
  const [cmd] = await convertCommands(volId);
  await pg`UPDATE host_commands SET status = 'done', finished_at = now(), result = ${pg.json(verified(imageSha))} WHERE id = ${cmd.id}`;
  await onConvertCommandComplete({ id: cmd.id, hostId, payload: cmd.payload }, 'done', verified(imageSha), null);
  const [v] = await pg`SELECT vol_format FROM volumes WHERE id = ${volId}`;
  expect(v.vol_format).toBe(1);
  expect(await startConversion(await volOf(volId))).toMatchObject({ ok: false, refusal: { code: 'volume_mounted' } });
  // The sandbox stops: the verified answer flips it.
  await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${sbx}`;
  expect(await startConversion(await volOf(volId))).toMatchObject({ ok: true, state: 'flipped' });
});
// A volume a running sandbox writes to: its head moves every few seconds, so
// the flip takes the verified commit anyway and moves the writer live.
async function liveMount(volId: string, headId: string, o: { mountPath?: string; state?: string; exclusive?: boolean } = {}): Promise<string> {
  const sbx = await makeSandbox(pg, { orgId, templateId, hostId }, { state: 'running' });
  const id = `vm_cv_${Math.random().toString(36).slice(2, 10)}`;
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state, exclusive)
           VALUES (${id}, ${volId}, ${orgId}, ${sbx}, ${hostId}, ${o.mountPath ?? '/data'}, 3, ${headId}, ${headId}, ${o.state ?? 'mounted'}, ${o.exclusive ?? false})`;
  return id;
}

async function liveCapable(v = 2) {
  await pg`UPDATE hosts SET state = 'ready', vol_v = 14, vol_config_fingerprint = ${FP}, last_heartbeat = now(),
           metadata = ${pg.json({ volChunkV: 2, volConvertV: v })} WHERE id = ${hostId}`;
}

async function moveHead(volId: string): Promise<string> {
  const id = newCommitId();
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${id}, ${volId}, ${orgId}, 2, true, 'fast', 'mount', ${sha('9')}, ${sha('e')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${id}, commit_seq = 2, durable_seq = 1 WHERE id = ${volId}`;
  return id;
}

dbTest('a live writer: converted while it writes, flipped behind its moving head, and sent volume.format in the flip', async () => {
  const { startConversion, onConvertCommandComplete, liveWriterMoves, moveLiveWriters } = await import('./convert');
  await liveCapable();
  const { volId, headId, imageSha } = await makeVolume();
  const mountId = await liveMount(volId, headId);
  expect(await startConversion(await volOf(volId))).toMatchObject({ ok: true, state: 'queued', commitId: headId });
  const [cmd] = await convertCommands(volId);
  await moveHead(volId); // the writer committed meanwhile, and that commit is not durable yet
  await onConvertCommandComplete({ id: cmd.id, hostId, payload: cmd.payload }, 'done', verified(imageSha), null);
  const [v] = await pg`SELECT vol_format FROM volumes WHERE id = ${volId}`;
  expect(v.vol_format).toBe(2);
  const moves = await pg`SELECT host_id, payload FROM host_commands WHERE op = 'volume.format' AND payload->>'volumeId' = ${volId}`;
  expect(moves).toHaveLength(1);
  expect(moves[0]).toMatchObject({ host_id: hostId, payload: { volumeId: volId, mountId, generation: 3, format: 2 } });
  expect(await liveWriterMoves(volId)).toMatchObject({ live: 1, moved: 0, pending: 1, failed: 0 });
  // Moved at its generation; a start racing the flip opens generation 4 still
  // format 1: not moved until it is sent again, and the send skips nothing else.
  await pg`UPDATE host_commands SET status = 'done', finished_at = now() WHERE op = 'volume.format' AND payload->>'volumeId' = ${volId}`;
  expect(await liveWriterMoves(volId)).toMatchObject({ live: 1, moved: 1 });
  expect(await moveLiveWriters(volId)).toHaveLength(0);
  await pg`UPDATE volume_mounts SET generation = 4 WHERE id = ${mountId}`;
  expect(await liveWriterMoves(volId)).toMatchObject({ live: 1, moved: 0, pending: 0 });
  expect(await moveLiveWriters(volId)).toEqual([hostId]);
  expect(await liveWriterMoves(volId)).toMatchObject({ live: 1, moved: 0, pending: 1 });
  // No further round: the flip did not need the head.
  expect(await convertCommands(volId)).toHaveLength(1);
});

dbTest('a holder the flip cannot move keeps the volume format 1', async () => {
  const { startConversion } = await import('./convert');
  // A host without volume.format.
  await liveCapable(1);
  const a = await makeVolume();
  await liveMount(a.volId, a.headId);
  expect(await startConversion(await volOf(a.volId))).toMatchObject({ ok: false, refusal: { code: 'volume_mounted' } });
  await liveCapable();
  // A lost row of a running sandbox beside the live writer; an exclusive mount; a root disk mount.
  const b = await makeVolume();
  await liveMount(b.volId, b.headId);
  await liveMount(b.volId, b.headId, { state: 'lost' });
  const c = await makeVolume();
  await liveMount(c.volId, c.headId, { exclusive: true });
  const d = await makeVolume({ mountPath: '/' });
  await liveMount(d.volId, d.headId, { mountPath: '/' });
  for (const x of [b, c]) expect(await startConversion(await volOf(x.volId))).toMatchObject({ ok: false, refusal: { code: 'volume_mounted' } });
  expect(await startConversion(await volOf(d.volId), { allowRoot: true })).toMatchObject({ ok: false, refusal: { code: 'volume_mounted' } });
});

dbTest('a holder that arrives during the conversion blocks the live flip', async () => {
  const { startConversion, onConvertCommandComplete } = await import('./convert');
  await liveCapable();
  const { volId, headId, imageSha } = await makeVolume();
  await liveMount(volId, headId);
  await startConversion(await volOf(volId));
  const [cmd] = await convertCommands(volId);
  await moveHead(volId);
  await liveMount(volId, headId, { state: 'pending' });
  await onConvertCommandComplete({ id: cmd.id, hostId, payload: cmd.payload }, 'done', verified(imageSha), null);
  const [v] = await pg`SELECT vol_format FROM volumes WHERE id = ${volId}`;
  expect(v.vol_format).toBe(1);
  expect(await pg`SELECT 1 FROM host_commands WHERE op = 'volume.format' AND payload->>'volumeId' = ${volId}`).toHaveLength(0);
});

dbTest('finish converts a flipped volume\'s head and flips nothing; it is refused before the flip', async () => {
  const { finishConversion, onConvertCommandComplete } = await import('./convert');
  await liveCapable();
  const before = await makeVolume();
  expect(await finishConversion(await volOf(before.volId))).toMatchObject({ ok: false, refusal: { code: 'not_flipped' } });
  const { volId, headId, imageSha } = await makeVolume({ format: 2 });
  await liveMount(volId, headId);
  const out = await finishConversion(await volOf(volId));
  expect(out).toMatchObject({ ok: true, state: 'queued', commitId: headId });
  const [cmd] = await convertCommands(volId);
  expect(cmd.payload).toMatchObject({ finish: true, commit: { commitId: headId } });
  await moveHead(volId);
  await onConvertCommandComplete({ id: cmd.id, hostId, payload: cmd.payload }, 'done', verified(imageSha), null);
  // A head that moved meanwhile starts no round: the writer writes format 2.
  expect(await convertCommands(volId)).toHaveLength(1);
  const [v] = await pg`SELECT vol_format FROM volumes WHERE id = ${volId}`;
  expect(v.vol_format).toBe(2);
});

dbTest('a verified conversion whose flip never happened is flipped by asking again, past a head the live writer moved', async () => {
  const { startConversion, onConvertCommandComplete } = await import('./convert');
  await liveCapable();
  const { volId, headId, imageSha } = await makeVolume();
  await startConversion(await volOf(volId));
  const [cmd] = await convertCommands(volId);
  // The answer lands while a holder the flip cannot move is there (a start
  // between states), so it does not flip; the next round is refused too.
  const pendingId = await liveMount(volId, headId, { state: 'pending' });
  await moveHead(volId);
  await pg`UPDATE host_commands SET status = 'done', result = ${pg.json(verified(imageSha))}, finished_at = now() WHERE id = ${cmd.id}`;
  await onConvertCommandComplete({ id: cmd.id, hostId, payload: cmd.payload }, 'done', verified(imageSha), null);
  expect((await pg`SELECT vol_format FROM volumes WHERE id = ${volId}`)[0].vol_format).toBe(1);
  // It becomes the live writer; asking again flips on the verified commit.
  await pg`UPDATE volume_mounts SET state = 'mounted' WHERE id = ${pendingId}`;
  expect(await startConversion(await volOf(volId))).toMatchObject({ ok: true, state: 'flipped', commitId: headId });
  expect(await pg`SELECT 1 FROM host_commands WHERE op = 'volume.format' AND payload->>'mountId' = ${pendingId}`).toHaveLength(1);
});

dbTest('a live conversion left half way is found again until its writer moved and its finish verified', async () => {
  const { startConversion, onConvertCommandComplete, finishConversion } = await import('./convert');
  const { liveConversionsOwed } = await import('./convertLive');
  await liveCapable();
  const { volId, headId, imageSha } = await makeVolume();
  await liveMount(volId, headId);
  await startConversion(await volOf(volId));
  const [cmd] = await convertCommands(volId);
  await pg`UPDATE host_commands SET status = 'done', result = ${pg.json(verified(imageSha))}, finished_at = now() WHERE id = ${cmd.id}`;
  await onConvertCommandComplete({ id: cmd.id, hostId, payload: cmd.payload }, 'done', verified(imageSha), null);
  const owed = async () => (await liveConversionsOwed([orgId])).find((o) => o.id === volId);
  expect(await owed()).toMatchObject({ unmoved: 1, finished: false });
  await pg`UPDATE host_commands SET status = 'done', finished_at = now() WHERE op = 'volume.format' AND payload->>'volumeId' = ${volId}`;
  expect(await owed()).toMatchObject({ unmoved: 0, finished: false });
  const f = await finishConversion(await volOf(volId));
  expect(f).toMatchObject({ ok: true });
  const fin = (await convertCommands(volId)).at(-1)!;
  expect(fin.payload).toMatchObject({ finish: true, skipStored: true });
  await pg`UPDATE host_commands SET status = 'done', result = ${pg.json(verified(imageSha))}, finished_at = now() WHERE id = ${fin.id}`;
  expect(await owed()).toBeUndefined();
});

dbTest('a flip with no live writer owes no finish', async () => {
  const { startConversion, onConvertCommandComplete } = await import('./convert');
  const { liveConversionsOwed } = await import('./convertLive');
  const { volId, imageSha } = await makeVolume();
  await startConversion(await volOf(volId));
  const [cmd] = await convertCommands(volId);
  await pg`UPDATE host_commands SET status = 'done', result = ${pg.json(verified(imageSha))}, finished_at = now() WHERE id = ${cmd.id}`;
  await onConvertCommandComplete({ id: cmd.id, hostId, payload: cmd.payload }, 'done', verified(imageSha), null);
  expect((await pg`SELECT vol_format FROM volumes WHERE id = ${volId}`)[0].vol_format).toBe(2);
  expect((await liveConversionsOwed([orgId])).find((o) => o.id === volId)).toBeUndefined();
});

dbTest('live writer + parked rows + a lost row of a running sandbox: the lost row blocks; once it is gone the flip moves only the live writer', async () => {
  const { startConversion, onConvertCommandComplete } = await import('./convert');
  const { listLiveCandidates } = await import('./convertLive');
  await liveCapable();
  const { volId, headId, imageSha } = await makeVolume();
  const live = await liveMount(volId, headId);
  for (let i = 0; i < 5; i++) await liveMount(volId, headId, { state: 'parked' });
  const lost = await liveMount(volId, headId, { state: 'lost' });
  const candidate = async () => (await listLiveCandidates([orgId])).find((v) => v.id === volId);
  expect(Number((await candidate())?.blocking)).toBe(1);
  expect(await startConversion(await volOf(volId))).toMatchObject({ ok: false, refusal: { code: 'volume_mounted' } });
  // The host-lost row is settled (its sandbox stopped): parked rows never hold the volume.
  await pg`UPDATE volume_mounts SET state = 'parked' WHERE id = ${lost}`;
  expect(Number((await candidate())?.blocking)).toBe(0);
  expect(await startConversion(await volOf(volId))).toMatchObject({ ok: true, state: 'queued' });
  const [cmd] = await convertCommands(volId);
  await moveHead(volId);
  await onConvertCommandComplete({ id: cmd.id, hostId, payload: cmd.payload }, 'done', verified(imageSha), null);
  expect((await pg`SELECT vol_format FROM volumes WHERE id = ${volId}`)[0].vol_format).toBe(2);
  const moves = await pg`SELECT payload FROM host_commands WHERE op = 'volume.format' AND payload->>'volumeId' = ${volId}`;
  expect(moves.map((m: any) => m.payload.mountId)).toEqual([live]);
});

async function rootCapable() {
  await pg`UPDATE hosts SET state = 'ready', vol_v = 14, vol_config_fingerprint = ${FP}, last_heartbeat = now(),
           metadata = ${pg.json({ volChunkV: 2, volConvertV: 3 })} WHERE id = ${hostId}`;
}
async function stoppedRoot(volId: string, headId: string, state: 'parked' | 'mounted' = 'parked') {
  const sbx = await makeSandbox(pg, { orgId, templateId, hostId }, { state: state === 'parked' ? 'starting' : 'running' });
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state)
           VALUES (${`vm_e14_${Math.random().toString(36).slice(2, 10)}`}, ${volId}, ${orgId}, ${sbx}, ${hostId}, '/', 1, ${headId}, ${headId}, ${state})`;
  return sbx;
}
const answerConvert = async (volId: string, r: (cmd: any) => { status: string; result?: any; error?: string }) => {
  const { onConvertCommandComplete } = await import('./convert');
  for (let i = 0; i < 400; i++) {
    const [c] = await pg`SELECT id, payload FROM host_commands WHERE op = 'volume.gateway.convert' AND payload->>'volumeId' = ${volId} AND status IN ('pending', 'in_progress') ORDER BY created_at DESC LIMIT 1`;
    if (c) {
      const a = r(c);
      await pg`UPDATE host_commands SET status = ${a.status}, result = ${pg.json(a.result ?? {})}, error_message = ${a.error ?? null}, finished_at = now() WHERE id = ${c.id}`;
      await onConvertCommandComplete({ id: c.id, hostId, payload: c.payload }, a.status, a.result ?? null, a.error ?? null);
      return;
    }
    await new Promise((s) => setTimeout(s, 25));
  }
  throw new Error('no conversion command appeared');
};
async function finishedPass(volId: string, commit: { commitId: string; imageSha: string }, ok = true) {
  const id = `cmd_e14_${Math.random().toString(36).slice(2, 12)}`;
  await pg`INSERT INTO host_commands (id, host_id, op, payload, status, result, finished_at)
           VALUES (${id}, ${hostId}, 'volume.gateway.convert', ${pg.json({ orgId, volumeId: volId, noFlip: true, commit: { commitId: commit.commitId, imageSha: commit.imageSha, indexSha: sha('e'), sizeBytes: 1073741824 } })},
                   'done', ${pg.json(verified(commit.imageSha, ok ? {} : { verified: false }))}, now())`;
}
const metaOf = async (sbx: string) => (await pg`SELECT metadata FROM sandboxes WHERE id = ${sbx}`)[0].metadata ?? {};

dbTest('a no-flip pass runs under a live root writer, stays format 1 and leaves the hint; the auto-flip does not take it', async () => {
  const { startConversion, onConvertCommandComplete, preconvertRoot, ROOT_PRECONVERT_KEY } = await import('./convert');
  await rootCapable();
  const { volId, headId, imageSha } = await makeVolume({ mountPath: '/', durable: false });
  await pg`UPDATE volumes SET durable_seq = 1, commit_seq = 2 WHERE id = ${volId}`; // the writer is one commit ahead of object storage
  const sbx = await stoppedRoot(volId, headId, 'mounted');
  expect(await startConversion(await volOf(volId), { allowRoot: true })).toMatchObject({ ok: false, refusal: { code: 'volume_mounted' } });
  const out = await preconvertRoot(await volOf(volId));
  expect(out).toMatchObject({ ok: true, state: 'queued', commitId: headId });
  const [c] = await convertCommands(volId);
  expect(c.payload).toMatchObject({ noFlip: true, allowRoot: true, commit: { commitId: headId } });
  await pg`UPDATE host_commands SET status = 'done', result = ${pg.json(verified(imageSha))}, finished_at = now() WHERE id = ${c.id}`;
  await onConvertCommandComplete({ id: c.id, hostId, payload: c.payload }, 'done', verified(imageSha), null);
  expect((await pg`SELECT vol_format FROM volumes WHERE id = ${volId}`)[0].vol_format).toBe(1);
  expect((await metaOf(sbx))[ROOT_PRECONVERT_KEY]).toMatchObject({ volumeId: volId, commitId: headId });
  // Not a conversion the flip may take: asking without no-flip converts, flips nothing here.
  await pg`UPDATE volume_mounts SET state = 'parked' WHERE sandbox_id = ${sbx}`;
  await pg`UPDATE volumes SET durable_seq = commit_seq WHERE id = ${volId}`;
  const again = await startConversion(await volOf(volId), { allowRoot: true });
  expect(again).toMatchObject({ ok: true, state: 'queued' });
  expect((await pg`SELECT vol_format FROM volumes WHERE id = ${volId}`)[0].vol_format).toBe(1);
});

dbTest('the second pass converts against the last verified commit; a failed one is no base', async () => {
  const { preconvertRoot } = await import('./convert');
  await rootCapable();
  const { volId, headId, imageSha } = await makeVolume({ mountPath: '/' });
  await finishedPass(volId, { commitId: 'vc_bad', imageSha: sha('1') }, false);
  await preconvertRoot(await volOf(volId));
  const [first] = await convertCommands(volId).then((c) => c.filter((x: any) => x.status === 'pending'));
  expect(first.payload.base).toBeUndefined();
  await pg`UPDATE host_commands SET status = 'failed', finished_at = now() WHERE id = ${first.id}`;
  await finishedPass(volId, { commitId: headId, imageSha });
  await preconvertRoot(await volOf(volId));
  const second = (await convertCommands(volId)).find((x: any) => x.status === 'pending')!;
  expect(second.payload.base).toMatchObject({ commitId: headId, imageSha });
});

dbTest('a held start converts the delta, flips and clears the hint', async () => {
  const { convertRootAtStart, ROOT_PRECONVERT_KEY } = await import('./convert');
  await rootCapable();
  const { volId, headId, imageSha } = await makeVolume({ mountPath: '/' });
  const sbx = await stoppedRoot(volId, headId);
  await finishedPass(volId, { commitId: headId, imageSha });
  await pg`UPDATE sandboxes SET lifecycle_claimed_at = now() - interval '30 seconds', metadata = ${pg.json({ [ROOT_PRECONVERT_KEY]: { volumeId: volId } })} WHERE id = ${sbx}`;
  const answered = answerConvert(volId, (c) => { expect(c.payload).toMatchObject({ atStart: true, base: { commitId: headId }, maxDeltaBlocks: 1536 }); return { status: 'done', result: verified(imageSha) }; });
  const out = await convertRootAtStart(sbx, orgId, volId);
  await answered;
  expect(out).toBe('flipped');
  expect((await pg`SELECT vol_format FROM volumes WHERE id = ${volId}`)[0].vol_format).toBe(2);
  const [row] = await pg`SELECT metadata, lifecycle_claimed_at > now() - interval '5 seconds' AS fresh FROM sandboxes WHERE id = ${sbx}`;
  expect(row.metadata?.[ROOT_PRECONVERT_KEY]).toBeUndefined();
  expect(row.fresh).toBe(true);
});

dbTest('a start whose delta fails, is too large or runs out of time goes on with format 1', async () => {
  const { convertRootAtStart, ROOT_PRECONVERT_KEY } = await import('./convert');
  await rootCapable();
  const setup = async () => {
    const v = await makeVolume({ mountPath: '/' });
    const sbx = await stoppedRoot(v.volId, v.headId);
    await finishedPass(v.volId, { commitId: v.headId, imageSha: v.imageSha });
    await pg`UPDATE sandboxes SET metadata = ${pg.json({ [ROOT_PRECONVERT_KEY]: { volumeId: v.volId } })} WHERE id = ${sbx}`;
    return { ...v, sbx };
  };
  const fmt = async (v: string) => (await pg`SELECT vol_format FROM volumes WHERE id = ${v}`)[0].vol_format;
  // Too large.
  const a = await setup();
  const big = answerConvert(a.volId, () => ({ status: 'failed', error: 'delta_too_large: delta of 3000 blocks' }));
  expect(await convertRootAtStart(a.sbx, orgId, a.volId)).toBe('too_large');
  await big;
  expect(await fmt(a.volId)).toBe(1);
  expect((await metaOf(a.sbx))[ROOT_PRECONVERT_KEY]).toBeUndefined();
  // Host answers nothing: the bound ends the hold, and the conversion is aborted, flipping nothing later.
  const b = await setup();
  const t0 = Date.now();
  expect(await convertRootAtStart(b.sbx, orgId, b.volId, 1200)).toBe('timeout');
  expect(Date.now() - t0).toBeLessThan(4000);
  const [cmd] = (await convertCommands(b.volId)).filter((c: any) => c.payload.atStart);
  expect(cmd.payload.aborted).toBe(true);
  const { onConvertCommandComplete } = await import('./convert');
  await onConvertCommandComplete({ id: cmd.id, hostId, payload: cmd.payload }, 'done', verified(b.imageSha), null);
  expect(await fmt(b.volId)).toBe(1);
  // A pass still running at the hold: aborted, no second conversion started.
  const c = await setup();
  await pg`INSERT INTO host_commands (id, host_id, op, payload, status) VALUES (${`cmd_e14_${Math.random().toString(36).slice(2, 10)}`}, ${hostId}, 'volume.gateway.convert', ${pg.json({ orgId, volumeId: c.volId, noFlip: true, base: { commitId: c.headId, imageSha: c.imageSha }, commit: { commitId: c.headId, imageSha: c.imageSha } })}, 'in_progress')`;
  expect(await convertRootAtStart(c.sbx, orgId, c.volId, 400)).toBe('pass_running');
  const open = (await convertCommands(c.volId)).filter((x: any) => ['pending', 'in_progress'].includes(x.status));
  expect(open.map((x: any) => x.payload.aborted)).toEqual([true]);
  expect(await fmt(c.volId)).toBe(1);
  // A root mount still held by the last session (the stop's close not reported): the hold ends unsettled and converts nothing.
  const held = await makeVolume({ mountPath: '/' });
  const sh = await stoppedRoot(held.volId, held.headId, 'mounted');
  await pg`UPDATE sandboxes SET state = 'starting' WHERE id = ${sh}`;
  await finishedPass(held.volId, { commitId: held.headId, imageSha: held.imageSha });
  expect(await convertRootAtStart(sh, orgId, held.volId, 300)).toBe('not_settled');
  expect((await convertCommands(held.volId)).filter((x: any) => x.status === 'pending')).toHaveLength(0);
  // A start that finds no verified pass holds nothing and starts no conversion.
  const d = await makeVolume({ mountPath: '/' });
  const sd = await stoppedRoot(d.volId, d.headId);
  expect(await convertRootAtStart(sd, orgId, d.volId)).toBe('no_base');
  expect(await convertCommands(d.volId)).toHaveLength(0);
});

dbTest('a newer base-less pass that was not accepted retires the base; an accepted one replaces it', async () => {
  const { preconvertedBase, passAccepted } = await import('./convert');
  await rootCapable();
  const { volId, headId, imageSha } = await makeVolume({ mountPath: '/' });
  await finishedPass(volId, { commitId: headId, imageSha });
  expect(await preconvertedBase(volId)).toMatchObject({ commitId: headId });
  const pass = async (status: string, extra: Record<string, unknown> = {}, result: any = {}) => {
    const id = `cmd_e14_${Math.random().toString(36).slice(2, 12)}`;
    await pg`INSERT INTO host_commands (id, host_id, op, payload, status, result, finished_at, created_at)
             VALUES (${id}, ${hostId}, 'volume.gateway.convert', ${pg.json({ orgId, volumeId: volId, noFlip: true, commit: { commitId: 'vc_new', imageSha: sha('f') }, ...extra })}, ${status}, ${pg.json(result)}, now(), now() + interval '1 second')`;
    return id;
  };
  // A delta that failed rewrote only blocks the base does not name: the base stands.
  const delta = await pass('failed', { base: { commitId: headId, imageSha } });
  expect(await preconvertedBase(volId)).toMatchObject({ commitId: headId });
  await pg`DELETE FROM host_commands WHERE id = ${delta}`;
  // A full pass that failed, was aborted or is still running did rewrite them.
  for (const c of [['failed', {}, {}], ['done', { aborted: true }, verified(sha('f'))], ['in_progress', {}, {}]] as const) {
    const id = await pass(c[0], c[1], c[2]);
    expect(await preconvertedBase(volId)).toBeNull();
    await pg`DELETE FROM host_commands WHERE id = ${id}`;
  }
  // An accepted full pass is the newer answer.
  await pass('done', {}, verified(sha('f')));
  expect(await preconvertedBase(volId)).toMatchObject({ commitId: 'vc_new' });
  expect(passAccepted({ status: 'done', result: { verified: true }, aborted: true })).toBe(false);
  expect(passAccepted({ status: 'done', result: { verified: true }, aborted: false })).toBe(true);
});

dbTest('a hint on a sandbox that does not mount that volume at / aborts nothing, and a held wait keeps inside the request', async () => {
  const { convertRootAtStart, heldWaitMs, ROOT_PRECONVERT_KEY } = await import('./convert');
  await rootCapable();
  const data = await makeVolume();
  const mine = await makeVolume({ mountPath: '/' });
  const sbx = await stoppedRoot(mine.volId, mine.headId);
  const running = `cmd_e14_${Math.random().toString(36).slice(2, 10)}`;
  await pg`INSERT INTO host_commands (id, host_id, op, payload, status) VALUES (${running}, ${hostId}, 'volume.gateway.convert', ${pg.json({ orgId, volumeId: data.volId, commit: { commitId: data.headId, imageSha: data.imageSha } })}, 'in_progress')`;
  await pg`UPDATE sandboxes SET metadata = ${pg.json({ [ROOT_PRECONVERT_KEY]: { volumeId: data.volId } })} WHERE id = ${sbx}`;
  expect(await convertRootAtStart(sbx, orgId, data.volId)).toBe('not_root');
  const [c] = await pg`SELECT payload FROM host_commands WHERE id = ${running}`;
  expect(c.payload.aborted).toBeUndefined();
  expect((await metaOf(sbx))[ROOT_PRECONVERT_KEY]).toBeUndefined();
  expect(heldWaitMs(1000, 1000 + 50_000)).toBe(5000);
  expect(heldWaitMs(1000, 1000 + 70_000)).toBe(0);
  const { stripReservedMetadata } = await import('../api/sandboxes');
  expect(stripReservedMetadata({ [ROOT_PRECONVERT_KEY]: 1, rootPreconvertMisses: 2, a: 1 })).toEqual({ a: 1 });
});

dbTest('holds that keep missing stop being asked for after three, until a new run', async () => {
  const { convertRootAtStart, onConvertCommandComplete, PRECONVERT_MAX_MISSES, ROOT_PRECONVERT_KEY, ROOT_PRECONVERT_MISSES_KEY } = await import('./convert');
  await rootCapable();
  const { volId, headId, imageSha } = await makeVolume({ mountPath: '/' });
  const sbx = await stoppedRoot(volId, headId, 'mounted');
  await finishedPass(volId, { commitId: headId, imageSha });
  await pg`UPDATE sandboxes SET state = 'starting', metadata = ${pg.json({ [ROOT_PRECONVERT_KEY]: { volumeId: volId }, [ROOT_PRECONVERT_MISSES_KEY]: PRECONVERT_MAX_MISSES - 1 })} WHERE id = ${sbx}`;
  // The mount never settles, and the hold spends real time: its third miss.
  await pg`UPDATE sandboxes SET lifecycle_claimed_at = now() WHERE id = ${sbx}`;
  expect(await convertRootAtStart(sbx, orgId, volId, 5200)).toBe('not_settled');
  expect((await metaOf(sbx))[ROOT_PRECONVERT_MISSES_KEY]).toBe(PRECONVERT_MAX_MISSES);
  // The next verified pass writes no hint.
  const id = `cmd_e14_${Math.random().toString(36).slice(2, 12)}`;
  const payload = { orgId, volumeId: volId, noFlip: true, commit: { commitId: headId, imageSha, indexSha: sha('e'), sizeBytes: 1073741824 } };
  await pg`INSERT INTO host_commands (id, host_id, op, payload, status, result, finished_at) VALUES (${id}, ${hostId}, 'volume.gateway.convert', ${pg.json(payload)}, 'done', ${pg.json(verified(imageSha))}, now())`;
  await onConvertCommandComplete({ id, hostId, payload }, 'done', verified(imageSha), null);
  expect((await metaOf(sbx))[ROOT_PRECONVERT_KEY]).toBeUndefined();
}, 20_000);

dbTest('the reconciler pass does not wait on a restart whose start may hold', async () => {
  const { advanceRestarts } = await import('../boxRestart');
  const { ROOT_PRECONVERT_KEY } = await import('./convert');
  await rootCapable();
  const a = await makeSandbox(pg, { orgId, templateId, hostId }, { state: 'stopped' });
  const b = await makeSandbox(pg, { orgId, templateId, hostId }, { state: 'stopped' });
  await pg`UPDATE sandboxes SET metadata = ${pg.json({ restart: { phase: 'starting' }, [ROOT_PRECONVERT_KEY]: { volumeId: 'vol_x' } })} WHERE id = ${a}`;
  await pg`UPDATE sandboxes SET metadata = ${pg.json({ restart: { phase: 'starting' } })} WHERE id = ${b}`;
  const { sql } = await import('drizzle-orm');
  const seen: string[] = []; let release = () => {};
  const never = new Promise<null>((r) => { release = () => r(null); });
  const pass = advanceRestarts(sql`s.id IN (${a}, ${b})`, (async (id: string) => { seen.push(id); return id === a ? never : null; }) as any);
  await Promise.race([pass, new Promise((_, no) => setTimeout(() => no(new Error('the pass waited on the held box')), 3000))]);
  expect(seen.sort()).toEqual([a, b].sort());
  release();
  await pg`DELETE FROM sandboxes WHERE id IN (${a}, ${b})`;
});
