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
                   1, ${opts.durable === false ? 0 : 1}, 'git', ${opts.mountPath ?? null})`;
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
