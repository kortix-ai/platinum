// /v1/runners: GitHub Actions runners on sandboxes. Thin handlers: validate,
// call runners/service.ts, audit. With runners.enabled off every route answers
// 404, as if the namespace did not exist. On, the label catalog answers on any
// deployment; everything else needs the runner GitHub App
// (runners.github_app_*) and answers 503 until it is configured.

import { Hono } from 'hono';
import { z } from 'zod';
import { audit } from '../audit';
import type { AuthCtx } from '../auth';
import { runnersOn } from '../config';
import { runnerAppConfigured } from '../runners/github';
import { cached, listRuns, parseFilters, runDetail, runsFacets, runsSummary } from '../runners/history';
import { isPeriod, isRange, overview, performance, usage, usageMonth } from '../runners/insights';
import { jobResources, rightsize } from '../runners/rightsize';
import { jobLog } from '../runners/logs';
import {
  RunnerError, canManageRunners, completeInstall, labelCatalog, listInstallations, listRepos, listSpawnFailures, listVms, updateRepo,
  startInstall, syncRepos,
} from '../runners/service';
import { MAX_HOLD_MINUTES, releaseHold, shellTarget } from '../runners/debugShell';
import { deleteDisk, stickyView } from '../runners/sticky';
import { migrate } from '../runners/migrateService';
import { migrateWorkflow, yamlProblem } from '../runners/migrate';
import { VCPUS, type Vcpu } from '../runners/labels';
import { runnersStatus } from '../runners/ops/status';
import { quarantineCase, testCase, testsQuarantine, testsSettingsView, testsSummary, updateTestsSettings } from '../runners/tests/service';

const CallbackBody = z.object({
  installation_id: z.coerce.number().int().positive().optional(),
  code: z.string().min(1).max(512).optional(),
  state: z.string().min(1).max(2048),
  setup_action: z.string().max(32).optional(),
});
const RepoBody = z.object({
  enabled: z.boolean().optional(),
  sticky_disk: z.boolean().optional(),
  debug_hold_minutes: z.number().int().min(0).max(MAX_HOLD_MINUTES).optional(),
}).strict().refine((b) => Object.keys(b).length > 0, { message: 'set at least one of enabled, sticky_disk, debug_hold_minutes' });

const QuarantineBody = z.object({ quarantined: z.boolean() }).strict();
const TestSettingsBody = z.object({
  collect: z.boolean().optional(),
  flaky_threshold: z.number().min(0.1).max(1000).optional(),
}).strict().refine((b) => Object.keys(b).length > 0, { message: 'set at least one of collect, flaky_threshold' });
const ConvertBody = z.object({ yaml: z.string().max(512 * 1024), vcpu: z.number().int().optional() }).strict();
const MigrateBody = z.object({ repo: z.string().min(3).max(200), vcpu: z.number().int().optional() }).strict();
const vcpuOf = (v: number | undefined): Vcpu => (VCPUS.includes(v as Vcpu) ? v : 2) as Vcpu;
const idParam = (s: string | undefined) => (s && /^\d{1,15}$/.test(s) ? Number(s) : null);

