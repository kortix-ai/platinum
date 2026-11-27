import { defineCommand } from 'citty';
import { CliError } from '../context';
import { GLOBAL_ARGS, handler } from '../util';
import { render, paint, type Column } from '../output';

const TIME = (iso?: string) => (iso ? String(iso).replace('T', ' ').slice(0, 19) : '-');
const COLS: Column[] = [
  { key: 'time', get: (r) => TIME(r.createdAt || r.created_at) },
  { key: 'action' },
  { key: 'status', get: (r) => { const s = r.status || 'ok'; return /deny|error|fail/.test(String(s)) ? paint.red(s) : paint.green(s); } },
  { key: 'actor', get: (r) => r.actorEmail || r.actorName || r.actorType || r.actorUserId || '-' },
  { key: 'resource', get: (r) => [r.resourceType, r.resourceId].filter(Boolean).join(':') || '-' },
];

// The statuses the API filters on. It ignores any other value and lists every
// event, so a typo looked like a filter that matched everything.
const STATUSES = ['ok', 'denied', 'error'];

// Audit log is owner/admin only. Filter by action prefix, actor, or status.
const list = defineCommand({
  meta: { name: 'list', description: 'List audit-log events (owner/admin only).' },
  args: {
    ...GLOBAL_ARGS,
    action: { type: 'string', description: 'Filter by action prefix, e.g. "sandbox."' },
    actor: { type: 'string', description: 'Filter by actor user id' },
    status: { type: 'string', description: 'Filter by status (ok, denied, error)' },
    limit: { type: 'string', description: 'Max rows (default 50, max 200)' },
  },
  run: handler(async (ctx, args) => {
    const q: Record<string, unknown> = { limit: args.limit || '50' };
    if (args.action) q.action = args.action;
    if (args.actor) q.actor = args.actor;
    if (args.status) {
      if (!STATUSES.includes(String(args.status))) throw new CliError(`unknown status: ${args.status}`, `one of: ${STATUSES.join(', ')}`);
      q.status = args.status;
    }
    const r = await ctx.client.get('/v1/audit', q);
    render(r.rows ?? r, ctx.output, COLS);
  }),
});

export const auditCommand = defineCommand({
  meta: { name: 'audit', description: 'Read the org audit log.' },
  subCommands: { list, ls: list },
});
