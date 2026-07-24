// reconcileStuckArchive must TERMINALIZE a sandbox whose archive fails because its
// on-disk source is GONE ("tar: Cannot stat: No such file") — instead of returning
// it to 'stopped', where auto-archive/disk-pressure immediately re-archive the same
// idle box and it fails forever. A real kortix box looped this way for 10 days
// (2026-07-24). A TRANSIENT archive failure (S3 flake) must still go back to 'stopped'
// (data intact, retry later). Real Postgres; owns its fixtures; cleaned after.

import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox } from './test/factories';
import { reconcileStuckArchive } from './reconciler';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '', TPL = '', SBX = '';

const row = async () => (await pg!`SELECT state, deleted_at, error_message FROM sandboxes WHERE id = ${SBX}`)[0] as any;

// Put SBX in 'archiving' with a single latest sandbox.archive command of the given
// status/error. archive_s3_key controls the success path's "did the key land" guard.
const setup = async (o: { status: string; err?: string | null; s3key?: string | null }) => {
  await pg!`DELETE FROM host_commands WHERE sandbox_id = ${SBX}`;
  await pg!`UPDATE sandboxes SET state = 'archiving', deleted_at = NULL, error_message = NULL,
            archive_s3_key = ${o.s3key ?? null} WHERE id = ${SBX}`;
  await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, error_message, created_at, finished_at, max_attempts)
            VALUES (${'cmd_arch_' + Math.random().toString(36).slice(2)}, ${HOST}, ${SBX}, 'sandbox.archive',
                    '{}'::jsonb, ${o.status}, ${o.err ?? null}, now(), now(), 3)`;
};

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready' });
  TPL = await makeTemplate(pg);
  SBX = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'archiving' });
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE sandbox_id = ${SBX}`;
  await pg`DELETE FROM sandboxes WHERE id = ${SBX}`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await pg`DELETE FROM audit_events WHERE org_id = ${ORG}`;
  await pg`DELETE FROM bauth_organization WHERE id = ${ORG}`;
  await pg.end();
});

dbTest('source-gone archive (Cannot stat) → TERMINALIZED (deleted_at set), NOT stopped', async () => {
  await setup({ status: 'failed', err: 'archive tar: exit status 2: tar: sbx: Cannot stat: No such file or directory' });
  await reconcileStuckArchive();
  const r = await row();
  expect(r.deleted_at).not.toBeNull();          // terminalized → drift handler will finalize to 'deleted'
  expect(r.state).toBe('failed-start');
  expect(String(r.error_message)).toContain('no longer exist');
});

dbTest('transient archive failure (S3 flake, no "cannot stat") → back to stopped, retryable', async () => {
  await setup({ status: 'failed', err: 'archive upload: s3 PutObject: connection reset by peer' });
  await reconcileStuckArchive();
  const r = await row();
  expect(r.state).toBe('stopped');
  expect(r.deleted_at).toBeNull();              // data intact — must NOT terminalize
});

dbTest('successful archive (done + s3 key) → archived (normal path unaffected)', async () => {
  await setup({ status: 'done', err: null, s3key: 's3://bucket/archive.tar' });
  await reconcileStuckArchive();
  const r = await row();
  expect(r.state).toBe('archived');
  expect(r.deleted_at).toBeNull();
});
