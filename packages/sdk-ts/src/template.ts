// Declarative template builder.
//
//   import { Template, Platinum } from "@platinum-dev/sdk";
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
import { PlatinumError, PlatinumTimeoutError, errorFromResponse } from './errors.js';

export type BuildStep =
  | { op: 'env';      key: string; value: string }
  | { op: 'workdir';  path: string }
  | { op: 'user';     user: string }
  | { op: 'run';      cmd: string }
  | { op: 'pip';      packages: string[] }
  | { op: 'npm';      packages: string[] }
  | { op: 'apt';      packages: string[] }
  | { op: 'kernel_modules'; profile: 'container' }
  | { op: 'copy';     content_b64: string; dst: string; mode?: string };

export interface BuildOpts {
  name: string;
  version?: string;
  default_cpu?: number;
  default_ram_mb?: number;
  default_disk_gb?: number;
  size_mb?: number;
  /** Polls the template list until state != "building" — set 0 to fire-and-forget
   *  (returns immediately with state:'building'). A non-zero wait that expires
   *  throws PlatinumTimeoutError (the build keeps running server-side; poll
   *  `templates.get(id)` to pick it up). */
  wait_ms?: number;
}

/** When a stateful template's builder is ready to capture. With neither
 *  `cmd` nor `http`, the capture happens as soon as the builder boots. */
export interface CaptureCondition {
  /** Capture once this command exits 0 inside the builder. */
  cmd?: string;
  /** Capture once `GET http://localhost:<port><path>` inside the builder returns 2xx. */
  http?: { port: number; path: string; timeoutSec?: number };
  /** Seconds to wait for `cmd` (default 180, at most 1800). */
  timeoutSec?: number;
}

export interface BuildResult {
  id: string;
  name: string;
  state: 'building' | 'ready' | 'failed';
  build_logs?: string;
  content_hash?: string;
}

/** Anything that looks like a Platinum client. A real `Platinum` instance is
 *  preferred (its request() is used directly, so timeouts, error typing and
 *  fetch injection all apply); a bare `{ url|apiUrl, token }` literal works too. */
interface PlatinumLike {
  apiUrl?: string;
  url?: string;
  token: string;
  request?<T = unknown>(method: string, path: string, body?: unknown, opts?: { timeoutMs?: number }): Promise<T>;
}

/** Drop undefined/null values so unset optionals are ABSENT on the wire — the
 *  API validates optional fields with schemas that reject explicit null. */
function compact(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) if (v !== undefined && v !== null) out[k] = v;
  return out;
}

export class Template {
  private base: string;
  private steps: BuildStep[] = [];
  private _entrypoint?: string;
  private _readyCmd?: string;
  private _capture?: { when?: CaptureCondition; env?: Record<string, string> };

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
  /** Include the guest kernel's complete module tree so dockerd or Podman can
   * run inside sandboxes built from this template. */
  containerRuntime(): this { this.steps.push({ op: 'kernel_modules', profile: 'container' }); return this; }
  /** Inline copy. For small files only (<256 KiB). Pass a path to read it from disk. */
  copy(src: string | Uint8Array, dst: string, mode?: string): this {
    const raw: Uint8Array = typeof src === 'string' ? readFileSync(src) : src;
    if (raw.length > 256 * 1024) throw new PlatinumError(0, undefined, 'copy(): file too large for inline (>256 KiB). Use a separate file PUT after build.', 'copy_too_large');
    this.steps.push({ op: 'copy', content_b64: Buffer.from(raw).toString('base64'), dst, mode });
    return this;
  }
  entrypoint(cmd: string): this { this._entrypoint = cmd; return this; }
  /** Probe that runs inside the guest after entrypoint launches. Sandbox reports
   *  ready only when this exits 0. */
  readyCmd(cmd: string): this   { this._readyCmd  = cmd; return this; }
  /** Capture the running builder, memory included, once `when` passes.
   *  Sandboxes created from the template then start from that capture with
   *  its processes already running. `env` is set in the builder only, and
   *  every sandbox inherits it through the capture. Needs `build()`: an inline
   *  `image` at sandbox create cannot be captured. */
  stateful(when?: CaptureCondition, env?: Record<string, string>): this {
    this._capture = { when, env };
    return this;
  }

