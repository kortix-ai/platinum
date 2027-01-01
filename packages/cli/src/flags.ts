// Strict reading of a command line, for `pt app`, `pt billing` and `pt org`, where a flag that is dropped does harm: an app
// is created open to anyone, a mount goes away, a list becomes a deployment, a card is charged, another organization answers.
//
// The words are read once, as they were typed, by the definitions the commands declare: which command it is, then its
// flags. Whatever those do not declare is refused before the command runs. The command gets this reading and no other:
// two readers of one line can disagree about which command it names.
//
// No message repeats a value, only the name of its flag. A value can be a secret, and stderr ends up in CI logs.
import type { CommandDef } from 'citty';
import { getToken } from './auth';
import { resolveSettings } from './config';
import { CliError } from './context';
import { GLOBAL_ARGS } from './util';

/** An entry of a command's `args`: citty's own fields, and what only this reader knows. */
export type FlagDef = {
  type?: string; alias?: string | string[]; required?: boolean;
  /** May be given more than once: always read as a list, in the order typed. */
  repeatable?: boolean;
  /** `--x ""` is taken instead of being a value that went missing: the command clears the field with it, or reads it as
   *  not given (`--cursor "$next"` on a first page). */
  empty?: boolean;
  /** The last positional, when it is a command line to pass on: takes every word that is left (they are in `_`), and
   *  after `--` even `--help` is that command's. */
  rest?: boolean;
  /** A flag that is on or off and has its command ask for a secret: a word typed after it can be that secret, and is refused. */
  asks?: boolean;
};
export type FlagDefs = Record<string, FlagDef>;
export type Flags = Record<string, any> & { _: string[] };

/** Something on a line that its command does not take. `plain`: the message without what was typed, for a command whose
 *  line can have a secret in the wrong place. */
export class Unexpected extends CliError {
  constructor(message: string, hint?: string, readonly plain = message) { super(message, hint); }
}

const isFlag = (word: string) => word.startsWith('-') && word !== '-';
/** The flag a word names, without the value written onto it. */
const nameOf = (word: string) => (word.startsWith('--') ? word.split('=')[0]! : word.slice(0, 2));
const names = (defs: FlagDefs) => new Map(Object.entries(defs).filter(([, d]) => d.type !== 'positional').flatMap(([k, d]) => [k, ...[d.alias ?? []].flat()].map((n) => [n, k] as const)));
/** --healthPath is --health-path, as citty has it. */
const kebab = (s: string) => s.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

/** Whether a name turns off a flag: --no-x, for the one declared as x. Not for its one-letter alias, nor for one that is a --no- itself. */
const turnsOff = (defs: FlagDefs, name: string) => name.startsWith('no-') && !name.startsWith('no-no-') && !names(defs).has(name) && defs[name.slice(3)]?.type === 'boolean';

/** Short flags in one word: -qd, -qo=json. */
const isGroup = (word: string) => isFlag(word) && !word.startsWith('--') && word.split('=')[0]!.length > 2;
/** The flags of a group, each as a word of its own, or what is wrong with it. -qd is -q -d, and -qo json is -q -o json.
 *  One that takes a value comes last: before other letters, where its value starts depends on the reader. */
function ungroup(defs: FlagDefs, word: string): string[] | CliError {
  const named = names(defs), eq = word.indexOf('='), letters = [...word.slice(1, eq < 0 ? undefined : eq)], out: string[] = [];
  for (const [i, l] of letters.entries()) {
    const key = named.get(l), last = i === letters.length - 1;
    if (key === undefined) return new Unexpected(`unknown flag -${l}`, 'a flag of more than one letter takes two dashes; see --help', 'unknown flag');
    if (defs[key]!.type === 'boolean') {
      if (last && eq >= 0) return new Unexpected(`-${l} is on or off: it takes no value here`);
      out.push(`-${l}=true`);   // with its value on it: a `false` after the group is a word of its own
    } else if (last) out.push(`-${l}${eq < 0 ? '' : word.slice(eq)}`);
    else return new CliError(`write -${l} on its own, with its value after it`);
  }
  return out;
}

