// platinum.toml: an app's settings, beside its code and in its version control. `pt app deploy <folder>` reads it as
// the flags it stands for, so a setting is checked, compared and sent one way wherever it was written (appSettings.ts).
//
//   name = "shop"              the app; its name on the first deploy
//   port = 3000                not needed with access = "none"
//   extra_port = "admin=9000"  another port it answers on, at an address of its own: name=port
//   health_path = "/healthz"   or "none": well while its program runs
//   health_cmd = "pg_isready -q"    asked in place of the health path
//   cpu = 2
//   ram = 1024                 MB
//   replicas = 2               how many VMs run it, each of that size
//   region = "eu"
//   dockerfile = "Dockerfile"
//   start_cmd = "node worker.js"     in place of the image's own command; both are run with sh -c
//   release_cmd = "npm run migrate"  runs once a release, before it goes live
//   volumes = ["uploads:/data", "assets:/srv/assets:ro"]    all of the app's; [] for none
//   sleep = 15                 idle minutes before it sleeps; 0: always on
//   access = "password"        "token", "public", or "none" for no address. The password itself is never here
//
//   [env]
//   LOG_LEVEL = "info"
//
//   [[cron]]                   a command on a schedule; as many as the app may have (appCron.ts)
//   name = "nightly"
//   schedule = "30 3 * * *"
//   command = "node clean.js"  run with sh -c
//   timezone = "Europe/Paris"  UTC when left out
//   timeout = 600              seconds; 300 when left out
//
// What it does not say is left as it is. Secrets are refused: the file is committed. No message repeats a value.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse, TomlError } from 'smol-toml';
import { CliError } from '../context';
import type { CronSpec } from './appCron';
import { appVolumes, isAccess } from './appSettings';

export const APP_FILE = 'platinum.toml';
/** A key of the file: the flag of `pt app deploy` it stands for, and the type its value has. */
const KEYS: Record<string, { flag: string; type: 'string' | 'number' | 'list' }> = {
  name: { flag: 'app', type: 'string' }, port: { flag: 'port', type: 'number' }, extra_port: { flag: 'extra-port', type: 'string' }, health_path: { flag: 'health-path', type: 'string' }, health_cmd: { flag: 'health-cmd', type: 'string' },
  cpu: { flag: 'cpu', type: 'number' }, ram: { flag: 'ram', type: 'number' }, replicas: { flag: 'replicas', type: 'number' }, region: { flag: 'region', type: 'string' }, dockerfile: { flag: 'dockerfile', type: 'string' },
  start_cmd: { flag: 'start-cmd', type: 'string' }, release_cmd: { flag: 'release-cmd', type: 'string' },
  volumes: { flag: 'volume', type: 'list' }, sleep: { flag: 'sleep-after', type: 'number' }, access: { flag: 'access', type: 'string' },
};
const CRON_KEYS: Record<string, 'string' | 'number'> = { name: 'string', schedule: 'string', command: 'string', timezone: 'string', timeout: 'number' };
const TYPES = { string: 'must be text, in quotes', number: 'must be a whole number, without quotes', list: 'must be a list of texts, like ["uploads:/data"]' };
const typeOf = (v: unknown) => (Array.isArray(v) && v.every((x) => typeof x === 'string') ? 'list' : typeof v);

export type AppFile = {
  /** The settings as the flags they stand for. */
  args: Record<string, string | string[]>;
  env: Record<string, string>;
  crons: CronSpec[];
  /** `platinum.toml line 3: `, for a flag's name, a variable (`env`, its name) or `cron`, when the file sets it; '' for one it does not. */
  at: (...path: string[]) => string;
};

