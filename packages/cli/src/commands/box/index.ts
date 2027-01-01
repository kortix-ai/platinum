// `ptxp` — the Platinum Experience: your development on boxes that share one
// home. docs/internal/ptxp.md is the design.
import { defineCommand } from 'citty';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { CliError, type Ctx } from '../../context';
import { paint, render, termLines, termSafe } from '../../output';
import { GLOBAL_ARGS, confirm, note, spinner } from '../../util';
import { boxHandler as handler } from './gate';
import { type Box, cachedBox, deleteBox, ensureTemplate, exec, findBox, forkBox, getBox, listBoxes, resizeBox, runLong, wake, createBox, bootstrap } from './api';
import { attach, listTabs } from './attach';
import { ensureLinkDaemon, linkInPlace, links, readPolicy, runLinkDaemon, stopLink, unknownLink, writePolicy } from './link/daemon';
import { hookState, installHook, setHookEnabled, uninstallHook } from './hook';
import { moveRepo, planFolder, readManifest, rekeyAgentProjects, writeManifest } from './migrate';
import { interactiveOnboarding, printResult, runOnboarding } from './onboard';
import { type HistoryWindow, fmtBytes, localAgents, scan } from './scan';
import { HOME_MOUNT, homeVolume } from './spec';

const BOX_COLS = [
  { key: 'name' }, { key: 'state' },
  { key: 'size', get: (b: Box) => `${b.cpu}c/${Math.round(b.ramMb / 1024)}g/${b.diskGb}g` },
  { key: 'region', get: (b: Box) => b.region ?? '' }, { key: 'id' },
];
const pub = (b: Box) => ({ id: b.id, name: b.name, state: b.state, cpu: b.cpu, ram_mb: b.ramMb, disk_gb: b.diskGb, region: b.region ?? null });

async function mustBox(ctx: Ctx, name?: string): Promise<Box> {
  const b = await findBox(ctx, name);
  if (!b) throw new CliError(name ? `no box named ${name}` : 'you have no box yet', 'run `pt` to get set up');
  return b;
}
/** `--history 30` (days), `all`, or `none`. */
function historyArg(v: unknown): HistoryWindow | undefined {
  if (v === undefined || v === '') return undefined;
  if (v === 'all') return null;
  if (v === 'none') return 0;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new CliError('--history is a number of days, all, or none');
  return n;
}
const HISTORY_ARG = { type: 'string', description: 'Agent session history to move: days (default 30), all, or none' } as const;
const num = (v: unknown) => (v === undefined || v === '' ? undefined : Number(v));

const status = defineCommand({
  meta: { name: 'status', description: 'Your boxes, your home volume and the shell hook.' },
  args: { ...GLOBAL_ARGS },
  run: handler(async (ctx) => {
    const boxes = await listBoxes(ctx);
    if (ctx.output !== 'table') return render({ home: homeVolume(), hook: hookState(), boxes: boxes.map(pub) }, ctx.output);
    if (!boxes.length) return note(ctx, `no boxes yet. run ${paint.cyan('pt')} to move your development onto Platinum.`);
    render(boxes, 'table', BOX_COLS);
    note(ctx, paint.dim(`\n  home ${homeVolume()} → ${HOME_MOUNT} on every box · hook ${hookState()}`));
  }),
});

const scanCmd = defineCommand({
  meta: { name: 'scan', description: 'What onboarding can move from this computer (reads no values).' },
  args: { ...GLOBAL_ARGS, history: HISTORY_ARG },
  run: handler(async (ctx, args) => {
    const h = historyArg(args.history);
    const found = scan(h === undefined ? undefined : h);
    const rows = found.map((f) => ({ kind: f.kind.id, label: f.kind.label, default: f.kind.defaultOn, secret: f.kind.secret, files: f.files, bytes: f.bytes, size: fmtBytes(f.bytes), paths: f.present }));
    if (ctx.output !== 'table') return render({ kinds: rows, agents: localAgents().map((a) => a.id) }, ctx.output);
    render(rows, 'table', [{ key: 'kind' }, { key: 'default' }, { key: 'files' }, { key: 'size' }, { key: 'label' }]);
    note(ctx, paint.dim(`\n  local agents: ${localAgents().map((a) => a.label).join(', ') || 'none'}`));
  }, { auth: false }),
});

