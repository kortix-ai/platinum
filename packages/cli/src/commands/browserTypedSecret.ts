// A password or a TOTP secret typed on a `pt browser` line, wherever it is on the line and however its flag is spelled.
// The line is refused with one message that repeats nothing of it: other messages name a word they do not know, and
// that word can be the secret.
import { levenshtein } from '../distance';
import { CliError } from '../context';
import type { FlagDefs } from '../flags';

/** Whether a flag asks to be given a secret, spelled right or nearly. `short`: -p and -t are taken for one too. */
export function isSecretFlag(word: string, short = false): boolean {
  if (!/^--?[^-]/.test(word)) return false;
  if (short && /^-[a-z]?[pt]/i.test(word)) return true;
  const name = word.split('=')[0]!.toLowerCase().replace(/[-_.]/g, '').replace(/^(no|clear)/, '');
  return /^(pas|psw|pw|otp|seed|2fa|mfa|val)|password|totp|secret/.test(name) || ['tot', 'topt', 'tpot', 'ttop'].includes(name)
    || (name.length >= 5 && (levenshtein(name, 'password') <= 3 || levenshtein(name, 'secret') <= 2)) || (name.length >= 4 && levenshtein(name, 'totp') <= 1);
}

/** What a `pt browser` command may say of a secret: that it is to be asked for, or removed. */
const ASKS = /^--(password|totp|clear-totp|clear-totp=(true|false))$/;
const kebab = (s: string) => s.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

/**
 * `line`: the words after `pt`, up to a `--`. `known`: every flag `pt browser` has. `defsAt`: the flags of the command
 * that the first n words name; null when they do not name one yet.
 */
export function refuseTypedSecret(line: string[], known: Set<string>, defsAt: (n: number) => FlagDefs | null): void {
  const short = line.includes('credential');
  const typed = line.some((w, i) => {
    const name = kebab(w.split('=')[0]!.replace(/^--/, ''));
    if (!isSecretFlag(w, short) || (known.has(name) && !ASKS.test(`--${name}`))) return false;
    const defs = ASKS.test(w) ? defsAt(i) : null, next = line[i + 1];
    if (!defs || !Object.hasOwn(defs, name)) return true;
    // It takes no value, so what follows is a flag of the command, spelled as declared. Anything else may be the secret.
    const flag = next === undefined ? undefined : /^(?:--([a-z-]+)(?:=.*)?|-([a-z]))$/s.exec(next);
    return next !== undefined && !(flag && (['help', 'h'].includes(flag[1] ?? flag[2]!) || Object.entries(defs).some(([k, d]) => (flag[1] ? k === flag[1] : [d.alias ?? []].flat().includes(flag[2]!)))));
  });
  if (typed) {
    throw new CliError('a password or a TOTP secret is never typed on the command line: --password and --totp take no value',
      'it is asked for, or read from a pipe; a name goes before the flags. If you just typed one, take it out of your shell history and change it');
  }
}
