// A new sub_path mount of a drive volume whose head moved: the head's sub_path
// image is still being derived (35-55 s on a big shared drive). The create
// must not wait for it when the folder already has an image at an earlier
// head: the mount opens there, based on that commit, and volume.sync catches
// it up once the sandbox runs. A git-mode volume, and a folder with no
// earlier image, still wait for the head. The mounts of one create are
// prepared at once, not one after another.
//
// Driven against a real schema and a stand-in gateway that answers the
// subdir stat over TLS like a host does.
import { afterAll, beforeAll, expect } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The gateway port, its CA and the grant signer are read at import time.
const dir = mkdtempSync(join(tmpdir(), 'pt-drive-subimage-'));
const gen = Bun.spawnSync(['openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
  '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'), '-days', '1', '-subj', '/CN=127.0.0.1',
  '-addext', 'subjectAltName=IP:127.0.0.1']);
if (gen.exitCode !== 0) throw new Error(`openssl: ${gen.stderr.toString()}`);
const probe = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
const port = probe.port;
probe.stop(true);
process.env.PT_VSOCK_PROXY_PORT = String(port);
process.env.PT_VSOCK_PROXY_CA = join(dir, 'cert.pem');
process.env.PT_CACHE_GRANT_ACTIVE_KID = 'drive-subimage-int';
process.env.PT_CACHE_GRANT_PRIVATE_KEY = Buffer.alloc(32, 43).toString('base64url');

const { dbTest, intPg, DB_READY } = await import('../test/integration');
const { cleanupOrg, makeHost, makeOrg } = await import('../test/factories');
const { newCommitId, newVolumeId } = await import('./paths');

// Every folder exists: the stat says so.
const gateway = Bun.serve({
  hostname: '127.0.0.1', port,
  tls: { cert: readFileSync(join(dir, 'cert.pem')), key: readFileSync(join(dir, 'key.pem')) },
  fetch(req) {
    const u = new URL(req.url);
    if (u.pathname.endsWith('/stat')) return Response.json({ path: u.searchParams.get('path'), type: 'dir', size: 0, mtime: 0 });
    return Response.json({ code: 'unavailable', error: 'stand-in gateway' }, { status: 503 });
  },
});

const pg = intPg();
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'f'.repeat(64);
let orgId = '';
let hostId = '';
const vols: string[] = [];

// A volume with two head commits; `images` are the sub_path images already
// derived, as [seq, subPath]. Seq 1 is `oldAgeS` old.
async function volume(syncMode: 'drive' | 'git', images: Array<[number, string]>, oldAgeS = 120) {
  const volId = newVolumeId();
  vols.push(volId);
  const c1 = newCommitId(), c2 = newCommitId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, sync_mode)
           VALUES (${volId}, ${orgId}, ${volId.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${hostId}, 2, 2, ${syncMode})`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, created_at)
           VALUES (${c1}, ${volId}, ${orgId}, 1, true, 'init', 'system', ${sha('1')}, ${sha('e')}, 1073741824, true, now() - make_interval(secs => ${oldAgeS})),
                  (${c2}, ${volId}, ${orgId}, 2, true, 'merge', 'system', ${sha('2')}, ${sha('d')}, 1073741824, true, now())`;
  await pg`UPDATE volumes SET head_commit_id = ${c2} WHERE id = ${volId}`;
  for (const [seq, sub] of images) {
    await pg`INSERT INTO volume_subimages (volume_id, commit_id, sub_path, image_sha, index_sha, size_bytes)
             VALUES (${volId}, ${seq === 1 ? c1 : c2}, ${sub}, ${sha(seq === 1 ? 'a' : 'b')}, ${sha('c')}, 1073741824)`;
  }
  return { volId, c1, c2 };
}

// The gateway's derivations failing for `ms` (an S3 block whose GET never
// answers, as on prod 2026-10-31): every derivation command for `subPath` that
// appears in that window is marked failed. Resolves to how many there were.
async function failDerivations(volId: string, subPath: string, ms = 3_000): Promise<number> {
  const ids = new Set<string>();
  for (const end = Date.now() + ms; Date.now() < end;) {
    const done = await pg`UPDATE host_commands SET status = 'failed', error_message = 'volimg: read source: timeout awaiting response headers'
                          WHERE op = 'volume.gateway.subimage' AND payload->>'volumeId' = ${volId} AND payload->>'subPath' = ${subPath}
                            AND status <> 'failed' RETURNING id`;
    for (const r of done) ids.add(r.id);
    await Bun.sleep(25);
  }
  return ids.size;
}

const quiet = async <T>(f: () => Promise<T>): Promise<T> => {
  const warn = console.warn; console.warn = () => {};
  try { return await f(); } finally { console.warn = warn; }
};

