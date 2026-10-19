// Template builds spread across the build hosts instead of piling onto one.
//
// giga L10 `load.template_build_storm`, load lane, 2026-10-18: 8 concurrent
// from-spec builds from 8 orgs, 2 ready hosts. host_commands for both storms
// put all 8 on .228 and none on .233, because pickHealthyBuildHost ordered by
// `last_heartbeat DESC LIMIT 1` and the burst landed inside one heartbeat
// window. The host runs 2 builds at a time, so the builds drained in four
// waves: slot waits 0.9 / 8.5 / 16.4 / 24.3 s on ~10 s of work each — 3x a
// solo build while the other host sat idle.
//
// Real Postgres, the real route, the real picker. Every other ready host in the
// database is parked for the duration (and restored), so a pick can only be
// one of this file's hosts.

import { afterAll, beforeAll, beforeEach, describe, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import type { AuthCtx } from '../auth';
import { cleanupOrg, makeHost, makeHostCommand, makeOrg } from '../test/factories';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { resetBuildReservations } from '../buildPlacement';
import { pickHealthyBuildHost, templatesRoute } from './templates';

let pg: ReturnType<typeof postgres> | null = null;
let parked: string[] = [];
const orgIds: string[] = [];
const authByOrg = new Map<string, AuthCtx>();
let NEWER = '';   // freshest heartbeat: the host the old pick sent everything to
let OLDER = '';

const app = new Hono<{ Variables: { auth: AuthCtx } }>();
app.use('*', async (c, next) => {
  c.set('auth', authByOrg.get(c.req.header('x-test-org') ?? '')!);
  await next();
});
app.route('/', templatesRoute);

async function readyHost(hbAgoSec: number): Promise<string> {
  const id = await makeHost(pg!, { state: 'ready', region: 'test-dc' });
  await pg!`UPDATE hosts SET pool = 'general', metadata = '{}'::jsonb,
                             last_heartbeat = now() - ${`${hbAgoSec} seconds`}::interval
             WHERE id = ${id}`;
  return id;
}

const liveBuildsOn = (hostId: string) => pg!`
  SELECT count(*)::int AS n FROM host_commands
   WHERE host_id = ${hostId} AND status IN ('pending', 'in_progress')`;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(12);
  parked = ((await pg`UPDATE hosts SET state = 'lost' WHERE state = 'ready' RETURNING id`) as any[]).map((r) => r.id);
  NEWER = await readyHost(1);
  OLDER = await readyHost(10);
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id IN (${NEWER}, ${OLDER})`;
  if (orgIds.length) await pg`DELETE FROM templates WHERE org_id = ANY(${orgIds})`;
  for (const o of orgIds) await cleanupOrg(pg, o).catch(() => {});
  await pg`DELETE FROM hosts WHERE id IN (${NEWER}, ${OLDER})`;
  if (parked.length) await pg`UPDATE hosts SET state = 'ready' WHERE id = ANY(${parked})`;
  await pg.end();
});

beforeEach(async () => {
  resetBuildReservations();
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id IN (${NEWER}, ${OLDER})`;
  await pg`UPDATE hosts SET metadata = '{}'::jsonb, last_heartbeat = now() - interval '1 second' WHERE id = ${NEWER}`;
  await pg`UPDATE hosts SET metadata = '{}'::jsonb, last_heartbeat = now() - interval '10 seconds' WHERE id = ${OLDER}`;
});

