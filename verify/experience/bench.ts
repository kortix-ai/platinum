#!/usr/bin/env bun
// The Platinum Experience benchmark: how long it takes to move a developer
// onto Platinum, and how the box feels once they are there.
//
//   bun verify/experience/bench.ts \
//     --repos ~/Projects/kortix/suna,~/Projects/kortix/platinum \
//     [--home home-bench] [--box bench] [--only claude,codex,gh,git] [--history 30|all|none]
//     [--scale 5] [--worktrees] [--no-env-files] [--keep] [--skip-onboard] [--out reports/experience]
//
// Layers (each phase is timed and lands in the JSON + markdown report):
//   A  onboarding: home volume upload, box image, boot, every repo moved with its local state
//   B  dev loop on the box: git status, dependency install, per repo
//   C  platform: terminal attach + keystroke echo, cross-box home visibility,
//      fork, scale N, resize, stop → start
//
// It uses the CLI's own modules and the CLI's login (`pt login`, or
// PLATINUM_API_KEY), against whatever API that profile points at.
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { resolveCtx } from '../../packages/cli/src/context';
import { type Box, deleteBox, exec, findBox, forkBox, getBox, listBoxes, resizeBox, runLong, wake } from '../../packages/cli/src/commands/box/api';
import { TMUX } from '../../packages/cli/src/commands/box/attach';
import { moveRepo, planRepo, planWorktree, findWorktrees, rekeyAgentProjects } from '../../packages/cli/src/commands/box/migrate';
import { runOnboarding } from '../../packages/cli/src/commands/box/onboard';
import { terminalWsUrl } from '../../packages/cli/src/commands/sandbox';

const { values: a } = parseArgs({
  options: {
    repos: { type: 'string' }, home: { type: 'string', default: 'home-bench' }, box: { type: 'string', default: 'bench' },
    only: { type: 'string' }, history: { type: 'string', default: '30' }, scale: { type: 'string', default: '3' },
    worktrees: { type: 'boolean' }, 'no-env-files': { type: 'boolean' }, keep: { type: 'boolean' }, 'skip-onboard': { type: 'boolean' },
    out: { type: 'string', default: 'reports/experience' },
  },
});
process.env.PT_HOME_VOLUME = a.home!;
const ctx = resolveCtx({});
const expand = (p: string) => resolve(p.replace(/^~(?=$|\/)/, homedir()));
const repoPaths = (a.repos ?? '').split(',').map((s) => s.trim()).filter(Boolean).map(expand);
const history = a.history === 'all' ? null : a.history === 'none' ? 0 : Number(a.history);

type Row = { layer: string; phase: string; ms: number; detail?: Record<string, unknown> };
const rows: Row[] = [];
const log = (s: string) => process.stderr.write(`\x1b[2m${new Date().toISOString().slice(11, 19)}\x1b[0m ${s}\n`);
async function timed<T>(layer: string, phase: string, fn: () => Promise<T>, detail?: (r: T) => Record<string, unknown>): Promise<T> {
  log(`${layer} ${phase}…`);
  const t0 = performance.now();
  const r = await fn();
  const ms = Math.round(performance.now() - t0);
  rows.push({ layer, phase, ms, ...(detail ? { detail: detail(r) } : {}) });
  log(`${layer} ${phase} ${(ms / 1000).toFixed(2)}s`);
  return r;
}
const pct = (xs: number[], p: number) => { const s = [...xs].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };

// ── A: onboarding ────────────────────────────────────────────────────────────
let box: Box;
if (!a['skip-onboard']) {
  const res = await runOnboarding(ctx, { only: a.only?.split(','), history, box: a.box }, log);
  for (const p of res.phases) rows.push({ layer: 'A', phase: p.name, ms: p.ms, detail: p.detail });
  rows.push({ layer: 'A', phase: 'onboarding total (no repos)', ms: res.totalMs, detail: { node_share: res.nodeShare } });
}
box = await wake(ctx, (await findBox(ctx, a.box))!);

const moves: Array<{ from: string; to: string }> = [];
for (const path of repoPaths) {
  const base = dirname(dirname(path));
  const plan = planRepo(path, base);
  if (a['no-env-files']) plan.ignoredKept = [];
  const r = await timed('A', `move ${plan.name}`, () => moveRepo(ctx, box, plan, log),
    (r) => ({ dest: r.dest, staged_bytes: r.stagedBytes, stage_ms: r.ms.stage, restore_ms: r.ms.restore, exit: r.result.code, local_only_commits: plan.localOnlyCommits, dirty: plan.dirty, untracked: plan.untracked.length, env_files: plan.ignoredKept.length }));
  if (r.result.code !== 0) { log(`move ${plan.name} failed:\n${r.result.stdout.slice(-2000)}`); continue; }
  moves.push({ from: path, to: plan.dest });
  if (a.worktrees) {
    for (const wt of findWorktrees(path, dirname(path))) {
      const wp = planWorktree(wt, base, plan);
      if (!wp.dirty && !wp.untracked.length) continue;   // a clean worktree is one `git worktree add` away, not worth timing
      const w = await timed('A', `worktree ${wp.name}`, () => moveRepo(ctx, box, wp, log), (w) => ({ exit: w.result.code, dirty: wp.dirty, untracked: wp.untracked.length }));
      if (w.result.code === 0) moves.push({ from: wt, to: wp.dest });
    }
  }
}
if (moves.length) await timed('A', 're-key agent memory', () => rekeyAgentProjects(ctx, box, moves));

