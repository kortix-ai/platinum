// `pt auth oidc …`: log in from any CI with the job's own OIDC token.
//
// `exchange` trades the job's token (GitHub Actions, GitLab, Buildkite) for a
// short-lived, scoped API key (POST /v1/auth/oidc/exchange, no key needed) and
// stores it for this profile, so the commands after it in the job are signed
// in. `trusts` manages which tokens an organization accepts (org admins):
// issuer, audience, a glob on `sub`, optional claim globs, the scopes the
// minted key gets and how long it lives.
import { defineCommand } from 'citty';
import { readFileSync } from 'node:fs';
import { GLOBAL_ARGS, handler, note, parseTtl, resourceIdSegment, sdk, viaSdk } from '../util';
import { checkStoredKeys, setToken } from '../auth';
import { paint, render, termSafe, type Column } from '../output';
import { CliError, type Ctx } from '../context';
import { repeated } from './volume';

/** The token a `--token` value names: `@path` reads a file, `$NAME` or
 *  `env:NAME` reads an environment variable, `-` reads stdin, anything else is
 *  the token itself. */
export function readTokenArg(v: string, env: NodeJS.ProcessEnv = process.env, stdin: () => string = () => readFileSync(0, 'utf8')): string {
  let t: string | undefined;
  if (v === '-') t = stdin();
  else if (v.startsWith('@')) t = readFileSync(v.slice(1), 'utf8');
  else if (/^(\$|env:)[A-Za-z_][A-Za-z0-9_]*$/.test(v)) {
    const name = v.replace(/^(\$|env:)/, '');
    t = env[name];
    if (t === undefined) throw new CliError(`--token ${v}: ${name} is not set`);
  } else t = v;
  t = t.trim();
  if (!t) throw new CliError('--token is empty');
  return t;
}

/** A GitHub Actions job's OIDC token, from the runner's token endpoint. Needs
 *  `permissions: id-token: write` on the job. */
async function githubToken(audience: string | undefined): Promise<string> {
  const url = process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const bearer = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!url || !bearer) {
    throw new CliError('not in a GitHub Actions job with an OIDC token', 'give the job `permissions: id-token: write`, or pass --token');
  }
  const u = new URL(url);
  if (audience) u.searchParams.set('audience', audience);
  const res = await fetch(u, { headers: { authorization: `Bearer ${bearer}`, accept: 'application/json' } });
  if (!res.ok) throw new CliError(`GitHub's token endpoint answered ${res.status}`);
  const body = await res.json() as { value?: string };
  if (!body.value) throw new CliError("GitHub's token endpoint returned no token");
  return body.value;
}

async function exchange(ctx: Ctx, args: Record<string, any>) {
  if (!args['print-key']) checkStoredKeys(ctx.profile);   // --print-key stores nothing
  let jwt: string;
  if (args.token !== undefined && args.github) throw new CliError('pass --token or --github, not both');
  if (args.token !== undefined) jwt = readTokenArg(String(args.token));
  else if (args.github) jwt = await githubToken(args.audience ? String(args.audience) : undefined);
  else throw new CliError('pass --token <jwt|@file|$ENV|->, or --github in a GitHub Actions job');

  // The exchange is unauthenticated, so this works with no key on the profile.
  const orgId = args['org-id'] === undefined ? undefined : String(args['org-id']);
  const r = await viaSdk(() => sdk({ ...ctx, token: ctx.token || 'oidc-exchange' }).auth.oidcExchange(jwt, { org_id: orgId }))
    .catch((e) => { if (e instanceof TypeError) throw new CliError(e.message); throw e; });
  if (args['print-key']) return void process.stdout.write(r.api_key + '\n');
  const where = setToken(ctx.profile, r.api_key);
  const info = {
    org_id: r.org_id, key_id: r.key_id, trust_id: r.trust_id, scopes: r.scopes, expires_at: r.expires_at, profile: ctx.profile, stored_in: where,
  };
  if (ctx.output !== 'table') return render(info, ctx.output);
  note(ctx, paint.green('✓') + ` key for ${termSafe(r.org_id)} stored for profile "${ctx.profile}" until ${termSafe(r.expires_at)}`);
  note(ctx, paint.dim(`  scopes: ${r.scopes.map(termSafe).join(', ') || '(none)'}`));
  if (process.env.PLATINUM_API_KEY || process.env.PT_TOKEN) {
    process.stderr.write(paint.yellow('! ') + 'PLATINUM_API_KEY / PT_TOKEN is set and wins over the stored key; unset it or use --print-key\n');
  }
}

const exchangeCmd = defineCommand({
  meta: { name: 'exchange', description: "Trade a CI job's OIDC token for a short-lived API key and store it for this profile." },
  args: {
    ...GLOBAL_ARGS,
    token: { type: 'string', description: 'The OIDC token: the JWT, @file, $ENV_VAR (or env:NAME), or - for stdin' },
    github: { type: 'boolean', description: "In GitHub Actions: fetch the job's token from the runner (needs id-token: write)" },
    audience: { type: 'string', description: 'With --github: the audience to request (must match the trust)' },
    'org-id': { type: 'string', description: 'The organization, when the token matches trusts of more than one' },
    'print-key': { type: 'boolean', description: 'Print the key to stdout instead of storing it' },
  },
  run: handler(async (ctx, args) => exchange(ctx, args), { auth: false }),
});

