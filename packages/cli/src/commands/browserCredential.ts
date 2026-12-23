// `pt browser credential …`: the logins your browsers sign in with (/v1/browsers/credentials). Its lines are
// read strictly (browserStrict.ts).
//
// The password and the TOTP secret come from a hidden prompt or a pipe, never from the command line, as in
// `pt secret` (secret.ts says why). No read shows them, nor the username. These go through the SDK, as `pt secret`
// does: --debug then prints no request, so no username either.
import { defineCommand } from 'citty';
import type { BrowserCredentialUpdateOptions } from '@platinum-dev/sdk';
import { GLOBAL_ARGS, handler, note, sdk, viaSdk } from '../util';
import { CliError, type Ctx } from '../context';
import { render, paint, type Column } from '../output';
import { listArg, morePages } from './browser';
import { readSecretValue } from './secret';

const COLS: Column[] = [
  { key: 'id' },
  { key: 'name' },
  { key: 'origins', get: (r) => (r.origins ?? []).join(',') },
  { key: 'totp', get: (r) => (r.has_totp ? 'yes' : '-') },
  { key: 'last_outcome', header: 'last login', get: (r) => r.last_outcome ?? '-' },
  { key: 'last_used_at', header: 'last used', get: (r) => r.last_used_at ?? '-' },
];
const REF = { type: 'positional', required: true, description: 'Credential name or id (bcr_…)' } as const;
const ORIGIN = 'Exact https origins it may be typed on, comma-separated or repeated: https://example.com (no wildcard, no path)';
const LOGIN_URL = 'The page a login starts on, on one of the origins (default: the first origin)';

/** A secret typed on the command line is in the shell's history already: say so, and do not repeat it. A word after
 *  --password or --totp is taken for one, so a name goes before them. `words`: the line as typed. */
export function refuseTypedSecret(words: string[]): void {
  const typed = words.some((w, i) => {
    const flag = /^--?(password|passwd|pass|totp|totp-?secret|secret|value)(=|$)/i.exec(w);
    return flag && (flag[2] === '=' || (words[i + 1] !== undefined && !words[i + 1]!.startsWith('-')));
  });
  if (typed) {
    throw new CliError('a password or a TOTP secret is never typed on the command line: --password and --totp take no value',
      'it is asked for, or read from a pipe; a name goes before the flags. If you just typed one, take it out of your shell history and change it');
  }
}

/** The secrets a command asks for. A pipe holds both when both are asked: the TOTP secret is its last line. */
async function readSecrets(ctx: Ctx, command: string, asks: { password: boolean; totp: boolean }): Promise<{ password?: string; totp_secret?: string }> {
  if (!asks.password || !asks.totp || process.stdin.isTTY) {
    return {
      ...(asks.password ? { password: await readSecretValue(ctx, command, 'password') } : {}),
      ...(asks.totp ? { totp_secret: await readSecretValue(ctx, command, 'TOTP secret or otpauth:// URI') } : {}),
    };
  }
  const piped = await readSecretValue(ctx, command);
  const at = piped.lastIndexOf('\n');
  const password = piped.slice(0, Math.max(at, 0)).replace(/\r$/, ''), totp_secret = piped.slice(at + 1).trim();
  if (!password || !totp_secret) throw new CliError('the pipe must hold two lines: the password, then the TOTP secret', `printf '%s\\n%s' "$PASSWORD" "$TOTP" | pt ${command}`);
  return { password, totp_secret };
}