const specs = (volId: string) => [
  { mountPath: '/drives/me', volume: volId, readOnly: false, subdir: 'Users/a' },
  { mountPath: '/drives/company', volume: volId, readOnly: false, subdir: 'Company' },
];

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET metadata = COALESCE(metadata, '{}'::jsonb) || '{"volChunkV": 1}'::jsonb, vol_v = 3, vol_config_fingerprint = ${FP}, internal_ip = '127.0.0.1', proxy_reachable = true WHERE id = ${hostId}`;
});

afterAll(async () => {
  gateway.stop(true);
  rmSync(dir, { recursive: true, force: true });
  if (!DB_READY) return pg.end();
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  for (const v of vols) {
    await pg`DELETE FROM volume_subimages WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
    await pg`DELETE FROM volumes WHERE id = ${v}`;
  }
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

dbTest('a drive mount opens on the earlier head\'s image while the head\'s is derived, and asks for the head\'s', async () => {
  const { prepareMounts, mountPlacement } = await import('./mounts');
  const { DRIVE_SYNC_MIN_VOL_V } = await import('./driveSync');
  // Users/a has the head's image; Company only an earlier one.
  const { volId, c1, c2 } = await volume('drive', [[2, 'Users/a'], [1, 'Company']]);
  const t0 = performance.now();
  const [me, company] = await prepareMounts(orgId, specs(volId), { subimageWaitMs: 20_000, mayCreateSubdirs: false, openBehindHead: true });
  const elapsed = performance.now() - t0;
  expect(me!.commit.commitId).toBe(c2);
  expect(me!.baseCommitId).toBe(c2);
  expect(me!.behindHead).toBeUndefined();
  // Based on what its device holds, and marked for a host that catches it up.
  expect(company!.commit.commitId).toBe(c1);
  expect(company!.commit.imageSha).toBe(sha('a'));
  expect(company!.baseCommitId).toBe(c1);
  expect(company!.behindHead).toBe(true);
  expect(mountPlacement([me!, company!]).minVolV).toBe(DRIVE_SYNC_MIN_VOL_V);
  // The settle (500 ms), not the 20 s derivation wait.
  expect(elapsed).toBeLessThan(5_000);
  // The head's image is still asked for: the sync after boot catches up to it.
  const cmds = await pg`SELECT payload->'commit'->>'commitId' AS commit, payload->>'subPath' AS sub FROM host_commands
                         WHERE op = 'volume.gateway.subimage' AND payload->>'volumeId' = ${volId}`;
  expect(cmds.map((r) => `${r.commit === c2 ? 'head' : 'other'}:${r.sub}`)).toEqual(['head:Company']);
});

dbTest('the mounts of one create are prepared at once', async () => {
  const { prepareMounts } = await import('./mounts');
  // Both folders fall back, so each spends the whole settle: in turn that is
  // two settles end to end.
  const { volId, c1 } = await volume('drive', [[1, 'Users/a'], [1, 'Company']]);
  const t0 = performance.now();
  const out = await prepareMounts(orgId, specs(volId), { subimageWaitMs: 20_000, mayCreateSubdirs: false, openBehindHead: true });
  const elapsed = performance.now() - t0;
  expect(out.map((p) => p.commit.commitId)).toEqual([c1, c1]);
  expect(elapsed).toBeLessThan(950);
});

dbTest('a git-mode volume still waits for the head\'s image', async () => {
  const { prepareMounts } = await import('./mounts');
  const { volId } = await volume('git', [[2, 'Users/a'], [1, 'Company']]);
  const err = await prepareMounts(orgId, specs(volId), { subimageWaitMs: 800, mayCreateSubdirs: false, openBehindHead: true }).then(() => null, (e) => e);
  expect(err?.status).toBe(503);
  expect(String(err?.message)).toContain('still being derived');
});

dbTest('an earlier image past the age bound is not used up front: the mount waits for the head first', async () => {
  const { newestEarlierSubimage } = await import('./mounts');
  const { volId } = await volume('drive', [[2, 'Users/a'], [1, 'Company']], 7_200);
  expect(await newestEarlierSubimage(volId, 'Company', 2, 3_600)).toBeNull();
  expect(await newestEarlierSubimage(volId, 'Company', 2, 10_800)).not.toBeNull();
  expect(await newestEarlierSubimage(volId, 'Company', 2, Number.POSITIVE_INFINITY)).not.toBeNull();
  expect(await newestEarlierSubimage(volId, 'Company', 2, 0)).toBeNull();
});

