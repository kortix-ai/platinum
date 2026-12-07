import { afterAll, describe, expect, test } from 'bun:test';
import { BuildkiteClient, BuildkiteError, jobMatchesAgent, jobTargetsQueue, nextLink } from '../src/buildkite.ts';
import { MockBuildkite } from './mock.ts';

const bk = new MockBuildkite();
afterAll(() => bk.stop());

const client = () => new BuildkiteClient({
  agentEndpoint: `${bk.url}/v3`, agentToken: 'agent-tok',
  apiEndpoint: `${bk.url}/v2`, apiToken: 'api-tok', org: 'acme',
});

describe('buildkite client', () => {
  test('queue metrics use the agent token', async () => {
    bk.metrics = { scheduled: 3, running: 1, waiting: 2, idle: 1, busy: 1 };
    const m = await client().queueMetrics('platinum');
    expect(m).toEqual({ scheduledJobs: 3, runningJobs: 1, waitingJobs: 2, idleAgents: 1, busyAgents: 1, org: 'acme' });
    const r = bk.requests.at(-1)!;
    expect(r.path).toBe('/v3/metrics/queue');
    expect(r.query).toBe('?name=platinum');
    expect(r.auth).toBe('Token agent-tok');
  });

  test('a 401 surfaces as BuildkiteError', async () => {
    const c = new BuildkiteClient({ agentEndpoint: `${bk.url}/v3`, agentToken: 'wrong' });
    await expect(c.queueMetrics('q')).rejects.toBeInstanceOf(BuildkiteError);
  });

  test('scheduled jobs: queue filter, state filter, oldest first, pagination', async () => {
    bk.pageSize = 1;
    bk.builds = [
      { number: 2, created_at: '2026-12-03T10:02:00Z', pipeline: { slug: 'web' }, jobs: [
        { id: 'j-new', state: 'scheduled', agent_query_rules: ['queue=platinum'] },
      ] },
      { number: 1, created_at: '2026-12-03T10:01:00Z', pipeline: { slug: 'api' }, jobs: [
        { id: 'j-old', state: 'scheduled', agent_query_rules: ['queue=platinum', 'os=linux'] },
        { id: 'j-running', state: 'running', agent_query_rules: ['queue=platinum'] },
        { id: 'j-other-q', state: 'scheduled', agent_query_rules: ['queue=gpu'] },
        { id: 'j-default', state: 'scheduled' },
        { id: 'j-waiter', state: 'scheduled', type: 'waiter' },
      ] },
    ];
    const jobs = await client().scheduledJobs('platinum');
    expect(jobs.map((j) => j.id)).toEqual(['j-old', 'j-new']);
    expect(jobs[0]).toMatchObject({ pipeline: 'api', buildNumber: 1 });
    const pages = bk.requests.filter((r) => r.path === '/v2/organizations/acme/builds');
    expect(pages.length).toBe(2);
    expect(pages[0]!.auth).toBe('Bearer api-tok');
    expect(decodeURIComponent(pages[0]!.query)).toContain('state[]=scheduled');
    bk.pageSize = 100;
  });

  test('queue rules', () => {
    expect(jobTargetsQueue(undefined, 'default')).toBe(true);
    expect(jobTargetsQueue([], 'platinum')).toBe(false);
    expect(jobTargetsQueue(['queue=platinum'], 'platinum')).toBe(true);
    expect(jobTargetsQueue(['os=linux'], 'default')).toBe(true);
  });

  test('agent tag matching', () => {
    const tags = { queue: 'platinum', platinum: 'true', 'platinum-size': '4vcpu', os: 'linux' };
    expect(jobMatchesAgent(['queue=platinum'], tags)).toBe(true);
    expect(jobMatchesAgent(['queue=platinum', 'platinum-size=4vcpu'], tags)).toBe(true);
    expect(jobMatchesAgent(['queue=platinum', 'platinum-size=8vcpu'], tags)).toBe(false);
    expect(jobMatchesAgent(['queue=platinum', 'gpu=true'], tags)).toBe(false);
    expect(jobMatchesAgent(['queue=platinum', 'os=lin*'], tags)).toBe(true);
    expect(jobMatchesAgent(['queue=platinum', 'os=*'], tags)).toBe(true);
    expect(jobMatchesAgent(['queue=plat.num'], tags)).toBe(false); // '.' is literal
    expect(jobMatchesAgent([], tags)).toBe(false); // default queue
    expect(jobMatchesAgent([], { queue: 'default' })).toBe(true);
  });

  test('scheduled jobs skip jobs whose rules the agent tags do not satisfy', async () => {
    bk.builds = [{ number: 7, created_at: '2026-12-03T11:00:00Z', pipeline: { slug: 'p' }, jobs: [
      { id: 'small', state: 'scheduled', agent_query_rules: ['queue=platinum'] },
      { id: 'big', state: 'scheduled', agent_query_rules: ['queue=platinum', 'platinum-size=8vcpu'] },
    ] }];
    const jobs = await client().scheduledJobs('platinum', { queue: 'platinum', 'platinum-size': '4vcpu' });
    expect(jobs.map((j) => j.id)).toEqual(['small']);
  });

  test('scheduled jobs carry what the promote decision reads: branch, pull request, default branch', async () => {
    bk.builds = [
      { number: 1, created_at: '2026-12-03T11:00:00Z', branch: 'main', pull_request: null, source: 'webhook',
        pipeline: { slug: 'p', default_branch: 'main' }, jobs: [{ id: 'push', state: 'scheduled', agent_query_rules: ['queue=platinum'] }] },
      { number: 2, created_at: '2026-12-03T11:01:00Z', branch: 'someone:main', pull_request: { id: '7', base: 'main', repository: 'https://example.com/someone/fork' },
        pipeline: { slug: 'p', default_branch: 'main' }, jobs: [{ id: 'pr', state: 'scheduled', agent_query_rules: ['queue=platinum'] }] },
      // No pull_request field at all: treated as one, so it can never look protected.
      { number: 3, created_at: '2026-12-03T11:02:00Z', branch: 'main',
        pipeline: { slug: 'p' }, jobs: [{ id: 'unknown', state: 'scheduled', agent_query_rules: ['queue=platinum'] }] },
    ];
    const jobs = await client().scheduledJobs('platinum');
    expect(jobs.map((j) => ({ id: j.id, branch: j.branch, pullRequest: j.pullRequest, defaultBranch: j.defaultBranch, source: j.source }))).toEqual([
      { id: 'push', branch: 'main', pullRequest: false, defaultBranch: 'main', source: 'webhook' },
      { id: 'pr', branch: 'someone:main', pullRequest: true, defaultBranch: 'main', source: undefined },
      { id: 'unknown', branch: 'main', pullRequest: true, defaultBranch: undefined, source: undefined },
    ]);
  });

  test('link header', () => {
    expect(nextLink('<https://x/a?page=2>; rel="next", <https://x/a?page=9>; rel="last"')).toBe('https://x/a?page=2');
    expect(nextLink('<https://x/a?page=1>; rel="prev"')).toBeUndefined();
    expect(nextLink(null)).toBeUndefined();
  });
});