  // ── build ───────────────────────────────────────────────────────────────
  toSpec(opts: BuildOpts): Record<string, unknown> {
    return compact({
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
      capture: this._capture ? 'stateful' : undefined,
      capture_condition: this._capture?.when,
      capture_env: this._capture?.env,
    });
  }

  /**
   * Inline-image shape for `POST /v1/sandboxes`. Skips the explicit `name`/
   * `version` — Platinum derives a deterministic `inline-<hash>` template
   * name from the hashed spec, so identical specs from any caller dedupe to
   * one row. Pass this directly via `sandboxes.create({ image: tpl, ... })`.
   */
  toImageSpec(opts?: { default_cpu?: number; default_ram_mb?: number; default_disk_gb?: number; size_mb?: number }): Record<string, unknown> {
    if (this._capture) {
      throw new PlatinumError(0, undefined, 'stateful(): an inline image cannot be captured. Build a named template with build() and create from its name.', 'stateful_needs_build');
    }
    return compact({
      base_image: this.base,
      steps: this.steps,
      entrypoint: this._entrypoint,
      ready_cmd: this._readyCmd,
      default_cpu: opts?.default_cpu,
      default_ram_mb: opts?.default_ram_mb,
      default_disk_gb: opts?.default_disk_gb,
      size_mb: opts?.size_mb,
    });
  }

  async build(dn: PlatinumLike, opts: BuildOpts): Promise<BuildResult> {
    // Prefer the client's own request(): typed errors, timeout handling and
    // fetch injection all apply. The raw-fetch fallback exists only for bare
    // { url, token } literals.
    const req = typeof dn.request === 'function'
      ? <T,>(method: string, path: string, body?: unknown) => dn.request!<T>(method, path, body)
      : async <T,>(method: string, path: string, body?: unknown): Promise<T> => {
          const base = (dn.apiUrl ?? dn.url ?? '').replace(/\/+$/, '');
          if (!base) throw new PlatinumError(0, undefined, 'Template.build: client has neither request() nor apiUrl/url', 'bad_client');
          const r = await fetch(`${base}${path}`, {
            method,
            headers: { 'Authorization': 'Bearer ' + dn.token, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
            body: body !== undefined ? JSON.stringify(body) : undefined,
          });
          const text = await r.text();
          let parsed: unknown; try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
          if (!r.ok) throw errorFromResponse(method, path, r.status, parsed);
          return parsed as T;
        };

    const queued = await req<{ id: string }>('POST', '/v1/templates/from-spec', this.toSpec(opts));
    const id = queued.id;
    const waitMs = opts.wait_ms ?? 5 * 60_000;
    if (waitMs === 0) return { id, name: opts.name, state: 'building' };
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      // Poll the by-id row directly — it already carries buildLogs/contentHash,
      // so there's no second detail fetch. A transient 404 (the freshly-queued
      // row isn't visible to this reader yet) just means "keep polling" until
      // the deadline; any other error propagates.
      let me: Record<string, unknown> | undefined;
      try {
        me = await req<Record<string, unknown>>('GET', `/v1/templates/${id}`);
      } catch (e) {
        if (!(e instanceof PlatinumError && e.status === 404)) throw e;
        me = undefined;
      }
      const state = me?.state as string | undefined;
      if (me && (state === 'ready' || state === 'failed')) {
        return {
          id, name: opts.name, state,
          build_logs: (me.buildLogs ?? me.build_logs ?? undefined) as string | undefined,
          content_hash: (me.contentHash ?? me.content_hash ?? undefined) as string | undefined,
        };
      }
      await new Promise(res => setTimeout(res, Math.max(0, Math.min(3000, deadline - Date.now()))));
    }
    // Timing out is an error, not a result — silently returning 'building' was
    // indistinguishable from a real in-progress answer. The build itself keeps
    // running server-side; poll templates.get(id) to pick it up.
    throw new PlatinumTimeoutError({ id, name: opts.name, state: 'building' },
      `Template.build: template ${id} still building after ${waitMs}ms (build continues server-side; poll templates.get('${id}'))`);
  }
}
