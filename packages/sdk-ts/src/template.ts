// Declarative template builder — E2B Template() parity.
//
//   import { Template, Platinum } from "@platinum/sdk";
//
//   const dn = new Platinum({ url, token });
//   const tpl = await Template.fromPythonImage("3.13-slim")
//     .pipInstall(["pandas", "fastapi"])
//     .aptInstall(["curl"])
//     .env("PT_AGENT", "yes")
//     .workdir("/app")
//     .copy("app.py", "/app/app.py")   // local file
//     .entrypoint("uvicorn app:app --host 0.0.0.0 --port 8000")
//     .readyCmd("curl -fsS http://127.0.0.1:8000/health")
//     .build(dn, { name: "my-agent" });
//
// build() POSTs the spec to /v1/templates/from-spec and polls until ready.

import { readFileSync } from 'node:fs';

export type BuildStep =
  | { op: 'env';      key: string; value: string }
  | { op: 'workdir';  path: string }
  | { op: 'user';     user: string }
  | { op: 'run';      cmd: string }
  | { op: 'pip';      packages: string[] }
  | { op: 'npm';      packages: string[] }
  | { op: 'apt';      packages: string[] }
  | { op: 'copy';     content_b64: string; dst: string; mode?: string };

export interface BuildOpts {
  name: string;
  version?: string;
  default_cpu?: number;
  default_ram_mb?: number;
  default_disk_gb?: number;
  size_mb?: number;
  /** Polls the template list until state != "building" — set 0 to fire-and-forget. */
  wait_ms?: number;
}

export interface BuildResult {
  id: string;
  name: string;
  state: 'building' | 'ready' | 'failed';
  build_logs?: string;
  content_hash?: string;
}

interface PlatinumLike {
  url: string;
  token: string;
}

export class Template {
  private base: string;
  private steps: BuildStep[] = [];
  private _entrypoint?: string;
  private _readyCmd?: string;

  private constructor(base: string) { this.base = base; }

  // ── base image factories ────────────────────────────────────────────────
  static fromImage(ref: string): Template { return new Template(ref); }
  static fromPythonImage(version: string): Template { return new Template(`python:${version}`); }
  static fromNodeImage(version: string):   Template { return new Template(`node:${version}`);   }
  static fromBunImage(version: string):    Template { return new Template(`oven/bun:${version}`); }
  static fromUbuntuImage(version: string): Template { return new Template(`ubuntu:${version}`); }
  static fromDebianImage(version: string): Template { return new Template(`debian:${version}`); }
  static fromAlpineImage(version: string): Template { return new Template(`alpine:${version}`); }

  // ── chain ops ───────────────────────────────────────────────────────────
  env(key: string, value: string): this { this.steps.push({ op: 'env', key, value }); return this; }
  workdir(path: string): this            { this.steps.push({ op: 'workdir', path }); return this; }
  user(user: string): this               { this.steps.push({ op: 'user', user }); return this; }
  runCmd(cmd: string): this              { this.steps.push({ op: 'run', cmd }); return this; }
  pipInstall(packages: string[]): this   { this.steps.push({ op: 'pip',  packages }); return this; }
  npmInstall(packages: string[]): this   { this.steps.push({ op: 'npm',  packages }); return this; }
  aptInstall(packages: string[]): this   { this.steps.push({ op: 'apt',  packages }); return this; }
  /** Inline copy. For small files only (<256 KiB). Pass a path to read it from disk. */
  copy(src: string | Buffer, dst: string, mode?: string): this {
    const raw = typeof src === 'string' ? readFileSync(src) : src;
    if (raw.length > 256 * 1024) throw new Error('copy(): file too large for inline (>256 KiB). Use a separate file PUT after build.');
    this.steps.push({ op: 'copy', content_b64: raw.toString('base64'), dst, mode });
    return this;
  }
  entrypoint(cmd: string): this { this._entrypoint = cmd; return this; }
  /** Probe that runs inside the guest after entrypoint launches. Sandbox reports ready
   *  only when this exits 0. Mirrors E2B's `setReadyCmd`. */
  readyCmd(cmd: string): this   { this._readyCmd  = cmd; return this; }

  // ── build ───────────────────────────────────────────────────────────────
  toSpec(opts: BuildOpts): Record<string, unknown> {
    return {
      name: opts.name,
      version: opts.version ?? '1.0.0',
      base_image: this.base,
      steps: this.steps,
      entrypoint: this._entrypoint,
      ready_cmd: this._readyCmd,
      default_cpu: opts.default_cpu ?? 1,
      default_ram_mb: opts.default_ram_mb ?? 512,
      default_disk_gb: opts.default_disk_gb ?? 2,
      size_mb: opts.size_mb ?? 1024,
    };
  }

  /**
   * Inline-image shape for `POST /v1/sandboxes`. Skips the explicit `name`/
   * `version` — Platinum derives a deterministic `inline-<hash>` template
   * name from the hashed spec, so identical specs from any caller dedupe to
   * one row. Pass this directly via `sandboxes.create({ image: tpl, ... })`.
   */
  toImageSpec(opts?: { default_cpu?: number; default_ram_mb?: number; default_disk_gb?: number; size_mb?: number }): Record<string, unknown> {
    return {
      base_image: this.base,
      steps: this.steps,
      entrypoint: this._entrypoint,
      ready_cmd: this._readyCmd,
      default_cpu: opts?.default_cpu,
      default_ram_mb: opts?.default_ram_mb,
      default_disk_gb: opts?.default_disk_gb,
      size_mb: opts?.size_mb,
    };
  }

  async build(dn: PlatinumLike, opts: BuildOpts): Promise<BuildResult> {
    const r = await fetch(`${dn.url}/v1/templates/from-spec`, {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + dn.token, 'Content-Type': 'application/json' },
      body: JSON.stringify(this.toSpec(opts)),
    });
    const j: any = await r.json();
    if (!r.ok) throw new Error(`build queue: ${r.status} ${j.error || ''}`);
    const id = j.id as string;
    const waitMs = opts.wait_ms ?? 5 * 60_000;
    if (waitMs === 0) return { id, name: opts.name, state: 'building' };
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      const list = await fetch(`${dn.url}/v1/templates`, { headers: { 'Authorization': 'Bearer ' + dn.token } });
      const all: any[] = await list.json();
      const me = all.find((t: any) => t.id === id);
      if (me && (me.state === 'ready' || me.state === 'failed')) {
        return { id, name: opts.name, state: me.state, build_logs: me.buildLogs ?? me.build_logs, content_hash: me.contentHash ?? me.content_hash };
      }
      await new Promise(res => setTimeout(res, 3000));
    }
    return { id, name: opts.name, state: 'building' };
  }
}