/** The flags by the names they are declared under, and in `_` the words that are not flags. */
export function readFlags(defs: FlagDefs, words: string[]): Flags {
  const named = names(defs), out: Flags = { _: [] }, turned = new Map<string, boolean>();
  const give = (key: string, typed: string, value: string | boolean, off = false) => {
    if (value === '' && !defs[key]!.empty) throw new CliError(`${typed} needs a value`);
    if (defs[key]!.repeatable) (out[key] ??= []).push(value);
    // --x and then --no-x is a change of mind: the last one counts. The same thing said twice is harmless (a wrapper and
    // its caller can both say it). Two different values are a slip.
    else if (Object.hasOwn(out, key) && turned.get(key) === off && out[key] !== value) throw new CliError(`${typed} was given more than once`);
    else { out[key] = value; turned.set(key, off); }
  };
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!, next = words[i + 1];
    if (word === '--') { out._.push(...words.slice(i + 1)); break; }
    if (!isFlag(word)) { out._.push(word); continue; }
    const eq = word.indexOf('='), typed = eq < 0 ? word : word.slice(0, eq), given = eq < 0 ? undefined : word.slice(eq + 1);
    const long = typed.startsWith('--');
    if (isGroup(word)) {
      const flags = ungroup(defs, word);
      if (flags instanceof CliError) throw flags;
      words = [...words.slice(0, i), ...flags, ...words.slice(i + 1)]; i--;
      continue;
    }
    const name = long ? kebab(typed.slice(2)) : typed.slice(1);
    const off = long && turnsOff(defs, name);
    const key = long && name.length === 1 ? undefined : off ? name.slice(3) : named.get(name);
    if (key === undefined) throw new Unexpected(`unknown flag ${typed}`, 'see --help', 'unknown flag');
    if (off) {
      if (given !== undefined) throw new Unexpected(`${typed} takes no value`, `${typed} turns it off; --${key} turns it on`);
      give(key, typed, false, true);
    } else if (defs[key]!.type === 'boolean') {
      // `--wait false` as two words, as citty reads it. No other word is a flag's: it stays an argument.
      if (defs[key]!.asks && given === undefined && next !== undefined && !isFlag(next)) throw new Unexpected(`${typed} takes no value`, 'a name goes before the flags');
      const apart = given === undefined && (next === 'true' || next === 'false');
      const value = apart ? words[++i] : given ?? 'true';
      if (value !== 'true' && value !== 'false') throw new Unexpected(`${typed} is on or off`, `${typed} turns it on, ${typed}=false leaves it off`);
      give(key, typed, value === 'true');
    } else if (given !== undefined) give(key, typed, given);
    else if (next === undefined || isFlag(next)) throw new CliError(`${typed} needs a value`, next && next !== '--' ? `if the value starts with a dash, write ${typed}=VALUE` : undefined);
    else { give(key, typed, next); i++; }
  }
  const places = Object.entries(defs).filter(([, d]) => d.type === 'positional');
  places.forEach(([key, d], i) => {
    // An empty word (`"$ID"` with nothing in it) is not a word left out: without its argument a command can mean all of them.
    if (out._[i] === '') throw new CliError(`${key.toUpperCase()} is empty`, 'see --help');
    if (out._[i] !== undefined) out[key] = out._[i];
    else if (d.required !== false) throw new CliError(`${key.toUpperCase()} is missing`, 'see --help');
  });
  if (out._.length > places.length && !places.at(-1)?.[1].rest) {
    throw new Unexpected(places.length ? `too many words: only ${places.map(([k]) => k.toUpperCase()).join(' and ')} is expected` : 'too many words: none is expected', 'quote a value that has spaces; see --help');
  }
  for (const [key, d] of Object.entries(defs)) if (d.type !== 'positional' && d.required && !Object.hasOwn(out, key)) throw new CliError(`--${key} is missing`, 'see --help');
  return out;
}

type Command = CommandDef<any>;
/** The command a line names. `badToken`: a word that names none. `args`: its flags, unless usage is what to show. */
export type Typed = { cmd: Command; parent?: Command; path: string[]; badToken?: string; args?: Flags };

const helps = (word: string) => word === '--help' || word === '-h';
/** A flag that takes the next word, spelled as it is declared, or a group that ends in one. Written any other way it takes nothing. */
const takesNext = (defs: FlagDefs, word: string): boolean => {
  if (isGroup(word)) { const flags = ungroup(defs, word); return !(flags instanceof CliError) && takesNext(defs, flags.at(-1)!); }
  return isFlag(word) && [...names(defs)].some(([n, key]) => word === (n.length === 1 ? `-${n}` : `--${n}`) && defs[key]!.type === 'string');
};

/** Where `name` is, when it is the command `words` name; -1 when they name another, or none. */
function placeOf(name: string, words: string[], others: string[], globals: FlagDefs): number {
  for (let at = 0; at < words.length && words[at] !== '--'; at++) {
    const w = words[at]!;
    if (w === name) return at;
    if (isFlag(w)) { if (takesNext(globals, w) && words[at + 1] !== undefined && !isFlag(words[at + 1]!)) at++; continue; }
    // Any other word is the command, unless it can be the value of an unknown flag before it.
    if (at === 0 || !isFlag(words[at - 1]!) || others.includes(w)) return -1;
  }
  return -1;
}

/** The flags in front of the name: those every command has, and nothing else. They are complete on their own, so the words
 *  after the name can be read behind them: an on/off flag has its value written on it, or it would take a first `false`. */
