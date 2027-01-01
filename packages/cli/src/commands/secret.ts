// `pt secret` — org secrets: a credential a sandbox can spend but never holds.
//
// The value is stored once and is never returned by any endpoint at any scope.
// The host's egress proxy writes it into the request headers you name, over
// HTTPS only, for the exact hostnames you allow. There is no env var and no
// placeholder inside the guest.
//
// THE ALLOWLIST IS THE SECURITY BOUNDARY. A sandbox can spend the credential
// against any host in `--allow`, and cannot read it — but a host it can both
// write to and read back from is equivalent to publishing the credential.
// Allow only hosts that consume the credential.
//
// These commands go through @platinum-dev/sdk rather than the CLI's raw HTTP
// client (util.ts `sdk`/`viaSdk`, and the CLI bundles the SDK — see
// tsup.config.ts `noExternal`). The SDK projects every secrets response onto
// known metadata fields, so there is ONE implementation of "a value never comes
// back out", shared by both clients, and `pt secret` cannot print a credential
// even if something upstream started returning one. Raw response shapes are
// still reachable with `pt api`.
import { defineCommand } from 'citty';
import { readFileSync } from 'node:fs';
import { type SecretPatch } from '@platinum-dev/sdk';
import { GLOBAL_ARGS, handler, note, promptHidden, sdk, viaSdk as call } from '../util';
import { CliError, type Ctx } from '../context';
import { render, paint, termLines, type Column } from '../output';

const COLS: Column[] = [
  { key: 'name' },
  { key: 'id' },
  { key: 'allow', get: (r) => (r.allow || []).join(',') || '-' },
  { key: 'headers', get: (r) => (r.headers || []).join(',') || '-' },
  { key: 'gen', get: (r) => r.current_gen ?? '-' },
  { key: 'on_echo', header: 'on echo', get: (r) => r.on_echo || 'block' },
  { key: 'mode', get: (r) => r.mode || 'header' },
  { key: 'created', get: (r) => (r.created_at ? String(r.created_at).slice(0, 10) : '-') },
];

const BINDING_COLS: Column[] = [
  { key: 'id' },
  { key: 'sandbox_id', header: 'sandbox' },
  // `alias` is the same field `env_name` always was, under the name the rest of
  // the surface uses. The SDK fills both and keeps them equal.
  { key: 'alias' },
  { key: 'header', get: (r) => r.header || '-' },
  { key: 'created', get: (r) => (r.created_at ? String(r.created_at).slice(0, 10) : '-') },
];

// ── the value never rides on the command line ───────────────────────────────
//
// There is deliberately no `--value` flag, and there never should be. A value
// passed as an argument lands in three places at once: the shell's history
// file, the process table (`ps` shows every argv to every user on the box for
// as long as the process runs), and the log of any CI system that echoes the
// command it ran. Each of those is a plaintext copy of a credential the whole
// feature exists to avoid handing out.
//
// So the value only ever arrives by a route that is private to this process: a
// hidden prompt when there is a TTY, or stdin when there is not. Both are
// scriptable — `printf %s "$TOKEN" | pt secret create …` works in CI.
//
// Typing `--value` anyway is refused loudly rather than ignored: whoever typed
// it needs to know the secret was NOT stored and that their shell history now
// holds it. The refusal never echoes the value back.
const VALUE_FLAGS = ['value', 'secret-value', 'secretValue', 'val'];

export function rejectValueFlag(args: Record<string, unknown>): void {
  const used = VALUE_FLAGS.find((f) => args[f] !== undefined);
  if (!used) return;
  throw new CliError(
    `--${used} is not a flag — a secret value must never be passed on the command line`,
    'it would be recorded in your shell history, in `ps`, and in CI logs. Pipe it instead: ' +
    'printf %s "$TOKEN" | pt secret create <name> --allow api.example.com --header authorization ' +
    '(or omit it and answer the hidden prompt). Scrub the value you just typed from your shell history.',
  );
}

/** Hidden prompt on a TTY, stdin otherwise. Never an argument. */
export async function readSecretValue(ctx: Ctx, command: string, what = 'value'): Promise<string> {
  let value: string;
  if (process.stdin.isTTY) {
    if (ctx.noInput) {
      throw new CliError(
        'a secret value needs an interactive prompt or piped stdin',
        'pipe it: printf %s "$TOKEN" | pt ' + command,
      );
    }
    value = await promptHidden(paint.dim(`${what} (not echoed): `));
  } else {
    // fd 0 = stdin. Strip ONE trailing newline (the one `echo` adds) and
    // nothing else — trailing whitespace can be part of a credential.
    value = readFileSync(0, 'utf8').replace(/\r?\n$/, '');
  }
  if (!value) {
    throw new CliError('the value is empty', 'pipe the credential on stdin, or type it at the prompt');
  }
  return value;
}

