// GitHub-style concurrency groups for the controller's runs, plus one rule
// GitHub does not have: a newer PUSH replaces an older push pipeline that is
// still checking.
//
// Measured 2026-10-02: main got 5046755d at 18:18 and d1153acd at 18:19. The
// first pipeline (quality + secret-scan, nothing to deploy) ran 18:18:57 →
// 18:32:20 while d1153acd's pipeline, which did deploy, waited behind it in
// the same `pipeline-refs/heads/main` group. The older run's result was
// worthless the moment the newer push arrived: the newer pipeline diffs against
// the last push that actually ran (runs.ts settledPushBase), so it covers the
// older commit's workflows too.
//
// So, in a group:
//   - one run at a time; the runs waiting behind it start in arrival order;
//   - a newer run replaces a waiting PUSH (as GitHub replaces the waiting run);
//   - a waiting dispatch is never replaced: an operator or a promotion asked
//     for exactly that run and waits on its verdict;
//   - with cancel-in-progress (PR checks) the running run is stopped;
//   - a newer push stops a running push that has not begun deploying. Once a
//     run has started a deployment it always finishes; a dispatch is never
//     stopped by a push.

export interface GroupRun {
  group: string | null;
  cancelInProgress: boolean;
  /** The event that created the run (`push`, `workflow_dispatch`, `pull_request`, `schedule`). */
  event: string;
  /** True from the moment the run starts a deployment (run.ts reports stage `deploy`). */
  deploying: () => boolean;
  abort: AbortController;
  start: () => Promise<void>;
  /** Report a run that never started as replaced. */
  supersede: () => Promise<void>;
}

type Log = (msg: string, fields?: Record<string, unknown>) => void;

export class ConcurrencyGroups {
  private readonly groups = new Map<string, { running?: GroupRun; waiting: GroupRun[] }>();

  constructor(private readonly log: Log = () => {}) {}

  admit(run: GroupRun): void {
    if (!run.group) { void run.start(); return; }
    let g = this.groups.get(run.group);
    if (!g) { g = { waiting: [] }; this.groups.set(run.group, g); }
    if (!g.running) { this.begin(run.group, g, run); return; }

    // A newer run replaces the waiting pushes; waiting dispatches keep their place.
    const kept: GroupRun[] = [];
    for (const w of g.waiting) {
      if (w.event === 'push' || run.cancelInProgress) void w.supersede();
      else kept.push(w);
    }
    g.waiting = [...kept, run];

    const r = g.running;
    if (run.cancelInProgress) { r.abort.abort(); return; }
    if (run.event === 'push' && r.event === 'push' && !r.deploying()) {
      this.log('superseded in checks', { group: run.group });
      r.abort.abort();
    }
  }

  /** Test seam: what a group holds right now. */
  snapshot(group: string): { running?: GroupRun; waiting: GroupRun[] } | undefined {
    const g = this.groups.get(group);
    return g && { running: g.running, waiting: [...g.waiting] };
  }

  private begin(key: string, g: { running?: GroupRun; waiting: GroupRun[] }, run: GroupRun): void {
    g.running = run;
    void run.start().finally(() => {
      g.running = undefined;
      const next = g.waiting.shift();
      if (next) this.begin(key, g, next);
      else this.groups.delete(key);
    });
  }
}
