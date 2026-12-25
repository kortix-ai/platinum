// Optional on-disk record of in-flight runner VMs, so a restarted scaler
// finishes (and promotes the caches of) VMs a previous run started instead of
// leaving them to expire by TTL. One JSON file, rewritten atomically.

import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export interface RunnerRecord {
  key: string;
  jobId?: string;
  sandboxId: string;
  apiUrl: string;
  handle?: string;
  startedAt: number;
  /** A passed job may promote the VM's caches (the decision made at launch). */
  promote?: boolean;
  promoteWhy?: string;
}

/**
 * A create in flight: its key is written here BEFORE the create is sent, and
 * sent as the create's Idempotency-Key, so a create whose answer was lost (or
 * a scaler that died waiting for it) is asked again with the same key and
 * answered the VM it made. Removed once the VM's id is known (a RunnerRecord
 * then holds it) or the create was refused for good.
 */
export interface CreateAttempt {
  /** The launch it is for: a job id (acquire mode) or the scaler's own key (metrics mode). */
  key: string;
  createKey: string;
  at: number;
}

export class StateStore {
  private recs = new Map<string, RunnerRecord>();
  private attempts = new Map<string, CreateAttempt>();
  private chain: Promise<void> = Promise.resolve();

  constructor(private readonly path: string) {}

  async load(): Promise<RunnerRecord[]> {
    let raw: string;
    try {
      raw = await readFile(this.path, 'utf8');
    } catch (e: any) {
      if (e?.code === 'ENOENT') return [];
      throw e;
    }
    const parsed = JSON.parse(raw) as { runners?: RunnerRecord[]; attempts?: CreateAttempt[] };
    this.attempts = new Map();
    for (const a of parsed.attempts ?? []) {
      if (a && typeof a.key === 'string' && typeof a.createKey === 'string') this.attempts.set(a.key, a);
    }
    this.recs = new Map();
    for (const r of parsed.runners ?? []) {
      if (r && typeof r.key === 'string' && typeof r.sandboxId === 'string' && typeof r.apiUrl === 'string') {
        this.recs.set(r.key, r);
      }
    }
    return [...this.recs.values()];
  }

  put(rec: RunnerRecord): Promise<void> {
    this.recs.set(rec.key, { ...rec });
    return this.flush();
  }

  remove(key: string): Promise<void> {
    if (!this.recs.delete(key)) return this.chain;
    return this.flush();
  }

  /** The creates in flight, as loaded (call after load()). */
  loadedAttempts(): CreateAttempt[] { return [...this.attempts.values()]; }

  putAttempt(a: CreateAttempt): Promise<void> {
    this.attempts.set(a.key, { ...a });
    return this.flush();
  }

  removeAttempt(key: string): Promise<void> {
    if (!this.attempts.delete(key)) return this.chain;
    return this.flush();
  }

  /** Writes are serialized so an older snapshot never lands after a newer one. */
  private flush(): Promise<void> {
    const snapshot = JSON.stringify({ runners: [...this.recs.values()], attempts: [...this.attempts.values()] }, null, 2);
    this.chain = this.chain.catch(() => {}).then(async () => {
      await mkdir(dirname(this.path), { recursive: true });
      const tmp = `${this.path}.tmp-${process.pid}-${randomBytes(8).toString('hex')}`;
      try {
        await writeFile(tmp, snapshot, { mode: 0o600, flag: 'wx' });
        await rename(tmp, this.path);
      } catch (e) {
        await unlink(tmp).catch(() => {});
        throw e;
      }
    });
    return this.chain;
  }
}