const csv = (v: unknown): string[] =>
  String(v ?? '').split(',').map((s) => s.trim()).filter(Boolean);

/** `--limit` is a string flag, so a typo reaches Number() as NaN. Serialized,
 *  NaN becomes the literal "NaN", which the API discards for its default — the
 *  caller silently gets 50 rows and no hint that the flag did nothing. Refuse
 *  it instead. */
function parseLimit(v: unknown): number {
  const n = Number(String(v).trim());
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1) {
    throw new CliError(`--limit must be a positive whole number (got ${JSON.stringify(String(v))})`,
      'e.g. --limit 100 (the API caps it at 200)');
  }
  return n;
}

/** Exact hostnames only. The SDK and the API refuse wildcards too; refusing
 *  here names the real problem, with a hint, before anything is sent. A
 *  wildcard hands the holder every subdomain, including ones an attacker can
 *  register or write to. */
function assertExactHosts(allow: string[]): string[] {
  if (!allow.length) {
    throw new CliError('--allow must name at least one hostname',
      'a secret with no destination can never be spent, e.g. --allow api.example.com');
  }
  const bad = allow.find((h) => h.includes('*'));
  if (bad) {
    throw new CliError(`wildcard host "${bad}" is not allowed — list exact hostnames`,
      'a wildcard covers subdomains an attacker may control, which defeats the allowlist');
  }
  return allow;
}

const create = defineCommand({
  meta: { name: 'create', description: 'Store a secret. The value is read from a hidden prompt or stdin — never a flag.' },
  args: {
    ...GLOBAL_ARGS,
    name: { type: 'positional', required: true, description: 'Secret name (lowercase, starts with a letter)' },
    allow: { type: 'string', required: true, description: 'Comma-separated EXACT hostnames the value may be sent to (no wildcards)' },
    header: { type: 'string', description: 'Comma-separated request headers. Header mode: where the proxy writes the value (required). Placeholder mode: where a client may put the placeholder (default authorization,x-api-key)' },
    description: { type: 'string', description: 'What this credential is for' },
    'on-echo': { type: 'string', description: 'block (default) | redact — if a response echoes the value' },
    mode: { type: 'string', description: 'header (default): the proxy writes the value into --header | placeholder: the sandbox env holds pt_secret_… and the proxy swaps it where the client put it' },
  },
  run: handler(async (ctx, args) => {
    rejectValueFlag(args);
    const allow = assertExactHosts(csv(args.allow));
    const mode = args.mode === undefined ? 'header' : String(args.mode);
    if (mode !== 'header' && mode !== 'placeholder') {
      throw new CliError(`--mode must be header or placeholder (got "${mode}")`);
    }
    const headers = csv(args.header);
    if (!headers.length && mode === 'header') {
      throw new CliError('--header must name at least one request header',
        'e.g. --header authorization — a secret with nowhere to land can never be spent');
    }
    const value = await readSecretValue(ctx, 'secret create');
    const r = await call(() => sdk(ctx).secrets.create({
      name: String(args.name), value, allow,
      headers: headers.length ? headers : undefined,
      description: args.description ? String(args.description) : undefined,
      on_echo: args['on-echo'] ? (String(args['on-echo']) as 'block' | 'redact') : undefined,
      ...(mode === 'placeholder' ? { mode: 'placeholder' as const } : {}),
    }));
    if (ctx.output !== 'table') return render(r, ctx.output);
    render(r, 'table');
    // Attach-at-create first: it is one call instead of two, and the egress the
    // credential needs is applied before the VM's first boot rather than after
    // it is already up.
    const envHint = r.mode === 'placeholder' ? `=${r.name.toUpperCase().replace(/-/g, '_')}` : '';
    note(ctx, paint.dim('  stored — the value is never returned by any command. Spend it: ')
      + paint.cyan(`pt sandbox create --secret ${r.name}${envHint}`));
    if (r.mode === 'placeholder') {
      note(ctx, paint.dim('  the sandbox reads a placeholder from that variable; the proxy swaps in the value on ')
        + paint.cyan((r.allow || []).join(',')));
    }
    note(ctx, paint.dim('  or attach it to a box that already exists: ')
      + paint.cyan(`pt secret bind ${r.name} --sandbox <id> --alias ${r.name}`));
  }),
});

