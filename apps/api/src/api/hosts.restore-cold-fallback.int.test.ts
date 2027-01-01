// A failed stateful-template restore (sandbox.restore_clone) falls back to ONE
// cold sandbox.create of the same sandbox on the same host (restoreColdFallback.ts).
import { expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeHostCommand, makeSandbox, cleanupOrg } from '../test/factories';
import { hostsRoute } from './hosts';
import { RESTORE_FALLBACK_MARK } from '../restoreColdFallback';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
let hostId = '';
let templateId = '';
let currentAuth: any;

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.route('/', hostsRoute);

const UNREACHABLE = 'guest unreachable post-restore: guest vsock /var/platinum/data/vms/sbx/vsock.sock :18047 '
  + 'unreachable after 20s: read unix ->/var/platinum/data/vms/sbx/vsock.sock: EOF';

// Exactly what the host-agent posts for sandbox.restore_clone / sandbox.create.
const complete = (sandboxId: string, commandId: string, status: 'done' | 'failed', errorMessage?: string) => {
  currentAuth = { orgId: 'org_admin', apiKeyId: 'k', role: 'host', hostId, scopes: ['host:*'] };
  return app.request(`/${hostId}/commands/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      commandId, status, errorMessage,
      sandboxStateUpdate: status === 'done'
        ? { sandboxId, state: 'running', internalIp: '10.42.9.9' }
        : { sandboxId, state: 'failed-start', errorMessage },
    }),
  });
};

// The restore_clone row POST /v1/sandboxes enqueues on the warm path.
async function seedRestore() {
  const sandboxId = await makeSandbox(pg!, { orgId, templateId, hostId }, { state: 'provisioning' });
  const commandId = await makeHostCommand(pg!, { hostId, sandboxId }, {
    op: 'sandbox.restore_clone', status: 'in_progress', maxAttempts: 1,
  });
  const payload = {
    sandboxId, templateName: 'snap-stateful-test', cpu: 1, ramMb: 512,
    envVars: { SESSION_TOKEN: 'per-sandbox' }, runtime: 'microvm', orgId,
    coldFallback: {
      diskGb: 2, gpus: 0, vsockCid: 4242, kernelPath: '/k/vmlinux', rootfsPath: '/r/rootfs.ext4',
      templateId, manifestS3Key: 'templates/t/manifest.json', totalSizeBytes: 1024,
    },
  };
  await pg!`UPDATE host_commands SET payload = ${pg!.json(payload)}, picked_at = now(), acked_at = now()
    WHERE id = ${commandId}`;
  return { sandboxId, commandId };
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready', unarchiveRefsV: 1 });
  templateId = await makeTemplate(pg, { state: 'ready' });
  await pg`UPDATE templates SET org_id = ${orgId} WHERE id = ${templateId}`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_events WHERE host_id = ${hostId}`;
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${orgId}`;
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

beforeEach(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${orgId}`;
});

dbTest('a restore_clone the host reports unreachable is re-enqueued as one cold create, which then runs', async () => {
  const { sandboxId, commandId } = await seedRestore();
  const res = await complete(sandboxId, commandId, 'failed', UNREACHABLE);
  expect(await res.json()).toMatchObject({ retry: true, attempts: 1, fallback: 'cold-boot' });

  const cmds = await pg!`SELECT id, op, status, attempts, max_attempts, payload, error_message
    FROM host_commands WHERE sandbox_id = ${sandboxId}` as any[];
  expect(cmds).toHaveLength(1);
  const [cold] = cmds;
  expect(cold.id).not.toBe(commandId);
  expect(cold.op).toBe('sandbox.create');
  expect(cold.status).toBe('pending');
  expect(cold.attempts).toBe(1);
  expect(cold.max_attempts).toBe(1);
  // The cold path's payload: shared fields from the restore, cold-only fields from coldFallback.
  expect(cold.payload).toEqual({
    sandboxId, cpu: 1, ramMb: 512, envVars: { SESSION_TOKEN: 'per-sandbox' }, runtime: 'microvm', orgId,
    diskGb: 2, gpus: 0, vsockCid: 4242, kernelPath: '/k/vmlinux', rootfsPath: '/r/rootfs.ext4',
    templateId, manifestS3Key: 'templates/t/manifest.json', totalSizeBytes: 1024,
  });
  expect(cold.error_message.startsWith(RESTORE_FALLBACK_MARK)).toBe(true);
  expect(cold.error_message).toContain('guest unreachable post-restore');

  const [mid] = await pg!`SELECT state, metadata FROM sandboxes WHERE id = ${sandboxId}` as any[];
  expect(mid.state).toBe('provisioning');
  expect(mid.metadata.restore_fallback).toMatchObject({ from: commandId, to: cold.id });

  const done = await complete(sandboxId, cold.id, 'done');
  expect(((await done.json()) as any).retry).toBeUndefined();
  const [sbx] = await pg!`SELECT state, internal_ip FROM sandboxes WHERE id = ${sandboxId}` as any[];
  expect(sbx.state).toBe('running');
  expect(sbx.internal_ip).toBe('10.42.9.9');
  const [fin] = await pg!`SELECT status FROM host_commands WHERE id = ${cold.id}` as any[];
  expect(fin.status).toBe('done');
});

