// The journal is written BEFORE create. A lost HTTP response or SIGKILL must
// leave enough information to recover that same VM, never allocate a retry VM.
import { mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { Platinum, PlatinumError, Sandbox, type SandboxSpec } from '../../packages/sdk-ts/src/index.ts';

export interface Lease {
  key: string;
  apiUrl: string;
  credential: string;
  pendingCreate: boolean;
  spec: SandboxSpec;
  id?: string;
  origin?: string;
}

export class SandboxJournal {
  private active = new Set<string>();
  constructor(readonly dir: string) { mkdirSync(dir, { recursive: true, mode: 0o700 }); }

  private save(lease: Lease) {
    const path = join(this.dir, lease.key + '.json');
    writeFileSync(path + '.tmp', JSON.stringify(lease), { mode: 0o600 });
    renameSync(path + '.tmp', path);
  }

  begin(pt: Platinum, spec: SandboxSpec): Lease {
    const key = randomUUID();
    const lease = { key, apiUrl: pt.apiUrl, credential: createHash('sha256').update(pt.token).digest('hex'), pendingCreate: false, spec: { ...spec, name: `ci-${key}` } };
    this.save(lease);
    this.active.add(key);
    return lease;
  }

  pending(): Lease[] {
    return readdirSync(this.dir).filter(n => n.endsWith('.json')).map(n => {
      const lease = JSON.parse(readFileSync(join(this.dir, n), 'utf8')) as Lease;
      if (n !== lease.key + '.json' || !/^[a-f0-9-]{36}$/.test(lease.key)) throw new Error('Invalid CI lease');
      return lease;
    });
  }

  private forget(lease: Lease) { unlinkSync(join(this.dir, lease.key + '.json')); }

  private checkOwner(pt: Platinum, lease: Lease) {
    if (lease.apiUrl !== pt.apiUrl) throw new Error('CI lease belongs to a different API');
    // Idempotency is scoped to the API key. Changing keys must not silently
    // allocate another VM or misread another org's 404 as successful cleanup.
    if (lease.credential !== createHash('sha256').update(pt.token).digest('hex')) throw new Error('CI lease requires its original credential');
  }

  private async find(pt: Platinum, lease: Lease): Promise<boolean> {
    for await (const row of pt.sandboxes.iterate()) {
      if (row.name !== lease.spec.name) continue;
      lease.id = row.id;
      lease.origin = row.api_url;
      this.save(lease);
      return true;
    }
    return false;
  }

  async acquire(pt: Platinum, lease: Lease): Promise<Sandbox> {
    this.checkOwner(pt, lease);
    const wasPending = lease.pendingCreate;
    lease.pendingCreate = true;
    this.save(lease);
    // Do not wait for boot in this request: retain the ID before readiness can
    // time out. This exact body/key is also replayed after controller crashes.
    const row = await pt.request<{ id: string; api_url?: string; host_id?: string }>('POST', '/v1/sandboxes', lease.spec, {
      headers: { 'idempotency-key': lease.key }, timeoutMs: 30_000,
    }).catch(async e => {
      // A definite admission refusal has no resource to clean up. Preserve an
      // EARLIER unknown outcome, though: a later refusal cannot disprove it.
      const refused = e instanceof PlatinumError && (
        [400, 401, 403, 404, 422, 429].includes(e.status)
        || (e.status === 503 && (e.body as { error?: string })?.error === 'no capacity')
      );
      if (refused && !wasPending) { lease.pendingCreate = false; this.save(lease); }
      // Failed-boot idempotency keys can be reaped by the API. The unique name
      // still fences a second live allocation; adopt that failed VM to delete it.
      if (e instanceof PlatinumError && e.code === 'name_taken' && await this.find(pt, lease)) return { id: lease.id!, api_url: lease.origin };
      throw e;
    });
    lease.id = row.id;
    lease.origin = row.api_url;
    lease.pendingCreate = false;
    this.save(lease);
    return new Sandbox(pt.forOrigin(row.api_url), row.id);
  }

  async release(pt: Platinum, lease: Lease): Promise<void> {
    this.checkOwner(pt, lease);
    try {
      if (!lease.id && lease.pendingCreate === false) { this.forget(lease); return; }
      for (let attempt = 0; ; attempt++) {
        try {
          if (!lease.id) {
            // A failed boot can already exist even when create never returned.
            await this.find(pt, lease);
          }
          if (!lease.id) {
            try { await this.acquire(pt, lease); }
            catch (e) {
              // Never treat a generic 409 or a create 404 (missing template) as
              // proof that an earlier ambiguous create left no resource.
              if (!(e instanceof PlatinumError && e.code === 'idempotency_key_stale')) throw e;
              this.forget(lease);
              return;
            }
          }
          try {
            await pt.forOrigin(lease.origin).request('DELETE', `/v1/sandboxes/${lease.id}`, undefined, { timeoutMs: 10_000 });
          } catch (e) {
            if (!(e instanceof PlatinumError && e.status === 404)) throw e;
          }
          // Durable delete admission, not physical teardown. The CP atomically
          // tombstones + queues host deletion; live verification independently
          // checks command completion and disk/process residue.
          this.forget(lease);
          return;
        } catch (e) {
          if (attempt === 2) throw new Error(`Cleanup pending for ${lease.id ?? lease.key}: ${e instanceof PlatinumError ? e.code ?? e.status : 'transport/journal error'}`);
          await Bun.sleep(500 * (attempt + 1));
        }
      }
    } finally { this.active.delete(lease.key); }
  }

  async recover(pt: Platinum): Promise<number> {
    const leases = this.pending().filter(lease => !this.active.has(lease.key));
    // Sequential and scoped to this controller's journal, never a fleet sweep.
    for (const lease of leases) {
      this.active.add(lease.key);
      await this.release(pt, lease);
    }
    return leases.length;
  }
}
