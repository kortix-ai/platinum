#!/usr/bin/env bun
// restore-drill.ts: prove a restore point restores.
//
//   PT_DR_SCRATCH_DATABASE_URL=postgres://...@127.0.0.1/scratch \
//     bun restore-drill.ts --region eu --run 20261221T040000Z [--target-env DR.env] [--out report.json]
//
//   (a) restores the run's DB dump into a SCRATCH Postgres (never production:
//       the URL comes from PT_DR_SCRATCH_DATABASE_URL, must differ from
//       DATABASE_URL/PT_DR_DATABASE_URL, must not be a PlanetScale host, must
//       be loopback unless --allow-remote-scratch, and must hold no tables);
//   (b) samples stopped sandboxes, ready templates and volume head commits
//       from it and checks that every object their rows reference is in the
//       DR bucket with the expected identity: the resume descriptor's ETag,
//       manifest and sidecar sha256s from the descriptor, the sha256 of a
//       sample of chunks per manifest, backup/archive ETags, volume
//       image.json/index.bin against image_sha/index_sha, map segments,
//       blocks (or their recipe and packs) and index pages. A mutable key whose
//       current DR version differs is searched in the DR bucket's versions;
//   (c) prints a pass/fail table (and --out JSON). Exit 0 iff nothing FAILed.
//
// The drill only reads the DR bucket (a read-only client).
import { GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, ListObjectVersionsCommand } from '@aws-sdk/client-s3';
import { SQL } from 'bun';
import { createHash } from 'node:crypto';
import { createWriteStream, mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GuardedS3, SOURCE_COMMANDS, drRoot, loadSide, makeS3, newRetryStats, normEtag, withRetry, httpStatus, parseDuration } from './lib/creds.ts';
import { evaluateSeal, GC_SAFETY_WINDOW_MS, type RunFile, type SealResult } from './lib/runfile.ts';
import { pgEnv, describePg, parsePgUrl } from './lib/pgurl.ts';
import {
  chunkKey, chunkPrefixFromManifestKey, commitDir, decodeEnvelope, objKey, parseCasManifest, parseImageJson, parseIndexRoot,
  parseMapSegment, parseRecipePacks, PLATFORM_ORG, type ObjKind,
} from './lib/formats.ts';

type Result = 'PASS' | 'FAIL' | 'WARN';
type Row = { kind: string; id: string; check: string; result: Result; detail: string };

const ZERO_CHUNK_1MIB = '30e14955ebf1352266dc2ff8067e68104607e750abb9d3b36582b8af909fcb58';
const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

// ----------------------------------------------------------------- args

const argv = process.argv.slice(2);
const opt = (f: string) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
const flag = (f: string) => argv.includes(f);
const num = (f: string, d: number) => { const v = opt(f); const n = v === undefined ? d : Number(v); if (!Number.isFinite(n) || n < 0) { console.error(`restore-drill: ${f} must be a number`); process.exit(2); } return n; };
if (flag('-h') || flag('--help') || !opt('--region') || !opt('--run')) {
  console.error(`usage: PT_DR_SCRATCH_DATABASE_URL=... bun restore-drill.ts --region R --run <runId | runs/<id>.json | local file>
     [--target-env DR.env] [--scratch-var PT_DR_SCRATCH_DATABASE_URL] [--skip-restore] [--allow-remote-scratch]
     [--sandboxes 10] [--templates 10] [--volumes 10] [--chunks 8] [--blocks 8] [--seed drill] [--gc-window 48h] [--out FILE]`);
  process.exit(2);
}
const region = opt('--region')!;
const runArg = opt('--run')!;
const N = { sandboxes: num('--sandboxes', 10), templates: num('--templates', 10), volumes: num('--volumes', 10), chunks: num('--chunks', 8), blocks: num('--blocks', 8) };
const seed = opt('--seed') ?? 'drill';
const scratchVar = opt('--scratch-var') ?? 'PT_DR_SCRATCH_DATABASE_URL';
const gcWindow = opt('--gc-window') ? parseDuration(opt('--gc-window')!) : GC_SAFETY_WINDOW_MS;