const repos = defineCommand({
  meta: { name: 'repos', description: 'Preview the git repositories under a folder and what of each would move.' },
  args: { ...GLOBAL_ARGS, folder: { type: 'positional', required: true, description: 'Folder to search' }, worktrees: { type: 'boolean', description: 'Include linked worktrees' } },
  run: handler(async (ctx, args) => {
    const root = resolve(String(args.folder).replace(/^~(?=$|\/)/, (process.env.HOME || homedir())));
    const plans = planFolder(root, { worktrees: !!args.worktrees });
    const rows = plans.map((p) => ({ name: p.name, worktree_of: p.worktreeOf ?? null, dest: p.dest, branch: p.branch, remote: p.remote, local_only_commits: p.localOnlyCommits, uncommitted: p.dirty, untracked: p.untracked.length, env_files: p.ignoredKept }));
    render(rows, ctx.output === 'table' ? 'table' : ctx.output, [{ key: 'name' }, { key: 'branch' }, { key: 'local_only_commits', header: 'local commits' }, { key: 'uncommitted' }, { key: 'untracked' }, { key: 'dest' }]);
  }, { auth: false }),
});

const onboard = defineCommand({
  meta: { name: 'onboard', description: 'Move this computer onto Platinum: agents, logins and configs to your home, repos onto a box.' },
  args: {
    ...GLOBAL_ARGS,
    yes: { type: 'boolean', alias: 'y', description: 'No questions: the defaults, or exactly --only' },
    only: { type: 'string', description: 'Kinds to move, comma separated (see ptxp scan)' },
    repos: { type: 'string', description: 'A folder whose git repositories move onto the box' },
    worktrees: { type: 'boolean', description: 'Also recreate their linked worktrees (with uncommitted work)' },
    history: HISTORY_ARG,
    box: { type: 'string', description: 'Box name (default main)' },
    hook: { type: 'boolean', description: 'Install the shell hook (new windows open on the box)' },
    'link-files': { type: 'string', description: 'Folders on this computer boxes may reach (~ = home), comma separated' },
    'link-write': { type: 'boolean', description: 'Boxes may also write there' },
    'link-exec': { type: 'boolean', description: 'Boxes may run commands on this computer' },
    cpu: { type: 'string' }, ram: { type: 'string', description: 'RAM in MiB' }, disk: { type: 'string', description: 'Disk in GiB' },
  },
  run: handler(async (ctx, args) => {
    if (!args.yes) return interactiveOnboarding(ctx);
    if (args['link-files'] !== undefined || args['link-write'] || args['link-exec']) {
      const p = readPolicy();
      if (args['link-files'] !== undefined) p.files = String(args['link-files']).split(',').map((s) => s.trim()).filter(Boolean);
      p.write = !!args['link-write']; p.exec = !!args['link-exec'];
      writePolicy(p);
    }
    const sp = ctx.output === 'table' ? spinner('starting') : null;
    const res = await runOnboarding(ctx, {
      only: args.only ? String(args.only).split(',').map((s) => s.trim()).filter(Boolean) : undefined,
      repos: args.repos, worktrees: !!args.worktrees, history: historyArg(args.history), box: args.box, hook: !!args.hook, cpu: num(args.cpu), ramMb: num(args.ram), diskGb: num(args.disk),
    }, (s) => (sp ? sp.update(s) : process.stderr.write(paint.dim(termSafe(s)) + '\n'))).finally(() => sp?.stop());
    if (ctx.output !== 'table') return render(res, ctx.output);
    printResult(res);
  }),
});

