// `pt app project`: apps that belong together, and the variables that all of them are given.
import { defineCommand } from 'citty';
import { GLOBAL_ARGS, handler, note } from '../util';
import { render, paint, termLines, type Column } from '../output';
import { CliError } from '../context';
import { ENV_ARGS, envEdit, saySet } from './appEnvFile';

type AppIn = { id: string; slug: string; name: string | null; changes_not_deployed?: boolean };
/** No `apps` from a server that takes no app into one yet, and no variables from one that shares none. */
type Project = { id: string; name: string; apps?: AppIn[]; runtime_env?: Record<string, unknown>; build_env?: Record<string, unknown> };
type Deployed = { deployments: { app_id: string; slug: string; deployment: { seq: number } }[]; refused: { app_id: string; slug: string; error: string }[]; next?: string };

const ID = { id: { type: 'positional', required: true, description: 'Project id, from `pt app project ls`' } } as const;
const at = (id: string, rest = '') => `/v1/apps/projects/${id}${rest}`;
const COLS: Column[] = [{ key: 'name' }, { key: 'apps', get: (p) => p.apps?.map((a: AppIn) => a.slug).join(', ') || '-' }, { key: 'id' }];
/** An older server takes the word for an app's id, and one without apps has no such route. */
export const orNoProjects = (e: any): never => { throw e?.status === 404 && e.body?.code !== 'project_not_found' ? new CliError('this server has no projects yet, or this organization has no apps') : e; };

const ls = defineCommand({
  meta: { name: 'ls', description: 'List the projects, each with its apps.' },
  args: { ...GLOBAL_ARGS },
  run: handler(async (ctx) => render(await ctx.client.get('/v1/apps/projects').catch(orNoProjects), ctx.output, COLS)),
});
const get = defineCommand({
  meta: { name: 'get', description: 'Show one project: its variables, its apps, and which of those an edit still waits for.' },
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
const env = defineCommand({
  meta: { name: 'env', description: 'Show, set or remove the variables that every app of a project is given. An app\'s own value wins. Deploys nothing: `pt app project deploy` does. Whoever can deploy an app can put one in the project, and its code can read them, the secret ones too.' },
  args: { ...GLOBAL_ARGS, ...ID, ...ENV_ARGS, build: { type: 'boolean', description: 'The variables of the build, in place of those of the running app' } },
  run: handler(async (ctx, args) => {
    const kind = args.build ? 'build_env' : 'runtime_env', edit = await envEdit(ctx, args, 'app project env PROJECT_ID --secret KEY');
    const p: Project = await (edit ? ctx.client.patch(at(args.id), { env_mode: 'merge', [kind]: edit.env }) : ctx.client.get(at(args.id))).catch(orNoProjects);
    if (!p[kind]) throw new CliError('this server cannot share variables in a project yet', 'update the server');
    if (!edit) return render(p[kind], ctx.output);
    const wait = (p.apps ?? []).filter((a) => a.changes_not_deployed);
    note(ctx, paint.green('✓') + ' saved');
    saySet(ctx, args, edit.fromFile, edit.env);
    if (wait.length) note(ctx, paint.yellow('•') + ` not deployed yet to ${wait.map((a) => a.slug).join(', ')}: pt app project deploy ${p.id}`);
  }),
});
const deploy = defineCommand({
  meta: { name: 'deploy', description: 'Deploy the apps of a project that run without its last edit, each with the code it has. Stopped apps are left alone.' },
  args: { ...GLOBAL_ARGS, ...ID },
  run: handler(async (ctx, args) => {
    const all: Deployed = { deployments: [], refused: [] };
    let after: string | undefined, ended = false;
    try {
      // One call asks so many apps, and says after which the next goes on. All refused is a 409, with the same answer.
      do {
        const r: Deployed = await ctx.client.post(at(args.id, `/deploy${after ? `?after=${encodeURIComponent(after)}` : ''}`), {}).catch((e: any) => (e?.status === 409 && Array.isArray(e.body?.refused) ? e.body : orNoProjects(e)));
        for (const d of r.deployments) note(ctx, paint.green('✓') + ` ${d.slug}: deploying release ${d.deployment.seq}`);
        for (const d of r.refused) note(ctx, paint.red('✗') + ` ${d.slug}: ${termLines(d.error)}`);
        all.deployments.push(...r.deployments); all.refused.push(...r.refused);
        after = r.next;
      } while (after);
      ended = true;
      if (!all.deployments.length && !all.refused.length) note(ctx, 'nothing to deploy: no running app waits for an edit');
    } finally {
      // Also of a call that failed after others: what they deployed is deployed.
      if (all.deployments.length) note(ctx, paint.dim(`  how each goes: pt app deployments ${all.deployments[0]!.app_id}`));
      if (ctx.output !== 'table' && (ended || all.deployments.length || all.refused.length)) render(all, ctx.output);
    }
    if (all.refused.length) process.exitCode = 1;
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
  meta: { name: 'project', description: 'Group apps that belong together, and give them variables they share.' },
  subCommands: { ls, list: ls, get, create, rename, env, deploy, rm, delete: rm },
});
