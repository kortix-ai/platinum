// Onboarding: this computer's development, onto Platinum, in one run.
//
// Interactive `pt` asks one question first: let your own coding agent guide
// you (it gets the platinum-experience skill and drives the same commands),
// or do it right here. Both paths end in runOnboarding(), which is also what
// `ptxp onboard --yes` and the benchmark call, and which times every phase.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { CliError, type Ctx } from '../../context';
import { paint } from '../../output';
import { ask, confirm, note, sdk, spinner, viaSdk } from '../../util';
import { type Box, bootstrap, createBox, ensureHome, ensureTemplate, exec, findBox, wake } from './api';
import { installHook } from './hook';
import { readPolicy, writePolicy } from './link/daemon';
import { type RepoPlan, migrateHome, moveRepo, planFolder, rekeyAgentProjects, writeManifest } from './migrate';
import { type Agent, type Found, type HistoryWindow, DEFAULT_HISTORY_DAYS, fmtBytes, isDir, localAgents, scan, source } from './scan';
import { SKILL_MD } from './skill';
import { HOME_MOUNT, homeVolume } from './spec';

export const BANNER = [
  '',
  paint.bold('  P L A T I N U M'),
  paint.dim('  the experience · cloud-first development'),
  '',
].join('\n');

export interface OnboardOpts {
  only?: string[];
  repos?: string;
  /** Recreate the repos' linked worktrees too (as worktrees of the moved repo). */
  worktrees?: boolean;
  /** Agent session history to move: days, null = all, 0 = none. */
  history?: HistoryWindow;
  box?: string;
  hook?: boolean;
  cpu?: number;
  ramMb?: number;
  diskGb?: number;
}

export interface Phase { name: string; ms: number; detail?: Record<string, unknown> }
export interface OnboardResult { box: { id: string; name: string }; home: string; nodeShare: boolean; phases: Phase[]; totalMs: number; repos: Array<{ name: string; dest: string; ok: boolean }> }

/** Where each local agent looks for skills. */
const SKILL_DIRS: Record<Agent['id'], string> = {
  claude: '.claude/skills',
  codex: '.codex/skills',
  opencode: '.config/opencode/skills',
  pi: '.pi/agent/skills',
};

export function installSkillLocally(agents: Agent[]): string[] {
  const done: string[] = [];
  for (const a of agents) {
    const dir = join((process.env.HOME || homedir()), SKILL_DIRS[a.id], 'platinum-experience');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), SKILL_MD);
    done.push(dir);
  }
  return done;
}

/** This CLI as self-contained files (dist/{pt,ptxp}-standalone.js next to the bundle), when present. */
function selfBundles(): Array<[string, Buffer]> {
  const dir = dirname(process.argv[1] ? resolve(process.argv[1]) : '');
  return (['pt', 'ptxp'] as const)
    .map((n) => [n, join(dir, `${n}-standalone.js`)] as const)
    .filter(([, p]) => existsSync(p))
    .map(([n, p]) => [n, readFileSync(p)]);
}

/** pt inside every box: config + a key of its own on the home volume, and this CLI build. */
async function boxCli(ctx: Ctx): Promise<void> {
  const vol = await viaSdk(() => sdk(ctx).volumes.open(homeVolume()));
  const key: any = await ctx.client.post('/v1/auth/api-keys', {
    name: `pt-experience box (${source().hostname})`,
    scopes: ['sandboxes:*', 'volumes:*', 'templates:read'],
  });
  const bundles = selfBundles();
  await viaSdk(() => vol.files.upload((up) => {
    up.file(Buffer.from(`default_profile = "default"\n\n[profile.default]\napi_url = "${ctx.apiUrl}"\n`), '/.config/platinum/config.toml', { mode: 0o644 });
    up.file(Buffer.from(`default = ${key.token}\n`), '/.config/platinum/credentials', { mode: 0o600 });
    up.file(Buffer.from(SKILL_MD), '/.claude/skills/platinum-experience/SKILL.md', { mode: 0o644 });
    up.file(Buffer.from(SKILL_MD), '/.codex/skills/platinum-experience/SKILL.md', { mode: 0o644 });
    for (const [name, buf] of bundles) up.file(buf, `/.local/bin/${name}`, { mode: 0o755 });
  }, { overwrite: true }));
}