const dr = loadSide('PT_DR_S3_', opt('--target-env'));
const root = drRoot(dr, region);
const s3 = new GuardedS3(makeS3(dr), SOURCE_COMMANDS, 'source'); // read-only on the DR bucket
const rs = newRetryStats();
const rows: Row[] = [];
const add = (kind: string, id: string, check: string, result: Result, detail = '') => { rows.push({ kind, id, check, result, detail }); };

// ----------------------------------------------------------------- DR reads

type Head = { size: number; etag: string; meta: Record<string, string> } | null;
async function head(key: string): Promise<Head> {
  try {
    const h = await withRetry(() => s3.send<any>(new HeadObjectCommand({ Bucket: dr.bucket, Key: root + key })), rs);
    return { size: Number(h.ContentLength), etag: normEtag(h.ETag), meta: h.Metadata ?? {} };
  } catch (e: any) {
    if (httpStatus(e) === 404 || e?.name === 'NotFound' || e?.name === 'NoSuchKey') return null;
    throw e;
  }
}
async function get(key: string, versionId?: string): Promise<Uint8Array | null> {
  try {
    const g = await withRetry(() => s3.send<any>(new GetObjectCommand({ Bucket: dr.bucket, Key: root + key, ...(versionId ? { VersionId: versionId } : {}) })), rs);
    return await g.Body.transformToByteArray();
  } catch (e: any) {
    if (httpStatus(e) === 404 || e?.name === 'NoSuchKey') return null;
    throw e;
  }
}
/** Versions of exactly this key, newest first. */
async function versions(key: string): Promise<{ id: string; etag: string; latest: boolean; deleteMarker: boolean }[]> {
  const out: { id: string; etag: string; latest: boolean; deleteMarker: boolean }[] = [];
  try {
    let km: string | undefined, vm: string | undefined;
    do {
      const r = await withRetry(() => s3.send<any>(new ListObjectVersionsCommand({ Bucket: dr.bucket, Prefix: root + key, KeyMarker: km, VersionIdMarker: vm })), rs);
      for (const v of r.Versions ?? []) if (v.Key === root + key) out.push({ id: v.VersionId, etag: normEtag(v.ETag), latest: !!v.IsLatest, deleteMarker: false });
      for (const d of r.DeleteMarkers ?? []) if (d.Key === root + key) out.push({ id: d.VersionId, etag: '', latest: !!d.IsLatest, deleteMarker: true });
      km = r.IsTruncated ? r.NextKeyMarker : undefined; vm = r.IsTruncated ? r.NextVersionIdMarker : undefined;
    } while (km);
  } catch { /* an unversioned bucket: only the current object exists */ }
  return out;
}

/** The DR object at key whose ETag is `etag`: the current one, else a noncurrent version. */
async function findByEtag(key: string, etag: string): Promise<{ where: 'current' | 'version' | 'missing' | 'other'; versionId?: string; currentEtag?: string }> {
  const h = await head(key);
  if (h && h.etag === etag) return { where: 'current' };
  for (const v of await versions(key)) if (!v.deleteMarker && v.etag === etag) return { where: 'version', versionId: v.id, currentEtag: h?.etag };
  return { where: h ? 'other' : 'missing', currentEtag: h?.etag };
}
/**
 * The DR bytes at key whose sha256 is `sha`: current, else a version. With
 * `decode`, the sha may name the stored bytes or the envelope-decoded ones
 * (indexRepair.ts hashes what is stored; a commit file may be stored raw).
 */
