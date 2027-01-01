// Box operations over the Platinum API. A box is a root-volume sandbox with
// the shared home volume mounted at /home/dev (share "node"); see spec.ts.
import { Sandbox, NotFoundError } from '@platinum-dev/sdk';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { CliError, type Ctx } from '../../context';
import { sdk, viaSdk } from '../../util';
import { BOOTSTRAP, BOX_DEFAULTS, BOX_PREFIX, HOME_MOUNT, META, TEMPLATE, homeVolume, templateSpec } from './spec';

export interface Box {
  id: string;
  name: string;
  sandboxName: string;
  state: string;
  cpu: number;
  ramMb: number;
  diskGb: number;
  region?: string;
  apiUrl?: string;
  raw: any;
}

function toBox(s: any): Box {
  const md = s.metadata ?? {};
  return {
    id: s.id, name: md[META.box] ?? String(s.name ?? '').replace(BOX_PREFIX, ''), sandboxName: s.name,
    state: s.state, cpu: s.cpu, ramMb: s.ram_mb ?? s.ramMb, diskGb: s.disk_gb ?? s.diskGb, region: s.region,
    apiUrl: s.api_url, raw: s,
  };
}

export async function listBoxes(ctx: Ctx): Promise<Box[]> {
  const out: Box[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 20; page++) {
    const r: any = await ctx.client.get('/v1/sandboxes', { limit: 200, ...(cursor ? { cursor } : {}) });
    const rows: any[] = Array.isArray(r) ? r : r.data ?? r.sandboxes ?? [];
    // Metadata marks a box; the box- name catches a fork made before forks carried metadata.
    for (const s of rows) {
      const isBox = s?.metadata?.[META.kind] === 'box' || String(s?.name ?? '').startsWith(BOX_PREFIX);
      if (isBox && s.state !== 'deleted') out.push(toBox(s));
    }
    cursor = Array.isArray(r) ? undefined : r.next_cursor ?? r.nextCursor;
    if (!cursor) break;
  }
  return out.sort((a, b) => (a.name === 'main' ? -1 : b.name === 'main' ? 1 : a.name.localeCompare(b.name)));
}

// The last box each name resolved to, so a new terminal window connects without
// listing every sandbox first. A stale entry costs one failed connect, then a lookup.
const cachePath = () => join(process.env.HOME || homedir(), '.config', 'platinum', 'boxes.json');
export function cachedBox(name?: string): Box | null {
  try {
    const all = JSON.parse(readFileSync(cachePath(), 'utf8'));
    const b = all[name ?? process.env.PT_BOX ?? 'main'] ?? (name ? null : Object.values(all)[0]);
    return b ? { ...(b as Box), state: 'running' } : null;
  } catch { return null; }
}
export function rememberBox(b: Box): void {
  try {
    let all: Record<string, unknown> = {};
    try { all = JSON.parse(readFileSync(cachePath(), 'utf8')); } catch { /* first one */ }
    all[b.name] = { id: b.id, name: b.name, sandboxName: b.sandboxName, cpu: b.cpu, ramMb: b.ramMb, diskGb: b.diskGb, region: b.region, apiUrl: b.apiUrl, raw: { api_url: b.apiUrl } };
    mkdirSync(dirname(cachePath()), { recursive: true });
    writeFileSync(cachePath(), JSON.stringify(all, null, 2));
  } catch { /* a cache */ }
}

export async function findBox(ctx: Ctx, name?: string): Promise<Box | null> {
  const boxes = await listBoxes(ctx);
  if (!name) return boxes.find((b) => b.name === (process.env.PT_BOX || 'main')) ?? boxes[0] ?? null;
  return boxes.find((b) => b.name === name || b.id === name || b.sandboxName === name) ?? null;
}

export async function getBox(ctx: Ctx, id: string): Promise<Box> {
  return toBox(await ctx.client.get(`/v1/sandboxes/${id}`));
}

/** The box template, built when missing (or `rebuild`). Resolves once ready. */
export async function ensureTemplate(ctx: Ctx, onStatus: (s: string) => void, rebuild = false): Promise<void> {
  const list: any = await ctx.client.get('/v1/templates');
  const rows: any[] = (Array.isArray(list) ? list : list.data ?? list.templates ?? []).filter((t: any) => t.name === TEMPLATE);
  let tpl = rows.find((t) => t.state === 'ready') ?? rows.find((t) => t.state === 'building');
  if (!tpl || rebuild) {
    onStatus('building the box image (one time, a few minutes)');
    tpl = await ctx.client.post('/v1/templates/from-spec', templateSpec());
  }
  const t0 = Date.now();
  for (;;) {
    const st = String(tpl.state ?? tpl.status);
    if (st === 'ready') return;
    if (st === 'failed' || st === 'error') throw new CliError(`the box image failed to build: ${tpl.error ?? tpl.build_error ?? 'unknown error'}`, 'retry with: ptxp image --rebuild');
    if (Date.now() - t0 > 30 * 60_000) throw new CliError('the box image is still building after 30 minutes', `check: pt template list`);
    onStatus(`building the box image (${st}, ${Math.round((Date.now() - t0) / 1000)}s)`);
    await new Promise((r) => setTimeout(r, 5000));
    tpl = await ctx.client.get(`/v1/templates/${tpl.id}`);
  }
}

