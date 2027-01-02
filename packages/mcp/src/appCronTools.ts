// Cron tools: the commands an app runs on a schedule (/v1/apps/:id/crons). Beside appTools.ts, with its rules: errors by
// code, answers within the budget, none under --confine-sandbox. What a run printed, and why one did not run, is shown as
// app_exec shows a command's: with the credentials of any URL taken out.
//
// Groups: read = app_crons, app_cron_runs; manage = app_cron_set, app_cron_run and app_cron_delete, for a job starts VMs
// that are charged, and runs what it is given with the app's variables.

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { AppCron, AppCronRun, Platinum } from '@platinum-dev/sdk';
import { ID_RE, answer, appIdSchema, budgeted, errResult, firstIssue, fitEnd, refuse, scrubLogText, type Permission } from './appTools.js';

const cronIdSchema = z.string().min(1).max(128).regex(ID_RE, 'invalid cron job id').describe('Cron job id (crn_…), from app_crons.');
const runOut = z.object({
  run_id: z.string(), status: z.string(), scheduled_at: z.string(), started_at: z.string().nullable(), finished_at: z.string().nullable(),
  exit_code: z.number().int().nullable(), release: z.number().nullable(), why: z.string().nullable(), times: z.number(), cleaning_up: z.boolean(),
});
const cronOut = z.object({
  cron_id: z.string(), name: z.string(), schedule: z.string(), timezone: z.string(), command: z.array(z.string()), timeout_s: z.number(),
  enabled: z.boolean(), next_run_at: z.string().nullable(), last_run: runOut.nullable(),
});

const runView = (r: AppCronRun) => ({
  run_id: r.id, status: String(r.status), scheduled_at: r.scheduled_at, started_at: r.started_at, finished_at: r.finished_at,
  exit_code: r.exit_code, release: r.release, why: r.error === null ? null : scrubLogText(r.error).slice(0, 500), times: r.times, cleaning_up: !!r.cleaning_up,
});
const cronView = (c: AppCron) => ({
  cron_id: c.id, name: c.name, schedule: c.schedule, timezone: c.timezone, command: c.command.map(scrubLogText), timeout_s: c.timeout_s,
  enabled: c.enabled, next_run_at: c.next_run_at, last_run: c.last_run ? runView(c.last_run) : null,
});
const runLine = (r: ReturnType<typeof runView>) =>
  `${r.scheduled_at}  ${r.status}${r.exit_code === null ? '' : ` (exit ${r.exit_code})`}${r.why ? `: ${r.why}` : ''}${r.times > 1 ? ` (${r.times} times in a row)` : ''}${r.cleaning_up ? ', its VM has not ended yet' : ''}  ${r.run_id}`;
const cronLines = (c: ReturnType<typeof cronView>) => [
  `${c.name} (${c.cron_id}): ${c.schedule} ${c.timezone}, ${!c.enabled ? 'turned off' : c.next_run_at ? `next at ${c.next_run_at}` : 'the app is stopped'}`,
  `  runs ${JSON.stringify(c.command)}, at most ${c.timeout_s} s`, ...(c.last_run ? [`  last: ${runLine(c.last_run)}`] : []),
];

