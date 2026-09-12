// POST /v1/admin/juicefs/operations/:id/resolve — the operator escape hatch
// for a JuiceFS lifecycle operation stuck `uncertain` + `manual_required_at`.
//
// Covers the guard rails (admin-only, operation must actually be manual-
// required, kind must be resolvable) and the `abandon` action end-to-end:
// it is only for a stuck `detach` whose sandbox has already been deleted,
// and it marks the attachment detached on the CP side while superseding the
// stuck operation -- without pretending host residue is verified clean.
//
// `resume` (minting a fresh host-dispatched operation) needs a live JuiceFS
// bootstrap + capable host and is exercised operationally rather than here;
// this file pins the parts reachable without that dependency.

import { expect, afterAll, describe } from 'bun:test';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { cleanupOrg, makeOrg, makeHost, makeTemplate, makeSandbox } from '../test/factories';
import { clusterRoute } from './cluster';
import type { AuthCtx } from '../auth';

const pg = intPg(2);
let seq = 0;
const uniq = (p: string) => `${p}_${process.pid}_${Date.now().toString(36)}_${seq++}`;
const made = { orgs: [] as string[], hosts: [] as string[], tpls: [] as string[], sandboxes: [] as string[] };

async function org(): Promise<string> { const id = await makeOrg(pg); made.orgs.push(id); return id; }
async function host(): Promise<string> { const id = await makeHost(pg, { state: 'ready' }); made.hosts.push(id); return id; }

