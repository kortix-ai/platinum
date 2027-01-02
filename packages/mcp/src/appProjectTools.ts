// Project tools: apps that belong together, and the variables each of them is
// given (/v1/apps/projects). Beside appTools.ts, with its rules: a variable by
// its key and never its value, errors by code, answers within the budget, none
// under --confine-sandbox. app_deploy's project_id puts an app in one.
//
// Groups: read = app_projects_list, app_project_get; write = app_project_env,
// which deploys nothing; manage = app_project_save, app_project_deploy (makes
// releases, which bill) and app_project_delete.

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { PlatinumError, type AppProject, type AppProjectSummary, type Platinum } from '@platinum-dev/sdk';
import {
  answer, appErrorText, envDelta, envKey, envKeys, envSet, errResult, firstIssue, keysLine, namesLine, projectIdSchema, refLine, refOf, refOut, refuse, type Permission,
} from './appTools.js';

const keysOut = z.record(z.string(), z.enum(['secret', 'plain']));
const inProject = z.object({ app_id: z.string(), slug: z.string(), changes_not_deployed: z.boolean().optional() });
const projectOut = { project_id: z.string(), name: z.string(), apps: z.array(inProject), runtime_env: keysOut, build_env: keysOut };

function view(p: AppProject | AppProjectSummary) {
  return {
    project_id: p.id, name: p.name, runtime_env: envKeys(p.runtime_env), build_env: envKeys(p.build_env),
    apps: (p.apps ?? []).map((a) => ({ app_id: a.id, slug: a.slug, ...('changes_not_deployed' in a ? { changes_not_deployed: a.changes_not_deployed } : {}) })),
  };
}
type View = ReturnType<typeof view>;
const headLine = (v: View) => `${v.project_id}  ${v.name}  apps: ${namesLine(v.apps.map((a) => `${a.slug} (${a.app_id})`), 2_000)}`;
/** Which running apps an edit of the project is not in yet. */
function waitLines(v: View): string[] {
  const wait = v.apps.filter((a) => a.changes_not_deployed).map((a) => a.slug);
  return wait.length ? [`not deployed yet to: ${namesLine(wait)}. app_project_deploy deploys them`] : [];
}
/** An error, and for an API without projects what it really means: it takes the word for an app's id. */
const failed = (e: unknown) => errResult(e instanceof PlatinumError && e.status === 404 && e.code !== 'project_not_found'
  ? refuse('this API has no projects yet, or this organization has no apps') : e);

