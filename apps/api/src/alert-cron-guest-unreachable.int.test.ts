// guest_unreachable against real Postgres: a running box whose host has not
// reached its guest for over a minute pages, and nothing else does.
//
// Prod 2026-11-02 17:02-17:22: main2's Cloud Hypervisor ran out of file
// descriptors, every host dial into the guest timed out, and the heartbeat
// wrote metadata.agent = {ready: false, misses: 40} for twenty minutes. Nothing
// paged, and the founder found out when his machine stopped answering.

import { afterAll, beforeAll, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from './test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from './test/factories';
import { evaluate, gather, readConfig } from '../scripts/alert-cron';

const pg = intPg();
let ORG = '', HOST = '', TPL = '';

type Fixture = { state?: string; ready: boolean | null; misses?: number; sampleAgoSec?: number; startedAgoMin?: number; deleted?: boolean };

async function box(f: Fixture): Promise<string> {
  const id = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: f.state ?? 'running' });
  const at = new Date(Date.now() - (f.sampleAgoSec ?? 10) * 1000).toISOString();
  const agent = f.ready == null ? null : { ready: f.ready, at, misses: f.misses ?? 0 };
  await pg`UPDATE sandboxes SET
             metadata = ${agent ? pg.json({ agent }) : pg.json({})},
             started_at = now() - make_interval(mins => ${f.startedAgoMin ?? 60}),
             deleted_at = ${f.deleted ? new Date() : null}
           WHERE id = ${id}`;
  return id;
}

const unreachable = async () => {
  const g = await gather(pg, readConfig({}));
  expect(g.failed).not.toContain('guestUnreachable');
  return g.metrics.guestUnreachable;
};

beforeAll(async () => {
  if (!DB_READY) return;
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready' });
  TPL = await makeTemplate(pg);
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  try {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`;
    await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`;
    await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`;
    await pg`DELETE FROM hosts WHERE id = ${HOST}`;
    await pg`DELETE FROM templates WHERE id = ${TPL}`;
    await cleanupOrg(pg, ORG);
  } finally {
    await pg.end();
  }
});

dbTest('healthy, briefly missed, booting, stopped, deleted and unreported boxes do not page', async () => {
  const before = await unreachable();
  await box({ ready: true });
  // One or two missed probes (under a minute): a blip.
  await box({ ready: false, misses: 1 });
  await box({ ready: false, misses: 2 });
  // Still booting: started a minute ago.
  await box({ ready: false, misses: 5, startedAgoMin: 1 });
  // Not running any more, or deleted.
  await box({ state: 'stopped', ready: false, misses: 40 });
  await box({ ready: false, misses: 40, deleted: true });
  // The host stopped reporting (host_silent pages that, not this).
  await box({ ready: false, misses: 40, sampleAgoSec: 600 });
  // Never probed.
  await box({ ready: null });
  expect(await unreachable()).toBe(before);
});

dbTest('a running box unreachable for over a minute pages, critical, and says to look at its CH first', async () => {
  const before = await unreachable();
  await box({ ready: false, misses: 3 });
  await box({ ready: false, misses: 40 }); // main2 at 17:22
  expect(await unreachable()).toBe(before + 2);
  const a = evaluate((await gather(pg, readConfig({}))).metrics, readConfig({})).find((x) => x.key === 'guest_unreachable');
  expect(a?.severity).toBe('critical');
  expect(a?.count).toBe(before + 2);
  expect(a?.message).toContain('ch_fd_table');
  // PTXP boxes heal by themselves, and a stop is safe (it keeps unsaved writes): never "do not stop" (2026-11-04).
  expect(a?.message).toContain('PT_BOX_HEAL_AFTER_S');
  expect(a?.message).not.toContain('Do not stop');
});