// Did the moved state arrive intact? Local HEAD and dirty count vs the box.
for (const m of moves.slice(0, repoPaths.length)) {
  const local = Bun.spawnSync(['sh', '-c', `cd ${JSON.stringify(m.from)} && git rev-parse HEAD && git status --porcelain | wc -l`]).stdout.toString().trim().split('\n');
  const remote = (await exec(ctx, box.id, `su - dev -c "cd ${m.to} && git rev-parse HEAD && git status --porcelain | wc -l"`)).stdout.trim().split('\n');
  rows.push({ layer: 'A', phase: `verify ${m.to}`, ms: 0, detail: { local_head: local[0], box_head: remote[0], local_changes: Number(local[1]), box_changes: Number(remote[1]), match: local[0] === remote[0] && local[1]?.trim() === remote[1]?.trim() } });
}

// ── B: the dev loop on the box ───────────────────────────────────────────────
const onBox = async (cmd: string, timeoutMs = 30 * 60_000) => {
  const r = await runLong(ctx, box, `su - dev -c ${JSON.stringify(`s=$(date +%s%N); (${cmd}) >/tmp/pt-bench.log 2>&1; c=$?; e=$(date +%s%N); echo "BENCH $c $(( (e - s) / 1000000 ))"; tail -5 /tmp/pt-bench.log`)}`, undefined, timeoutMs);
  const m = /BENCH (\d+) (\d+)/.exec(r.stdout);
  return { code: m ? Number(m[1]) : r.code, ms: m ? Number(m[2]) : -1, tail: r.stdout.split('BENCH')[1]?.split('\n').slice(1).join('\n').trim() ?? '' };
};
for (const m of moves.slice(0, repoPaths.length)) {
  const name = m.to.split('/').pop()!;
  for (const [phase, cmd] of [
    ['git status', `cd ${m.to} && git status --short >/dev/null`],
    ['install', `cd ${m.to} && if [ -f bun.lock ] || [ -f bun.lockb ]; then bun install; elif [ -f pnpm-lock.yaml ]; then npx -y pnpm install; elif [ -f package-lock.json ]; then npm ci; elif [ -f package.json ]; then npm install; else true; fi`],
    ['install (warm)', `cd ${m.to} && if [ -f bun.lock ] || [ -f bun.lockb ]; then bun install; elif [ -f pnpm-lock.yaml ]; then npx -y pnpm install; else true; fi`],
  ] as const) {
    const r = await onBox(cmd);
    rows.push({ layer: 'B', phase: `${name}: ${phase}`, ms: r.ms, detail: { exit: r.code, ...(r.code ? { tail: r.tail.slice(-400) } : {}) } });
    log(`B ${name}: ${phase} ${(r.ms / 1000).toFixed(2)}s exit ${r.code}`);
  }
}
for (const [phase, cmd] of [['claude --version', 'claude --version'], ['codex --version', 'codex --version'], ['ls ~/.claude/projects (home volume)', 'ls ~/.claude/projects | wc -l']] as const) {
  const r = await onBox(cmd, 120_000);
  rows.push({ layer: 'B', phase, ms: r.ms, detail: { exit: r.code } });
}

// ── C: platform ──────────────────────────────────────────────────────────────
// Terminal: time to a shell prompt, then keystroke echo round trips.
await timed('C', 'terminal attach → shell', async () => {
  // Bun's own WebSocket (the `ws` package's Bun shim mishandles the 101 upgrade).
  const ws = new WebSocket(terminalWsUrl(ctx, box.id, box.raw), { headers: { authorization: `Bearer ${ctx.token}` } } as any);
  ws.binaryType = 'arraybuffer';
  let buf = '';
  const dec = new TextDecoder();
  ws.addEventListener('message', (e) => { buf += typeof e.data === 'string' ? e.data : dec.decode(e.data as ArrayBuffer); });
  const waitFor = (needle: string, ms = 15_000) => new Promise<void>((res, rej) => {
    const t0 = Date.now();
    const iv = setInterval(() => {
      if (buf.includes(needle)) { clearInterval(iv); res(); }
      else if (Date.now() - t0 > ms) { clearInterval(iv); rej(new Error(`timeout waiting for ${needle}`)); }
    }, 1);
  });
  await new Promise((r, j) => { ws.addEventListener('open', r, { once: true }); ws.addEventListener('error', j, { once: true }); });
  const t0 = performance.now();
  ws.send(`stty -echo; exec su - dev -c "tmux new-session -A -s tab-bench \\; set -g status off"\n`);
  ws.send('echo READY-$((40+2))\n');
  await waitFor('READY-42', 20_000);
  const attachMs = performance.now() - t0;
  const rtts: number[] = [];
  for (let i = 0; i < 40; i++) {
    buf = '';
    const mark = `K${i}x`;
    const s = performance.now();
    ws.send(mark);
    await waitFor(mark, 5000).catch(() => {});
    rtts.push(performance.now() - s);
    ws.send('\x15');   // Ctrl-U: clear the line
  }
  ws.close();
  await exec(ctx, box.id, `${TMUX} kill-session -t tab-bench 2>/dev/null; true`).catch(() => {});
  rows.push({ layer: 'C', phase: 'keystroke echo', ms: Math.round(pct(rtts, 0.5)), detail: { p50: Math.round(pct(rtts, 0.5)), p90: Math.round(pct(rtts, 0.9)), p99: Math.round(pct(rtts, 0.99)), n: rtts.length } });
  return attachMs;
});

