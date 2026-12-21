// Seeds the fake region bucket with objects that DB rows reference, and
// prints the matching SQL (a tiny schema mimicking sandboxes.snap_refs_*,
// templates.manifest_*, volumes/volume_commits) on stdout.
//   bun test/pg-seed.ts SRC_ENV > seed.sql
// Layouts follow the host agent: vms/<sbx>/generations/<gen>/{rootfs,memory}.manifest,
// sidecar.tar, resume-v2.json; templates/<id>/manifest.json; chunks/<sha[:2]>/<sha>;
// vol/<org>/<vol>/commits/<id>/{image.json,index.bin,commit.json}, vol/<org>/{maps,blocks,idx,recipes,packs}/.
import { side, put, putParts, rnd } from './s3util.ts';
import { encodeEnvelope } from '../lib/formats.ts';
import { casManifest, encodeIndexRoot, encodeMapSegment, encodeRecipe, imageJson, sha256 } from './fixtures.ts';

const src = side(process.argv[2]!);
const P = 'prod';
const CH = 4096;
const lit = (v: string | number | boolean | null) => (v === null ? 'NULL' : typeof v === 'string' ? `'${v.replace(/'/g, "''")}'` : String(v));
const sql: string[] = [];

async function chunks(n: number, tail = 100) {
  const shas: string[] = [];
  for (let i = 0; i < n; i++) {
    const raw = rnd(i === n - 1 ? tail : CH);
    const sha = sha256(raw);
    await put(src, `${P}/chunks/${sha.slice(0, 2)}/${sha}`, encodeEnvelope(raw));
    shas.push(sha);
  }
  return { shas, total: (n - 1) * CH + tail };
}

async function manifest(key: string, n: number) {
  const c = await chunks(n);
  const body = JSON.stringify(casManifest(c.shas, CH, c.total));
  await put(src, key, body, { ContentType: 'application/json' });
  return { sha: sha256(body), size: c.total };
}

sql.push(`
create table sandboxes (
  id text primary key, org_id text not null, state text not null, deleted_at timestamptz,
  snap_refs_bucket text, snap_refs_rootfs_key text, snap_refs_rootfs_size bigint, snap_refs_mem_key text, snap_refs_mem_size bigint,
  snap_refs_sidecar_key text, snap_refs_sidecar_size bigint, snap_refs_descriptor_key text, snap_refs_descriptor_etag text, snap_refs_generation text,
  archive_s3_bucket text, archive_s3_key text, archive_s3_etag text, backup_s3_bucket text, backup_s3_key text, backup_s3_etag text);
create table templates (id text primary key, state text not null, manifest_s3_bucket text, manifest_s3_key text, manifest_sha256 text, total_size_bytes bigint);
create table volumes (id text primary key, org_id text not null, state text not null, deleted_at timestamptz);
create table volume_commits (id text primary key, volume_id text not null references volumes(id), org_id text not null,
  on_head boolean not null default false, sub_path text not null default '', image_sha text not null, index_sha text,
  s3_written boolean not null default false, purged_at timestamptz, redacted_at timestamptz);
-- a bulk table so the dump is not trivially small
create table events (id bigserial primary key, at timestamptz not null default now(), body text);
insert into events (body) select md5(g::text) from generate_series(1, 20000) g;
`);