function readLead(lead: string[], globals: FlagDefs, path: string): string[] {
  const known = names(globals);
  lead = lead.flatMap((w) => {
    if (!isGroup(w)) return w;
    const flags = ungroup(globals, w);
    if (!(flags instanceof CliError)) return flags;
    const bad = [...w.split('=')[0]!.slice(1)].find((l) => globals[known.get(l)!]?.type !== 'boolean');
    if (bad === undefined || known.has(bad)) throw flags;
    return w;   // a flag that is not one of them: in the wrong place, below
  });
  for (let i = 0; i < lead.length; i++) {
    const w = lead[i]!;
    if (takesNext(globals, w)) { i++; continue; }
    if (!isFlag(w)) throw new Unexpected('a word is in the wrong place', `only the flags every command has go in front: ${path} …`);
    const long = w.startsWith('--'), typed = w.split('=')[0]!, n = long ? kebab(typed.slice(2)) : typed.slice(1);
    if (!(known.has(n) || turnsOff(globals, n)) || long !== n.length > 1) {
      throw new Unexpected(`${nameOf(w)} is in the wrong place`, `flags of a command go after it: ${path} …`, 'a flag is in the wrong place');
    }
  }
  readFlags(globals, lead);
  return lead.map((w) => (isFlag(w) && !w.includes('=') && !takesNext(globals, w) && !turnsOff(globals, kebab(w.slice(2))) ? `${w}=true` : w));
}

/**
 * The command under `pt <name>` that `words` (all of the line after `pt`) name, with its flags; null when the line is
 * for another command. The flags every command has (`globals`) go before `<name>` or after the command; a flag
 * between the two is refused, because its value could be read as the command. The words in front are
 * checked on their own: a flag at the end of them must not take the first word after the name.
 */
export function readCommand(words: string[], name: string, top: Command, others: string[], globals: FlagDefs): Typed | null {
  const at = placeOf(name, words, others, globals);
  if (at < 0) return null;
  const lead = words.slice(0, at), line = words.slice(at + 1), dd = line.indexOf('--');
  const own = dd < 0 ? line : line.slice(0, dd);
  let help = lead.some(helps) || own.some(helps);

  let cmd = top, parent: Command | undefined, i = 0;
  const path = ['pt', name];
  for (let subs; (subs = cmd.subCommands as Record<string, Command> | undefined); i++) {
    // Usage is asked for: flags are passed over to find of what.
    let over = false;
    while (help && i < own.length && isFlag(own[i]!)) { over ||= !helps(own[i]!); i += takesNext(globals, own[i]!) ? 2 : 1; }
    const w = line[i];
    if (w === undefined || (help && i >= own.length)) return { cmd, parent, path };
    if (isFlag(w)) {
      const flag = nameOf(w), declared = w === '--' || [...names(globals).keys()].some((n) => flag === (n.length === 1 ? `-${n}` : `--${n}`));
      throw new Unexpected(`${flag} is in the wrong place`, `flags go after the command: ${path.join(' ')} COMMAND …`, declared ? undefined : 'a flag is in the wrong place');
    }
    if (!Object.hasOwn(subs, w)) return over ? { cmd, parent, path } : { cmd, parent, path, badToken: w };
    parent = cmd; cmd = subs[w]!; path.push(w);
  }
  const defs = (cmd.args ?? {}) as FlagDefs;
  if (!Object.values(defs).some((d) => d.rest)) help ||= line.some(helps);
  if (help) return { cmd, parent, path };
  return { cmd, parent, path, args: readFlags(defs, [...readLead(lead, globals, path.join(' ')), ...line.slice(i)]) };
}

/** A strictly read command in the list of `pt`'s commands, and no more than that. citty reads the other commands' lines,
 *  and must never run one of these: a line that readStrict did not take to be ours is refused here, whatever it says. */
export const listing = (name: string, cmd: Command): Command => ({
  meta: cmd.meta,
  run() { throw new CliError(`this pt ${name} line could not be read`, `write it as pt ${name} COMMAND …; see pt ${name} --help`); },
});

const FORMATS = ['table', 'json', 'yaml'];
/** The command under `pt <name>` a line names, ready to run; null when the line is for another command. */
export function readStrict(words: string[], name: string, top: Command, others: string[]): Typed | null {
  const t = readCommand(words, name, top, others, GLOBAL_ARGS);
  if (!t?.args) return t;
  const { profile, output } = resolveSettings({ profile: t.args.profile, output: t.args.output });
  if (!FORMATS.includes(output)) throw new CliError(`${t.args.output ? '--output' : 'the default output'} is not table, json or yaml`, t.args.output ? undefined : 'it comes from PLATINUM_OUTPUT or the profile');
  if (!getToken(profile)) throw new CliError(`not authenticated${t.args.profile ? ' for the profile given with --profile' : ''}`, 'run `pt login` to sign in, or set PLATINUM_API_KEY');
  return t;
}
