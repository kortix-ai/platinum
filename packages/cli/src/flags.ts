// Strict flags, for a command where a flag that is dropped does harm: an app is created open, or a mount goes away.
//
// citty reads every line without complaint: an unknown or misspelt flag is kept and never looked at, `--port 80
// --port 90` becomes an array, `--name` with no value becomes "", `--cwd= x` takes the next word, `-v a --volume b`
// keeps one of the two, and `--clear=false --clear=false` is an array, which is true. `strictFlags` reads the words
// again by the command's own `args` and refuses, before the command runs, whatever they do not declare.
import type { CommandDef } from 'citty';
import { CliError } from './context';

/** An entry of a command's `args`: citty's own fields, and what only this reader knows. */
export type FlagDef = {
  type?: string; alias?: string | string[]; required?: boolean;
  /** May be given more than once: always read as a list, in the order typed. */
  repeatable?: boolean;
  /** `--x ""` says something (it clears the field) instead of being a value that went missing. */
  empty?: boolean;
  /** The last positional: takes every word that is left (they are in `_`). */
  rest?: boolean;
};

/** The flags by the names they are declared under, and in `_` the words that are not flags. */
export function readFlags(defs: Record<string, FlagDef>, words: string[]): Record<string, any> & { _: string[] } {
  const named = new Map(Object.entries(defs).filter(([, d]) => d.type !== 'positional').flatMap(([k, d]) => [k, ...[d.alias ?? []].flat()].map((n) => [n, k] as const)));
  const out: Record<string, any> & { _: string[] } = { _: [] };
  const give = (key: string, typed: string, value: string | boolean) => {
    if (value === '' && !defs[key]!.empty) throw new CliError(`${typed} needs a value`);
    if (defs[key]!.repeatable) (out[key] ??= []).push(value);
    else if (Object.hasOwn(out, key)) throw new CliError(`${typed} was given more than once`);
    else out[key] = value;
  };
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    if (word === '--') { out._.push(...words.slice(i + 1)); break; }
    if (word === '-' || !word.startsWith('-')) { out._.push(word); continue; }
    const eq = word.indexOf('='), typed = eq < 0 ? word : word.slice(0, eq), given = eq < 0 ? undefined : word.slice(eq + 1);
    const long = typed.startsWith('--');
    if (!long && typed.length > 2) {
      // -qv is -q -v. One that takes a value is not read from a group: what the value would be depends on the reader.
      const letters = [...typed.slice(1)], takes = letters.find((l) => named.has(l) && defs[named.get(l)!]!.type !== 'boolean');
      if (takes) throw new CliError(`${typed}: write -${takes} on its own, with its value after it`);
      const unknown = letters.find((l) => !named.has(l));
      if (unknown || given !== undefined) throw new CliError(`unknown flag ${unknown ? `-${unknown} in ${typed}` : word}`, 'see --help');
      for (const l of letters) give(named.get(l)!, `-${l}`, true);
      continue;
    }
    // --healthPath is --health-path, as citty has it.
    const name = long ? typed.slice(2).replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`) : typed.slice(1);
    const off = long && !named.has(name) && name.startsWith('no-') && defs[named.get(name.slice(3)) ?? '']?.type === 'boolean';
    const key = long && name.length === 1 ? undefined : named.get(off ? name.slice(3) : name);
    if (key === undefined) throw new CliError(`unknown flag ${typed}`, 'see --help');
    if (defs[key]!.type === 'boolean') {
      if (given !== undefined && (off || !['true', 'false'].includes(given))) throw new CliError(`${typed} takes no value`, `${typed} turns it on${off ? '' : `, ${typed}=false leaves it off`}`);
      give(key, typed, !off && given !== 'false');
      continue;
    }
    if (given !== undefined) { give(key, typed, given); continue; }
    const next = words[i + 1];
    if (next === undefined || (next.startsWith('-') && next !== '-')) throw new CliError(`${typed} needs a value`, next && next !== '--' ? `for a value that starts with a dash: ${typed}=${next}` : undefined);
    give(key, typed, next);
    i++;
  }
  const places = Object.entries(defs).filter(([, d]) => d.type === 'positional');
  places.forEach(([key, d], i) => {
    if (out._[i]) out[key] = out._[i];
    else if (d.required !== false) throw new CliError(`${key} is missing`, 'see --help');
  });
  if (out._.length > places.length && !places.at(-1)?.[1].rest) throw new CliError(`unexpected "${out._[places.length]}"`, 'see --help');
  for (const [key, d] of Object.entries(defs)) if (d.type !== 'positional' && d.required && !Object.hasOwn(out, key)) throw new CliError(`--${key} is missing`, 'see --help');
  return out;
}

const STRICT = new WeakSet<object>();
/** The command, run with its flags as `readFlags` reads them. */
export function strictFlags<T extends CommandDef<any>>(cmd: T): T {
  const strict = { ...cmd, run: (c: any) => cmd.run!({ ...c, args: readFlags(cmd.args as Record<string, FlagDef>, c.rawArgs) as any }) };
  STRICT.add(strict);
  return strict;
}
/** main.ts refuses a flag typed before a strict command's name (`pt app --wait deploy .`): citty drops those. */
export const isStrict = (cmd: object): boolean => STRICT.has(cmd);
