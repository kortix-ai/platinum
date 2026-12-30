// `pt app project`: apps that belong together.
import { defineCommand } from 'citty';
import { GLOBAL_ARGS, handler, note } from '../util';
import { render, paint, type Column } from '../output';
import { CliError } from '../context';

type AppIn = { id: string; slug: string; name: string | null };
/** No `apps` from a server that takes no app into one yet. */
type Project = { id: string; name: string; apps?: AppIn[] };

const ID = { id: { type: 'positional', required: true, description: 'Project id, from `pt app project ls`' } } as const;
const at = (id: string) => `/v1/apps/projects/${id}`;
const COLS: Column[] = [{ key: 'name' }, { key: 'apps', get: (p) => p.apps?.map((a: AppIn) => a.slug).join(', ') || '-' }, { key: 'id' }];
/** An older server takes the word for an app's id, and one without apps has no such route. */
export const orNoProjects = (e: any): never => { throw e?.status === 404 && e.body?.code !== 'project_not_found' ? new CliError('this server has no projects yet, or this organization has no apps') : e; };

const ls = defineCommand({
  meta: { name: 'ls', description: 'List the projects, each with its apps.' },
  args: { ...GLOBAL_ARGS },
  run: handler(async (ctx) => render(await ctx.client.get('/v1/apps/projects').catch(orNoProjects), ctx.output, COLS)),
});
const get = defineCommand({
  meta: { name: 'get', description: 'Show one project and its apps.' },
  args: { ...GLOBAL_ARGS, ...ID },
  run: handler(async (ctx, args) => render(await ctx.client.get(at(args.id)).catch(orNoProjects), ctx.output)),
});
const create = defineCommand({
  meta: { name: 'create', description: 'Create a project. Put an app in it with `pt app set APP_ID --project PROJECT_ID`.' },
  args: { ...GLOBAL_ARGS, name: { type: 'positional', required: true, description: 'A name no other project of the organization has' } },
  run: handler(async (ctx, args) => {
    const p: Project = await ctx.client.post('/v1/apps/projects', { name: args.name }).catch(orNoProjects);
    note(ctx, paint.green('✓') + ` created ${p.name} → ${p.id}`);
    render(p, ctx.output);
  }, { resourceIds: false }),
});
const rename = defineCommand({
  meta: { name: 'rename', description: 'Give a project another name.' },
  args: { ...GLOBAL_ARGS, ...ID, name: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => {
    const p: Project = await ctx.client.patch(at(args.id), { name: args.name }).catch(orNoProjects);
    note(ctx, paint.green('✓') + ` it is ${p.name} now`);
  }),
});
const rm = defineCommand({
  meta: { name: 'rm', description: 'Delete a project that has no apps. To take an app out: `pt app set APP_ID --clear-project`.' },
  args: { ...GLOBAL_ARGS, ...ID },
  run: handler(async (ctx, args) => {
    await ctx.client.del(at(args.id)).catch((e: any) => {
      if (e?.body?.code === 'project_has_apps') throw new CliError(e.message, `its apps: ${e.body.apps.join(', ')}. To take one out: pt app set APP_ID --clear-project`);
      return orNoProjects(e);
    });
    note(ctx, paint.green('✓') + ` deleted ${args.id}`);
  }),
});

export const project = defineCommand({
  meta: { name: 'project', description: 'Group apps that belong together.' },
  subCommands: { ls, list: ls, get, create, rename, rm, delete: rm },
});
