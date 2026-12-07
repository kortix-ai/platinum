// Optional on-disk record of in-flight runner VMs, so a restarted scaler
// finishes (and promotes the caches of) VMs a previous run started instead of
// leaving them to expire by TTL. One JSON file, rewritten atomically.

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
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

export class StateStore {
  private recs = new Map<string, RunnerRecord>();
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
    const parsed = JSON.parse(raw) as { runners?: RunnerRecord[] };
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

  /** Writes are serialized so an older snapshot never lands after a newer one. */
  private flush(): Promise<void> {
    const snapshot = JSON.stringify({ runners: [...this.recs.values()] }, null, 2);
    this.chain = this.chain.catch(() => {}).then(async () => {
      await mkdir(dirname(this.path), { recursive: true });
      const tmp = `${this.path}.tmp-${process.pid}`;
      await writeFile(tmp, snapshot, { mode: 0o600 });
      await rename(tmp, this.path);
    });
    return this.chain;
  }
}
