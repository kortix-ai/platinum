// The `pt browser` commands whose line is read strictly (../flags.ts), as `pt app` is: a flag they do not declare, or a
// word too many, is refused before anything is sent. The others go through citty (main.ts).
import type { CommandDef } from 'citty';
import { listing, readCommand, readStrict, type FlagDefs, type Typed } from '../flags';
import { CliError } from '../context';
import { GLOBAL_ARGS } from '../util';
import { browserCommand } from './browser';
import { browserCredentialCommand } from './browserCredential';
import { browserEventsCommand } from './browserEvents';
import { browserExtensionCommand } from './browserExtension';
import { refuseTypedSecret } from './browserTypedSecret';

const STRICT: Record<string, CommandDef<any>> = { extension: browserExtensionCommand, credential: browserCredentialCommand };

/** These in the list of `pt browser`'s commands (../flags.ts). */
export const strictListings = Object.fromEntries(Object.entries(STRICT).map(([name, cmd]) => [name, listing(`browser ${name}`, cmd)]));

/** Every flag of `pt browser`, by name. */
const flagsUnder = (cmd: CommandDef<any>): string[] => [...Object.keys(cmd.args ?? {}), ...Object.values((cmd.subCommands ?? {}) as Record<string, CommandDef<any>>).flatMap(flagsUnder)];

/** The command a line names, ready to run; null when it is not one of these. */
export function readBrowser(words: string[], others: string[]): Typed | null {
  const top = { meta: browserCommand.meta, subCommands: STRICT }, dd = words.indexOf('--'), line = dd < 0 ? words : words.slice(0, dd);
  // Asked for usage, the reader says which command a line names and leaves its flags unread.
  const named = (n: number, of: CommandDef<any>) => readCommand([...line.slice(0, n), '--help'], 'browser', of, others, GLOBAL_ARGS);
  if (!named(line.length, { meta: browserCommand.meta })) return null;
  refuseTypedSecret(line, new Set([browserCommand, browserEventsCommand, top].flatMap(flagsUnder)), (n) => {
    const at = named(n, top);
    return at?.path[2] === 'credential' && at.path.length === 4 ? at.cmd.args as FlagDefs : null;
  });
  if (!words.some((w) => Object.hasOwn(STRICT, w))) return null;
  const t = readStrict(words, 'browser', top, others);
  // A word after a flag that is not known can be that flag's value, and not a command: it is not repeated.
  if (t?.badToken !== undefined && line.slice(line.indexOf('browser') + 1, line.indexOf(t.badToken)).some((w) => w.startsWith('-'))) {
    throw new CliError('a flag is in the wrong place', 'flags go after the command: pt browser COMMAND …');
  }
  return t && t.path.length > 2 ? t : null;
}