async function findBySha(key: string, sha: string, decode: boolean): Promise<{ where: 'current' | 'version' | 'missing' | 'other'; body?: Uint8Array; versionId?: string }> {
  const cur = await get(key);
  const matches = (b: Uint8Array) => sha256(b) === sha || (decode && sha256(decodeEnvelope(b)) === sha);
  if (cur && matches(cur)) return { where: 'current', body: cur };
  for (const v of (await versions(key)).filter((x) => !x.deleteMarker && !x.latest).slice(0, 20)) {
    const b = await get(key, v.id);
    if (b && matches(b)) return { where: 'version', body: b, versionId: v.id };
  }
  return { where: cur ? 'other' : 'missing' };
}

/** Deterministic sample of k items (stable across runs for the same seed). */
function sample<T>(items: T[], k: number, salt: string, keyOf: (t: T) => string): T[] {
  if (items.length <= k) return items;
  return [...items].map((t) => ({ t, h: sha256(Buffer.from(`${seed}|${salt}|${keyOf(t)}`)) })).sort((a, b) => (a.h < b.h ? -1 : 1)).slice(0, k).map((x) => x.t);
}

// ----------------------------------------------------------------- checks

async function checkChunks(kind: string, id: string, label: string, manifestKey: string, m: ReturnType<typeof parseCasManifest>) {
  const prefix = chunkPrefixFromManifestKey(manifestKey);
  const idx = m.chunks.map((sha, i) => ({ sha, i })).filter((c) => c.sha !== ZERO_CHUNK_1MIB);
  const picks = sample(idx, N.chunks, `${id}|${label}`, (c) => `${c.i}`);
  let ok = 0; const bad: string[] = [];
  for (const { sha, i } of picks) {
    const want = i < m.chunkCount - 1 ? m.chunkSize : (m.totalSize % m.chunkSize || m.chunkSize);
    const b = await get(chunkKey(prefix, sha));
    if (!b) { bad.push(`${sha.slice(0, 12)} missing`); continue; }
    const raw = decodeEnvelope(b);
    if (sha256(raw) !== sha) bad.push(`${sha.slice(0, 12)} hashes to ${sha256(raw).slice(0, 12)}`);
    else if (raw.length !== want) bad.push(`${sha.slice(0, 12)} is ${raw.length} bytes, want ${want}`);
    else ok++;
  }
  add(kind, id, `${label} chunks (${picks.length} of ${m.chunkCount}, sha256 verified)`, bad.length ? 'FAIL' : 'PASS', bad.length ? bad.slice(0, 5).join('; ') : `${ok} ok`);
}

async function checkManifest(kind: string, id: string, label: string, key: string, wantSha: string | null, wantSize: number | null) {
  const found = wantSha ? await findBySha(key, wantSha, false) : { where: 'current' as const, body: (await get(key)) ?? undefined };
  if (!found.body) { add(kind, id, `${label} manifest`, 'FAIL', `${key}: ${found.where === 'other' ? 'no DR version has the expected sha256' : 'missing'}`); return; }
  let m;
  try { m = parseCasManifest(found.body); } catch (e: any) { add(kind, id, `${label} manifest`, 'FAIL', `${key}: ${e.message}`); return; }
  if (wantSize !== null && m.totalSize !== wantSize) { add(kind, id, `${label} manifest`, 'FAIL', `totalSize ${m.totalSize} != row ${wantSize}`); return; }
  add(kind, id, `${label} manifest${wantSha ? ' (sha256)' : ''}`, wantSha ? 'PASS' : 'WARN', found.where === 'version' ? `matched noncurrent version ${found.versionId}` : wantSha ? '' : 'no sha pinned (legacy refs); content not verifiable');
  await checkChunks(kind, id, label, key, m);
}

async function checkEtagRef(kind: string, id: string, label: string, key: string, etag: string) {
  const f = await findByEtag(key, normEtag(etag));
  if (f.where === 'current') add(kind, id, `${label} ETag`, 'PASS');
  else if (f.where === 'version') add(kind, id, `${label} ETag`, 'PASS', `noncurrent DR version ${f.versionId} (current ${f.currentEtag})`);
  else add(kind, id, `${label} ETag`, 'FAIL', f.where === 'missing' ? `${key} missing` : `${key}: DR holds ${f.currentEtag}, no version with ${normEtag(etag)}`);
}

