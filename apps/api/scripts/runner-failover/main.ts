// Entry point for .github/workflows/runner-failover.yml
// (docs/internal/runner-failover.md).
//
// Env:
//   GH_TOKEN                        token with Variables and Actions read/write on the managed repos and this repo
//   GITHUB_REPOSITORY               this repo; the state lives in its RUNNERS_FAILOVER_STATE variable
//   RUNNERS_FAILOVER_ENABLED        'true' to act; anything else observes only
//   RUNNERS_FAILOVER_DRY_RUN        'false' to make changes; anything else reports what it would do
//   RUNNERS_FAILOVER_REPOS          managed repos, comma or space separated (owner/name)
//   RUNNERS_FAILOVER_HEALTH_URL     optional override of the config's healthUrl (another region, drills)
//   RUNNERS_FAILOVER_WEBHOOK_URL    optional; POSTed {text} on failover, failback and warnings
//   RUNNERS_FAILOVER_CONFIG         config path, default .github/runner-failover.json at the repo root
//   GITHUB_STEP_SUMMARY             where the markdown summary goes

import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { GitHub } from './github.ts';
import { DEFAULTS, parseState, summary, tick, type Config } from './watchdog.ts';

export const STATE_VARIABLE = 'RUNNERS_FAILOVER_STATE';
export const DEFAULT_CONFIG = join(import.meta.dir, '../../../../.github/runner-failover.json');

export function loadConfig(env: Record<string, string | undefined>): Config {
  const path = env.RUNNERS_FAILOVER_CONFIG || DEFAULT_CONFIG;
  const file = JSON.parse(readFileSync(path, 'utf8'));
  const fromVar = (env.RUNNERS_FAILOVER_REPOS ?? '').split(/[\s,]+/).filter(Boolean);
  const repos = [...new Set([...(file.repos ?? []), ...fromVar])];
  for (const r of repos) if (!/^[\w.-]+\/[\w.-]+$/.test(r)) throw new Error(`bad repo name in RUNNERS_FAILOVER_REPOS/config: ${r}`);
  return { ...DEFAULTS, ...file, repos, healthUrl: env.RUNNERS_FAILOVER_HEALTH_URL || file.healthUrl || DEFAULTS.healthUrl };
}

async function notify(url: string | undefined, text: string) {
  if (!url) return;
  try {
    await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }) });
  } catch (e) {
    console.error(`webhook failed: ${(e as Error).message}`);
  }
}

/**
 * Whether a tick can run with this env. Not configured yet (no token, not
 * enabled) is a skip with a notice, not a failure: #3804 merged the schedule
 * before its secrets existed, and every tick from 2026-11-28 14:41 failed
 * (45 of 45 by 11-29 13:00), a red run every 30 minutes for a watchdog that
 * was never on. Enabled without a token is still a failure, loudly.
 */
export function preflight(env: Record<string, string | undefined>):
  | { run: true; token: string; self: string }
  | { run: false; fatal: boolean; why: string } {
  const self = env.GITHUB_REPOSITORY;
  if (!self) return { run: false, fatal: true, why: 'GITHUB_REPOSITORY is required' };
  const token = env.GH_TOKEN;
  if (!token) {
    return env.RUNNERS_FAILOVER_ENABLED === 'true'
      ? { run: false, fatal: true, why: 'RUNNERS_FAILOVER_ENABLED=true but there is no token: set the RUNNERS_FAILOVER_APP_ID and RUNNERS_FAILOVER_APP_PRIVATE_KEY secrets, or RUNNERS_FAILOVER_TOKEN' }
      : { run: false, fatal: false, why: 'runner failover is not configured (no RUNNERS_FAILOVER_APP_* or RUNNERS_FAILOVER_TOKEN secret), so there is nothing to observe; skipped' };
  }
  return { run: true, token, self };
}

async function main() {
  const env = process.env;
  const pre = preflight(env);
  if (!pre.run) {
    if (pre.fatal) throw new Error(pre.why);
    console.log(`::notice::${pre.why}`);
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${pre.why}\n`);
    return;
  }
  const { token, self } = pre;
  const cfg = loadConfig(env);
  const enabled = env.RUNNERS_FAILOVER_ENABLED === 'true';
  const dryRun = env.RUNNERS_FAILOVER_DRY_RUN !== 'false';
  const gh = new GitHub(token);

  const before = parseState(await gh.getVariable(self, STATE_VARIABLE));
  const { state, report } = await tick(cfg, before, { enabled, dryRun }, { gh });
  const md = summary(report, state);
  console.log(md);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, md);
  if (cfg.repos.length === 0) console.warn('no managed repos: set RUNNERS_FAILOVER_REPOS');

  // Send a transition every time; warnings only when they change.
  const notice = report.warnings.length ? JSON.stringify(report.warnings) : undefined;
  const shouldNotify = enabled && (report.transition !== null || (notice !== undefined && notice !== before.lastNotice));
  state.lastNotice = notice;

  if (enabled) await gh.putVariable(self, STATE_VARIABLE, JSON.stringify(state));

  if (shouldNotify) {
    const head = report.transition === 'failover'
      ? `Platinum Runners unhealthy (${report.readyz}; ${report.stuck.length} stuck runs): ${dryRun ? 'would switch' : 'switched'} managed repos to GitHub-hosted runners`
      : report.transition === 'failback'
        ? `Platinum Runners healthy again: ${dryRun ? 'would restore' : 'restored'} Platinum runner labels`
        : 'Runner failover watchdog needs attention';
    const run = env.GITHUB_SERVER_URL && env.GITHUB_RUN_ID ? `\n${env.GITHUB_SERVER_URL}/${self}/actions/runs/${env.GITHUB_RUN_ID}` : '';
    await notify(env.RUNNERS_FAILOVER_WEBHOOK_URL, `${head}${dryRun ? ' [dry run]' : ''}\n${[...report.actions, ...report.warnings].map((l) => `• ${l}`).join('\n')}${run}`);
  }
}

if (import.meta.main) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
