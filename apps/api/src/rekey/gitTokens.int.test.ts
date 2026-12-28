// The kinds `app-source`, `release-source` and `git-connections` over a real Postgres. Run: bun test src/rekey/gitTokens.int.test.ts
import { afterAll, beforeAll, expect } from 'bun:test';
import { encrypt, encryptJson } from '../secrets';
import { DB_READY, dbTest } from '../test/integration';
import { KEYS, NOT_SEALED, RekeyRig, opens } from './testRig';

const NAMES = ['app-source', 'release-source', 'git-connections'], rig = new RekeyRig(NAMES[0]!), { pg } = rig, p = process.pid;
beforeAll(async () => { if (DB_READY) await rig.up(); }, 30_000);
afterAll(async () => { if (DB_READY) { for (const t of ['app_deployments', 'apps', 'git_connections']) await pg`DELETE FROM ${pg(t)} WHERE org_id = ${rig.org}`; await rig.down(); } }, 30_000);
const git = (token?: unknown) => ({ kind: 'git', repo: 'https://git.test/r', ref: 'main', ...(token === undefined ? {} : { token_enc: token }) });
const SOURCES = [git(encrypt('one')), git(encrypt('two')), git(), { ...git(), connection_id: 'gc_x' }, { kind: 'image', image: 'x:1' }, ...NOT_SEALED.map(git)];
const APP = 'github_app_installation', LOST: [string, unknown][] = [['pat', {}], ['pat', null], ['pat', undefined], [APP, null], [APP, []], [APP, true], [APP, 0], [APP, ''], [APP, { n: 'AAAA' }]];
const tables = () => Promise.all([pg`SELECT * FROM apps WHERE org_id = ${rig.org} ORDER BY slug`, pg`SELECT * FROM app_deployments WHERE org_id = ${rig.org} ORDER BY seq`, pg`SELECT * FROM git_connections WHERE org_id = ${rig.org} ORDER BY length(name), name`]);
const run = () => rig.run(NAMES);
const mine = (lines: string[], kind: string) => lines.filter((l) => l.startsWith(`UNREADABLE ${kind} `) && l.includes(`_${p}`)).length;

dbTest('the tokens in the sources of apps and releases and of connections open under the new key alone after a run, and nothing else changes', async () => {
  for (const [i, source] of SOURCES.entries()) {
    const n = 10 + i, app = `app_rkg${n}_${p}`;
    await pg`INSERT INTO apps (id, org_id, slug, source, port) VALUES (${app}, ${rig.org}, ${`rkg${n}-${p}`}, ${pg.json(source as any)}, 80)`;
    await pg`INSERT INTO app_deployments (id, app_id, org_id, seq, source, status, trigger) VALUES (${`dpl_rkg${n}_${p}`}, ${app}, ${rig.org}, ${n}, ${pg.json(source as any)}, 'superseded', 'manual')`;
  }
  const add = (n: number, kind: string, token: unknown) => pg`INSERT INTO git_connections (id, org_id, kind, name, token_enc) VALUES (${`gc_rkg${n}_${p}`}, ${rig.org}, ${kind}, ${`${n}`}, ${token === undefined ? null : JSON.stringify(token)}::text::jsonb)`;
  await add(1, 'pat', encryptJson({ pat: 'three' })); await add(2, 'github_app_installation', {}); await add(3, 'github_app_installation', undefined);
  // None of these may be without a token, or is what one without it has.
  for (const [i, [kind, token]] of LOST.entries()) await add(4 + i, kind, token);
  const was = await tables(), token = (t: any) => opens(t.source.token_enc);
  expect(was[0].slice(0, 2).map(token)).toEqual([null, null]);
  const r = await run(), [apps, releases, connections] = await tables();
  expect([r.err, ...NAMES.map((k) => mine(r.lines, k))]).toEqual(['', NOT_SEALED.length, NOT_SEALED.length, LOST.length]);
  for (const rows of [apps, releases]) expect(rows.slice(0, 2).map(token)).toEqual(['one', 'two']);
  expect(opens(connections[0]!.token_enc)).toBe('{"pat":"three"}');
  // The rest of those three, and all others as they were.
  const but = (rows: readonly any[], old: readonly any[], n: number, blind: (r: any) => any) => { expect(rows.slice(n)).toEqual(old.slice(n)); expect(rows.slice(0, n).map(blind)).toEqual(old.slice(0, n).map(blind)); };
  const source = (r: any) => ({ ...r, source: { ...r.source, token_enc: 0 } });
  but(apps, was[0], 2, source); but(releases, was[1], 2, source); but(connections, was[2], 1, (r) => ({ ...r, token_enc: 0 }));
  expect(opens(apps[0]!.source.token_enc, null, KEYS.old)).toBe(null);
  await run();
  expect(await tables()).toEqual([apps, releases, connections]);
}, 30_000);