const sourceBucket = () => String(runFile.source.bucket ?? '');
function otherBucket(kind: string, id: string, bucket: string | null): boolean {
  if (bucket && bucket !== sourceBucket()) { add(kind, id, 'bucket', 'WARN', `row names bucket ${bucket}, this region's DR mirrors ${sourceBucket()}: not checked here`); return true; }
  return false;
}

async function checkSandbox(r: any) {
  const id = r.id as string;
  if (otherBucket('sandbox', id, r.snap_refs_bucket)) return;
  if (r.snap_refs_descriptor_key) {
    const dk = r.snap_refs_descriptor_key as string;
    const f = await findByEtag(dk, normEtag(r.snap_refs_descriptor_etag));
    if (f.where === 'missing' || f.where === 'other') { add('sandbox', id, 'resume descriptor ETag', 'FAIL', f.where === 'missing' ? `${dk} missing` : `DR holds ${f.currentEtag}, want ${normEtag(r.snap_refs_descriptor_etag)}`); return; }
    add('sandbox', id, 'resume descriptor ETag', 'PASS', f.where === 'version' ? `noncurrent version ${f.versionId}` : '');
    const body = await get(dk, f.versionId);
    let d: any;
    try { d = JSON.parse(new TextDecoder().decode(body!)); } catch { add('sandbox', id, 'resume descriptor', 'FAIL', 'not JSON'); return; }
    const mismatch: string[] = [];
    if (d.sandboxId !== id) mismatch.push(`sandboxId ${d.sandboxId}`);
    if (r.snap_refs_generation && d.generation !== r.snap_refs_generation) mismatch.push(`generation ${d.generation}`);
    if (d.rootfs?.manifestKey !== r.snap_refs_rootfs_key) mismatch.push('rootfs key');
    if (r.snap_refs_mem_key && d.memory?.manifestKey !== r.snap_refs_mem_key) mismatch.push('memory key');
    if (d.sidecar?.key !== r.snap_refs_sidecar_key) mismatch.push('sidecar key');
    add('sandbox', id, 'descriptor matches row', mismatch.length ? 'FAIL' : 'PASS', mismatch.join(', '));
    await checkManifest('sandbox', id, 'rootfs', d.rootfs.manifestKey, d.rootfs.manifestSHA256, Number(r.snap_refs_rootfs_size ?? d.rootfs.logicalSize));
    if (r.snap_refs_mem_key) await checkManifest('sandbox', id, 'memory', d.memory.manifestKey, d.memory.manifestSHA256, Number(r.snap_refs_mem_size ?? d.memory.logicalSize));
    if (d.sidecar?.key) {
      const sc = await findBySha(d.sidecar.key, d.sidecar.sha256, false);
      add('sandbox', id, 'sidecar sha256', sc.body ? 'PASS' : 'FAIL', sc.body ? (sc.where === 'version' ? `noncurrent version ${sc.versionId}` : `${sc.body.length} bytes`) : `${d.sidecar.key} ${sc.where}`);
    }
  } else if (r.snap_refs_rootfs_key) {
    add('sandbox', id, 'resume descriptor', 'WARN', 'legacy refs without a descriptor: mutable fixed keys, nothing pins their version');
    await checkManifest('sandbox', id, 'rootfs', r.snap_refs_rootfs_key, null, r.snap_refs_rootfs_size === null ? null : Number(r.snap_refs_rootfs_size));
  }
  if (r.archive_s3_key && r.archive_s3_etag && !otherBucket('sandbox', id, r.archive_s3_bucket)) await checkEtagRef('sandbox', id, 'archive', r.archive_s3_key, r.archive_s3_etag);
  if (r.backup_s3_key && r.backup_s3_etag && !otherBucket('sandbox', id, r.backup_s3_bucket)) await checkEtagRef('sandbox', id, 'backup', r.backup_s3_key, r.backup_s3_etag);
}

