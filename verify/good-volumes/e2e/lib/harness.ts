// Scenario runner: each scenario gets a Ctx with the API, helpers to spawn
// sandboxes on a chosen host, timing, checks and LIFO cleanup. Results land in
// .state/e2e/<run>.json so a run can be compared with the last one.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Admin, Api, ApiError, type ExecResult, type MountSpec, type Volume } from './api';
import { loadRig, STATE_DIR, type Rig } from './rig';

export class Skip extends Error {}

export type Scenario = {
  id: string;                 // stable id, e.g. "c01-lww" (cNN = contract s.15 item NN, rw- = design real-world)
  title: string;
  tags: string[];             // 'fast' | 'slow' | 'multi-host' | 'chaos' | 'perf' | 'guest' ...
  minHosts?: number;
  run(ctx: Ctx): Promise<void>;
};

export type Result = { id: string; title: string; status: 'pass' | 'fail' | 'skip'; ms: number; error?: string; checks: number; metrics: Record<string, number[]> };

export class Sandbox {
  constructor(readonly ctx: Ctx, readonly id: string, readonly host: string) {}
  /** Runs a shell snippet in the guest; throws on a non-zero exit unless allowFail. */
  async sh(script: string, o: { allowFail?: boolean; timeoutMs?: number } = {}): Promise<ExecResult> {
    const r = await this.ctx.api.exec(this.id, ['/bin/sh', '-c', script], o.timeoutMs ?? 60_000);
    if (!o.allowFail && (!r.ok || r.exit_code !== 0)) {
      throw new Error(`[${this.id}@${this.host}] exit ${r.exit_code}: ${script.slice(0, 200)}\n${r.stderr.slice(0, 800)}${r.error ? `\n${r.error}` : ''}`);
    }
    return r;
  }
  async out(script: string) { return (await this.sh(script)).stdout.trim(); }
  commit(mount: string) { return this.ctx.api.mountCommit(this.id, mount); }
  pull(mount: string) { return this.ctx.api.mountPull(this.id, mount); }
  /** The in-guest helper path (contract s.9): waits for S3 durability. */
  guestCommit(path: string) { return this.sh(`pt-vol commit ${q(path)}`, { allowFail: true }); }
}

