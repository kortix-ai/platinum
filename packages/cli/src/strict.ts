// The commands whose line is read strictly (flags.ts), not by citty: those where a dropped flag does harm.
import type { CommandDef } from 'citty';
import { readCommand, type Typed } from './flags';
import { resolveSettings } from './config';
import { getToken } from './auth';
import { CliError } from './context';
import { GLOBAL_ARGS } from './util';

const FORMATS = ['table', 'json', 'yaml'];

/** The command under `pt <name>` a line names, ready to run; null when the line is for another command. */
export function readStrict(name: string, top: CommandDef<any>, words: string[], others: string[]): Typed | null {
  const t = readCommand(words, name, top, others, GLOBAL_ARGS);
  if (!t?.args) return t;
  const { profile, output } = resolveSettings({ profile: t.args.profile, output: t.args.output });
  if (!FORMATS.includes(output)) throw new CliError(`${t.args.output ? '--output' : 'the default output'} is not table, json or yaml`, t.args.output ? undefined : 'it comes from PLATINUM_OUTPUT or the profile');
  if (!getToken(profile)) throw new CliError(`not authenticated${t.args.profile ? ' for the profile given with --profile' : ''}`, 'run `pt login` to sign in, or set PLATINUM_API_KEY');
  return t;
}