const up = defineCommand({
  meta: { name: 'up', description: 'Create or start a box.' },
  args: { ...GLOBAL_ARGS, name: { type: 'positional', required: false, description: 'Box name (default main)' }, cpu: { type: 'string' }, ram: { type: 'string' }, disk: { type: 'string' } },
  run: handler(async (ctx, args) => {
    const name = String(args.name ?? 'main');
    const sp = spinner(`${name}`);
    let box: Box;
    try {
      const b = await findBox(ctx, name);
      if (b) box = await wake(ctx, b);
      else {
        await ensureTemplate(ctx, (s) => sp.update(s));
        sp.update(`booting ${name}`);
        box = await createBox(ctx, name, { cpu: num(args.cpu), ram_mb: num(args.ram), disk_gb: num(args.disk) });
        await exec(ctx, box.id, `install -d /etc/pt-experience && printf %s ${JSON.stringify(name)} > /etc/pt-experience/box`);
        await bootstrap(ctx, box);
      }
    } finally { sp.stop(); }
    if (ctx.output !== 'table') return render(pub(box), ctx.output);
    note(ctx, `${paint.green('✓')} ${box.name} is running ${paint.dim(`· ptxp attach ${box.name}`)}`);
  }),
});

const attachCmd = defineCommand({
  meta: { name: 'attach', description: 'This terminal, on your box (a tmux session that survives a dropped connection).' },
  args: {
    ...GLOBAL_ARGS,
    name: { type: 'positional', required: false, description: 'Box name (default main, or $PT_BOX)' },
    tab: { type: 'string', description: 'Reattach this tab (see ptxp tabs)' },
    keep: { type: 'boolean', description: 'Leave the session running when this window closes' },
    'from-hook': { type: 'boolean', description: 'Started by the shell hook: fail fast and quietly, so the local shell takes over' },
  },
  run: async (c: { args: any }) => {
    // The hook path must never print a stack or wait on a broken setup: exit 1 and the local shell takes over.
    const fromHook = !!c.args['from-hook'];
    const go = handler(async (ctx, args) => {
      if (!process.stdin.isTTY) throw new CliError('attach needs a terminal');
      const box = await mustBox(ctx, args.name);
      if (process.env.PT_LINK !== '0') ensureLinkDaemon(ctx, box);
      process.exit(await attach(ctx, box, { tab: args.tab, keep: !!args.keep, quietBanner: fromHook }));
    });
    if (!fromHook) return go(c);
    try {
      const { resolveCtx, pickGlobalFrom } = await import('../../context');
      const ctx = resolveCtx(pickGlobalFrom(c.args));
      // The fast path: connect to the remembered box; attach looks it up only if that fails.
      const box = cachedBox(c.args.name) ?? await findBox(ctx, c.args.name);
      if (!box) process.exit(1);
      if (process.env.PT_LINK !== '0') ensureLinkDaemon(ctx, box);
      process.exit(await attach(ctx, box, { quietBanner: true }));
    } catch (e: any) {
      process.stderr.write(paint.dim(`platinum: ${termLines(e?.message ?? e)}\n`));
      process.exit(1);
    }
  },
});

const tabs = defineCommand({
  meta: { name: 'tabs', description: 'Terminal sessions running on a box.' },
  args: { ...GLOBAL_ARGS, name: { type: 'positional', required: false } },
  run: handler(async (ctx, args) => {
    const box = await mustBox(ctx, args.name);
    const t = box.state === 'running' ? await listTabs(ctx, box) : [];
    render(ctx.output === 'table' ? t.map((s) => ({ tab: s, reattach: `ptxp attach ${box.name} --tab ${s}` })) : t, ctx.output);
  }),
});

