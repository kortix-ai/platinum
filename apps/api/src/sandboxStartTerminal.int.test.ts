// A resident START publication may follow its claim's COMMIT on the same
// checkout, but never run after a refused/rolled-back claim or under another
// request's token. This suite owns real rows and retains the ordinary fallback.
import { afterAll, beforeAll, expect } from 'bun:test';
import { sql, type SQL } from 'drizzle-orm';
import { db } from './db/client';
import { claimResidentStart } from './sandboxStartClaim';
import { DB_READY, dbTest, intPg } from './test/integration';
import { makeHost, makeOrg, makeSandbox, makeTemplate, cleanupOrg } from './test/factories';

const pg = intPg();
let org = '', host = '', tpl = '';
const ids: string[] = [];
beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg); host = await makeHost(pg); tpl = await makeTemplate(pg);
});
afterAll(async () => {
  if (DB_READY) {
    await pg`DELETE FROM host_commands WHERE sandbox_id IN ${pg(ids)}`;
    await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
    await pg`DELETE FROM templates WHERE id = ${tpl}`;
    await pg`DELETE FROM hosts WHERE id = ${host}`;
    await cleanupOrg(pg, org);
  }
  await pg.end();
});
async function fixture(state = 'stopped') {
  const id = await makeSandbox(pg, { orgId: org, hostId: host, templateId: tpl }, { state });
  ids.push(id);
  return id;
}
const claim = (id: string) => sql`UPDATE sandboxes SET state = 'starting', lifecycle_claimed_at = now()
  WHERE id = ${id} AND state = 'stopped' AND deleted_at IS NULL
  RETURNING id, state, extract(epoch from lifecycle_claimed_at)::text AS claim_token`;
// The callback contract deliberately receives only a random commit marker, not
// an uncommitted row. The publication reads the committed owner itself. The
// real route must additionally validate its complete payload/admission inputs.
const publication = (id: string, cmd: string) => (token: string): SQL => sql`
  WITH owned AS MATERIALIZED (
    SELECT id FROM sandboxes WHERE id = ${id} AND state = 'starting' AND deleted_at IS NULL
      AND current_setting('pt.committed_audit', true) = ${token}
      AND current_setting('pt.start_claim', true) = ${token} || ':' || extract(epoch from lifecycle_claimed_at)::text
    FOR UPDATE NOWAIT
  ) INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, visibility_timeout_s, max_attempts)
    SELECT ${cmd}, ${host}, id, 'sandbox.start', '{}'::jsonb, 'pending', 120, 3 FROM owned RETURNING id`;
// Keep this proof runnable on the baseline, whose implementation ignores the
// optional fourth argument; absence is a behavioural failure, not a TS error.
type TerminalResult = Awaited<ReturnType<typeof claimResidentStart>> & { publication?: PromiseSettledResult<any[]> };
const terminalClaim = claimResidentStart as (id: string, q: SQL, ready: boolean,
  publication: (token: string) => SQL) => Promise<TerminalResult>;
const commands = async (id: string) => pg`SELECT id FROM host_commands WHERE sandbox_id = ${id}`;

dbTest('terminal START wave publishes only after its own durable claim and drains the checkout', async () => {
  const id = await fixture(), cmd = `cmd_terminal_${id}`;
  const out = await terminalClaim(id, claim(id), false, publication(id, cmd));
  expect(out.claimed).toHaveLength(1);
  expect(out.publication?.status).toBe('fulfilled');
  expect([...(await commands(id))]).toEqual([expect.objectContaining({ id: cmd })]);
  expect((await db.execute(sql`SELECT 1 AS clean`))[0]).toMatchObject({ clean: 1 });
});

dbTest('terminal START wave cannot borrow the prior checkout marker after a losing claim', async () => {
  const id = await fixture();
  await terminalClaim(id, claim(id), false, publication(id, `cmd_terminal_first_${id}`));
  const out = await terminalClaim(id, claim(id), false, publication(id, `cmd_terminal_loser_${id}`));
  expect(out.claimed).toHaveLength(0);
  expect(await commands(id)).toHaveLength(1);
});

dbTest('terminal START wave failure preserves the acknowledged claim and drains for fallback', async () => {
  const id = await fixture();
  const out = await terminalClaim(id, claim(id), false, () => sql`SELECT 1 / 0`);
  expect(out.claimed).toHaveLength(1);
  expect(out.publication?.status).toBe('rejected');
  expect((await pg`SELECT state FROM sandboxes WHERE id = ${id}`)[0]!.state).toBe('starting');
  expect(await commands(id)).toHaveLength(0);
  expect((await db.execute(sql`SELECT 1 AS clean`))[0]).toMatchObject({ clean: 1 });
});

dbTest('terminal START wave never publishes behind a failed claim transaction', async () => {
  const id = await fixture();
  const broken = sql`WITH changed AS (UPDATE sandboxes SET state = 'starting', lifecycle_claimed_at = now()
    WHERE id = ${id} RETURNING id) SELECT id, 'starting' AS state, 'bad' AS claim_token, 1 / 0 FROM changed`;
  await expect(terminalClaim(id, broken, false, publication(id, `cmd_terminal_failed_${id}`))).rejects.toThrow();
  expect((await pg`SELECT state FROM sandboxes WHERE id = ${id}`)[0]!.state).toBe('stopped');
  expect(await commands(id)).toHaveLength(0);
  expect((await db.execute(sql`SELECT 1 AS clean`))[0]).toMatchObject({ clean: 1 });
});

dbTest('terminal START wave contenders publish at most one command without holding an unrelated checkout', async () => {
  const id = await fixture();
  const all = await Promise.all(Array.from({ length: 20 }, (_, i) => terminalClaim(id, claim(id), false,
    publication(id, `cmd_terminal_burst_${i}_${id}`))));
  expect(all.filter(x => x.claimed.length)).toHaveLength(1);
  expect(await commands(id)).toHaveLength(1);
  expect((await db.execute(sql`SELECT 1 AS clean`))[0]).toMatchObject({ clean: 1 });
}, 30_000);
