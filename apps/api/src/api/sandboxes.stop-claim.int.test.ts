// The stop claim and its host command must commit atomically.  This also races
// concurrent callers to prove that the one winning state transition produces
// exactly one command.

import { afterAll, beforeAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { db } from '../db/client';
import { claimAndEnqueueSandboxStop } from '../sandboxStopAdmission';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
let hostId = '';
let templateId = '';
let sandboxId = '';

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(12);
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  templateId = await makeTemplate(pg, { hostId });
  sandboxId = await makeSandbox(pg, { orgId, templateId, hostId }, { state: 'running' });
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE sandbox_id = ${sandboxId}`;
  await pg`DELETE FROM sandboxes WHERE id = ${sandboxId}`;
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

dbTest('concurrent stop admissions commit one stopping row with one command', async () => {
  const results = await Promise.all(
    Array.from({ length: 8 }, () => claimAndEnqueueSandboxStop(db, { sandboxId, hostId })),
  );
  expect(results.filter(Boolean)).toHaveLength(1);

  const [sandbox] = await pg!`SELECT state FROM sandboxes WHERE id=${sandboxId}`;
  const commands = await pg!`
    SELECT id, status FROM host_commands
     WHERE sandbox_id=${sandboxId} AND op='sandbox.stop'`;
  expect(sandbox.state).toBe('stopping');
  expect(commands).toHaveLength(1);
  expect(commands[0].status).toBe('pending');
  expect(commands[0].id).toBe(results.find(Boolean));
});