async function checkTemplate(r: any) {
  const id = r.id as string;
  if (otherBucket('template', id, r.manifest_s3_bucket)) return;
  await checkManifest('template', id, 'template', r.manifest_s3_key, r.manifest_sha256 ?? null, r.total_size_bytes === null ? null : Number(r.total_size_bytes));
}

/** A content object of a volume org, or the _platform org's copy. */
async function volObject(prefix: string, org: string, kind: ObjKind, sha: string, verify: boolean): Promise<{ where: string; body?: Uint8Array } | null> {
  for (const o of [org, PLATFORM_ORG]) {
    const key = objKey(prefix, o, kind, sha);
    if (!verify) { if (await head(key)) return { where: o }; continue; }
    const b = await get(key);
    if (b) return { where: o, body: b };
  }
  return null;
}

async function checkVolumeCommit(r: any, prefix: string) {
  const id = `${r.volume_id}@${r.id}`;
  const dir = commitDir(prefix, r.org_id, r.volume_id, r.id);
  const img = await findBySha(`${dir}image.json`, r.image_sha, true);
  if (!img.body) { add('volume', id, 'image.json sha256', 'FAIL', `${dir}image.json ${img.where}`); return; }
  add('volume', id, 'image.json sha256', 'PASS', img.where === 'version' ? `noncurrent version ${img.versionId}` : '');
  if (r.index_sha) {
    const ix = await findBySha(`${dir}index.bin`, r.index_sha, true);
    add('volume', id, 'index.bin sha256', ix.body ? 'PASS' : 'FAIL', ix.body ? (ix.where === 'version' ? `noncurrent version ${ix.versionId}` : '') : `${dir}index.bin ${ix.where}`);
    if (ix.body) {
      try {
        const root = parseIndexRoot(ix.body);
        const pages = sample([...root.pages, ...root.inoPages], N.blocks, `${id}|idx`, (s) => s);
        const miss: string[] = [];
        for (const p of pages) if (!(await volObject(prefix, r.org_id, 'idx', p, false))) miss.push(p.slice(0, 12));
        add('volume', id, `index pages (${pages.length} of ${root.pages.length + root.inoPages.length})`, miss.length ? 'FAIL' : 'PASS', miss.length ? `missing ${miss.join(' ')}` : '');
      } catch (e: any) { add('volume', id, 'index root', 'FAIL', e.message); }
    }
  } else add('volume', id, 'index.bin', 'WARN', 'row has no index_sha yet (async index)');
  if (!(await head(`${dir}commit.json`))) add('volume', id, 'commit.json', 'WARN', 'missing (a mirror the control plane rewrites; the row is the truth)');
  let img2;
  try { img2 = parseImageJson(img.body); } catch (e: any) { add('volume', id, 'image.json', 'FAIL', e.message); return; }
  const segs = img2.segments.filter((s): s is string => !!s);
  const segPicks = sample(segs, N.blocks, `${id}|maps`, (s) => s);
  const missMaps: string[] = [];
  let firstMap: Uint8Array | undefined;
  for (const s of segPicks) {
    const o = await volObject(prefix, r.org_id, 'maps', s, !firstMap);
    if (!o) missMaps.push(s.slice(0, 12));
    else if (o.body && !firstMap) {
      if (sha256(decodeEnvelope(o.body)) !== s) missMaps.push(`${s.slice(0, 12)} bad sha`); else firstMap = o.body;
    }
  }
  add('volume', id, `map segments (${segPicks.length} of ${segs.length})`, missMaps.length ? 'FAIL' : 'PASS', missMaps.join(' '));
  if (!firstMap) return;
  const blocks = sample(parseMapSegment(firstMap), N.blocks, `${id}|blocks`, (s) => s);
  const bad: string[] = []; let whole = 0, recipes = 0;
  for (const b of blocks) {
    const o = await volObject(prefix, r.org_id, 'blocks', b, true);
    if (o?.body) {
      if (sha256(decodeEnvelope(o.body)) !== b) bad.push(`${b.slice(0, 12)} bad sha`); else whole++;
      continue;
    }
    const rec = await volObject(prefix, r.org_id, 'recipes', b, true);
    if (!rec?.body) { bad.push(`${b.slice(0, 12)} neither block nor recipe`); continue; }
    try {
      for (const p of parseRecipePacks(rec.body)) if (!(await volObject(prefix, r.org_id, 'packs', p, false))) bad.push(`${b.slice(0, 12)} pack ${p.slice(0, 12)} missing`);
      recipes++;
    } catch (e: any) { bad.push(`${b.slice(0, 12)} recipe: ${e.message}`); }
  }
  add('volume', id, `blocks of one segment (${blocks.length})`, bad.length ? 'FAIL' : 'PASS', bad.length ? bad.slice(0, 5).join('; ') : `${whole} whole (sha256 verified), ${recipes} via recipe+packs`);
}

