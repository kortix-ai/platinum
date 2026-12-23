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
import { render, paint, termSafe, type Column } from '../output';
import { canAsk, listArg, morePages, pageQuery, sure } from './browser';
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

/** The secrets a command asks for. A pipe holds one line for each, the password first, and nothing else: a line too many
 *  would be saved in the password, and typed into a site. */
async function readSecrets(ctx: Ctx, command: string, asks: { password: boolean; totp: boolean }): Promise<{ password?: string; totp_secret?: string }> {
  const what = [...(asks.password ? ['password'] : []), ...(asks.totp ? ['TOTP secret or otpauth:// URI'] : [])], values: string[] = [];
  if (process.stdin.isTTY) for (const w of what) values.push(await readSecretValue(ctx, command, w));
  else {
    values.push(...(await readSecretValue(ctx, command)).split(/\r?\n/));
    if (values.length !== what.length || values.some((v) => !v)) {
      throw asks.password && asks.totp ? new CliError('the pipe must hold two lines: the password, then the TOTP secret', `printf '%s\\n%s' "$PASSWORD" "$TOTP" | pt ${command}`)
        : new CliError(`the pipe must hold one line: the ${asks.password ? 'password' : 'TOTP secret'}`, asks.password ? 'to give a TOTP secret too, add --totp' : undefined);
    }
  }
  return { ...(asks.password ? { password: values[0] } : {}), ...(asks.totp ? { totp_secret: values.at(-1)!.trim() } : {}) };
}

const CREDENTIAL_ID = /^bcr_[0-9A-HJKMNP-TV-Z]{26}$/;   // the server's id shape (a ULID)
/** The API reads a name of this shape as an id, so a login with one could not be found by its name. */
function checkName(name: string | undefined): void {
  if (name !== undefined && CREDENTIAL_ID.test(name)) throw new CliError('a name cannot look like a credential id (bcr_…)');
}
/** The origins of --origin, by the API's own rule (browsers/credentials.ts canonicalOrigin). Checked here because its refusal
 *  repeats the value, which can have a password in it. */
function originsArg(v: unknown): string[] {
  const all = listArg('origin', v);
  for (const o of all) {
    let u: URL | undefined;
    try { u = new URL(o); } catch { /* not a URL */ }
    if (!u || o.length > 512 || o.includes('*') || u.protocol !== 'https:' || u.username || u.password || u.pathname !== '/' || u.search || u.hash || u.hostname.endsWith('.')) {
      throw new CliError('--origin takes https origins only, such as https://example.com', 'no user name or password, no path, query or fragment, and no wildcard; nothing was sent');
    }
  }
  return all;
}
function loginUrl(v: string | undefined): string | undefined {
  let u: URL | undefined;
  try { u = v === undefined ? undefined : new URL(v); } catch { /* not a URL */ }
  if (v !== undefined && (u?.protocol !== 'https:' || u.username || u.password)) throw new CliError('--login-url must be an https URL without a user name or password', 'nothing was sent');
  return v;
}
/** The one saved login a word names. A write goes to its id: a name can pass to another login while a write is retried. */
async function named(ctx: Ctx, ref: string): Promise<{ id: string; name: string }> {
  const found = new Map<string, { id: string; name: string }>();
  for (let offset = 0, more = true; more;) {
    const r = await viaSdk(() => sdk(ctx).browsers.credentials.list({ limit: 200, offset }));
    for (const c of r.rows) if (c.id === ref || c.name === ref) found.set(c.id, c);
    offset += r.rows.length;
    more = r.has_more;
    if (more && !r.rows.length) throw new CliError('the list of saved logins came back incomplete, so it is not certain which one that is', 'nothing changed; try again, or see `pt browser credential list`');
  }
  if (found.size > 1) throw new CliError('that is the id of one saved login and the name of another', 'nothing changed; give the second by its own id, see `pt browser credential list`');
  const [one] = found.values();
  if (!one) throw new CliError('no saved login has that name or id', 'see `pt browser credential list`');
  return one;
}

