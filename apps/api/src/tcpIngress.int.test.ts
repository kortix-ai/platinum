// listBindingsFromDb() feeds the CP's public TCP ingress listeners. It must
// advertise a port the moment a box can SERVE or WAKE on it, and must not waste
// a refresh tick de-TOASTing boxes that can do neither. An archived/archiving
// box has no VM on its host (memory image is off-host in S3): a connection can't
// be served and resolveSandboxTcpUpstream() never drives the unarchive it would
// need, so it contributes a dead listener only. A stopped box still wakes on
// connect at the host edge, so it MUST stay advertised.
//
// This pins both directions against a real DB: archived/archiving excluded,
// stopped/running kept. Mirror of directTcp.int.test.ts for the per-host edge.

import { afterAll, beforeAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from './test/integration';
import { makeHost, makeOrg, makeTemplate } from './test/factories';
import { listBindingsFromDb } from './tcpIngress';

let pg: ReturnType<typeof postgres> | null = null;
const PREFIX = 'sbx_tcping_';
const HOST = 'host_tcping_h1';
let ORG = '', TPL = '';

// Unique, high public_ports so the fleet-wide scan's dedup can't collide with
// anything else in the test DB; distinct per box so nothing dedups each other.
const PORT = { running: 59101, stopped: 59102, archived: 59103, archiving: 59104 };

async function seed(state: string, publicPort: number): Promise<string> {
  const id = PREFIX + state;
  await pg!`DELETE FROM sandboxes WHERE id = ${id}`;
  // region NULL so the CP's PT_REGION filter keeps the row regardless of the
  // test env's region; metadata carries one direct-tcp exposure on guest :8080.
  await pg!`INSERT INTO sandboxes (id, org_id, template_id, host_id, state, cpu, ram_mb, disk_gb,
                                   region, internal_ip, created_at, metadata)
            VALUES (${id}, ${ORG}, ${TPL}, ${HOST}, ${state}, 1, 512, 2,
                    NULL, '10.42.9.80', now(),
                    ${JSON.stringify({ exposures: { '8080': { protocol: 'tcp', public_port: publicPort } } })}::jsonb)`;
  return id;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  await pg`DELETE FROM sandboxes WHERE id LIKE ${PREFIX + '%'}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await makeHost(pg, { id: HOST, state: 'ready' });
  ORG = await makeOrg(pg, { id: 'org_tcping' });
  TPL = await makeTemplate(pg, { id: 'tpl_tcping' });
  await seed('running', PORT.running);
  await seed('stopped', PORT.stopped);
  await seed('archived', PORT.archived);
  await seed('archiving', PORT.archiving);
});

afterAll(async () => {
  if (!DB_READY || !pg) return;
  await pg`DELETE FROM sandboxes WHERE id LIKE ${PREFIX + '%'}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await pg.end();
});

dbTest('serves running + stopped (wake-on-connect) tcp bindings', async () => {
  const ports = new Set((await listBindingsFromDb()).map((b) => b.publicPort));
  expect(ports.has(PORT.running)).toBe(true);
  expect(ports.has(PORT.stopped)).toBe(true);
});

dbTest('excludes archived + archiving (no VM, cannot serve or wake)', async () => {
  const ports = new Set((await listBindingsFromDb()).map((b) => b.publicPort));
  expect(ports.has(PORT.archived)).toBe(false);
  expect(ports.has(PORT.archiving)).toBe(false);
});
