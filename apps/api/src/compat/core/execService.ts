// Vendor-neutral command / code execution + a shell-quoting helper.
//
// Maps onto the native /:id/exec and /:id/run-code endpoints (which inject the
// sandbox's env and run over vsock in the guest). Streaming / background /
// sessions are a separate platform gap handled in P3 (core/stream.ts); these are
// the synchronous foreground paths every vendor needs first.

import { internalRequest } from './dispatch';
import { CompatError, resolveFullId } from './sandboxService';
import type { AuthCtx, NeutralExecResult } from './types';

// Single-quote a string for safe interpolation into `sh -c`. Mirrors the
// shellq() the native route uses so behavior is identical.
export function shellq(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

function unwrapExec(res: { status: number; body: any }): NeutralExecResult {
  if (res.status >= 400) {
    const msg = res.body?.error ?? res.body?.message ?? `exec failed (${res.status})`;
    throw new CompatError(res.status, String(msg), res.body?.code);
  }
  const r = res.body?.result ?? res.body ?? {};
  return {
    stdout: r.stdout ?? '',
    stderr: r.stderr ?? '',
    exitCode: r.exit_code ?? r.exitCode ?? 0,
    error: r.error,
    durationMs: r.duration_ms ?? r.durationMs,
  };
}

// Run a command. `cmd` may be argv or a shell string; opts allow cwd/env that
// vendors pass (executeCommand(command, cwd, env), commands.run(cmd, {cwd,envs})).
export async function exec(
  auth: AuthCtx, id: string,
  cmd: string | string[],
  opts?: { cwd?: string; env?: Record<string, string>; timeoutMs?: number },
): Promise<NeutralExecResult> {
  const full = await resolveFullId(auth, id);
  // Compose a shell line so cwd + env prefixes apply uniformly whether the
  // caller gave argv or a string. `env --` guards against a value that looks
  // like a flag.
  const base = Array.isArray(cmd) ? cmd.map(shellq).join(' ') : cmd;
  const parts: string[] = [];
  if (opts?.cwd) parts.push(`cd ${shellq(opts.cwd)}`);
  let run = base;
  if (opts?.env && Object.keys(opts.env).length) {
    const kv = Object.entries(opts.env).map(([k, v]) => `${k}=${shellq(v)}`).join(' ');
    run = `env ${kv} sh -c ${shellq(base)}`;
  }
  parts.push(run);
  const line = parts.join(' && ');
  const res = await internalRequest(auth, 'POST', `/${full}/exec`, { cmd: ['sh', '-c', line], timeout_ms: opts?.timeoutMs ?? 30_000 });
  return unwrapExec(res);
}

// Run a code snippet in a language runtime (python/node/bash). Maps to the
// native /run-code primitive.
export async function runCode(
  auth: AuthCtx, id: string, code: string,
  opts?: { lang?: string; timeoutMs?: number },
): Promise<NeutralExecResult> {
  const full = await resolveFullId(auth, id);
  const res = await internalRequest(auth, 'POST', `/${full}/run-code`, { code, lang: opts?.lang, timeout_ms: opts?.timeoutMs ?? 30_000 });
  return unwrapExec(res);
}