// ----------------------------------------------------------------- main

let runFile: RunFile;
async function loadRunFile(): Promise<RunFile> {
  if (existsSync(runArg)) return JSON.parse(readFileSync(runArg, 'utf8'));
  const key = /^\d{8}T\d{6}Z$/.test(runArg) ? `runs/${runArg}.json` : runArg.replace(/^\/+/, '').replace(root, '');
  const b = await get(key);
  if (!b) throw new Error(`run file ${root}${key} not found in the DR bucket`);
  return JSON.parse(new TextDecoder().decode(b));
}
async function allRunFiles(): Promise<RunFile[]> {
  const out: RunFile[] = [];
  let tok: string | undefined;
  do {
    const r = await withRetry(() => s3.send<any>(new ListObjectsV2Command({ Bucket: dr.bucket, Prefix: `${root}runs/`, ContinuationToken: tok })), rs);
    for (const o of r.Contents ?? []) {
      if (!/runs\/\d{8}T\d{6}Z\.json$/.test(o.Key)) continue;
      const b = await get(o.Key.slice(root.length));
      if (b) try { out.push(JSON.parse(new TextDecoder().decode(b))); } catch {}
    }
    tok = r.IsTruncated ? r.NextContinuationToken : undefined;
  } while (tok);
  return out;
}

function guardScratch(url: string) {
  const c = parsePgUrl(url);
  for (const v of ['DATABASE_URL', 'PT_DR_DATABASE_URL']) {
    const other = process.env[v];
    if (!other) continue;
    try {
      const o = parsePgUrl(other);
      if (o.host === c.host && o.port === c.port && o.database === c.database) throw new Error(`refusing: the scratch database is the same as ${v}`);
    } catch (e: any) { if (e.message.startsWith('refusing')) throw e; }
  }
  if (/\.psdb\.cloud$/i.test(c.host) || /planetscale/i.test(c.host)) throw new Error(`refusing: ${c.host} is a PlanetScale host; the scratch database must be a throwaway Postgres`);
  const loop = /^(127\.\d+\.\d+\.\d+|::1|localhost|\/.*)$/.test(c.host);
  if (!loop && !flag('--allow-remote-scratch')) throw new Error(`refusing: scratch host ${c.host} is not loopback (pass --allow-remote-scratch for a throwaway remote Postgres)`);
}