/** Opens (or creates) the home volume. */
export async function ensureHome(ctx: Ctx): Promise<{ name: string }> {
  const name = homeVolume();
  await viaSdk(() => sdk(ctx).volumes.open(name));
  return { name };
}

export async function createBox(ctx: Ctx, name: string, size: Partial<typeof BOX_DEFAULTS> = {}): Promise<Box> {
  const home = homeVolume();
  // ptxp's rule (ptxp-api boxes.rs Kind): a box made while another one lives
  // is an extra machine (pt.role=extra) and sleeps after 30 idle minutes; the
  // first one is the user's primary and never sleeps by itself.
  const extra = (await listBoxes(ctx)).some((b) => b.name !== name && !['error', 'failed', 'lost', 'destroyed'].includes(String(b.state)));
  const body: Record<string, unknown> = {
    template: TEMPLATE,
    name: BOX_PREFIX + name,
    cpu: size.cpu ?? BOX_DEFAULTS.cpu,
    ram_mb: size.ram_mb ?? BOX_DEFAULTS.ram_mb,
    disk_gb: size.disk_gb ?? BOX_DEFAULTS.disk_gb,
    root_volume: true,
    volumes: { [HOME_MOUNT]: { volume: home } },
    metadata: { [META.kind]: 'box', [META.box]: name, [META.home]: home, ...(extra ? { 'pt.role': 'extra' } : {}) },
    // No env vars: a root-volume box with env fails to boot on hosts before
    // fix/root-volume-boot-env ("inject boot environment … not a regular file").
    // The box's name reaches its shells through /etc/pt-experience/box instead.
    // The primary never sleeps by itself and runs until `ptxp stop` (founder,
    // 2026-12-12; ptxp/CONTEXT.md "Idle"); an extra sleeps after 30 idle
    // minutes. Neither is ever archived or deleted for it.
    auto_stop_minutes: extra ? 30 : 0,
    auto_archive_days: 0,
    auto_delete_days: 0,
  };
  if (ctx.region) body.region = ctx.region;
  const s = await ctx.client.post('/v1/sandboxes', body, { wait_for_state: 'running', wait_timeout_ms: 180_000 });
  const box = toBox(s);
  if (box.state !== 'running') return waitRunning(ctx, box.id);
  return box;
}

// The API's sandbox states, as the box commands read them (the same split as
// ptxp's BoxState): waiting will not run a dead box, a start runs a startable
// one, and a settling one gets where it is going by itself. Stopping and
// archiving settle asleep, so a wake waits them out and then starts the box.
export const DEAD_STATES = ['failed-provision', 'lost', 'deleted'];
export const STARTABLE_STATES = ['stopped', 'archived', 'failed-start'];
export const FALLING_ASLEEP_STATES = ['stopping', 'archiving'];
/** Settles where it was (running, or stopped): waited out like a stop, then started if it is asleep. */
const MIGRATING = 'migrating';

const dead = (b: Box) => new CliError(`box ${b.name} is ${b.state}: ${b.raw?.error ?? b.raw?.errorMessage ?? b.raw?.error_message ?? ''}`.trim());
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Until running. A dead box, or a start that failed, fails at once. */
export async function waitRunning(ctx: Ctx, id: string, timeoutMs = 180_000): Promise<Box> {
  const t0 = Date.now();
  for (;;) {
    const b = await getBox(ctx, id);
    if (b.state === 'running') return b;
    if (DEAD_STATES.includes(b.state) || b.state === 'failed-start') throw dead(b);
    if (Date.now() - t0 > timeoutMs) throw new CliError(`box ${b.name} is still ${b.state} after ${timeoutMs / 1000}s`);
    await sleep(1000);
  }
}

/** A box that is running: started when it slept. One stopping, archiving or
 *  migrating is waited out first (up to `settleMs`), then started. */
export async function wake(ctx: Ctx, box: Box, settleMs = 600_000): Promise<Box> {
  if (box.state === 'running') return box;
  if (DEAD_STATES.includes(box.state)) throw dead(box);
  let b = box;
  const t0 = Date.now();
  while (FALLING_ASLEEP_STATES.includes(b.state) || b.state === MIGRATING) {
    if (Date.now() - t0 > settleMs) throw new CliError(`box ${b.name} is still ${b.state} after ${settleMs / 1000}s`);
    await sleep(1000);
    b = await getBox(ctx, b.id);
  }
  if (b.state === 'running') return b;
  if (DEAD_STATES.includes(b.state)) throw dead(b);
  if (STARTABLE_STATES.includes(b.state)) await ctx.client.post(`/v1/sandboxes/${b.id}/start`, {});
  return waitRunning(ctx, b.id);
}

