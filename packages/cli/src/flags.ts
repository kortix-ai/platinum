// Strict reading of a command line, for `pt app`, where a flag that is dropped does harm: an app is created open to
// anyone, a mount goes away, a list becomes a deployment.
//
// The words are read once, as they were typed, by the definitions the commands declare: which command it is, then its
// flags. Whatever those do not declare is refused before the command runs. The command gets this reading and no other:
// two readers of one line can disagree about which command it names.
//
// No message repeats a value, only the name of its flag. A value can be a secret, and stderr ends up in CI logs.
import type { CommandDef } from 'citty';
import { CliError } from './context';

/** An entry of a command's `args`: citty's own fields, and what only this reader knows. */
export type FlagDef = {
  type?: string; alias?: string | string[]; required?: boolean;
  /** May be given more than once: always read as a list, in the order typed. */
  repeatable?: boolean;
  /** `--x ""` says something (it clears the field) instead of being a value that went missing. */
  empty?: boolean;
  /** The last positional, when it is a command line to pass on: takes every word that is left (they are in `_`), and
   *  after `--` even `--help` is that command's. */
  rest?: boolean;
};
export type FlagDefs = Record<string, FlagDef>;
export type Flags = Record<string, any> & { _: string[] };

const isFlag = (word: string) => word.startsWith('-') && word !== '-';
/** The flag a word names, without the value written onto it. */
const nameOf = (word: string) => (word.startsWith('--') ? word.split('=')[0]! : word.slice(0, 2));
const names = (defs: FlagDefs) => new Map(Object.entries(defs).filter(([, d]) => d.type !== 'positional').flatMap(([k, d]) => [k, ...[d.alias ?? []].flat()].map((n) => [n, k] as const)));
/** --healthPath is --health-path, as citty has it. */
const kebab = (s: string) => s.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

/** The flags by the names they are declared under, and in `_` the words that are not flags. */
export function readFlags(defs: FlagDefs, words: string[]): Flags {
  const named = names(defs), out: Flags = { _: [] };
  const give = (key: string, typed: string, value: string | boolean) => {
    if (value === '' && !defs[key]!.empty) throw new CliError(`${typed} needs a value`);
    if (defs[key]!.repeatable) (out[key] ??= []).push(value);
    else if (Object.hasOwn(out, key)) throw new CliError(`${typed} was given more than once`);
    else out[key] = value;
  };
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!, next = words[i + 1];
    if (word === '--') { out._.push(...words.slice(i + 1)); break; }
    if (!isFlag(word)) { out._.push(word); continue; }
    const eq = word.indexOf('='), typed = eq < 0 ? word : word.slice(0, eq), given = eq < 0 ? undefined : word.slice(eq + 1);
    const long = typed.startsWith('--');
    if (!long && typed.length > 2) {
      // -qd is -q -d. One that takes a value is not read from a group: where the value starts depends on the reader.
      for (const l of typed.slice(1)) {
        const key = named.get(l);
        if (key === undefined) throw new CliError(`unknown flag -${l}`, 'a flag of more than one letter takes two dashes; see --help');
        if (defs[key]!.type !== 'boolean') throw new CliError(`write -${l} on its own, with its value after it`);
        give(key, `-${l}`, true);
      }
      if (given !== undefined) throw new CliError(`-${typed.at(-1)} is on or off: it takes no value here`);
      continue;
    }
    const name = long ? kebab(typed.slice(2)) : typed.slice(1);
    // --no-x turns off the flag declared as x: not its one-letter alias, and not one that is a --no- itself.
    const off = long && !named.has(name) && name.startsWith('no-') && !name.startsWith('no-no-') && defs[name.slice(3)]?.type === 'boolean';
    const key = long && name.length === 1 ? undefined : off ? name.slice(3) : named.get(name);
    if (key === undefined) throw new CliError(`unknown flag ${typed}`, 'see --help');
    if (off) {
      if (given !== undefined) throw new CliError(`${typed} takes no value`, `${typed} turns it off; --${key} turns it on`);
      give(key, typed, false);
    } else if (defs[key]!.type === 'boolean') {
      // `--wait false` as two words, as citty reads it. No other word is a flag's: it stays an argument.
      const apart = given === undefined && (next === 'true' || next === 'false');
      const value = apart ? words[++i] : given ?? 'true';
      if (value !== 'true' && value !== 'false') throw new CliError(`${typed} is on or off`, `${typed} turns it on, ${typed}=false leaves it off`);
      give(key, typed, value === 'true');
    } else if (given !== undefined) give(key, typed, given);
    else if (next === undefined || isFlag(next)) throw new CliError(`${typed} needs a value`, next && next !== '--' ? `if the value starts with a dash, write ${typed}=VALUE` : undefined);
    else { give(key, typed, next); i++; }
  }
  const places = Object.entries(defs).filter(([, d]) => d.type === 'positional');
  places.forEach(([key, d], i) => {
    if (out._[i]) out[key] = out._[i];
    else if (d.required !== false) throw new CliError(`${key.toUpperCase()} is missing`, 'see --help');
  });
  if (out._.length > places.length && !places.at(-1)?.[1].rest) {
    throw new CliError(places.length ? `too many words: only ${places.map(([k]) => k.toUpperCase()).join(' and ')} is expected` : 'too many words: none is expected', 'quote a value that has spaces; see --help');
  }
  for (const [key, d] of Object.entries(defs)) if (d.type !== 'positional' && d.required && !Object.hasOwn(out, key)) throw new CliError(`--${key} is missing`, 'see --help');
  return out;
}