describe('a burst of builds', () => {
  dbTest('THE L10 CASE: 8 concurrent from-spec builds from 8 orgs split 4/4 over 2 idle hosts', async () => {
    const orgs: string[] = [];
    for (let i = 0; i < 8; i++) {
      const orgId = await makeOrg(pg!);
      orgIds.push(orgId);
      orgs.push(orgId);
      authByOrg.set(orgId, { role: 'org', orgId, apiKeyId: `key_${orgId}` } as AuthCtx);
    }
    const res = await Promise.all(orgs.map(async (orgId, i) => {
      const r = await app.request('/from-spec', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-test-org': orgId },
        body: JSON.stringify({ name: `l10-${i}`, base_image: 'debian:12-slim', steps: [], size_mb: 1024 }),
      });
      return { status: r.status, body: await r.json() as any };
    }));
    expect(res.map((r) => r.status)).toEqual(Array(8).fill(202));

    const placed = await pg!`
      SELECT host_id, count(*)::int AS n FROM host_commands
       WHERE op = 'template.build_from_spec'
         AND payload->>'templateId' = ANY(${res.map((r) => r.body.id)})
       GROUP BY host_id`;
    const per = Object.fromEntries((placed as any[]).map((r) => [r.host_id, r.n]));
    // Before the fix: { [NEWER]: 8 }.
    expect(per).toEqual({ [NEWER]: 4, [OLDER]: 4 });
  });
});

describe('the pick reads committed load', () => {
  dbTest('a host with live builds loses to an idle one, even with the fresher heartbeat', async () => {
    await makeHostCommand(pg!, { hostId: NEWER, templateId: 'tpl_a' }, { op: 'template.build_from_spec', status: 'in_progress' });
    await makeHostCommand(pg!, { hostId: NEWER, templateId: 'tpl_b' }, { op: 'template.build_from_context', status: 'pending' });
    expect((await pickHealthyBuildHost(null))?.id).toBe(OLDER);
  });

  dbTest('only LIVE build commands count: finished builds, cancels and other ops do not', async () => {
    // OLDER carries everything that must NOT count as load; NEWER one real live build.
    const done = new Date();
    await makeHostCommand(pg!, { hostId: OLDER, templateId: 'tpl_c' }, { op: 'template.build_from_spec', status: 'done', finishedAt: done });
    await makeHostCommand(pg!, { hostId: OLDER, templateId: 'tpl_d' }, { op: 'template.build_from_image', status: 'failed', finishedAt: done });
    await makeHostCommand(pg!, { hostId: OLDER, templateId: 'tpl_e' }, { op: 'template.build_cancel', status: 'pending' });
    await makeHostCommand(pg!, { hostId: OLDER, sandboxId: 'sbx_bp_1' }, { op: 'sandbox.create', status: 'in_progress' });
    await makeHostCommand(pg!, { hostId: NEWER, templateId: 'tpl_f' }, { op: 'template.patch', status: 'pending' });
    expect((await pickHealthyBuildHost(null))?.id).toBe(OLDER);
    expect((await liveBuildsOn(NEWER))[0].n).toBe(1);
  });

  dbTest('equal load keeps the old answer: the freshest heartbeat', async () => {
    expect((await pickHealthyBuildHost(null))?.id).toBe(NEWER);
  });
});

describe('the older preferences still win over load', () => {
  dbTest('a cordoned idle host loses to a busy healthy one', async () => {
    await pg!`UPDATE hosts SET metadata = '{"cordoned":"true"}'::jsonb WHERE id = ${OLDER}`;
    for (const t of ['tpl_g', 'tpl_h', 'tpl_i']) {
      await makeHostCommand(pg!, { hostId: NEWER, templateId: t }, { op: 'template.build_from_spec', status: 'pending' });
    }
    expect((await pickHealthyBuildHost(null))?.id).toBe(NEWER);
  });

  dbTest('a fresh busy host beats an idle one that missed its heartbeats', async () => {
    await pg!`UPDATE hosts SET last_heartbeat = now() - interval '200 seconds' WHERE id = ${OLDER}`;
    await makeHostCommand(pg!, { hostId: NEWER, templateId: 'tpl_j' }, { op: 'template.build_from_spec', status: 'pending' });
    expect((await pickHealthyBuildHost(null))?.id).toBe(NEWER);
  });

  dbTest('the excluded host (build-host-loss retry) is never picked, however idle', async () => {
    await makeHostCommand(pg!, { hostId: OLDER, templateId: 'tpl_k' }, { op: 'template.build_from_spec', status: 'pending' });
    expect((await pickHealthyBuildHost(null, NEWER))?.id).toBe(OLDER);
  });
});