const fork = defineCommand({
  meta: { name: 'fork', description: 'A new box from an existing one: same home, a copy of its disk (/work).' },
  args: { ...GLOBAL_ARGS, from: { type: 'positional', required: true }, to: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => {
    const from = await mustBox(ctx, args.from);
    if (await findBox(ctx, args.to).then((b) => b?.name === args.to)) throw new CliError(`a box named ${args.to} exists`);
    const sp = spinner(`forking ${from.name} → ${args.to}`);
    const t0 = Date.now();
    const box = await forkBox(ctx, await wake(ctx, from), String(args.to)).finally(() => sp.stop());
    await exec(ctx, box.id, `printf %s ${JSON.stringify(String(args.to))} > /etc/pt-experience/box`);
    if (ctx.output !== 'table') return render({ ...pub(box), ms: Date.now() - t0 }, ctx.output);
    note(ctx, `${paint.green('✓')} ${box.name} in ${((Date.now() - t0) / 1000).toFixed(1)}s ${paint.dim(`· ptxp attach ${box.name}`)}`);
  }),
});

const scale = defineCommand({
  meta: { name: 'scale', description: 'Run N forks of a box (named <box>-1…<box>-N); fewer than now stops nothing, it just reports.' },
  args: { ...GLOBAL_ARGS, n: { type: 'positional', required: true }, from: { type: 'string', description: 'Box to fork (default main)' } },
  run: handler(async (ctx, args) => {
    const from = await wake(ctx, await mustBox(ctx, args.from));
    const n = Number(args.n);
    if (!Number.isInteger(n) || n < 1 || n > 64) throw new CliError('n must be 1-64');
    const have = new Set((await listBoxes(ctx)).map((b) => b.name));
    const names = Array.from({ length: n }, (_, i) => `${from.name}-${i + 1}`).filter((x) => !have.has(x));
    const t0 = Date.now();
    const sp = spinner(`forking ${names.length} boxes`);
    let done = 0;
    const results = await Promise.allSettled(names.map((name) => forkBox(ctx, from, name).then(async (b) => {
      await exec(ctx, b.id, `printf %s ${JSON.stringify(name)} > /etc/pt-experience/box`);
      sp.update(`forked ${++done}/${names.length}`);
      return b;
    }))).finally(() => sp.stop());
    const rows = results.map((r, i) => r.status === 'fulfilled' ? { name: names[i], ok: true, id: r.value.id } : { name: names[i], ok: false, error: String((r.reason as Error)?.message ?? r.reason) });
    if (ctx.output !== 'table') return render({ ms: Date.now() - t0, boxes: rows }, ctx.output);
    render(rows, 'table');
    note(ctx, paint.dim(`  ${rows.filter((r) => r.ok).length}/${rows.length} in ${((Date.now() - t0) / 1000).toFixed(1)}s`));
  }),
});

