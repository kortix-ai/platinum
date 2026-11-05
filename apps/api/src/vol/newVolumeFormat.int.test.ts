// Every new data volume is format 2. A fork of a format 1 or format 3 volume
// is format 2 (its head shares the source's whole blocks, which a format 2
// volume reads as it reads recipes); a root disk fork keeps its source's
// format, and the guard refuses any other format at the insert.
//
// Real Postgres, an in-process S3 (copyCommitFiles reads and writes it).
import { afterAll, beforeAll, expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';
import { newCommitId, newVolumeId } from './paths';

const store = new Map<string, Uint8Array>();
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const key = new URL(req.url).pathname.split('/').slice(2).map(decodeURIComponent).join('/');
    const nf = () => new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
    const o = store.get(key);
    if (req.method === 'GET') return o ? new Response(o) : nf();
    if (req.method === 'HEAD') return o ? new Response(null, { headers: { 'content-length': String(o.length) } }) : new Response(null, { status: 404 });
    if (req.method === 'PUT') {
      const src = req.headers.get('x-amz-copy-source');
      if (src) {
        const s = store.get(decodeURIComponent(src.replace(/^\/[^/]+\//, '')));
        if (!s) return nf();
        store.set(key, s);
        return new Response('<CopyObjectResult></CopyObjectResult>');
      }
      store.set(key, new Uint8Array(await req.arrayBuffer()));
      return new Response(null);
    }
    return new Response(null, { status: 400 });
  },
});
process.env.PT_S3_BUCKET = `newfmt-${crypto.randomUUID()}`;
process.env.PT_S3_ENDPOINT = `http://127.0.0.1:${server.port}`;
process.env.PT_S3_REGION = 'test';
process.env.PT_S3_PREFIX = 'it';
process.env.PT_S3_ACCESS_KEY = 'test';
process.env.PT_S3_SECRET_KEY = 'test';

const { K, setConfig, loadConfig, patchOrgOverride } = await import('../config');
const pg = intPg();
const sha = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');
const dirOf = (o: string, v: string, c: string) => `it/vol/${o}/${v}/commits/${c}/`;
const author = { kind: 'system' as const, id: null };

let orgId = '';
let savedGrow: any[] = [];
const vols: string[] = [];

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  savedGrow = await pg`SELECT key, value, updated_by FROM app_config WHERE key IN ('limits.org_overrides', ${K.VOL_FORK_GROW})` as any;
  await patchOrgOverride(orgId, { set: { volMaxCount: 50 } }, 'newVolumeFormat.int.test');
  await setConfig(K.VOL_FORK_GROW, false, 'newVolumeFormat.int.test');
});

afterAll(async () => {
  server.stop(true);
  if (!DB_READY) return pg.end();
  for (const v of vols) {
    await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
    await pg`DELETE FROM volumes WHERE id = ${v}`;
  }
  await pg`DELETE FROM app_config WHERE key IN ('limits.org_overrides', ${K.VOL_FORK_GROW})`;
  for (const row of savedGrow) await pg`INSERT INTO app_config (key, value, updated_at, updated_by) VALUES (${row.key}, ${pg.json(row.value)}, NOW(), ${row.updated_by})`;
  await cleanupOrg(pg, orgId);
  await loadConfig();
  await pg.end();
});

async function source(format: number, mountPath: string | null) {
  const id = newVolumeId();
  const head = newCommitId();
  vols.push(id);
  const image = new TextEncoder().encode(`image-${id}`);
  const index = new TextEncoder().encode(`index-${id}`);
  store.set(`${dirOf(orgId, id, head)}image.json`, image);
  store.set(`${dirOf(orgId, id, head)}index.bin`, index);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, mount_path, storage_config_fingerprint, vol_format, commit_seq, sync_mode)
           VALUES (${id}, ${orgId}, ${`src-${id.slice(-20).toLowerCase()}`}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${mountPath}, ${'a'.repeat(64)}, ${format}, 1, 'git')`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, logical_bytes, file_count)
           VALUES (${head}, ${id}, ${orgId}, 1, true, 'init', 'system', ${sha(image)}, ${sha(index)}, 1073741824, true, 0, 0)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${id}`;
  return {
    vol: { id, orgId, name: `src-${id}`, syncMode: 'git', storageConfigFingerprint: 'a'.repeat(64), region: null, gatewayHostId: null, volFormat: format, mountPath } as any,
    at: { id: head, volumeId: id, orgId, imageSha: sha(image), indexSha: sha(index), sizeBytes: 1073741824, logicalBytes: 0, fileCount: 0, metaFlushed: true } as any,
  };
}

async function formatOf(id: string): Promise<number> {
  const [r] = await pg`SELECT vol_format FROM volumes WHERE id = ${id}` as any[];
  return Number(r.vol_format);
}

for (const f of [1, 3]) {
  dbTest(`a fork of a format ${f} data volume is format 2`, async () => {
    const { forkVolume } = await import('./service');
    const s = await source(f, null);
    const fork = await forkVolume(s.vol, s.at, `fork-${newVolumeId().slice(-12).toLowerCase()}`, author);
    vols.push(fork.id);
    expect(await formatOf(fork.id)).toBe(2);
  });
}

dbTest('a root disk fork keeps its source format', async () => {
  const { forkVolume } = await import('./service');
  const s = await source(1, '/');
  const fork = await forkVolume(s.vol, s.at, `root-${newVolumeId().slice(-12).toLowerCase()}`, author, { root: true });
  vols.push(fork.id);
  expect(await formatOf(fork.id)).toBe(1);
});
