// `pt browser …` is read strictly (../flags.ts), as `pt app` is: a flag its command does not declare, or a word too many,
// is refused before anything is sent. A password in the wrong place looks like any other word, so what is refused here is
// never repeated: not a word, nor a flag that is not declared.
import { defineCommand, type CommandDef } from 'citty';
import { listing, readStrict, Unexpected, type Typed } from '../flags';
import { CliError } from '../context';
import { browserCommand } from './browser';
import { browserCredentialCommand } from './browserCredential';
import { browserEventsCommand } from './browserEvents';
import { browserExtensionCommand } from './browserExtension';

const commands: Record<string, CommandDef<any>> = { ...(browserCommand.subCommands as Record<string, CommandDef<any>>), events: browserEventsCommand, extension: browserExtensionCommand, credential: browserCredentialCommand };
const top = defineCommand({ meta: browserCommand.meta, subCommands: commands });

/** Its place in the list of `pt`'s commands (main.ts). */
export const browserListing = listing('browser', top);

/** The command a line names, ready to run; null when it is not `pt browser`'s. */
export function readBrowser(words: string[], others: string[]): Typed | null {
  try { return readStrict(words, 'browser', top, others); } catch (e) {
    if (!(e instanceof Unexpected)) throw e;
    const secret = words.includes('credential') ? 'a password or a TOTP secret is never typed on the command line: it is asked for, or read from a pipe. If you just typed one, take it out of your shell history and change it' : undefined;
    throw new CliError(e.plain, [e.hint, secret].filter(Boolean).join('; '));
  }
}