const bad = (c: any, e: z.ZodError) =>
  c.json({ error: e.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '), code: 'bad_request' }, 400);

// RunnerError is the module's answer; anything else is a real fault for apiOnError.
async function answer(c: any, fn: () => unknown) {
  try { return c.json(await fn(), 200); }
  catch (e) {
    if (e instanceof RunnerError) return c.json({ error: e.message, code: e.code, ...e.extra }, e.status);
    throw e;
  }
}

const on = (type: string, id: string | number | null, ok: boolean, metadata?: Record<string, unknown>) =>
  ({ resourceType: type, resourceId: id === null ? null : String(id), status: ok ? 'ok' as const : 'error' as const, metadata });

// The dashboard polls these; one org's many open tabs share one answer for this long.
const TOTALS_TTL_MS = 30_000;

export const runnersRoute = new Hono<{ Variables: { auth: AuthCtx } }>()
  .use('*', async (c, next) => (runnersOn() ? next() : c.json({ error: 'no such route', code: 'not_found' }, 404)))

  .get('/labels', async (c) => c.json(await labelCatalog(c.get('auth'))))

  // The Runners service's state for this org's dashboard: components and incidents (runners/ops/status.ts).
  .get('/status', async (c) => c.json(await runnersStatus()))

  // Test analytics (runners/tests): what the runner VMs uploaded. Reads need no GitHub App.
  .get('/tests/summary', async (c) => {
    const days = Number(c.req.query('days') ?? 14);
    return c.json(await testsSummary(c.get('auth').orgId, c.req.query('repo') || null, Number.isFinite(days) && days > 0 ? days : 14));
  })
  .get('/tests/cases/:id', async (c) => {
    const id = idParam(c.req.param('id'));
    const d = id === null ? null : await testCase(c.get('auth').orgId, id);
    return d ? c.json(d) : c.json({ error: 'test not found', code: 'not_found' }, 404);
  })
  .put('/tests/cases/:id/quarantine', async (c) => {
    const auth = c.get('auth'), raw = c.req.param('id'), id = idParam(raw);
    const parsed = QuarantineBody.safeParse(await c.req.json().catch(() => ({})));
    const res = await answer(c, async () => {
      if (!canManageRunners(auth)) throw new RunnerError(403, 'forbidden', 'only an org owner or admin can quarantine a test');
      if (!parsed.success) throw new RunnerError(400, 'bad_request', 'body: { "quarantined": boolean }');
      if (id === null || !await quarantineCase(auth.orgId, id, parsed.data.quarantined, auth.userId ?? null)) throw new RunnerError(404, 'not_found', 'test not found');
      return { ok: true, quarantined: parsed.data.quarantined };
    });
    await audit(c, 'runner.test.quarantine', on('runner_test_case', raw, res.status < 400, parsed.success ? parsed.data : undefined));
    return res;
  })
  .get('/tests/quarantine', async (c) => c.json({ tests: await testsQuarantine(c.get('auth').orgId, c.req.query('repo') || null) }))
  .get('/tests/settings', async (c) => c.json(await testsSettingsView(c.get('auth').orgId)))
  .patch('/tests/settings', async (c) => {
    const auth = c.get('auth');
    const parsed = TestSettingsBody.safeParse(await c.req.json().catch(() => ({})));
    const res = await answer(c, async () => {
      if (!canManageRunners(auth)) throw new RunnerError(403, 'forbidden', 'only an org owner or admin can change test settings');
      if (!parsed.success) throw new RunnerError(400, 'bad_request', parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '));
      return updateTestsSettings(auth.orgId, parsed.data);
    });
    await audit(c, 'runner.tests.settings', on('runner_test_settings', auth.orgId, res.status < 400, parsed.success ? parsed.data : undefined));
    return res;
  })

  // The paste converter: one workflow's runs-on lines rewritten, nothing read or written on GitHub.
  .post('/migrate', async (c) => {
    const parsed = ConvertBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      await audit(c, 'runner.migrate.convert', on('runner_workflow', null, false));
      return bad(c, parsed.error);
    }
    const { yaml, vcpu } = parsed.data;
    const out = { ...migrateWorkflow(yaml, vcpuOf(vcpu)), invalid: yamlProblem(yaml) };
    await audit(c, 'runner.migrate.convert', on('runner_workflow', null, true, { changes: out.changes.length }));
    return c.json(out);
  })

  .use('*', async (c, next) => {
    if (!runnerAppConfigured()) {
      return c.json({
        error: 'runners are not configured on this deployment: set runners.github_app_id and runners.github_app_private_key',
        code: 'runners_unconfigured',
      }, 503);
    }
    await next();
  })

  .get('/installations', async (c) => c.json(await listInstallations(c.get('auth'))))

  .post('/installations/start', async (c) => {
    const res = await answer(c, () => startInstall(c.get('auth')));
    await audit(c, 'runner.installation.start', on('runner_installation', null, res.status < 400));
    return res;
  })

  // GitHub's setup redirect (installation_id, code, state, setup_action),
  // relayed by the browser of the user who started the install.
  .post('/installations/callback', async (c) => {
    const parsed = CallbackBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      await audit(c, 'runner.installation.link', on('runner_installation', null, false));
      return bad(c, parsed.error);
    }
    const id = parsed.data.installation_id ?? null;
    const res = await answer(c, () => completeInstall(c.get('auth'), parsed.data));
    await audit(c, 'runner.installation.link', on('runner_installation', id, res.status < 400));
    return res;
  })

  .get('/repos', async (c) => c.json(await listRepos(c.get('auth'))))

  // Migrating a repository (runners/migrateRepo.ts): the dry run reads its workflows; the pull request writes a branch.
  .post('/migrate/plan', async (c) => {
    const parsed = MigrateBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      await audit(c, 'runner.migrate.plan', on('runner_repo', null, false));
      return bad(c, parsed.error);
    }
    const res = await answer(c, () => migrate(c.get('auth'), parsed.data.repo, vcpuOf(parsed.data.vcpu), 'plan'));
    await audit(c, 'runner.migrate.plan', on('runner_repo', parsed.data.repo, res.status < 400));
    return res;
  })
  .post('/migrate/pr', async (c) => {
    const parsed = MigrateBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      await audit(c, 'runner.migrate.pr', on('runner_repo', null, false));
      return bad(c, parsed.error);
    }
    const res = await answer(c, () => migrate(c.get('auth'), parsed.data.repo, vcpuOf(parsed.data.vcpu), 'pr'));
    const body = res.status < 400 ? await res.clone().json() as { number?: number; created?: boolean } : {};
    await audit(c, 'runner.migrate.pr', on('runner_repo', parsed.data.repo, res.status < 400, { pr: body.number ?? null, created: body.created ?? null }));
    return res;
  })

  .post('/repos/sync', async (c) => {
    const res = await answer(c, () => syncRepos(c.get('auth')));
    // An installation that failed does not fail the request, so the entry says how many did.
    const failed = res.status < 400 ? (await res.clone().json() as { errors: unknown[] }).errors.length : null;
    await audit(c, 'runner.repos.sync', on('runner_repo', null, res.status < 400, { failed_installations: failed }));
    return res;
  })

  // The controller's work: live runner VMs plus the most recent finished, and the last day's spawn failures.
  .get('/vms', async (c) => c.json(await listVms(c.get('auth'))))
  .get('/spawn-failures', async (c) => c.json(await listSpawnFailures(c.get('auth'))))

  // Run history: the list, the chart's summary, the filter facets, one run with its jobs.
  .get('/runs', async (c) => c.json(await listRuns(c.get('auth'), parseFilters(new URL(c.req.url).searchParams))))
  .get('/runs/summary', async (c) => c.json(await runsSummary(c.get('auth'), parseFilters(new URL(c.req.url).searchParams))))
  .get('/runs/facets', async (c) => c.json(await runsFacets(c.get('auth'), parseFilters(new URL(c.req.url).searchParams))))
  .get('/runs/:id', async (c) => {
    const id = Number(c.req.param('id'));
    if (!Number.isSafeInteger(id) || id <= 0) return c.json({ error: 'the run id is a positive integer', code: 'bad_request' }, 400);
    const d = await runDetail(c.get('auth'), id);
    return d ? c.json(d) : c.json({ error: 'run not found', code: 'not_found' }, 404);
  })

  // One job's log, read from GitHub on demand (runners/logs.ts). ?format=text answers the bare log.
  // Past the size cap an answer is the log's head, or with ?tail=1 its end; `kept` (x-log-kept) says which.
  .get('/jobs/:id/logs', async (c) => {
    const id = Number(c.req.param('id'));
    if (!Number.isSafeInteger(id) || id <= 0) return c.json({ error: 'the job id is a positive integer', code: 'bad_request' }, 400);
    const tail = c.req.query('tail') ?? '0';
    if (tail !== '0' && tail !== '1') return c.json({ error: 'tail is 1 or 0', code: 'bad_request' }, 400);
    if (c.req.query('format') !== 'text') return answer(c, () => jobLog(c.get('auth'), id, { tail: tail === '1' }));
    try {
      const log = await jobLog(c.get('auth'), id, { tail: tail === '1' });
      return c.body(log.text, 200, {
        'content-type': 'text/plain; charset=utf-8',
        'content-disposition': `inline; filename="job-${log.job_id}.log"`,
        'x-log-kept': log.kept,
        ...(log.truncated ? { 'x-log-truncated': 'true' } : {}),
      });
    } catch (e) {
      if (e instanceof RunnerError) return c.json({ error: e.message, code: e.code }, e.status as any);
      throw e;
    }
  })

  // Rightsize: each job's measured CPU and memory across its runs and the machine it should ask for; one job's series.
  .get('/rightsize', async (c) => {
    const days = Number(c.req.query('days') ?? 14);
    const org = c.get('auth').orgId;
    return c.json(await cached(`rightsize:${org}:${days}`, TOTALS_TTL_MS, () => rightsize(c.get('auth'), days)));
  })
  .get('/jobs/:id/resources', async (c) => {
    const id = Number(c.req.param('id'));
    if (!Number.isSafeInteger(id) || id <= 0) return c.json({ error: 'the job id is a positive integer', code: 'bad_request' }, 400);
    const r = await jobResources(c.get('auth'), id);
    return r ? c.json(r) : c.json({ error: 'job not found', code: 'not_found' }, 404);
  })

  .get('/performance', async (c) => {
    const range = c.req.query('range') ?? '7d';
    if (!isRange(range)) return c.json({ error: 'range is one of 1d, 7d, 30d', code: 'bad_request' }, 400);
    return c.json(await performance(c.get('auth').orgId, range));
  })

  .get('/usage', async (c) => {
    const period = c.req.query('period');
    if (period !== undefined) {
      if (!isPeriod(period)) return c.json({ error: 'period is a month as YYYY-MM, not in the future', code: 'bad_request' }, 400);
      const org = c.get('auth').orgId;
      return c.json(await cached(`usage:${org}:${period}`, TOTALS_TTL_MS, () => usageMonth(org, period)));
    }
    const range = c.req.query('range') ?? '7d';
    if (!isRange(range)) return c.json({ error: 'range is one of 1d, 7d, 30d', code: 'bad_request' }, 400);
    const org = c.get('auth').orgId;
    return c.json(await cached(`usage:${org}:${range}`, TOTALS_TTL_MS, () => usage(org, range)));
  })
  .get('/overview', async (c) => {
    const org = c.get('auth').orgId;
    return c.json(await cached(`overview:${org}`, TOTALS_TTL_MS, () => overview(org)));
  })

  .patch('/repos/:owner/:repo', async (c) => {
    const fullName = `${c.req.param('owner')}/${c.req.param('repo')}`;
    const parsed = RepoBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      await audit(c, 'runner.repo.update', on('runner_repo', fullName, false));
      return bad(c, parsed.error);
    }
    const b = parsed.data;
    const res = await answer(c, () => updateRepo(c.get('auth'), fullName, { enabled: b.enabled, stickyDisk: b.sticky_disk, debugHoldMinutes: b.debug_hold_minutes }));
    await audit(c, 'runner.repo.update', on('runner_repo', fullName, res.status < 400, b));
    return res;
  })

  // Sticky disks: the org's disks and recent job copies; an owner or admin deletes one (the next job starts cold).
  .get('/sticky', async (c) => c.json(await stickyView(c.get('auth'))))
  .delete('/sticky/disks/:id', async (c) => {
    const auth = c.get('auth'), id = c.req.param('id');
    const res = await answer(c, async () => {
      if (!canManageRunners(auth)) throw new RunnerError(403, 'forbidden', 'only an org owner or admin can delete a sticky disk');
      if (!await deleteDisk(auth.orgId, id)) throw new RunnerError(404, 'not_found', 'sticky disk not found');
      return { ok: true };
    });
    await audit(c, 'runner.sticky_disk.delete', on('runner_sticky_disk', id, res.status < 400));
    return res;
  })

  // A debug shell: which sandbox to open the terminal on for a live runner VM, under the terminal's own rules.
  .get('/vms/:sandboxId/shell', async (c) => {
    const id = c.req.param('sandboxId');
    const res = await answer(c, () => shellTarget(c.get('auth'), id));
    await audit(c, 'runner.shell.open', on('sandbox', id, res.status < 400));
    return res;
  })
  .delete('/vms/:sandboxId/hold', async (c) => {
    const id = c.req.param('sandboxId');
    const res = await answer(c, async () => ({ released: await releaseHold(c.get('auth'), id) }));
    await audit(c, 'runner.hold.release', on('sandbox', id, res.status < 400));
    return res;
  });