const create = defineCommand({
  meta: { name: 'create', description: 'Save a login. The password is asked for, or read from a pipe, and never shown again.' },
  args: {
    ...GLOBAL_ARGS,
    name: { type: 'positional', required: true, description: 'Its name: letters, digits, _ and -' },
    origin: { type: 'string', repeatable: true, required: true, description: ORIGIN },
    username: { type: 'string', description: 'The username or email (never shown again). Leave it out for a site that asks only for a password' },
    'login-url': { type: 'string', description: LOGIN_URL },
    totp: { type: 'boolean', asks: true, description: 'Also ask for the TOTP secret of its 2FA codes. A pipe then holds two lines: the password, then the TOTP secret' },
  },
  run: handler(async (ctx, args) => {
    checkName(args.name);
    const rest = { name: args.name, origins: originsArg(args.origin), username: args.username ?? '', login_url: loginUrl(args['login-url']) };
    const { password, totp_secret } = await readSecrets(ctx, 'browser credential create NAME …', { password: true, totp: !!args.totp });
    render(await viaSdk(() => sdk(ctx).browsers.credentials.create({ ...rest, password: password!, totp_secret })), ctx.output);
  }),
});
const list = defineCommand({
  meta: { name: 'list', description: 'List saved logins, newest first.' },
  args: { ...GLOBAL_ARGS, limit: { type: 'string', empty: true, description: 'Page size (1-200, default 50)' }, offset: { type: 'string', empty: true, description: 'Rows to skip' } },
  run: handler(async (ctx, args) => {
    const r = await viaSdk(() => sdk(ctx).browsers.credentials.list(pageQuery(args)));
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
    'clear-username': { type: 'boolean', description: 'Remove the username, for a site that asks only for a password' },
    password: { type: 'boolean', asks: true, description: 'Ask for a new password, or read it from a pipe' },
    totp: { type: 'boolean', asks: true, description: 'Ask for a new TOTP secret, or read it from a pipe. With --password a pipe holds two lines: the password, then the TOTP secret' },
    'clear-totp': { type: 'boolean', description: 'Remove the TOTP secret' },
  },
  run: handler(async (ctx, args) => {
    checkName(args.name);
    for (const k of ['login-url', 'username', 'totp']) if (args[k] && args[`clear-${k}`]) throw new CliError(`--${k} and --clear-${k} cannot be used together`);
    const all = {
      name: args.name, origins: args.origin === undefined ? undefined : originsArg(args.origin), username: args['clear-username'] ? '' : args.username,
      login_url: args['clear-login-url'] ? null : loginUrl(args['login-url']), totp_secret: args['clear-totp'] ? null : undefined,
    };
    const change: BrowserCredentialUpdateOptions = Object.fromEntries(Object.entries(all).filter(([, v]) => v !== undefined));
    if (args.password || args.totp) Object.assign(change, await readSecrets(ctx, 'browser credential update NAME …', { password: !!args.password, totp: !!args.totp }));
    if (!Object.keys(change).length) throw new CliError('nothing to update', 'see `pt browser credential update --help` for what can change');
    const { id } = await named(ctx, args.id);
    render(await viaSdk(() => sdk(ctx).browsers.credentials.update(id, change)), ctx.output);
  }),
});
const RM_EFFECT = 'No browser can sign in with it any more, including those created with it. Browsers it already signed in are not signed out.';
const rm = defineCommand({
  meta: { name: 'rm', description: `Delete a saved login. ${RM_EFFECT} Asks first.` },
  args: { ...GLOBAL_ARGS, id: REF, yes: { type: 'boolean', alias: 'y', description: 'Do not ask' } },
  run: handler(async (ctx, args) => {
    canAsk(ctx, args.yes);
    const { id, name } = await named(ctx, args.id);
    await sure(args.yes, `Delete the saved login ${termSafe(name)} (${id})? ${RM_EFFECT} This cannot be undone.`);
    const r = await viaSdk(() => sdk(ctx).browsers.credentials.delete(id));
    if (ctx.output !== 'table') return render(r, ctx.output);
    note(ctx, paint.green('✓') + ` deleted ${termSafe(name)} (${id})`);
  }),
});

export const browserCredentialCommand = defineCommand({
  meta: { name: 'credential', description: 'Manage the saved logins your browsers sign in with (turned on per organization).' },
  subCommands: { create, list, ls: list, get, update, rm, delete: rm },
});
