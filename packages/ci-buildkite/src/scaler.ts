// The scaling loop and the life of one runner VM.
//
// Acquire mode (REST token set): each pass lists the queue's scheduled jobs and
// starts one VM per job not already being served, telling its agent exactly
// which job to take (--acquire-job). No VM ever idles and no job is served twice
// by this scaler.
//
// Metrics mode (agent token only): each pass reads the queue's scheduled-job
// and idle-agent counts and starts enough VMs to cover the gap. Each agent takes
// one job (--disconnect-after-job) and idles out if another agent got there
// first, so over-provisioning heals itself.
//
// Either way a VM runs exactly one job, then the scaler calls
// POST /runner/finish: `success: true` makes the VM's cache copies the caches'
// next version, `false` discards them, and the VM is deleted either way. Only a
// passed job whose build the promote policy trusts sends true (cachePromotion):
// by default a non-pull-request build of a protected branch, decided from the
// Buildkite REST listing when the VM is started, never from inside the VM.
// Every VM is created with a hard TTL, so a scaler that dies mid-job still
// leaks nothing.

import { BuildkiteClient, type ScheduledJob } from './buildkite.ts';
import {
  EXIT_ACQUIRE_REJECTED, EXIT_BOOTSTRAP_FAILED, EXIT_JOB_LOCKED, EXIT_NO_JOB, agentTagMap, bootstrapProcess,
} from './bootstrap.ts';
import { resolveCaches, type Config } from './config.ts';
import { PlatinumApiError, PlatinumClient } from './platinum.ts';
import { StateStore, type CreateAttempt, type RunnerRecord } from './state.ts';

export type Logger = (level: 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>) => void;

export const consoleLogger: Logger = (level, msg, fields) => {
  const kv = Object.entries(fields ?? {})
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}=${typeof v === 'string' && !/\s/.test(v) ? v : JSON.stringify(v)}`)
    .join(' ');
  const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} ${msg}${kv ? ' ' + kv : ''}`;
  (level === 'info' ? console.log : console.error)(line);
};

export type Outcome =
  | { kind: 'passed' }
  | { kind: 'failed'; exitCode: number }
  | { kind: 'not_taken'; reason: 'taken' | 'locked' | 'idle' }
  | { kind: 'error'; reason: string };

/** Map the bootstrap script's exit status (bootstrap.ts) to an outcome. */
export function outcomeFor(rec: { exit_code: number; signal?: number; timed_out?: boolean }): Outcome {
  if (rec.timed_out) return { kind: 'error', reason: 'timed out (VM TTL)' };
  if (rec.signal) return { kind: 'error', reason: `killed by signal ${rec.signal}` };
  switch (rec.exit_code) {
    case 0: return { kind: 'passed' };
    case EXIT_ACQUIRE_REJECTED: return { kind: 'not_taken', reason: 'taken' };
    case EXIT_JOB_LOCKED: return { kind: 'not_taken', reason: 'locked' };
    case EXIT_NO_JOB: return { kind: 'not_taken', reason: 'idle' };
    case EXIT_BOOTSTRAP_FAILED: return { kind: 'error', reason: 'agent bootstrap failed' };
    default: return { kind: 'failed', exitCode: rec.exit_code };
  }
}

/** How long a job this scaler served is not started again, whatever a
 *  (possibly lagging) listing says. A Buildkite job runs once: a retry is a new
 *  job id. */
export const SERVED_MEMORY_MS = 15 * 60_000;

