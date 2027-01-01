import { defineCommand } from 'citty';
import { GLOBAL_ARGS, confirm, handler, note, resourceIdSegment } from '../util';
import { render, paint, termSafe, type Column } from '../output';
import { ApiError } from '../client';
import { CliError, type Ctx } from '../context';
import { listing, readStrict, type Typed } from '../flags';

const day = (v: unknown) => (v ? String(v).slice(0, 10) : '-');

const COLS: Column[] = [
  { key: 'email', get: (r) => r.user?.email },
  { key: 'name', get: (r) => r.user?.name || '-' },
  { key: 'role' },
  { key: 'joined', get: (r) => day(r.createdAt) },
  { key: 'user_id', header: 'user id', get: (r) => r.userId },
];

const list = defineCommand({
  meta: { name: 'list', description: 'List the members of your organization.' },
  args: { ...GLOBAL_ARGS },
  run: handler(async (ctx) => render(await ctx.client.get('/v1/auth/orgs/members'), ctx.output, COLS)),
});

const YES = { type: 'boolean', alias: 'y', description: 'Do not ask first' } as const;
const isEmail = (ref: string) => ref.includes('@');
const sameEmail = (a: unknown, b: string) => String(a ?? '').toLowerCase() === b.toLowerCase();

/** The user id of a member named by email. A user id is passed through: the API says whether it is a member. */
async function resolveMemberId(ctx: Ctx, given: unknown): Promise<string> {
  const ref = String(given).trim();
  if (!isEmail(ref)) return resourceIdSegment(ref, 'user id');
  const rows: any[] = await ctx.client.get('/v1/auth/orgs/members');
  const ids = [...new Set(rows.filter((m) => sameEmail(m.user?.email, ref)).map((m) => String(m.userId)))];
  if (!ids.length) throw new CliError(`${ref} is not a member of your organization`, 'see `pt member list`');
  // Two accounts can have one address in different case.
  if (ids.length > 1) throw new CliError(`${ids.length} members have the email ${ref}, so nothing was changed`, `use a user id: ${termSafe(ids.join(', '))}`);
  return resourceIdSegment(ids[0], 'user id');
}

/** Asks before a removal, or before making an owner. Without a terminal to ask on, only --yes goes on. */
async function sure(ctx: Ctx, args: any, question: string): Promise<void> {
  if (args.yes) return;
  if (ctx.noInput || !process.stdin.isTTY) throw new CliError('this asks first; pass --yes to confirm without a terminal', 'nothing changed');
  if (!(await confirm(question))) throw new CliError('cancelled; nothing changed');
}

const invite = defineCommand({
  meta: { name: 'invite', description: 'Invite someone to your organization by email (owners and admins).' },
  args: {
    ...GLOBAL_ARGS,
    email: { type: 'positional', required: true, description: 'Email address to invite' },
    role: { type: 'string', description: 'member (default) | admin (only an owner can invite an admin)' },
  },
  run: handler(async (ctx, args) => {
    const role = args.role ?? 'member';
    // Its 429s are the cap on pending invitations and the daily send limits: sending it again does not lift them.
    const r = await ctx.client.request('POST', '/v1/auth/orgs/members/invite', { body: { email: args.email, role }, retry429: false });
    // The API answers with the invitation this address already has, whatever role was asked for.
    if (r.role !== role) {
      throw new CliError(`${termSafe(r.email)} already has an invitation as ${termSafe(r.role)}, and it was not changed`, 'to change the role, run `pt member invites revoke` for the address, then invite it again');
    }
    // The link lets its holder join, so it is printed only for a new invitation that no email carried.
    const { id: _code, acceptUrl, ...shown } = r;
    const link = !r.emailed && !r.deduped;
    if (ctx.output !== 'table') return render(link ? { ...shown, acceptUrl } : shown, ctx.output);
    note(ctx, paint.green('✓') + ` ${r.deduped ? 'already invited' : 'invited'} ${termSafe(r.email)} as ${termSafe(r.role)}, until ${day(r.expiresAt)}`);
    if (link) process.stdout.write(termSafe(acceptUrl) + '\n');
    note(ctx, paint.dim(link ? '  no email was sent: give them this link, and nobody else'
      : r.deduped ? '  no new email was sent; for one, run `pt member invites revoke` for the address, then invite it again' : '  the invitation was sent by email'));
  }),
});

const role = defineCommand({
  meta: { name: 'role', description: "Change a member's role (owners only)." },
  args: {
    ...GLOBAL_ARGS,
    member: { type: 'positional', required: true, description: 'Email or user id' },
    role: { type: 'positional', required: true, description: 'owner | admin | member' },
    yes: { ...YES, description: 'Do not ask before making an owner' },
  },
  run: handler(async (ctx, args) => {
    const id = await resolveMemberId(ctx, args.member);
    if (args.role === 'owner') await sure(ctx, args, `make ${args.member} an owner? Owners can manage billing, members and other owners.`);
    const r = await ctx.client.patch(`/v1/auth/orgs/members/${id}`, { role: args.role });
    if (ctx.output !== 'table') return render(r, ctx.output);
    note(ctx, paint.green('✓') + ` ${args.member} is now ${args.role}`);
  }),
});