type Command = CommandDef<any>;
/** The command a line names. `badToken`: a word that names none. `args`: its flags, unless usage is what to show. */
export type Typed = { cmd: Command; parent?: Command; path: string[]; badToken?: string; args?: Flags };

/**
 * The command under `pt <name>` that `words` (all of the line after `pt`) name, with its flags; null when the line is
 * for another command. The flags every command has (`globals`) go before `<name>` or after the command; a flag
 * between the two is refused, because its value could be read as the command.
 */
export function readCommand(words: string[], name: string, top: Command, others: string[], globals: FlagDefs): Typed | null {
  const known = names(globals);
  const takesNext = (w: string) => isFlag(w) && !w.includes('=') && defOf(w)?.type === 'string';
  const defOf = (w: string) => globals[known.get(kebab(nameOf(w).replace(/^--?/, ''))) ?? ''];
  let at = 0;
  for (; words[at] !== name; at++) {
    const w = words[at], before = words[at - 1];
    if (w === undefined || w === '--') return null;
    if (isFlag(w)) { if (takesNext(w) && words[at + 1] !== undefined && !isFlag(words[at + 1]!)) at++; continue; }
    // A word here is another command, unless the flag before it is one we do not know: then it can be its value.
    if (before === undefined || !isFlag(before) || others.includes(w)) return null;
  }
  const lead = words.slice(0, at), line = words.slice(at + 1);
  const helpIn = (ws: string[]) => ws.includes('--help') || ws.includes('-h');
  const dd = line.indexOf('--');
  let help = helpIn(lead) || helpIn(dd < 0 ? line : line.slice(0, dd));

  let cmd = top, parent: Command | undefined, i = 0;
  const path = ['pt', name];
  for (let subs; (subs = cmd.subCommands as Record<string, Command> | undefined); i++) {
    while (help && (line[i] === '--help' || line[i] === '-h')) i++;
    const w = line[i];
    if (w === undefined || (help && isFlag(w))) return { cmd, parent, path };
    if (isFlag(w)) throw new CliError(`${w === '--' ? w : nameOf(w)} is in the wrong place`, `flags go after the command: ${path.join(' ')} COMMAND …`);
    if (!Object.hasOwn(subs, w)) return { cmd, parent, path, badToken: w };
    parent = cmd; cmd = subs[w]!; path.push(w);
  }
  const defs = (cmd.args ?? {}) as FlagDefs;
  if (!Object.values(defs).some((d) => d.rest)) help ||= helpIn(line);
  if (help) return { cmd, parent, path };
  const early = lead.find((w) => isFlag(w) && !defOf(w));
  if (early) throw new CliError(`${nameOf(early)} is in the wrong place`, `flags of a command go after it: ${path.join(' ')} …`);
  return { cmd, parent, path, args: readFlags(defs, [...lead, ...line.slice(i)]) };
}