const resize = defineCommand({
  meta: { name: 'resize', description: 'Change a box\'s CPU and RAM (a stop and start: files and home survive, running processes do not).' },
  args: { ...GLOBAL_ARGS, name: { type: 'positional', required: false }, cpu: { type: 'string' }, ram: { type: 'string', description: 'MiB' }, yes: { type: 'boolean', alias: 'y' } },
  run: handler(async (ctx, args) => {
    const box = await mustBox(ctx, args.name);
    if (!args.cpu && !args.ram) throw new CliError('pass --cpu and/or --ram');
    if (box.state === 'running' && !args.yes && !ctx.noInput && !(await confirm(`${box.name} restarts; its terminal sessions end. continue?`, true))) return;
    const t0 = Date.now();
    const sp = spinner(`resizing ${box.name}`);
    const b = await resizeBox(ctx, box, num(args.cpu), num(args.ram)).finally(() => sp.stop());
    if (b.state === 'running') await bootstrap(ctx, b);
    note(ctx, `${paint.green('✓')} ${b.name} ${b.cpu}c/${Math.round(b.ramMb / 1024)}g in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  }),
});

const stop = defineCommand({
  meta: { name: 'stop', description: 'Put a box to sleep (its disk is saved; nothing stays on a host).' },
  args: { ...GLOBAL_ARGS, name: { type: 'positional', required: false } },
  run: handler(async (ctx, args) => {
    const box = await mustBox(ctx, args.name);
    await ctx.client.post(`/v1/sandboxes/${box.id}/stop`, {});
    note(ctx, `${paint.green('✓')} ${box.name} is going to sleep`);
  }),
});

const rm = defineCommand({
  meta: { name: 'rm', description: 'Delete a box and its disk. Your home volume is not touched.' },
  args: { ...GLOBAL_ARGS, name: { type: 'positional', required: true }, yes: { type: 'boolean', alias: 'y' } },
  run: handler(async (ctx, args) => {
    const box = await mustBox(ctx, args.name);
    if (!args.yes && !(await confirm(`delete ${box.name} (${box.id}) and everything under /work on it?`, false))) return;
    await deleteBox(ctx, box);
    note(ctx, `${paint.green('✓')} deleted ${box.name}`);
  }),
});

const move = defineCommand({
  meta: { name: 'move', description: 'Move a local repository (or a folder of them) onto a box, uncommitted work included.' },
  args: { ...GLOBAL_ARGS, path: { type: 'positional', required: true }, box: { type: 'string' }, worktrees: { type: 'boolean', description: 'Also recreate linked worktrees' } },
  run: handler(async (ctx, args) => {
    const box = await wake(ctx, await mustBox(ctx, args.box));
    const root = resolve(String(args.path).replace(/^~(?=$|\/)/, (process.env.HOME || homedir())));
    const plans = planFolder(root, { worktrees: !!args.worktrees });
    if (!plans.length) throw new CliError(`no git repositories under ${args.path}`);
    const out: any[] = [];
    const moves: Array<{ from: string; to: string }> = [];
    for (const plan of plans) {
      const sp = spinner(plan.name);
      const r = await moveRepo(ctx, box, plan, (s) => sp.update(s)).finally(() => sp.stop());
      out.push({ name: plan.name, dest: r.dest, ok: r.result.code === 0, stage_ms: r.ms.stage, restore_ms: r.ms.restore, staged_bytes: r.stagedBytes });
      if (r.result.code === 0) moves.push({ from: plan.path, to: plan.dest });
      else process.stderr.write(paint.red(`✗ ${plan.name}: `) + termLines(r.result.stdout.trim().split('\n').slice(-5).join('\n')) + '\n');
    }
    if (moves.length) await rekeyAgentProjects(ctx, box, moves);
    await writeManifest(ctx, (m) => {
      const byName = new Map((m.repos ?? []).map((r: any) => [r.name, r]));
      for (const p of plans) byName.set(p.name, { name: p.name, remote: p.remote, branch: p.branch, box: box.name, dest: p.dest, dirty_files: p.dirty + p.untracked.length, moved_at: new Date().toISOString() });
      m.repos = [...byName.values()];
    });
    render(out, ctx.output);
  }),
});

const execCmd = defineCommand({
  meta: { name: 'exec', description: 'Run a command on a box as dev (long commands are fine).' },
  args: { ...GLOBAL_ARGS, name: { type: 'positional', required: true }, command: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => {
    const box = await wake(ctx, await mustBox(ctx, args.name));
    const cmd = [args.command, ...(args._ ?? []).slice(2)].join(' ');
    const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
    const r = await runLong(ctx, box, `su - dev -c ${q(cmd)}`, (l) => process.stdout.write(l + '\n'));
    process.exit(r.code);
  }),
});

const hook = defineCommand({
  meta: { name: 'hook', description: 'The shell hook: new terminal windows open on your box.' },
  subCommands: {
    install: defineCommand({ meta: { name: 'install' }, args: { ...GLOBAL_ARGS }, run: handler(async (ctx) => { for (const f of installHook()) note(ctx, `${paint.green('✓')} ${f}`); }, { auth: false }) }),
    uninstall: defineCommand({ meta: { name: 'uninstall' }, args: { ...GLOBAL_ARGS }, run: handler(async (ctx) => { for (const f of uninstallHook()) note(ctx, `${paint.green('✓')} removed from ${f}`); }, { auth: false }) }),
    on: defineCommand({ meta: { name: 'on' }, args: { ...GLOBAL_ARGS }, run: handler(async (ctx) => { setHookEnabled(true); note(ctx, 'new windows open on your box'); }, { auth: false }) }),
    off: defineCommand({ meta: { name: 'off' }, args: { ...GLOBAL_ARGS }, run: handler(async (ctx) => { setHookEnabled(false); note(ctx, 'new windows stay local'); }, { auth: false }) }),
    status: defineCommand({ meta: { name: 'status' }, args: { ...GLOBAL_ARGS }, run: handler(async () => { process.stdout.write(hookState() + '\n'); }, { auth: false }) }),
  },
});

const link = defineCommand({
  meta: { name: 'link', description: 'Link this computer to a box: forward its ports here, and let it reach this computer (runs in the background after attach).' },
  args: {
    ...GLOBAL_ARGS,
    name: { type: 'positional', required: false },
    'allow-files': { type: 'string', description: 'Folders boxes may read, comma separated (~ = your home); "none" to stop' },
    'allow-write': { type: 'boolean', description: 'Boxes may also write under those folders' },
    'allow-exec': { type: 'boolean', description: 'Boxes may run commands on this computer' },
    'deny-exec': { type: 'boolean' }, 'deny-write': { type: 'boolean' },
    stop: { type: 'boolean', description: 'Stop the background link' },
    status: { type: 'boolean', description: 'Show the policy and whether the link runs' },
  },
  run: handler(async (ctx, args) => {
    const changes = args['allow-files'] !== undefined || args['allow-write'] || args['allow-exec'] || args['deny-exec'] || args['deny-write'];
    if (changes) {
      const p = readPolicy();
      if (args['allow-files'] !== undefined) p.files = args['allow-files'] === 'none' ? [] : String(args['allow-files']).split(',').map((s) => s.trim()).filter(Boolean);
      if (args['allow-write']) p.write = true;
      if (args['deny-write']) p.write = false;
      if (args['allow-exec']) p.exec = true;
      if (args['deny-exec']) p.exec = false;
      writePolicy(p);
    }
    const box = await mustBox(ctx, args.name);
    if (args.stop) {
      const running = links(ctx.apiUrl, box);
      if (!running.length) return note(ctx, 'no link running');
      for (const l of running) {
        stopLink(l);
        note(ctx, l.serves === 'unknown' ? `${unknownLink(l)}. It was not stopped` : l.serves === 'older' ? `stopped a link to a box named ${termSafe(box.name)} that an older version started` : `stopped the link to ${termSafe(box.name)}`);
      }
      return;
    }
    if (changes || args.status) {
      const all = links(ctx.apiUrl, box), running = all.some((l) => l.serves === 'this');
      // Not known to serve this box: null, not a guess.
      if (!running && all.length) note(ctx, all[0].serves === 'unknown' ? unknownLink(all[0]) : `an older version started a link to a box named ${termSafe(box.name)} (pid ${all[0].pid}), maybe not this one; \`pt box attach\` replaces it, --stop stops it`);
      render({ box: box.name, running: running || (all.length ? null : false), policy: readPolicy() }, ctx.output === 'table' ? 'yaml' : ctx.output);
      return;
    }
    const stays = linkInPlace(ctx.apiUrl, box);
    if (stays) return note(ctx, stays.serves === 'unknown' ? `${unknownLink(stays)}. No link was started` : `the link to ${termSafe(box.name)} is already running`);
    await runLinkDaemon(ctx, box);
  }),
});