async function restoreDump(url: string, work: string): Promise<boolean> {
  const db = runFile.db!;
  const local = join(work, 'restore.dump');
  const g = await withRetry(() => s3.send<any>(new GetObjectCommand({ Bucket: dr.bucket, Key: db.dumpKey })), rs);
  const h = createHash('sha256');
  const ws = createWriteStream(local, { mode: 0o600 });
  let n = 0;
  for await (const chunk of g.Body as AsyncIterable<Uint8Array>) { h.update(chunk); n += chunk.length; if (!ws.write(chunk)) await new Promise((r) => ws.once('drain', r)); }
  await new Promise<void>((r, j) => ws.end((e?: Error | null) => (e ? j(e) : r())));
  const got = h.digest('hex');
  if (got !== db.sha256 || n !== db.size) { add('db', db.dumpKey, 'dump sha256/size', 'FAIL', `got ${n} bytes sha ${got.slice(0, 16)}, run file says ${db.size} / ${db.sha256.slice(0, 16)}`); return false; }
  add('db', db.dumpKey, 'dump sha256/size', 'PASS', `${n} bytes`);
  const env = { ...process.env, ...pgEnv(url, work), PGAPPNAME: 'platinum-dr-drill' } as Record<string, string>;
  delete env[scratchVar]; delete env.DATABASE_URL; delete env.PT_DR_DATABASE_URL;
  for (const k of Object.keys(env)) if (/SECRET|ACCESS_KEY/.test(k)) delete env[k];
  const p = Bun.spawn(['pg_restore', '--no-owner', '--no-acl', '--no-publications', '--no-subscriptions', '--dbname', describePg(url).database, local], { env, stdout: 'pipe', stderr: 'pipe' });
  const [code, err] = await Promise.all([p.exited, new Response(p.stderr).text()]);
  const errLines = err.split('\n').filter((l) => /error/i.test(l));
  if (code !== 0) {
    // pg_restore exits 1 when it ignored errors (e.g. an extension the scratch server lacks).
    add('db', db.dumpKey, 'pg_restore', errLines.length && /errors ignored on restore/.test(err) ? 'WARN' : 'FAIL', `exit ${code}: ${errLines.slice(0, 3).join(' | ').slice(0, 400)}`);
    if (!/errors ignored on restore/.test(err)) return false;
  } else add('db', db.dumpKey, 'pg_restore', 'PASS', 'restored into the scratch database');
  return true;
}

async function tryRows(sql: SQL, what: string, q: string, params: unknown[]): Promise<any[]> {
  try { return await sql.unsafe(q, params) as any[]; }
  catch (e: any) { add('db', what, 'sample query', 'WARN', `${e?.message ?? e}`.slice(0, 200)); return []; }
}

