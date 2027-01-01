// reapRootSeeds reads every seed's template in ONE narrow statement, never one
// full row per seed. Prod 2026-11-05: ~850 seeds, the vol GC cycle ran ~850
// sequential full-row template reads a minute (build_logs included, ~27 KB
// each), ~340 KB/s of PlanetScale egress. The liveness rule itself must not
// move: a seed survives when its template is ready and still keys to it, or
// when it was built in the last hour, or when it predates templateId.
import { afterAll, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeTemplate } from '../test/factories';

const server = Bun.serve({ port: 0, fetch: () => new Response(null, { status: 204 }) });
process.env.PT_S3_BUCKET = `seedreap-${crypto.randomUUID()}`;
process.env.PT_S3_ENDPOINT = `http://127.0.0.1:${server.port}`;
process.env.PT_S3_REGION = 'test';
process.env.PT_S3_PREFIX = 'it';
process.env.PT_S3_ACCESS_KEY = 'test';
process.env.PT_S3_SECRET_KEY = 'test';

const { reapRootSeeds, rootSeedKey } = await import('./rootVolume');
const { volS3, volStorageFingerprint } = await import('./s3');

const pg = DB_READY ? intPg() : (null as any);
const fp = () => volStorageFingerprint(volS3()!.cfg);
const stateKey = (key: string) => `vol.rootfs.${fp()}.${key}`;
const tplIds: string[] = [];
const keys: string[] = [];
const hourAgo = () => new Date(Date.now() - 2 * 3_600_000).toISOString();

async function seed(key: string, value: Record<string, unknown>) {
  keys.push(stateKey(key));
  await pg`INSERT INTO region_state (key, value, updated_by) VALUES (${stateKey(key)}, ${pg.json(value)}, 'it')`;
}
async function tpl(state: string) {
  const id = await makeTemplate(pg, { state });
  tplIds.push(id);
  // build_logs is what made the old per-seed read heavy; give each row some.
  await pg`UPDATE templates SET build_logs = ${'x'.repeat(20_000)} WHERE id = ${id}`;
  const [row] = await pg`SELECT id, rootfs_path, content_hash, manifest_s3_key, total_size_bytes, manifest_sha256 FROM templates WHERE id = ${id}`;
  return {
    id, rootfsPath: row.rootfs_path, contentHash: row.content_hash, manifestS3Key: row.manifest_s3_key,
    totalSizeBytes: row.total_size_bytes == null ? null : Number(row.total_size_bytes), manifestSha256: row.manifest_sha256,
  };
}

afterAll(async () => {
  server.stop(true);
  if (!DB_READY) return;
  await pg`DELETE FROM region_state WHERE key = ANY(${keys})`;
  await pg`DELETE FROM templates WHERE id = ANY(${tplIds})`;
  await pg.end();
});

dbTest('reapRootSeeds keeps live, fresh and legacy seeds and reaps the rest', async () => {
  const live = await tpl('ready');
  const failed = await tpl('failed');
  const rebuilt = await tpl('ready');
  const freshDead = await tpl('failed');

  const liveKey = rootSeedKey(live, 10);
  await seed(liveKey, { templateId: live.id, at: hourAgo() });
  const failedKey = rootSeedKey(failed, 10);
  await seed(failedKey, { templateId: failed.id, at: hourAgo() });
  // The template was rebuilt: the seed's key no longer matches what it keys to now.
  const staleKey = `${rebuilt.id}-000000000000-10`;
  await seed(staleKey, { templateId: rebuilt.id, at: hourAgo() });
  const missingKey = `tpl_gone_${crypto.randomUUID().slice(0, 8)}-000000000000-10`;
  await seed(missingKey, { templateId: `tpl_gone_${crypto.randomUUID()}`, at: hourAgo() });
  // Dead, but built minutes ago: a template mid-update keeps it for an hour.
  const freshKey = rootSeedKey(freshDead, 20);
  await seed(freshKey, { templateId: freshDead.id, at: new Date().toISOString() });
  // From before templateId was recorded: left alone.
  const legacyKey = `legacy_${crypto.randomUUID().slice(0, 8)}-000000000000-10`;
  await seed(legacyKey, { at: hourAgo() });

  const reaped = await reapRootSeeds();

  expect(reaped).toEqual({ retired: 3, deleted: 3 });
  const left = (await pg`SELECT key FROM region_state WHERE key = ANY(${keys})`).map((r: any) => r.key).sort();
  expect(left).toEqual([stateKey(liveKey), stateKey(freshKey), stateKey(legacyKey)].sort());

});