export async function runOnboarding(ctx: Ctx, opts: OnboardOpts, onStatus: (s: string) => void): Promise<OnboardResult> {
  const t0 = Date.now();
  const phases: Phase[] = [];
  const timed = async <T>(name: string, fn: () => Promise<T>, detail?: (r: T) => Record<string, unknown>): Promise<T> => {
    const s = Date.now();
    const r = await fn();
    phases.push({ name, ms: Date.now() - s, ...(detail ? { detail: detail(r) } : {}) });
    return r;
  };

  const days = opts.history === undefined ? DEFAULT_HISTORY_DAYS : opts.history;
  const found = scan(days);
  const want = opts.only?.length ? new Set(opts.only) : null;
  const chosen = found.filter((f) => (want ? want.has(f.kind.id) : f.kind.defaultOn));

  const home = await timed('home volume', () => ensureHome(ctx));
  // The image builds while the home uploads: the two are independent.
  const image = timed('box image', () => ensureTemplate(ctx, onStatus));
  const homeUp = timed('move home', () => migrateHome(ctx, chosen, onStatus, days), (r) => ({ kinds: r, history_days: days }));
  await Promise.all([image, homeUp]);
  await timed('box cli + skill', () => boxCli(ctx));

  const name = opts.box ?? 'main';
  let box: Box = await timed('boot box', async () => {
    const existing = await findBox(ctx, name);
    if (existing) return wake(ctx, existing);
    onStatus(`booting ${name}`);
    return createBox(ctx, name, { cpu: opts.cpu, ram_mb: opts.ramMb, disk_gb: opts.diskGb });
  });
  await timed('box setup', async () => {
    await exec(ctx, box.id, `install -d /etc/pt-experience && printf %s ${JSON.stringify(name)} > /etc/pt-experience/box`);
    await bootstrap(ctx, box);
  });

  const repos: OnboardResult['repos'] = [];
  if (opts.repos) {
    const root = resolve(opts.repos.replace(/^~(?=$|\/)/, (process.env.HOME || homedir())));
    if (!isDir(root)) throw new CliError(`${opts.repos} is not a folder`);
    const plans = planFolder(root, { worktrees: opts.worktrees });
    const moves: Array<{ from: string; to: string }> = [];
    for (const plan of plans) {
      const r = await timed(`move repo ${plan.name}`, () => moveRepo(ctx, box, plan, onStatus),
        (r) => ({ dest: r.dest, staged_bytes: r.stagedBytes, stage_ms: r.ms.stage, restore_ms: r.ms.restore, exit: r.result.code, local_only_commits: plan.localOnlyCommits, dirty: plan.dirty, untracked: plan.untracked.length, env_files: plan.ignoredKept.length }));
      repos.push({ name: plan.name, dest: plan.dest, ok: r.result.code === 0 });
      if (r.result.code === 0) moves.push({ from: plan.path, to: plan.dest });
      else onStatus(`${plan.name}: ${r.result.stdout.trim().split('\n').slice(-3).join(' | ')}`);
    }
    if (moves.length) await timed('re-key agent memory', () => rekeyAgentProjects(ctx, box, moves));
    await writeManifest(ctx, (m) => {
      const byName = new Map((m.repos ?? []).map((r: any) => [r.name, r]));
      for (const p of plans) byName.set(p.name, { name: p.name, remote: p.remote, branch: p.branch, box: name, dest: p.dest, dirty_files: p.dirty + p.untracked.length, moved_at: new Date().toISOString() });
      m.repos = [...byName.values()];
    });
  }

  await writeManifest(ctx, (m) => {
    const at = new Date().toISOString();
    const byKind = new Map((m.imported ?? []).map((i: any) => [i.kind, i]));
    for (const f of chosen) byKind.set(f.kind.id, { kind: f.kind.id, paths: f.present, files: f.files, bytes: f.bytes, at });
    m.imported = [...byKind.values()];
    m.source = source();
    m.default_agent = m.default_agent ?? localAgents()[0]?.id ?? 'claude';
  });
  if (opts.hook) installHook();
  box = await wake(ctx, box);
  return { box: { id: box.id, name: box.name }, home: home.name, nodeShare: home.nodeShare, phases, totalMs: Date.now() - t0, repos };
}

// ── interactive ──────────────────────────────────────────────────────────────

function printScan(found: Found[]): void {
  const w = Math.max(...found.map((f) => f.kind.label.length));
  for (const f of found) {
    const mark = f.kind.defaultOn ? paint.green('●') : paint.dim('○');
    process.stderr.write(`  ${mark} ${f.kind.label.padEnd(w)}  ${paint.dim(`${f.files} files · ${fmtBytes(f.bytes)}`)}\n`);
  }
}

function guessCodeFolder(): string | null {
  for (const d of ['Projects', 'code', 'src', 'dev', 'Developer', 'repos', 'work']) {
    const p = join((process.env.HOME || homedir()), d);
    if (isDir(p)) return '~/' + d;
  }
  return null;
}

