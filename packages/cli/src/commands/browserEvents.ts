// `pt browser events [id]`: browser lifecycle events of the last 7 days, oldest first
// (GET /v1/browsers/:id/events, or GET /v1/browsers/events without an id). Composed into
// `pt browser` in main.ts.
import { defineCommand } from 'citty';
import { GLOBAL_ARGS, handler, note, resourceIdSegment } from '../util';
import { render, paint, termSafe, type Column } from '../output';

const EVENT_COLS: Column[] = [
  { key: 'occurred_at' },
  { key: 'browser', get: (r) => r.browser_id },
  { key: 'seq' },
  { key: 'type', get: (r) => (r.type === 'browser.failed' ? paint.red(r.type) : String(r.type)) },
  { key: 'status' },
  { key: 'reason', get: (r) => (r.reason ? termSafe(String(r.reason)) : '-') },
];

export const browserEventsCommand = defineCommand({
  meta: { name: 'events', description: 'Show browser lifecycle events of the last 7 days, oldest first. Without an id, every browser\'s.' },
  args: {
    ...GLOBAL_ARGS,
    id: { type: 'positional', required: false, description: 'Browser id (brw_…); omit for every browser' },
    since: { type: 'string', description: 'Only events at or after this ISO 8601 time' },
    limit: { type: 'string', empty: true, description: 'Page size (1-200, default 50)' },
    cursor: { type: 'string', empty: true, description: 'next_cursor from the previous page' },
  },
  run: handler(async (ctx, args) => {
    const path = args.id ? `/v1/browsers/${resourceIdSegment(String(args.id), 'browser id')}/events` : '/v1/browsers/events';
    const r = await ctx.client.get(path, { limit: args.limit || undefined, cursor: args.cursor || undefined, since: args.since });
    render(ctx.output === 'table' ? r.rows : r, ctx.output, EVENT_COLS);
    // stdout stays the table alone, so it pipes; the next page goes to stderr.
    if (ctx.output === 'table' && r?.next_cursor) note(ctx, `more events; next page: --cursor ${r.next_cursor}`);
  }),
});