const create = defineCommand({
  meta: { name: 'create', description: 'Save a login. The password is asked for, or read from a pipe, and never shown again.' },
  args: {
    ...GLOBAL_ARGS,
    name: { type: 'positional', required: true, description: 'Its name: letters, digits, _ and -' },
    origin: { type: 'string', repeatable: true, required: true, description: ORIGIN },
    username: { type: 'string', description: 'The username or email (never shown again). Leave it out for a site that asks only for a password' },
    'login-url': { type: 'string', description: LOGIN_URL },
    totp: { type: 'boolean', description: 'Also ask for the TOTP secret of its 2FA codes. A pipe then holds two lines: the password, then the TOTP secret' },
  },
  run: handler(async (ctx, args) => {
    const rest = { name: args.name, origins: listArg('origin', args.origin), username: args.username ?? '', login_url: args['login-url'] };
    const { password, totp_secret } = await readSecrets(ctx, 'browser credential create NAME …', { password: true, totp: !!args.totp });
    render(await viaSdk(() => sdk(ctx).browsers.credentials.create({ ...rest, password: password!, totp_secret })), ctx.output);
  }),
});
const list = defineCommand({
  meta: { name: 'list', description: 'List saved logins, newest first.' },
  args: { ...GLOBAL_ARGS, limit: { type: 'string', description: 'Page size (1-200, default 50)' }, offset: { type: 'string', description: 'Rows to skip' } },
  run: handler(async (ctx, args) => {
    const r = await viaSdk(() => sdk(ctx).browsers.credentials.list({ limit: args.limit, offset: args.offset }));
    render(ctx.output === 'table' ? r.rows : r, ctx.output, COLS);
    morePages(ctx, r, args.offset);
  }),
});
const get = defineCommand({
  meta: { name: 'get', description: 'Show one saved login. Its username, password and TOTP secret are never shown.' },
  args: { ...GLOBAL_ARGS, id: REF },
  run: handler(async (ctx, args) => render(await viaSdk(() => sdk(ctx).browsers.credentials.get(args.id)), ctx.output)),
});
const update = defineCommand({
  meta: { name: 'update', description: 'Change a saved login: only what you name. It also lets it log in again after refused logins.' },
  args: {
    ...GLOBAL_ARGS,
    id: REF,
    name: { type: 'string', description: 'A new name' },
    origin: { type: 'string', repeatable: true, description: `REPLACE its origins. ${ORIGIN}` },
    'login-url': { type: 'string', description: LOGIN_URL },
    'clear-login-url': { type: 'boolean', description: 'Remove the login URL' },
    username: { type: 'string', description: 'A new username' },
    password: { type: 'boolean', description: 'Ask for a new password, or read it from a pipe' },
    totp: { type: 'boolean', description: 'Ask for a new TOTP secret, or read it from a pipe. With --password a pipe holds two lines: the password, then the TOTP secret' },
    'clear-totp': { type: 'boolean', description: 'Remove the TOTP secret' },
  },
  run: handler(async (ctx, args) => {
    for (const k of ['login-url', 'totp']) if (args[k] && args[`clear-${k}`]) throw new CliError(`--${k} and --clear-${k} cannot be used together`);
    const all = {
      name: args.name, origins: args.origin === undefined ? undefined : listArg('origin', args.origin), username: args.username,
      login_url: args['clear-login-url'] ? null : args['login-url'], totp_secret: args['clear-totp'] ? null : undefined,
    };
    const change: BrowserCredentialUpdateOptions = Object.fromEntries(Object.entries(all).filter(([, v]) => v !== undefined));
    if (args.password || args.totp) Object.assign(change, await readSecrets(ctx, 'browser credential update NAME …', { password: !!args.password, totp: !!args.totp }));
    if (!Object.keys(change).length) throw new CliError('nothing to update', 'see `pt browser credential update --help` for what can change');
    render(await viaSdk(() => sdk(ctx).browsers.credentials.update(args.id, change)), ctx.output);
  }),
});
const rm = defineCommand({
  meta: { name: 'rm', description: 'Delete a saved login. It is taken off every browser that has it.' },
  args: { ...GLOBAL_ARGS, id: REF },
  run: handler(async (ctx, args) => {
    const r = await viaSdk(() => sdk(ctx).browsers.credentials.delete(args.id));
    if (ctx.output !== 'table') return render(r, ctx.output);
    note(ctx, paint.green('✓') + ` deleted ${args.id}`);
  }),
});

export const browserCredentialCommand = defineCommand({
  meta: { name: 'credential', description: 'Manage the saved logins your browsers sign in with (turned on per organization).' },
  subCommands: { create, list, ls: list, get, update, rm, delete: rm },
});