// More boxes on the same home.
const scaleN = Number(a.scale);
const forkName = `${a.box}-f`;
const fork = await timed('C', 'fork (one box)', () => forkBox(ctx, box, forkName));

// Cross-box home visibility: the fork writes a file, the main box waits for it.
await timed('C', 'home: write on one box → visible on another', async () => {
  const nonce = Math.random().toString(36).slice(2);
  const waiter = runLong(ctx, box, `su - dev -c 'for i in $(seq 1 6000); do [ -f ~/.pt/bench-${nonce} ] && { date +%s%N; exit 0; }; sleep 0.01; done; exit 1'`, undefined, 120_000);
  await new Promise((r) => setTimeout(r, 1500));
  const w = await exec(ctx, fork.id, `su - dev -c 'date +%s%N; echo x > ~/.pt/bench-${nonce}; sync'`);
  const seen = await waiter;
  const t1 = Number(w.stdout.trim().split('\n')[0]) / 1e6, t2 = Number(seen.stdout.trim().split('\n').pop()) / 1e6;
  const ms = Math.round(t2 - t1);
  rows.push({ layer: 'C', phase: 'home visibility (guest clocks)', ms, detail: { seen: seen.code === 0 } });
  await exec(ctx, box.id, `rm -f /home/dev/.pt/bench-${nonce}`).catch(() => {});
  return ms;
});

const scaled = await timed('C', `scale ${scaleN} (parallel forks)`, async () => {
  const names = Array.from({ length: scaleN }, (_, i) => `${a.box}-s${i + 1}`);
  return Promise.allSettled(names.map((n) => forkBox(ctx, box, n)));
}, (r) => ({ ok: r.filter((x) => x.status === 'fulfilled').length, failed: r.filter((x) => x.status === 'rejected').map((x: any) => String(x.reason?.message ?? x.reason).slice(0, 200)) }));

await timed('C', 'resize fork 4c/8g → 8c/16g (stop, resize, start)', () => resizeBox(ctx, fork, 8, 16384));
await timed('C', 'stop → start (cold boot of the root volume)', async () => {
  await ctx.client.post(`/v1/sandboxes/${fork.id}/stop`, {}, { wait_for_state: 'stopped' });
  return wake(ctx, await getBox(ctx, fork.id));
});

// ── report ──────────────────────────────────────────────────────────────────
if (!a.keep) {
  log('cleaning up forks');
  const mine = (await listBoxes(ctx)).filter((b) => b.name.startsWith(`${a.box}-`));
  await Promise.allSettled(mine.map((b) => deleteBox(ctx, b)));
  void scaled;
}
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
mkdirSync(a.out!, { recursive: true });
const meta = { api: ctx.apiUrl, box: box.id, home: a.home, repos: repoPaths, history: a.history, scale: scaleN, at: new Date().toISOString() };
writeFileSync(join(a.out!, `bench-${stamp}.json`), JSON.stringify({ meta, rows }, null, 2));
const md = [
  `# Platinum Experience benchmark — ${meta.at}`, '',
  `API ${meta.api} · home \`${meta.home}\` · repos ${repoPaths.map((p) => '`' + p.split('/').pop() + '`').join(', ')} · history ${meta.history} days · scale ${scaleN}`, '',
  '| Layer | Phase | Time | Detail |', '|---|---|---:|---|',
  ...rows.map((r) => `| ${r.layer} | ${r.phase} | ${r.ms >= 1000 ? (r.ms / 1000).toFixed(1) + ' s' : r.ms + ' ms'} | ${r.detail ? '`' + JSON.stringify(r.detail).slice(0, 220) + '`' : ''} |`),
].join('\n') + '\n';
writeFileSync(join(a.out!, `bench-${stamp}.md`), md);
process.stdout.write(md);