// ── trusts ──────────────────────────────────────────────────────────────────

/** `--claim k=glob` (repeatable) into a map. */
function claimFlags(v: unknown): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const c of repeated(v)) {
    const i = c.indexOf('=');
    if (i < 1) throw new CliError(`--claim ${termSafe(c)}: expected claim=glob`);
    out[c.slice(0, i)] = c.slice(i + 1);
  }
  return Object.keys(out).length ? out : undefined;
}

/** The POST /v1/auth/oidc/trusts body from `pt auth oidc trusts create` flags. */
export function trustBody(args: Record<string, unknown>): Record<string, unknown> {
  const need = (k: string) => {
    const v = args[k];
    if (typeof v !== 'string' || !v) throw new CliError(`--${k} is required`);
    return v;
  };
  const scopes = repeated(args.scope).flatMap((s) => s.split(',')).map((s) => s.trim()).filter(Boolean);
  if (!scopes.length) throw new CliError('--scope is required (repeatable, or comma-separated)');
  const body: Record<string, unknown> = {
    issuer: need('issuer'), audience: need('audience'), subject_pattern: need('subject'), scopes,
  };
  if (args.name !== undefined) body.name = String(args.name);
  const claims = claimFlags(args.claim);
  if (claims) body.claims = claims;
  if (args.ttl !== undefined) body.ttl_seconds = parseTtl(args.ttl, '--ttl');
  return body;
}

const TRUST_COLUMNS: Column[] = [
  { key: 'id' }, { key: 'issuer' }, { key: 'audience' }, { key: 'subject_pattern', header: 'subject' },
  { key: 'scopes', get: (r) => (Array.isArray(r.scopes) ? r.scopes.join(',') : r.scopes) },
  { key: 'ttl_seconds', header: 'ttl' },
];

const trustsCreate = defineCommand({
  meta: { name: 'create', description: 'Accept OIDC tokens from a CI issuer whose claims match, minting keys with these scopes.' },
  args: {
    ...GLOBAL_ARGS,
    name: { type: 'string', description: 'A label for the trust' },
    issuer: { type: 'string', description: 'Token issuer, e.g. https://token.actions.githubusercontent.com, https://gitlab.com, https://agent.buildkite.com' },
    audience: { type: 'string', description: 'The aud the token must carry' },
    subject: { type: 'string', description: 'Glob on the token sub, e.g. repo:acme/app:ref:refs/heads/main' },
    claim: { type: 'string', description: 'Extra claim glob, claim=glob. Repeatable' },
    scope: { type: 'string', description: 'Scope of the minted key (see `pt key scopes`). Repeatable or comma-separated' },
    ttl: { type: 'string', description: 'Lifetime of a minted key: seconds or 15m, 1h' },
  },
  run: handler(async (ctx, args) => {
    const r = await ctx.client.post('/v1/auth/oidc/trusts', trustBody(args));
    if (ctx.output !== 'table') return render(r, ctx.output);
    note(ctx, paint.green('✓') + ` trust ${termSafe(r?.id ?? '')} created`);
    render([r], 'table', TRUST_COLUMNS);
  }),
});

const trustsLs = defineCommand({
  meta: { name: 'ls', description: "List the organization's OIDC trusts." },
  args: { ...GLOBAL_ARGS },
  run: handler(async (ctx) => {
    const r = await ctx.client.get('/v1/auth/oidc/trusts');
    render(Array.isArray(r) ? r : r?.trusts ?? [], ctx.output, TRUST_COLUMNS);
  }),
});

const trustsRm = defineCommand({
  meta: { name: 'rm', description: 'Delete an OIDC trust; tokens it matched are refused from then on.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true, description: 'Trust id' } },
  run: handler(async (ctx, args) => {
    const r = await ctx.client.del(`/v1/auth/oidc/trusts/${resourceIdSegment(args.id, 'trust id')}`) as { keys_revoked?: number } | undefined;
    if (ctx.output !== 'table') return render(r, ctx.output);
    const n = typeof r?.keys_revoked === 'number' ? r.keys_revoked : null;
    note(ctx, paint.green('✓') + ` trust ${termSafe(String(args.id))} deleted${n === null ? '' : `, ${n} keys it minted revoked`}`);
  }),
});

const trusts = defineCommand({
  meta: { name: 'trusts', description: 'Which CI OIDC tokens this organization accepts (org admins).' },
  subCommands: { create: trustsCreate, ls: trustsLs, list: trustsLs, rm: trustsRm, delete: trustsRm },
});

const oidc = defineCommand({
  meta: { name: 'oidc', description: 'Log in from CI with the job\'s OIDC token.' },
  subCommands: { exchange: exchangeCmd, trusts },
});

export const authCommand = defineCommand({
  meta: { name: 'auth', description: 'Authentication: OIDC login from CI.' },
  subCommands: { oidc },
});