function call(path: string, opts: { role?: string; body?: unknown } = {}) {
  const app = new Hono();
  app.use('*', async (c: any, next: any) => {
    c.set('auth', { orgId: 'org_admin', apiKeyId: null, role: opts.role ?? 'admin' } as AuthCtx);
    await next();
  });
  app.route('/v1/admin', clusterRoute);
  return app.request(`/v1/admin${path}`, {
    method: 'POST',
    headers: opts.body !== undefined ? { 'content-type': 'application/json' } : {},
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
}

async function juicefsVolume(orgId: string): Promise<string> {
  const volumeId = uniq('vol_resolve');
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, size_gb, state, generation, inode_quota, storage_config_fingerprint)
           VALUES (${volumeId}, ${orgId}, ${volumeId}, 'shared', 'juicefs', 1, 'available', 1, 1000, ${'0'.repeat(64)})`;
  return volumeId;
}

async function juicefsAttachment(volumeId: string, sandboxId: string, hostId: string): Promise<string> {
  const attachmentId = uniq('vatt_resolve');
  await pg`INSERT INTO volume_attachments (id, volume_id, sandbox_id, host_id, mount_path, subpath, mode, driver, state, attach_epoch, created_at, attached_at, updated_at)
           VALUES (${attachmentId}, ${volumeId}, ${sandboxId}, ${hostId}, '/mnt/resolve', '', 'rw', 'juicefs', 'attached', 1, now(), now(), now())`;
  return attachmentId;
}

async function manualDetachOp(orgId: string, volumeId: string, attachmentId: string, hostId: string): Promise<string> {
  const opId = uniq('jfop_resolve');
  await pg`INSERT INTO juicefs_volume_operations (id, org_id, volume_id, attachment_id, host_id, kind, idempotency_key, request_hash, state, manual_required_at)
           VALUES (${opId}, ${orgId}, ${volumeId}, ${attachmentId}, ${hostId}, 'detach', ${uniq('idem')}, ${'a'.repeat(64)}, 'uncertain', now())`;
  return opId;
}

afterAll(async () => {
  if (DB_READY) {
    await pg`DELETE FROM juicefs_volume_operations WHERE org_id = ANY(${made.orgs})`;
    for (const id of made.sandboxes) {
      await pg`DELETE FROM volume_attachments WHERE sandbox_id = ${id}`;
      await pg`DELETE FROM sandboxes WHERE id = ${id}`;
    }
    await pg`DELETE FROM volumes WHERE org_id = ANY(${made.orgs})`;
    for (const id of made.hosts) await pg`DELETE FROM hosts WHERE id = ${id}`;
    for (const id of made.tpls) await pg`DELETE FROM templates WHERE id = ${id}`;
    for (const id of made.orgs) await cleanupOrg(pg, id);
    await pg.end();
  }
});

describe('POST /v1/admin/juicefs/operations/:id/resolve', () => {
  dbTest('non-admin is refused', async () => {
    const response = await call('/juicefs/operations/jfop_missing/resolve', { role: 'org', body: {} });
    expect(response.status).toBe(403);
  });

  dbTest('unknown operation id is 404', async () => {
    const response = await call('/juicefs/operations/jfop_does_not_exist/resolve', { body: {} });
    expect(response.status).toBe(404);
  });

  dbTest('an operation that is not uncertain/manual-required is refused', async () => {
    const orgId = await org();
    const hostId = await host();
    const volumeId = await juicefsVolume(orgId);
    const opId = uniq('jfop_notmanual');
    await pg`INSERT INTO juicefs_volume_operations (id, org_id, volume_id, host_id, kind, idempotency_key, request_hash, state)
             VALUES (${opId}, ${orgId}, ${volumeId}, ${hostId}, 'delete', ${uniq('idem')}, ${'b'.repeat(64)}, 'succeeded')`;
    const response = await call(`/juicefs/operations/${opId}/resolve`, { body: {} });
    expect(response.status).toBe(409);
    const json = await response.json() as any;
    expect(json.code).toBe('juicefs_operation_not_manual');
  });

  dbTest('an unsupported operation kind is refused', async () => {
    const orgId = await org();
    const hostId = await host();
    const volumeId = await juicefsVolume(orgId);
    const opId = uniq('jfop_badkind');
    await pg`INSERT INTO juicefs_volume_operations (id, org_id, volume_id, host_id, kind, idempotency_key, request_hash, state, manual_required_at)
             VALUES (${opId}, ${orgId}, ${volumeId}, ${hostId}, 'attach', ${uniq('idem')}, ${'c'.repeat(64)}, 'uncertain', now())`;
    const response = await call(`/juicefs/operations/${opId}/resolve`, { body: {} });
    expect(response.status).toBe(409);
    const json = await response.json() as any;
    expect(json.code).toBe('juicefs_operation_kind_unsupported');
  });

  dbTest('abandon refuses a detach whose sandbox is still live', async () => {
    const orgId = await org();
    const hostId = await host();
    const tplId = await makeTemplate(pg, { hostId });
    made.tpls.push(tplId);
    const sandboxId = await makeSandbox(pg, { orgId, templateId: tplId, hostId }, { state: 'running' });
    made.sandboxes.push(sandboxId);
    const volumeId = await juicefsVolume(orgId);
    const attachmentId = await juicefsAttachment(volumeId, sandboxId, hostId);
    const opId = await manualDetachOp(orgId, volumeId, attachmentId, hostId);

    const response = await call(`/juicefs/operations/${opId}/resolve`, { body: { action: 'abandon' } });
    expect(response.status).toBe(409);
    const json = await response.json() as any;
    expect(json.code).toBe('juicefs_abandon_sandbox_not_deleted');

    const [row] = await pg`SELECT state, detached_at FROM volume_attachments WHERE id = ${attachmentId}`;
    expect(row.state).toBe('attached');
    expect(row.detached_at).toBeNull();
  });

  dbTest('abandon marks the attachment detached and supersedes the operation once the sandbox is deleted', async () => {
    const orgId = await org();
    const hostId = await host();
    const tplId = await makeTemplate(pg, { hostId });
    made.tpls.push(tplId);
    const sandboxId = await makeSandbox(pg, { orgId, templateId: tplId, hostId }, { state: 'running' });
    made.sandboxes.push(sandboxId);
    await pg`UPDATE sandboxes SET deleted_at = now(), state = 'deleted' WHERE id = ${sandboxId}`;
    const volumeId = await juicefsVolume(orgId);
    const attachmentId = await juicefsAttachment(volumeId, sandboxId, hostId);
    const opId = await manualDetachOp(orgId, volumeId, attachmentId, hostId);

    const response = await call(`/juicefs/operations/${opId}/resolve`, { body: { action: 'abandon' } });
    expect(response.status).toBe(200);
    const json = await response.json() as any;
    expect(json.ok).toBe(true);
    expect(json.action).toBe('abandon');
    expect(typeof json.warning).toBe('string');
    expect(json.operation.state).toBe('cancelled');

    const [attachmentRow] = await pg`SELECT state, detached_at FROM volume_attachments WHERE id = ${attachmentId}`;
    expect(attachmentRow.state).toBe('detached');
    expect(attachmentRow.detached_at).not.toBeNull();

    const [opRow] = await pg`SELECT state, result FROM juicefs_volume_operations WHERE id = ${opId}`;
    expect(opRow.state).toBe('cancelled');
    expect(opRow.result?.resolved_by).toBe('operator_abandon');

    // The volume's own "no live attachments" delete guard is now clear.
    const [live] = await pg`SELECT count(*)::int AS n FROM volume_attachments
                              WHERE volume_id = ${volumeId} AND driver = 'juicefs' AND detached_at IS NULL`;
    expect(live.n).toBe(0);
  });

  dbTest('abandon on a delete/snapshot_delete kind is refused', async () => {
    const orgId = await org();
    const hostId = await host();
    const volumeId = await juicefsVolume(orgId);
    const opId = uniq('jfop_deletekind');
    await pg`INSERT INTO juicefs_volume_operations (id, org_id, volume_id, host_id, kind, idempotency_key, request_hash, state, manual_required_at)
             VALUES (${opId}, ${orgId}, ${volumeId}, ${hostId}, 'delete', ${uniq('idem')}, ${'d'.repeat(64)}, 'uncertain', now())`;
    const response = await call(`/juicefs/operations/${opId}/resolve`, { body: { action: 'abandon' } });
    expect(response.status).toBe(409);
    const json = await response.json() as any;
    expect(json.code).toBe('juicefs_abandon_kind_unsupported');
  });
});
