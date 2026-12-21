// The mirror for Docker Hub's public images, in the two places images.yml pulls
// them: dockerd (hub-mirror.sh, run here with docker, sudo and pkill stubbed)
// and the docker-container builder's own configuration.
import { afterAll, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const REPO = new URL('../..', import.meta.url).pathname;
const doc = Bun.YAML.parse(readFileSync(join(REPO, '.github/workflows/images.yml'), 'utf8')) as any;
const dir = mkdtempSync(join(tmpdir(), 'hub-mirror-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;

/** Runs the script on this daemon.json (null: none). `reloads`: dockerd takes the file when it is told to. */
function run(before: string | null, reloads = true) {
  const d = join(dir, String(++n)), conf = join(d, 'etc/docker/daemon.json'), live = join(d, 'live.json');
  mkdirSync(join(d, 'bin'), { recursive: true });
  if (before !== null) { mkdirSync(join(d, 'etc/docker'), { recursive: true }); writeFileSync(conf, before); }
  const stub = (name: string, body: string) => { writeFileSync(join(d, 'bin', name), `#!/bin/bash\n${body}\n`); chmodSync(join(d, 'bin', name), 0o755); };
  stub('sudo', 'exec "$@"');
  stub('sleep', 'exit 0');
  stub('pkill', reloads ? `[ "$*" = "-HUP -x dockerd" ] && cp '${conf}' '${live}'` : 'exit 1');
  stub('docker', `[ -f '${live}' ] && jq -c '."registry-mirrors"' '${live}' || echo '[]'`);
  const p = Bun.spawnSync(['bash', join(REPO, 'infra/ci/hub-mirror.sh')], { env: { PATH: `${join(d, 'bin')}:${process.env.PATH}`, DAEMON_JSON: conf } });
  return { code: p.exitCode, out: p.stdout.toString(), conf: existsSync(conf) ? readFileSync(conf, 'utf8') : null };
}
const GCR = 'https://mirror.gcr.io';

test('dockerd gets the mirror and keeps what it had, a mirror of its own first', () => {
  for (const [before, after] of [
    [null, { 'registry-mirrors': [GCR] }],
    ['', { 'registry-mirrors': [GCR] }],
    ['{"features":{"containerd-snapshotter":true}}', { features: { 'containerd-snapshotter': true }, 'registry-mirrors': [GCR] }],
    ['{"registry-mirrors":["http://10.42.0.1:5000"]}', { 'registry-mirrors': ['http://10.42.0.1:5000', GCR] }],
    [`{"registry-mirrors":["${GCR}"]}`, { 'registry-mirrors': [GCR] }],
  ] as const) {
    const r = run(before);
    expect(JSON.parse(r.conf!)).toEqual(after as any);
    expect([r.code, r.out.trim()]).toEqual([0, `Docker Hub images come through ${GCR}`]);
  }
});

test('a daemon that cannot be given it pulls as before, and the job goes on', () => {
  const broken = run('{ not json');
  expect([broken.code, broken.conf]).toEqual([0, '{ not json']);
  expect(broken.out).toContain('::warning::');
  const deaf = run('{}', false);
  expect(deaf.code).toBe(0);
  expect(deaf.out).toContain('::warning::dockerd did not take');
});

test('every job that sets up buildx has the mirror in dockerd before it, and in its builder', () => {
  let jobs = 0;
  for (const job of Object.values<any>(doc.jobs)) {
    const at = job.steps.findIndex((s: any) => String(s.uses ?? '').startsWith('docker/setup-buildx-action'));
    if (at < 0) continue;
    jobs++;
    expect(job.steps.slice(0, at).some((s: any) => s.run === 'bash infra/ci/hub-mirror.sh')).toBe(true);
    expect(Bun.TOML.parse(job.steps[at].with['buildkitd-config-inline'])).toEqual({ registry: { 'docker.io': { mirrors: ['mirror.gcr.io'] } } });
  }
  expect(jobs).toBe(2);
});
