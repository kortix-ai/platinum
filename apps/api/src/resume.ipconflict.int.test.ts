// Guest-IP conflict classification shared by /start and /resume.
//
// A stopped-address reservation is a SET of claimants, not a live occupant:
// several stopped snapshots may name an address and any claimant can resume
// while nobody is running. Relocation is justified by either an active neighbour
// or the host's latest explicit double-allocation refusal.

import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import type postgres from 'postgres';
import { isGuestIpConflict } from './buildRetry';
import { dbTest, DB_READY, intPg } from './test/integration';
import { makeHost, makeOrg, makeTemplate } from './test/factories';

let pg: ReturnType<typeof postgres> | null = null;
const PREFIX = 'sbx_ipconf_';
const HOST = 'host_ipconf_h1';
const IP = '10.42.9.99';
let ORG = '', TPL = '';

async function activeNeighbour(selfId: string): Promise<boolean> {
  const rows = await pg!`
    SELECT id FROM sandboxes
     WHERE host_id = ${HOST} AND internal_ip = ${IP} AND id <> ${selfId}
       AND state IN ('running','starting','resuming','restoring','stopping','migrating')
     LIMIT 1`;
  return rows.length > 0;
}

async function seed(id: string, state: string) {
  await pg!`DELETE FROM sandboxes WHERE id = ${id}`;
  await pg!`INSERT INTO sandboxes (id, org_id, template_id, host_id, state, cpu, ram_mb, disk_gb,
                                   region, internal_ip, created_at)
            VALUES (${id}, ${ORG}, ${TPL}, ${HOST}, ${state}, 1, 512, 2, 'test-dc', ${IP}, NOW())`;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await makeHost(pg, { id: HOST, state: 'ready' });
  ORG = await makeOrg(pg, { id: 'org_ipconf' });
  TPL = await makeTemplate(pg, { id: 'tpl_ipconf' });
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM sandboxes WHERE id LIKE ${PREFIX + '%'}`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await pg`DELETE FROM bauth_organization WHERE id = ${ORG}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await pg.end();
});

beforeEach(async () => {
  if (pg) await pg`DELETE FROM sandboxes WHERE id LIKE ${PREFIX + '%'}`;
});

dbTest('a RUNNING neighbour is a proven conflict', async () => {
  const me = `${PREFIX}me`, other = `${PREFIX}running`;
  await seed(me, 'stopped');
  await seed(other, 'running');
  expect(await activeNeighbour(me)).toBe(true);
});

dbTest('a STOPPED sibling is not a live conflict', async () => {
  const me = `${PREFIX}me2`, other = `${PREFIX}stopped`;
  await seed(me, 'stopped');
  await seed(other, 'stopped');
  expect(await activeNeighbour(me)).toBe(false);
});

dbTest('the sandbox does not conflict with itself', async () => {
  const me = `${PREFIX}self`;
  await seed(me, 'stopped');
  expect(await activeNeighbour(me)).toBe(false);
});

dbTest('an archived or different-host neighbour does not block this host', async () => {
  const me = `${PREFIX}me3`, archived = `${PREFIX}archived`, elsewhere = `${PREFIX}elsewhere`;
  await seed(me, 'stopped');
  await seed(archived, 'archived');
  await seed(elsewhere, 'running');
  await pg!`UPDATE sandboxes SET host_id = NULL WHERE id = ${elsewhere}`;
  expect(await activeNeighbour(me)).toBe(false);
});

test('the host refusal is recognized even when the CP cannot name a neighbour', () => {
  expect(isGuestIpConflict('guest IP 10.42.1.178 is already reserved on this host — refusing to double-allocate')).toBe(true);
  expect(isGuestIpConflict('ordinary boot timeout')).toBe(false);
});

test('SOURCE GUARD: the conflict completion preserves IP and becomes retryable', async () => {
  const src = (await Bun.file(`${import.meta.dir}/api/hosts.ts`).text())
    .split('\n').filter((line) => !line.trim().startsWith('//')).join('\n');
  const i = src.indexOf('if (ipConflict && origCmd?.sandboxId) {');
  expect(i).toBeGreaterThan(-1);
  const block = src.slice(i, i + 450);
  expect(block).toContain("state: 'stopped'");
  expect(block).not.toContain('internalIp: null');
});

test('SOURCE GUARD: /start and /resume use active states, prior refusal, and source exclusion', async () => {
  const src = await Bun.file(`${import.meta.dir}/api/sandboxes.ts`).text();
  const first = src.indexOf('const activeIpNeighbour');
  const second = src.indexOf('const activeIpNeighbour', first + 1);
  expect(first).toBeGreaterThan(-1);
  expect(second).toBeGreaterThan(first);
  for (const i of [first, second]) {
    // The neighbour query plus the refusal check after it; not whatever code the
    // route happens to place next.
    const block = src.slice(i, src.indexOf('isGuestIpConflict(sbx.errorMessage)', i) + 40);
    expect(block).toContain('isGuestIpConflict(sbx.errorMessage)');
    // /start builds the query in ipNeighbourActive, sent out beside its reads;
    // /resume builds it inline. Either way, the states it counts are the guard.
    const query = block.includes('ipNeighbourActive(')
      ? src.slice(src.indexOf('const ipNeighbourActive'), src.indexOf('const earlyNeighbour'))
      : block;
    expect(query).toContain("'running'");
    expect(query).not.toContain("'stopped'");
  }
  const startRelocate = src.slice(src.indexOf('if (mustRelocate)'), src.indexOf('// Re-load to pick up'));
  expect(startRelocate).toContain('excludeHostIds: [sbx.hostId!]');
  expect(startRelocate).toContain('requireS3Configured: true');
  expect(startRelocate).toContain("code: 'relocation_unavailable'");
});