export function registerAppProjectTools(server: McpServer, client: Platinum, opts: { can: (p: Permission) => boolean }): void {
  const { can } = opts;

  if (can('read')) server.registerTool('app_projects_list', {
    title: 'List app projects',
    description: "List the organization's projects: apps that belong together and share variables. Each with its apps and the KEY NAMES of what it shares.",
    inputSchema: {},
    outputSchema: { projects: z.array(z.object(projectOut)), truncated: z.boolean() },
    annotations: { readOnlyHint: true },
  }, async () => {
    try {
      return answer((shown) => [
        ...(shown.projects.length ? shown.projects.map(headLine) : ['(no projects)']),
        ...(shown.truncated ? [`[… only the first ${shown.projects.length} projects shown]`] : []),
      ], { projects: (await client.apps.projects.list()).map(view) }, ['projects']);
    } catch (e) { return failed(e); }
  });

  if (can('read')) server.registerTool('app_project_get', {
    title: 'Get app project',
    description: 'One project: its apps, which of them run without an edit of the project or of their own, and the KEY NAMES of the variables it shares (values are never shown).',
    inputSchema: { project_id: projectIdSchema },
    outputSchema: { ...projectOut, truncated: z.boolean() },
    annotations: { readOnlyHint: true },
  }, async ({ project_id }) => {
    try {
      const v = view(await client.apps.projects.get(project_id));
      return answer([headLine(v), `runtime_env: ${keysLine(v.runtime_env)}`, `build_env: ${keysLine(v.build_env)}`, ...waitLines(v)], v, ['apps', 'runtime_env', 'build_env']);
    } catch (e) { return failed(e); }
  });

  if (can('write')) server.registerTool('app_project_env', {
    title: 'Set shared variables',
    description:
      'Set or remove the runtime (default) or build variables that every app of a project is given; only the keys named change, and an '
      + "app's own value wins. It deploys NOTHING: an app has the edit from its next release on, and the answer names those that run "
      + 'without it. Mark a value secret to store it encrypted: no tool or API answer ever shows a value again, only its key. The code of every app in the project can read it, and '
      + 'whoever can deploy an app can put one there.',
    inputSchema: {
      project_id: projectIdSchema,
      target: z.enum(['runtime', 'build']).default('runtime').describe('runtime_env (the running apps) or build_env (their builds).'),
      set: envSet.optional(),
      unset: firstIssue(z.array(envKey).max(200)).optional().describe('Keys to remove.'),
    },
    outputSchema: { project_id: z.string(), target: z.string(), keys: keysOut, not_deployed_to: z.array(z.string()), truncated: z.boolean() },
    annotations: { destructiveHint: true, idempotentHint: true },
  }, async ({ project_id, target, set, unset }) => {
    try {
      const both = (unset ?? []).filter((k) => set && Object.hasOwn(set, k));
      if (both.length) throw refuse(`a key cannot be both set and unset: ${namesLine(both)}`);
      const edit = envDelta(set, unset);
      if (!Object.keys(edit).length) throw refuse('nothing to change: name at least one key in set or unset');
      const field = target === 'build' ? 'build_env' : 'runtime_env';
      const v = view(await client.apps.projects.update(project_id, { env_mode: 'merge', [field]: edit }));
      return answer([`saved ${field} of ${v.name} (${project_id}); nothing was deployed`, `keys now: ${keysLine(v[field])}`, ...waitLines(v)],
        { project_id, target, keys: v[field], not_deployed_to: v.apps.filter((a) => a.changes_not_deployed).map((a) => a.app_id) }, ['keys', 'not_deployed_to']);
    } catch (e) { return failed(e); }
  });

  if (can('manage')) server.registerTool('app_project_save', {
    title: 'Create or rename app project',
    description: 'Without project_id: create a project. With it: give that project another name. Put an app in it with app_deploy and its project_id.',
    inputSchema: { project_id: projectIdSchema.optional(), name: z.string().trim().min(1).max(64).describe('A name no other project of the organization has.') },
    outputSchema: { project_id: z.string(), name: z.string(), created: z.boolean() },
    annotations: { destructiveHint: false, idempotentHint: false },
  }, async ({ project_id, name }) => {
    try {
      const p = project_id ? await client.apps.projects.update(project_id, { name }) : await client.apps.projects.create({ name });
      return answer([project_id ? `${p.id} is ${p.name} now` : `created ${p.id} (${p.name})`], { project_id: p.id, name: p.name, created: !project_id });
    } catch (e) { return failed(e); }
  });

  if (can('manage')) server.registerTool('app_project_deploy', {
    title: 'Deploy app project',
    description: 'Deploy the running apps of a project that an edit waits for, each with the code it has: one whose saved source is not what it runs is refused, deploy it with app_deploy. Others, stopped ones too, are left alone. '
      + 'One that is refused does not keep the others back. Follow a release with app_status / app_logs.',
    inputSchema: { project_id: projectIdSchema, after: z.string().min(1).max(64).regex(/^[a-z0-9-]+$/, 'lowercase letters, digits and hyphens').optional().describe('`next` of the answer before, where that had one: one call asks a limited number of apps.') },
    outputSchema: {
      project_id: z.string(), deployments: z.array(z.object({ app_id: z.string(), slug: z.string(), deployment: refOut })),
      refused: z.array(z.object({ app_id: z.string(), slug: z.string(), code: z.string() })), not_asked: z.number().optional(), next: z.string().optional(), truncated: z.boolean(),
    },
    annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: true },
  }, async ({ project_id, after }) => {
    try {
      const r = await client.apps.projects.deploy(project_id, { after });
      const deployments = r.deployments.map((d) => ({ app_id: d.app_id, slug: d.slug, deployment: refOf(d.deployment) }));
      const refused = r.refused.map(({ app_id, slug, code }) => ({ app_id, slug, code: appErrorText(code) ? code : 'refused' }));
      const said = answer([
        ...deployments.map((d) => `deploying ${d.slug} (${d.app_id}): ${refLine(d.deployment)}`),
        ...refused.map((d) => `NOT deployed, ${d.slug} (${d.app_id}): ${appErrorText(d.code) ?? 'the call was refused'}`),
        ...(deployments.length || refused.length ? [] : ['nothing to deploy: no running app waits for an edit']),
        ...(r.next ? [`the most for one call: ${r.not_asked ?? 'some'} more apps were not asked yet, call it again with after: ${r.next}`] : []),
      ], { project_id, deployments, refused, ...(r.next ? { not_asked: r.not_asked, next: r.next } : {}) }, ['deployments', 'refused']);
      return refused.length ? { ...said, isError: true } : said;
    } catch (e) { return failed(e); }
  });

  if (can('manage')) server.registerTool('app_project_delete', {
    title: 'Delete app project',
    description: 'Delete a project that has no apps, with the variables it shares. It never deletes an app: one that still has apps is refused.',
    inputSchema: { project_id: projectIdSchema },
    outputSchema: { project_id: z.string(), deleted: z.boolean() },
    annotations: { destructiveHint: true, idempotentHint: true },
  }, async ({ project_id }) => {
    try {
      const r = await client.apps.projects.delete(project_id);
      return answer([`deleted project ${project_id}`], { project_id, deleted: r.deleted === true });
    } catch (e) { return failed(e); }
  });
}