const rm = defineCommand({
  meta: { name: 'rm', description: 'Remove a member and revoke their API keys for your organization (owners and admins).' },
  args: { ...GLOBAL_ARGS, member: { type: 'positional', required: true, description: 'Email or user id' }, yes: YES },
  run: handler(async (ctx, args) => {
    const id = await resolveMemberId(ctx, args.member);
    await sure(ctx, args, `remove ${args.member} from your organization and revoke their API keys for it?`);
    const r = await ctx.client.del(`/v1/auth/orgs/members/${id}`);
    if (ctx.output !== 'table') return render(r, ctx.output);
    note(ctx, paint.green('✓') + ` removed ${args.member}`);
  }),
});

/** The API keeps an invitation nobody answered as pending after its end; it can no longer be accepted. */
const inviteStatus = (r: any) => (r.status === 'pending' && Date.parse(r.expiresAt) <= Date.now() ? 'expired' : r.status);

const INVITE_COLS: Column[] = [
  { key: 'email' },
  { key: 'role', get: (r) => r.role || 'member' },
  { key: 'status', get: inviteStatus, color: (r) => (inviteStatus(r) === 'pending' ? paint.yellow : inviteStatus(r) === 'accepted' ? paint.green : paint.dim) },
  { key: 'expires', get: (r) => day(r.expiresAt) },
];

const invitesList = defineCommand({
  meta: { name: 'list', description: 'List the invitations your organization sent (owners and admins).' },
  args: { ...GLOBAL_ARGS },
  run: handler(async (ctx) => {
    const rows: any[] = await ctx.client.get('/v1/auth/orgs/invites');
    // An invitation's id is the code that accepts it, so no output format prints it.
    render(rows.map(({ id: _code, ...r }) => r), ctx.output, INVITE_COLS);
  }),
});

const invitesRevoke = defineCommand({
  meta: { name: 'revoke', description: 'Revoke every pending invitation of an email address (owners and admins).' },
  args: { ...GLOBAL_ARGS, email: { type: 'positional', required: true, description: 'Email address that was invited' }, yes: YES },
  run: handler(async (ctx, args) => {
    const email = String(args.email).trim();
    // Not repeated: what was given can be an invitation's id, which is the code that accepts it.
    if (!isEmail(email)) throw new CliError('name the invitation by its email address', 'see `pt member invites list`');
    const rows: any[] = await ctx.client.get('/v1/auth/orgs/invites');
    const live = rows.filter((r) => inviteStatus(r) === 'pending' && sameEmail(r.email, email))
      .map((r) => ({ id: resourceIdSegment(r.id, 'invitation id'), role: termSafe(r.role || 'member') }));
    if (!live.length) throw new CliError(`${email} has no pending invitation`, 'see `pt member invites list`');
    // One address can have several. Their ids cannot be shown to choose between them, so it is all of them.
    const count = `${live.length} pending invitation${live.length > 1 ? 's' : ''}`;
    await sure(ctx, args, `revoke ${count} of ${email} (${live.map((i) => i.role).join(', ')})?`);
    const failed: Array<{ role: string; error: string }> = [];
    let alreadyGone = 0;
    // An answer can hold an id outside of a path, where the client does not look for it.
    const ids = live.map((i) => i.id).sort().reverse();   // one that starts with another goes first
    const said = (s: string) => termSafe(ids.reduce((t, id) => t.replaceAll(id, '[redacted]'), s));
    for (const { id, role } of live) {
      // Each is its own: one that was accepted in the meantime does not keep the others.
      try { await ctx.client.del(`/v1/auth/orgs/invites/${id}`); }
      catch (e) {
        // It was in the list just now: someone else took it back, or this request did and was sent again after its answer was lost.
        if (e instanceof ApiError && e.status === 404 && e.code === 'invite_not_found') { alreadyGone++; continue; }
        failed.push({ role, error: e instanceof ApiError ? `${e.status ? `(${e.status}) ` : ''}${said(e.message)}${e.code ? ` [${said(String(e.code))}]` : ''}` : 'its answer could not be read' });
      }
    }
    const revoked = live.length - failed.length - alreadyGone;
    const done = `revoked ${revoked === live.length ? '' : `${revoked} of `}${count} of ${email}${alreadyGone ? `, ${alreadyGone} already gone` : ''}`;
    if (ctx.output !== 'table') render({ ok: !failed.length, revoked, alreadyGone, failed }, ctx.output);
    if (failed.length) {
      throw new CliError(`${done}; not revoked: ${failed.map((f) => `${f.role}: ${f.error}`).join('; ')}`, 'see `pt member invites list`');
    }
    if (ctx.output === 'table') note(ctx, paint.green('✓') + ` ${done}`);
  }),
});

const invites = defineCommand({
  meta: { name: 'invites', description: 'Manage the invitations your organization sent.' },
  subCommands: { list: invitesList, ls: invitesList, revoke: invitesRevoke, rm: invitesRevoke },
});

const memberCommand = defineCommand({
  meta: { name: 'member', description: 'Manage the members of your organization.' },
  subCommands: { list, ls: list, invite, role, rm, delete: rm, invites },
});
export const memberListing = listing('member', memberCommand);
/** The `pt member` command a line names, ready to run; null when the line is for another command. */
export const readMember = (words: string[], others: string[]): Typed | null => readStrict(words, 'member', memberCommand, others);