export function registerAppCronTools(server: McpServer, client: Platinum, opts: { can: (p: Permission) => boolean }): void {
  const { can } = opts, { crons } = client.apps;

  if (can('read')) server.registerTool('app_crons', {
    title: 'List app cron jobs',
    description: 'The commands an app runs on a schedule: when each is next due and how its last run ended.',
    inputSchema: { app_id: appIdSchema },
    outputSchema: { app_id: z.string(), crons: z.array(cronOut), truncated: z.boolean() },
    annotations: { readOnlyHint: true },
  }, async ({ app_id }) => {
    try {
      const all = (await crons.list(app_id)).map(cronView);
      return answer((shown) => [
        ...(all.length ? shown.crons.flatMap(cronLines) : ['(no cron jobs)']), ...(shown.truncated ? [`[… only the first ${shown.crons.length} shown]`] : []),
      ], { app_id, crons: all }, ['crons']);
    } catch (e) { return errResult(e, app_id); }
  });

  if (can('read')) server.registerTool('app_cron_runs', {
    title: 'App cron job runs',
    description: 'Without run_id: the last runs of a cron job, newest first (50 at most, of 30 days). With run_id: that run and the end of what it printed '
      + '(16 KiB at most), once it has ended. The output may be sensitive: taking credentials out of URLs in it is best effort.',
    inputSchema: { app_id: appIdSchema, cron_id: cronIdSchema, run_id: z.string().min(1).max(128).regex(ID_RE, 'invalid run id').optional() },
    outputSchema: { app_id: z.string(), cron_id: z.string(), runs: z.array(runOut), output: z.string().nullable(), truncated: z.boolean() },
    annotations: { readOnlyHint: true },
  }, async ({ app_id, cron_id, run_id }) => {
    try {
      if (run_id === undefined) {
        const runs = (await crons.runs(app_id, cron_id)).map(runView);
        return answer((shown) => [...(runs.length ? shown.runs.map(runLine) : ['(it has not run yet)']), ...(shown.truncated ? [`[… only the newest ${shown.runs.length} shown]`] : [])],
          { app_id, cron_id, runs, output: null as string | null }, ['runs']);
      }
      const r = await crons.getRun(app_id, cron_id, run_id), run = runView(r), all = r.output === null ? null : scrubLogText(r.output);
      return budgeted((room) => {
        const output = all === null ? null : fitEnd(all, room), truncated = output !== all;
        return {
          content: [{ type: 'text', text: [runLine(run), ...(truncated ? ['[… the start is cut; the end follows]'] : []), output || (run.status === 'running' ? '(it is still running)' : '(no output)')].join('\n') }],
          structuredContent: { app_id, cron_id, runs: [run], output, truncated },
        };
      });
    } catch (e) { return errResult(e, app_id); }
  });

  if (can('manage')) server.registerTool('app_cron_set', {
    title: 'Set app cron job',
    description: "Without cron_id: make a cron job, which needs name, schedule and command. With cron_id: change what is given. Each run has a VM of its own, made from the app's "
      + 'live release with its variables and shared volumes, and is charged as one; it runs while the app sleeps, not while it is stopped. One run of a job at a time: what is due meanwhile is skipped. A change is for the next run, not for one under way.',
    inputSchema: {
      app_id: appIdSchema, cron_id: cronIdSchema.optional(),
      name: z.string().regex(/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/, 'lowercase letters, digits and dashes, at most 63').optional(),
      schedule: z.string().min(1).max(200).optional().describe('Five cron fields, "30 3 * * *" for 03:30 every day, or @hourly, @daily, @weekly, @monthly, @yearly.'),
      command: firstIssue(z.array(z.string().min(1).max(4096)).min(1).max(64)).optional().describe('The program and its arguments, not a shell line: ["sh", "-c", "a | b"] for one.'),
      timezone: z.string().min(1).max(64).optional().describe('What the schedule is read in, such as Europe/Paris (default UTC).'),
      timeout_s: z.number().int().min(10).max(3600).optional().describe('Stop a run after this long (default 300).'),
      enabled: z.boolean().optional().describe('false turns it off, true on (the default).'),
    },
    outputSchema: { app_id: z.string(), cron: cronOut },
    annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: true },
  }, async ({ app_id, cron_id, name, schedule, command, timezone, timeout_s, enabled }) => {
    try {
      const more = { timezone, timeout_s, enabled };
      let c: AppCron;
      if (cron_id !== undefined) {
        const edit = { name, schedule, command, ...more };
        if (Object.values(edit).every((v) => v === undefined)) throw refuse('nothing to change: give name, schedule, command, timezone, timeout_s or enabled');
        c = await crons.update(app_id, cron_id, edit);
      } else {
        if (name === undefined || schedule === undefined || command === undefined) throw refuse('a new cron job needs name, schedule and command; to change one, give its cron_id');
        c = await crons.create(app_id, { name, schedule, command, ...more });
      }
      const cron = cronView(c);
      return answer([cron_id === undefined ? 'made:' : 'changed:', ...cronLines(cron)], { app_id, cron });
    } catch (e) { return errResult(e, app_id); }
  });

  if (can('manage')) server.registerTool('app_cron_run', {
    title: 'Run app cron job now',
    description: 'Run a cron job now, whatever its schedule says. It answers at once: app_cron_runs with the run_id says how it went and what it printed.',
    inputSchema: { app_id: appIdSchema, cron_id: cronIdSchema },
    outputSchema: { app_id: z.string(), cron_id: z.string(), run: runOut },
    annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: true },
  }, async ({ app_id, cron_id }) => {
    try {
      const run = runView(await crons.run(app_id, cron_id));
      return answer([`running: ${run.run_id}`, 'follow it with app_cron_runs'], { app_id, cron_id, run });
    } catch (e) { return errResult(e, app_id); }
  });

  if (can('manage')) server.registerTool('app_cron_delete', {
    title: 'Delete app cron job',
    description: 'Delete a cron job and its runs. One that is under way is ended.',
    inputSchema: { app_id: appIdSchema, cron_id: cronIdSchema },
    outputSchema: { app_id: z.string(), cron_id: z.string(), deleted: z.boolean() },
    annotations: { destructiveHint: true, idempotentHint: true },
  }, async ({ app_id, cron_id }) => {
    try {
      await crons.delete(app_id, cron_id);
      return answer([`deleted ${cron_id}`], { app_id, cron_id, deleted: true });
    } catch (e) { return errResult(e, app_id); }
  });
}
