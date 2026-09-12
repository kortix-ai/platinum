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
  // /run-code answers flat; /exec answers { result, error }. On /exec's queued
  // fallback `result` is null when the command failed, so the envelope itself is
  // where the message lives — read `error` from either level.
  const envelope = res.body ?? {};
  const r = envelope.result ?? envelope;
  const error = r.error ?? envelope.error;
  return {
    stdout: r.stdout ?? '',
    stderr: r.stderr ?? '',
    // A failure that carries no explicit code must not read as success — the
    // same `ok ? 0 : 1` rule the native /run-code handler applies.
    exitCode: r.exit_code ?? r.exitCode ?? ((error || r.ok === false) ? 1 : 0),
    error,
    durationMs: r.duration_ms ?? r.durationMs,
  };
}

// Same key rule the native /exec and /run-code handlers apply: any other shape
// is silently dropped or misparsed by env(1), so reject rather than guess.
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

// `K=V` pairs for an `env --` prefix, validated so neither a key nor a value can
// turn into something other than an assignment.
function envAssignments(env: Record<string, string>, quote: (v: string) => string): string[] {
  return Object.entries(env).map(([k, v]) => {
    if (!ENV_KEY_RE.test(k)) throw new CompatError(400, `invalid env var key: ${k}`, 'invalid_request');
    if (typeof v !== 'string') throw new CompatError(400, `invalid env var value for ${k}: expected a string`, 'invalid_request');
    return `${k}=${quote(v)}`;
  });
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
    // The key is validated (never shell metacharacters) and the value is quoted;
    // `--` is the end-of-options sentinel the comment above has always claimed.
    run = `env -- ${envAssignments(opts.env, shellq).join(' ')} sh -c ${shellq(base)}`;
  }
  parts.push(run);
  const line = parts.join(' && ');
  const res = await internalRequest(auth, 'POST', `/${full}/exec`, { cmd: ['sh', '-c', line], timeout_ms: opts?.timeoutMs ?? 30_000 });
  return unwrapExec(res);
}

// The languages the native /run-code handler accepts. Its zod enum rejects
// anything else BEFORE the interpreter mapping, so the mapping below must be
// gated by the same set — otherwise an unrecognized value (`javascript`,
// `python3`, `Python`) falls through to bash and runs the payload under the
// wrong interpreter.
const LANGS = new Set(['python', 'bash', 'node', 'sh']);
const MAX_CODE_BYTES = 1024 * 1024;   // native /run-code's inline cap

// The client's own CodeLanguage enum is python | javascript | typescript, which
// overlaps the native set on exactly one value. `javascript` names the same
// runtime native calls `node`, so it maps cleanly; without this a plain
// codeRun() on a JS sandbox was a 400 for a language the client offers by name.
const VENDOR_LANG: Record<string, string> = { javascript: 'node' };

// TypeScript is NOT mapped onto node: node cannot execute TS, and quietly
// running it as JavaScript would fail on the first type annotation with a
// syntax error blamed on the caller's code. There is no TS-capable runtime in
// the native run-code set, so this refuses with a reason instead.
const UNRUNNABLE_LANGS = new Set(['typescript']);

// Vendor spelling → native spelling. Unknown values pass through unchanged so
// the caller still gets the native handler's own rejection for them.
export function toNativeLang(lang: string): string {
  return VENDOR_LANG[lang] ?? lang;
}

// The sandbox's configured default language, used when the caller doesn't name
// one. Native /run-code reads this off the row itself; the argv/env path below
// composes its own invocation, so it has to ask.
async function sandboxLanguage(auth: AuthCtx, full: string): Promise<string | undefined> {
  const res = await internalRequest<any>(auth, 'GET', `/${full}`);
  const raw = res.status < 400 ? res.body?.language : undefined;
  // Translated before the membership test: a sandbox created with the client's
  // `javascript` stores that spelling on the row, and checking it against the
  // native set unmapped silently dropped the sandbox's own default.
  const lang = typeof raw === 'string' ? toNativeLang(raw) : undefined;
  return lang && LANGS.has(lang) ? lang : undefined;
}

// Run a code snippet in a language runtime (python/node/bash). Maps to the
// native /run-code primitive.
//
// Vendors also pass per-call argv and env, which /run-code has no wire fields
// for (its body is code/lang/timeout only — extra keys would be stripped by the
// zod schema and silently ignored). So that case is composed here and sent
// through /exec as a direct argv vector: no shell is involved, so nothing in
// `code`, argv or an env value can be reinterpreted as syntax. The interpreter
// mapping and the input rules mirror the native /run-code handler's, so the two
// paths accept and reject exactly the same calls.
export async function runCode(
  auth: AuthCtx, id: string, code: string,
  opts?: { lang?: string; argv?: string[]; env?: Record<string, string>; timeoutMs?: number },
): Promise<NeutralExecResult> {
  const timeoutMs = opts?.timeoutMs ?? 30_000;

  if (typeof code !== 'string' || !code.length) throw new CompatError(400, 'code is required', 'invalid_request');
  if (code.length > MAX_CODE_BYTES) throw new CompatError(400, 'code too large; max 1 MiB', 'invalid_request');
  const requested = opts?.lang == null ? undefined : toNativeLang(opts.lang);
  if (requested != null && UNRUNNABLE_LANGS.has(requested)) {
    throw new CompatError(
      501,
      `${opts!.lang} has no runtime in this sandbox: run-code executes python, javascript/node, bash or sh. ` +
      'Compile to JavaScript first, or exec a TypeScript runner the image provides.',
      'unsupported_feature',
    );
  }
  if (requested != null && !LANGS.has(requested)) {
    throw new CompatError(400, `unsupported language: ${opts!.lang} (expected python, javascript, bash or sh)`, 'invalid_request');
  }
  const argv = opts?.argv ?? [];
  if (!Array.isArray(argv) || argv.some((a) => typeof a !== 'string')) {
    throw new CompatError(400, 'argv must be an array of strings', 'invalid_request');
  }
  // An empty array is the "no env" spelling some clients send, so only a
  // populated non-object is a client error.
  const env = opts?.env ?? {};
  if (typeof env !== 'object' || (Array.isArray(env) && env.length > 0)) {
    throw new CompatError(400, 'env must be an object of string values', 'invalid_request');
  }
  const envKeys = Object.keys(env);

  const full = await resolveFullId(auth, id);
  if (!argv.length && !envKeys.length) {
    // `requested`, not opts.lang: native's zod enum has never heard of the
    // client's `javascript` and would reject the call outright.
    const res = await internalRequest(auth, 'POST', `/${full}/run-code`, { code, lang: requested, timeout_ms: timeoutMs });
    return unwrapExec(res);
  }

  // No shell on this path, so the values need no quoting — but `--` still keeps
  // a value that looks like a flag positional.
  const prefix = envKeys.length ? ['env', '--', ...envAssignments(env, (v) => v)] : [];
  const lang = requested ?? (await sandboxLanguage(auth, full)) ?? 'python';
  // `bash -c CODE ARG0 ARG1 …` binds ARG0 to $0, so the interpreter name is
  // inserted to land the caller's first argument on $1. python3 -c / node -e
  // need no such placeholder.
  const cmd = lang === 'python' ? [...prefix, 'python3', '-c', code, ...argv]
            : lang === 'node'   ? [...prefix, 'node', '-e', code, ...argv]
            :                     [...prefix, 'bash', '-c', code, 'bash', ...argv];
  const res = await internalRequest(auth, 'POST', `/${full}/exec`, { cmd, timeout_ms: timeoutMs });
  return unwrapExec(res);
}
