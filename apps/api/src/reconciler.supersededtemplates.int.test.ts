// Reaping SUPERSEDED templates — the half reapNeverUsedTemplates cannot reach.
//
// That sweep requires last_used_at IS NULL AND no sandbox row ever referenced
// the template. A per-deployment template is booted exactly once by definition,
// so it is structurally exempt from it FOREVER. Measured on prod 2026-09-21: one
// org held 41 such templates (36 untouched for over a week) and sat at 50/50
// with every deploy refused 429, while no reaper in the system could see one of
// them.
//
// It deprecates templates a customer paid to build, so this file asserts the
// rails first: OFF by default, and every exclusion proved from the negative
// side. A wrongly-reaped template breaks someone's deploys.
//
// Real Postgres; owns its fixtures; restores the config key it moves.

import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from './test/factories';
import { reapSupersededTemplates } from './reconciler';
import { setConfig, resetConfig, K } from './config';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '';
const tplIds: string[] = [];
const sbxIds: string[] = [];

const ACTOR = 'reconciler.supersededtemplates.int';
const RETAIN = (days: number) => setConfig(K.TEMPLATE_RETENTION_DAYS, days, ACTOR);

/** A ready, org-owned template last used `daysOld` ago. */
async function tpl(opts: {
  daysOld?: number; orgOwned?: boolean; derivedFrom?: string; capture?: string; state?: string;
} = {}): Promise<string> {
  const id = await makeTemplate(pg!, { state: opts.state ?? 'ready' });
  tplIds.push(id);
  await pg!`UPDATE templates
               SET org_id = ${opts.orgOwned === false ? null : ORG},
                   last_used_at = now() - (${opts.daysOld ?? 90} || ' days')::interval,
                   created_at   = now() - (${opts.daysOld ?? 90} || ' days')::interval,
                   capture      = ${opts.capture ?? 'none'},
                   build_spec   = ${opts.derivedFrom ? pg!.json({ derived_from: opts.derivedFrom }) : null}
             WHERE id = ${id}`;
  return id;
}

async function boxOn(tplId: string, state: string): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: tplId, hostId: HOST }, { state });
  sbxIds.push(id);
  await pg!`UPDATE sandboxes SET started_at = now() WHERE id = ${id}`;
  return id;
}

const stateOf = async (id: string): Promise<string> =>
  (await pg!`SELECT state FROM templates WHERE id = ${id}`)[0]!.state as string;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready' });
});
afterAll(async () => {
  if (!pg) return;
  await resetConfig(K.TEMPLATE_RETENTION_DAYS, ACTOR).catch(() => {});
  for (const id of sbxIds) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`.catch(() => {});
    await pg`DELETE FROM sandboxes WHERE id = ${id}`.catch(() => {});
  }
  for (const id of tplIds) await pg`DELETE FROM templates WHERE id = ${id}`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  await pg`DELETE FROM audit_events WHERE org_id = ${ORG}`.catch(() => {});
  await cleanupOrg(pg, ORG).catch(() => {});
  await pg.end();
});

// ── THE RAIL: OFF UNLESS AN OPERATOR TURNS IT ON ────────────────────────────

dbTest('retention is OFF by default — a 90-day-unused template is untouched', async () => {
  await resetConfig(K.TEMPLATE_RETENTION_DAYS, ACTOR);
  const id = await tpl({ daysOld: 90 });
  const out = await reapSupersededTemplates();
  expect(out.reaped).toBe(0);
  expect(await stateOf(id)).toBe('ready');
});

dbTest('a dry run reports without deprecating anything', async () => {
  await RETAIN(30);
  const id = await tpl({ daysOld: 90 });
  const out = await reapSupersededTemplates({ dryRun: true });
  expect(out.reaped).toBe(0);
  expect(out.rows.some(r => r.id === id)).toBe(true);
  expect(await stateOf(id)).toBe('ready');
});

// ── WHAT IT REAPS ───────────────────────────────────────────────────────────

dbTest('a ready template unused past the window, pinned by nothing, is deprecated', async () => {
  await RETAIN(30);
  const id = await tpl({ daysOld: 90 });
  await reapSupersededTemplates();
  expect(await stateOf(id)).toBe('deprecated');
});

dbTest('an archived box does not save it — that is the whole point', async () => {
  await RETAIN(30);
  const id = await tpl({ daysOld: 90 });
  await boxOn(id, 'archived');
  await reapSupersededTemplates();
  expect(await stateOf(id)).toBe('deprecated');
});

dbTest('the name is freed so the same template can be rebuilt', async () => {
  await RETAIN(30);
  const id = await tpl({ daysOld: 90 });
  const before = (await pg!`SELECT name FROM templates WHERE id = ${id}`)[0]!.name as string;
  await reapSupersededTemplates();
  const after = (await pg!`SELECT name FROM templates WHERE id = ${id}`)[0]!.name as string;
  expect(after).not.toBe(before);
  expect(after).toContain('__superseded_');
});

// ── WHAT IT MUST NEVER TOUCH ────────────────────────────────────────────────

dbTest('a template used INSIDE the window survives', async () => {
  await RETAIN(30);
  const id = await tpl({ daysOld: 5 });
  await reapSupersededTemplates();
  expect(await stateOf(id)).toBe('ready');
});

dbTest('a template a RUNNING box pins survives', async () => {
  await RETAIN(30);
  const id = await tpl({ daysOld: 90 });
  await boxOn(id, 'running');
  await reapSupersededTemplates();
  expect(await stateOf(id)).toBe('ready');
});

dbTest('a template a STOPPED box pins survives', async () => {
  await RETAIN(30);
  const id = await tpl({ daysOld: 90 });
  await boxOn(id, 'stopped');
  await reapSupersededTemplates();
  expect(await stateOf(id)).toBe('ready');
});

dbTest('a GLOBAL/admin template (org_id NULL) is never age-reaped', async () => {
  await RETAIN(30);
  const id = await tpl({ daysOld: 90, orgOwned: false });
  await reapSupersededTemplates();
  expect(await stateOf(id)).toBe('ready');
});

dbTest('a DERIVED warm seed is never age-reaped — its parent owns the rootfs', async () => {
  await RETAIN(30);
  const parent = await tpl({ daysOld: 1 });
  const child = await tpl({ daysOld: 90, derivedFrom: parent });
  await reapSupersededTemplates();
  expect(await stateOf(child)).toBe('ready');
});

dbTest('a STATEFUL capture template is never age-reaped — it needs the snapshot drop', async () => {
  await RETAIN(30);
  const id = await tpl({ daysOld: 90, capture: 'stateful' });
  await reapSupersededTemplates();
  expect(await stateOf(id)).toBe('ready');
});

dbTest('a BUILDING template is never touched', async () => {
  await RETAIN(30);
  const id = await tpl({ daysOld: 90, state: 'building' });
  await reapSupersededTemplates();
  expect(await stateOf(id)).toBe('building');
});
