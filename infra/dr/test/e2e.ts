// End-to-end test of dr-sync against two local MinIO servers (test/minio.sh):
// a fake region bucket (platinum-production, prefix prod) and a versioned DR
// bucket (pt-dr, prefix dr). Run through test/e2e.sh. Exit 0 iff every check passed.
import { join } from 'node:path';
import { copyFileSync, chmodSync, existsSync, rmSync, readFileSync } from 'node:fs';
import { side, put, putParts, refresh, rm, head, listing, allVersions, rnd, type Side, type Ver } from './s3util.ts';
import { encodeEnvelope } from '../lib/formats.ts';
import { encodeIndexRoot, encodeMapSegment, encodeRecipe, imageJson, sha256, casManifest } from './fixtures.ts';

const HERE = import.meta.dir;
const ROOT = join(HERE, '..');
const RUN = join(HERE, 'run');
const STATE = join(RUN, 'state');
const MINAGE_S = Number(process.env.PTDR_E2E_MINAGE_S ?? 15);
const MiB = 1 << 20;
const DRROOT = 'dr/eu/';

const src = side(join(RUN, 'src.env'));
const dst = side(join(RUN, 'dst.env'));
const restore = side(join(RUN, 'restore.env'));

let pass = 0, fail = 0;
function check(name: string, ok: boolean, detail = '') {
  if (ok) pass++; else fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const setEq = (a: Iterable<string>, b: Iterable<string>) => { const x = [...a].sort(), y = [...b].sort(); return x.length === y.length && x.every((v, i) => v === y[i]); };
const diff = (a: Iterable<string>, b: Set<string>) => [...a].filter((k) => !b.has(k));

type Sync = { code: number; out: any; err: string; run: any };
async function sync(args: string[], env: Record<string, string> = {}): Promise<Sync> {
  const p = Bun.spawn(['bun', join(ROOT, 'dr-sync.ts'), '--region', 'eu', '--source-env', join(RUN, 'src.env'), '--target-env', join(RUN, 'dst.env'),
    '--state-dir', STATE, '--min-age', `${MINAGE_S}s`, '--buffer-mib', '8', '--quiet', ...args],
  { env: { PATH: process.env.PATH!, HOME: process.env.HOME ?? '/tmp', PT_DR_ENABLED: '1', ...env }, stdout: 'pipe', stderr: 'pipe' });
  const [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
  let parsed: any = null; try { parsed = JSON.parse(out.trim().split('\n').at(-1) ?? ''); } catch {}
  let run: any = null; if (parsed?.runFile && existsSync(parsed.runFile)) run = JSON.parse(readFileSync(parsed.runFile, 'utf8'));
  if (process.env.PTDR_E2E_VERBOSE) console.error(err);
  return { code, out: parsed, err, run };
}
const total = (run: any, metric: string) => Object.values(run?.counts?.byRule ?? {}).reduce((n: number, r: any) => n + (r[metric]?.keys ?? 0), 0);
const rule = (run: any, id: string, metric: string) => run?.counts?.byRule?.[id]?.[metric]?.keys ?? 0;

// ---------------------------------------------------------------- the fake region

type Expect = 'immutable' | 'mutable' | 'exclude';
const expectOf = new Map<string, Expect>();
const etagOf = new Map<string, string>();
async function seed(key: string, cls: Expect, body: Uint8Array | string, extra: Record<string, any> = {}) {
  etagOf.set(key, await put(src, key, body, extra)); expectOf.set(key, cls);
}
async function seedParts(key: string, cls: Expect, lens: number[]) { etagOf.set(key, await putParts(src, key, lens)); expectOf.set(key, cls); }
async function chunk(prefix = 'prod/chunks', cls: Expect = 'immutable') {
  const raw = rnd(4096); const sha = sha256(raw);
  const key = `${prefix}/${sha.slice(0, 2)}/${sha}`;
  await seed(key, cls, encodeEnvelope(raw));
  return { key, sha };
}
async function volObj(org: string, kind: string, raw: Uint8Array, cls: Expect) {
  const sha = sha256(raw);
  const key = `prod/vol/${org}/${kind}/${sha.slice(0, 2)}/${sha}`;
  await seed(key, cls, kind === 'packs' ? raw : encodeEnvelope(raw));
  return { key, sha };
}

async function seedOld() {
  const chunks = [];
  for (let i = 0; i < 40; i++) chunks.push(await chunk());
  for (let i = 0; i < 8; i++) await chunk('prod/chunks-trash', 'exclude');
  await seed('prod/gc-state/state.json', 'exclude', '{"pass":1}');
  for (let i = 0; i < 3; i++) await seed(`build-contexts/ctx-${i}.tar`, 'exclude', rnd(700));
  await seed('prod/migration/marker', 'exclude', 'm');
  await seed('prod/bench-tmp/x', 'exclude', 'b');
  // template: a mutable manifest naming immutable chunks
  await seed('prod/templates/tpl_1/manifest.json', 'mutable', JSON.stringify(casManifest(chunks.slice(0, 5).map((c) => c.sha), 4096, 5 * 4096)),
    { ContentType: 'application/json', Metadata: { 'pt-template': 'tpl_1' } });
  // a stop generation (immutable) and legacy fixed keys (mutable)
  const gen = `1734000000000-${'ab'.repeat(16)}`;
  const g = `prod/vms/sbx_1/generations/${gen}`;
  await seed(`${g}/rootfs.manifest`, 'immutable', JSON.stringify(casManifest(chunks.slice(5, 8).map((c) => c.sha), 4096, 3 * 4096)));
  await seed(`${g}/memory.manifest`, 'immutable', JSON.stringify(casManifest(chunks.slice(8, 10).map((c) => c.sha), 4096, 2 * 4096)));
  await seed(`${g}/sidecar.tar`, 'immutable', rnd(2048), { ContentType: 'application/x-tar' });
  await seed(`${g}/resume-v2.json`, 'immutable', JSON.stringify({ version: 2, sandboxId: 'sbx_1', generation: gen }), { ContentType: 'application/json' });
  await seed('prod/vms/sbx_2/rootfs.manifest', 'mutable', JSON.stringify(casManifest([chunks[11]!.sha], 4096, 4096)));
  // backups/archives: the three multipart shapes, and a single PUT above --buffer-mib (streamed)
  await seedParts('prod/backups/sbx_1.tar.zst', 'mutable', [5 * MiB, 5 * MiB, 2 * MiB]);            // Bun/aws-sdk 5 MiB parts
  await seedParts('prod/backups/sbx_2.tar.zst', 'mutable', [64 * MiB, 6 * MiB]);                      // minio-go 64 MiB parts
  await seedParts('prod/backups/sbx_3.tar.zst', 'mutable', [6 * MiB, 5 * MiB, 5 * MiB]);              // NON-uniform parts
  await seedParts('prod/backups/sbx_5.tar.zst', 'mutable', [100 * 1024]);                             // one-part "-1" under 5 MiB
  await seed('prod/archives/sbx_4.tar.zst', 'mutable', rnd(12 * MiB), { ContentType: 'application/zstd' }); // streamed (> 8 MiB buffer)
  // volumes
  const blocks = [];
  for (let i = 0; i < 4; i++) blocks.push(await volObj('org_1', 'blocks', rnd(8192), 'immutable'));
  const map1 = await volObj('org_1', 'maps', encodeMapSegment([blocks[0]!.sha, null, blocks[1]!.sha]), 'immutable');
  await volObj('org_1', 'maps', encodeMapSegment([blocks[2]!.sha, blocks[3]!.sha]), 'immutable');
  const page = await volObj('org_1', 'idx', rnd(1024), 'immutable');
  await volObj('org_1', 'idx', rnd(1024), 'immutable');
  const pack = await volObj('org_1', 'packs', rnd(3000), 'immutable');
  await volObj('org_1', 'recipes', encodeRecipe([pack.sha]), 'mutable');
  await volObj('_platform', 'blocks', rnd(4096), 'immutable');
  const cd = 'prod/vol/org_1/vol_1/commits/vc_1/';
  await seed(`${cd}image.json`, 'mutable', imageJson([map1.sha]));
  await seed(`${cd}index.bin`, 'mutable', encodeEnvelope(encodeIndexRoot([page.sha], [])));
  await seed(`${cd}commit.json`, 'mutable', '{"id":"vc_1"}');
  await seed('prod/vol/org_1/vol_1/tags.json', 'mutable', '{}');
  await seed(`prod/vol/org_1/trash/blocks/${sha256('t')}`, 'exclude', 'trash');
  await seed('prod/vol/_platform/trash/maps/x', 'exclude', 'trash');
  await seed('prod/vol/_trash/commits/2026-12-01/org_1/vol_1/vc_0/p1/commit.json', 'exclude', '{}');
  await seed(`prod/sharedfspacks/aa/${sha256('p')}`, 'immutable', rnd(512));
  await seed(`prod/sharedfsrecipes/aa/${sha256('r')}`, 'mutable', rnd(64));
  // root prefixes
  await seed('orgs/org_1/workers/w1/r2/trash/file.txt', 'mutable', 'customer data in a folder named trash');
  await seed('orgs/org_1/workers/w1/kv/data', 'mutable', rnd(300));
  await seed('data/fdb/log-1', 'mutable', rnd(100));
  await seed('backups/prod-fdb-backup-us1/snap', 'mutable', rnd(100));
  await seed('platinum-preservation-v1/x', 'mutable', 'p');
  // key-order corner cases and a directory marker
  for (const k of ['A', 'a', 'a b', 'a-b', 'a_b', 'é', 'éd/x', '', '😀', '中文']) await seed(`prod/misc/${k}`, 'mutable', `v-${k}`);
  await seed('prod/dirmark/', 'mutable', '', { ContentType: 'application/x-directory' });
  return { chunks, blocks };
}

async function seedYoung(n: number) {
  const out: string[] = [];
  for (let i = 0; i < n; i++) out.push((await chunk()).key);
  return out;
}

// ---------------------------------------------------------------- checks

async function drState() {
  const l = await listing(dst, DRROOT, DRROOT);
  for (const k of [...l.keys()]) if (/^(db|runs|state)\//.test(k)) l.delete(k);
  return l;
}
function expectedInDr(deferred: Set<string>, extraGone: Set<string> = new Set()) {
  const out = new Set<string>();
  for (const [k, c] of expectOf) if (c !== 'exclude' && !deferred.has(k)) out.add(k);
  for (const k of extraGone) out.add(k);
  return out;
}
async function noDeleteMarkersAndSuperset(before: Ver[], label: string) {
  const now = await allVersions(dst, DRROOT);
  check(`${label}: the DR bucket has no delete markers`, now.every((v) => !v.deleteMarker), `${now.filter((v) => v.deleteMarker).length} markers`);
  const ids = new Set(now.map((v) => `${v.key}\0${v.versionId}`));
  const lost = before.filter((v) => !ids.has(`${v.key}\0${v.versionId}`));
  check(`${label}: every DR object version from before is still there`, lost.length === 0, lost.slice(0, 3).map((v) => v.key).join(' '));
  return now;
}

async function main() {
  rmSync(STATE, { recursive: true, force: true });
  console.log(`== dr-sync e2e ${new Date().toISOString()} · min-age ${MINAGE_S}s`);

  // ---- 0. refusals and dry run (nothing may be written) ----
  {
    const p = Bun.spawn(['bun', join(ROOT, 'dr-sync.ts'), '--region', 'eu', '--source-env', join(RUN, 'src.env'), '--target-env', join(RUN, 'dst.env'), '--state-dir', STATE],
      { env: { PATH: process.env.PATH! }, stdout: 'pipe', stderr: 'pipe' });
    const [code, err] = await Promise.all([p.exited, new Response(p.stderr).text()]);
    check('off by default: a run without PT_DR_ENABLED=1 refuses (exit 2)', code === 2 && /OFF by default/.test(err), `exit ${code}`);
    copyFileSync(join(RUN, 'src.env'), join(RUN, 'bad.env')); chmodSync(join(RUN, 'bad.env'), 0o644);
    const r = await sync(['--source-env', join(RUN, 'bad.env')]);
    check('a 0644 credential file is refused', r.code !== 0 && /refusing credential file/.test(r.err), `exit ${r.code}`);
    rmSync(join(RUN, 'bad.env'));
    const u = await sync(['--target-env', join(RUN, 'dst-unversioned.env')]);
    check('an unversioned DR bucket is refused (exit 2)', u.code === 2 && /versioning/.test(u.err), `exit ${u.code}`);
  }

  const t0 = Date.now();
  const { chunks, blocks } = await seedOld();
  const dry = await sync(['--dry-run'], { PT_DR_ENABLED: '' });
  const afterDry = await listing(dst, '');
  check('dry run works without PT_DR_ENABLED and writes nothing to the DR bucket', dry.code === 0 && afterDry.size === 0, `exit ${dry.code}, ${afterDry.size} objects`);
  const nExcl = [...expectOf.values()].filter((c) => c === 'exclude').length;
  console.log(`      seeded ${expectOf.size} objects (${nExcl} to exclude)`);

  // ---- 1. first run: old objects copied, young immutable deferred ----
  await sleep(Math.max(0, t0 + (MINAGE_S + 3) * 1000 - Date.now()));
  const young1 = await seedYoung(6);
  const youngBlock = await volObj('org_1', 'blocks', rnd(8192), 'immutable');
  const youngMap = await volObj('org_1', 'maps', encodeMapSegment([youngBlock.sha]), 'immutable');
  const youngAll = new Set([...young1, youngBlock.key, youngMap.key]);
  const tYoung = Date.now();
  const r1 = await sync([]);
  check('run 1 exit 0, status complete', r1.code === 0 && r1.run?.status === 'complete', `exit ${r1.code} ${r1.run?.status} ${r1.code ? r1.err.slice(-400) : ''}`);
  let dr = await drState();
  const want1 = expectedInDr(youngAll);
  check('run 1: DR holds exactly every non-excluded source key except the young immutable ones', setEq(dr.keys(), want1),
    `missing ${diff(want1, new Set(dr.keys())).slice(0, 3).join(' ')} extra ${diff(dr.keys(), want1).slice(0, 3).join(' ')}`);
  check('run 1: nothing excluded was copied (chunks-trash, gc-state, build-contexts, migration, bench-tmp, vol trash)', [...dr.keys()].every((k) => expectOf.get(k) !== 'exclude'));
  check('run 1: a customer folder named trash/ under orgs/ IS copied', dr.has('orgs/org_1/workers/w1/r2/trash/file.txt'));
  const badEtag = [...dr].filter(([k, v]) => etagOf.get(k) !== v.etag);
  check('run 1: every DR ETag equals the source ETag (incl. 5 MiB, 64 MiB, non-uniform and one-part multipart, streamed single PUT)', badEtag.length === 0, badEtag.slice(0, 3).map(([k, v]) => `${k} ${v.etag} != ${etagOf.get(k)}`).join(' '));
  check('run 1: multipart ETags reproduced', ['sbx_1', 'sbx_2', 'sbx_3', 'sbx_5'].every((s) => dr.get(`prod/backups/${s}.tar.zst`)?.etag === etagOf.get(`prod/backups/${s}.tar.zst`)),
    ['sbx_1', 'sbx_2', 'sbx_3', 'sbx_5'].map((s) => dr.get(`prod/backups/${s}.tar.zst`)?.etag).join(' '));
  check('run 1: deferred = the 8 young immutable objects; unreproducible = 0', total(r1.run, 'deferred') === youngAll.size && total(r1.run, 'unreproducible') === 0,
    `deferred ${total(r1.run, 'deferred')} unreproducible ${total(r1.run, 'unreproducible')}`);
  check('run 1: excluded count = every excluded source key the listing reached', total(r1.run, 'excluded') <= nExcl && rule(r1.run, 'chunks-trash', 'source') === 0,
    `excluded listed ${total(r1.run, 'excluded')} of ${nExcl} (pruned prefixes are not listed at all)`);
  const h = await head(dst, `${DRROOT}prod/templates/tpl_1/manifest.json`);
  check('run 1: Content-Type and user metadata carried; dr-src-etag names the source version',
    h?.contentType === 'application/json' && h?.meta['pt-template'] === 'tpl_1' && h?.meta['dr-src-etag'] === etagOf.get('prod/templates/tpl_1/manifest.json'), JSON.stringify(h?.meta));
  check('run 1: restore point and age ledger written to the DR bucket', !!(await head(dst, `${DRROOT}runs/${r1.run?.runId}.json`)) && !!(await head(dst, `${DRROOT}state/age-ledger.bin`)));
  let vers = await noDeleteMarkersAndSuperset([], 'run 1');

  // ---- 2. second run right away: copies nothing ----
  const r2 = await sync([]);
  check('run 2 (immediately): copies 0, young ones still deferred, rest same', r2.code === 0 && total(r2.run, 'copied') === 0 && total(r2.run, 'deferred') === youngAll.size && total(r2.run, 'same') === want1.size,
    `copied ${total(r2.run, 'copied')} deferred ${total(r2.run, 'deferred')} same ${total(r2.run, 'same')}/${want1.size}`);
  check('run 2: the age ledger carried run 1 (ledgerContinuous)', r2.run?.consistency?.ledgerContinuous === true && r2.run?.ageGate?.ledger?.entriesBefore === youngAll.size);

  // ---- 3. mutate: overwrite mutable, overwrite immutable, delete both kinds, new young, refresh a deferred one ----
  await sleep(Math.max(0, tYoung + (MINAGE_S + 2) * 1000 - Date.now()));
  const tplOld = etagOf.get('prod/templates/tpl_1/manifest.json')!;
  await seed('prod/templates/tpl_1/manifest.json', 'mutable', JSON.stringify({ ...casManifest([chunks[0]!.sha], 4096, 4096), rebuilt: true }), { ContentType: 'application/json' });
  const blockKey = blocks[0]!.key; const blockOld = etagOf.get(blockKey)!;
  await put(src, blockKey, encodeEnvelope(rnd(8192))); // same key, other bytes: must NOT reach DR
  await rm(src, 'prod/vms/sbx_2/rootfs.manifest', chunks[39]!.key);
  const gone = new Set(['prod/vms/sbx_2/rootfs.manifest', chunks[39]!.key]);
  for (const k of gone) expectOf.delete(k);
  const hot = young1[0]!;
  await refresh(src, hot); // a dedupe hit: LastModified = now, same ETag
  const hotLm = (await head(src, hot))!.lm;
  const young3 = new Set(await seedYoung(3));
  const r3 = await sync([]);
  dr = await drState();
  check('run 3 exit 0', r3.code === 0, `exit ${r3.code} ${r3.code ? r3.err.slice(-300) : ''}`);
  check(`run 3: the 8 run-1 young objects are copied now that they are ${MINAGE_S}s old, + the changed template = 9 copies`, total(r3.run, 'copied') === youngAll.size + 1,
    `copied ${total(r3.run, 'copied')}`);
  check('run 3: the refreshed hot chunk was copied although its LastModified is fresh (age ledger)', dr.has(hot) && Date.now() - hotLm < MINAGE_S * 1000, `LM age ${Math.round((Date.now() - hotLm) / 1000)}s`);
  check('run 3: the 3 new young chunks are deferred', total(r3.run, 'deferred') === 3 && [...young3].every((k) => !dr.has(k)), `deferred ${total(r3.run, 'deferred')}`);
  check('run 3: an immutable key rewritten at the source is NOT overwritten in DR (immutable-differs 1)', rule(r3.run, 'vol-blocks', 'immutable-differs') === 1 && dr.get(blockKey)?.etag === blockOld);
  check('run 3: keys deleted at the source stay in DR (gone-from-source 2)', total(r3.run, 'gone-from-source') === 2 && [...gone].every((k) => dr.has(k)));
  const tplVers = (await allVersions(dst, `${DRROOT}prod/templates/tpl_1/manifest.json`)).filter((v) => !v.deleteMarker);
  check('run 3: the overwritten mutable key has both versions in DR (versioning keeps history)', tplVers.length === 2 && tplVers.some((v) => v.etag === tplOld) && tplVers.some((v) => v.latest && v.etag === etagOf.get('prod/templates/tpl_1/manifest.json')));
  vers = await noDeleteMarkersAndSuperset(vers, 'run 3');

  // ---- 4. again: nothing new ----
  const r4 = await sync([]);
  check('run 4 (immediately): copies 0, the 3 young still deferred', r4.code === 0 && total(r4.run, 'copied') === 0 && total(r4.run, 'deferred') === 3, `copied ${total(r4.run, 'copied')} deferred ${total(r4.run, 'deferred')}`);

  // ---- 5. listing out of order aborts the run ----
  const r5 = await sync([], { TEST_DR_DISORDER: 'source' });
  check('a source LIST out of UTF-8 order aborts the run (exit 3, status aborted)', r5.code === 3 && /out of UTF-8 binary order/.test(r5.err), `exit ${r5.code}`);
  const r5b = await sync([]);
  check('after an aborted run, a new run refuses until --resume or --abandon (exit 2)', r5b.code === 2 && /--resume/.test(r5b.err), `exit ${r5b.code}`);
  const r5c = await sync(['--abandon']);
  check('--abandon starts over and completes', r5c.code === 0 && r5c.run?.status === 'complete', `exit ${r5c.code}`);
  check('the aborted run merged (not replaced) the age ledger: the 3 young keys kept their first sighting',
    r5c.run?.ageGate?.ledger?.entriesBefore >= 3, `entries before ${r5c.run?.ageGate?.ledger?.entriesBefore}`);

  // ---- 6. a source top-level name the DR layout reserves ----
  await put(src, 'runs/evil.json', '{}');
  const r6 = await sync([]);
  check('a source key under a reserved DR name (runs/) aborts the run (exit 3)', r6.code === 3 && /reserve/.test(r6.err), `exit ${r6.code}`);
  await rm(src, 'runs/evil.json');

  // ---- 7. crash and --resume ----
  const newKeys = ['prod/templates/tpl_9/manifest.json', 'orgs/org_2/workers/w/kv/a', 'prod/misc/zz', 'prod/archives/sbx_9.tar.zst', 'data/fdb/log-2'];
  for (const k of newKeys) await seed(k, 'mutable', rnd(1000));
  const r7 = await sync([], { TEST_DR_CRASH_AFTER_SHARDS: '3' });
  check('crash after 3 shards (exit 9)', r7.code === 9, `exit ${r7.code}`);
  const r7b = await sync(['--resume']);
  dr = await drState();
  check('--resume finishes the run: every shard done, the new keys are in DR', r7b.code === 0 && r7b.run?.sync?.shardsDone === r7b.run?.sync?.shards && newKeys.every((k) => dr.get(k)?.etag === etagOf.get(k)),
    `exit ${r7b.code} shards ${r7b.run?.sync?.shardsDone}/${r7b.run?.sync?.shards}`);
  const r7c = await sync([]);
  check('after the resumed run: copies 0', r7c.code === 0 && total(r7c.run, 'copied') === 0, `copied ${total(r7c.run, 'copied')}`);
  vers = await noDeleteMarkersAndSuperset(vers, 'after resume');

  // ---- 7b. a crashed --prefix run resumed with a bare --resume stays partial ----
  for (const k of ['prod/misc/p1', 'prod/misc/éd/p2']) await seed(k, 'mutable', rnd(100));
  const p1 = await sync(['--prefix', 'prod/misc/', '--concurrency', '1'], { TEST_DR_CRASH_AFTER_SHARDS: '1' });
  const p2 = await sync(['--resume', '--prefix', 'prod/']);
  const p3 = await sync(['--resume']);
  check('a --prefix run crashes; --resume with another --prefix is refused; a bare --resume finishes it as partial and does NOT replace the age ledger',
    p1.code === 9 && p2.code === 2 && p3.code === 0 && p3.run?.status === 'partial' && p3.run?.ageGate?.ledger?.replaced === false,
    `exits ${p1.code}/${p2.code}/${p3.code} status ${p3.run?.status} replaced ${p3.run?.ageGate?.ledger?.replaced}`);

  // ---- 7c. a copy failure in a shard finished before a crash survives the resume ----
  await seed('aaa-fail/x', 'mutable', rnd(100)); // sorts first among the mutable shards
  const f1 = await sync(['--concurrency', '1'], { TEST_DR_FAIL_KEY: '^aaa-fail/', TEST_DR_CRASH_AFTER_SHARDS: '1' });
  const f2 = await sync(['--resume']);
  check('a failure before the crash is still a failure after --resume (complete-with-failures, exit 1)',
    f1.code === 9 && f2.code === 1 && f2.run?.status === 'complete-with-failures' && f2.run?.failures?.count === 1,
    `exits ${f1.code}/${f2.code} status ${f2.run?.status} failures ${f2.run?.failures?.count}`);
  const f3 = await sync([]);
  dr = await drState();
  check('the next run copies the key that failed', f3.code === 0 && f3.run?.status === 'complete' && dr.get('aaa-fail/x')?.etag === etagOf.get('aaa-fail/x'), `exit ${f3.code} ${f3.run?.status}`);
  vers = await noDeleteMarkersAndSuperset(vers, 'after partial/failure resumes');

  // ---- 8. restore direction: DR -> an empty bucket reproduces every ETag ----
  const rr = await sync(['--direction', 'restore', '--restore-env', join(RUN, 'restore.env')]);
  const restored = await listing(restore, '');
  const drNow = await drState();
  const mism = [...drNow].filter(([k, v]) => restored.get(k)?.etag !== v.etag);
  check('restore: DR -> empty bucket copies every DR key with the same ETag', rr.code === 0 && restored.size === drNow.size && mism.length === 0,
    `exit ${rr.code} restored ${restored.size}/${drNow.size} mismatches ${mism.slice(0, 3).map(([k]) => k).join(' ')}`);
  const rh = await head(restore, 'prod/templates/tpl_1/manifest.json');
  check('restore: x-amz-meta-dr-* is stripped, other metadata kept', rh !== null && !('dr-src-etag' in rh.meta) && rh.contentType === 'application/json', JSON.stringify(rh?.meta));
  check('restore: the DR metadata files (db/, runs/, state/) are not restored', ![...restored.keys()].some((k) => /^(db|runs|state)\//.test(k)));
  const rr2 = await sync(['--direction', 'restore', '--restore-env', join(RUN, 'restore.env')]);
  check('restore again: copies 0', rr2.code === 0 && total(rr2.run, 'copied') === 0, `copied ${total(rr2.run, 'copied')}`);
  await noDeleteMarkersAndSuperset(vers, 'end');

  console.log(`\n${fail ? 'E2E FAILED' : 'E2E PASSED'}: ${pass} pass, ${fail} fail`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