/** The agent-guided path: hand the session to the user's own agent with the skill installed. */
function launchAgent(agent: Agent): number {
  const prompt = 'Use the platinum-experience skill: onboard me onto Platinum. Move my coding agents, logins and configs to my home volume and my repositories onto a box, then verify with `ptxp doctor`. Ask me before anything you are unsure about.';
  const args = agent.id === 'opencode' ? ['--prompt', prompt] : [prompt];
  process.stderr.write(paint.dim(`\n  handing over to ${agent.label} — it has the platinum-experience skill now\n\n`));
  const r = spawnSync(agent.bin, args, { stdio: 'inherit' });
  return r.status ?? 0;
}

export async function interactiveOnboarding(ctx: Ctx): Promise<void> {
  process.stderr.write(BANNER + '\n');
  const existing = await findBox(ctx).catch(() => null);
  if (existing) {
    note(ctx, `  your box ${paint.bold(existing.name)} is ${existing.state}. ${paint.dim('ptxp attach · ptxp status · ptxp open')}`);
    if (await confirm('  open a terminal on it now?', true)) {
      const { attach } = await import('./attach');
      process.exit(await attach(ctx, existing));
    }
    return;
  }

  const found = scan();
  const agents = localAgents();
  note(ctx, '  on this computer:\n');
  printScan(found);
  note(ctx, '');

  if (agents.length) {
    note(ctx, `  ${paint.bold('How do you want to do this?')}`);
    agents.forEach((a, i) => note(ctx, `   ${i + 1}) let ${a.label} guide me${i === 0 ? paint.dim('  (recommended)') : ''}`));
    note(ctx, `   ${agents.length + 1}) do it right here`);
    const pick = Number((await ask('  › ')) || '1');
    if (pick >= 1 && pick <= agents.length) {
      installSkillLocally(agents);
      process.exit(launchAgent(agents[pick - 1]));
    }
  }

  const moveAll = await confirm('  move everything marked ● to your Platinum home?', true);
  let only = found.filter((f) => f.kind.defaultOn).map((f) => f.kind.id as string);
  if (!moveAll) {
    only = [];
    for (const f of found) if (await confirm(`    ${f.kind.label}?`, f.kind.defaultOn)) only.push(f.kind.id);
  }
  const guess = guessCodeFolder();
  const folder = (await ask(`  your code folder to move onto the box${guess ? paint.dim(` [${guess}]`) : ''} (empty to skip): `)) || guess || '';
  let repos: string | undefined;
  if (folder) {
    const root = resolve(folder.replace(/^~(?=$|\/)/, (process.env.HOME || homedir())));
    const plans: RepoPlan[] = planFolder(root);
    for (const p of plans) {
      note(ctx, `    ${paint.bold(p.name)} ${paint.dim(`${p.branch} · ${p.localOnlyCommits} local commits · ${p.dirty + p.untracked.length} uncommitted · ${p.ignoredKept.length} env files → ${p.dest}`)}`);
    }
    if (plans.length && await confirm(`  move these ${plans.length} repositories?`, true)) repos = folder;
  }
  const hook = await confirm('  open every new terminal window on your box?', true);
  note(ctx, paint.dim('  your boxes forward their ports to this computer, open links in your browser and share your clipboard.'));
  const policy = readPolicy();
  if (await confirm('  may your boxes read and write files in your home folder here? (ptxp local cp mac:~/…)', true)) {
    policy.files = ['~']; policy.write = true;
  }
  policy.exec = await confirm('  may they run commands on this computer? (ptxp local exec)', false);
  writePolicy(policy);

  const sp = spinner('starting');
  let res: OnboardResult;
  try {
    res = await runOnboarding(ctx, { only, repos, hook }, (s) => sp.update(s));
  } finally { sp.stop(); }
  printResult(res);
}

export function printResult(res: OnboardResult): void {
  process.stderr.write(`\n  ${paint.green('✓')} ${paint.bold('done')} in ${(res.totalMs / 1000).toFixed(1)}s\n`);
  for (const p of res.phases) process.stderr.write(`    ${p.name.padEnd(28)} ${paint.dim((p.ms / 1000).toFixed(1) + 's')}\n`);
  if (!res.nodeShare) process.stderr.write(`\n  ${paint.yellow('!')} node share is not on for your organization yet: boxes still share the home, but see each other's changes after a sync (seconds) instead of instantly.\n`);
  for (const r of res.repos) process.stderr.write(`    ${r.ok ? paint.green('✓') : paint.red('✗')} ${r.name} → ${r.dest}\n`);
  process.stderr.write(`\n  open a new terminal window: it is on ${paint.bold(res.box.name)}.  ${paint.dim('PT_LOCAL=1 for a local shell · ptxp open for the web')}\n\n`);
}

export { HOME_MOUNT };