const linkAgent = defineCommand({
  meta: { name: 'link-agent', description: '(runs on a box) the box side of the link' },
  args: { ...GLOBAL_ARGS },
  run: handler(async () => { const { runAgent } = await import('./link/agent'); await runAgent(); }, { auth: false }),
});

const open = defineCommand({
  meta: { name: 'open', description: 'Your boxes, Desktop and files on the web.' },
  args: { ...GLOBAL_ARGS },
  run: handler(async (ctx) => {
    const url = `${ctx.webUrl.replace(/\/+$/, '')}/experience`;
    const { openUrl, shownLink } = await import('../../browser');
    openUrl(url, { quiet: ctx.quiet });
    process.stdout.write(shownLink(url) + '\n');
  }),
});

const image = defineCommand({
  meta: { name: 'image', description: 'Build (or --rebuild) the box image.' },
  args: { ...GLOBAL_ARGS, rebuild: { type: 'boolean' } },
  run: handler(async (ctx, args) => {
    const sp = spinner('box image');
    await ensureTemplate(ctx, (s) => sp.update(s), !!args.rebuild).finally(() => sp.stop());
    note(ctx, `${paint.green('✓')} box image ready`);
  }),
});

// Each check prints what to do when it fails.
const doctor = defineCommand({
  meta: { name: 'doctor', description: 'Check that your box and everything you moved actually work.' },
  args: { ...GLOBAL_ARGS, name: { type: 'positional', required: false } },
  run: handler(async (ctx, args) => {
    const box = await wake(ctx, await mustBox(ctx, args.name));
    const checks: Array<[string, string, string]> = [
      ['home volume mounted', `mountpoint -q ${HOME_MOUNT} || grep -q " ${HOME_MOUNT} " /proc/mounts`, 'ptxp resize or restart the box: ptxp stop && ptxp up'],
      ['you are dev', 'su - dev -c "test -w ~ && echo ok"', 'ptxp up re-runs setup'],
      ['claude code', 'su - dev -c "claude --version"', 'ptxp image --rebuild'],
      ['claude login', 'su - dev -c "test -s ~/.claude/.credentials.json || test -n \\"$CLAUDE_CODE_OAUTH_TOKEN\\""', 'ptxp exec main -- claude   (log in once; every box shares it)'],
      ['codex', 'su - dev -c "codex --version"', 'ptxp image --rebuild'],
      ['codex login', 'su - dev -c "test -s ~/.codex/auth.json"', 'ptxp exec main -- codex login --device-auth'],
      ['opencode', 'su - dev -c "opencode --version"', 'ptxp image --rebuild'],
      ['pi', 'su - dev -c "command -v pi"', 'ptxp image --rebuild'],
      ['github', 'su - dev -c "gh auth status"', 'ptxp onboard --yes --only gh'],
      ['git identity', 'su - dev -c "git config user.email"', 'ptxp onboard --yes --only git'],
      ['aws', 'su - dev -c "test ! -d ~/.aws || aws sts get-caller-identity >/dev/null"', 'aws sso login on the box, or ptxp onboard --yes --only aws'],
      ['pt on the box', 'su - dev -c "pt whoami"', 'ptxp onboard --yes re-installs it'],
      ['work disk', 'su - dev -c "test -w /work && df -h /work | tail -1"', 'ptxp up re-runs setup'],
    ];
    const rows: any[] = [];
    for (const [name, cmd, fix] of checks) {
      const r = await exec(ctx, box.id, cmd, 30_000).catch((e) => ({ code: 1, stdout: '', stderr: String(e?.message ?? e) }));
      rows.push({ check: name, ok: r.code === 0, detail: (r.stdout || r.stderr).trim().split('\n')[0]?.slice(0, 60) ?? '', fix: r.code === 0 ? '' : fix });
    }
    const m = await readManifest(ctx);
    if (ctx.output !== 'table') return render({ box: pub(box), checks: rows, manifest: m }, ctx.output);
    for (const r of rows) process.stdout.write(`  ${r.ok ? paint.green('✓') : paint.red('✗')} ${r.check.padEnd(22)} ${paint.dim(r.ok ? termSafe(r.detail) : '→ ' + r.fix)}\n`);
    if (rows.some((r) => !r.ok)) process.exitCode = 1;
  }),
});

export const boxCommand = defineCommand({
  meta: { name: 'box', description: 'The Platinum Experience: your development on cloud boxes that share one home.' },
  subCommands: {
    status, ls: status, list: status, scan: scanCmd, repos, onboard, up, start: up, attach: attachCmd, tabs, fork, scale, resize,
    stop, rm, delete: rm, move, exec: execCmd, hook, link, 'link-agent': linkAgent, open, image, doctor,
  },
});

export { getBox };