/** A glob where `*` matches any run of characters (`/` included). */
function globMatch(glob: string, s: string): boolean {
  const re = new RegExp('^' + glob.split('*').map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
  return re.test(s);
}

export interface PromoteDecision { promote: boolean; why: string }

/**
 * May a passed job on this VM write its caches back? Decided once, when the VM
 * is started, from what the Buildkite REST API says about the job's build: the
 * job itself can change nothing it reads.
 */
export function cachePromotion(
  cfg: Pick<Config, 'cachePromote' | 'protectedBranches' | 'protectedSources' | 'caches'>, job?: ScheduledJob,
): PromoteDecision {
  if (cfg.cachePromote === 'never') return { promote: false, why: 'cache-promote is never' };
  if (cfg.cachePromote === 'always') return { promote: true, why: 'cache-promote is always' };
  if (!job) return { promote: false, why: 'metrics mode does not know which build the VM ran' };
  if (job.pullRequest) return { promote: false, why: 'a pull request build' };
  // A job can make a build of any branch and commit (a trigger step), so the
  // branch only counts for a build made by a source the operator trusts.
  if (!job.source) return { promote: false, why: 'the build has no source' };
  if (!cfg.protectedSources.includes(job.source)) {
    return { promote: false, why: `a build made by ${job.source}, not a protected source (${cfg.protectedSources.join(',')})` };
  }
  // Without the slug, {pipeline} is filled with a stand-in every such job shares.
  if (!job.pipeline && cfg.caches.some((c) => c.tag.includes('{pipeline}'))) {
    return { promote: false, why: 'the build has no pipeline slug for a {pipeline} cache' };
  }
  if (!job.branch) return { promote: false, why: 'the build has no branch' };
  if (cfg.protectedBranches.length) {
    return cfg.protectedBranches.some((g) => globMatch(g, job.branch!))
      ? { promote: true, why: `branch ${job.branch} is protected` }
      : { promote: false, why: `branch ${job.branch} is not a protected branch` };
  }
  if (!job.defaultBranch) return { promote: false, why: 'the pipeline has no default branch' };
  return job.branch === job.defaultBranch
    ? { promote: true, why: `branch ${job.branch} is the pipeline's default branch` }
    : { promote: false, why: `branch ${job.branch} is not a protected branch (default: ${job.defaultBranch})` };
}

/** The managed process deadline: the VM's TTL less a minute, so the agent is
 *  killed (and the job marked failed in Buildkite) before the VM vanishes. */
export function processTimeoutMs(ttlSeconds: number): number {
  return Math.max(30, ttlSeconds - 60) * 1000;
}

/** How long a create key is reused: under the API's 24 h keep of it. */
const ATTEMPT_MAX_AGE_MS = 23 * 3_600_000;

interface Inflight {
  key: string;
  jobId?: string;
  startedAt: number;
  sandboxId?: string;
  done: Promise<void>;
}

export interface ScalerDeps {
  platinum: PlatinumClient;
  buildkite: BuildkiteClient;
  log?: Logger;
  now?: () => number;
  state?: StateStore;
}

export class Scaler {
  private readonly inflight = new Map<string, Inflight>();
  private readonly cooldown = new Map<string, number>();
  /** Jobs a VM of this scaler ran (or another agent took): never started again. */
  private readonly served = new Map<string, number>();
  /** Creates whose VM id is not known yet, by launch key (state.ts CreateAttempt). */
  private readonly attempts = new Map<string, CreateAttempt>();
  private readonly log: Logger;
  private readonly now: () => number;
  private stopping = false;
  private seq = 0;
  readonly stats = { launched: 0, passed: 0, failed: 0, notTaken: 0, errors: 0, createFailures: 0 };

  constructor(private readonly cfg: Config, private readonly d: ScalerDeps) {
    this.log = d.log ?? consoleLogger;
    this.now = d.now ?? Date.now;
  }

  get inflightCount(): number { return this.inflight.size; }

  /** Resolves when every VM started so far has been finished or deleted. */
  async settle(): Promise<void> {
    while (this.inflight.size) await Promise.allSettled([...this.inflight.values()].map((r) => r.done));
  }

  stop(): void { this.stopping = true; }

  /** Called once at startup: a policy that can never promote is said out loud. */
  describePromotion(): string | undefined {
    if (!this.cfg.caches.length) return undefined;
    if (this.cfg.cachePromote === 'protected' && this.cfg.mode === 'metrics') {
      return 'caches are read but never promoted: metrics mode does not know which build a VM ran (use acquire mode, or --cache-promote always)';
    }
    return undefined;
  }

  /** Pick up VMs a previous run of this scaler left running (--state-file). */
  async resume(): Promise<number> {
    const st = this.d.state;
    if (!st) return 0;
    const recs = await st.load();
    for (const a of st.loadedAttempts()) this.attempts.set(a.key, a);
    for (const rec of recs) {
      const key = rec.key;
      const entry: Inflight = { key, jobId: rec.jobId, startedAt: rec.startedAt, sandboxId: rec.sandboxId, done: Promise.resolve() };
      this.inflight.set(key, entry);
      entry.done = this.adopt(rec).finally(() => this.forget(key));
      this.log('info', 'resuming runner from state file', { sandbox: rec.sandboxId, job: rec.jobId });
    }
    return recs.length;
  }

  /** One scheduling pass. Returns how many VMs it started. */
  async tick(): Promise<number> {
    if (this.stopping) return 0;
    // A create key lives as long as the API keeps it (24 h): an attempt older
    // than that can no longer recover its VM (which its TTL has deleted).
    for (const [k, a] of this.attempts) {
      if (this.now() - a.at > ATTEMPT_MAX_AGE_MS && !this.inflight.has(k)) { this.attempts.delete(k); void this.d.state?.removeAttempt(k).catch(() => {}); }
    }
    const free = this.cfg.maxRunners - this.inflight.size;
    if (free <= 0) return 0;
    return this.cfg.mode === 'acquire' ? this.tickAcquire(free) : this.tickMetrics(free);
  }

  private async tickAcquire(free: number): Promise<number> {
    const jobs = await this.d.buildkite.scheduledJobs(this.cfg.queue, agentTagMap(this.cfg));
    const now = this.now();
    for (const [id, until] of this.cooldown) if (until <= now) this.cooldown.delete(id);
    for (const [id, until] of this.served) if (until <= now) this.served.delete(id);
    let started = 0;
    for (const job of jobs) {
      if (started >= free) break;
      if (this.inflight.has(job.id) || this.cooldown.has(job.id) || this.served.has(job.id)) continue;
      this.launch(job.id, job);
      started++;
    }
    return started;
  }

  private async tickMetrics(free: number): Promise<number> {
    const m = await this.d.buildkite.queueMetrics(this.cfg.queue);
    // A VM inside its boot grace has not registered its agent yet, so the
    // metrics cannot count it as idle; count it here instead. After the grace it
    // is either idle (counted by Buildkite) or busy (its job is no longer
    // scheduled).
    const graceMs = this.cfg.bootGraceSeconds * 1000;
    const booting = [...this.inflight.values()].filter((r) => this.now() - r.startedAt < graceMs).length;
    const want = Math.max(0, m.scheduledJobs - m.idleAgents - booting);
    const n = Math.min(want, free);
    // A create of an earlier pass whose answer was lost goes first, under its
    // own key: the API answers it with the VM it made, not a second one.
    const lost = [...this.attempts.keys()].filter((k) => k.startsWith('m-') && !this.inflight.has(k));
    for (let i = 0; i < n; i++) this.launch(lost[i] ?? `m-${++this.seq}-${this.now()}`);
    return n;
  }

  private launch(key: string, job?: ScheduledJob): void {
    const entry: Inflight = { key, jobId: job?.id, startedAt: this.now(), done: Promise.resolve() };
    this.inflight.set(key, entry);
    this.stats.launched++;
    entry.done = this.runOne(entry, job)
      .catch((e) => this.log('error', 'runner lifecycle crashed', { key, error: String(e) }))
      .finally(() => this.forget(key));
  }

  private async dropAttempt(key: string): Promise<void> {
    this.attempts.delete(key);
    if (this.d.state) {
      try { await this.d.state.removeAttempt(key); } catch (e) { this.log('warn', 'state file update failed', { error: String(e) }); }
    }
  }

  private async forget(key: string): Promise<void> {
    this.inflight.delete(key);
    if (this.d.state) {
      try { await this.d.state.remove(key); } catch (e) { this.log('warn', 'state file update failed', { error: String(e) }); }
    }
  }

  private async runOne(entry: Inflight, job?: ScheduledJob): Promise<void> {
    const cfg = this.cfg;
    const caches = resolveCaches(cfg.caches, { queue: cfg.queue, pipeline: job?.pipeline });
    // With no caches there is nothing to promote, and `success` just reports the job.
    const decision = caches.length ? cachePromotion(cfg, job) : { promote: true, why: 'no caches' };
    const metadata: Record<string, string> = {
      ci: 'buildkite',
      buildkite_queue: cfg.queue,
      buildkite_scaler: cfg.scalerId,
      ...(job ? { buildkite_job_id: job.id } : {}),
      ...(job?.pipeline ? { buildkite_pipeline: job.pipeline } : {}),
      ...(job?.buildNumber !== undefined ? { buildkite_build: String(job.buildNumber) } : {}),
    };
    // The create's key, written down before the create is sent and reused
    // until the VM's id is known or the create is refused for good.
    const attempt = this.attempts.get(entry.key)
      ?? { key: entry.key, createKey: `bk-${cfg.scalerId}-${entry.key}-${this.now()}-${Math.random().toString(36).slice(2, 10)}`, at: this.now() };
    this.attempts.set(entry.key, attempt);
    if (this.d.state) {
      try { await this.d.state.putAttempt(attempt); }
      catch (e) {
        // Not written down: a lost answer could not be recovered after a restart, so no create.
        if (entry.jobId) this.cooldown.set(entry.jobId, this.now() + Math.min(30, cfg.retryCooldownSeconds) * 1000);
        this.log('warn', 'state file update failed; create not sent', { job: entry.jobId, error: String(e) });
        return;
      }
    }
    let created;
    try {
      created = await this.d.platinum.createRunner({
        size: cfg.size, image: cfg.image, caches, ttlSeconds: cfg.ttlSeconds, metadata, sshKeys: cfg.sshKeys,
      }, attempt.createKey);
    } catch (e) {
      this.stats.createFailures++;
      // Refused for good (a 4xx other than a timeout or a pace): no VM was made,
      // so the next try gets a new key. Anything else (no answer, a 5xx) may
      // have made one: the key is kept for the next pass.
      // A create that made its VM and deleted it again (deleted: true, e.g. its
      // cache copies could not be attached) is over too: its key can only replay a gone VM.
      const deletedAgain = e instanceof PlatinumApiError && (e.body as { deleted?: unknown } | undefined)?.deleted === true;
      if (deletedAgain || (e instanceof PlatinumApiError && e.status >= 400 && e.status < 500 && ![408, 425, 429].includes(e.status))) {
        await this.dropAttempt(entry.key);
      }
      // The job stays scheduled; the next pass tries again. A short cooldown
      // keeps a refusing API (cap reached, no capacity) from being hammered
      // once per job per pass.
      if (entry.jobId) this.cooldown.set(entry.jobId, this.now() + Math.min(30, cfg.retryCooldownSeconds) * 1000);
      this.log('warn', 'runner create failed', {
        job: entry.jobId, status: e instanceof PlatinumApiError ? e.status : undefined,
        code: e instanceof PlatinumApiError ? e.code : undefined, error: e instanceof Error ? e.message : String(e),
      });
      return;
    }
    entry.sandboxId = created.id;
    const rec: RunnerRecord = {
      key: entry.key, jobId: entry.jobId, sandboxId: created.id, apiUrl: created.apiUrl, startedAt: entry.startedAt,
      promote: decision.promote, promoteWhy: decision.why,
    };
    await this.save(rec);
    await this.dropAttempt(entry.key);
    this.log('info', 'runner created', {
      sandbox: created.id, job: entry.jobId, pipeline: job?.pipeline, build: job?.buildNumber,
      size: cfg.size, expires_at: created.expiresAt, caches: caches.length ? caches.map((c) => c.tag).join(',') : undefined,
      ...(caches.length ? { promote: decision.promote ? 'if the job passes' : `no (${decision.why})` } : {}),
    });

    let outcome: Outcome;
    try {
      if (created.state !== 'running') {
        await this.d.platinum.waitRunning(created.id, created.apiUrl, this.now() + 5 * 60_000);
      }
      const p = bootstrapProcess(cfg, { jobId: entry.jobId, sandboxId: created.id });
      const handle = await this.d.platinum.startProcess(created.id, created.apiUrl, { ...p, timeoutMs: processTimeoutMs(cfg.ttlSeconds) });
      rec.handle = handle;
      await this.save(rec);
      outcome = await this.waitOutcome(rec);
    } catch (e) {
      outcome = { kind: 'error', reason: e instanceof Error ? e.message : String(e) };
    }
    await this.finish(rec, outcome);
  }

  private async waitOutcome(rec: RunnerRecord): Promise<Outcome> {
    const p = this.d.platinum;
    const r = await p.waitProcess(rec.sandboxId, rec.apiUrl, rec.handle!);
    const outcome = outcomeFor(r);
    if (outcome.kind === 'error' || (outcome.kind === 'not_taken' && outcome.reason !== 'idle')) {
      try {
        const tail = await p.processTail(rec.sandboxId, rec.apiUrl, rec.handle!, 4096);
        if (tail.trim()) this.log('warn', 'runner output tail', { sandbox: rec.sandboxId, tail: tail.trim().split('\n').slice(-20).join('\n') });
      } catch { /* the tail is diagnostics only */ }
    }
    return outcome;
  }

  /** Adopt a VM from the state file: wait for its agent if it got that far,
   *  otherwise discard it. */
  private async adopt(rec: RunnerRecord): Promise<void> {
    let outcome: Outcome;
    try {
      if (!rec.handle) {
        // The scaler died between create and process start: nothing ran.
        outcome = { kind: 'error', reason: 'scaler restarted before the agent started' };
      } else {
        outcome = await this.waitOutcome(rec);
      }
    } catch (e) {
      outcome = { kind: 'error', reason: e instanceof Error ? e.message : String(e) };
    }
    await this.finish(rec, outcome);
  }

  private async finish(rec: RunnerRecord, outcome: Outcome): Promise<void> {
    // A record from an older state file has no decision: it does not promote.
    const promote = rec.promote === true;
    const success = outcome.kind === 'passed' && promote;
    switch (outcome.kind) {
      case 'passed': this.stats.passed++; break;
      case 'failed': this.stats.failed++; break;
      case 'not_taken': this.stats.notTaken++; break;
      case 'error': this.stats.errors++; break;
    }
    if (outcome.kind === 'not_taken' && rec.jobId && outcome.reason !== 'taken') {
      this.cooldown.set(rec.jobId, this.now() + this.cfg.retryCooldownSeconds * 1000);
    }
    if (outcome.kind === 'error' && rec.jobId) {
      this.cooldown.set(rec.jobId, this.now() + this.cfg.retryCooldownSeconds * 1000);
    }
    // The job ran here (or another agent has it): it is never scheduled again.
    if (rec.jobId && (outcome.kind === 'passed' || outcome.kind === 'failed' || (outcome.kind === 'not_taken' && outcome.reason === 'taken'))) {
      this.served.set(rec.jobId, this.now() + SERVED_MEMORY_MS);
    }
    const level = outcome.kind === 'error' ? 'error' : 'info';
    this.log(level, 'runner done', {
      sandbox: rec.sandboxId, job: rec.jobId, outcome: outcome.kind,
      ...(outcome.kind === 'failed' ? { exit: outcome.exitCode } : {}),
      ...(outcome.kind === 'not_taken' || outcome.kind === 'error' ? { reason: outcome.reason } : {}),
      caches: !this.cfg.caches.length ? undefined
        : success ? 'promote'
        : outcome.kind === 'passed' ? `discard (${rec.promoteWhy ?? 'no promote decision recorded'})`
        : 'discard',
      secs: Math.round((this.now() - rec.startedAt) / 1000),
    });
    try {
      await this.d.platinum.finish(rec.sandboxId, rec.apiUrl, success);
      return;
    } catch (e) {
      this.log('warn', 'runner finish failed; deleting the VM (cache forks discarded)', {
        sandbox: rec.sandboxId, error: e instanceof Error ? e.message : String(e),
      });
    }
    try {
      await this.d.platinum.deleteSandbox(rec.sandboxId, rec.apiUrl);
    } catch (e) {
      this.log('error', 'runner delete failed; the VM TTL will reap it', {
        sandbox: rec.sandboxId, error: e instanceof Error ? e.message : String(e),
      });
    }
  }

  private async save(rec: RunnerRecord): Promise<void> {
    if (!this.d.state) return;
    try { await this.d.state.put(rec); } catch (e) { this.log('warn', 'state file update failed', { error: String(e) }); }
  }
}
