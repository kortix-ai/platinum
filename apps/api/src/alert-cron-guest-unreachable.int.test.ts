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
import { evaluate, gather, readConfig, run } from '../scripts/alert-cron';

const cfg = readConfig({ PT_ENV: 'production' }); // production evaluates the guest unreachable check
const pg = intPg();
let ORG = '', HOST = '', TPL = '';

type Fixture = { state?: string; ready: boolean | null; misses?: number; sampleAgoSec?: number; startedAgoMin?: number; deleted?: boolean };
const EVIDENCE_FLAG = 'flags.guest_unreachable_evidence';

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
  const g = await gather(pg, cfg);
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
    await pg`DELETE FROM app_config WHERE key = ${EVIDENCE_FLAG}`;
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
  const a = evaluate((await gather(pg, cfg)).metrics, cfg).find((x) => x.key === 'guest_unreachable');
  expect(a?.severity).toBe('critical');
  expect(a?.count).toBe(before + 2);
  expect(a?.message).toContain('ch_fd_table');
  // PTXP boxes heal by themselves, and a stop is safe (it keeps unsaved writes): never "do not stop" (2026-11-04).
  expect(a?.message).toContain('PT_BOX_HEAL_AFTER_S');
  expect(a?.message).not.toContain('Do not stop');
});

// The current Dev page has only a count and a query to run later. Capture the
// bounded probe evidence in the event itself, without changing its fingerprint.
dbTest('run delivers probe evidence only when opted in, without names or arbitrary metadata', async () => {
  // Higher miss counts must not sneak excluded rows into the top-three sample.
  for (const f of [
    { ready: true, misses: 999 },
    { ready: false, misses: 999, sampleAgoSec: 600 },
    { ready: false, misses: 999, startedAgoMin: 1 },
    { ready: false, misses: 999, state: 'stopped' },
    { ready: false, misses: 999, deleted: true },
  ]) await box(f);
  await box({ ready: false, misses: 4 });
  await box({ ready: false, misses: 5 });
  const id = await box({ ready: false, misses: 53 });
  const secretText = 'synthetic-private-name-and-runtime-reason';
  await pg`UPDATE sandboxes SET name = ${secretText},
    metadata = jsonb_set(metadata || ${pg.json({ unrelated: secretText })}::jsonb,
      '{agent,unreadySince}', ${pg.json(secretText)}::jsonb) WHERE id = ${id}`;
  const sent: any[] = [];
  const deliver = async () => {
    await pg`DELETE FROM region_state WHERE key = 'alert.last_delivered'`;
    await run(pg, cfg, { post: async () => {}, raise: async (a) => { sent.push(...a); return true; } });
    const alert = sent.find((a) => a.key === 'guest_unreachable');
    sent.length = 0;
    expect(alert?.severity).toBe('critical');
    return alert;
  };
  await pg`DELETE FROM app_config WHERE key = ${EVIDENCE_FLAG}`;
  const off = await deliver();
  expect(off.evidence).toBeUndefined();
  await pg`INSERT INTO app_config (key, value) VALUES (${EVIDENCE_FLAG}, 'true'::jsonb)
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
  const on = await deliver();
  expect(on.message).toBe(off.message);
  expect(on.count).toBe(off.count);
  expect(on.evidence).toHaveLength(3); // bounded even with more affected guests
  expect(on.evidence[0]).toMatchObject({ sandboxId: id, hostId: HOST, misses: 53 });
  expect(on.evidence.every((e: any) => e.misses <= 53)).toBe(true);
  expect(Object.keys(on.evidence[0]).sort()).toEqual(['hostId', 'misses', 'sampleAt', 'sandboxId', 'unreadySince']);
  expect(on.evidence[0].sampleAt).toBeString();
  expect(on.evidence[0].unreadySince).toBeNull();
  await pg`UPDATE sandboxes SET metadata = jsonb_set(metadata, '{agent,unreadySince}', '"2026-12-14T12:00:00+02:00"'::jsonb) WHERE id = ${id}`;
  expect((await deliver()).evidence[0].unreadySince).toBe('2026-12-14T10:00:00.000Z');
  expect(JSON.stringify(on.evidence)).not.toContain(secretText);
  await pg`UPDATE app_config SET value = 'false'::jsonb WHERE key = ${EVIDENCE_FLAG}`;
  expect((await deliver()).evidence).toBeUndefined();
}, 30_000);
