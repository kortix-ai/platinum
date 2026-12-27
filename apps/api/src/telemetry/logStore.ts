// Where a VM's log goes on, for the reader that takes over from another box:
// written down by the log reader, and asked for by it. Both with the write
// login, which reads this table of all orgs and no line (clickhouse/0004).
import { insert, statement } from './http';
import type { FeedVm } from './logReader';
import type { ProgressRow } from './rows';

const TIMEOUT_MS = 6_000;
/** Progress rows expire after eight days, and so do the lines they were about. */
const DAYS_BACK = 9, DAY_MS = 86_400_000;

/**
 * The newest log file of that boot (logReader.ts anew), and the byte before which everything of it is stored or was left
 * out. 0: nobody is known to have read it. `was`: only then, how far the file before it was read (logReader.ts Cursor.was).
 */
export async function progressOf(vm: Pick<FeedVm, 'org' | 'app' | 'sandbox'>, boot: string, signal?: AbortSignal, now = Date.now()): Promise<{ boot: string; to: number; was: number }> {
  const text = await statement(process.env.PT_TELEMETRY_WRITE_URL!, `SELECT boot, max(done_to) AS done, if(done = 0, max(emptied_from), 0) FROM app_log_progress
WHERE org_id = {org:String} AND app_id = {app:String} AND sandbox_id = {sandbox:String} AND startsWith(boot, {boot:String}) AND ts >= {since:DateTime('UTC')} AND ts < {until:DateTime('UTC')}
GROUP BY boot ORDER BY length(boot) DESC, boot DESC LIMIT 1 FORMAT TSVRaw`, {
    params: { org: vm.org, app: vm.app, sandbox: vm.sandbox, boot, since: new Date(now - DAYS_BACK * DAY_MS), until: new Date(now + DAY_MS) },
    settings: { readonly: 1, max_execution_time: 5, max_threads: 2 }, timeoutMs: TIMEOUT_MS, signal,
  });
  const [name, to, was] = text.trim().split('\t');
  return name ? { boot: name, to: Number(to), was: Number(was) } : { boot, to: 0, was: 0 };
}

/** Not over the spool: only the newest matters, and it is written again half a minute later. */
export const writeProgress = (rows: readonly ProgressRow[]): Promise<unknown> =>
  insert(process.env.PT_TELEMETRY_WRITE_URL!, 'INSERT INTO app_log_progress FORMAT JSONEachRow', {
    body: rows.map((r) => JSON.stringify(r)).join('\n'), settings: { async_insert: 0, date_time_input_format: 'best_effort' }, timeoutMs: TIMEOUT_MS,
  });