// Prod 2026-10-31: one stalled S3 block failed every derivation of one folder
// for 37 minutes, and 75 creates answered 503 after their 20 s wait while the
// folder's images from earlier heads (over an hour old) sat unused.
dbTest('a wait that ends without the head\'s image opens on an earlier image of any age, not 503', async () => {
  const { prepareMounts, driveSubimageFallbacks } = await import('./mounts');
  const { volId, c1, c2 } = await volume('drive', [[2, 'Users/a'], [1, 'Company']], 7_200);
  const stale = driveSubimageFallbacks.stale;
  const t0 = performance.now();
  const [me, company] = await quiet(() => prepareMounts(orgId, specs(volId), { subimageWaitMs: 800, mayCreateSubdirs: false, openBehindHead: true }));
  const elapsed = performance.now() - t0;
  expect(me!.commit.commitId).toBe(c2);
  expect(company!.commit.commitId).toBe(c1);
  expect(company!.baseCommitId).toBe(c1);
  expect(company!.behindHead).toBe(true);
  // The head's image was waited for in full first.
  expect(elapsed).toBeGreaterThanOrEqual(750);
  expect(driveSubimageFallbacks.stale).toBe(stale + 1);
});

dbTest('a derivation that FAILS opens on the earlier image at once, without waiting out the rest', async () => {
  const { prepareMounts } = await import('./mounts');
  const { volId, c1 } = await volume('drive', [[2, 'Users/a'], [1, 'Company']], 7_200);
  const failing = failDerivations(volId, 'Company');
  const t0 = performance.now();
  const [, company] = await quiet(() => prepareMounts(orgId, specs(volId), { subimageWaitMs: 15_000, mayCreateSubdirs: false, openBehindHead: true }));
  const elapsed = performance.now() - t0;
  expect(await failing).toBeGreaterThan(0);
  expect(company!.commit.commitId).toBe(c1);
  expect(company!.behindHead).toBe(true);
  expect(elapsed).toBeLessThan(5_000);
});

dbTest('with vol.subimage_failed_fallback off, a failed or slow derivation answers 503 as before', async () => {
  const { prepareMounts } = await import('./mounts');
  const { setConfig, K } = await import('../config');
  await setConfig(K.VOL_SUBIMAGE_FAILED_FALLBACK, false, 'driveSubimageFallback.int.test');
  try {
    const slow = await volume('drive', [[2, 'Users/a'], [1, 'Company']], 7_200);
    const err = await prepareMounts(orgId, specs(slow.volId), { subimageWaitMs: 800, mayCreateSubdirs: false, openBehindHead: true }).then(() => null, (e) => e);
    expect(err?.status).toBe(503);
    expect(String(err?.message)).toContain('still being derived');
    const broken = await volume('drive', [[2, 'Users/a'], [1, 'Company']], 7_200);
    const failing = failDerivations(broken.volId, 'Company');
    const err2 = await prepareMounts(orgId, specs(broken.volId), { subimageWaitMs: 15_000, mayCreateSubdirs: false, openBehindHead: true }).then(() => null, (e) => e);
    expect(await failing).toBeGreaterThan(0);
    expect(err2?.status).toBe(503);
    expect(String(err2?.message)).toContain('deriving the sub_path image failed');
  } finally {
    await setConfig(K.VOL_SUBIMAGE_FAILED_FALLBACK, true, 'driveSubimageFallback.int.test');
  }
});

dbTest('a folder with no earlier image at all still answers 503 when its wait ends', async () => {
  const { prepareMounts } = await import('./mounts');
  const { volId } = await volume('drive', [[2, 'Users/a']]);
  const err = await prepareMounts(orgId, specs(volId), { subimageWaitMs: 800, mayCreateSubdirs: false, openBehindHead: true }).then(() => null, (e) => e);
  expect(err?.status).toBe(503);
  expect(String(err?.message)).toContain('still being derived');
});

dbTest('a mount attached to a running sandbox (no openBehindHead) still waits for the head\'s image', async () => {
  const { prepareMounts } = await import('./mounts');
  const { volId } = await volume('drive', [[2, 'Users/a'], [1, 'Company']]);
  const err = await prepareMounts(orgId, specs(volId), { subimageWaitMs: 800, mayCreateSubdirs: false }).then(() => null, (e) => e);
  expect(err?.status).toBe(503);
});

dbTest('an exclusive mount never opens behind its head', async () => {
  const { prepareMounts } = await import('./mounts');
  const { volId } = await volume('drive', [[1, 'Company']]);
  const err = await prepareMounts(orgId, [{ mountPath: '/work', volume: volId, readOnly: false, subdir: 'Company', exclusive: true } as any],
    { subimageWaitMs: 800, mayCreateSubdirs: false, openBehindHead: true }).then(() => null, (e) => e);
  expect(err?.status).toBe(503);
});