export const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export class Ctx {
  readonly api: Api;
  readonly admin: Admin;
  readonly metrics: Record<string, number[]> = {};
  checks = 0;
  private cleanups: Array<() => Promise<unknown>> = [];
  readonly runTag: string;

  constructor(readonly rig: Rig, readonly scenario: Scenario, readonly log: (s: string) => void) {
    this.api = new Api(rig.cp, rig.apiKey);
    this.admin = new Admin(rig.cp, rig.adminToken);
    this.runTag = `${scenario.id}-${Date.now().toString(36)}`;
  }

  // ---- assertions
  check(cond: unknown, msg: string): void { this.checks++; if (!cond) throw new Error(`check failed: ${msg}`); }
  eq<T>(got: T, want: T, msg: string) {
    this.checks++;
    const g = JSON.stringify(got), w = JSON.stringify(want);
    if (g === w) return;
    // Two maps: name the keys that differ instead of printing both halves.
    if (got && want && typeof got === 'object' && typeof want === 'object' && !Array.isArray(got)) {
      const a = got as Record<string, unknown>, b = want as Record<string, unknown>;
      const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
      const diff = keys.filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]))
        .map((k) => `${k}: got ${JSON.stringify(a[k] ?? null).slice(0, 40)} want ${JSON.stringify(b[k] ?? null).slice(0, 40)}`);
      throw new Error(`check failed: ${msg}\n  ${diff.length} key(s) differ:\n  ${diff.slice(0, 20).join('\n  ')}`);
    }
    throw new Error(`check failed: ${msg}\n  got:  ${g.slice(0, 600)}\n  want: ${w.slice(0, 600)}`);
  }
  metric(name: string, v: number) { (this.metrics[name] ??= []).push(v); }
  async timed<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const t = performance.now();
    try { return await fn(); } finally { this.metric(name, performance.now() - t); }
  }
  /** p-quantile of a recorded metric (ms). */
  pct(name: string, p: number) {
    const a = [...(this.metrics[name] ?? [])].sort((x, y) => x - y);
    return a.length ? a[Math.min(a.length - 1, Math.floor((p / 100) * a.length))] : NaN;
  }
  bar(name: string, p: number, maxMs: number) {
    const v = this.pct(name, p);
    this.check(v <= maxMs, `${name} p${p} = ${v.toFixed(0)} ms, bar ${maxMs} ms`);
    this.log(`   ${name} p${p} ${v.toFixed(0)} ms (bar ${maxMs})`);
  }

  defer(fn: () => Promise<unknown>) { this.cleanups.push(fn); }
  async runCleanups() {
    for (const fn of this.cleanups.reverse()) { try { await fn(); } catch (e) { this.log(`   cleanup: ${String(e).slice(0, 200)}`); } }
    this.cleanups = [];
  }

  // ---- fixtures
  name(suffix = '') { return `e2e-${this.runTag}${suffix ? `-${suffix}` : ''}`.slice(0, 63).replace(/[^A-Za-z0-9._-]/g, '-'); }

  // git unless asked: the contract scenarios pin last-writer-wins.
  async volume(suffix = '', syncMode: 'git' | 'drive' = 'git'): Promise<Volume> {
    const v = await this.api.createVolume(this.name(suffix), syncMode);
    this.defer(() => this.deleteVolumeWhenFree(v.id));
    return v;
  }

  /** Deletes a volume once the sandboxes deleted before it have let go of their mounts. */
  async deleteVolumeWhenFree(id: string, timeoutMs = 90_000) {
    const end = Date.now() + timeoutMs;
    for (;;) {
      try { return await this.api.deleteVolume(id, true); } catch (e) {
        if (!(e instanceof ApiError && e.code === 'volume_busy') || Date.now() > end) throw e;
      }
      await Bun.sleep(1000);
    }
  }

  needHosts(n: number) {
    if (this.rig.hosts.length < n) throw new Skip(`needs ${n} registered hosts, rig has ${this.rig.hosts.length} (re-run seed.sh after the fleet joins)`);
  }

  /** Template for host index i (0-based, wraps), or the unpinned template. */
  template(hostIdx?: number) {
    if (hostIdx === undefined || this.rig.hosts.length === 0) return this.rig.template;
    return this.rig.hosts[hostIdx % this.rig.hosts.length].template;
  }

  async sandbox(o: { host?: number; volumes?: Record<string, MountSpec>; ramMb?: number; cpu?: number; keep?: boolean } = {}): Promise<Sandbox> {
    const t0 = performance.now();
    const s = await this.api.createSandbox({ template: this.template(o.host), cpu: o.cpu ?? 2, ram_mb: o.ramMb ?? 1024, volumes: o.volumes });
    const id: string = s.id;
    if (!o.keep) this.defer(() => this.api.deleteSandbox(id));
    await this.waitState(id, 'running', 120_000);
    this.metric('sandbox_ready_ms', performance.now() - t0);
    const host = o.host === undefined ? String(s.host_id ?? '?') : this.rig.hosts[o.host % this.rig.hosts.length]?.alias ?? '?';
    return new Sandbox(this, id, host);
  }

  async waitState(id: string, want: string, timeoutMs: number) {
    const end = Date.now() + timeoutMs; let last = '';
    while (Date.now() < end) {
      const s = await this.api.getSandbox(id);
      last = s.state;
      if (last === want) return s;
      if (['failed', 'error', 'deleted'].includes(last)) throw new Error(`sandbox ${id} went ${last} waiting for ${want}`);
      await Bun.sleep(500);
    }
    throw new Error(`sandbox ${id} still ${last} after ${timeoutMs} ms (wanted ${want})`);
  }

  async waitMount(sbx: string, mount: string, want: string, timeoutMs = 30_000) {
    const end = Date.now() + timeoutMs; let last = '';
    while (Date.now() < end) {
      const m = await this.api.sandboxMount(sbx, mount);
      last = m.state;
      if (last === want) return m;
      await Bun.sleep(250);
    }
    throw new Error(`mount ${mount} on ${sbx} still ${last} after ${timeoutMs} ms (wanted ${want})`);
  }

  /** Poll until fn returns truthy (visibility checks across hosts). */
  async until<T>(what: string, fn: () => Promise<T | undefined | null | false>, timeoutMs = 10_000, everyMs = 200): Promise<T> {
    const end = Date.now() + timeoutMs;
    let lastErr: unknown;
    while (Date.now() < end) {
      try { const v = await fn(); if (v) return v; } catch (e) { lastErr = e; }
      await Bun.sleep(everyMs);
    }
    throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}${lastErr ? `: ${String(lastErr).slice(0, 200)}` : ''}`);
  }
}

export async function runScenarios(list: Scenario[], o: { only?: string[]; skipTags?: string[]; bail?: boolean } = {}) {
  const rig = loadRig();
  const picked = list.filter((s) => (!o.only?.length || o.only.some((p) => s.id.startsWith(p)))
    && !(o.skipTags ?? []).some((t) => s.tags.includes(t)));
  const results: Result[] = [];
  console.log(`rig ${rig.cp}  hosts=${rig.hosts.map((h) => h.alias).join(',') || 'none'}  scenarios=${picked.length}`);
  for (const s of picked) {
    const ctx = new Ctx(rig, s, (line) => console.log(line));
    const t = performance.now();
    let status: Result['status'] = 'pass'; let error: string | undefined;
    console.log(`\n== ${s.id}  ${s.title}`);
    try {
      if (s.minHosts) ctx.needHosts(s.minHosts);
      await s.run(ctx);
    } catch (e) {
      if (e instanceof Skip) { status = 'skip'; error = e.message; }
      else {
        status = 'fail';
        // A DOMException (a fetch timeout) has an empty stack; name it then.
        const err = e as Error;
        error = e instanceof ApiError ? e.message : (err?.stack || `${err?.name ?? 'Error'}: ${err?.message ?? String(e)}`);
      }
    } finally {
      await ctx.runCleanups();
    }
    const ms = performance.now() - t;
    results.push({ id: s.id, title: s.title, status, ms, error, checks: ctx.checks, metrics: ctx.metrics });
    console.log(`-- ${status.toUpperCase()} ${s.id} (${(ms / 1000).toFixed(1)} s, ${ctx.checks} checks)${error ? `\n   ${error.split('\n').join('\n   ')}` : ''}`);
    if (status === 'fail' && o.bail) break;
  }
  const dir = join(STATE_DIR, 'e2e'); mkdirSync(dir, { recursive: true });
  const file = join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  writeFileSync(file, JSON.stringify({ cp: rig.cp, hosts: rig.hosts, results }, null, 2));
  const n = (st: string) => results.filter((r) => r.status === st).length;
  console.log(`\n${n('pass')} pass, ${n('fail')} fail, ${n('skip')} skip  (report ${file})`);
  for (const r of results) console.log(`  ${r.status.padEnd(4)}  ${r.id.padEnd(22)} ${(r.ms / 1000).toFixed(1).padStart(7)} s  ${r.title}`);
  return n('fail') === 0;
}
