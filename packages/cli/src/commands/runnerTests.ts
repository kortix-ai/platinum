// `pt runner tests …`: the test results of GitHub Actions jobs, and which tests are quarantined
// (GET /v1/runners/tests/summary, /tests/quarantine; PUT /tests/cases/:id/quarantine).
import { defineCommand } from 'citty';
import { GLOBAL_ARGS, handler, note } from '../util';
import { paint, render, termSafe, type Column } from '../output';
import { CliError } from '../context';
import { wholeNumber } from './runnerRef';
import { duration, when } from './runnerRuns';

const REPO = { repo: { type: 'string', description: 'Only this repository, owner/name' } } as const;
const repoQuery = (args: any) => {
  if (args.repo !== undefined && !String(args.repo).trim()) throw new CliError('--repo needs a value');
  return { repo: args.repo };
};
/** The API's times here are epoch milliseconds. */
const at = (ms: unknown) => (typeof ms === 'number' ? when(new Date(ms).toISOString()) : '-');

const ID: Column = { key: 'id' };
const TEST: Column = { key: 'test', get: (r) => (r.suite ? `${r.suite} › ${r.name}` : r.name) };
const LAST: Column = { key: 'last', get: (r) => r.last_status, color: (r) => ({ passed: paint.green, failed: paint.red } as Record<string, (s: string) => string>)[r.last_status] };
const FLAKY_COLUMNS: Column[] = [
  ID, TEST, { key: 'repo' }, { key: 'score', get: (r) => r.score.toFixed(1) }, { key: 'flakes' }, { key: 'runs' }, LAST,
  { key: 'flaked', header: 'last flake (utc)', get: (r) => at(r.last_flake_at) }, { key: 'quarantined', get: (r) => (r.quarantined_at ? 'yes' : '-') },
];
const FAILING_COLUMNS: Column[] = [ID, TEST, { key: 'repo' }, { key: 'failed', header: 'failed results', get: (r) => `${r.window_fails} of ${r.window_runs}` }, LAST];

const summary = defineCommand({
  meta: { name: 'summary', description: 'Show how many tests ran, how many results failed, what is flaky now, and the tests that failed most.' },
  args: { ...GLOBAL_ARGS, ...REPO, days: { type: 'string', description: 'Days of results, 1 to 90 (default 14)' } },
  run: handler(async (ctx, args) => {
    // The API brings a wrong number into range without a word.
    const days = args.days === undefined ? undefined : wholeNumber('--days', args.days, 1, 90);
    const r = await ctx.client.get('/v1/runners/tests/summary', { ...repoQuery(args), days });
    if (ctx.output !== 'table') return render(r, ctx.output);
    const k = r.kpis;
    const last = `, last ${r.days} days`;
    render({
      [`tests${last}`]: k.tests, [`results${last}`]: k.results, [`failed results${last}`]: k.failed, [`time spent${last}`]: duration(k.duration_ms),
      'flaky tests, right now': k.flaky, 'quarantined tests, right now': k.quarantined,
    }, 'table');
    if (r.failing.length) {
      process.stdout.write('\n');
      render(r.failing, 'table', FAILING_COLUMNS);
    }
    if (!k.results) note(ctx, paint.dim('no test result was recorded in this time'));
  }),
});

const flaky = defineCommand({
  meta: { name: 'flaky', description: 'List the flakiest tests, at most 20: a higher score is flakier, and it fades with time.' },
  args: { ...GLOBAL_ARGS, ...REPO },
  run: handler(async (ctx, args) => {
    const { flakiest } = await ctx.client.get('/v1/runners/tests/summary', repoQuery(args));
    render(flakiest, ctx.output, FLAKY_COLUMNS);
  }),
});

const quarantined = defineCommand({
  meta: { name: 'quarantined', description: 'List the quarantined tests.' },
  args: { ...GLOBAL_ARGS, ...REPO },
  run: handler(async (ctx, args) => {
    // The API answers its suggestions in the same list.
    const { tests } = await ctx.client.get('/v1/runners/tests/quarantine', repoQuery(args));
    render(tests.filter((t: any) => t.quarantined_at), ctx.output, FLAKY_COLUMNS);
  }),
});

const mark = (on: boolean) => defineCommand({
  meta: { name: on ? 'quarantine' : 'unquarantine', description: on ? 'Mark a test as quarantined (owner or admin). A mark for your workflows to read: the test still runs.' : "Take a test's quarantine mark away (owner or admin)." },
  args: { ...GLOBAL_ARGS, test: { type: 'positional', required: true, description: 'Test id, as `pt runner tests flaky` prints it' } },
  run: handler(async (ctx, args) => {
    const id = String(args.test);
    if (!/^\d{1,15}$/.test(id)) throw new CliError(`${termSafe(id)} is not a test id`, '`pt runner tests flaky` and `pt runner tests summary` print the ids');
    // The write answers without the test's name.
    const test = ctx.output === 'table' ? (await ctx.client.get(`/v1/runners/tests/cases/${id}`)).case : null;
    const r = await ctx.client.put(`/v1/runners/tests/cases/${id}/quarantine`, { quarantined: on });
    if (!test) return render(r, ctx.output);
    note(ctx, `${paint.green('✓')} test ${id} (${termSafe(test.repo)}, ${termSafe(TEST.get!(test))}) ${on ? 'quarantined' : 'no longer quarantined'}`);
  }),
});

export const tests = defineCommand({
  meta: { name: 'tests', description: 'Test results of GitHub Actions jobs: what fails, what is flaky, what is quarantined.' },
  subCommands: { summary, flaky, quarantined, quarantine: mark(true), unquarantine: mark(false) },
});
