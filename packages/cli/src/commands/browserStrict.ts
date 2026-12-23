// The `pt browser` commands whose line is read strictly (../flags.ts), as `pt app` is: a flag they do not declare, or a
// word too many, is refused before anything is sent. The others go through citty (main.ts).
import type { CommandDef } from 'citty';
import { listing, readCommand, readStrict, type FlagDefs, type Typed } from '../flags';
import { GLOBAL_ARGS } from '../util';
import { browserCommand, create } from './browser';
import { browserCredentialCommand, refuseTypedSecret } from './browserCredential';
import { browserExtensionCommand } from './browserExtension';

const STRICT: Record<string, CommandDef<any>> = { create, extension: browserExtensionCommand, credential: browserCredentialCommand };

/** These in the list of `pt browser`'s commands (../flags.ts). */
export const strictListings = Object.fromEntries(Object.entries(STRICT).map(([name, cmd]) => [name, listing(`browser ${name}`, cmd)]));

/** The command a line names, ready to run; null when it is not one of these. */
export function readBrowser(words: string[], others: string[]): Typed | null {
  if (!words.some((w) => Object.hasOwn(STRICT, w))) return null;
  const top = { meta: browserCommand.meta, subCommands: STRICT }, dd = words.indexOf('--'), line = dd < 0 ? words : words.slice(0, dd);
  // Which command it is, without reading its flags (as for its usage): only a credential's are looked at for a secret.
  const named = readCommand([...line, '--help'], 'browser', top, others, GLOBAL_ARGS);
  if (named?.path[2] === 'credential') {
    refuseTypedSecret(line, Object.entries({ ...GLOBAL_ARGS, ...(named.cmd.args ?? {}) } as FlagDefs).flatMap(([k, d]) => [k, ...[d.alias ?? []].flat()]));
  }
  const t = readStrict(words, 'browser', top, others);
  return t && t.path.length > 2 ? t : null;
}
