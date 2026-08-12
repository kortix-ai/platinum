// Provider-fenced host demotion and failover eligibility, exercised against
// real Postgres. The provider HTTP call is stubbed at global fetch; no external
// provider or non-agent1 lane is contacted by this suite.

import { afterAll, afterEach, beforeAll, beforeEach, expect } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { demoteSilentHosts } from './reconciler';

let pg: ReturnType<typeof postgres> | null = null;
const PREFIX = 'host_providerfence_';
const oldFetch = globalThis.fetch;
const oldToken = process.env.SCW_SECRET_KEY;

async function seed(id: string, ageSeconds: number, providerInstanceId: string) {
  await pg!`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb,
                               disk_total_gb, last_heartbeat, created_at,
                               provider, provider_instance_id, provider_region)
            VALUES (${id}, 'test-dc', 'tz', '203.0.113.73', 'ready', 8, 16384, 500,
                    NOW() - (${ageSeconds} * INTERVAL '1 second'), NOW(),
                    'scaleway', ${providerInstanceId}, 'fr-par-2')`;
}
const row = async (id: string) => (await pg!`
  SELECT state, metadata->>'providerFencedAt' AS fenced_at FROM hosts WHERE id=${id}
`)[0];

beforeAll(async () => { if (DB_READY) pg = intPg(); });
afterAll(async () => {
  if (pg) {
    await pg`DELETE FROM host_events WHERE host_id LIKE ${PREFIX + '%'}`;
    await pg`DELETE FROM hosts WHERE id LIKE ${PREFIX + '%'}`;
    await pg.end();
  }
});
beforeEach(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_events WHERE host_id LIKE ${PREFIX + '%'}`;
  await pg`DELETE FROM hosts WHERE id LIKE ${PREFIX + '%'}`;
  await pg`UPDATE hosts SET state='lost' WHERE id NOT LIKE ${PREFIX + '%'} AND state != 'lost'`;
  process.env.SCW_SECRET_KEY = 'test-secret-never-sent';
});
afterEach(() => {
  globalThis.fetch = oldFetch;
  if (oldToken === undefined) delete process.env.SCW_SECRET_KEY;
  else process.env.SCW_SECRET_KEY = oldToken;
});

dbTest('provider stopped demotes after the short silence and records fencing proof', async () => {
  const id = `${PREFIX}stopped`;
  await seed(id, 30, '08128ad1-cf5e-4e3c-a581-994beacefbcf');
  globalThis.fetch = (async () => Response.json({ status: 'stopped' })) as unknown as typeof fetch;

  expect((await demoteSilentHosts()).map((h) => h.id)).toEqual([id]);
  const got = await row(id);
  expect(got.state).toBe('lost');
  expect(got.fenced_at).toMatch(/^20/);
});

dbTest('provider ready never shortens the conservative heartbeat threshold', async () => {
  const id = `${PREFIX}ready`;
  await seed(id, 30, '08128ad1-cf5e-4e3c-a581-994beacefbcf');
  globalThis.fetch = (async () => Response.json({ status: 'ready' })) as unknown as typeof fetch;

  expect(await demoteSilentHosts()).toEqual([]);
  const got = await row(id);
  expect(got.state).toBe('ready');
  expect(got.fenced_at).toBeNull();
});

dbTest('one stopped provider among total heartbeat blindness is still safely fenced', async () => {
  const stopped = `${PREFIX}one`;
  const ambiguous = `${PREFIX}two`;
  await seed(stopped, 360, '08128ad1-cf5e-4e3c-a581-994beacefbcf');
  await seed(ambiguous, 360, '4560ffb2-f731-4073-960a-ed2a38d76e10');
  globalThis.fetch = (async (url) => Response.json({
    status: String(url).includes('08128ad1') ? 'stopped' : 'ready',
  })) as typeof fetch;

  expect((await demoteSilentHosts()).map((h) => h.id)).toEqual([stopped]);
  expect((await row(stopped)).state).toBe('lost');
  expect((await row(ambiguous)).state).toBe('ready');
});
