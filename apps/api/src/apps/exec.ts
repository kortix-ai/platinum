// POST /v1/apps/:id/exec: one command in the app's live VM.
//
// The guest's exec op takes an argv and nothing else: no working directory, no
// environment (invm-agent runExec). So a cwd or env is carried in the argv, and
// every string the caller sent stays one argv element. None is ever spliced
// into shell text: the only scripts are the constants below, which read their
// operands as "$1" and "$@".

import { envArgv } from '../sandboxEnvExec';

/** What each of stdout and stderr returns at most. */
export const EXEC_OUTPUT_CAP_BYTES = 1024 * 1024;

// By its path: env(1) looks a program up in the PATH it was given, which need not hold sh.
const SH = '/bin/sh';

// `cd` to $1, then run the rest as given. A failed cd ends the command with
// cd's status and message, as a shell would. The rest runs as a plain command,
// not through `exec`: a first word starting with `-` would be an option of
// `exec` in some shells, never of a plain command. An expanded word is never
// re-read as shell text or as an assignment. But a plain command may be a
// builtin, so what these run first is env(1) or a name no builtin has.
const CD_THEN_RUN = 'cd "$1" || exit; shift; "$@"';
const RUN = '"$@"';

/**
 * The argv the guest runs for `cmd` in `cwd` with `env` on top of the VM's own.
 * env is `env -- K=V … cmd…` (envArgv, as sandbox /exec layers its env): the
 * `--` keeps a value starting with `-` from being read as an option. A relative
 * cwd is given a `./` so one starting with `-` is never read as an option of
 * cd either, and CDPATH never applies. The caller has validated the keys;
 * envArgv refuses a bad one.
 *
 * With a cwd and no env, env(1) still starts the program: sh would run its own
 * `test` or `printf` in place of the one on PATH. Only a program whose name
 * holds `=` is started by sh: env(1) would read it as one more variable and run
 * the word after it, and no builtin has such a name.
 */
export function execArgv(cmd: string[], cwd?: string, env: Record<string, string> = {}): string[] {
  const eq = cmd[0]!.includes('=');
  const vars = envArgv(env, []);
  const run = vars.length ? [...vars, ...(eq ? [SH, '-c', RUN, 'pt-app-exec'] : []), ...cmd]
    : cwd !== undefined && !eq ? ['env', '--', ...cmd] : cmd;
  if (cwd === undefined) return run;
  const dir = cwd.startsWith('/') ? cwd : `./${cwd}`;
  return [SH, '-c', CD_THEN_RUN, 'pt-app-exec', dir, ...run];
}

/** `s` held to `max` UTF-8 bytes, never cutting a character in two. */
export function capUtf8(s: string, max = EXEC_OUTPUT_CAP_BYTES): { text: string; cut: boolean } {
  // A JS string takes at most 3 UTF-8 bytes per UTF-16 unit: short ones fit.
  if (s.length * 3 <= max) return { text: s, cut: false };
  const b = Buffer.from(s, 'utf8');
  if (b.length <= max) return { text: s, cut: false };
  let end = max;
  // Back off continuation bytes (10xxxxxx) to the start of the character the cap falls in.
  while (end > 0 && (b[end]! & 0xc0) === 0x80) end--;
  return { text: b.subarray(0, end).toString('utf8'), cut: true };
}