/** Names that hold credentials. `MAX_TOKENS` does not, nor a key that says it is public. */
function looksSecret(name: string): boolean {
  const words = `_${name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase()}_`;
  return !/_(PUBLIC|PUBLISHABLE)_/.test(words)
    && /_(SECRETS?|PASSWORD|PASSWD|PWD|PASSPHRASE|CREDENTIALS?|TOKEN|KEY|APIKEY)_$|_SECRET_|_(API|ACCESS|PRIVATE)_KEY_/.test(words);
}
/** `postgres://user:password@host`. */
const hasPassword = (value: string) => /^[a-z][a-z0-9+.-]*:\/\/[^/?#\s:@]*:[^/?#\s@]+@/i.test(value);

/** The line `path` is set on. The parser does not say, so it is asked how far the file must be read to have it. */
function lineOf(text: string, path: string[]): number {
  const lines = text.split('\n');
  let read = 0;
  for (let n = 1; n <= lines.length; n++) {
    let at: any;
    try { at = parse(lines.slice(0, n).join('\n')); } catch { continue; }   // in the middle of a value
    if (path.every((k) => at !== null && typeof at === 'object' && Object.hasOwn(at, k) && ((at = at[k]), true))) return read + 1;
    read = n;
  }
  return read;
}

/** The settings of the folder's platinum.toml; none when it has none. */
export function readAppFile(dir: string): AppFile {
  const file = join(dir, APP_FILE), args: AppFile['args'] = {}, env: AppFile['env'] = {}, crons: CronSpec[] = [];
  if (!existsSync(file)) return { args, env, crons, at: () => '' };
  let bytes: Buffer, text: string, all: Record<string, unknown>;
  try { bytes = readFileSync(file); } catch { throw new CliError(`${APP_FILE} cannot be read`, 'it must be a file you may read'); }
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { throw new CliError(`${APP_FILE} is not UTF-8 text`); }
  const where = (path: string[]) => `${APP_FILE} line ${lineOf(text, path)}: `;
  try { all = parse(text); } catch (e) {
    if (!(e instanceof TomlError)) throw new CliError(`${APP_FILE} is not valid TOML`);
    // The parser's own message goes on with the lines around it, values and all.
    const [why] = e.message.replace('Invalid TOML document: ', '').split('\n');
    const twice = why!.includes('already defined') && /^\s*(?:\[+\s*)?["']?([\w.-]+)/.exec(text.split(/\r?\n/)[e.line - 1] ?? '')?.[1];
    throw twice ? new CliError(`${APP_FILE} line ${e.line}: "${twice}" is there twice`, 'keep one of them') : new CliError(`${APP_FILE} line ${e.line}: not valid TOML`, why);
  }

  const secret = (path: string[], what: string) => new CliError(`${where(path)}${what}`,
    'the file is committed with the code. Set a secret on the app: `pt app env APP_ID --secret KEY`, which asks for the value, or --secret on its first deploy. A variable that only looks like one goes with `pt app env APP_ID --set`');
  for (const [key, value] of Object.entries(all)) {
    if (key === 'env') {
      if (value === null || typeof value !== 'object' || Array.isArray(value) || value instanceof Date) throw new CliError(`${where([key])}env must be a table: [env]`);
      for (const [name, v] of Object.entries(value)) {
        const path = [key, name];
        if (typeof v !== 'string') throw new CliError(`${where(path)}${name} in [env] ${TYPES.string}`);
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || name === '__proto__') throw new CliError(`${where(path)}${JSON.stringify(name)} in [env] is not a variable name`, 'letters, digits and _, not starting with a digit');
        if (v.includes('\0')) throw new CliError(`${where(path)}${name} in [env] must not contain NUL`);
        if (looksSecret(name)) throw secret(path, `${name} looks like a secret`);
        if (hasPassword(v)) throw secret(path, `${name} has a password in its URL`);
        env[name] = v;
      }
      continue;
    }
    if (key === 'cron') {
      if (!Array.isArray(value) || value.some((v) => v === null || typeof v !== 'object' || Array.isArray(v) || v instanceof Date)) throw new CliError(`${where([key])}each cron job is a table of its own: [[cron]]`);
      for (const [i, job] of (value as Record<string, unknown>[]).entries()) {
        const at = (...k: string[]) => where([key, String(i), ...k]);
        for (const [k, v] of Object.entries(job)) {
          const type = Object.hasOwn(CRON_KEYS, k) ? CRON_KEYS[k]! : null;
          if (!type) throw new CliError(`${at(k)}unknown key ${JSON.stringify(k)} in [[cron]]`, `it takes ${Object.keys(CRON_KEYS).join(', ')}`);
          if (typeof v !== type) throw new CliError(`${at(k)}${k} in [[cron]] ${TYPES[type]}`);
        }
        const { name, schedule, command, timezone, timeout } = job as { name?: string; schedule?: string; command?: string; timezone?: string; timeout?: number };
        if (!name || !schedule || !command) throw new CliError(`${at()}a [[cron]] needs a name, a schedule and a command`);
        // `postgres://user:$DB_PASSWORD@host` names one, and holds none.
        if (command.split(/[\s"'=]+/).some((w) => hasPassword(w) && !w.includes('$'))) throw secret([key, String(i), 'command'], 'the command has a password in its URL');
        if (crons.some((c) => c.name === name)) throw new CliError(`${at('name')}two cron jobs have the same name`);
        crons.push({ name, schedule, command: ['sh', '-c', command], ...(timezone === undefined ? {} : { timezone }), ...(timeout === undefined ? {} : { timeout_s: timeout }) });
      }
      continue;
    }
    const known = Object.hasOwn(KEYS, key) ? KEYS[key]! : null;
    if (!known) {
      if (/^secrets?$/i.test(key) || looksSecret(key)) throw secret([key], `${JSON.stringify(key)}: secrets do not go in this file`);
      throw new CliError(`${where([key])}unknown key ${JSON.stringify(key)}`, `it takes ${Object.keys(KEYS).join(', ')}, variables under [env], and cron jobs under [[cron]]`);
    }
    if (typeOf(value) !== known.type) throw new CliError(`${where([key])}${key} ${TYPES[known.type]}`);
    if (value === '') throw new CliError(`${where([key])}${key} is empty`, 'leave the key out instead');
    // `postgres://user:$DB_PASSWORD@host` names one, and holds none.
    if (key.endsWith('_cmd') && (value as string).split(/[\s"'=]+/).some((w) => hasPassword(w) && !w.includes('$'))) throw secret([key], `${key} has a password in a URL`);
    if (key === 'access' && !isAccess(value)) throw new CliError(`${where([key])}access is public, password, token or none`, 'the password or token itself never goes in this file: set PT_APP_ACCESS_SECRET, or type it when the deploy asks');
    if (Array.isArray(value)) {
      try { appVolumes(value); } catch (e: any) { throw new CliError(where([key]) + e.message, e.hint); }
      args[known.flag] = value;
    } else args[known.flag] = String(value);
  }
  const keyOf = (flag: string) => Object.keys(KEYS).find((k) => KEYS[k]!.flag === flag);
  return { args, env, crons, at: (first, ...rest) => {
    const path = first === 'env' || first === 'cron' ? [first, ...rest] : [keyOf(first!) ?? ''];
    return path[0] && Object.hasOwn(all, path[0]) && (path.length < 2 || Object.hasOwn(env, path[1]!)) ? where(path) : '';
  } };
}
