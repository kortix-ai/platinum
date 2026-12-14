// platinum-gitlab-executor: a GitLab Runner custom executor.
//
//   platinum-gitlab-executor [--config FILE] config
//   platinum-gitlab-executor [--config FILE] prepare
//   platinum-gitlab-executor [--config FILE] run <script> <stage>
//   platinum-gitlab-executor [--config FILE] cleanup
//
// See README.md for the config.toml that wires these up.

import { readFileSync, writeFileSync } from 'node:fs';
import { BuildFailure, ConfigError, DRIVER_VERSION, SystemFailure, cleanupStage, configStage, prepareStage, runStage, type Ctx } from './stages.ts';
import type { Env } from './settings.ts';

const USAGE = `usage: platinum-gitlab-executor [--config FILE] (config | prepare | run <script> <stage> | cleanup | version)`;

/** KEY=VALUE lines (# comments, optional quotes, optional `export `). */
export function parseEnvFile(text: string, file: string): Env {
  const out: Env = {};
  for (const [i, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) throw new ConfigError(`${file}:${i + 1}: expected KEY=VALUE`);
    const key = m[1]!;
    // The job's variables arrive as CUSTOM_ENV_*; a config file must not be
    // able to pose as one.
    if (key.startsWith('CUSTOM_ENV_')) throw new ConfigError(`${file}:${i + 1}: ${key} cannot be set here`);
    let v = m[2]!;
    if ((v.startsWith('"') && v.endsWith('"') && v.length >= 2) || (v.startsWith("'") && v.endsWith("'") && v.length >= 2)) v = v.slice(1, -1);
    out[key] = v;
  }
  return out;
}

export async function main(argv: string[], baseEnv: Env, io: { stdout: Ctx['stdout']; stderr: Ctx['stderr'] }, signal?: AbortSignal, fetchFn?: Ctx['fetch']): Promise<number> {
  const args = [...argv];
  let env: Env = { ...baseEnv };
  const buildFail = Number(baseEnv.BUILD_FAILURE_EXIT_CODE ?? '1') || 1;
  const sysFail = Number(baseEnv.SYSTEM_FAILURE_EXIT_CODE ?? '2') || 2;
  const say = (m: string) => io.stderr(`\x1b[31;1m[platinum]\x1b[0m ${m}\n`);

  let stage: string | undefined;
  try {
    while (args[0] === '--config') {
      const file = args[1];
      if (!file) throw new ConfigError('--config needs a file');
      env = { ...env, ...parseEnvFile(readFileSync(file, 'utf8'), file) };
      args.splice(0, 2);
    }
    stage = args.shift();
    const ctx: Ctx = { env, stdout: io.stdout, stderr: io.stderr, signal, ...(fetchFn ? { fetch: fetchFn } : {}) };
    switch (stage) {
      case 'config': return configStage(ctx);
      case 'prepare': return await prepareStage(ctx);
      case 'run': {
        const [script, sub] = args;
        if (!script || !sub) throw new ConfigError(USAGE);
        return await runStage(ctx, script, sub);
      }
      case 'cleanup': return await cleanupStage(ctx);
      case 'version': case '--version': io.stdout(`platinum-gitlab-executor ${DRIVER_VERSION}\n`); return 0;
      default: io.stderr(USAGE + '\n'); return sysFail;
    }
  } catch (e) {
    if (e instanceof BuildFailure) {
      const file = baseEnv.BUILD_EXIT_CODE_FILE;
      if (file && e.exitCode !== null) { try { writeFileSync(file, String(e.exitCode)); } catch { /* optional */ } }
      if (stage !== 'run') say(e.message);   // a script's own failure is already in the log
      return buildFail;
    }
    if (e instanceof ConfigError) { say(e.message); return stage === 'prepare' || stage === 'run' ? buildFail : sysFail; }
    if (e instanceof SystemFailure) { say(e.message); return sysFail; }
    say(`unexpected error: ${(e as Error)?.stack ?? e}`);
    return stage === 'cleanup' ? 0 : sysFail;
  }
}
