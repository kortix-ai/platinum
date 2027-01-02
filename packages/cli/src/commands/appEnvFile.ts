// `--env-file .env`: the variables of an app, read from the file a developer has them in. What a line means is what it
// means pasted into the dashboard (apps/web/lib/dotenv.ts), and a value in quotes may also run over several lines (a
// private key). A line that reads as nothing certain is refused, by its number: passed over, the app would start without it.
//
// All of it is secret, except the names given with --plain: one marked by mistake is only hidden, one that is not is shown
// to everybody in the organization. No message repeats a line, or a word of one: it can be a piece of a secret.
import { readFileSync } from 'node:fs';
import { CliError, type Ctx } from '../context';
import { paint } from '../output';
import { note } from '../util';
import { checkSettings, entriesOf, parseEnv, type EnvIn } from './appSettings';
import { readSecretValue } from './secret';

/** What the platform itself puts in an app's VM, over anything the app has there (apps/api/src/apps/platform.ts vmCreateBody). */
const RESERVED = ['PT_APP_CMD', 'PT_APP_AFTER'];
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Where the quote that opens `text` is closed: past an escaped one, in double quotes. -1: nowhere. */
function closing(text: string): number {
  for (let i = 1; i < text.length; i++) {
    if (text[0] === '"' && text[i] === '\\') i++;
    else if (text[i] === text[0]) return i;
  }
  return -1;
}

