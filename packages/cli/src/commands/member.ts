import { defineCommand } from 'citty';
import { GLOBAL_ARGS, handler } from '../util';
import { render, paint, type Column } from '../output';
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

const invites = defineCommand({
  meta: { name: 'invites', description: 'Manage the invitations your organization sent.' },
  subCommands: { list: invitesList, ls: invitesList },
});

const memberCommand = defineCommand({
  meta: { name: 'member', description: 'Manage the members of your organization.' },
  subCommands: { list, ls: list, invites },
});
export const memberListing = listing('member', memberCommand);
/** The `pt member` command a line names, ready to run; null when the line is for another command. */
export const readMember = (words: string[], others: string[]): Typed | null => readStrict(words, 'member', memberCommand, others);
