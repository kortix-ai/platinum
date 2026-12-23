// The `pt browser` commands whose line is read strictly (../flags.ts), as `pt app` is: a flag they do not declare, or a
// word too many, is refused before anything is sent. The others go through citty (main.ts).
import type { CommandDef } from 'citty';
import { listing, readStrict, type Typed } from '../flags';
import { browserCommand, create } from './browser';
import { browserCredentialCommand, refuseTypedSecret } from './browserCredential';
import { browserExtensionCommand } from './browserExtension';

const STRICT: Record<string, CommandDef<any>> = { create, extension: browserExtensionCommand, credential: browserCredentialCommand };

/** These in the list of `pt browser`'s commands (../flags.ts). */
export const strictListings = Object.fromEntries(Object.entries(STRICT).map(([name, cmd]) => [name, listing(`browser ${name}`, cmd)]));

/** The command a line names, ready to run; null when it is not one of these. */
export function readBrowser(words: string[], others: string[]): Typed | null {
  if (!words.some((w) => Object.hasOwn(STRICT, w))) return null;
  if (words.includes('browser') && words.includes('credential')) refuseTypedSecret(words);
  const t = readStrict(words, 'browser', { meta: browserCommand.meta, subCommands: STRICT }, others);
  return t && t.path.length > 2 ? t : null;
}