/** The variables of a .env file's text. `file`: what to call it. */
export function parseEnvFile(text: string, file: string): Record<string, string> {
  const lines = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n'), env: Record<string, string> = {}, seen = new Map<string, number>();
  for (let n = 0; n < lines.length; n++) {
    const line = lines[n]!, at = n + 1, eq = line.indexOf('=');
    const no = (why: string, hint?: string) => new CliError(`${file} line ${at}: ${why}`, hint);
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (eq < 0) throw no('this is not KEY=value', 'a value of several lines goes in quotes; a comment starts with #');
    const name = line.slice(0, eq).trim().replace(/^export\s+/, '');
    if (name === '__proto__' || !NAME.test(name) || name.length > 256) throw no('what is before the = cannot be the name of a variable', 'letters, digits and _, not starting with a digit');
    if (RESERVED.includes(name)) throw no(`${name} is a name the platform uses itself`, 'take the line out: an app cannot set it');
    if (seen.has(name)) throw no(`${name} is there twice, first on line ${seen.get(name)}`, 'keep one of them');
    let value = line.slice(eq + 1).trim();
    if (value[0] === '"' || value[0] === "'") {
      // It may go on: the lines below belong to it as they are.
      if (closing(value) < 0) value = [line.slice(eq + 1).trimStart(), ...lines.slice(n + 1)].join('\n');
      const end = closing(value), double = value[0] === '"', after = value.slice(end + 1).split('\n')[0]!.trim();
      if (end < 0) throw no('its value opens a quote that is never closed');
      if (after && !after.startsWith('#')) throw no('something follows the quote that closes its value', 'a double quote inside double quotes is written \\"');
      value = value.slice(1, end);
      n += value.split('\n').length - 1;
      if (double) value = value.replace(/\\([\\n"])/g, (_, c) => (c === 'n' ? '\n' : c));
    } else {
      value = line.slice(eq + 1).replace(/\s#.*/, '').trimEnd();
      // `A=1 B=2` is two variables to a shell and one to most programs.
      const [, ...words] = value.split(/\s+/);
      if (words.length && words.every((w) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(w))) throw no('there is more than one KEY=value on it', 'give each a line of its own, or put the value in quotes');
      value = value.trimStart();
    }
    if (value.includes('\0')) throw no('its value must not contain NUL');
    if (value.length > 64 * 1024) throw no(`its value is ${value.length} characters; the most is ${64 * 1024}`);
    seen.set(name, at);
    env[name] = value;
  }
  if (!seen.size) throw new CliError(`${file} has no variable in it`);
  return env;
}

/** What --env-file and --plain say: the variables, or none without the file. Read once: it can be a pipe. */
export function envFileOf(args: Record<string, any>): EnvIn {
  const path: string | undefined = args['env-file'], plain = entriesOf(args.plain, 'plain');
  if (path === undefined) {
    if (plain.length) throw new CliError('--plain goes with --env-file', 'it names the variables of the file that are no secrets; one of its own is set with KEY=value');
    return {};
  }
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path)); } catch (e: any) {
    throw e instanceof TypeError && !('syscall' in e) ? new CliError(`${path} is not UTF-8 text`) : new CliError(`--env-file: ${path} cannot be read`, 'it must be a file you may read');
  }
  const read = parseEnvFile(text, path), missing = plain.filter((k) => !Object.hasOwn(read, k));
  if (missing.length) throw new CliError(`--plain: ${missing.join(', ')} ${missing.length > 1 ? 'are' : 'is'} not in ${path}`, 'nothing was set');
  return Object.fromEntries(Object.entries(read).map(([k, value]) => [k, plain.includes(k) ? { value } : { value, secret: true }]));
}

/** Which variables of the file `sent` has, for the person who sent them. Of one that a flag set instead, nothing: the flag's counts. */
export function setFrom(path: string, fromFile: EnvIn, sent: Record<string, unknown>): string {
  const names = Object.keys(fromFile).filter((k) => sent[k] === fromFile[k]), plain = names.filter((k) => !fromFile[k]!.secret), secret = names.filter((k) => fromFile[k]!.secret);
  return `from ${path}: ${[secret.length ? `${secret.join(', ')} (secret)` : '', plain.length ? `${plain.join(', ')} (plain)` : ''].filter(Boolean).join('; ') || 'nothing, a flag sets each of them'}`;
}
/** Which variables --env-file set. Names only. */
export function saySet(ctx: Ctx, args: Record<string, any>, fromFile: EnvIn, sent: unknown): void {
  if (args['env-file'] !== undefined) note(ctx, paint.green('✓') + ` set ${setFrom(args['env-file'], fromFile, (sent ?? {}) as EnvIn)}`);
}

export const ENV_FILE_ARGS = {
  'env-file': { type: 'string', description: 'A .env file: every variable in it is set, each as a secret. A flag that sets the same one wins' },
  plain: { type: 'string', repeatable: true, description: 'The variables of --env-file that are no secrets, "K,K2": their values can be read again. Repeatable' },
} as const;
/** How the variables of an app, and those that a project shares, are edited. */
export const ENV_ARGS = {
  set: { type: 'string', repeatable: true, description: '"K=V,K2=V2". Repeatable' },
  secret: { type: 'string', repeatable: true, description: 'A secret (never shown again): KEY asks for its value, or reads it from a pipe. Or "K=V,K2=V2". Repeatable' },
  unset: { type: 'string', repeatable: true, description: '"K,K2". Repeatable' },
  ...ENV_FILE_ARGS,
} as const;
/** What those flags change, as the API's edit of a map of variables; null: nothing. `command` is how to pipe a secret to it. */
export async function envEdit(ctx: Ctx, args: Record<string, any>, command: string): Promise<{ env: Record<string, EnvIn[string] | null>; fromFile: EnvIn } | null> {
  // Read before the API is asked: what is mistyped changes nothing.
  const secrets: string[] = args.secret ?? [], toRead = entriesOf(secrets.filter((s) => !s.includes('=')), 'secret');
  const set = parseEnv(args.set, 'set'), secret = parseEnv(secrets.filter((s) => s.includes('=')), 'secret', true);
  const fromFile = envFileOf(args), gone = Object.fromEntries(entriesOf(args.unset, 'unset').map((k) => [k, null]));
  if (toRead.length > 1) throw new CliError('--secret: only one value can be read at a time', 'run the command once for each KEY');
  for (const key of toRead) {
    checkSettings({ runtime_env: parseEnv(`${key}=`, 'secret') });   // its name, before its value is asked for
    if ([set, secret, gone].some((named) => Object.hasOwn(named, key))) throw new CliError('--secret: the variable to read a value for is named twice', 'name it once');
    secret[key] = { value: await readSecretValue(ctx, command), secret: true };
    checkSettings({ runtime_env: secret });
  }
  return args.set || args.secret || args.unset || args['env-file'] ? { env: { ...fromFile, ...set, ...secret, ...gone }, fromFile } : null;
}
