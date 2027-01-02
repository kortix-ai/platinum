// `--env-file .env`: the variables of an app, read from the file a developer has them in. What a line means is what it
// means pasted into the dashboard (apps/web/lib/dotenv.ts), and a value in quotes may also run over several lines (a
// private key). A line that reads as nothing certain is refused, by its number: passed over, the app would start without it.
//
// All of it is secret, except the names given with --plain: one marked by mistake is only hidden, one that is not is shown
// to everybody in the organization. No message repeats a line, or a word of one: it can be a piece of a secret.
import { readFileSync } from 'node:fs';
import { CliError } from '../context';
import { entriesOf, type EnvIn } from './appSettings';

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
