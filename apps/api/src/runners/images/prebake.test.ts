// Runners: the warm-template prebake (prebake.sh). Its prebake_images alone
// (the whole script scrubs the machine's credential files), with GNU du -b
// and stat -c as in the build VM, a stub skopeo that writes a real one-layer
// OCI archive, and the real tar, jq and gzip reading the archives back.
import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = join(import.meta.dir, 'prebake.sh');
const DIGEST = `sha256:${'ab'.repeat(32)}`;

test('prebake.sh parses, and drops its build credentials before it ends', () => {
  expect(Bun.spawnSync(['bash', '-n', SCRIPT]).exitCode).toBe(0);
  const s = readFileSync(SCRIPT, 'utf8');
  expect(s).toContain('rm -f "$GIT_TOKEN_FILE"');
  expect(s).toContain('rm -rf "$REPO_DIR"');
  // Where run-job.sh looks for a warm template's store and images.
  expect(s).toContain('/opt/ci/warm/pnpm-store');
  expect(s).toContain('${IMAGES_DIR:-/opt/ci/warm/images}');
});

describe.skipIf(process.platform !== 'linux')('prebake.sh copies the images without a Docker daemon', () => {
  let d = '';
  afterEach(() => { if (d) rmSync(d, { recursive: true, force: true }); d = ''; });

  /**
   * prebake_images with a stub skopeo that writes a real one-layer OCI
   * archive (a gzipped layer of `unpacked` zero bytes; refs containing
   * `missing` fail), and stub dpkg and sleep.
   */
  const prebake = (env: Record<string, string>, unpacked = 1024) => {
    d = mkdtempSync(join(tmpdir(), 'ci-prebake-'));
    mkdirSync(join(d, 'bin'));
    const exe = (n: string, body: string) => { writeFileSync(join(d, 'bin', n), `#!/bin/bash\n${body}\n`); chmodSync(join(d, 'bin', n), 0o755); };
    // The layer, the manifest naming it, the index naming the manifest: an OCI layout, tarred.
    const oci = join(d, 'oci');
    const r = Bun.spawnSync(['bash', '-c', `set -e; mkdir -p "$1/blobs/sha256"; cd "$1"
head -c ${unpacked} /dev/zero | gzip -1 > l; ld=$(sha256sum l | cut -c1-64); mv l blobs/sha256/$ld
printf '{"schemaVersion":2,"layers":[{"mediaType":"application/vnd.oci.image.layer.v1.tar+gzip","digest":"sha256:%s"}]}' $ld > m
md=$(sha256sum m | cut -c1-64); mv m blobs/sha256/$md
printf '{"schemaVersion":2,"manifests":[{"digest":"sha256:%s"}]}' $md > index.json
tar -cf ../archive.tar index.json blobs`, 'mk', oci]);
    expect(r.exitCode).toBe(0);
    exe('skopeo', `echo "$*" >> "${d}/skopeo.calls"
for a; do case "$a" in docker://*missing*) exit 1;; oci-archive:*) f="\${a#oci-archive:}"; cp "${d}/archive.tar" "\${f%%:*}";; esac; done`);
    exe('dpkg', 'echo amd64');
    exe('sleep', 'exit 0');
    const fn = Bun.spawnSync(['sed', '-n', '-e', '/^log() /p', '-e', '/^oci_unpacked_bytes() {$/,/^}$/p', '-e', '/^prebake_images() {$/,/^}$/p', SCRIPT]).stdout.toString();
    expect(fn).toContain('prebake_images() {');
    expect(fn).toContain('oci_unpacked_bytes() {');
    const p = Bun.spawnSync(['bash', '-c', `set -euo pipefail\n${fn}\ncap_bytes=$(( \${MAX_GB:-8} * 1073741824 )); store_bytes=\${STORE_BYTES:-0}\nprebake_images`], {
      env: { PATH: `${join(d, 'bin')}:${process.env.PATH}`, IMAGES_DIR: join(d, 'images'), ...env },
    });
    return { code: p.exitCode, err: p.stderr.toString(), calls: existsSync(join(d, 'skopeo.calls')) ? readFileSync(join(d, 'skopeo.calls'), 'utf8').trim().split('\n') : [] };
  };

  test('one OCI archive per image, tagged as jobs ask for it; a pinned one is fetched by digest; a failed one is listed as skipped', () => {
    const r = prebake({ PREBAKE_IMAGES: `ghcr.io/a/b:1 ghcr.io/a/c:2@${DIGEST} ghcr.io/a/missing:3` });
    expect(r.code).toBe(0);
    expect(r.calls[0]).toBe(`copy --quiet --override-os linux --override-arch amd64 docker://ghcr.io/a/b:1 oci-archive:${d}/images/01.tar:ghcr.io/a/b:1`);
    expect(r.calls[1]).toBe(`copy --quiet --override-os linux --override-arch amd64 docker://ghcr.io/a/c@${DIGEST} oci-archive:${d}/images/02.tar:ghcr.io/a/c:2`);
    expect(r.calls.filter(c => c.includes('missing'))).toHaveLength(3); // three attempts
    expect(readdirSync(join(d, 'images')).sort()).toEqual(['01.tar', '02.tar']);
    expect(readFileSync(join(d, 'images.txt'), 'utf8')).toBe('ok ghcr.io/a/b:1\nok ghcr.io/a/c:2\nskipped ghcr.io/a/missing:3\n');
    expect(r.err).toMatch(/images .*: 0 MiB, 0 MiB unpacked, 2 of 3/);
  });

  test('a Docker Hub image is archived under its full name (the containerd store keeps names as written); the list keeps what jobs ask for', () => {
    const r = prebake({ PREBAKE_IMAGES: 'postgres:16-alpine bitnami/redis:7 localhost:5000/a/b:1 registry.local/a:2' });
    expect(r.code).toBe(0);
    expect(r.calls.map(c => c.split(' ').slice(-2).join(' '))).toEqual([
      `docker://postgres:16-alpine oci-archive:${d}/images/01.tar:docker.io/library/postgres:16-alpine`,
      `docker://bitnami/redis:7 oci-archive:${d}/images/02.tar:docker.io/bitnami/redis:7`,
      `docker://localhost:5000/a/b:1 oci-archive:${d}/images/03.tar:localhost:5000/a/b:1`,
      `docker://registry.local/a:2 oci-archive:${d}/images/04.tar:registry.local/a:2`,
    ]);
    expect(readFileSync(join(d, 'images.txt'), 'utf8')).toBe('ok postgres:16-alpine\nok bitnami/redis:7\nok localhost:5000/a/b:1\nok registry.local/a:2\n');
  });

  test('the layers are measured unpacked; the build fails when the store plus the images is over MAX_GB', () => {
    // The image unpacks to 64 MiB: with a 900 MiB store it fits 1 GiB, with a 980 MiB one it does not.
    const ok = prebake({ PREBAKE_IMAGES: 'ghcr.io/a/b:1', MAX_GB: '1', STORE_BYTES: String(900 * 1048576) }, 64 * 1048576);
    expect(ok.err).toMatch(/image ghcr.io\/a\/b:1: 0 MiB, 64 MiB unpacked/);
    expect(ok.code).toBe(0);
    const over = prebake({ PREBAKE_IMAGES: 'ghcr.io/a/b:1', MAX_GB: '1', STORE_BYTES: String(980 * 1048576) }, 64 * 1048576);
    expect(over.code).toBe(1);
    expect(over.err).toMatch(/FATAL: the store \(980 MiB\) plus the images \(0 MiB, 64 MiB unpacked\) is over 1 GiB/);
  });
});