export interface ExecResult { code: number; stdout: string; stderr: string }

/** A short command as root (≤ 80 s). */
export async function exec(ctx: Ctx, id: string, script: string, timeoutMs = 80_000): Promise<ExecResult> {
  const raw: any = await ctx.client.post(`/v1/sandboxes/${id}/exec`, { cmd: ['sh', '-c', script], timeout_ms: timeoutMs });
  const r = raw?.result ?? raw ?? {};
  return { code: typeof r.exit_code === 'number' ? r.exit_code : r.ok === false ? 1 : 0, stdout: String(r.stdout ?? ''), stderr: String(r.stderr ?? '') };
}

/** A long command as a managed process; resolves with its exit and output tail. */
export async function runLong(ctx: Ctx, box: Box, script: string, onLine?: (l: string) => void, timeoutMs = 60 * 60_000): Promise<ExecResult> {
  const sbx = new Sandbox(sdk(ctx).forOrigin(box.apiUrl ?? null), box.id);
  const p = await viaSdk(() => sbx.process.start(['sh', '-c', script]));
  let out = '';
  const pump = (async () => {
    try {
      for await (const ev of p.stream()) {
        if ((ev as any).type === 'stdout' || (ev as any).type === 'stderr') {
          const t = (ev as any).text ?? '';
          out = (out + t).slice(-64_000);
          if (onLine) for (const l of t.split('\n')) if (l.trim()) onLine(l);
        }
      }
    } catch { /* the wait below decides */ }
  })();
  const info: any = await viaSdk(() => p.wait({ timeoutMs }));
  await Promise.race([pump, new Promise((r) => setTimeout(r, 2000))]);
  return { code: Number(info.exit_code ?? info.exitCode ?? 0), stdout: out, stderr: '' };
}

/** Box setup, as root. Always this CLI's own script (not the copy baked into the image), so a setup change reaches existing boxes. */
export async function bootstrap(ctx: Ctx, box: Box): Promise<void> {
  const b64 = Buffer.from(BOOTSTRAP).toString('base64');
  const r = await exec(ctx, box.id, `echo ${b64} | base64 -d > /usr/local/bin/pt-experience-bootstrap && chmod 755 /usr/local/bin/pt-experience-bootstrap && /usr/local/bin/pt-experience-bootstrap`);
  if (r.code !== 0) throw new CliError(`box setup failed: ${(r.stderr || r.stdout).trim().slice(-400)}`);
}

export async function deleteBox(ctx: Ctx, box: Box): Promise<void> {
  try { await ctx.client.del(`/v1/sandboxes/${box.id}`); }
  catch (e) { if (!(e instanceof NotFoundError)) throw e; }
}

export async function forkBox(ctx: Ctx, from: Box, name: string): Promise<Box> {
  const s: any = await ctx.client.post(`/v1/sandboxes/${from.id}/fork`, {
    name: BOX_PREFIX + name,
    metadata: { [META.kind]: 'box', [META.box]: name, [META.home]: from.raw?.metadata?.[META.home] ?? homeVolume() },
  }, { wait_for_state: 'running' });
  let box = await waitRunning(ctx, s.id);
  if (box.sandboxName !== BOX_PREFIX + name) await ctx.client.patch(`/v1/sandboxes/${box.id}`, { name: BOX_PREFIX + name }).catch(() => {});
  // A fork that came back without its home (an API that does not carry mounts yet) gets it attached.
  const mounts: any = await ctx.client.get(`/v1/sandboxes/${box.id}/volumes`).catch(() => []);
  const rows: any[] = Array.isArray(mounts) ? mounts : mounts.data ?? mounts.mounts ?? [];
  if (!rows.some((m) => m.mount_path === HOME_MOUNT)) {
    await ctx.client.post(`/v1/sandboxes/${box.id}/volumes/_`, { volume: from.raw?.metadata?.[META.home] ?? homeVolume(), mount_path: HOME_MOUNT, read_only: false });
  }
  box = await getBox(ctx, box.id);
  await bootstrap(ctx, box);
  return box;
}

export async function resizeBox(ctx: Ctx, box: Box, cpu?: number, ramMb?: number): Promise<Box> {
  const wasRunning = box.state === 'running';
  if (wasRunning) await ctx.client.post(`/v1/sandboxes/${box.id}/stop`, {}, { wait_for_state: 'stopped' });
  await ctx.client.post(`/v1/sandboxes/${box.id}/resize`, { ...(cpu ? { cpu } : {}), ...(ramMb ? { ram_mb: ramMb } : {}) });
  const b = await getBox(ctx, box.id);
  return wasRunning ? wake(ctx, b) : b;
}
