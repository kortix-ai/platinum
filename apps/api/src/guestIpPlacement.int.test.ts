// A stateful cross-host resume carries the guest IP. These pin the two halves
// of steering it away from hosts that already claim the address: the query
// that names those hosts, and the ranked pick that skips them (and degrades
// to the caller's first choice when every candidate collides).
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from './test/integration';
import { makeOrg, makeTemplate } from './test/factories';
import { claimedGuestIps, guestIpIndex } from './claimedGuestIps';
import { GUEST_IP_CLAIMING_STATES, hostsHoldingGuestIp, pickTargetAvoidingGuestIp } from './guestIpPlacement';

let pg: ReturnType<typeof postgres> | null = null;
const PREFIX = 'sbx_gipp_';
const HOSTS = ['host_gipp_a', 'host_gipp_b', 'host_gipp_c'] as const;
const [A, B, C] = HOSTS;
const IP = '10.42.77.7';
let ORG = '', TPL = '';

async function seed(id: string, host: string, state: string, opts: { ip?: string | null; deleted?: boolean } = {}) {
  await pg!`DELETE FROM sandboxes WHERE id = ${id}`;
  await pg!`INSERT INTO sandboxes (id, org_id, template_id, host_id, state, cpu, ram_mb, disk_gb,
                                   region, internal_ip, created_at, deleted_at)
            VALUES (${id}, ${ORG}, ${TPL}, ${host}, ${state}, 1, 512, 2, 'test-dc',
                    ${opts.ip === undefined ? IP : opts.ip}, NOW(), ${opts.deleted ? new Date() : null})`;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  for (const [i, h] of HOSTS.entries()) {
    await pg`DELETE FROM hosts WHERE id = ${h}`;
    await pg`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb, last_heartbeat, created_at, metadata)
             VALUES (${h}, 'test-dc', 'tz', ${'203.0.113.' + (60 + i)}, 'ready', 0, 0, 0, now(), now(), '{"volChunkV":3}'::jsonb)`;
  }
  ORG = await makeOrg(pg, { id: 'org_gipp' });
  TPL = await makeTemplate(pg, { id: 'tpl_gipp' });
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM sandboxes WHERE id LIKE ${PREFIX + '%'}`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await pg`DELETE FROM bauth_organization WHERE id = ${ORG}`;
  for (const h of HOSTS) await pg`DELETE FROM hosts WHERE id = ${h}`;
  await pg.end();
});

beforeEach(async () => {
  if (pg) await pg`DELETE FROM sandboxes WHERE id LIKE ${PREFIX + '%'}`;
});

describe('hostsHoldingGuestIp', () => {
  dbTest('names every host where ANOTHER live-or-stopped row claims the address, never the sandbox itself', async () => {
    const me = PREFIX + 'me';
    await seed(me, A, 'stopped');
    await seed(PREFIX + 'b_stopped', B, 'stopped');   // a stop-snap hold on B
    await seed(PREFIX + 'c_running', C, 'running');   // a live VM on C
    const holders = await hostsHoldingGuestIp(IP, me);
    expect(holders.sort()).toEqual([B, C]);
  });

  dbTest('a deleted row, a different address, and a state that holds nothing do not count', async () => {
    const me = PREFIX + 'me';
    await seed(me, A, 'stopped');
    await seed(PREFIX + 'b_deleted', B, 'stopped', { deleted: true });
    await seed(PREFIX + 'b_other', B, 'running', { ip: '10.42.77.8' });
    await seed(PREFIX + 'c_creating', C, 'creating');
    expect(await hostsHoldingGuestIp(IP, me)).toEqual([]);
  });

  dbTest('a sandbox with no address has nothing to avoid', async () => {
    await seed(PREFIX + 'b_stopped', B, 'stopped');
    expect(await hostsHoldingGuestIp(null, PREFIX + 'me')).toEqual([]);
    expect(await hostsHoldingGuestIp('', PREFIX + 'me')).toEqual([]);
  });

  dbTest('an archived row on another host claims the address, so relocation avoids that host', async () => {
    const me = PREFIX + 'me';
    await seed(me, A, 'archived');
    await seed(PREFIX + 'c_archived', C, 'archived');
    expect(await hostsHoldingGuestIp(IP, me)).toEqual([C]);
  });

  test('the claiming states cover everything the host tracks live plus the stop-snap hold', () => {
    const claiming: readonly string[] = GUEST_IP_CLAIMING_STATES;
    for (const s of ['running', 'starting', 'resuming', 'restoring', 'stopping', 'migrating', 'stopped', 'failed-start']) {
      expect(claiming).toContain(s);
    }
    // An archived box has no stop-meta on the host but resumes onto its address.
    expect(claiming).toContain('archived');
  });
});

describe('claimedGuestIps', () => {
  dbTest('a host\'s claimed set holds every resumable row, archived included, and nothing else', async () => {
    await seed(PREFIX + 'a1', A, 'stopped', { ip: '10.42.60.1' });
    await seed(PREFIX + 'a2', A, 'archived', { ip: '10.42.60.2' });
    await seed(PREFIX + 'a3', A, 'running', { ip: '10.42.60.3' });
    await seed(PREFIX + 'a4', A, 'stopped', { ip: '10.42.60.4', deleted: true });
    await seed(PREFIX + 'a5', A, 'stopped', { ip: null });
    await seed(PREFIX + 'b1', B, 'stopped', { ip: '10.42.60.5' });
    const r = await claimedGuestIps(A);
    const bits = Buffer.from(r.bitmap, 'base64');
    const has = (ip: string) => { const i = guestIpIndex(ip)!; return (bits[i >> 3] & (1 << (i & 7))) !== 0; };
    expect([1, 2, 3].map((n) => has('10.42.60.' + n))).toEqual([true, true, true]);
    expect(has('10.42.60.4')).toBe(false);  // deleted
    expect(has('10.42.60.5')).toBe(false);  // another host
  });
});

describe('pickTargetAvoidingGuestIp', () => {
  const ranked = [{ id: 'h1' }, { id: 'h2' }, { id: 'h3' }];

  test('keeps the caller\'s first choice when it does not hold the address', () => {
    expect(pickTargetAvoidingGuestIp(ranked, ['h2'])).toEqual({ target: { id: 'h1' }, avoided: false });
    expect(pickTargetAvoidingGuestIp(ranked, [])).toEqual({ target: { id: 'h1' }, avoided: false });
  });

  test('skips holders in rank order', () => {
    expect(pickTargetAvoidingGuestIp(ranked, ['h1'])).toEqual({ target: { id: 'h2' }, avoided: true });
    expect(pickTargetAvoidingGuestIp(ranked, ['h1', 'h2'])).toEqual({ target: { id: 'h3' }, avoided: true });
  });

  test('when every candidate holds the address it degrades to the first choice rather than stalling', () => {
    expect(pickTargetAvoidingGuestIp(ranked, ['h1', 'h2', 'h3'])).toEqual({ target: { id: 'h1' }, avoided: false });
  });

  test('no candidates → null (the caller already gated on having a target)', () => {
    expect(pickTargetAvoidingGuestIp([], ['h1'])).toBeNull();
  });
});
