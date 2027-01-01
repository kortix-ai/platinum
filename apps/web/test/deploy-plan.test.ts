// /deploy: the requests the Deploy click sends (app/deploy/plan.ts deploy()), against a fake API. The order (keys,
// create, link), what each body holds, the retries a build and a lost answer need, the residential fallback, and that
// a failed deploy leaves no secret behind. The live run is the giga check deploy.button_runs_repo.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DeployError, agentPrompt, cliCommand, deploy, deployQuery, secretName, type Api, type DeployPlan } from '../app/deploy/plan';

const PLAN: DeployPlan = {
  repo: 'kubet/kap', ref: null, commit: 'a'.repeat(40), dir: null,
  manifest_url: '', source_url: '', name: 'kap', description: null,
  image: 'ghcr.io/kubet/kap:0.10.1', command: null, port: 8080, cpu: 1, ram_mb: 1024, disk_gb: 4, sleep_after_minutes: 10,
  env: {}, secrets: [
    { env: 'OPENAI_API_KEY', hosts: ['api.openai.com'], description: null, optional: false },
    { env: 'GITHUB_TOKEN', hosts: ['api.github.com'], description: null, optional: true },
  ],
  residential_proxy: { country: 'gb', bypass: [] },
  estimate: { running_usd_per_hour: 0.0435, asleep_usd_per_month: 0.21 },
  sandbox: { image: { base_image: 'ghcr.io/kubet/kap:0.10.1' }, cpu: 1, ram_mb: 1024, disk_gb: 4, auto_stop_minutes: 10, network: { residential_proxy: { country: 'gb' } }, metadata: { deploy: { repo: 'kubet/kap', commit: 'a'.repeat(40) } } },
  expose: { port: 8080, ttl_seconds: 31536000 },
};

type Sent = { method: string; path: string; body?: any; headers?: Record<string, string> };
function fakeApi(answers: ((s: Sent) => { status: number; body: any } | undefined)[]): { api: Api; sent: Sent[] } {
  const sent: Sent[] = [];
  const api: Api = async (method, path, body, headers) => {
    const s = { method, path, body, headers };
    sent.push(s);
    for (const a of answers) { const r = a(s); if (r) return r; }
    if (method === 'POST' && path === '/v1/secrets') return { status: 201, body: { id: `sec_${sent.length}` } };
    if (method === 'POST' && path.startsWith('/v1/sandboxes?')) return { status: 201, body: { id: 'sbx_1', state: 'running' } };
    if (method === 'POST' && path === '/v1/sandboxes/sbx_1/expose') return { status: 200, body: { url: 'https://8080-sbx.example/?t=x', public: false } };
    if (method === 'DELETE') return { status: 200, body: {} };
    return { status: 404, body: { error: 'unexpected ' + method + ' ' + path } };
  };
  return { api, sent };
}
const noWait = { pause: async () => {} };

test('keys, then the plan\'s create, then a private link', async () => {
  const { api, sent } = fakeApi([]);
  const steps: string[] = [];
  const r = await deploy(PLAN, { OPENAI_API_KEY: ' sk-1 ' }, api, (s) => steps.push(s), noWait);
  assert.deepEqual(steps, ['keys', 'build', 'start', 'link']);
  assert.match(r.name, /^kap-[0-9a-f]{4}$/);
  assert.equal(r.url, 'https://8080-sbx.example/?t=x');
  assert.equal(r.residential, 'on');
  assert.deepEqual(sent.map((s) => `${s.method} ${s.path.split('?')[0]}`), ['POST /v1/secrets', 'POST /v1/sandboxes', 'POST /v1/sandboxes/sbx_1/expose']);
  // The optional key left blank is not stored; the one given is, trimmed, placeholder mode, to its hosts only.
  assert.deepEqual(sent[0].body, { name: `${r.name}-openai-api-key`, value: 'sk-1', allow: ['api.openai.com'], mode: 'placeholder', description: 'OPENAI_API_KEY for kubet/kap' });
  assert.deepEqual(sent[1].body, { ...PLAN.sandbox, name: r.name, secrets: [{ secret: `${r.name}-openai-api-key`, env: 'OPENAI_API_KEY' }] });
  assert.match(sent[1].headers?.['Idempotency-Key'] ?? '', /^deploy-kap-/);
  assert.deepEqual(sent[2].body, { port: 8080, ttl_seconds: 31536000 });
});

test('a required key left blank: nothing is sent', async () => {
  const { api, sent } = fakeApi([]);
  await assert.rejects(deploy(PLAN, { OPENAI_API_KEY: '  ' }, api, () => {}, noWait), (e: DeployError) => e.code === 'missing_key');
  assert.equal(sent.length, 0);
});