// The API addresses a secret by id; names are unique within an org, and
// create and bind take them, so the other commands take either.
const SECRET_ID = /^sec_[0-9A-HJKMNP-TV-Z]{26}$/;  // the server's id shape (a ULID)
export async function resolveSecretId(ctx: Ctx, ref: unknown): Promise<string> {
  const want = String(ref ?? '').trim();
  if (!want) throw new CliError('secret id or name is required');
  if (SECRET_ID.test(want)) return want;
  let cursor: string | undefined;
  for (let page = 0; page < 50; page++) {
    const r = await call(() => sdk(ctx).secrets.list({ limit: 200, cursor }));
    const hit = r.items.find((s) => s.name === want);
    if (hit) return hit.id;
    if (!r.cursor) break;
    cursor = r.cursor;
  }
  throw new CliError(`no secret named "${want}"`, 'see `pt secret list`');
}

const list = defineCommand({
  meta: { name: 'list', description: 'List secrets (metadata only).' },
  args: {
    ...GLOBAL_ARGS,
    limit: { type: 'string', description: 'Page size (default 50, max 200)' },
    cursor: { type: 'string', description: 'Cursor from a previous page' },
  },
  run: handler(async (ctx, args) => {
    const page = await call(() => sdk(ctx).secrets.list({
      limit: args.limit !== undefined ? parseLimit(args.limit) : undefined,
      cursor: args.cursor ? String(args.cursor) : undefined,
    }));
    if (ctx.output !== 'table') return render(page, ctx.output);
    render(page.items, 'table', COLS);
    if (page.cursor) note(ctx, paint.dim('  more — next page: ') + paint.cyan(`pt secret list --cursor ${page.cursor}`));
  }),
});

