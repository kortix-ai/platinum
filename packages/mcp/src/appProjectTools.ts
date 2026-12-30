// Project tools: apps that belong together (/v1/apps/projects). Beside
// appTools.ts, with its rules: errors by code, answers within the budget, none
// under --confine-sandbox. app_deploy's project_id puts an app in one.
//
// Groups: read = app_projects_list, app_project_get; manage = app_project_save
// and app_project_delete. None of them deploys anything.

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { PlatinumError, type AppProject, type Platinum } from '@platinum-dev/sdk';
import { answer, errResult, namesLine, projectIdSchema, refuse, type Permission } from './appTools.js';

const projectOut = { project_id: z.string(), name: z.string(), apps: z.array(z.object({ app_id: z.string(), slug: z.string() })) };

const view = (p: AppProject) => ({ project_id: p.id, name: p.name, apps: (p.apps ?? []).map((a) => ({ app_id: a.id, slug: a.slug })) });
type View = ReturnType<typeof view>;
const headLine = (v: View) => `${v.project_id}  ${v.name}  apps: ${namesLine(v.apps.map((a) => `${a.slug} (${a.app_id})`), 2_000)}`;
/** An error, and for an API without projects what it really means: it takes the word for an app's id. */
const failed = (e: unknown) => errResult(e instanceof PlatinumError && e.status === 404 && e.code !== 'project_not_found'
  ? refuse('this API has no projects yet, or this organization has no apps') : e);

export function registerAppProjectTools(server: McpServer, client: Platinum, opts: { can: (p: Permission) => boolean }): void {
  const { can } = opts;

  if (can('read')) server.registerTool('app_projects_list', {
    title: 'List app projects',
    description: "List the organization's projects: apps that belong together. Each with its apps.",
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
    description: 'One project and its apps.',
    inputSchema: { project_id: projectIdSchema },
    outputSchema: { ...projectOut, truncated: z.boolean() },
    annotations: { readOnlyHint: true },
  }, async ({ project_id }) => {
    try {
      const v = view(await client.apps.projects.get(project_id));
      return answer([headLine(v)], v, ['apps']);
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

  if (can('manage')) server.registerTool('app_project_delete', {
    title: 'Delete app project',
    description: 'Delete a project that has no apps. It never deletes an app: one that still has apps is refused.',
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
