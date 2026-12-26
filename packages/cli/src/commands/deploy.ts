// pt deploy <owner/name>: what the Deploy to Platinum button does, from a terminal or an agent.
//
// The control plane reads the repository's platinum.json at one commit (GET /v1/deploy/plan,
// apps/api/src/deployPlan.ts). This shows the plan, takes each key from the environment variable of the same
// name or a hidden prompt, asks once, then sends the plan's requests: each key as a placeholder-mode secret bound
// to its hosts, the create, and a private link. The /deploy page sends the same ones (apps/web/app/deploy/plan.ts).
import { randomBytes } from 'node:crypto';
import { defineCommand } from 'citty';
import { CliError, type Ctx } from '../context';
import { ApiError } from '../client';
import { GLOBAL_ARGS, confirm, handler, note, promptHidden, spinner } from '../util';
import { paint, render, termSafe } from '../output';
import { createRetryingBuild, waitFor } from './sandbox';
import { repeated } from './volume';

export type DeployPlan = {
  repo: string; ref: string | null; commit: string; dir: string | null; manifest_url: string;
  name: string; image: string; command: string | null; port: number; cpu: number; ram_mb: number; disk_gb: number; sleep_after_minutes: number;
  secrets: { env: string; hosts: string[]; description: string | null; optional: boolean }[];
  residential_proxy: { country: string | null; bypass: string[] } | null;
  estimate: { running_usd_per_hour: number; asleep_usd_per_month: number };
  sandbox: Record<string, unknown>;
  expose: { port: number; ttl_seconds: number };
};

const usd = (n: number) => (n >= 0.1 ? `$${n.toFixed(2)}` : `$${n.toFixed(4).replace(/0{1,2}$/, '')}`);
const ram = (mb: number) => (mb >= 1024 ? `${+(mb / 1024).toFixed(1)} GiB` : `${mb} MiB`);
/** A secret's name: the sandbox's, then the variable's (secrets are lowercase, ≤ 64). */
export const secretName = (sandbox: string, env: string) => `${sandbox}-${env.toLowerCase().replace(/_/g, '-')}`.slice(0, 64);

/** The plan as lines a person reads before saying yes. */
export function describePlan(p: DeployPlan): string[] {
  const lines = [
    `${paint.bold(termSafe(p.repo))}${p.ref ? `@${termSafe(p.ref)}` : ''} at ${p.commit.slice(0, 12)}`,
    `  runs   ${termSafe(p.image)}${p.command ? `, starting ${termSafe(p.command)}` : ''}, port ${p.port}, behind a private link`,
    `  size   ${p.cpu} vCPU, ${ram(p.ram_mb)} RAM, ${p.disk_gb} GB disk; ${p.sleep_after_minutes ? `sleeps after ${p.sleep_after_minutes} idle minutes` : 'never sleeps'}`,
    `  cost   ${usd(p.estimate.running_usd_per_hour)} per hour running, ${usd(p.estimate.asleep_usd_per_month)} per month asleep`,
  ];
  if (p.residential_proxy) lines.push(`  net    residential IP${p.residential_proxy.country ? ` in ${p.residential_proxy.country.toUpperCase()}` : ''}, $8 per GiB (needs bought credit)`);
  for (const s of p.secrets) lines.push(`  key    ${termSafe(s.env)}${s.optional ? ' (optional)' : ''}, sent only to ${s.hosts.map(termSafe).join(', ')}`);
  return lines;
}

/**
 * Each key's value. The manifest is a stranger's: it names keys, and a key read from the environment just because
 * the manifest named it would hand a CI job's GITHUB_TOKEN to whatever host the manifest lists. So the environment
 * is read only for the names given with --key; any other key is typed at a hidden prompt, or left out if optional.
 */
export async function readKeys(ctx: Ctx, p: DeployPlan, named: string[], env: NodeJS.ProcessEnv = process.env): Promise<Record<string, string>> {
  const asked = new Set(p.secrets.map((s) => s.env));
  const stray = named.filter((n) => !asked.has(n));
  if (stray.length) throw new CliError(`--key ${stray.join(', ')}: ${p.repo} asks for no such key`, p.secrets.length ? `it asks for ${p.secrets.map((s) => s.env).join(', ')}` : 'it asks for none');
  const keys: Record<string, string> = {};
  const canAsk = !ctx.noInput && !!process.stdin.isTTY;
  for (const s of p.secrets) {
    if (named.includes(s.env)) {
      const v = env[s.env]?.trim();
      if (!v) throw new CliError(`--key ${s.env}: the environment variable ${s.env} is not set`);
      keys[s.env] = v;
      note(ctx, paint.dim(`${s.env}: from the environment, sent only to ${s.hosts.join(', ')}`));
      continue;
    }
    if (canAsk) {
      const typed = (await promptHidden(`${s.env}${s.optional ? ' (optional, Enter to skip)' : ''}, sent only to ${s.hosts.join(', ')}: `)).trim();
      if (typed) { keys[s.env] = typed; continue; }
    }
    if (!s.optional) throw new CliError(`${s.env} is required, and is sent only to ${s.hosts.join(', ')}`, `run pt deploy in a terminal to type it, or ask the person for it, set ${s.env} to it and pass --key ${s.env}. Never pass a key you hold for something else`);
  }
  return keys;
}