const get = defineCommand({
  meta: { name: 'get', description: 'Show one secret and its live bindings.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true, description: 'Secret name or id (sec_…)' } },
  run: handler(async (ctx, args) => {
    const id = await resolveSecretId(ctx, args.id);
    const r = await call(() => sdk(ctx).secrets.get(id));
    if (ctx.output !== 'table') return render(r, ctx.output);
    const { bindings, ...meta } = r;
    render(meta, 'table');
    if (bindings.length) {
      process.stdout.write('\n');
      render(bindings, 'table', BINDING_COLS);
    }
  }),
});

// `update` edits metadata and routing. It takes NO value, by construction: a new
// value is a rotation, which is a different command with a different input
// route (stdin). rejectValueFlag is still called so `--value` here fails the
// same loud way it does on create/rotate rather than being quietly ignored.
//
// Editing --allow/--header/--on-echo needs `secrets:use` on top of
// `secrets:write` and mints a new generation server-side: widening the
// allowlist to a host you control is how you read the credential out.
const update = defineCommand({
  meta: { name: 'update', description: 'Edit a secret’s name, description or routing. Never its value — that is `rotate`.' },
  args: {
    ...GLOBAL_ARGS,
    id: { type: 'positional', required: true, description: 'Secret name or id (sec_…)' },
    name: { type: 'string', description: 'Rename (lowercase, starts with a letter)' },
    description: { type: 'string', description: 'What this credential is for' },
    allow: { type: 'string', description: 'REPLACE the allowed EXACT hostnames (comma-separated, no wildcards)' },
    header: { type: 'string', description: 'REPLACE the request headers the value is written into (comma-separated)' },
    'on-echo': { type: 'string', description: 'block | redact — if a response echoes the value' },
  },
  run: handler(async (ctx, args) => {
    rejectValueFlag(args);
    const patch: SecretPatch = {};
    if (args.name !== undefined) patch.name = String(args.name);
    if (args.description !== undefined) patch.description = String(args.description);
    if (args.allow !== undefined) patch.allow = assertExactHosts(csv(args.allow));
    if (args.header !== undefined) {
      const headers = csv(args.header);
      if (!headers.length) {
        throw new CliError('--header must name at least one request header',
          'e.g. --header authorization — a secret with nowhere to land can never be spent');
      }
      patch.headers = headers;
    }
    if (args['on-echo'] !== undefined) patch.on_echo = String(args['on-echo']) as 'block' | 'redact';
    if (!Object.keys(patch).length) {
      throw new CliError('nothing to update',
        'pass --name, --description, --allow, --header or --on-echo (a new VALUE is `pt secret rotate`)');
    }
    const id = await resolveSecretId(ctx, args.id);
    const r = await call(() => sdk(ctx).secrets.update(id, patch));
    if (ctx.output !== 'table') return render(r, ctx.output);
    render(r, 'table');
    if (patch.allow || patch.headers || patch.on_echo) {
      note(ctx, paint.dim(`  routing edited — now at generation ${r.current_gen}; bindings are unchanged`));
    }
  }),
});

const rotate = defineCommand({
  meta: { name: 'rotate', description: 'Store a new value. Bound sandboxes pick it up without being recreated.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true, description: 'Secret name or id (sec_…)' } },
  run: handler(async (ctx, args) => {
    rejectValueFlag(args);
    const id = await resolveSecretId(ctx, args.id);
    const value = await readSecretValue(ctx, 'secret rotate');
    const r = await call(() => sdk(ctx).secrets.rotate(id, value));
    if (ctx.output !== 'table') return render(r, ctx.output);
    note(ctx, paint.green('✓') + ` rotated ${r.name} to generation ${r.current_gen}`);
    note(ctx, paint.dim('  bindings are unchanged — every bound sandbox uses the new value on its next request'));
  }),
});

const rm = defineCommand({
  meta: { name: 'rm', description: 'Delete a secret: revokes every binding and erases the stored value.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true, description: 'Secret name or id (sec_…)' } },
  run: handler(async (ctx, args) => {
    const id = await resolveSecretId(ctx, args.id);
    const r = await call(() => sdk(ctx).secrets.delete(id));
    if (ctx.output !== 'table') return render(r, ctx.output);
    note(ctx, paint.green('✓') + ` deleted ${r.name || args.id} — bindings revoked, stored value erased`);
  }),
});

// `--alias` is the name the API uses now. `--env-name` is the spelling this
// command shipped with and stays accepted FOREVER — it is deliberately not
// declared in `args`, so it parses (citty hands undeclared flags through) and
// keeps working in every script that already uses it, without occupying a line
// in `--help` that would teach a second name for one field to someone reading
// it for the first time.
//
// Both, disagreeing, is a refusal rather than a precedence rule: a caller who
// sends two different values has two intentions in one command, and honouring
// either silently attaches the credential under a key they will then fail to
// find. Neither is a refusal too, since the alias is what `pt sandbox secrets`
// lists it under and what a detach takes.
export function readBindAlias(args: Record<string, unknown>): string {
  const given = [args.alias, args['env-name'], args.envName]
    .filter((v) => v !== undefined && v !== '')
    .map((v) => String(v));
  const uniq = [...new Set(given)];
  if (uniq.length > 1) {
    throw new CliError(
      '--alias and --env-name are the same flag and were given different values',
      `send one of them: --alias ${uniq[0]}`,
    );
  }
  if (!uniq.length) {
    throw new CliError('--alias is required',
      'it is the key this binding is addressed by, e.g. --alias search-api — NOT an env var: nothing of that name exists in the guest');
  }
  return uniq[0];
}

const bind = defineCommand({
  meta: { name: 'bind', description: 'Let one sandbox spend one secret.' },
  args: {
    ...GLOBAL_ARGS,
    secret: { type: 'positional', required: true, description: 'Secret name or id' },
    sandbox: { type: 'string', required: true, description: 'Sandbox id' },
    alias: { type: 'string', description: "Key this binding is addressed by, e.g. search-api (not an env var: nothing of this name exists in the guest)" },
  },
  run: handler(async (ctx, args) => {
    const alias = readBindAlias(args);
    const r = await call(() => sdk(ctx).secrets.bind({
      sandbox_id: String(args.sandbox), secret: String(args.secret), alias,
    }));
    if (ctx.output !== 'table') return render(r, ctx.output);
    render(r, 'table');
    note(ctx, paint.dim('  the sandbox holds nothing — the proxy writes the value onto its outbound requests to the allowed hosts'));
    note(ctx, paint.dim('  see what this box carries: ') + paint.cyan(`pt sandbox secrets ${args.sandbox}`));
  }),
});

const unbind = defineCommand({
  meta: { name: 'unbind', description: 'Revoke one binding.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true, description: 'Binding id (sb_…)' } },
  run: handler(async (ctx, args) => {
    const r = await call(() => sdk(ctx).secrets.unbind(String(args.id)));
    // The revoke landed either way, but `warning` means the host REFUSED the
    // re-pushed policy: the dead transform rule is still in the applied policy,
    // so every HTTPS request from that sandbox to the allowed hostname now
    // fails CLOSED. Straight to stderr rather than through note(), because
    // --quiet must not swallow "your datapath is broken", and never in the
    // shape of the ✓ line — this is not a clean success.
    if (r.warning) {
      process.stderr.write(paint.yellow('! ') + paint.bold('unbind left the sandbox failing closed') + '\n');
      process.stderr.write(paint.yellow('  ') + termLines(r.warning) + '\n');
    }
    if (ctx.output !== 'table') return render(r, ctx.output);
    if (!r.warning) {
      note(ctx, paint.green('✓') + ` revoked ${r.id || args.id} — the host drops the credential on its next lease`);
    } else {
      note(ctx, paint.dim(`  revoked ${r.id || args.id} — the credential is gone; re-apply the egress policy to clear the failure`));
    }
  }),
});

export const secretCommand = defineCommand({
  meta: { name: 'secret', description: 'Manage org secrets the egress proxy spends on a sandbox’s behalf.' },
  subCommands: { create, list, ls: list, get, update, rotate, rm, delete: rm, bind, unbind },
});
