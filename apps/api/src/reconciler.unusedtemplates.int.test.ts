// Reaping never-used templates — the contingency for prebake churn.
//
// 2026-07-27: prod held 253 ready templates, 162 of which had NEVER booted a
// sandbox (142 `kortix-ppwarm-*`, from a prebake that bakes per project whether
// or not the project ever runs here). Deleting 137 by hand reclaimed 1.1 TB —
// and three more were queued within minutes. Manual cleanup is not a fix when
// the source keeps producing, so the sweep has to be automatic.
//
// It deprecates TEMPLATES, so the safety rails are the whole point of this file:
// a wrongly-reaped template breaks someone's builds. Every guard is asserted
// from the negative side — what it must NOT touch.
//
// Real Postgres; owns its fixtures; cleaned after.

import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from './test/factories';
import { reapNeverUsedTemplates } from './reconciler';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '';
const tplIds: string[] = [];
const sbxIds: string[] = [];

/** A template in `state`, created `daysOld` ago, optionally already used. */
async function tpl(opts: { state?: string; daysOld?: number; usedAt?: boolean } = {}): Promise<string> {
  // No org needed: the sweep is org-agnostic (a never-used template is dead
  // weight for every tenant), and the fixtures are cleaned up by id.
  const id = await makeTemplate(pg!);
  tplIds.push(id);
  await pg!`UPDATE templates
               SET state = ${opts.state ?? 'ready'},
                   created_at = now() - (${opts.daysOld ?? 30} || ' days')::interval,
                   last_used_at = ${opts.usedAt ? pg!`now()` : null}
             WHERE id = ${id}`;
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
  for (const id of sbxIds) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  for (const id of tplIds) await pg`DELETE FROM templates WHERE id = ${id}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await pg`DELETE FROM audit_events WHERE org_id = ${ORG}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

dbTest('a ready template never used for >7d is deprecated', async () => {
  const id = await tpl({ daysOld: 30 });
  await reapNeverUsedTemplates();
  expect(await stateOf(id)).toBe('deprecated');
});

dbTest('the name is freed so it can be rebuilt under the same name', async () => {
  const id = await tpl({ daysOld: 30 });
  const before = (await pg!`SELECT name FROM templates WHERE id = ${id}`)[0]!.name as string;
  await reapNeverUsedTemplates();
  const after = (await pg!`SELECT name FROM templates WHERE id = ${id}`)[0]!.name as string;
  expect(after).not.toBe(before);
  expect(after.startsWith(before)).toBe(true); // original preserved for audit
});

// ── everything below is a template that must SURVIVE ────────────────────────

dbTest('a template USED even once is never reaped, however old', async () => {
  const id = await tpl({ daysOld: 365, usedAt: true });
  await reapNeverUsedTemplates();
  expect(await stateOf(id)).toBe('ready');
});

dbTest('a template with a sandbox referencing it survives, even with last_used_at NULL', async () => {
  // Belt and braces: an old row could predate last_used_at being written. The
  // sandbox reference alone must protect it.
  const id = await tpl({ daysOld: 365 });
  const s = await makeSandbox(pg!, { orgId: ORG, templateId: id, hostId: HOST }, { state: 'stopped' });
  sbxIds.push(s);
  await reapNeverUsedTemplates();
  expect(await stateOf(id)).toBe('ready');
});

dbTest('a fresh never-used template is inside its grace window', async () => {
  const id = await tpl({ daysOld: 3 });
  await reapNeverUsedTemplates();
  expect(await stateOf(id)).toBe('ready');
});

dbTest('a LIVE BUILD is never touched', async () => {
  // The killer case: reaping a building row would abort a build in flight.
  const id = await tpl({ state: 'building', daysOld: 30 });
  await reapNeverUsedTemplates();
  expect(await stateOf(id)).toBe('building');
});

dbTest('failed and already-deprecated rows are left alone', async () => {
  const f = await tpl({ state: 'failed', daysOld: 30 });
  const d = await tpl({ state: 'deprecated', daysOld: 30 });
  await reapNeverUsedTemplates();
  expect(await stateOf(f)).toBe('failed');
  expect(await stateOf(d)).toBe('deprecated');
});

dbTest('the sweep is BOUNDED per tick — a big backlog drains, it does not stampede', async () => {
  // The lesson from the same day: an unbounded sweep enqueued 254 archives
  // against a host gate of 2 and turned healthy work into retry churn.
  const ids: string[] = [];
  for (let i = 0; i < 25; i++) ids.push(await tpl({ daysOld: 40 + i }));
  await reapNeverUsedTemplates();
  const states = await Promise.all(ids.map(stateOf));
  const reaped = states.filter(s => s === 'deprecated').length;
  expect(reaped).toBeLessThanOrEqual(20);
  expect(reaped).toBeGreaterThan(0);
  // A second tick continues the drain rather than stalling.
  await reapNeverUsedTemplates();
  const after = (await Promise.all(ids.map(stateOf))).filter(s => s === 'deprecated').length;
  expect(after).toBeGreaterThan(reaped);
});

dbTest('the current global browser templates are never reaped, however long unused; a previous recipe is', async () => {
  const { BROWSER_KINDS } = await import('./browsers/image');
  for (const { template: name, prefixes } of Object.values(BROWSER_KINDS)) {
    // Int files run in parallel: a browsers test may hold the live global row of this name (the
    // name is unique among live global rows). Only a row of our own is aged.
    const [live] = await pg!`SELECT id FROM templates WHERE org_id IS NULL AND name = ${name} AND state NOT IN ('deprecated', 'failed')`;
    let current: string | null = null;
    if (!live) {
      current = await tpl({ daysOld: 30 });
      await pg!`UPDATE templates SET name = ${name} WHERE id = ${current}`;
    }
    const previous = await tpl({ daysOld: 30 });
    await pg!`UPDATE templates SET name = ${`${prefixes[0]}00000000-${previous.slice(-8)}`} WHERE id = ${previous}`;
    await reapNeverUsedTemplates();
    if (current) expect(await stateOf(current)).toBe('ready');
    expect(await stateOf(previous)).toBe('deprecated');
  }
});