test('a build in progress and a lost answer are retried with the same Idempotency-Key', async () => {
  let n = 0;
  const { api, sent } = fakeApi([(s) => {
    if (!s.path.startsWith('/v1/sandboxes?')) return undefined;
    n++;
    if (n === 1) return { status: 503, body: { code: 'image_build_pending', retryable: true, retry_after: 5 } };
    if (n === 2) return { status: 504, body: {} };
    return undefined;
  }]);
  await deploy(PLAN, { OPENAI_API_KEY: 'sk-1' }, api, () => {}, noWait);
  const creates = sent.filter((s) => s.path.startsWith('/v1/sandboxes?'));
  assert.equal(creates.length, 3);
  assert.equal(new Set(creates.map((c) => c.headers?.['Idempotency-Key'])).size, 1);
});

test('the same 502 every time is given up after a few tries, not for 15 minutes', async () => {
  const { api, sent } = fakeApi([(s) => (s.path.startsWith('/v1/sandboxes?') ? { status: 502, body: {} } : undefined)]);
  await assert.rejects(deploy(PLAN, { OPENAI_API_KEY: 'sk-1' }, api, () => {}, noWait));
  assert.equal(sent.filter((s) => s.path.startsWith('/v1/sandboxes?')).length, 5);
  assert.equal(sent.filter((s) => s.method === 'DELETE').length, 1);   // and its secret is gone
});

test('no bought credit: the residential IP is dropped and the app starts without it', async () => {
  const { api, sent } = fakeApi([(s) => (s.path.startsWith('/v1/sandboxes?') && s.body?.network
    ? { status: 402, body: { code: 'residential_proxy_requires_payment', error: 'buy credits' } } : undefined)]);
  const r = await deploy(PLAN, { OPENAI_API_KEY: 'sk-1' }, api, () => {}, noWait);
  assert.equal(r.residential, 'skipped');
  const creates = sent.filter((s) => s.path.startsWith('/v1/sandboxes?'));
  assert.equal(creates.length, 2);
  assert.equal(creates[1].body.network, undefined);
});

test('a deployment without the residential IP: it starts without it', async () => {
  const { api, sent } = fakeApi([(s) => (s.path.startsWith('/v1/sandboxes?') && s.body?.network
    ? { status: 400, body: { code: 'residential_proxy_unavailable', error: 'not offered here' } } : undefined)]);
  const r = await deploy(PLAN, { OPENAI_API_KEY: 'sk-1' }, api, () => {}, noWait);
  assert.equal(r.residential, 'skipped');
  assert.equal(sent.filter((s) => s.path.startsWith('/v1/sandboxes?')).length, 2);
});

test('a sandbox deleted while starting ends the wait at once', async () => {
  const { api } = fakeApi([(s) => (s.path.startsWith('/v1/sandboxes?') ? { status: 202, body: { id: 'sbx_1', state: 'provisioning' } }
    : s.method === 'GET' ? { status: 200, body: { id: 'sbx_1', state: 'deleted' } } : undefined)]);
  await assert.rejects(deploy(PLAN, { OPENAI_API_KEY: 'sk-1' }, api, () => {}, noWait), (e: DeployError) => e.code === 'not_running' && e.sandboxId === 'sbx_1');
});

test('a refused create deletes the secrets it stored', async () => {
  const { api, sent } = fakeApi([(s) => (s.path.startsWith('/v1/sandboxes?') ? { status: 402, body: { code: 'insufficient_credits', error: 'insufficient credits' } } : undefined)]);
  await assert.rejects(deploy(PLAN, { OPENAI_API_KEY: 'sk-1', GITHUB_TOKEN: 'gh-1' }, api, () => {}, noWait),
    (e: DeployError) => e.code === 'insufficient_credits');
  const made = sent.filter((s) => s.path === '/v1/secrets').length;
  const deleted = sent.filter((s) => s.method === 'DELETE' && s.path.startsWith('/v1/secrets/'));
  assert.equal(made, 2);
  assert.equal(deleted.length, 2);
});

test('names, links and the command', () => {
  assert.equal(secretName('kap-ab12', 'OPENAI_API_KEY'), 'kap-ab12-openai-api-key');
  assert.equal(deployQuery({ repo: ' kubet/kap ', ref: '', dir: 'x', }).toString(), 'repo=kubet%2Fkap&dir=x');
  // No --key: the repository never picks which of the person's environment variables are read.
  assert.equal(cliCommand({ repo: 'kubet/kap', ref: 'v1', dir: null }), 'pt deploy kubet/kap --ref v1');
  // A ref or folder is one shell word (the API refuses a folder that starts with -).
  assert.equal(cliCommand({ repo: 'a/b', ref: "x'; rm -rf ~ #", dir: 'apps/web app' }), `pt deploy a/b --ref 'x'\\''; rm -rf ~ #' --dir 'apps/web app'`);
  assert.match(agentPrompt('/deploy?repo=kubet%2Fkap'), /^Set this up for me: https:\/\/[^ ]+\/deploy\?repo=kubet%2Fkap$/);
});
