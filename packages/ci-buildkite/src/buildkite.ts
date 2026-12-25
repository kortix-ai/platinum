// The two Buildkite APIs the scaler reads. Both are read-only.
//
//  - Agent metrics API (agent registration token): how many jobs are scheduled
//    on a queue and how many agents are idle. Enough for "start N agents".
//    GET {agent endpoint}/metrics/queue?name=<queue>, `Authorization: Token`.
//  - REST API (an API access token with read_builds): the scheduled jobs
//    themselves, so each VM can be told exactly which job to take
//    (`buildkite-agent start --acquire-job <id>`).

export class BuildkiteError extends Error {
  constructor(public readonly status: number, message: string) { super(message); }
}

export interface QueueMetrics {
  scheduledJobs: number;
  runningJobs: number;
  waitingJobs: number;
  idleAgents: number;
  busyAgents: number;
  org?: string;
}

export interface ScheduledJob {
  id: string;
  pipeline?: string;
  buildNumber?: number;
  label?: string;
  webUrl?: string;
  /** The build's branch, as Buildkite reports it. */
  branch?: string;
  /** The build is for a pull request (from this repo or a fork). */
  pullRequest: boolean;
  /** The pipeline's default branch. */
  defaultBranch?: string;
  /** What created the build: webhook, schedule, ui, api or trigger_job. */
  source?: string;
}

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface BuildkiteClientOptions {
  agentEndpoint: string;
  agentToken: string;
  apiEndpoint?: string;
  apiToken?: string;
  org?: string;
  fetch?: FetchLike;
  timeoutMs?: number;
  /** REST pagination cap: 100 builds a page. */
  maxPages?: number;
}

const USER_AGENT = 'platinum-buildkite-scaler/0.1';

/** Does a job with these agent query rules run on `queue`? A job with no
 *  queue rule goes to the `default` queue. */
export function jobTargetsQueue(rules: string[] | undefined, queue: string): boolean {
  const queueRules = (rules ?? []).filter((r) => r.startsWith('queue='));
  if (queueRules.length === 0) return queue === 'default';
  return queueRules.some((r) => r.slice('queue='.length) === queue);
}

/** Linear-time iterative `*`-wildcard matcher (avoids catastrophic ReDoS backtracking). */
export function wildcardMatch(pattern: string, text: string): boolean {
  let pi = 0, ti = 0, star = -1, match = 0;
  while (ti < text.length) {
    if (pi < pattern.length && pattern[pi] === text[ti]) { pi++; ti++; }
    else if (pi < pattern.length && pattern[pi] === '*') { star = pi++; match = ti; }
    else if (star !== -1) { pi = star + 1; ti = ++match; }
    else return false;
  }
  while (pi < pattern.length && pattern[pi] === '*') pi++;
  return pi === pattern.length;
}

/** Would an agent with `tags` be offered a job with these query rules? Each
 *  rule is `key=value`, where value may use `*` as a wildcard; a job with no
 *  queue rule targets the `default` queue. Used in acquire mode so a scaler
 *  never takes a job that asks for tags (say `platinum-size=8vcpu`) its VMs
 *  do not have. */
export function jobMatchesAgent(rules: string[] | undefined, tags: Record<string, string>): boolean {
  const rs = rules ?? [];
  if (!rs.some((r) => r.startsWith('queue='))) {
    if ((tags.queue ?? 'default') !== 'default') return false;
  }
  for (const r of rs) {
    const i = r.indexOf('=');
    if (i <= 0) return false;
    const key = r.slice(0, i), want = r.slice(i + 1);
    const have = tags[key];
    if (have === undefined) return false;
    if (!wildcardMatch(want, have)) return false;
  }
  return true;
}

/** RFC 8288 Link header → the rel="next" URL, if any. */
export function nextLink(header: string | null): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(',')) {
    const m = /<([^>]+)>\s*;\s*rel="?next"?/.exec(part);
    if (m) return m[1];
  }
  return undefined;
}

export class BuildkiteClient {
  private readonly f: FetchLike;
  private readonly timeoutMs: number;

  constructor(private readonly o: BuildkiteClientOptions) {
    this.f = o.fetch ?? fetch;
    this.timeoutMs = o.timeoutMs ?? 20_000;
  }

