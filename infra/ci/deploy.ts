// Runs the CI controller in a persistent Platinum sandbox.
//
//   PT_API_URL=… PT_TOKEN=… GH_TOKEN=… GH_REPO=kortix-ai/platinum \
//     bun infra/ci/deploy.ts [git ref, default main]
//
// Creates (or reuses) the sandbox platinum-ci-checks in the API key's org,
// checks out the ref, publishes the controller's port for log links, writes
// its env, and (re)starts it under a loop that restarts it if it exits. Its
// state and logs live in /var/lib/platinum-ci, so a restart or a redeploy
// picks up where the last process stopped. Rerun to roll to a newer ref.
// Build the CI template (template.ts) on the same Platinum first.
//
// Passed through when set: CLONE_TOKEN, CI_BRANCHES, CI_PULLS, MAX_CONCURRENT,
// POLL_MS, CI_BATCH_SANDBOXES, CI_BATCH_CPU, CI_BATCH_RAM_MB, CI_BATCH_DISK_GB,
// CI_PR_BACKFILL_HOURS, CI_CPU, CI_RAM_MB, CI_DISK_GB.
import { Platinum, type Sandbox } from '../../packages/sdk-ts/src/index.ts';
import { TEMPLATE_NAME } from './template.ts';

const NAME = 'platinum-ci-checks';
const BUN_VERSION = '1.3.14';
const PORT = 8787;
const ref = process.argv[2] ?? 'main';
const need = (k: string) => { const v = process.env[k]; if (!v) throw new Error(`${k} is required`); return v; };
const repo = need('GH_REPO');
const ghToken = need('GH_TOKEN');
const pt = new Platinum();

const existing = (await pt.sandboxes.list({ limit: 200 })).rows.find(s => s.name === NAME && !s.deletedAt);
let sbx: Sandbox;
if (existing) {
  sbx = await pt.sandboxes.connect(existing.id);
  if (existing.state !== 'running') await sbx.start({ waitForRunning: true });
} else {
  sbx = await pt.sandboxes.create({
    name: NAME, template: TEMPLATE_NAME, metadata: { ci: 'checks-controller' },
    // Never stopped, archived or deleted by the platform: it is the CI.
    auto_stop_minutes: 0, auto_archive_days: 0, auto_delete_days: 0,
  }, { waitForRunning: true, waitTimeoutMs: 180_000 });
}
console.log(`sandbox ${sbx.id} (${existing ? 'reused' : 'created'})`);

const run = async (script: string) => {
  const r = await sbx.sh(script, { timeoutMs: 280_000 });
  if (r.exit_code !== 0) throw new Error(`${script.split('\n')[0]}: ${(r.stdout + r.stderr).slice(-800)}`);
  return r.stdout.trim();
};

const auth = Buffer.from(`x-access-token:${process.env.CLONE_TOKEN ?? ghToken}`).toString('base64');
console.log(await run(`set -e
command -v bun >/dev/null && [ "$(bun --version)" = ${BUN_VERSION} ] || { curl -fsSL https://bun.sh/install | bash -s bun-v${BUN_VERSION} >/dev/null 2>&1; install -m 0755 "$HOME/.bun/bin/bun" /usr/local/bin/bun; }
mkdir -p /opt/platinum-ci && cd /opt/platinum-ci
[ -d .git ] || { git init -q && git remote add origin https://github.com/${repo}.git; }
git -c http.extraHeader='Authorization: Basic ${auth}' fetch -q --depth 1 origin '${ref}'
git checkout -q --force FETCH_HEAD && git log -1 --format='%h %s'`));

const url = (await sbx.expose(PORT, { public: true })).url.replace(/\/+$/, '');

const env: Record<string, string> = {
  GH_REPO: repo, GH_TOKEN: ghToken, PT_API_URL: pt.apiUrl, PT_TOKEN: need('PT_TOKEN'),
  CI_DATA_DIR: '/var/lib/platinum-ci', CI_CONFIG_DIR: '/etc/platinum/ci', CI_PUBLIC_URL: url, CI_PORT: String(PORT),
};
for (const k of ['CLONE_TOKEN', 'CI_BRANCHES', 'CI_PULLS', 'MAX_CONCURRENT', 'POLL_MS', 'CI_BATCH_SANDBOXES', 'CI_BATCH_CPU',
  'CI_BATCH_RAM_MB', 'CI_BATCH_DISK_GB', 'CI_PR_BACKFILL_HOURS', 'CI_CPU', 'CI_RAM_MB', 'CI_DISK_GB']) {
  if (process.env[k] !== undefined) env[k] = process.env[k]!;
}
await run('mkdir -p /etc/platinum/ci /var/lib/platinum-ci && chmod 0700 /etc/platinum');
await sbx.files.write('/etc/platinum/ci.env', Object.entries(env).map(([k, v]) => `${k}=${v}`).join('\n') + '\n');
await run('chmod 0600 /etc/platinum/ci.env');

for (const p of await sbx.process.list()) {
  if (p.running && p.cmd.join(' ').includes('ci/controller.ts')) await (await sbx.process.get(p.handle)).kill();
}
await sbx.process.start({
  cmd: ['bash', '-c', 'set -a && . /etc/platinum/ci.env && set +a && while true; do bun infra/ci/controller.ts >>/var/lib/platinum-ci/controller.log 2>&1; sleep 5; done'],
  cwd: '/opt/platinum-ci',
});
await Bun.sleep(8_000);
console.log(`logs: ${url}/logs/<run id>   health: ${url}/health`);
console.log(await run('tail -n 5 /var/lib/platinum-ci/controller.log'));
