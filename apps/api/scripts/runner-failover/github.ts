// The handful of GitHub REST calls the runner failover watchdog makes. `fetch`
// is injected so the tests can run against an in-memory fake.

export class GitHubError extends Error {
  constructor(readonly status: number, readonly method: string, readonly path: string, body: string) {
    super(`GitHub ${method} ${path} -> ${status}: ${body.slice(0, 200)}`);
  }
}

export interface Job {
  id: number;
  status: string; // queued | in_progress | completed | waiting | pending
  conclusion: string | null;
  labels: string[];
  created_at: string;
  runner_name: string | null;
}

export interface Run {
  id: number;
  status: string;
  run_attempt: number;
  name?: string;
  html_url?: string;
  created_at: string;
}

export class GitHub {
  constructor(
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly api = 'https://api.github.com',
  ) {}

  private async call(method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> {
    const res = await this.fetchImpl(`${this.api}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'platinum-runner-failover',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) throw new GitHubError(res.status, method, path, text);
    return { status: res.status, json: text ? JSON.parse(text) : null };
  }

  /** A repo variable's value, or null when the variable does not exist. */
  async getVariable(repo: string, name: string): Promise<string | null> {
    try {
      return (await this.call('GET', `/repos/${repo}/actions/variables/${name}`)).json.value as string;
    } catch (e) {
      if (e instanceof GitHubError && e.status === 404) return null;
      throw e;
    }
  }

  async updateVariable(repo: string, name: string, value: string): Promise<void> {
    await this.call('PATCH', `/repos/${repo}/actions/variables/${name}`, { name, value });
  }

  /** Update, or create when it does not exist yet. */
  async putVariable(repo: string, name: string, value: string): Promise<void> {
    try {
      await this.updateVariable(repo, name, value);
    } catch (e) {
      if (!(e instanceof GitHubError && e.status === 404)) throw e;
      await this.call('POST', `/repos/${repo}/actions/variables`, { name, value });
    }
  }

  /** GitHub-hosted minutes are free in a public repo and billed in a private one. */
  async isPrivate(repo: string): Promise<boolean> {
    return (await this.call('GET', `/repos/${repo}`)).json.private === true;
  }

  async listRuns(repo: string, status: string): Promise<Run[]> {
    return (await this.call('GET', `/repos/${repo}/actions/runs?status=${status}&per_page=100`)).json.workflow_runs ?? [];
  }

  async getRun(repo: string, id: number): Promise<Run> {
    return (await this.call('GET', `/repos/${repo}/actions/runs/${id}`)).json;
  }

  async listJobs(repo: string, runId: number): Promise<Job[]> {
    return (await this.call('GET', `/repos/${repo}/actions/runs/${runId}/jobs?filter=latest&per_page=100`)).json.jobs ?? [];
  }

  /** Cancel a run. A run that already finished answers 409; that is fine. */
  async cancelRun(repo: string, id: number): Promise<void> {
    try {
      await this.call('POST', `/repos/${repo}/actions/runs/${id}/cancel`);
    } catch (e) {
      if (!(e instanceof GitHubError && e.status === 409)) throw e;
    }
  }

  async rerun(repo: string, id: number, failedOnly: boolean): Promise<void> {
    await this.call('POST', `/repos/${repo}/actions/runs/${id}/${failedOnly ? 'rerun-failed-jobs' : 'rerun'}`);
  }
}
