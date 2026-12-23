// `pt runner disks`: the sticky disks that keep a repository's build caches between GitHub Actions jobs
// (GET /v1/runners/sticky, DELETE /v1/runners/sticky/disks/:id).
import { defineCommand } from 'citty';
import { confirm, GLOBAL_ARGS, handler, note, resourceIdSegment } from '../util';
import { paint, render, termSafe, type Column } from '../output';
import { CliError } from '../context';
import { when } from './runnerRuns';

const COLUMNS: Column[] = [
  { key: 'id' }, { key: 'repo' }, { key: 'key' }, { key: 'version', get: (r) => r.generation },
  { key: 'saved', header: 'saved (utc)', get: (r) => when(r.committed_at) }, { key: 'used', header: 'last used (utc)', get: (r) => when(r.last_used_at) },
];

const ls = defineCommand({
  meta: { name: 'ls', description: "List the organization's sticky disks, the last used first." },
  args: { ...GLOBAL_ARGS },
  run: handler(async (ctx) => {
    const r = await ctx.client.get('/v1/runners/sticky');
    render(ctx.output === 'table' ? r.disks : r, ctx.output, COLUMNS);
  }),
});

const rm = defineCommand({
  meta: { name: 'rm', description: "Delete a sticky disk (owner or admin): its repository's next job starts with an empty one." },
  args: {
    ...GLOBAL_ARGS,
    id: { type: 'positional', required: true, description: 'Disk id (rsd_…), as `pt runner disks ls` prints it' },
    yes: { type: 'boolean', alias: 'y', description: 'Do not ask first' },
  },
  run: handler(async (ctx, args) => {
    const id = resourceIdSegment(args.id, 'disk id');
    if (!/^rsd_./.test(id)) throw new CliError('that is not a sticky disk id (rsd_…)', '`pt runner disks ls` prints the ids');
    if (!args.yes) {
      if (ctx.noInput || !process.stdin.isTTY) throw new CliError('deleting a sticky disk asks first; pass --yes to confirm without a terminal', 'nothing was deleted');
      const d = (await ctx.client.get('/v1/runners/sticky')).disks.find((x: any) => x.id === id);
      if (!d) throw new CliError(`this organization has no sticky disk ${id}`, '`pt runner disks ls` prints the ids');
      process.stderr.write('The next job that uses it starts with an empty disk. Jobs running now keep their copy, but its changes will not be saved.\n');
      if (!(await confirm(`Delete sticky disk ${id} (${termSafe(d.repo)}, key ${termSafe(d.key)})?`))) throw new CliError('cancelled; nothing was deleted');
    }
    const r = await ctx.client.del(`/v1/runners/sticky/disks/${id}`);
    if (ctx.output !== 'table') return render(r, ctx.output);
    note(ctx, `${paint.green('✓')} ${id} deleted`);
  }),
});

export const disks = defineCommand({
  meta: { name: 'disks', description: "Sticky disks: a repository's build caches, kept between GitHub Actions jobs." },
  subCommands: { ls, list: ls, rm, delete: rm },
});