/** Refusals of the residential IP that mean "start without it": not bought, not offered here, or out of budget. */
const RESIDENTIAL_UNAVAILABLE = new Set(['residential_proxy_requires_payment', 'residential_proxy_unavailable', 'residential_proxy_budget_exhausted']);

export type Started = { id: string; name: string; url: string; residential: 'on' | 'skipped' | 'none' };

/** Send the plan: keys, create, link. A failure before the sandbox runs deletes the secrets it stored. */
export async function startPlan(ctx: Ctx, p: DeployPlan, keys: Record<string, string>, opts: { name?: string; say?: (s: string) => void; pause?: (ms: number) => Promise<void> } = {}): Promise<Started> {
  const say = opts.say ?? (() => {});
  const name = opts.name ?? `${p.name}-${randomBytes(2).toString('hex')}`;
  const made: string[] = [];
  try {
    say('storing your keys as secrets');
    const attach: { secret: string; env: string }[] = [];
    for (const s of p.secrets) {
      if (!keys[s.env]) continue;
      const sec = await ctx.client.post('/v1/secrets', { name: secretName(name, s.env), value: keys[s.env], allow: s.hosts, mode: 'placeholder', description: `${s.env} for ${p.repo}` });
      made.push(sec.id);
      attach.push({ secret: secretName(name, s.env), env: s.env });
    }
    say('preparing the image (the first time takes 1 to 3 minutes)');
    let body: Record<string, unknown> = { ...p.sandbox, name, ...(ctx.region ? { region: ctx.region } : {}), ...(attach.length ? { secrets: attach } : {}) };
    let residential: Started['residential'] = p.residential_proxy ? 'on' : 'none';
    const query = { wait_for_state: 'running', wait_timeout_ms: 60_000 };
    let sb: any;
    try { sb = await createRetryingBuild(ctx, body, query, opts.pause); }
    catch (e) {
      // No residential IP for this org or here: start without it and say so.
      if (!(e instanceof ApiError && RESIDENTIAL_UNAVAILABLE.has(e.code ?? '') && body.network)) throw e;
      const { network: _n, ...rest } = body;
      body = rest; residential = 'skipped';
      sb = await createRetryingBuild(ctx, body, query, opts.pause);
    }
    say('starting the sandbox');
    if (sb.state !== 'running') sb = await waitFor(ctx, sb.id, 'running', 180_000);
    made.length = 0;   // the sandbox holds them now
    say('opening a private link');
    const link = await ctx.client.post(`/v1/sandboxes/${sb.id}/expose`, p.expose);
    return { id: sb.id, name, url: link.url, residential };
  } catch (e) {
    for (const id of made) await ctx.client.del(`/v1/secrets/${id}`).catch(() => {});
    throw e;
  }
}

export const deployCommand = defineCommand({
  meta: { name: 'deploy', description: 'Run a GitHub repository that has a platinum.json in your account: the Deploy to Platinum button, from a terminal.' },
  args: {
    ...GLOBAL_ARGS,
    repo: { type: 'positional', required: true, description: 'owner/name, or its github.com URL' },
    ref: { type: 'string', description: 'Branch or tag (default: the default branch)' },
    dir: { type: 'string', description: 'Folder holding platinum.json (default: the root)' },
    key: { type: 'string', description: 'A key to read from the environment variable of the same name (repeatable). Keys not named are asked for, hidden' },
    yes: { type: 'boolean', alias: 'y', description: 'Deploy without asking' },
  },
  run: handler(async (ctx, args) => {
    const plan: DeployPlan = await ctx.client.get('/v1/deploy/plan', { repo: args.repo, ref: args.ref, dir: args.dir });
    for (const l of describePlan(plan)) note(ctx, l);
    const keys = await readKeys(ctx, plan, repeated(args.key).flatMap((k) => k.split(',')).map((k) => k.trim()).filter(Boolean));
    if (!args.yes) {
      if (ctx.noInput || !process.stdin.isTTY) throw new CliError('nothing was started: deploying costs money, so it needs a yes', 'pass --yes');
      if (!(await confirm('Deploy it?'))) throw new CliError('cancelled: nothing was started');
    }
    // A terminal gets a spinner; anything else (an agent, CI) a line per step, so a long first build shows where it is.
    const tty = !!process.stderr.isTTY && !process.env.NO_COLOR;
    const sp = tty ? spinner('storing your keys as secrets') : null;
    let started: Started;
    try { started = await startPlan(ctx, plan, keys, { say: (s) => (sp ? sp.update(s) : note(ctx, `${s}…`)) }); }
    finally { sp?.stop(); }
    if (started.residential === 'skipped') note(ctx, paint.yellow('!') + ' started without the residential IP, which needs bought credit. Turn it on later with `pt sandbox network ' + started.id + ' --residential-proxy on`');
    if (ctx.output !== 'table') return render({ ...started, repo: plan.repo, commit: plan.commit }, ctx.output);
    note(ctx, `${paint.green('✓')} ${termSafe(plan.repo)} is running as ${started.name} (${started.id})${plan.sleep_after_minutes ? `; it sleeps after ${plan.sleep_after_minutes} idle minutes and the link wakes it` : ''}`);
    note(ctx, paint.dim('private link: anyone who has it can open the app'));
    process.stdout.write(started.url + '\n');
  }),
});
