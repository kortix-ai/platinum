// The slice of the GitHub REST API the CI controller needs. Everything here
// works with repository write access; nothing uses GitHub Actions.
export class GitHub {
  // Conditional GETs: a 304 does not count against the rate limit, and
  // between pushes nearly every poll is a 304.
  private etags = new Map<string, { etag: string; body: unknown }>();

  constructor(readonly repo: string, private token: string) {}

  async api<T>(method: string, path: string, body?: unknown): Promise<T> {
    const url = path.startsWith('http') ? path : `https://api.github.com${path}`;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    };
    const cached = method === 'GET' ? this.etags.get(url) : undefined;
    if (cached) headers['If-None-Match'] = cached.etag;
    const r = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
    if (r.status === 304 && cached) return cached.body as T;
    if (r.status === 204) return undefined as T;
    const text = await r.text();
    if (!r.ok) throw new Error(`GitHub ${method} ${path}: ${r.status} ${text.slice(0, 300)}`);
    const parsed = text ? JSON.parse(text) : undefined;
    const etag = r.headers.get('etag');
    if (method === 'GET' && etag) this.etags.set(url, { etag, body: parsed });
    return parsed as T;
  }

  branchHead(branch: string): Promise<string | null> {
    return this.api<{ commit: { sha: string } }>('GET', `/repos/${this.repo}/branches/${encodeURIComponent(branch)}`)
      .then(b => b.commit.sha, e => (String(e).includes(': 404') ? null : Promise.reject(e)));
  }

  // Every tag and the commit it names. An annotated tag is dereferenced once
  // per tag object: moving a tag creates a new object, so the cache never lies.
  private tagCommits = new Map<string, string>();
  async tags(): Promise<Array<{ name: string; sha: string }>> {
    const refs = await this.api<Array<{ ref: string; object: { sha: string; type: string } }>>('GET', `/repos/${this.repo}/git/matching-refs/tags/`);
    const out: Array<{ name: string; sha: string }> = [];
    for (const r of refs) {
      let sha = r.object.type === 'tag' ? this.tagCommits.get(r.object.sha) : r.object.sha;
      if (!sha) {
        const tag = await this.api<{ object: { sha: string; type: string } }>('GET', `/repos/${this.repo}/git/tags/${r.object.sha}`);
        if (tag.object.type !== 'commit') continue; // a tag of a tag or a tree names no commit to run
        sha = tag.object.sha;
        this.tagCommits.set(r.object.sha, sha);
      }
      out.push({ name: r.ref.replace(/^refs\/tags\//, ''), sha });
    }
    return out;
  }

  async openPulls() {
    type Pull = { number: number; head: { sha: string; repo: { full_name: string } | null; ref: string }; base: { ref: string; sha: string }; draft: boolean; labels: Array<{ name: string }>; title: string; user: { login: string } };
    const pulls: Pull[] = [];
    for (let page = 1; ; page++) {
      const batch = await this.api<Pull[]>('GET', `/repos/${this.repo}/pulls?state=open&per_page=100&page=${page}`);
      pulls.push(...batch);
      if (batch.length < 100) return pulls;
    }
  }

  // Files changed between two commits (three-dot, like a PR diff). null when
  // GitHub truncates the list, so path filters fail open instead of skipping.
  async changedFiles(base: string, head: string): Promise<string[] | null> {
    const c = await this.api<{ files?: Array<{ filename: string; previous_filename?: string }> }>(
      'GET', `/repos/${this.repo}/compare/${base}...${head}?per_page=300`);
    const files = c.files ?? [];
    if (files.length >= 300) return null;
    return files.flatMap(f => (f.previous_filename ? [f.filename, f.previous_filename] : [f.filename]));
  }

  statuses(sha: string): Promise<Array<{ context: string; state: string; created_at: string; description: string | null }>> {
    return this.api('GET', `/repos/${this.repo}/commits/${sha}/statuses?per_page=100`);
  }

  setStatus(sha: string, context: string, state: 'pending' | 'success' | 'failure' | 'error', description: string, targetUrl?: string): Promise<unknown> {
    return this.api('POST', `/repos/${this.repo}/statuses/${sha}`, {
      state, context, description: description.slice(0, 140), ...(targetUrl ? { target_url: targetUrl } : {}),
    });
  }
}
