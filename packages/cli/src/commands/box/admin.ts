// `pt admin ptxp list|enable|disable` — the PTXP internal-beta switch for one
// org, for platform operators (apps/api src/api/ptxpAdmin.ts). Internal builds
// only, like everything under commands/box (src/internal.ts).
//
// The credential is the lane's ADMIN_TOKEN, read from PT_ADMIN_TOKEN — the same
// variable the repo's operator scripts use — and never from a flag, so it never
// lands in shell history or a process list. The API URL is the usual one
// (--api-url / --profile). An org is named by its id, its slug or a member's
// email.
import { defineCommand } from 'citty';
import { hostname, userInfo } from 'node:os';
import { ApiError, makeClient, type Client } from '../../client';
import { CliError, type Ctx } from '../../context';
import { paint, render, type Column } from '../../output';
import { confirm, GLOBAL_ARGS, handler, note } from '../../util';

const BASE = '/internal/admin/ptxp/orgs';

/** A client with the operator's admin token, or the reason there is none. */
export function adminClient(ctx: Ctx, env: NodeJS.ProcessEnv = process.env, fetchImpl?: typeof fetch): Client {
  const token = env.PT_ADMIN_TOKEN?.trim();
  if (!token) {
    throw new CliError('PT_ADMIN_TOKEN is not set',
      "export the lane's ADMIN_TOKEN as PT_ADMIN_TOKEN (e.g. PT_ADMIN_TOKEN=\"$(bash infra/env.sh get dev ADMIN_TOKEN)\"), and pass --api-url for that lane");
  }
  return makeClient({ apiUrl: ctx.apiUrl, token, debug: ctx.debug, fetch: fetchImpl });
}

/** Who ran it, for the audit row (an admin token names no user). */
export function operator(env: NodeJS.ProcessEnv = process.env): string {
  if (env.PT_OPERATOR?.trim()) return env.PT_OPERATOR.trim().slice(0, 128);
  try { return `${userInfo().username}@${hostname()}`.slice(0, 128); } catch { return 'unknown'; }
}

const yesNo = (b: boolean) => (b ? 'yes' : 'no');
const COLS: Column[] = [
  { key: 'id' },
  { key: 'name', get: (o) => o.name ?? '-' },
  { key: 'slug', get: (o) => o.slug ?? '-' },
  { key: 'members' },
  { key: 'created', get: (o) => (o.created_at ? String(o.created_at).slice(0, 10) : 'org not found') },
  { key: 'beta', get: (o) => (o.internal ? 'internal' : paint.red('external')) },
];

export async function listCmd(ctx: Ctx, admin: Client): Promise<void> {
  const r = await admin.get(BASE);
  if (ctx.output === 'table' && r.default_enabled) note(ctx, paint.red('PTXP is ON for every org by default (flags.ptxp_enabled)'));
  render(r.orgs, ctx.output, COLS);
}

async function put(admin: Client, ref: string, external: boolean): Promise<any> {
  return admin.request('PUT', `${BASE}/${encodeURIComponent(ref)}`, { body: external ? { external: true } : {}, headers: { 'x-pt-operator': operator() } });
}

export async function enableCmd(ctx: Ctx, admin: Client, ref: string, opts: { external?: boolean } = {}): Promise<any> {
  let r: any;
  try {
    r = await put(admin, ref, !!opts.external);
  } catch (e) {
    if (!(e instanceof ApiError) || e.code !== 'external_org') throw e;
    const org = (e.body as any)?.org ?? {};
    throw new CliError(`${org.name ?? ref} (${org.id ?? ref}) is not an internal org; PTXP is an internal beta, nothing changed`,
      'mark it internal in Admin (orgs · flags), or enable it as an external beta with --external');
  }
  if (!r.org.internal) note(ctx, paint.red(`external beta: ${r.org.name ?? r.org.id} is not an internal org`));
  report(ctx, r, true);
  return r;
}

export async function disableCmd(ctx: Ctx, admin: Client, ref: string): Promise<any> {
  const r = await admin.request('DELETE', `${BASE}/${encodeURIComponent(ref)}`, { headers: { 'x-pt-operator': operator() } });
  report(ctx, r, false);
  return r;
}

function report(ctx: Ctx, r: any, enable: boolean) {
  const o = r.org;
  if (ctx.output !== 'table') { render(r, ctx.output); return; }
  const what = `${o.name ?? o.id} (${o.id}, ${o.internal ? 'internal' : 'external'}, ${o.members} member${o.members === 1 ? '' : 's'})`;
  process.stdout.write(`${paint.green('✓')} PTXP ${o.ptxp ? 'on' : 'off'} for ${what}${r.changed ? '' : paint.dim('  (already ' + (o.ptxp ? 'on' : 'off') + ', nothing changed)')}\n`);
  if (enable && o.ptxp) {
    const web = ctx.webUrl.replace(/\/$/, '');
    process.stdout.write(`  members start at ${paint.cyan(web + '/ptxp')} (signed in), or with their own key:\n`
      + `  ${paint.cyan(`curl -fsSL -H "Authorization: Bearer $PLATINUM_API_KEY" ${web}/ptxp/install.sh | sh && ptxp`)}\n`);
  }
}

const REF = { type: 'positional', required: true, description: 'Org id, org slug or a member email' } as const;

const list = defineCommand({
  meta: { name: 'list', description: 'Orgs with PTXP on, internal or external.' },
  args: { ...GLOBAL_ARGS },
  run: handler((ctx) => listCmd(ctx, adminClient(ctx)), { auth: false }),
});

const enable = defineCommand({
  meta: { name: 'enable', description: 'Turn PTXP (internal beta) on for one org.' },
  args: {
    ...GLOBAL_ARGS,
    org: REF,
    external: { type: 'boolean', description: 'Allow an org that is not internal: an EXTERNAL beta' },
    yes: { type: 'boolean', alias: 'y', description: 'Do not ask before an external beta' },
  },
  run: handler(async (ctx, args) => {
    if (args.external && !args.yes) {
      if (ctx.noInput || !process.stdin.isTTY) throw new CliError('--external asks first; pass --yes to confirm without a terminal', 'nothing changed');
      if (!(await confirm(`Enable PTXP for ${args.org} as an EXTERNAL beta (people outside Kortix)?`))) throw new CliError('cancelled; nothing changed');
    }
    await enableCmd(ctx, adminClient(ctx), String(args.org), { external: !!args.external });
  }, { auth: false, resourceIds: false }),
});

const disable = defineCommand({
  meta: { name: 'disable', description: 'Turn PTXP off for one org.' },
  args: { ...GLOBAL_ARGS, org: REF },
  run: handler((ctx, args) => disableCmd(ctx, adminClient(ctx), String(args.org)), { auth: false, resourceIds: false }),
});

export const adminCommand = defineCommand({
  meta: { name: 'admin', description: 'Platform operator commands (PT_ADMIN_TOKEN).' },
  subCommands: {
    ptxp: defineCommand({
      meta: { name: 'ptxp', description: 'PTXP internal beta: which orgs have it.' },
      subCommands: { list, ls: list, enable, disable },
    }),
  },
});
