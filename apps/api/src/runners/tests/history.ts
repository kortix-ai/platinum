// A repository's test history follows it when it is renamed (service.ts
// renameHistory, inside the rename's transaction): uploads, results and
// upload tokens take the new name, and a test seen under both names keeps one
// row with the whole history (the old name's row merges into the new one's).

import { sql } from 'drizzle-orm';
import type { DbTx } from '../../db/global';
import type { db } from '../../db/client';

type Ex = typeof db | DbTx;

export async function renameTestHistory(ex: Ex, orgId: string, from: string, to: string): Promise<void> {
  // A test seen under both names keeps one row with the whole history.
  await ex.execute(sql`UPDATE runner_test_results r SET case_id = n.id
           FROM runner_test_cases o JOIN runner_test_cases n ON n.org_id = o.org_id AND n.repo = ${to} AND n.test_key = o.test_key
           WHERE r.case_id = o.id AND o.org_id = ${orgId} AND o.repo = ${from}`);
  await ex.execute(sql`UPDATE runner_test_cases n SET
           first_seen = LEAST(n.first_seen, o.first_seen), last_seen = GREATEST(n.last_seen, o.last_seen),
           runs = n.runs + o.runs, fails = n.fails + o.fails, skips = n.skips + o.skips, flakes = n.flakes + o.flakes,
           last_status = CASE WHEN o.last_seen > n.last_seen THEN o.last_status ELSE n.last_status END,
           last_message = CASE WHEN o.last_seen > n.last_seen THEN o.last_message ELSE n.last_message END,
           last_failure_at = GREATEST(n.last_failure_at, o.last_failure_at), last_flake_at = GREATEST(n.last_flake_at, o.last_flake_at),
           flaky_score = GREATEST(n.flaky_score, o.flaky_score), score_at = GREATEST(n.score_at, o.score_at),
           quarantined_at = COALESCE(n.quarantined_at, o.quarantined_at), quarantined_by = COALESCE(n.quarantined_by, o.quarantined_by)
         FROM runner_test_cases o
         WHERE o.org_id = ${orgId} AND o.repo = ${from} AND n.org_id = o.org_id AND n.repo = ${to} AND n.test_key = o.test_key`);
  await ex.execute(sql`DELETE FROM runner_test_cases o USING runner_test_cases n
           WHERE o.org_id = ${orgId} AND o.repo = ${from} AND n.org_id = o.org_id AND n.repo = ${to} AND n.test_key = o.test_key`);
  await ex.execute(sql`UPDATE runner_test_cases SET repo = ${to} WHERE org_id = ${orgId} AND repo = ${from}`);
  for (const t of ['runner_test_results', 'runner_test_uploads', 'runner_test_tokens']) {
    await ex.execute(sql`UPDATE ${sql.identifier(t)} SET repo = ${to} WHERE org_id = ${orgId} AND repo = ${from}`);
  }
}
