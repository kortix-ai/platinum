// Seals the addresses and headers of log targets again while PT_SECRETS_KEY is being replaced (src/secrets.ts ROTATION).
// Run it on a control-plane box once every control plane has the new key and PT_SECRETS_PREVIOUS_KEY:
//   cd /opt/platinum/apps/api && set -a; . /etc/platinum.env; set +a; bun scripts/rekey-log-targets.ts
//
// A row that only the previous key opens is sealed under PT_SECRETS_KEY. Any other is left as it is, so a second run
// changes nothing, and one that was stopped halfway goes on. `rev` and `updated_at` stay, as the lines go where they went:
// the telemetry processes ask for the address once more, and a target that fails or is off does so as before.
//
// What is written was opened and compared first, and only if the row still holds what was read. It prints ids and counts,
// never an address or a header, nor the message of an error, which can quote the row. The last line says whether log targets still need another key than PT_SECRETS_KEY. The exit
// code is 0 only when they do not: a row that neither key opens may well be of an older key, or PT_SECRETS_PREVIOUS_KEY is
// not the one that was there before.
import { and, asc, eq, gt, sql } from 'drizzle-orm';
import { appLogTargets } from '../src/apps/schema';
import { secretsRotating } from '../src/secrets';

/** Rows at once: one is under 40 KB. */
const PAGE = Math.max(1, Number(process.env.REKEY_PAGE) || 200);
/** Why a row was not done, in words of this file. */
class Undone extends Error {}
/** What is said of any other error: its code, and never its message. One of the database can have the row in it. */
function told(e: any): string {
  if (e instanceof Undone) return e.message;
  const code = [e?.code, e?.cause?.code].find((c) => typeof c === 'string' && /^([0-9A-Z]{5}|E[A-Z]+|CONNECT[A-Z_]+)$/.test(c));
  return `an error${code ? ` with the code ${code}` : ''}. Its message can quote the row, so it is not shown`;
}
const stop = (e: unknown): never => { console.error(`STOPPED: ${told(e)}`); process.exit(3); };
process.on('uncaughtException', stop); process.on('unhandledRejection', stop);
// Only now what reads the address of the database: the error of one that is wrong has all of it, the password too.
const { dbGlobal } = await import('../src/db/global').catch(stop);
const { openTo, sealTo, sealedWith } = await import('../src/apps/logTargets').catch(stop);

let rotating = false;
try { rotating = secretsRotating(); } catch { console.error('PT_SECRETS_KEY is missing, or one of the two keys is not 64 hex digits, or both are the same'); process.exit(2); }
if (!rotating) console.log('PT_SECRETS_PREVIOUS_KEY is not set: this only looks whether PT_SECRETS_KEY opens every row');
const n = { rekeyed: 0, current: 0, raced: 0, failed: 0, unreadable: 0 };
type Row = Pick<typeof appLogTargets.$inferSelect, 'id' | 'orgId' | 'secretEnc'>;

async function rekey(t: Row): Promise<void> {
  const key = sealedWith(t);
  if (key === 'current') { n.current++; return; }
  if (!key) { n.unreadable++; console.log(`UNREADABLE ${t.id}: neither key opens it`); return; }
  try {
    const to = openTo(t);
    if (!to) throw new Undone('it is not an address');
    const secretEnc = sealTo(to, t), next = { ...t, secretEnc };
    if (sealedWith(next) !== 'current' || !Bun.deepEquals(openTo(next), to)) throw new Undone('what was sealed is not what was opened');
    const [done] = await dbGlobal.update(appLogTargets).set({ secretEnc })
      .where(and(eq(appLogTargets.id, t.id), sql`${appLogTargets.secretEnc} = ${JSON.stringify(t.secretEnc)}::jsonb`)).returning({ id: appLogTargets.id });
    if (done) { n.rekeyed++; console.log(`rekeyed ${t.id}`); }
    else { n.raced++; console.log(`raced ${t.id}: changed or deleted since it was read, left as it is`); }
  } catch (e) { n.failed++; console.log(`FAILED ${t.id}: ${told(e)}`); }
}

let rows: Row[], after = '';
do {
  rows = await dbGlobal.select({ id: appLogTargets.id, orgId: appLogTargets.orgId, secretEnc: appLogTargets.secretEnc })
    .from(appLogTargets).where(gt(appLogTargets.id, after)).orderBy(asc(appLogTargets.id)).limit(PAGE);
  for (const t of rows) await rekey(t);
  after = rows.at(-1)?.id ?? after;
} while (rows.length === PAGE);

const all = Object.values(n).reduce((a, b) => a + b, 0), again = n.raced + n.failed;
console.log(`${all} log targets: ${n.rekeyed} rekeyed, ${n.current} were under PT_SECRETS_KEY, ${n.raced} raced, ${n.failed} failed, ${n.unreadable} that neither key opens`);
if (n.unreadable) console.log(`KEEP EVERY OLD KEY: ${n.unreadable} cannot be read here. Is PT_SECRETS_PREVIOUS_KEY the key that was there before? If it is, only their owners can set these again`);
if (again) console.log(`KEEP THE PREVIOUS KEY: ${again} may still be sealed under it. Run this again`);
if (!n.unreadable && !again) console.log('PT_SECRETS_KEY opens every log target. This says nothing of what else is sealed under the previous key');
process.exit(n.unreadable || again ? 1 : 0);