// jsonb refuses half an emoji: the fallback was undone, at every resend.
dbTest('it falls back also when what is kept of the error ends inside an emoji', async () => {
  const { sandboxId, commandId } = await seedRestore();
  const said = UNREACHABLE.padEnd(299, 'x');
  const res = await complete(sandboxId, commandId, 'failed', `${said}😀 and more`);
  expect(await res.json()).toMatchObject({ retry: true, attempts: 1, fallback: 'cold-boot' });
  const [sbx] = await pg!`SELECT metadata FROM sandboxes WHERE id = ${sandboxId}` as any[];
  expect(sbx.metadata.restore_fallback).toMatchObject({ from: commandId, reason: `${said}\ufffd` });
});

dbTest('a cold boot that also fails is final: failed-start, no second fallback', async () => {
  const { sandboxId, commandId } = await seedRestore();
  await complete(sandboxId, commandId, 'failed', UNREACHABLE);
  const [cold] = await pg!`SELECT id FROM host_commands WHERE sandbox_id = ${sandboxId}` as any[];

  const res = await complete(sandboxId, cold.id, 'failed', 'boot: guest agent never answered');
  expect(((await res.json()) as any).retry).toBeUndefined();
  const cmds = await pg!`SELECT op, status, attempts FROM host_commands WHERE sandbox_id = ${sandboxId}` as any[];
  expect(cmds).toHaveLength(1);
  expect(cmds[0]).toMatchObject({ op: 'sandbox.create', status: 'failed', attempts: 2 });
  const [sbx] = await pg!`SELECT state FROM sandboxes WHERE id = ${sandboxId}` as any[];
  expect(sbx.state).toBe('failed-start');
});

dbTest('a sandbox the user deleted gets no cold-boot fallback', async () => {
  const { sandboxId, commandId } = await seedRestore();
  await pg!`UPDATE sandboxes SET deleted_at = now() WHERE id = ${sandboxId}`;
  const res = await complete(sandboxId, commandId, 'failed', UNREACHABLE);
  expect(((await res.json()) as any).retry).toBeUndefined();
  const cmds = await pg!`SELECT op, status FROM host_commands WHERE sandbox_id = ${sandboxId}` as any[];
  expect(cmds).toHaveLength(1);
  expect(cmds[0]).toMatchObject({ op: 'sandbox.restore_clone', status: 'failed' });
  const [sbx] = await pg!`SELECT deleted_at, metadata FROM sandboxes WHERE id = ${sandboxId}` as any[];
  expect(sbx.deleted_at).not.toBeNull();
  expect(sbx.metadata?.restore_fallback).toBeUndefined();
});

dbTest('a restore failure before launch, or a restore without a cold payload, is not retried', async () => {
  for (const variant of ['pre-launch', 'no-payload'] as const) {
    const { sandboxId, commandId } = await seedRestore();
    if (variant === 'no-payload') {
      await pg!`UPDATE host_commands SET payload = payload - 'coldFallback' WHERE id = ${commandId}`;
    }
    const msg = variant === 'pre-launch' ? 'snapshot-template snap-x missing meta: open: no such file' : UNREACHABLE;
    const res = await complete(sandboxId, commandId, 'failed', msg);
    expect(((await res.json()) as any).retry).toBeUndefined();
    const [sbx] = await pg!`SELECT state FROM sandboxes WHERE id = ${sandboxId}` as any[];
    expect(sbx.state).toBe('failed-start');
    await pg!`DELETE FROM host_commands WHERE sandbox_id = ${sandboxId}`;
    await pg!`DELETE FROM sandboxes WHERE id = ${sandboxId}`;
  }
});
