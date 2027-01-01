// The plan GET /v1/deploy/plan answers (apps/api/src/deployPlan.ts), and the steps that start it: store each key as
// a placeholder-mode secret bound to the plan's hosts, create the sandbox from the plan's body, open a private link.
// Every step is an existing route with the visitor's session, so its refusals are that route's own.
// `pt deploy` (packages/cli/src/commands/deploy.ts) sends the same requests.

import { SITE_ORIGIN } from '@/lib/site';

export type DeployPlan = {
  repo: string; ref: string | null; commit: string; dir: string | null;
  manifest_url: string; source_url: string;
  name: string; description: string | null;
  image: string; command: string | null; port: number; cpu: number; ram_mb: number; disk_gb: number; sleep_after_minutes: number;
  env: Record<string, string>;
  secrets: { env: string; hosts: string[]; description: string | null; optional: boolean }[];
  residential_proxy: { country: string | null; bypass: string[] } | null;
  estimate: { running_usd_per_hour: number; asleep_usd_per_month: number };
  sandbox: Record<string, unknown>;
  expose: { port: number; ttl_seconds: number };
};
export type PlanRefusal = { status: number; code: string; error: string; issues?: { path: string; message: string }[] };

/** The query a deploy link carries, without anything else a visitor appended. */
export function deployQuery(v: { repo?: string; ref?: string; dir?: string }): URLSearchParams {
  const q = new URLSearchParams();
  for (const k of ['repo', 'ref', 'dir'] as const) { const s = (v[k] ?? '').trim().slice(0, 300); if (s) q.set(k, s); }
  return q;
}

/** What "Let your agent do it" copies. `here` is the page's path and query. */
export const agentPrompt = (here: string) => `Set this up for me: ${SITE_ORIGIN}${here}`;

/** A word as the shell reads it: bare when it is plain, else single-quoted. */
const sh = (w: string) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(w) && !w.startsWith('-') ? w : `'${w.replace(/'/g, `'\\''`)}'`);

/** The pt command that deploys the same plan. No --key: which of a person's environment variables are read is theirs
 *  to name, never the repository's (pt deploy asks for each key at a hidden prompt). */
export const cliCommand = (p: Pick<DeployPlan, 'repo' | 'ref' | 'dir'>) =>
  ['pt deploy', sh(p.repo), ...(p.ref ? ['--ref', sh(p.ref)] : []), ...(p.dir ? ['--dir', sh(p.dir)] : [])].join(' ');

/** Refusals of the residential IP that mean "start without it": not bought, not offered here, or out of budget. */
export const RESIDENTIAL_UNAVAILABLE = new Set(['residential_proxy_requires_payment', 'residential_proxy_unavailable', 'residential_proxy_budget_exhausted']);
/** States a sandbox does not leave for running by itself. */
const SETTLED = new Set(['error', 'failed', 'stopped', 'deleted', 'deleting', 'lost', 'archived']);

export type Step = 'keys' | 'build' | 'start' | 'link';
export type Api = (method: string, path: string, body?: unknown, headers?: Record<string, string>) => Promise<{ status: number; body: any }>;
export type Started = { id: string; name: string; url: string; residential: 'on' | 'skipped' | 'none' };

export class DeployError extends Error {
  constructor(message: string, public code: string, public sandboxId?: string) { super(message); }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const say = (b: any, status: number) => (typeof b?.error === 'string' && b.error ? b.error : `the request failed (${status})`);
const suffix = () => Array.from(crypto.getRandomValues(new Uint8Array(2)), (x) => x.toString(16).padStart(2, '0')).join('');
/** A secret's name: the sandbox's, then the variable's (secrets are lowercase, ≤ 64). */
export const secretName = (sandbox: string, env: string) => `${sandbox}-${env.toLowerCase().replace(/_/g, '-')}`.slice(0, 64);

/** Start `plan` with `keys` (variable → value). Keys left blank must be optional. */
export async function deploy(plan: DeployPlan, keys: Record<string, string>, api: Api, onStep: (s: Step) => void = () => {},
  opts: { pause?: (ms: number) => Promise<void>; deadlineMs?: number } = {}): Promise<Started> {
  const pause = opts.pause ?? sleep;
  const until = Date.now() + (opts.deadlineMs ?? 15 * 60_000);
  for (const s of plan.secrets) {
    if (!s.optional && !keys[s.env]?.trim()) throw new DeployError(`${s.env} is required`, 'missing_key');
  }
  const name = `${plan.name}-${suffix()}`;
  const made: string[] = [];
  const unmake = async () => { for (const id of made) await api('DELETE', `/v1/secrets/${id}`).catch(() => {}); };
  try {
    onStep('keys');
    const attach: { secret: string; env: string }[] = [];
    for (const s of plan.secrets) {
      const value = keys[s.env]?.trim();
      if (!value) continue;
      const r = await api('POST', '/v1/secrets', {
        name: secretName(name, s.env), value, allow: s.hosts, mode: 'placeholder', description: `${s.env} for ${plan.repo}`,
      });
      if (r.status !== 201) throw new DeployError(`storing ${s.env}: ${say(r.body, r.status)}`, r.body?.code ?? 'secret_refused');
      made.push(r.body.id);
      attach.push({ secret: secretName(name, s.env), env: s.env });
    }

    onStep('build');
    // One key for every try of this create: a retry after a lost answer gets the sandbox the first try made.
    const key = `deploy-${name}-${suffix()}${suffix()}`;
    let body: Record<string, unknown> = { ...plan.sandbox, name, ...(attach.length ? { secrets: attach } : {}) };
    let residential: Started['residential'] = plan.residential_proxy ? 'on' : 'none';
    let r: { status: number; body: any };
    // A build in progress is waited out; a lost answer (502, 504) is tried again a few times only.
    let lost = 0;
    for (;;) {
      r = await api('POST', '/v1/sandboxes?wait_for_state=running&wait_timeout_ms=60000', body, { 'Idempotency-Key': key });
      if (r.status >= 400 && RESIDENTIAL_UNAVAILABLE.has(r.body?.code) && body.network) {
        const { network: _n, ...rest } = body;
        body = rest; residential = 'skipped';
        continue;
      }
      const building = r.status === 503 && (r.body?.code === 'image_build_pending' || r.body?.retryable === true);
      if ((building || ((r.status === 502 || r.status === 504) && ++lost <= 4)) && Date.now() < until) { await pause(Math.max(1, Number(r.body?.retry_after) || 5) * 1000); continue; }
      break;
    }
    if (r.status >= 300) throw new DeployError(say(r.body, r.status), r.body?.code ?? 'create_refused');

    onStep('start');
    const id: string = r.body.id;
    let state: string = r.body.state;
    while (state !== 'running') {
      if (SETTLED.has(state) || Date.now() > until) {
        throw new DeployError(`the sandbox is ${state}${r.body?.error_message ? `: ${r.body.error_message}` : ''}`, 'not_running', id);
      }
      await pause(1500);
      r = await api('GET', `/v1/sandboxes/${id}`);
      state = r.body?.state ?? state;
    }
    made.length = 0;   // the sandbox holds them now

    onStep('link');
    const e = await api('POST', `/v1/sandboxes/${id}/expose`, plan.expose);
    if (e.status >= 300 || !e.body?.url) throw new DeployError(`opening its link: ${say(e.body, e.status)}`, e.body?.code ?? 'expose_refused', id);
    return { id, name, url: e.body.url, residential };
  } catch (err) {
    await unmake();
    throw err;
  }
}