  private async get(url: string, auth: string): Promise<Response> {
    const res = await this.f(url, {
      headers: { authorization: auth, 'user-agent': USER_AGENT, accept: 'application/json' },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new BuildkiteError(res.status, `GET ${new URL(url).pathname} → ${res.status}: ${body.slice(0, 300)}`);
    }
    return res;
  }

  async queueMetrics(queue: string): Promise<QueueMetrics> {
    const url = `${this.o.agentEndpoint}/metrics/queue?name=${encodeURIComponent(queue)}`;
    const j = (await (await this.get(url, `Token ${this.o.agentToken}`)).json()) as {
      agents?: { idle?: number; busy?: number };
      jobs?: { scheduled?: number; running?: number; waiting?: number };
      organization?: { slug?: string };
    };
    const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
    return {
      scheduledJobs: n(j.jobs?.scheduled),
      runningJobs: n(j.jobs?.running),
      waitingJobs: n(j.jobs?.waiting),
      idleAgents: n(j.agents?.idle),
      busyAgents: n(j.agents?.busy),
      org: j.organization?.slug,
    };
  }

  /** Every job on `queue` that is scheduled (runnable, waiting for an agent),
   *  oldest build first. Jobs that are waiting on dependencies, blocked or
   *  held by a concurrency group are not `scheduled` and are skipped. */
  async scheduledJobs(queue: string, agentTags?: Record<string, string>): Promise<ScheduledJob[]> {
    if (!this.o.apiToken || !this.o.org || !this.o.apiEndpoint) {
      throw new Error('scheduledJobs needs apiToken, org and apiEndpoint');
    }
    const q = new URLSearchParams();
    // A build is `scheduled` before its first job starts and `running` (or
    // `failing`) while later jobs still wait for agents.
    for (const s of ['scheduled', 'running', 'failing']) q.append('state[]', s);
    q.set('per_page', '100');
    let url: string | undefined =
      `${this.o.apiEndpoint}/organizations/${encodeURIComponent(this.o.org)}/builds?${q}`;
    const out: Array<{ created: string; job: ScheduledJob }> = [];
    const seen = new Set<string>();
    for (let page = 0; url && page < (this.o.maxPages ?? 10); page++) {
      const res = await this.get(url, `Bearer ${this.o.apiToken}`);
      const builds = (await res.json()) as Array<{
        number?: number;
        created_at?: string;
        branch?: string;
        source?: string;
        pull_request?: { id?: unknown } | null;
        pipeline?: { slug?: string; default_branch?: string };
        jobs?: Array<{ id?: string; type?: string; state?: string; label?: string; name?: string; web_url?: string; agent_query_rules?: string[] }>;
      }>;
      for (const b of Array.isArray(builds) ? builds : []) {
        for (const j of b.jobs ?? []) {
          if (!j.id || j.type !== 'script' || j.state !== 'scheduled') continue;
          if (!jobTargetsQueue(j.agent_query_rules, queue) || seen.has(j.id)) continue;
          if (agentTags && !jobMatchesAgent(j.agent_query_rules, agentTags)) continue;
          seen.add(j.id);
          out.push({
            created: b.created_at ?? '',
            job: {
              id: j.id, pipeline: b.pipeline?.slug, buildNumber: b.number, label: j.label ?? j.name, webUrl: j.web_url,
              branch: typeof b.branch === 'string' ? b.branch : undefined,
              // Anything but an explicit null counts as a pull request, so an
              // unexpected shape never makes a build look protected.
              pullRequest: b.pull_request !== null,
              defaultBranch: typeof b.pipeline?.default_branch === 'string' ? b.pipeline.default_branch : undefined,
              source: typeof b.source === 'string' ? b.source : undefined,
            },
          });
        }
      }
      const next = nextLink(res.headers.get('link'));
      if (next) {
        try {
          const nextUrl: URL = new URL(next, url);
          const apiOrigin = new URL(this.o.apiEndpoint).origin;
          url = nextUrl.origin === apiOrigin ? nextUrl.toString() : undefined;
        } catch {
          url = undefined;
        }
      } else {
        url = undefined;
      }
    }
    // The API lists newest builds first; serve the oldest waiting job first.
    // Array.prototype.sort is stable, so jobs of one build keep their order.
    out.sort((a, b) => a.created.localeCompare(b.created));
    return out.map((e) => e.job);
  }
}