// ---- stopped sandboxes with immutable stop generations ----
for (const [i, id] of ['sbx_a', 'sbx_b'].entries()) {
  const gen = `${1734000000000 + i}-${sha256(id).slice(0, 32)}`;
  const g = `${P}/vms/${id}/generations/${gen}`;
  const root = await manifest(`${g}/rootfs.manifest`, 6);
  const mem = await manifest(`${g}/memory.manifest`, 4);
  const side_ = rnd(3000);
  await put(src, `${g}/sidecar.tar`, side_, { ContentType: 'application/x-tar' });
  const desc = {
    version: 2, sandboxId: id, generation: gen, createdAt: new Date().toISOString(), s3Bucket: src.bucket,
    rootfs: { manifestKey: `${g}/rootfs.manifest`, manifestSHA256: root.sha, logicalSize: root.size, chunkSize: CH },
    memory: { manifestKey: `${g}/memory.manifest`, manifestSHA256: mem.sha, logicalSize: mem.size, chunkSize: CH },
    sidecar: { key: `${g}/sidecar.tar`, sha256: sha256(side_), size: side_.length },
  };
  const detag = await put(src, `${g}/resume-v2.json`, JSON.stringify(desc), { ContentType: 'application/json' });
  let backup = [null, null, null] as (string | null)[], archive = [null, null, null] as (string | null)[];
  if (id === 'sbx_a') {
    const etag = await putParts(src, `${P}/backups/${id}.tar.zst`, [5 << 20, 1 << 20]);
    backup = [src.bucket, `${P}/backups/${id}.tar.zst`, etag];
    const aetag = await put(src, `${P}/archives/${id}.tar.zst`, rnd(20000));
    archive = [src.bucket, `${P}/archives/${id}.tar.zst`, aetag];
  }
  sql.push(`insert into sandboxes values (${[id, 'org_1', i === 0 ? 'stopped' : 'archived', null, src.bucket, `${g}/rootfs.manifest`, root.size, `${g}/memory.manifest`, mem.size,
    `${g}/sidecar.tar`, side_.length, `${g}/resume-v2.json`, detag, gen, ...archive, ...backup].map(lit).join(', ')});`);
}
// a legacy row (fixed mutable keys, no descriptor)
{
  const root = await manifest(`${P}/vms/sbx_c/rootfs.manifest`, 3);
  sql.push(`insert into sandboxes (id, org_id, state, snap_refs_bucket, snap_refs_rootfs_key, snap_refs_rootfs_size) values ('sbx_c', 'org_1', 'stopped', ${lit(src.bucket)}, ${lit(`${P}/vms/sbx_c/rootfs.manifest`)}, ${root.size});`);
}
// not sampled: running, deleted
sql.push(`insert into sandboxes (id, org_id, state) values ('sbx_run', 'org_1', 'running');`);
sql.push(`insert into sandboxes (id, org_id, state, deleted_at, snap_refs_rootfs_key) values ('sbx_del', 'org_1', 'stopped', now(), 'prod/vms/sbx_del/nope');`);

// ---- templates ----
for (const id of ['tpl_1', 'tpl_2']) {
  const m = await manifest(`${P}/templates/${id}/manifest.json`, 5);
  sql.push(`insert into templates values (${[id, 'ready', src.bucket, `${P}/templates/${id}/manifest.json`, m.sha, m.size].map(lit).join(', ')});`);
}
sql.push(`insert into templates values ('tpl_other', 'ready', 'some-other-region-bucket', 'prod/templates/tpl_other/manifest.json', null, 1);`);

// ---- volumes: image.json -> maps -> blocks (one via recipe + pack), index.bin -> idx pages ----
for (const [vi, vol] of ['vol_1', 'vol_2'].entries()) {
  const org = 'org_1';
  const vroot = `${P}/vol/${org}`;
  const blocks: string[] = [];
  for (let b = 0; b < 5; b++) {
    const raw = rnd(8192); const sha = sha256(raw); blocks.push(sha);
    if (b === 4 && vi === 0) {
      // format 2: no whole block, a recipe naming a pack
      const pack = rnd(9000); const psha = sha256(pack);
      await put(src, `${vroot}/packs/${psha.slice(0, 2)}/${psha}`, pack);
      await put(src, `${vroot}/recipes/${sha.slice(0, 2)}/${sha}`, encodeEnvelope(encodeRecipe([psha])));
    } else await put(src, `${vroot}/blocks/${sha.slice(0, 2)}/${sha}`, encodeEnvelope(raw));
  }
  const mapRaw = encodeMapSegment([blocks[0]!, null, blocks[1]!, blocks[2]!, blocks[3]!, blocks[4]!]);
  const msha = sha256(mapRaw);
  await put(src, `${vroot}/maps/${msha.slice(0, 2)}/${msha}`, encodeEnvelope(mapRaw));
  const pages: string[] = [];
  for (let p = 0; p < 3; p++) { const raw = rnd(512); const s = sha256(raw); pages.push(s); await put(src, `${vroot}/idx/${s.slice(0, 2)}/${s}`, encodeEnvelope(raw)); }
  const cid = `vc_${vi}`;
  const imgRaw = new Uint8Array(Bun.zstdDecompressSync(imageJson([msha]).subarray(4)));
  const idxRaw = encodeIndexRoot(pages.slice(0, 2), pages.slice(2));
  const cd = `${vroot}/${vol}/commits/${cid}`;
  // vol_1 stores its commit files enveloped (sha over the decoded bytes),
  // vol_2 raw (sha over what is stored): the drill must accept both.
  await put(src, `${cd}/image.json`, vi === 0 ? encodeEnvelope(imgRaw) : imgRaw);
  await put(src, `${cd}/index.bin`, vi === 0 ? encodeEnvelope(idxRaw) : idxRaw);
  await put(src, `${cd}/commit.json`, JSON.stringify({ id: cid }));
  sql.push(`insert into volumes values (${[vol, org, 'available', null].map(lit).join(', ')});`);
  sql.push(`insert into volume_commits (id, volume_id, org_id, on_head, image_sha, index_sha, s3_written) values (${[cid, vol, org, true, sha256(imgRaw), sha256(idxRaw), true].map(lit).join(', ')});`);
}

console.log(sql.join('\n'));
process.exit(0);
