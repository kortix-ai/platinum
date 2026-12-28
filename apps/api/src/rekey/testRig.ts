// For the tests of kinds/*: scripts/rekey-secrets.ts as an operator runs it, on a control plane of a second region, whose
// database role may not write its own copy of a global table (scripts/regional-grants.ts).
import { randomBytes } from 'node:crypto';
import { url } from '../db/client';
import { type EncryptedSecret, type SecretKeys, openSealed, parseSecretKeys } from '../secrets';
import { cleanupOrg, makeOrg } from '../test/factories';
import { intPg } from '../test/integration';

// This process seals the rows, and reads its key only once: with another suite in it, that one's stays.
const OLD = process.env.PT_SECRETS_KEY ||= randomBytes(32).toString('hex'), NEW = randomBytes(32).toString('hex'), api = `${import.meta.dir}/../..`;
/** The key everything was sealed under, and the new one with and without it. */
export const KEYS = { old: { PT_SECRETS_KEY: OLD }, rotating: { PT_SECRETS_KEY: NEW, PT_SECRETS_PREVIOUS_KEY: OLD }, settled: { PT_SECRETS_KEY: NEW }, wrong: { PT_SECRETS_KEY: NEW, PT_SECRETS_PREVIOUS_KEY: randomBytes(32).toString('hex') } };

/** What is there where a sealed value belongs, and is none. A JSON null is not the same as nothing. */
export const NOT_SEALED = [null, false, 0, '', {}, { n: 'AAAA' }, 'x'];

/** What a control plane that has only this key reads, or null. */
export function opens(enc: EncryptedSecret | null, aad: Buffer | null = null, keys: Record<string, string> = KEYS.settled): string | null {
  try { return openSealed(enc!, aad, parseSecretKeys(keys) as SecretKeys); } catch { return null; }
}
export type Ran = { code: number; err: string; lines: string[]; n: Record<'current' | 'previous' | 'unreadable', number> };

export class RekeyRig {
  pg = intPg(3); org = ''; kind: string;
  private role = `pt_regional_rk_${process.pid}`;
  constructor(kind: string) { this.kind = kind; }
  async up(): Promise<void> {
    this.org = await makeOrg(this.pg);
    await this.pg.unsafe(`CREATE ROLE ${this.role} LOGIN PASSWORD 'rekey-test'; GRANT USAGE ON SCHEMA public TO ${this.role}; GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${this.role}`);
    const revoke = Bun.spawnSync([process.execPath, `${api}/scripts/regional-grants.ts`, 'revoke', this.role], { stdout: 'pipe', stderr: 'pipe' });
    if (revoke.exitCode) throw new Error(`regional-grants failed: ${revoke.stderr}`);
    await this.pg.unsafe(revoke.stdout.toString());
  }
  async down(): Promise<void> {
    await cleanupOrg(this.pg, this.org);
    await this.pg.unsafe(`DROP OWNED BY ${this.role}; DROP ROLE ${this.role}`);
    await this.pg.end();
  }
  start(args: string[] = [], keys: Record<string, string> = KEYS.rotating, page?: number) {
    const { PT_SECRETS_KEY: _, PT_SECRETS_PREVIOUS_KEY: __, ...env } = process.env, regional = new URL(url);
    regional.username = this.role; regional.password = 'rekey-test';
    return Bun.spawn([process.execPath, 'scripts/rekey-secrets.ts', ...(args.some((a) => !a.startsWith('--')) ? args : [...args, this.kind])], {
      cwd: api, stdout: 'pipe', stderr: 'pipe', env: { ...env, DATABASE_URL: regional.toString(), PT_DATABASE_URL_GLOBAL: url, PT_REGION: 'us-east', PT_HOME_REGION: 'eu-west', ...(page ? { REKEY_PAGE: `${page}` } : {}), ...keys },
    });
  }
  async ended(c: ReturnType<RekeyRig['start']>): Promise<Ran> {
    const [out, err, code] = await Promise.all([new Response(c.stdout).text(), new Response(c.stderr).text(), c.exited]);
    const lines = out.trim().split('\n').filter((l) => !l.startsWith('[db] '));
    const n = lines.flatMap((l) => l.match(`^${this.kind}: (\\d+) under PT_SECRETS_KEY, (\\d+) still under the previous key, (\\d+) that neither`)?.slice(1) ?? []);
    return { code, err, lines, n: { current: Number(n[0]), previous: Number(n[1]), unreadable: Number(n[2]) } };
  }
  run(args?: string[], keys?: Record<string, string>, page?: number): Promise<Ran> { return this.ended(this.start(args, keys, page)); }
  /** Resolves once the script waits for a row of `table` that somebody else holds. */
  async waits(table: string): Promise<void> {
    for (let i = 0; i < 300; i++, await Bun.sleep(50)) {
      const [{ n }] = await this.pg`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE ${`update "${table}"%`}` as any;
      if (n) return;
    }
    throw new Error('the script never came to that row');
  }
}