async function main() {
  runFile = await loadRunFile();
  console.error(`[drill] run ${runFile.runId} (${runFile.status}) region ${runFile.region} · source ${runFile.source.bucket} · DR ${dr.bucket}/${root}`);
  if (runFile.region !== region) throw new Error(`run file is for region ${runFile.region}, not ${region}`);
  if (!runFile.db) throw new Error('this run file binds no DB dump: nothing to drill');

  const seal: SealResult = evaluateSeal(runFile, await allRunFiles(), gcWindow);
  add('restore-point', runFile.runId, 'sealed (immutable objects of the dump captured)', seal.state === 'sealed' ? 'PASS' : 'WARN',
    `${seal.state}${seal.sealedBy ? ` by ${seal.sealedBy}` : ''}${seal.reasons.length ? `: ${seal.reasons.join('; ')}` : ''}`);
  if (runFile.status !== 'complete') add('restore-point', runFile.runId, 'run status', 'WARN', runFile.status);

  const url = process.env[scratchVar];
  if (!url) throw new Error(`${scratchVar} is not set (the scratch Postgres to restore into)`);
  guardScratch(url);
  const sql = new SQL(url);
  const work = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'pt-dr-drill.'));
  try {
    const [{ n }] = await sql.unsafe(`select count(*)::int as n from information_schema.tables where table_schema not in ('pg_catalog','information_schema')`) as any[];
    if (!flag('--skip-restore')) {
      if (n > 0) throw new Error(`refusing: the scratch database already holds ${n} tables (drop it, or --skip-restore to check an earlier restore)`);
      if (!(await restoreDump(url, work))) throw new Error('the dump did not restore');
    } else add('db', runFile.db.dumpKey, 'pg_restore', 'WARN', `skipped (--skip-restore); checking the ${n} tables already there`);

    const prefix = String(runFile.source.prefix ?? '');
    const sbx = await tryRows(sql, 'sandboxes', `
      select id, snap_refs_bucket, snap_refs_rootfs_key, snap_refs_rootfs_size, snap_refs_mem_key, snap_refs_mem_size,
             snap_refs_sidecar_key, snap_refs_sidecar_size, snap_refs_descriptor_key, snap_refs_descriptor_etag, snap_refs_generation,
             archive_s3_bucket, archive_s3_key, archive_s3_etag, backup_s3_bucket, backup_s3_key, backup_s3_etag
        from sandboxes
       where deleted_at is null and state in ('stopped', 'archived')
         and (snap_refs_rootfs_key is not null or archive_s3_key is not null or backup_s3_key is not null)
       order by md5(id || $1) limit $2`, [seed, N.sandboxes]);
    const tpl = await tryRows(sql, 'templates', `
      select id, manifest_s3_bucket, manifest_s3_key, manifest_sha256, total_size_bytes
        from templates where state = 'ready' and manifest_s3_key is not null
       order by md5(id || $1) limit $2`, [seed, N.templates]);
    const vol = await tryRows(sql, 'volume_commits', `
      select c.id, c.volume_id, c.org_id, c.image_sha, c.index_sha
        from volume_commits c join volumes v on v.id = c.volume_id
       where c.on_head and c.purged_at is null and c.redacted_at is null and c.sub_path = '' and v.deleted_at is null
       order by md5(c.id || $1) limit $2`, [seed, N.volumes]);
    console.error(`[drill] sampled ${sbx.length} sandboxes, ${tpl.length} templates, ${vol.length} volume head commits`);
    for (const r of sbx) await checkSandbox(r).catch((e) => add('sandbox', r.id, 'error', 'FAIL', String(e?.message ?? e)));
    for (const r of tpl) await checkTemplate(r).catch((e) => add('template', r.id, 'error', 'FAIL', String(e?.message ?? e)));
    for (const r of vol) await checkVolumeCommit(r, prefix).catch((e) => add('volume', `${r.volume_id}@${r.id}`, 'error', 'FAIL', String(e?.message ?? e)));
    if (sbx.length + tpl.length + vol.length === 0) add('db', 'sample', 'rows to check', 'WARN', 'nothing sampled');
  } finally {
    await sql.close().catch(() => {});
    rmSync(work, { recursive: true, force: true });
  }
}

function printTable() {
  const w = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s.padEnd(n));
  console.log(`${w('RESULT', 6)}  ${w('KIND', 13)}  ${w('ID', 34)}  ${w('CHECK', 50)}  DETAIL`);
  for (const r of rows) console.log(`${w(r.result, 6)}  ${w(r.kind, 13)}  ${w(r.id, 34)}  ${w(r.check, 50)}  ${r.detail}`);
  const c = (x: Result) => rows.filter((r) => r.result === x).length;
  console.log(`\n${c('FAIL') ? 'DRILL FAILED' : 'DRILL PASSED'}: ${c('PASS')} pass, ${c('WARN')} warn, ${c('FAIL')} fail · S3 retries ${rs.total}`);
}

main()
  .catch((e) => add('drill', runArg, 'aborted', 'FAIL', String(e?.message ?? e)))
  .finally(() => {
    printTable();
    const out = opt('--out');
    if (out) writeFileSync(out, JSON.stringify({ run: runArg, region, rows, at: new Date().toISOString() }, null, 2) + '\n');
    process.exit(rows.some((r) => r.result === 'FAIL') ? 1 : 0);
  });
