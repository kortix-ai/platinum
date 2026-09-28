// Runs the runner controller in a persistent Platinum sandbox.
//
//   PT_API_URL=… PT_TOKEN=… GH_TOKEN=… GH_REPO=kortix-ai/platinum GH_ORG=kortix-ai \
//   GH_APP_ID=… GH_APP_KEY_FILE=path/to/app.pem \
//     bun infra/ci-runners/deploy.ts [git ref, default main]
//
// GH_TOKEN (read access to the repository) fetches the code. With GH_APP_ID
// the controller authenticates as the App and GH_TOKEN stays out of the
// sandbox; without it, GH_TOKEN is the controller's token too.
//
// Creates (or reuses) the sandbox platinum-ci-runners in the API key's org,
// checks out the ref, writes the controller's env, and (re)starts the
// controller under a loop that restarts it if it exits. Rerun to roll to a
// newer ref. Build the runner template (template.ts) on the same Platinum
// first. Extra controller settings (MAX_RUNNERS, MIN_IDLE, IDLE_TTL_MINUTES,
// POLL_MS) are passed through when set.
import { readFileSync } from 'node:fs';
import { Platinum, type Sandbox } from '../../packages/sdk-ts/src/index.ts';
import { TEMPLATE_NAME } from './template.ts';

const NAME = 'platinum-ci-runners';
const BUN_VERSION = '1.3.14';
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
    name: NAME, template: TEMPLATE_NAME, metadata: { ci: 'runner-controller' },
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

const auth = Buffer.from(`x-access-token:${ghToken}`).toString('base64');
console.log(await run(`set -e
command -v bun >/dev/null && [ "$(bun --version)" = ${BUN_VERSION} ] || { curl -fsSL https://bun.sh/install | bash -s bun-v${BUN_VERSION} >/dev/null 2>&1; install -m 0755 "$HOME/.bun/bin/bun" /usr/local/bin/bun; }
mkdir -p /opt/platinum-ci && cd /opt/platinum-ci
[ -d .git ] || { git init -q && git remote add origin https://github.com/${repo}.git; }
git -c http.extraHeader='Authorization: Basic ${auth}' fetch -q --depth 1 origin '${ref}'
git checkout -q --force FETCH_HEAD && git log -1 --format='%h %s'`));

const env: Record<string, string> = { GH_REPO: repo, PT_API_URL: pt.apiUrl, PT_TOKEN: need('PT_TOKEN') };
for (const k of ['GH_ORG', 'MAX_RUNNERS', 'MAX_SPAWNING', 'MIN_IDLE', 'IDLE_TTL_MINUTES', 'POLL_MS', 'MAX_JOB_MINUTES']) {
  if (process.env[k]) env[k] = process.env[k]!;
}
await run('mkdir -p /etc/platinum /var/log/platinum-ci && chmod 0700 /etc/platinum');
if (process.env.GH_APP_ID) {
  await sbx.files.write('/etc/platinum/ci-runners-app.pem', readFileSync(need('GH_APP_KEY_FILE'), 'utf8'));
  await run('chmod 0600 /etc/platinum/ci-runners-app.pem');
  Object.assign(env, { GH_APP_ID: process.env.GH_APP_ID, GH_APP_KEY_FILE: '/etc/platinum/ci-runners-app.pem' });
} else {
  env.GH_TOKEN = ghToken;
}
await sbx.files.write('/etc/platinum/ci-runners.env', Object.entries(env).map(([k, v]) => `${k}=${v}`).join('\n') + '\n');
await run('chmod 0600 /etc/platinum/ci-runners.env');

// Replace the running controller. It keeps no state of its own: sandboxes
// and registered runners are the state, so a restart picks up where the
// last process stopped.
for (const p of await sbx.process.list()) {
  if (p.running && p.cmd.join(' ').includes('ci-runners/controller.ts')) await (await sbx.process.get(p.handle)).kill();
}
await sbx.process.start({
  cmd: ['bash', '-c', 'set -a && . /etc/platinum/ci-runners.env && set +a && while true; do bun infra/ci-runners/controller.ts >>/var/log/platinum-ci/controller.log 2>&1; sleep 5; done'],
  cwd: '/opt/platinum-ci',
});
await Bun.sleep(8_000);
console.log(await run('tail -n 5 /var/log/platinum-ci/controller.log'));
